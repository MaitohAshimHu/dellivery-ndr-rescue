import type { PoolClient } from 'pg'
import { opsMetricsResponseSchema, type OpsMetricsResponse } from '../../shared/ops.ts'
import { estimatedCost } from '../cost.ts'
import { openingReasons } from '../ndr-policy.ts'
import type { OperatorSession } from './browser-operators.ts'
import { policy } from './protection.ts'

// Each input to cases has at most one row per tenant + NDR. Neither a receipt
// message nor a terminal inbox badge establishes the outcome of a dispatch.
const metricsSql = `
  WITH chats AS (
    SELECT c.tenant_id,c.ndr_id,
      min(m.created_at) AS opened_at,
      bool_or(c.closed_at IS NULL AND c.revoked_at IS NULL) AS active,
      bool_or(c.state='needs_review' OR EXISTS (
        SELECT FROM scheduled_jobs j WHERE j.tenant_id=c.tenant_id AND j.conversation_id=c.conversation_id AND j.state='review'
      )) AS review,
      bool_or(c.owner='human' AND c.owner_ref IS NULL AND c.closed_at IS NULL AND c.revoked_at IS NULL) AS unassigned,
      bool_or(c.close_reason='rto') AS return_label
    FROM conversations c
    LEFT JOIN messages m ON m.tenant_id=c.tenant_id AND m.conversation_id=c.conversation_id
      AND m.sequence_no=1 AND m.actor IN ('assistant','human') AND m.proposal_version IS NULL
    WHERE c.tenant_id=$1 AND c.scope='demo' AND ($4::uuid[] IS NULL OR c.conversation_id=ANY($4))
    GROUP BY c.tenant_id,c.ndr_id
  ), confirmations AS (
    SELECT tenant_id,ndr_id,
      count(*) FILTER (WHERE kind='prepaid') AS links,
      min(completed_at) FILTER (WHERE kind='rto') AS rto_confirmed_at,
      min(completed_at) FILTER (WHERE kind IN ('reattempt','address_update')) AS recovered_at
    FROM actions
    WHERE tenant_id=$1 AND ($4::uuid[] IS NULL OR conversation_id=ANY($4)) AND state='succeeded' AND outcome_code='confirmed'
      AND dispatch_started_at IS NOT NULL AND (
        (kind='reattempt' AND payload_version=1)
        OR (kind='address_update' AND address_wire AND evidence_source IS NOT NULL)
        OR (kind IN ('rto','prepaid') AND delivery_wire AND evidence_source IS NOT NULL)
      )
    GROUP BY tenant_id,ndr_id
  ), cases AS (
    SELECT n.attempted_at,c.opened_at,a.links,c.unassigned,
      CASE WHEN n.reason_code=ANY($3::text[]) THEN n.reason_code ELSE 'OTHER' END AS reason,
      CASE WHEN lower(n.preferred_language) IN ('en','english') THEN 'en'
        WHEN lower(n.preferred_language) IN ('hi','hindi','हिंदी','हिन्दी') THEN 'hi'
        WHEN lower(n.preferred_language) IN ('ta','tamil','தமிழ்') THEN 'ta'
        WHEN lower(n.preferred_language)='hinglish' THEN 'hinglish' ELSE 'missing' END AS lang,
      (customer_stop.target_ref IS NOT NULL OR ndr_stop.target_ndr_id IS NOT NULL) AS suppressed,
      (c.review OR EXISTS (SELECT FROM actions x WHERE x.tenant_id=n.tenant_id AND x.ndr_id=n.ndr_id
        AND x.state IN ('blocked','uncertain') AND ($4::uuid[] IS NULL OR x.conversation_id=ANY($4)))) AS review,
      n.customer_ref IS NOT NULL AND n.reason_code=ANY($3::text[]) AND lower(n.status)='open' AS supported,
      (c.ndr_id IS NULL OR c.active)
        AND customer_stop.target_ref IS NULL AND ndr_stop.target_ndr_id IS NULL AS available,
      a.rto_confirmed_at IS NOT NULL AS rto,
      -- A conflicting RTO badge can veto a recovery, but cannot prove a return instruction.
      coalesce(a.rto_confirmed_at,CASE WHEN c.return_label IS NOT TRUE THEN a.recovered_at END) AS resolved_at
    FROM ndr_events n JOIN tenants t USING (tenant_id)
    LEFT JOIN chats c USING (tenant_id,ndr_id)
    LEFT JOIN confirmations a USING (tenant_id,ndr_id)
    -- Customer references are unique per policy and target type. NDR targets need deduplication.
    LEFT JOIN suppressions customer_stop ON customer_stop.tenant_id=n.tenant_id
      AND customer_stop.policy_scope=$2 AND customer_stop.target_type='customer'
      AND customer_stop.target_ref=n.customer_ref
    LEFT JOIN (
      SELECT DISTINCT target_ndr_id FROM suppressions
      WHERE tenant_id=$1 AND policy_scope=$2 AND target_type='ndr' AND target_ndr_id IS NOT NULL
    ) ndr_stop ON ndr_stop.target_ndr_id=n.ndr_id
    WHERE n.tenant_id=$1 AND ($4::uuid[] IS NULL OR c.ndr_id IS NOT NULL) AND t.scope='demo' AND t.disabled_at IS NULL AND t.credential_fingerprint IS NOT NULL
  ), measured AS (
    SELECT *,
      supported AND available AND resolved_at IS NULL AS pending,
      CASE WHEN isfinite(attempted_at) AND resolved_at BETWEEN attempted_at AND statement_timestamp()
        THEN extract(epoch FROM resolved_at) - extract(epoch FROM attempted_at) END AS seconds,
      supported AND isfinite(attempted_at) AND attempted_at<=statement_timestamp()
        AND (opened_at BETWEEN attempted_at AND statement_timestamp()
          OR (opened_at IS NULL AND available AND resolved_at IS NULL)) AS eligible
    FROM cases
  )
  SELECT statement_timestamp() AS as_of,
    coalesce(sum(links),0)::float8 AS prepaid_links_sent,
    count(*) FILTER (WHERE review)::float8 AS needs_review_cases,
    count(*) FILTER (WHERE unassigned AND NOT suppressed)::float8 AS unassigned_handoff_cases,
    count(*) FILTER (WHERE suppressed)::float8 AS suppressed_cases,
    json_build_object('en',count(*) FILTER (WHERE lang='en'),'hinglish',count(*) FILTER (WHERE lang='hinglish'),
      'hi',count(*) FILTER (WHERE lang='hi'),'ta',count(*) FILTER (WHERE lang='ta'),
      'missing',count(*) FILTER (WHERE lang='missing')) AS by_language,
    (SELECT coalesce(json_object_agg(reason, breakdown),'{}'::json) FROM (
      SELECT reason,json_build_object('total',count(*),'contacted',count(opened_at),'resolved',count(resolved_at),
        'rescued',count(*) FILTER (WHERE resolved_at IS NOT NULL AND NOT rto)) AS breakdown
      FROM measured GROUP BY reason ORDER BY reason
    ) reasons) AS by_reason,
    count(*)::float8 AS total_cases,
    count(opened_at)::float8 AS contacted_cases,
    count(resolved_at)::float8 AS resolved_cases,
    count(*) FILTER (WHERE rto)::float8 AS confirmed_rto_cases,
    count(*) FILTER (WHERE resolved_at IS NOT NULL AND NOT rto)::float8 AS provisionally_rescued_cases,
    count(opened_at) FILTER (WHERE resolved_at IS NOT NULL AND NOT rto)::float8 AS rescued_contacts,
    count(*) FILTER (WHERE pending)::float8 AS pending_cases,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS median_seconds,
    count(seconds)::float8 AS sample_size,
    count(*) FILTER (WHERE eligible)::float8 AS eligible_cases,
    count(*) FILTER (WHERE eligible AND opened_at IS NULL
      AND attempted_at>statement_timestamp()-interval '30 minutes')::float8 AS within_window,
    count(*) FILTER (WHERE eligible AND opened_at<=attempted_at+interval '30 minutes')::float8 AS prompt
  FROM measured`

