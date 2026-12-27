import type { PoolClient } from 'pg'
import { z } from 'zod'
import { storedLanguage } from '../conversation-intent.ts'
import { timelineEventSummary } from '../ops-timeline.ts'
import {
  actorLabels,
  cursorTimestampPattern,
  defaultMessagesLimit,
  defaultOpsPageSize,
  defaultTimelineLimit,
  uuidPattern,
  type EvidenceClassification,
  type OpsActionSummary,
  type OpsActor,
  type OpsCloseReason,
  type OpsConversationDetail,
  type OpsConversationSummary,
  type OpsJobSummary,
  type OpsLanguage,
  type OpsLanguageFilter,
  type OpsListActionStatus,
  type OpsListResponse,
  type OpsMessageItem,
  type OpsMessagesResponse,
  type OpsOwnerFilter,
  type OpsProposalSummary,
  type OpsQueue,
  type OpsQueueCounts,
  type OpsReadOnlyReason,
  type OpsState,
  type OpsTimelineItem,
  type OpsTimelineResponse,
} from '../../shared/ops.ts'
import type { OperatorSession } from './browser-operators.ts'
import { applyOperatorReadback } from './actions.ts'
import { configuredDemoCredential, resolveDemoCredential } from './credentials.ts'
import { sharedTmsReliability } from '../tms/reliability.ts'
import type { ReleaseTarget } from '../../shared/ops.ts'
import { conversations, releaseOwnership, takeOver } from './conversations.ts'
import { readOpsMetrics } from './ops-metrics.ts'
import { policy } from './protection.ts'
import { inTransaction, lockTenant, readConversation, type Store } from './records.ts'

const cursorSchema = z.strictObject({
  t: z.string().regex(cursorTimestampPattern),
  id: z.string().regex(uuidPattern),
})

function encodeCursor(cursorTs: string, id: string) {
  return Buffer.from(JSON.stringify({ t: cursorTs, id }), 'utf8').toString('base64url')
}

function isValidUtcMicrosecondTimestamp(value: string) {
  if (!cursorTimestampPattern.test(value)) return false
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(5, 7))
  const day = Number(value.slice(8, 10))
  const hour = Number(value.slice(11, 13))
  const minute = Number(value.slice(14, 16))
  const second = Number(value.slice(17, 19))
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!
  return day <= daysInMonth
}

export function decodeCursor(raw: string): { t: string; id: string } | null {
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')))
    if (!parsed.success) return null
    if (!isValidUtcMicrosecondTimestamp(parsed.data.t)) return null
    return parsed.data
  } catch {
    return null
  }
}

export type OpsListInput = {
  queue?: OpsQueue
  awb?: string
  brand?: string
  reason?: string
  state?: OpsState
  language?: OpsLanguageFilter
  owner?: OpsOwnerFilter
  limit?: number
  cursor?: { t: string; id: string }
}

type RawSummaryRow = {
  conversation_id: string
  awb: string
  brand: string | null
  reason_code: string
  language: string | null
  state: OpsState
  close_reason: OpsCloseReason | null
  owner: 'bot' | 'human'
  owner_ref: string | null
  attempted_at: Date
  updated_at: Date
  cursor_ts: string
  last_inbound_at: Date | null
  version: string
  suppressed: boolean
  has_uncertain_or_blocked_action: boolean
  has_review_job: boolean
  act_kind: OpsActionSummary['kind'] | null
  act_state: OpsActionSummary['state'] | null
  act_block_reason: OpsActionSummary['block_reason'] | null
  act_outcome_code: string | null
  act_evidence_source: OpsActionSummary['evidence_source'] | null
  act_dispatch_started: boolean | null
  pending_opt_out_state: OpsActionSummary['state'] | null
}

type RawDetailRow = RawSummaryRow & {
  ndr_id: string
  preferred_language: string | null
  ndr_status: string | null
  revoked: boolean
  closed_at: Date | null
  current_proposal_version: number | null
}

type RawActionRow = {
  action_id: string
  kind: OpsActionSummary['kind']
  state: OpsActionSummary['state']
  outcome_code: string | null
  block_reason: OpsActionSummary['block_reason']
  evidence_source: OpsActionSummary['evidence_source']
  attempt_count: number
  dispatch_started: boolean
  created_at: Date
  updated_at: Date
  completed_at: Date | null
}

type RawProposalRow = {
  version: number
  kind: string
  status: string
  payload_ciphertext: Buffer
  expires_at: Date | null
}

type RawJobRow = {
  kind: OpsJobSummary['kind']
  state: OpsJobSummary['state']
  due_at: Date
  attempt_count: number
  cancel_reason: string | null
}

const suppressionExpr = (policyParam: string) =>
  `EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant_id=c.tenant_id AND s.policy_scope=${policyParam}
    AND ((s.target_type='customer' AND s.target_ref=n.customer_ref)
      OR (s.target_type='ndr' AND s.target_ndr_id=c.ndr_id)))`

const uncertainOrBlockedActionExpr =
  `EXISTS (SELECT 1 FROM actions a WHERE a.tenant_id=c.tenant_id
    AND (a.conversation_id=c.conversation_id OR (a.kind='opt_out' AND a.ndr_id=c.ndr_id))
    AND a.state IN ('uncertain','blocked'))`

