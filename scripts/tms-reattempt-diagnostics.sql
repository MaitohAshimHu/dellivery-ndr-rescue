BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';

WITH recent AS (
  SELECT a.tenant_id, a.action_id, a.state, a.outcome_code, a.attempt_count,
         a.dispatch_started_at, a.result_message_seq
  FROM actions a
  JOIN tenants t USING (tenant_id)
  WHERE t.scope = 'evaluator' AND a.kind = 'reattempt' AND a.payload_version = 1
    AND a.updated_at >= clock_timestamp() - interval '24 hours'
)
SELECT state, outcome_code, attempt_count,
       dispatch_started_at IS NOT NULL AS dispatch_marked,
       result_message_seq IS NOT NULL AS reply_saved, count(*) AS actions
FROM recent
GROUP BY 1, 2, 3, 4, 5
ORDER BY 1, 2, 3;

SELECT e.event_type, count(*) AS events
FROM timeline_events e
JOIN tenants t USING (tenant_id)
WHERE t.scope = 'evaluator' AND e.created_at >= clock_timestamp() - interval '24 hours'
  AND e.event_type IN (
    'conversation_started', 'proposal_presented', 'dispatch_authorized',
    'action_quota_deferred', 'action_database_deferred', 'action_configuration_deferred',
    'action_deadline_deferred', 'action_dispatch_deferred', 'action_blocked',
    'action_uncertain', 'action_reconciliation_pending', 'action_succeeded',
    'action_evidence_confirmed', 'action_failed', 'action_evidence_rejected'
  )
GROUP BY 1
ORDER BY 1;

SELECT count(*) AS active_cooldowns
FROM tms_rate_limits
WHERE cooldown_until_ms > extract(epoch FROM clock_timestamp()) * 1000;

COMMIT;
