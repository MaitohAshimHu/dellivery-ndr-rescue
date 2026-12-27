import type { PoolClient } from 'pg'
import { addressCopy, fields, looksLikeAddressEdit, matchesConfirmation, parseAddress, parseNaturalAddress, type Draft } from './address.ts'
import { addressIdentity, authorizeDispatch, blockUnmarkedAddress, claimAction, currentAddress, deferAddress,
  recoverAddress, recordOutcome } from './persistence/actions.ts'
import { conversations } from './persistence/conversations.ts'
import { resolveConversationCredential, validDemoBinding } from './persistence/credentials.ts'
import { confirmProposal, loadProposal, saveProposal } from './persistence/proposals.ts'
import { eligible, locked, readConversation, type Conversation, type Ref, type Store } from './persistence/records.ts'
import { decodeAddress, type AddressClient } from './tms/address.ts'
import { deliveryRateLimited, type DeliveryEvidenceSource } from './tms/delivery-actions.ts'
import type { DatabaseBudget } from './db.ts'
import { isValidShipmentAwb } from './tms/request-values.ts'
import { isNaturalConfirmation, type Intent } from './conversation-intent.ts'
import { ConversationError } from './conversation.ts'

type Transaction = Store & { transactionClient: PoolClient }
type Snapshot = {
  version: string
  revision: number
  pin?: string
  confirming: boolean
  needsCity?: boolean
  malformedPin?: boolean
  key: string
  customer: string
  awb: string
  ndr: string
}

function output(text?: string) {
  return { messages: text ? [{ text }] : [] }
}

async function reply(store: Transaction, ref: Ref, text: string) {
  const row = await readConversation(store.transactionClient, ref)
  if (!row || !await conversations(store.pool, store.config, store).reply(ref, row.version, text))
    throw Error('Address reply conflict')
  return output(text)
}

async function identity(store: Transaction, row: Conversation) {
  const scopeAllowed = row.scope === 'evaluator' ||
    (row.scope === 'demo' && validDemoBinding(store.demoCredential)?.tenant === row.tenant)
  if (!eligible(row) || !scopeAllowed || !row.identified || row.reasonCode !== 'ADDRESS_ISSUE' ||
    row.ndrStatus?.toLowerCase() !== 'open' || !['open', 'collecting', 'awaiting_confirmation'].includes(row.state)) return
  const target = await addressIdentity(store.transactionClient, row, store)
  if (!target || !isValidShipmentAwb(target.awb)) return
  const resolved = await resolveConversationCredential(row, store.transactionClient, store.config, store.demoCredential)
  if (resolved.kind === 'resolved') return { ...target, key: resolved.key, ndr: row.ndr }
}