const reviewJobExpr =
  `EXISTS (SELECT 1 FROM scheduled_jobs j WHERE j.tenant_id=c.tenant_id AND j.conversation_id=c.conversation_id
    AND j.state='review')`

function normalizeLang(value: string | null): OpsLanguage | null {
  return storedLanguage(value) ?? null
}

function classifyEvidence(row: RawActionRow): EvidenceClassification {
  if (row.state === 'succeeded') {
    if (row.evidence_source === 'keyed_receipt') return 'keyed_receipt'
    if (row.evidence_source === 'keyed_readback') return 'keyed_readback'
    if (row.evidence_source === 'sync_corroborated') return 'sync_corroborated'
    return 'none'
  }
  if (row.state === 'uncertain') return 'uncertain_dispatched'
  if (row.state === 'blocked') {
    return row.block_reason === 'authorization_required' ? 'blocked_auth' : 'blocked_review'
  }
  if (row.state === 'failed') {
    if (row.outcome_code === 'rejected') return 'rejected'
    if (row.outcome_code === 'cancelled') return 'cancelled'
    return 'none'
  }
  return row.dispatch_started ? 'uncertain_dispatched' : 'undispatched'
}

function projectSummary(row: RawSummaryRow, operatorId: string): OpsConversationSummary {
  const isSuppressed = row.suppressed || row.close_reason === 'stop'
  const ownerKind = row.owner === 'bot' ? 'bot' : row.owner_ref === null ? 'unassigned_human' : 'assigned_human'
  const actionStatus: OpsListActionStatus | null = row.act_kind && row.act_state ? {
    kind: row.act_kind,
    state: row.act_state,
    block_reason: row.act_block_reason,
    outcome_code: row.act_outcome_code,
    evidence_source: row.act_evidence_source,
    dispatch_started: Boolean(row.act_dispatch_started),
  } : null
  return {
    conversation_id: row.conversation_id,
    awb: row.awb,
    brand: row.brand,
    reason_code: row.reason_code,
    language: normalizeLang(row.language),
    state: row.state,
    close_reason: row.close_reason,
    owner: row.owner,
    owner_kind: ownerKind,
    owned_by_me: row.owner === 'human' && row.owner_ref === operatorId,
    attempted_at: row.attempted_at.toISOString(),
    last_activity_at: row.updated_at.toISOString(),
    last_inbound_at: row.last_inbound_at ? row.last_inbound_at.toISOString() : null,
    action_status: actionStatus,
    has_uncertain_or_blocked_action: row.has_uncertain_or_blocked_action,
    pending_opt_out_state: row.pending_opt_out_state,
    suppressed: isSuppressed,
    needs_review: row.state === 'needs_review' || row.has_uncertain_or_blocked_action || row.has_review_job,
    version: row.version,
  }
}

function projectPermissions(detail: OpsConversationSummary, revoked: boolean): OpsConversationDetail['permissions'] {
  const disabled = { can_unassign: false, can_return_to_bot: false }
  if (revoked) return { ...disabled, can_take_over: false, can_reply: false, read_only_reason: 'revoked' }
  if (detail.suppressed) return { ...disabled, can_take_over: false, can_reply: false, read_only_reason: 'suppressed' }
  if (detail.close_reason !== null || detail.state === 'closed' || detail.state === 'resolved') {
    return { ...disabled, can_take_over: false, can_reply: false, read_only_reason: 'closed' }
  }
  if (detail.owner === 'bot') {
    return { ...disabled, can_take_over: true, can_reply: false, read_only_reason: 'bot_owned_take_over_required' }
  }
  const can_return_to_bot = detail.state !== 'action_pending' && detail.state !== 'needs_review'
  if (detail.owner_kind === 'unassigned_human') {
    return { can_unassign: false, can_return_to_bot, can_take_over: true, can_reply: false, read_only_reason: 'unassigned_handoff_take_over_required' }
  }
  if (!detail.owned_by_me) {
    return { ...disabled, can_take_over: false, can_reply: false, read_only_reason: 'assigned_to_other_operator' }
  }
  return { can_unassign: true, can_return_to_bot,
    can_take_over: false, can_reply: true, read_only_reason: null }
}

const proposalPayloadSchema = z.object({
  kind: z.string(),
  date: z.string().optional(),
  slot: z.enum(['morning', 'afternoon', 'evening']).optional(),
  line: z.string().optional(),
  landmark: z.string().optional(),
  city: z.string().optional(),
  pin: z.string().optional(),
  rejectedPin: z.string().optional(),
})