type MetricsRow = Pick<OpsMetricsResponse, 'total_cases' | 'contacted_cases' | 'resolved_cases' |
  'by_language' | 'by_reason' | 'prepaid_links_sent' | 'needs_review_cases' | 'unassigned_handoff_cases' |
  'suppressed_cases' | 'confirmed_rto_cases' | 'provisionally_rescued_cases' | 'pending_cases'> & {
  as_of: Date
  rescued_contacts: number
  median_seconds: number | null
  sample_size: number
  eligible_cases: number
  within_window: number
  prompt: number
}

function rate(numerator: number, denominator: number) {
  return { numerator, denominator, percentage: denominator ? Math.round(10000 * numerator / denominator) / 100 : null }
}

export async function readOpsMetrics(client: PoolClient, session: OperatorSession): Promise<OpsMetricsResponse> {
  const { rows: [row] } = await client.query<MetricsRow>(metricsSql, [session.tenant, policy, openingReasons, session.caseIds ?? null])
  if (!row) throw Error('Metrics unavailable')
  return opsMetricsResponseSchema.parse({
    cohort: 'demo_all_time',
    as_of: row.as_of.toISOString(),
    total_cases: row.total_cases,
    contacted_cases: row.contacted_cases,
    resolved_cases: row.resolved_cases,
    confirmed_rto_cases: row.confirmed_rto_cases,
    provisionally_rescued_cases: row.provisionally_rescued_cases,
    pending_cases: row.pending_cases,
    prepaid_links_sent: row.prepaid_links_sent,
    needs_review_cases: row.needs_review_cases,
    unassigned_handoff_cases: row.unassigned_handoff_cases,
    suppressed_cases: row.suppressed_cases,
    by_language: row.by_language,
    by_reason: row.by_reason,
    estimated_cost_per_rescue_inr: estimatedCost(row.contacted_cases, row.provisionally_rescued_cases),
    provisional_rescue_rate: rate(row.rescued_contacts, row.contacted_cases),
    median_resolution: { seconds: row.median_seconds, sample_size: row.sample_size },
    outreach_30m: {
      ...rate(row.prompt, row.eligible_cases - row.within_window),
      eligible_cases: row.eligible_cases,
      within_window_unopened_cases: row.within_window,
    },
  })
}
