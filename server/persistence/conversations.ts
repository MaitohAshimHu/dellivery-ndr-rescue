import { brandLanguage } from '../brand-config.ts'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { isStop } from '../conversation-intent.ts'
import type { TmsClient } from '../tms/client.ts'
import { isValidApiKey, isValidAwb } from '../tms/request-values.ts'
import { isSandboxDesk, providerExcluded } from './demo-binding.ts'
import type { Config } from './protection.ts'
import {
  append,
  bindTenant,
  cancelJobs,
  cancelUndispatchedDeliveryChanges,
  close,
  eligible,
  event,
  inTransaction,
  invalidateProposal,
  locked,
  readConversation,
} from './records.ts'
import type { Conversation, Ref, Store, Tenant } from './records.ts'
import { applySuppression, recordStop } from './suppressions.ts'

type Start = { apiKey: string; awb: string } & ({ scope: 'evaluator' } | { scope: 'demo'; tenant: string })

export async function takeOver(client: PoolClient, row: Conversation, operator: string | null) {
  await invalidateProposal(client, row)
  await cancelJobs(client, row, 'takeover')
  const updated = await client.query(
    `UPDATE conversations SET owner='human',owner_ref=$3,version=version+1,action_version=NULL,
    state=CASE WHEN state='awaiting_confirmation' THEN 'collecting' ELSE state END,
    updated_at=clock_timestamp() WHERE tenant_id=$1 AND conversation_id=$2`,
    [row.tenant, row.id, operator],
  )
  if (updated.rowCount !== 1) throw Error('Takeover unavailable')
  await cancelUndispatchedDeliveryChanges(client, row)
  await event(client, row, 'human_takeover', operator ? 'human' : 'system')
}

export async function releaseOwnership(client: PoolClient, row: Conversation, bot: boolean) {
  const updated = await client.query(
    `UPDATE conversations SET owner=$3,owner_ref=NULL,version=version+1,updated_at=clock_timestamp(),
      state=CASE WHEN $3='human' OR state IN ('open','collecting') THEN state ELSE 'collecting' END
     WHERE tenant_id=$1 AND conversation_id=$2 AND owner='human' AND owner_ref IS NOT DISTINCT FROM $4 AND version=$5
       AND closed_at IS NULL AND revoked_at IS NULL
       AND ($3='human' OR state NOT IN ('action_pending','needs_review','closed','resolved'))`,
    [row.tenant, row.id, bot ? 'bot' : 'human', row.ownerRef, row.version])
  if (updated.rowCount !== 1) throw Error('Release unavailable')
  await event(client, row, 'human_takeover', 'human')
}

export async function recoverCredential(ref: Ref, db: Pool | PoolClient, config: Config) {
  if (ref.scope !== 'evaluator') return null
  const result = await db.query<{ credential_ciphertext: Buffer; credential_fingerprint: Buffer }>(
    `SELECT credential_ciphertext,credential_fingerprint FROM conversations JOIN tenants USING (tenant_id,scope)
       WHERE tenant_id=$1 AND conversation_id=$2 AND scope='evaluator' AND disabled_at IS NULL
         AND revoked_at IS NULL AND credential_expires_at>clock_timestamp()`,
    [ref.tenant, ref.id],
  )
  const row = result.rows[0]
  if (!row) return null
  const value = config.open('credential', [ref.tenant, ref.id], row.credential_ciphertext)
  if (!config.digest('tenant', value).equals(row.credential_fingerprint)) throw Error('Credential unavailable')
  return value
}

export async function openingMessage(client: PoolClient, config: Config, row: Conversation, text: string, preserveSaved: boolean) {
  if (!eligible(row) || !row.identified || row.hasInbound || row.state !== 'open') return
  if (row.sequence === '1') {
    await append(client, config, row, 'assistant', text)
    await event(client, row, 'message_saved', 'assistant')
    return text
  }
  if (row.sequence !== '2') return
  const prior = await client.query<{ content_ciphertext: Buffer }>(
    `SELECT content_ciphertext FROM messages WHERE tenant_id=$1 AND conversation_id=$2
     AND sequence_no=1 AND actor='assistant' AND content_ciphertext IS NOT NULL`,
    [row.tenant, row.id],
  )
  if (!prior.rows[0]) return
  const greeting = config.open('message', [row.tenant, row.id, '1', 'assistant'], prior.rows[0].content_ciphertext)
  if (preserveSaved || greeting === text) return greeting
}

export { isStop } from '../conversation-intent.ts'