export async function collectAddress(store: Transaction, row: Conversation, text: string, input: Intent, canWrite: boolean) {
  const target = await identity(store, row)
  if (!target) {
    if (row.scope === 'demo' && eligible(row) && row.identified && row.reasonCode === 'ADDRESS_ISSUE' &&
      row.ndrStatus?.toLowerCase() === 'open' && ['open', 'collecting', 'awaiting_confirmation'].includes(row.state) &&
      !canWrite) {
      return reply(store, row, addressCopy(row.language).writeUnavailable)
    }
    return output()
  }
  const copy = addressCopy(row.language)
  const prior = await loadProposal(store, row)
  const active = prior?.value.kind === 'address_update' && prior.value.binding === target.customer ? prior : null
  const draft: Draft = active?.value.kind === 'address_update' ? active.value : {}
  const confirming = active?.status === 'presented' &&
    (matchesConfirmation(text, active.version) || (!active.corrected && isNaturalConfirmation(text)))
  const neutral = ['confirm', 'ack', 'choose_language', 'status'].includes(input.kind) ||
    /^(?:confirm|pakka|पुष्टि|உறுதி) #\d+[.!।]?$/iu.test(text.trim())
  const rejectedPin = active?.value.kind === 'address_update' ? active.value.rejectedPin : undefined
  const activeDraft: Draft = rejectedPin && draft.pin === rejectedPin ? { ...draft, pin: undefined } : draft
  if (!confirming && neutral) {
    return reply(store, row, active?.status === 'presented' ? copy.prompt(draft, canWrite ? active.version : undefined) : copy.ask(activeDraft))
  }
  let revision = active?.version
  let candidate = draft
  let needsCity = false
  if (!confirming) {
    const hasPinLabelOnly = /^(?:pin\s*code|pincode|pin|पिन\s*कोड|पिन|பின்\s*கோடு|பின்)\s*:/iu.test(text.trim())
    const natural = hasPinLabelOnly ? null : parseNaturalAddress(text)
    const patch = parseAddress(text, draft)
    const malformedPin = Boolean(natural?.malformedPin || /(?<!\p{N})\d{5}[.!।]?\s*$/iu.test(text))
    // A malformed PIN is a correction, never permission to reuse a prior PIN.
    // Keep only independently validated fields, even if the rest was free-form.
    if (malformedPin) {
      const merged = { ...draft, ...patch, kind: 'address_update' as const, binding: target.customer, pin: undefined }
      const saved = await saveProposal(store, row, { version: row.version, replace: true, change: merged })
      if (!saved) throw Error('Address draft conflict')
      if (merged.line && merged.landmark && !merged.city) {
        const latest = await readConversation(store.transactionClient, row)
        if (!latest) throw Error('Address draft missing')
        return { lookup: { ...target, revision: saved.version, version: latest.version,
          confirming: false, needsCity: true, malformedPin: true } }
      }
      return reply(store, row, copy.unserviceable)
    }
    if (!patch && !looksLikeAddressEdit(text)) return reply(store, row, copy.ask(activeDraft))
    const saved = await saveProposal(store, row, { version: row.version, replace: !active,
      change: { kind: 'address_update', binding: target.customer, ...patch } })
    if (!saved) throw Error('Address draft conflict')
    revision = saved.version
    candidate = { ...draft, ...patch }
    const pinStillRejected = !!rejectedPin && candidate.pin === rejectedPin
    if (pinStillRejected && patch?.pin === rejectedPin)
      return reply(store, row, copy.unserviceable)
    const askCandidate = pinStillRejected ? { ...candidate, pin: undefined } : candidate
    if (!patch || pinStillRejected) return reply(store, row, copy.ask(askCandidate))
    // Only fall back to the existing shipment city as a draft field when a natural
    // address sentence supplied line, landmark, and PIN together without city.
    if (patch.line && patch.landmark && candidate.pin && !candidate.city) needsCity = true
  }
  const { line, landmark, city, pin } = candidate
  if (needsCity && line && landmark && pin && revision) {
    const partial = fields.partial().safeParse({ line, landmark, pin })
    if (partial.success) {
      const latest = await readConversation(store.transactionClient, row)
      if (!latest) throw Error('Address draft missing')
      return { lookup: { ...target, revision, version: latest.version, pin, confirming: false, needsCity: true } }
    }
  }
  const complete = fields.safeParse({ line, landmark, city, pin })
  if (!complete.success || !revision) return reply(store, row, copy.ask(candidate))
  const latest = await readConversation(store.transactionClient, row)
  if (!latest) throw Error('Address draft missing')
  return { lookup: { ...target, revision, version: latest.version, pin: complete.data.pin, confirming } }
}

export async function checkAddress(store: Store, ref: Ref, snapshot: Snapshot, transport: AddressClient | undefined,
  budget: DatabaseBudget) {
  const draftCity = snapshot.needsCity && transport?.readCity
    ? await transport.readCity(snapshot.key, snapshot.awb, budget) : undefined
  const validCity = draftCity && fields.shape.city.safeParse(draftCity).success ? draftCity : undefined
  const result = snapshot.malformedPin || !snapshot.pin ? 'unserviceable'
    : transport ? await transport.check(snapshot.key, snapshot.pin, budget, snapshot.confirming) : 'unavailable'
  return locked(store, ref, async (db, row) => {
    const scoped = { ...store, transactionClient: db }
    const target = await identity(scoped, row)
    if (!target || target.key !== snapshot.key || target.customer !== snapshot.customer || target.awb !== snapshot.awb ||
      row.ndr !== snapshot.ndr || row.version !== snapshot.version || row.proposal !== snapshot.revision ||
      row.state !== (snapshot.confirming ? 'awaiting_confirmation' : 'collecting')) return output()
    const current = await loadProposal(scoped, ref)
    if (current?.value.kind !== 'address_update' || current.value.binding !== target.customer ||
      current.status !== (snapshot.confirming ? 'presented' : 'draft')) return output()
    if (!snapshot.malformedPin && current.value.pin !== snapshot.pin) return output()
    const copy = addressCopy(row.language)
    if (snapshot.malformedPin) {
      if (validCity && !current.value.city) {
        const saved = await saveProposal(scoped, ref, { version: row.version,
          change: { ...current.value, kind: 'address_update', city: validCity, pin: undefined } })
        if (!saved) throw Error('Address draft conflict')
      }
      return reply(scoped, ref, copy.unserviceable)
    }
    const merged = validCity && !current.value.city ? { ...current.value, city: validCity } : current.value
    const pinCheck = { pin: snapshot.pin!, result }
    if (snapshot.confirming) {
      if (result === 'serviceable' && !transport?.write) return reply(scoped, ref, copy.writeUnavailable)
      const action = await confirmProposal(scoped, ref, { version: row.version, proposal: snapshot.revision,
        decision: 'confirm', pinCheck, addressIdentity: target.customer })
      if (action) return { addressAction: action }
      if (result === 'serviceable') return output()
    }
    if (!snapshot.confirming && result === 'unserviceable') {
      const saved = await saveProposal(scoped, ref, { version: row.version,
        change: { ...merged, kind: 'address_update', rejectedPin: snapshot.pin } })
      if (!saved) throw Error('PIN rejection conflict')
    }
    if (result !== 'serviceable') return reply(scoped, ref, copy[result])
    if (!merged.city) return reply(scoped, ref, copy.ask(merged))
    const prompt = copy.prompt(merged, transport?.write ? current.version + 1 : undefined)
    const saved = await saveProposal(scoped, ref, { version: row.version, change: merged, prompt, pinCheck })
    if (!saved?.presented) throw Error('Address presentation conflict')
    return output(prompt)
  }, store.authorizePreDispatch ? async db => {
    if (!await store.authorizePreDispatch!(db)) throw new ConversationError('authentication')
  } : undefined)
}

