-- Demo operations console inbox and suppression lookup indexes.
-- Previously applied migrations 001–011 are preserved unchanged.
CREATE INDEX conversations_demo_inbox
  ON conversations (tenant_id, updated_at DESC, conversation_id DESC)
  WHERE scope = 'demo';

CREATE INDEX conversations_demo_state_inbox
  ON conversations (tenant_id, state, updated_at DESC, conversation_id DESC)
  WHERE scope = 'demo';

CREATE INDEX conversations_demo_owner_inbox
  ON conversations (tenant_id, owner, owner_ref, updated_at DESC, conversation_id DESC)
  WHERE scope = 'demo';

CREATE INDEX suppressions_by_ndr
  ON suppressions (tenant_id, policy_scope, target_ndr_id)
  WHERE target_ndr_id IS NOT NULL;