export function evaluatorTenant(config: Config, apiKey: string) {
  return 'eval_' + config.digest('tenant', 'evaluator', apiKey).toString('hex')
}

export function conversations(pool: Pool, config: Config, options: Pick<Store, 'transactionClient' | 'signal' | 'budget'> = {}) {
  const store = { pool, config, ...options }

  function tokenFor(ref: Ref) {
    return config.digest('continuation', ref.tenant, ref.id).toString('base64url')
  }

  async function resolve(token: string, purpose: 'active' | 'receipt' | 'stop'): Promise<Ref | null> {
    if (!/^[\w-]{43}$/.test(token)) return null
    return inTransaction(pool, async client => {
      const result = await client.query<Ref>(
        `SELECT tenant_id AS tenant,conversation_id AS id,scope
        FROM conversations JOIN tenants USING (tenant_id,scope)
        WHERE scope='evaluator' AND token_digest=$1 AND disabled_at IS NULL AND revoked_at IS NULL
          AND (CASE $2 WHEN 'stop' THEN (closed_at IS NULL OR close_reason IN ('resolved','rto','payment_pending','closed'))
            WHEN 'receipt' THEN close_reason IN ('resolved','rto','payment_pending') AND EXISTS (SELECT FROM actions a
              WHERE a.tenant_id=conversations.tenant_id AND a.conversation_id=conversations.conversation_id
                AND a.proposal_version=conversations.current_proposal_version AND a.state='succeeded'
                AND ((a.payload_version=1 AND a.result_message_seq IS NOT NULL)
                  OR (a.address_wire AND a.address_receipt IS NOT NULL)
                  OR (a.delivery_wire AND a.delivery_receipt IS NOT NULL)))
            ELSE closed_at IS NULL END)
          AND session_expires_at>clock_timestamp() AND credential_expires_at>clock_timestamp()`,
        [config.digest('lookup', token), purpose],
      )
      const ref = result.rows[0]
      if (!ref || tokenFor(ref) !== token) return null
      const row = await readConversation(client, ref)
      return row?.authorized && !row.suppressed &&
        (purpose === 'stop' ? !row.closed || row.closeReason !== 'stop' : purpose === 'receipt' ? row.closed : !row.closed)
        && (await recoverCredential(ref, client, config)) ? ref : null
    }, options.budget)
  }

  // Cleanup uses the same lock order, including for disabled tenants. It never grants access.
  function retire(ref: Ref, explicit: boolean) {
    if (ref.scope !== 'evaluator') throw Error('Evaluator grant required')
    return inTransaction(pool, async client => {
      await client.query("SELECT 1 FROM tenants WHERE tenant_id=$1 AND scope='evaluator' FOR UPDATE", [ref.tenant])
      const row = await readConversation(client, ref, true)
      if (!row) throw Error('Conversation unavailable')
      if (!explicit && row.authorized) return
      const revoked = await client.query(
        `UPDATE conversations SET revoked_at=clock_timestamp(),credential_ciphertext=NULL,token_digest=NULL,
          version=version+1,updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND conversation_id=$2 AND revoked_at IS NULL
           AND ($3 OR credential_expires_at<=clock_timestamp())`,
        [ref.tenant, ref.id, explicit],
      )
      if (revoked.rowCount) await event(client, row, 'grant_revoked')
      // Session expiry closes the chat independently of the credential's lifetime.
      if (!row.closed) await close(client, config, row, 'closed')
    })
  }

  return {
    credential: (ref: Ref) => recoverCredential(ref, pool, config),
    async start(
      tms: TmsClient,
      input: Start,
      opening?: string | ((reason: string, language: string | null, brand?: string | null) => string),
      onSuppressed?: () => void,
    ): Promise<(Ref & { token?: string; greeting?: string }) | null> {
      const { apiKey, awb, scope } = input
      if (!isValidApiKey(apiKey) || !isValidAwb(awb)) return null
      const tenant =
        input.scope === 'demo'
          ? input.tenant
          : evaluatorTenant(config, apiKey)
      if (providerExcluded(tenant) || isSandboxDesk(tenant) || !tenant.trim() || tenant !== tenant.trim() || tenant === apiKey) return null
      store.signal?.throwIfAborted()
      const result = await tms.lookupNdr({ apiKey, awb, identity: { tenant, config } })
      if (result.kind !== 'found' || result.ndr.awb !== awb || result.ndr.status.toLowerCase() !== 'open')
        return null
      const n = result.ndr
      let suppressed = false
      const started = await inTransaction(pool, async client => {
        suppressed = false
        store.signal?.throwIfAborted()
        await bindTenant(client, { tenant, scope }, config.digest('tenant', apiKey))
        const stored = await client.query<{ customer: Buffer | null }>(
          `INSERT INTO ndr_events
          (tenant_id,ndr_id,awb,reason_code,attempted_at,brand,status,preferred_language,customer_ref)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id,ndr_id) DO UPDATE
          SET customer_ref=coalesce(ndr_events.customer_ref,excluded.customer_ref)
          WHERE ndr_events.awb=excluded.awb AND (ndr_events.customer_ref IS NULL OR
            excluded.customer_ref IS NULL OR ndr_events.customer_ref=excluded.customer_ref)
          RETURNING customer_ref AS customer`,
          [
            tenant,
            n.ndrId,
            awb,
            n.reasonCode,
            n.attemptedAt,
            n.brand,
            n.status,
            n.preferredLanguage,
            result.customerRef,
          ],
        )
        if (!stored.rowCount) throw Error('Shipment identity conflict')
        if (await applySuppression(client, config, { tenant, ndr: n.ndrId, customer: stored.rows[0]!.customer })) {
          suppressed = true
          return null
        }

        const previous = await client.query<{ id: string; token_digest: Buffer }>(
          `SELECT conversation_id AS id,token_digest
          FROM conversations WHERE tenant_id=$1 AND ndr_id=$2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
          [tenant, n.ndrId],
        )
        const existing = previous.rows[0]
        const ref = { tenant, scope, id: existing?.id ?? randomUUID() }
        const token = scope === 'evaluator' ? tokenFor(ref) : undefined
        const digest = token ? config.digest('lookup', token) : null
        if (existing) {
          const row = await readConversation(client, ref)
          if (row?.suppressed) {
            suppressed = true
            return null
          }
          if (!row?.authorized || row.closed) return null
          if (
            digest &&
            (!digest.equals(existing.token_digest) || (await recoverCredential(ref, client, config)) !== apiKey)
          )
            return null
        } else {
          const encrypted = token ? config.seal('credential', [tenant, ref.id], apiKey) : null
          await client.query(
            `INSERT INTO conversations
            (tenant_id,scope,conversation_id,ndr_id,language,credential_ciphertext,token_digest,
             credential_expires_at,session_expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,now()+$8 * interval '1 second',now()+$9 * interval '1 second')`,
            [
              tenant,
              scope,
              ref.id,
              n.ndrId,
              brandLanguage(n.brand, n.preferredLanguage),
              encrypted,
              digest,
              token ? config.credentialSeconds : null,
              token ? config.sessionSeconds : null,
            ],
          )
          await event(client, { ...ref, ndr: n.ndrId }, 'conversation_started')
        }
        store.signal?.throwIfAborted()
        if (!opening) return { ...ref, token }
        const row = await readConversation(client, ref, true)
        if (row?.suppressed) {
          suppressed = true
          return null
        }
        if (!row?.authorized || row.closed || row.ndrStatus?.toLowerCase() !== 'open') return null
        if (row.reasonCode !== n.reasonCode) throw Error('Shipment reason changed')
        const dynamic = typeof opening === 'function'
        const text = dynamic ? opening(row.reasonCode, row.language, row.brand) : opening
        const greeting = await openingMessage(client, config, row, text, dynamic)
        store.signal?.throwIfAborted()
        return { ...ref, token, greeting }
      }, options.budget)
      if (!started && suppressed) onSuppressed?.()
      return started
    },

    resume: (token: string) => resolve(token, 'active'),
    resumeResolved: (token: string) => resolve(token, 'receipt'),
    resumeStop: (token: string) => resolve(token, 'stop'),

    async load(ref: Ref) {
      const row = options.budget ? await inTransaction(pool, client => readConversation(client, ref), options.budget)
        : await readConversation(pool, ref)
      return row?.authorized ? row : null
    },

    revoke(ref: Ref) {
      return retire(ref, true)
    },

    async inbound(
      ref: Ref,
      text: string,
      language?: string,
      options: {
        allowAcknowledgement?: boolean
        pendingIntent?: 'unrelated' | 'change' | 'cancel'
      } = {},
    ) {
      if (isStop(text)) {
        const result = await recordStop(store, ref, options.allowAcknowledgement, language)
        return { accepted: result.suppressed, ...result }
      }
      return locked(store, ref, async (client, row) => {
        const result = { accepted: false, suppressed: row.suppressed, acknowledgementReserved: false }
        if (!row.authorized || row.closed || row.suppressed) return result
        await append(client, config, row, 'customer', text, undefined, language)
        await cancelJobs(client, row, 'reply')
        await event(client, row, 'message_received', 'customer')
        // Only a trusted caller may classify unrelated turns. Unknown post-confirmation
        // text needs review before dispatch. A new turn still invalidates stale replies.
        const benign =
          options.pendingIntent === 'unrelated' ||
          (!options.pendingIntent &&
            /^(?:ok(?:ay)?(?:[, ]+thanks)?|thanks|thank you|yes)[.!]?$/i.test(text.trim()))
        if ((row.state === 'action_pending' || row.state === 'needs_review') && row.actionVersion && !benign) {
          await client.query(
            `UPDATE conversations SET state='needs_review',action_version=NULL
            WHERE tenant_id=$1 AND conversation_id=$2`,
            [ref.tenant, ref.id],
          )
          await cancelUndispatchedDeliveryChanges(client, row)
          await event(client, row, 'action_review_requested', 'customer', row.proposal)
        }
        return { ...result, accepted: true }
      })
    },

    reply(ref: Ref, version: string, text: string, operator?: string) {
      return locked(store, ref, async (client, row) => {
        if (row.version !== version || !row.authorized || row.closed || row.suppressed) return false
        if (!operator && !row.identified && !row.hasInbound) return false
        if (operator ? row.scope !== 'demo' || row.owner !== 'human' || row.ownerRef !== operator : !eligible(row))
          return false
        const actor = operator ? 'human' : 'assistant'
        await append(client, config, row, actor, text)
        await event(client, row, 'message_saved', actor)
        return true
      })
    },

    takeover(ref: Ref, version: string, operator: string) {
      return locked(store, ref, async (client, row) => {
        if (ref.scope !== 'demo' || !row.authorized || row.closed || row.suppressed || version !== row.version) return false
        if (row.owner === 'human' && row.ownerRef !== null) return false
        await takeOver(client, row, operator)
        return true
      })
    },

    finish(ref: Ref, version: string) {
      return locked(store, ref, async (client, row) => {
        if (
          row.closed ||
          !row.authorized ||
          version !== row.version ||
          row.state === 'action_pending' ||
          row.state === 'needs_review'
        )
          return false
        await close(client, config, row, 'closed')
        return true
      })
    },

    async messages(ref: Ref) {
      const result = await pool.query<{
        sequence_no: string
        actor: string
        content_ciphertext: Buffer
        created_at: Date
      }>(
        `SELECT sequence_no,actor,content_ciphertext,m.created_at FROM messages m
         JOIN conversations c USING (tenant_id,conversation_id) JOIN tenants t USING (tenant_id,scope)
         WHERE tenant_id=$1 AND conversation_id=$2 AND scope=$3 AND disabled_at IS NULL AND revoked_at IS NULL
           AND (scope='demo' OR (credential_expires_at>now() AND session_expires_at>now()))
           AND content_ciphertext IS NOT NULL AND (purge_after IS NULL OR purge_after>now()) ORDER BY sequence_no`,
        [ref.tenant, ref.id, ref.scope],
      )
      return result.rows.map(m => ({
        sequence: m.sequence_no,
        actor: m.actor,
        createdAt: m.created_at,
        text: config.open('message', [ref.tenant, ref.id, m.sequence_no, m.actor], m.content_ciphertext),
      }))
    },

    async timeline(ref: Tenant, ndr: string) {
      return (
        await pool.query(
          `SELECT event_id,event_type,actor,conversation_id,proposal_version,action_id,e.created_at
        FROM timeline_events e JOIN tenants USING (tenant_id)
        WHERE tenant_id=$1 AND scope=$2 AND disabled_at IS NULL AND ndr_id=$3 ORDER BY event_id`,
          [ref.tenant, ref.scope, ndr],
        )
      ).rows
    },

    async purgeExpired() {
      const expired = await pool.query<Ref>(
        `SELECT tenant_id AS tenant,scope,conversation_id AS id FROM conversations
         WHERE scope='evaluator' AND ((credential_expires_at<=now() AND revoked_at IS NULL)
           OR (closed_at IS NULL AND (session_expires_at<=now() OR revoked_at IS NOT NULL)))`,
      )
      for (const ref of expired.rows) await retire(ref, false)
      return inTransaction(pool, async client => {
        await client.query(`DELETE FROM tms_rate_limits WHERE updated_at<now()-interval '1 day'
          AND coalesce(cooldown_until_ms,0)<=extract(epoch FROM now())*1000`)
        await client.query(`UPDATE messages SET content_ciphertext=NULL WHERE purge_after<=now()
          AND content_ciphertext IS NOT NULL`)
      })
    },
  }
}