function summarizeProposal(store: Store, tenant: string, conversationId: string, row: RawProposalRow | undefined): OpsProposalSummary | null {
  if (!row) return null
  const expiresAt = row.expires_at ? row.expires_at.toISOString() : null
  try {
    const raw = store.config.open('proposal', [tenant, conversationId, String(row.version), row.kind], row.payload_ciphertext)
    const parsed = proposalPayloadSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || parsed.data.kind !== row.kind) {
      return { version: row.version, kind: row.kind, status: row.status, expires_at: expiresAt, summary_unavailable: true }
    }
    const data = parsed.data
    if (data.kind === 'reattempt') {
      return {
        version: row.version,
        kind: 'reattempt',
        status: row.status,
        date: data.date ?? null,
        slot: data.slot ?? null,
        expires_at: expiresAt,
      }
    }
    if (data.kind === 'address_update') {
      // Never return raw house/street/landmark/city text in the summary projection.
      return {
        version: row.version,
        kind: 'address_update',
        status: row.status,
        has_line: Boolean(data.line?.trim()),
        has_landmark: Boolean(data.landmark?.trim()),
        has_city: Boolean(data.city?.trim()),
        pin: data.pin && /^[1-9]\d{5}$/.test(data.pin) ? data.pin : null,
        rejected_pin: data.rejectedPin && /^[1-9]\d{5}$/.test(data.rejectedPin) ? data.rejectedPin : null,
        expires_at: expiresAt,
      }
    }
    if (data.kind === 'prepaid' || data.kind === 'rto') {
      return { version: row.version, kind: data.kind, status: row.status, expires_at: expiresAt }
    }
    return { version: row.version, kind: row.kind, status: row.status, expires_at: expiresAt, summary_unavailable: true }
  } catch {
    return { version: row.version, kind: row.kind, status: row.status, expires_at: expiresAt, summary_unavailable: true }
  }
}

async function fetchDetailInClient(client: PoolClient, store: Store, session: OperatorSession, conversationId: string): Promise<OpsConversationDetail | null> {
  if (session.caseIds && !session.caseIds.includes(conversationId)) return null
  const { rows: [row] } = await client.query<RawDetailRow>(
    `SELECT c.conversation_id,n.ndr_id,n.awb,n.brand,n.reason_code,n.preferred_language,n.status AS ndr_status,
      c.language,c.state,c.close_reason,c.owner,c.owner_ref,n.attempted_at,c.updated_at,
      to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
      c.last_inbound_at,c.version::text,c.revoked_at IS NOT NULL AS revoked,c.closed_at,
      c.current_proposal_version,
      ${suppressionExpr('$3')} AS suppressed,
      ${uncertainOrBlockedActionExpr} AS has_uncertain_or_blocked_action,
      ${reviewJobExpr} AS has_review_job,
      act.kind AS act_kind,act.state AS act_state,act.block_reason AS act_block_reason,
      act.outcome_code AS act_outcome_code,act.evidence_source AS act_evidence_source,
      act.dispatch_started_at IS NOT NULL AS act_dispatch_started,
      opt.state AS pending_opt_out_state
    FROM conversations c
    JOIN ndr_events n USING (tenant_id,ndr_id)
    LEFT JOIN LATERAL (
      SELECT a.kind,a.state,a.block_reason,a.outcome_code,a.evidence_source,a.dispatch_started_at
      FROM actions a
      WHERE a.tenant_id=c.tenant_id AND a.conversation_id=c.conversation_id AND a.kind<>'opt_out'
      ORDER BY a.updated_at DESC,a.action_id DESC LIMIT 1
    ) act ON true
    LEFT JOIN LATERAL (
      SELECT a.state FROM actions a
      WHERE a.tenant_id=c.tenant_id AND a.ndr_id=c.ndr_id AND a.kind='opt_out'
      ORDER BY a.updated_at DESC,a.action_id DESC LIMIT 1
    ) opt ON true
    WHERE c.tenant_id=$1 AND c.scope='demo' AND c.conversation_id=$2`,
    [session.tenant, conversationId, policy],
  )
  if (!row) return null

  const summary = projectSummary(row, session.operatorId)
  const proposalResult = row.current_proposal_version !== null
    ? await client.query<RawProposalRow>(
      `SELECT version,kind,status,payload_ciphertext,expires_at
       FROM proposals
       WHERE tenant_id=$1 AND conversation_id=$2 AND version=$3 AND status IN ('draft','presented')`,
      [session.tenant, conversationId, row.current_proposal_version],
    )
    : { rows: [] as RawProposalRow[] }
  const actionsResult = await client.query<RawActionRow>(
    `SELECT action_id,kind,state,outcome_code,block_reason,evidence_source,attempt_count,
      dispatch_started_at IS NOT NULL AS dispatch_started,created_at,updated_at,completed_at
     FROM actions
     WHERE tenant_id=$1 AND (conversation_id=$2 OR (kind='opt_out' AND ndr_id=$3))
     ORDER BY updated_at DESC,action_id DESC LIMIT 20`,
    [session.tenant, conversationId, row.ndr_id],
  )
  const jobsResult = await client.query<RawJobRow>(
    `SELECT kind,state,due_at,attempt_count,cancel_reason
     FROM scheduled_jobs
     WHERE tenant_id=$1 AND conversation_id=$2
     ORDER BY created_at DESC,job_id DESC LIMIT 10`,
    [session.tenant, conversationId],
  )

  const actions: OpsActionSummary[] = actionsResult.rows.map(item => ({
    action_id: item.action_id,
    kind: item.kind,
    state: item.state,
    outcome_code: item.outcome_code,
    block_reason: item.block_reason,
    evidence_source: item.evidence_source,
    evidence_classification: classifyEvidence(item),
    attempt_count: item.attempt_count,
    dispatch_started: item.dispatch_started,
    is_opt_out: item.kind === 'opt_out',
    created_at: item.created_at.toISOString(),
    updated_at: item.updated_at.toISOString(),
    completed_at: item.completed_at ? item.completed_at.toISOString() : null,
  }))

  const jobs: OpsJobSummary[] = jobsResult.rows.map(job => ({
    kind: job.kind,
    state: job.state,
    due_at: job.due_at.toISOString(),
    attempt_count: job.attempt_count,
    cancel_reason: job.cancel_reason,
  }))

  const permissions = projectPermissions(summary, row.revoked)
  return {
    ...summary,
    preferred_language: normalizeLang(row.preferred_language),
    current_language: normalizeLang(row.language),
    ndr_status: row.ndr_status,
    revoked: row.revoked,
    closed_at: row.closed_at ? row.closed_at.toISOString() : null,
    proposal: summarizeProposal(store, session.tenant, conversationId, proposalResult.rows[0]),
    actions,
    jobs,
    permissions,
  }
}

