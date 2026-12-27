import { afterEach, expect, it, vi } from 'vitest'
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { conversationService } from '../server/conversation.ts'
import * as actions from '../server/persistence/actions.ts'
import * as conversationsModule from '../server/persistence/conversations.ts'
import * as credentials from '../server/persistence/credentials.ts'
import * as proposals from '../server/persistence/proposals.ts'
import * as records from '../server/persistence/records.ts'
import { persistenceConfig } from '../server/persistence/protection.ts'
import { createAddressClient, decodeAddress, freezeAddress } from '../server/tms/address.ts'
import { createTmsReliability } from '../server/tms/reliability.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

it('preserves Hindi language, valid fields, revisions and PIN checks across incremental address correction', async () => {
  const config = persistenceConfig({
    IDENTITY_HMAC_KEY: randomBytes(32).toString('base64'),
    DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  })
  const fixedNow = new Date('2026-12-26T10:00:00+05:30')
  const tenant = 'sandbox-desk-' + 'a'.repeat(64)
  const apiKey = 'synthetic-desk-key'
  const convId = '11111111-1111-4111-8111-111111111111'
  const ndrId = 'sbx-ndr-2'
  const awb = 'FIXTURE2'
  const binding = 'customer-binding-2'
  const store: records.Store = {
    pool: {} as Pool,
    config,
    demoCredential: { tenant, apiKey },
    businessClock: () => fixedNow,
  }
  const fakeDb = {} as PoolClient

  let row: records.Conversation = {
    tenant,
    scope: 'demo',
    id: convId,
    ndr: ndrId,
    reasonCode: 'ADDRESS_ISSUE',
    ndrStatus: 'open',
    language: 'hi',
    version: '2',
    actionVersion: null,
    databaseTime: fixedNow,
    state: 'open',
    owner: 'bot',
    ownerRef: null,
    proposal: null,
    sequence: '2',
    authorized: true,
    closed: false,
    hasInbound: false,
    identified: true,
    suppressed: false,
    closeReason: null,
  }
  type StoredAddress = {
    line?: string
    landmark?: string
    city?: string
    pin?: string
    binding?: string
    rejectedPin?: string
  }
  let storedProposal: {
    version: number
    status: 'draft' | 'presented' | 'consumed'
    value: { kind: 'address_update' } & StoredAddress
    corrected: boolean
  } | null = null
  let savedAction: {
    id: string
    state: 'pending' | 'processing' | 'succeeded'
    expected: string
    payload: Buffer
    receipt: string | null
    outcome: string
  } | null = null
  const languageHistory: Array<string | undefined> = []
  const assistantReplies: string[] = []
  const pinChecks: string[] = []
  const addressPosts: Array<{ awb: string; body: Record<string, unknown>; key: string }> = []
  const shipment = {
    awb,
    status: 'ndr',
    timeline: [] as Array<{ event: string }>,
    address: { line1: '3 Old St', landmark: 'Gate', city: 'Town', pincode: '600012' },
  }

  vi.spyOn(records, 'locked').mockImplementation(async (_store, _ref, work) => work(fakeDb, { ...row }))
  vi.spyOn(records, 'readConversation').mockImplementation(async () => ({ ...row }))
  vi.spyOn(credentials, 'resolveConversationCredential').mockResolvedValue({ kind: 'resolved', key: apiKey, source: 'demo_tenant' })
  vi.spyOn(actions, 'addressIdentity').mockResolvedValue({ awb, customer: binding })
  vi.spyOn(actions, 'loadReattempt').mockResolvedValue(null)
  vi.spyOn(actions, 'currentDeliveryAction').mockResolvedValue(undefined)
  vi.spyOn(actions, 'currentAddress').mockImplementation(async () => savedAction ?? undefined)
  vi.spyOn(actions, 'recoverAddress').mockResolvedValue(false)
  vi.spyOn(actions, 'claimAction').mockImplementation(async (_s, _ref, target) => {
    if (!savedAction || !target || target.action !== savedAction.id || savedAction.state !== 'pending') return null
    savedAction.state = 'processing'
    return { tenant, scope: 'demo', action: savedAction.id, lease: 'lease-1', credentialConversationId: null }
  })
  vi.spyOn(actions, 'authorizeDispatch').mockImplementation(async () => {
    if (!savedAction || savedAction.state !== 'processing') return null
    const payload = config.open('action', [tenant, savedAction.id, 'address_update'], savedAction.payload)
    return { body: payload, kind: 'address_update' as const, idempotencyKey: 'idem-address-1', attempt: 1 }
  })
  vi.spyOn(actions, 'recordOutcome').mockImplementation(async (_s, _claim, outcome) => {
    if (!savedAction) return false
    if (outcome === 'confirmed') {
      savedAction.state = 'succeeded'
      savedAction.outcome = 'confirmed'
      savedAction.receipt = row.sequence
      row = { ...row, state: 'resolved', closed: true, closeReason: 'resolved', version: String(Number(row.version) + 1) }
      assistantReplies.push('पता बदल गया है।')
    }
    return true
  })
  vi.spyOn(actions, 'addressResult').mockImplementation(async () =>
    savedAction?.state === 'succeeded' ? 'पता बदल गया है।' : null,
  )

  const chatStub = {
    load: async () => ({ ...row }),
    inbound: async (_ref: records.Ref, _text: string, lang?: string) => {
      languageHistory.push(lang)
      row = {
        ...row,
        language: lang ?? row.language,
        hasInbound: true,
        sequence: String(Number(row.sequence) + 1),
        version: String(Number(row.version) + 1),
      }
      return { accepted: true, suppressed: false, acknowledgementReserved: false }
    },
    reply: async (_ref: records.Ref, expectedVersion: string, text: string) => {
      expect(expectedVersion).toBe(row.version)
      assistantReplies.push(text)
      row = {
        ...row,
        sequence: String(Number(row.sequence) + 1),
        version: String(Number(row.version) + 1),
      }
      return true
    },
  }
  vi.spyOn(conversationsModule, 'conversations').mockReturnValue(
    chatStub as unknown as ReturnType<typeof conversationsModule.conversations>,
  )

  vi.spyOn(proposals, 'loadProposal').mockImplementation(async () =>
    storedProposal ? { ...storedProposal, value: { ...storedProposal.value } } : null,
  )
  vi.spyOn(proposals, 'saveProposal').mockImplementation(async (_s, _ref, input) => {
    expect(input.version).toBe(row.version)
    if (input.change.kind !== 'address_update') throw Error('Unexpected proposal kind')
    const base = !input.replace && storedProposal ? storedProposal.value : { kind: 'address_update' as const }
    const merged = { ...base, ...input.change }
    const nextVersion = (row.proposal ?? 0) + 1
    const presented = Boolean(
      input.prompt && merged.line && merged.landmark && merged.city && merged.pin &&
      input.pinCheck?.pin === merged.pin && input.pinCheck.result === 'serviceable',
    )
    storedProposal = { version: nextVersion, status: presented ? 'presented' : 'draft', value: merged, corrected: false }
    if (presented && input.prompt) {
      assistantReplies.push(input.prompt)
      row = { ...row, proposal: nextVersion, state: 'awaiting_confirmation', sequence: String(Number(row.sequence) + 1) }
    } else {
      row = { ...row, proposal: nextVersion, state: 'collecting', version: String(Number(row.version) + 1) }
    }
    return { version: nextVersion, presented }
  })
  vi.spyOn(proposals, 'confirmProposal').mockImplementation(async (_s, _ref, input) => {
    if (!storedProposal || storedProposal.version !== input.proposal || storedProposal.status !== 'presented') return null
    if (input.pinCheck?.result !== 'serviceable' || input.pinCheck.pin !== storedProposal.value.pin) return null
    const { line, landmark, city, pin } = storedProposal.value
    const frozen = freezeAddress(awb, { line: line!, landmark: landmark!, city: city!, pin: pin! }, binding)
    const id = '22222222-2222-4222-8222-222222222222'
    savedAction = {
      id,
      state: 'pending',
      expected: String(Number(row.version) + 1),
      payload: config.seal('action', [tenant, id, 'address_update'], frozen),
      receipt: null,
      outcome: '',
    }
    storedProposal = { ...storedProposal, status: 'consumed' }
    row = { ...row, state: 'action_pending', actionVersion: savedAction.expected, version: savedAction.expected }
    return id
  })

  const addressClient = createAddressClient(async (input, init) => {
    const url = new URL(String(input))
    const parts = url.pathname.split('/')
    if (parts[2] === 'pincodes') {
      const code = parts[3]!
      pinChecks.push(code)
      return Response.json({ pincode: code, serviceable: code === '600010' })
    }
    if (parts[2] === 'shipments' && !parts[4]) {
      return Response.json(shipment)
    }
    if (parts[2] === 'shipments' && parts[4] === 'address') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      addressPosts.push({ awb: parts[3]!, body, key: new Headers(init?.headers).get('idempotency-key') ?? '' })
      shipment.address = body as typeof shipment.address
      shipment.timeline.push({ event: 'address_updated' })
      return Response.json({ awb: parts[3], status: 'address_updated', address: body })
    }
    throw Error('Unexpected URL: ' + url.pathname)
  }, createTmsReliability({ limiter: { tryAcquire: () => ({ kind: 'admitted' }), imposeCooldown() {} } }))

  const service = conversationService(
    store,
    { lookupNdr: async () => ({ kind: 'not_found' }) },
    undefined,
    addressClient,
  )
  const say = async (text: string) => {
    const result = await service.turn(row, text, {
      signal: new AbortController().signal,
      deadlineMs: Date.now() + 5000,
    })
    return 'messages' in result ? (result.messages[0]?.text ?? '') : ''
  }

  expect(await say('मेरा पता गलत है।')).toBe('घर और गली?')
  expect(storedProposal).toBeNull()
  expect(row.language).toBe('hi')

  expect(await say('House 42, Example Street, Example Nagar')).toBe('लैंडमार्क?')
  expect(storedProposal).toMatchObject({
    version: 1,
    status: 'draft',
    value: { line: 'House 42, Example Street, Example Nagar' },
  })

  expect(await say('Near Example Library')).toBe('शहर?')
  expect(storedProposal).toMatchObject({
    version: 2,
    status: 'draft',
    value: { line: 'House 42, Example Street, Example Nagar', landmark: 'Near Example Library' },
  })

  expect(await say('110001')).toBe('शहर?')
  expect(storedProposal).toMatchObject({
    version: 3,
    status: 'draft',
    value: { line: 'House 42, Example Street, Example Nagar', landmark: 'Near Example Library', pin: '110001' },
  })

  expect(await say('Chennai')).toBe('दूसरा पिन भेजें।')
  expect(storedProposal).toMatchObject({
    version: 5,
    status: 'draft',
    value: {
      line: 'House 42, Example Street, Example Nagar',
      landmark: 'Near Example Library',
      city: 'Chennai',
      pin: '110001',
      rejectedPin: '110001',
    },
  })
  expect(pinChecks).toEqual(['110001'])

  // Regression: updating non-PIN fields while the draft still holds rejectedPin 110001
  // must ask for a new PIN ('पिन?') without repeating 'दूसरा पिन भेजें।' or re-checking 110001.
  expect(await say('Line: 12 Synthetic Lane; Landmark: Test Gate')).toBe('पिन?')
  expect(storedProposal).toMatchObject({
    version: 6,
    status: 'draft',
    value: {
      line: '12 Synthetic Lane',
      landmark: 'Test Gate',
      city: 'Chennai',
      pin: '110001',
      rejectedPin: '110001',
    },
  })
  expect(pinChecks).toEqual(['110001'])

  // Explicitly resending the rejected PIN still returns the rejection without a provider call.
  expect(await say('110001')).toBe('दूसरा पिन भेजें।')
  expect(pinChecks).toEqual(['110001'])

  // Malformed PIN and neutral follow-up also ask for PIN instead of repeating rejection or unclear text.
  expect(await say('PIN: 012345')).toBe('पिन?')
  expect(await say('हाँ')).toBe('पिन?')
  expect(pinChecks).toEqual(['110001'])

  const preview = await say('600010')
  expect(preview).toMatch(/12 Synthetic Lane.*Test Gate.*Chennai.*600010/s)
  const marker = preview.match(/पुष्टि #(\d+)/u)?.[0]
  expect(marker).toBeTruthy()
  expect(storedProposal).toMatchObject({
    version: 10,
    status: 'presented',
    value: { line: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pin: '600010' },
  })
  expect(marker).toBe('पुष्टि #10')
  expect(pinChecks).toEqual(['110001', '600010'])
  expect(addressPosts).toHaveLength(0)

  // Every turn kept Hindi without accidental switching from English address values.
  expect(languageHistory.every(lang => lang === 'hi')).toBe(true)

  // Explicit confirmation re-checks serviceability and executes exactly one address update.
  expect(await say(marker!)).toBe('पता बदल गया है।')
  expect(pinChecks).toEqual(['110001', '600010', '600010'])
  expect(addressPosts).toHaveLength(1)
  expect(addressPosts[0]!.awb).toBe(awb)
  expect(addressPosts[0]!.body).toEqual({
    line1: '12 Synthetic Lane',
    landmark: 'Test Gate',
    city: 'Chennai',
    pincode: '600010',
  })
  expect(decodeAddress(config.open('action', [tenant, savedAction!.id, 'address_update'], savedAction!.payload)).body).toEqual(
    JSON.stringify({ line1: '12 Synthetic Lane', landmark: 'Test Gate', city: 'Chennai', pincode: '600010' }),
  )
})