export async function dispatchAddress(store: Store, ref: Ref, action: string, transport: AddressClient | undefined,
  budget: DatabaseBudget) {
  if (!transport?.write) return
  const setup = await locked(store, ref, async (db, row) => {
    if (store.authorizePreDispatch && !await store.authorizePreDispatch(db)) return
    const item = await currentAddress(db, row)
    if (item?.id !== action || !eligible(row) || row.state !== 'action_pending' || row.actionVersion !== item.expected) return
    const resolved = await resolveConversationCredential(row, db, store.config, store.demoCredential)
    if (resolved.kind !== 'resolved') return
    const { awb, body } = decodeAddress(store.config.open('action', [row.tenant, item.id, 'address_update'], item.payload))
    return { key: resolved.key, target: { awb, body } }
  })
  if (setup) {
    const { key, target } = setup
    await recoverAddress(store, ref, action)
    const claim = await claimAction(store, ref, { id: ref.id, action, kind: 'address_update' })
    if (claim) {
      let baseline: unknown = undefined
      if (transport.readBaseline) {
        const checked = await transport.readBaseline(key, target, budget)
        if (checked.status === 'already_applied') {
          await blockUnmarkedAddress(store, claim)
          return
        }
        if (checked.status === 'ineligible') {
          const failure = checked.result
          if (deliveryRateLimited(failure))
            await deferAddress(store, claim, 'quota_deferred', failure.retryAfterSeconds)
          else await deferAddress(store, claim, failure.kind === 'timeout' ? 'deadline_deferred' : 'dispatch_deferred')
          return
        }
        baseline = checked.body
      }
      let evidenceSource: DeliveryEvidenceSource | undefined
      const outcome = await transport.write(key, async () => {
        const marked = await authorizeDispatch(store, claim, key)
        if (marked?.kind !== 'address_update') return null
        const { awb, body } = decodeAddress(marked.body)
        return { awb, body, idempotencyKey: marked.idempotencyKey }
      }, budget, () => locked(store, ref, async (db, row) => {
        const current = await currentAddress(db, row)
        const resolved = await resolveConversationCredential(row, db, store.config, store.demoCredential)
        return current?.id === action && current.state === 'processing' && row.actionVersion === current.expected &&
          eligible(row) && row.state === 'action_pending' && resolved.kind === 'resolved' && resolved.key === key
      }), async result => {
        if (deliveryRateLimited(result))
          await deferAddress(store, claim, 'quota_deferred',
            'retryAfterSeconds' in result ? result.retryAfterSeconds : undefined)
        else await deferAddress(store, claim, result.kind === 'not_dispatched' ? 'deadline_deferred' : 'dispatch_deferred')
      }, baseline, source => { evidenceSource = source })
      if (outcome !== 'deferred') await recordOutcome({ ...store, authorizePreDispatch: undefined }, claim, outcome, evidenceSource)
    }
  }
}