export type OpsTakeoverResult =
  | { kind: 'unauthorized' }
  | { kind: 'missing' }
  | { kind: 'conflict'; reason: 'version_conflict' | 'review_required' | 'already_assigned' | 'suppressed' | 'closed' | 'revoked' }
  | { kind: 'ok'; changed: boolean; conversation: OpsConversationDetail }

export type OpsReplyResult =
  | { kind: 'unauthorized' }
  | { kind: 'missing' }
  | { kind: 'forbidden'; reason: 'not_owner' }
  | { kind: 'conflict'; reason: 'version_conflict' | 'ownership_conflict' | 'suppressed' | 'closed' | 'revoked' }
  | { kind: 'ok'; message: OpsMessageItem; conversation_version: string; conversation_state: OpsState }

function mapLanguagePredicate(language: OpsLanguageFilter) {
  switch (language) {
    case 'missing': return 'c.language IS NULL'
    case 'en': return `lower(c.language) IN ('en','english')`
    case 'hi': return `lower(c.language) IN ('hi','hindi','हिंदी','हिन्दी')`
    case 'ta': return `lower(c.language) IN ('ta','tamil','தமிழ்')`
    case 'hinglish': return `lower(c.language)='hinglish'`
  }
}

export function opsStore(
  store: Store,
  resolveOperatorInTransaction: (client: PoolClient, token?: string, lock?: boolean) => Promise<OperatorSession | null>,
) {
  async function withReadSession<T>(token: string | undefined, work: (client: PoolClient, session: OperatorSession) => Promise<T>) {
    return inTransaction(store.pool, async client => {
      await client.query('SET TRANSACTION READ ONLY')
      const session = await resolveOperatorInTransaction(client, token, false)
      if (!session) return { authenticated: false as const }
      return { authenticated: true as const, value: await work(client, session) }
    })
  }

  async function withLockedOperator<T>(
    token: string | undefined,
    precheck: OperatorSession,
    work: (client: PoolClient, session: OperatorSession) => Promise<T>,
    onUnauthorized: T,
  ): Promise<T> {
    return inTransaction(store.pool, async client => {
      try {
        await lockTenant(client, { tenant: precheck.tenant, scope: 'demo' })
      } catch (error) {
        if (error instanceof Error && error.message === 'Tenant unavailable') return onUnauthorized
        throw error
      }
      // Recheck operator session, disablement, revocation and tenant binding after acquiring tenant lock.
      const session = await resolveOperatorInTransaction(client, token, true)
      if (!session || session.tenant !== precheck.tenant || session.operatorId !== precheck.operatorId) return onUnauthorized
      return work(client, session)
    })
  }

  async function metrics(token: string | undefined) {
    const result = await withReadSession(token, readOpsMetrics)
    return result.authenticated ? result.value : null
  }

  async function list(token: string | undefined, input: OpsListInput): Promise<OpsListResponse | null> {
    const result = await withReadSession(token, async (client, session) => {
      const limit = input.limit ?? defaultOpsPageSize
      const params: unknown[] = [session.tenant, policy]
      const add = (value: unknown) => {
        params.push(value)
        return `$${params.length}`
      }
      let operatorParam: string | undefined
      const opParam = () => (operatorParam ??= add(session.operatorId))
      const conditions: string[] = ['c.tenant_id=$1', "c.scope='demo'"]
      if (session.caseIds) conditions.push(`c.conversation_id=ANY(${add(session.caseIds)}::uuid[])`)
      const suppressed = suppressionExpr('$2')
      const needsReview = `(c.state='needs_review' OR ${uncertainOrBlockedActionExpr} OR ${reviewJobExpr})`

      switch (input.queue ?? 'all') {
        case 'needs_review': conditions.push(needsReview); break
        case 'unassigned_handoffs': conditions.push(`c.closed_at IS NULL AND NOT (${suppressed}) AND c.owner='human' AND c.owner_ref IS NULL`); break
        case 'mine': conditions.push(`c.owner='human' AND c.owner_ref=${opParam()}`); break
        case 'waiting_customer': conditions.push(`c.closed_at IS NULL AND NOT (${suppressed}) AND c.owner='bot' AND c.state IN ('open','collecting','awaiting_confirmation')`); break
        case 'resolved': conditions.push(`c.state='resolved'`); break
        case 'suppressed': conditions.push(`(${suppressed} OR c.close_reason='stop')`); break
        case 'all': break
      }

      if (input.awb !== undefined) conditions.push(`n.awb=${add(input.awb)}`)
      if (input.brand !== undefined) conditions.push(`n.brand=${add(input.brand)}`)
      if (input.reason !== undefined) conditions.push(`n.reason_code=${add(input.reason)}`)
      if (input.state !== undefined) conditions.push(`c.state=${add(input.state)}`)
      if (input.language !== undefined) conditions.push(mapLanguagePredicate(input.language))
      if (input.owner !== undefined) {
        switch (input.owner) {
          case 'bot': conditions.push("c.owner='bot'"); break
          case 'human': conditions.push("c.owner='human'"); break
          case 'human_unassigned': conditions.push("c.owner='human' AND c.owner_ref IS NULL"); break
          case 'human_assigned': conditions.push("c.owner='human' AND c.owner_ref IS NOT NULL"); break
          case 'mine': conditions.push(`c.owner='human' AND c.owner_ref=${opParam()}`); break
        }
      }
      if (input.cursor) {
        const tsParam = add(input.cursor.t)
        const idParam = add(input.cursor.id)
        conditions.push(`(c.updated_at,c.conversation_id)<(${tsParam}::timestamptz,${idParam}::uuid)`)
      }

      const limitParam = add(limit + 1)
      const rowsResult = await client.query<RawSummaryRow>(
        `SELECT c.conversation_id,n.awb,n.brand,n.reason_code,c.language,c.state,c.close_reason,
          c.owner,c.owner_ref,n.attempted_at,c.updated_at,
          to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
          c.last_inbound_at,c.version::text,
          ${suppressed} AS suppressed,
          ${uncertainOrBlockedActionExpr} AS has_uncertain_or_blocked_action,
          ${reviewJobExpr} AS has_review_job,
          act.kind AS act_kind,act.state AS act_state,act.block_reason AS act_block_reason,
          act.outcome_code AS act_outcome_code,act.evidence_source AS act_evidence_source,
          act.dispatch_started_at IS NOT NULL AS act_dispatch_started,
          opt.state AS pending_opt_out_state
        FROM conversations c
        JOIN ndr_events n USING (tenant_id,ndr_id)
        LEFT JOIN LATERAL (
          SELECT a.kind,a.state,a.block_reason,a.outcome_code,a.evidence_source,a.dispatch_started_at
          FROM actions a
          WHERE a.tenant_id=c.tenant_id AND a.conversation_id=c.conversation_id AND a.kind<>'opt_out'
          ORDER BY a.updated_at DESC,a.action_id DESC LIMIT 1
        ) act ON true
        LEFT JOIN LATERAL (
          SELECT a.state FROM actions a
          WHERE a.tenant_id=c.tenant_id AND a.ndr_id=c.ndr_id AND a.kind='opt_out'
          ORDER BY a.updated_at DESC,a.action_id DESC LIMIT 1
        ) opt ON true
        WHERE ${conditions.join(' AND ')}
        ORDER BY c.updated_at DESC,c.conversation_id DESC
        LIMIT ${limitParam}`,
        params,
      )
      const countsResult = await client.query<Record<OpsQueue, string>>(
        `WITH scoped AS (
          SELECT c.state,c.close_reason,c.closed_at,c.owner,c.owner_ref,
            ${suppressed} AS is_suppressed,
            (${needsReview}) AS is_review
          FROM conversations c
          JOIN ndr_events n USING (tenant_id,ndr_id)
          WHERE c.tenant_id=$1 AND c.scope='demo' AND ($4::uuid[] IS NULL OR c.conversation_id=ANY($4))
        )
        SELECT
          count(*)::text AS "all",
          count(*) FILTER (WHERE is_review)::text AS needs_review,
          count(*) FILTER (WHERE closed_at IS NULL AND NOT is_suppressed AND owner='human' AND owner_ref IS NULL)::text AS unassigned_handoffs,
          count(*) FILTER (WHERE owner='human' AND owner_ref=$3)::text AS mine,
          count(*) FILTER (WHERE closed_at IS NULL AND NOT is_suppressed AND owner='bot' AND state IN ('open','collecting','awaiting_confirmation'))::text AS waiting_customer,
          count(*) FILTER (WHERE state='resolved')::text AS resolved,
          count(*) FILTER (WHERE is_suppressed OR close_reason='stop')::text AS suppressed
        FROM scoped`,
        [session.tenant, policy, session.operatorId, session.caseIds ?? null],
      )
      const brandsResult = await client.query<{ brand: string }>(
        `SELECT DISTINCT n.brand FROM conversations c JOIN ndr_events n USING (tenant_id,ndr_id)
         WHERE c.tenant_id=$1 AND c.scope='demo' AND ($2::uuid[] IS NULL OR c.conversation_id=ANY($2)) AND n.brand IS NOT NULL AND n.brand<>''
         ORDER BY n.brand LIMIT 50`,
        [session.tenant, session.caseIds ?? null],
      )

      const hasMore = rowsResult.rows.length > limit
      const pageRows = hasMore ? rowsResult.rows.slice(0, limit) : rowsResult.rows
      const last = pageRows.at(-1)
      const rawCounts = countsResult.rows[0]
      const queueCounts: OpsQueueCounts = {
        all: Number(rawCounts?.all ?? 0),
        needs_review: Number(rawCounts?.needs_review ?? 0),
        unassigned_handoffs: Number(rawCounts?.unassigned_handoffs ?? 0),
        mine: Number(rawCounts?.mine ?? 0),
        waiting_customer: Number(rawCounts?.waiting_customer ?? 0),
        resolved: Number(rawCounts?.resolved ?? 0),
        suppressed: Number(rawCounts?.suppressed ?? 0),
      }
      return {
        conversations: pageRows.map(row => projectSummary(row, session.operatorId)),
        next_cursor: hasMore && last ? encodeCursor(last.cursor_ts, last.conversation_id) : null,
        has_more: hasMore,
        queue_counts: queueCounts,
        brands: brandsResult.rows.map(row => row.brand),
      }
    })
    return result.authenticated ? result.value : null
  }

  async function detail(token: string | undefined, conversationId: string): Promise<{ kind: 'unauthorized' } | { kind: 'missing' } | { kind: 'ok'; conversation: OpsConversationDetail }> {
    const result = await withReadSession(token, (client, session) => fetchDetailInClient(client, store, session, conversationId))
    if (!result.authenticated) return { kind: 'unauthorized' }
    if (!result.value) return { kind: 'missing' }
    return { kind: 'ok', conversation: result.value }
  }

  async function messages(
    token: string | undefined,
    conversationId: string,
    input: { after_seq?: string; before_seq?: string; limit?: number },
  ): Promise<{ kind: 'unauthorized' } | { kind: 'missing' } | { kind: 'ok'; data: OpsMessagesResponse }> {
    const limit = input.limit ?? defaultMessagesLimit
    const result = await withReadSession(token, async (client, session) => {
      if (session.caseIds && !session.caseIds.includes(conversationId)) return null
      const check = await client.query('SELECT 1 FROM conversations WHERE tenant_id=$1 AND scope=\'demo\' AND conversation_id=$2',
        [session.tenant, conversationId])
      if (!check.rowCount) return null

      type MsgRow = {
        sequence_no: string
        actor: OpsActor
        content_ciphertext: Buffer | null
        language: string | null
        proposal_version: number | null
        created_at: Date
        purged: boolean
      }
      let rows: MsgRow[]
      let hasOlder = false
      let hasMore = false
      if (input.after_seq) {
        const res = await client.query<MsgRow>(
          `SELECT m.sequence_no::text,m.actor,m.content_ciphertext,m.language,m.proposal_version,m.created_at,
            (m.content_ciphertext IS NULL OR (m.purge_after IS NOT NULL AND m.purge_after<=clock_timestamp())) AS purged
           FROM messages m
           WHERE m.tenant_id=$1 AND m.conversation_id=$2 AND m.sequence_no>$3::bigint
           ORDER BY m.sequence_no ASC LIMIT $4`,
          [session.tenant, conversationId, input.after_seq, limit + 1],
        )
        hasMore = res.rows.length > limit
        rows = hasMore ? res.rows.slice(0, limit) : res.rows
      } else if (input.before_seq) {
        const res = await client.query<MsgRow>(
          `SELECT m.sequence_no::text,m.actor,m.content_ciphertext,m.language,m.proposal_version,m.created_at,
            (m.content_ciphertext IS NULL OR (m.purge_after IS NOT NULL AND m.purge_after<=clock_timestamp())) AS purged
           FROM messages m
           WHERE m.tenant_id=$1 AND m.conversation_id=$2 AND m.sequence_no<$3::bigint
           ORDER BY m.sequence_no DESC LIMIT $4`,
          [session.tenant, conversationId, input.before_seq, limit + 1],
        )
        hasOlder = res.rows.length > limit
        rows = (hasOlder ? res.rows.slice(0, limit) : res.rows).reverse()
      } else {
        const res = await client.query<MsgRow>(
          `SELECT m.sequence_no::text,m.actor,m.content_ciphertext,m.language,m.proposal_version,m.created_at,
            (m.content_ciphertext IS NULL OR (m.purge_after IS NOT NULL AND m.purge_after<=clock_timestamp())) AS purged
           FROM messages m
           WHERE m.tenant_id=$1 AND m.conversation_id=$2
           ORDER BY m.sequence_no DESC LIMIT $3`,
          [session.tenant, conversationId, limit + 1],
        )
        hasOlder = res.rows.length > limit
        rows = (hasOlder ? res.rows.slice(0, limit) : res.rows).reverse()
      }

      const items: OpsMessageItem[] = rows.map(row => {
        const base = {
          sequence: row.sequence_no,
          actor: row.actor,
          actor_label: actorLabels[row.actor],
          created_at: row.created_at.toISOString(),
          proposal_version: row.proposal_version,
          language: normalizeLang(row.language),
        }
        if (row.purged || !row.content_ciphertext) {
          return { ...base, text: null, purged: true }
        }
        try {
          const text = store.config.open('message', [session.tenant, conversationId, row.sequence_no, row.actor], row.content_ciphertext)
          return { ...base, text, purged: false }
        } catch {
          return { ...base, text: null, purged: false, unavailable: true }
        }
      })

      return {
        messages: items,
        has_older: hasOlder,
        has_more: hasMore,
        oldest_seq: items[0]?.sequence ?? null,
        newest_seq: items.at(-1)?.sequence ?? null,
      }
    })
    if (!result.authenticated) return { kind: 'unauthorized' }
    if (!result.value) return { kind: 'missing' }
    return { kind: 'ok', data: result.value }
  }

  async function timeline(
    token: string | undefined,
    conversationId: string,
    input: { after_event_id?: string; limit?: number },
  ): Promise<{ kind: 'unauthorized' } | { kind: 'missing' } | { kind: 'ok'; data: OpsTimelineResponse }> {
    const limit = input.limit ?? defaultTimelineLimit
    const result = await withReadSession(token, async (client, session) => {
      if (session.caseIds && !session.caseIds.includes(conversationId)) return null
      const { rows: [conv] } = await client.query<{ ndr_id: string }>(
        `SELECT ndr_id FROM conversations WHERE tenant_id=$1 AND scope='demo' AND conversation_id=$2`,
        [session.tenant, conversationId],
      )
      if (!conv) return null
      const params: unknown[] = [session.tenant, conv.ndr_id]
      let cursorClause = ''
      if (input.after_event_id) {
        params.push(input.after_event_id)
        cursorClause = ` AND e.event_id>$${params.length}::bigint`
      }
      params.push(limit + 1)
      const res = await client.query<{
        event_id: string
        event_type: string
        actor: OpsActor
        conversation_id: string | null
        proposal_version: number | null
        action_id: string | null
        created_at: Date
      }>(
        `SELECT e.event_id::text,e.event_type,e.actor,e.conversation_id,e.proposal_version,e.action_id,e.created_at
         FROM timeline_events e
         WHERE e.tenant_id=$1 AND e.ndr_id=$2${cursorClause}
         ORDER BY e.event_id ASC LIMIT $${params.length}`,
        params,
      )
      const hasMore = res.rows.length > limit
      const slice = hasMore ? res.rows.slice(0, limit) : res.rows
      const events: OpsTimelineItem[] = []
      for (const row of slice) {
        const summary = timelineEventSummary(row.event_type)
        if (!summary) continue
        events.push({
          event_id: row.event_id,
          event_type: row.event_type,
          summary,
          actor: row.actor,
          actor_label: actorLabels[row.actor],
          conversation_id: row.conversation_id,
          proposal_version: row.proposal_version,
          action_id: row.action_id,
          created_at: row.created_at.toISOString(),
        })
      }
      return {
        events,
        has_more: hasMore,
        newest_event_id: slice.at(-1)?.event_id ?? null,
      }
    })
    if (!result.authenticated) return { kind: 'unauthorized' }
    if (!result.value) return { kind: 'missing' }
    return { kind: 'ok', data: result.value }
  }

  async function takeover(
    token: string | undefined,
    precheck: OperatorSession,
    conversationId: string,
    expectedVersion: string,
  ): Promise<OpsTakeoverResult> {
    return withLockedOperator<OpsTakeoverResult>(token, precheck, async (client, session) => {
      if (session.caseIds && !session.caseIds.includes(conversationId)) return { kind: 'missing' }
      const ref = { tenant: session.tenant, scope: 'demo' as const, id: conversationId }
      const row = await readConversation(client, ref, true)
      if (!row) return { kind: 'missing' }
      if (!row.authorized) return { kind: 'conflict', reason: 'revoked' }
      if (row.suppressed) return { kind: 'conflict', reason: 'suppressed' }
      if (row.closed) return { kind: 'conflict', reason: 'closed' }
      if (row.owner === 'human' && row.ownerRef !== null && row.ownerRef !== session.operatorId) {
        return { kind: 'conflict', reason: 'already_assigned' }
      }
      if (row.version !== expectedVersion) {
        return { kind: 'conflict', reason: 'version_conflict' }
      }
      if (row.owner === 'human' && row.ownerRef === session.operatorId) {
        const current = await fetchDetailInClient(client, store, session, conversationId)
        if (!current) return { kind: 'missing' }
        return { kind: 'ok', changed: false, conversation: current }
      }
      await takeOver(client, row, session.operatorId)
      const updated = await fetchDetailInClient(client, store, session, conversationId)
      if (!updated) return { kind: 'missing' }
      return { kind: 'ok', changed: true, conversation: updated }
    }, { kind: 'unauthorized' })
  }

  async function unassign(token: string | undefined, operator: OperatorSession, id: string,
    version: string, target: ReleaseTarget) {
    type Result = OpsTakeoverResult | { kind: 'forbidden'; reason: 'not_owner' }
    return withLockedOperator<Result>(token, operator, async (client, session) => {
      if (session.caseIds && !session.caseIds.includes(id)) return { kind: 'missing' }
      const row = await readConversation(client, { tenant: session.tenant, scope: 'demo', id }, true)
      if (!row) return { kind: 'missing' }
      if (!row.authorized) return { kind: 'conflict', reason: 'revoked' }
      if (row.suppressed) return { kind: 'conflict', reason: 'suppressed' }
      if (row.closed || row.state === 'closed' || row.state === 'resolved') return { kind: 'conflict', reason: 'closed' }
      if (row.version !== version) return { kind: 'conflict', reason: 'version_conflict' }
      const queued = row.owner === 'human' && row.ownerRef === null
      if (row.owner !== 'human' || (row.ownerRef !== session.operatorId && !(queued && target === 'bot')))
        return { kind: 'forbidden', reason: 'not_owner' }
      if (target === 'bot' && (row.state === 'action_pending' || row.state === 'needs_review'))
        return { kind: 'conflict', reason: 'review_required' }
      await releaseOwnership(client, row, target === 'bot')
      const conversation = await fetchDetailInClient(client, store, session, id)
      if (!conversation) throw Error('Release unavailable')
      return { kind: 'ok', changed: true, conversation }
    }, { kind: 'unauthorized' })
  }

  async function canSync(token: string | undefined, operator: OperatorSession) {
    return withLockedOperator(token, operator, async (client, session) => {
      if (session.caseIds) return false
      const configured = configuredDemoCredential()
      const binding = store.demoCredential ?? configured
      return configured?.apiKey === binding?.apiKey && configured?.tenant === session.tenant &&
        (await resolveDemoCredential({ tenant: session.tenant, scope: 'demo' }, client, store.config, binding)).kind === 'resolved'
    }, false)
  }

  async function reconcile(token: string | undefined, operator: OperatorSession, id: string, version: string,
    transport: Pick<typeof sharedTmsReliability, 'readShipment'> = sharedTmsReliability) {
    type Result = { kind: 'unauthorized' | 'forbidden' | 'conflict' } |
      { kind: 'ready'; key: string; awb: string; snapshot: string } |
      { kind: 'ok'; results: { action_id: string; reason: string }[] }
    const check = (previous?: Extract<Result, { kind: 'ready' }>, read?: Awaited<ReturnType<typeof transport.readShipment>>) =>
      withLockedOperator<Result>(token, operator, async (client, session) => {
        if (session.caseIds) return { kind: 'forbidden' }
        const ref = { tenant: session.tenant, scope: 'demo' as const, id }
        const row = await readConversation(client, ref, true)
        if (!row?.authorized) return { kind: 'forbidden' }
        if (row.version !== version) return { kind: 'conflict' }
        const credential = await resolveDemoCredential(ref, client, store.config, store.demoCredential)
        if (credential.kind !== 'resolved') return { kind: 'forbidden' }
        const { rows: [ndr] } = await client.query<{ awb: string; snapshot: string }>(
          `SELECT n.awb, string_agg(concat_ws(':',a.action_id,a.state,a.attempt_count),',' ORDER BY a.action_id) snapshot
           FROM ndr_events n JOIN actions a USING (tenant_id,ndr_id)
           WHERE n.tenant_id=$1 AND n.ndr_id=$2 AND (a.conversation_id=$3 OR (a.kind='opt_out' AND a.conversation_id IS NULL))
             AND a.state IN ('uncertain','blocked','pending') GROUP BY n.awb`, [row.tenant, row.ndr, id])
        if (!ndr) return { kind: 'conflict' }
        if (!previous || !read) return { kind: 'ready', key: credential.key, ...ndr }
        if (previous.key !== credential.key || previous.awb !== ndr.awb || previous.snapshot !== ndr.snapshot)
          return { kind: 'conflict' }
        const results = await applyOperatorReadback(client, store, row, ndr.awb, read, previous.snapshot)
        return results ? { kind: 'ok', results } : { kind: 'conflict' }
      }, { kind: 'unauthorized' })
    const target = await check()
    if (target.kind !== 'ready') return target
    const read = await transport.readShipment(fetch, target.key, target.awb, {
      priority: 'background', maxAttempts: 1, stopOn429: true, deferRateLimit: true,
    })
    return check(target, read)
  }

  async function reply(
    token: string | undefined,
    precheck: OperatorSession,
    conversationId: string,
    expectedVersion: string,
    text: string,
    language?: OpsLanguage,
  ): Promise<OpsReplyResult> {
    return withLockedOperator<OpsReplyResult>(token, precheck, async (client, session) => {
      if (session.caseIds && !session.caseIds.includes(conversationId)) return { kind: 'missing' }
      const ref = { tenant: session.tenant, scope: 'demo' as const, id: conversationId }
      const row = await readConversation(client, ref, true)
      if (!row) return { kind: 'missing' }
      if (!row.authorized) return { kind: 'conflict', reason: 'revoked' }
      if (row.suppressed) return { kind: 'conflict', reason: 'suppressed' }
      if (row.closed) return { kind: 'conflict', reason: 'closed' }
      if (row.owner === 'human' && row.ownerRef !== null && row.ownerRef !== session.operatorId) {
        return { kind: 'forbidden', reason: 'not_owner' }
      }
      if (row.owner !== 'human' || row.ownerRef !== session.operatorId) {
        return { kind: 'conflict', reason: 'ownership_conflict' }
      }
      if (row.version !== expectedVersion) {
        return { kind: 'conflict', reason: 'version_conflict' }
      }
      const chat = conversations(store.pool, store.config, { ...store, transactionClient: client })
      const ok = await chat.reply(ref, expectedVersion, text, session.operatorId)
      if (!ok) return { kind: 'conflict', reason: 'version_conflict' }
      const after = await readConversation(client, ref, false)
      if (!after) return { kind: 'missing' }
      const { rows: [saved] } = await client.query<{ created_at: Date }>(
        'SELECT created_at FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND sequence_no=$3',
        [session.tenant, conversationId, row.sequence],
      )
      return {
        kind: 'ok',
        message: {
          sequence: row.sequence,
          actor: 'human',
          actor_label: actorLabels.human,
          created_at: (saved?.created_at ?? after.databaseTime).toISOString(),
          proposal_version: null,
          language: language ?? normalizeLang(after.language),
          text,
          purged: false,
        },
        conversation_version: after.version,
        conversation_state: after.state,
      }
    }, { kind: 'unauthorized' })
  }

  return { metrics, list, detail, messages, timeline, takeover, unassign, reconcile, canSync, reply }
}
