-- 130_notification_event_ingest.sql
-- Notification system Phase 1a — signed Platform → Hub event ingest, the
-- durable event inbox, quarantine, replay protection and the type registry
-- (packages/hub-page/docs/notification-system-phases.md "Phase 1 — 1a";
-- notification-system-technical-spec.md §4, §5, §9).
--
-- TARGET DATABASE: the one Postgres both repositories migrate — the same
-- Supabase project Akiba-Platform writes to. Platform's own notification
-- migration (Akiba-Platform 173_notification_event_outbox.sql) is already
-- applied there; this is Hub's receiving half. Nothing here touches a
-- Platform-owned table.
--
-- NUMBERING: 130 is the next free MiniMiles number (129 is the latest).
-- Akiba-Platform also has a 130 (130_issued_vouchers_funding_type_and_status
-- .sql) — the two repositories number independently against one database
-- (docs/BDR-005), so cite repo + filename, never the number alone.
--
-- ADDITIVE ONLY. No column is dropped, no constraint tightened, no existing
-- producer's behaviour changed. enqueue_web_push_job() is redefined, but its
-- seeded registry reproduces 129's allowlist exactly — same templates, same
-- categories, same marketing priority, same 45-minute contribution delay —
-- so existing receipts (Miles earned, orders, vouchers, referrals) keep
-- working unchanged on the day this is applied.
--
-- ── Why the inbox row IS the processing job ───────────────────────────────
-- §4 requires that Hub "persist and deduplicate the event and create its
-- processing job in one transaction before returning acceptance". Two tables
-- would make that a transaction the application must get right. One table
-- carrying both the event facts and its lease/attempts/retry state makes it
-- structural: there is no way to have an accepted event without a job,
-- because they are the same row. The phases doc lists exactly this column
-- set on `notification_event_inbox`, and that is what is built here.
--
-- ── Why nothing here references auth.users ───────────────────────────────
-- `recipient_hub_user_id` and `subject_canonical_id` are plain uuids with no
-- foreign key, deliberately. An event row is a *producer fact* — like a
-- purchase — not member content, and a reference to auth.users would make
-- these tables a blocker for account deletion in a phase that does not own
-- the deletion worker (103/105/106/108). Account deletion must still release
-- the member pointers and drop quarantined payloads; that belongs with
-- Phase 1d's token work, where the deletion inventory is already being
-- touched, and is recorded as a follow-up rather than half-done here.
-- src/__tests__/lib/notifications/notificationEventSchema.test.ts asserts
-- the absence, so adding one later forces the deletion step with it.

-- ═════════════════════════════════════════════════════════════════════════
-- 1. Event inbox
-- ═════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS notification_event_inbox (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Dedupe identity. `event_id` is a bounded opaque token, not a UUID: a
  -- Miles credit arrives as `purchase-event:<purchase_event_id>`, the same
  -- string Hub's own reconciliation already writes, so every Miles-earned
  -- producer collapses onto one notification (phases doc, "Shared contract").
  producer             text        NOT NULL CHECK (char_length(producer) BETWEEN 1 AND 64),
  event_id             text        NOT NULL
                         CHECK (event_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),

  event_type           text        NOT NULL CHECK (char_length(event_type) BETWEEN 1 AND 80),
  schema_version       integer     NOT NULL CHECK (schema_version > 0),
  occurred_at          timestamptz NOT NULL,

  -- Aggregate references. `aggregate_version` is null for miles.* (a purchase
  -- has no version) and set for every voucher_offer.* event, so availability
  -- and price changes can be ordered (phases doc, "What Hub needs to accept").
  aggregate_type       text        NOT NULL CHECK (char_length(aggregate_type) BETWEEN 1 AND 64),
  aggregate_id         uuid        NOT NULL,
  aggregate_version    bigint      CHECK (aggregate_version IS NULL OR aggregate_version >= 0),

  -- Member-scoped events carry a subject; offer-scoped ones never do and Hub
  -- fans those out itself.
  subject_canonical_id uuid,
  merchant_id          uuid,
  correlation_id       uuid,

  -- The validated envelope `data`, bounded by the endpoint's 16 KiB body cap.
  payload              jsonb       NOT NULL DEFAULT '{}'::jsonb,

  -- sha256 of the RAW request bytes, never of a re-serialization. The same
  -- event_id arriving with a different hash is a contract violation: it is
  -- rejected and audited rather than quietly overwriting what was accepted.
  payload_hash         text        NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),

  -- Signed-request provenance, for auditing a rejection after the fact.
  key_id               text        CHECK (key_id IS NULL OR char_length(key_id) BETWEEN 1 AND 64),
  request_id           text        CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 64),

  recipient_hub_user_id uuid,

  -- 'pending'     — queued for the worker
  -- 'processing'  — leased
  -- 'processed'   — a notification was created, or correctly suppressed
  -- 'deferred'    — accepted and stored, but this phase registers no journey
  --                 for the type. Terminal for now, and honest: it keeps
  --                 oldest-pending-age (§8) measuring work that is actually
  --                 waiting on a worker.
  -- 'quarantined' — no recipient could be resolved; see the quarantine row
  -- 'dead'        — attempt ceiling or a rejection no retry can fix
  status               text        NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'processing', 'processed',
                                           'deferred', 'quarantined', 'dead')),

  -- Processing lease. The token is a fencing token (§8): a stale worker's
  -- completion is refused because it no longer holds the current lease.
  lease_token          uuid,
  lease_expires_at     timestamptz,
  leased_by            text,

  attempts             integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at        timestamptz,

  -- Redacted: callers pass a short reason, never a provider body or a token.
  last_error           text        CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  terminal_reason      text        CHECK (terminal_reason IS NULL OR char_length(terminal_reason) <= 120),

  received_at          timestamptz NOT NULL DEFAULT now(),
  processed_at         timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT notification_event_inbox_producer_event_key UNIQUE (producer, event_id),
  -- A lease is either whole or absent; half a lease cannot be fenced.
  CONSTRAINT chk_notification_event_inbox_lease CHECK (
    (lease_token IS NULL AND lease_expires_at IS NULL)
    OR (lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT chk_notification_event_inbox_leased CHECK (
    status <> 'processing' OR lease_token IS NOT NULL
  )
);

-- Due work, by the order the worker claims in.
CREATE INDEX IF NOT EXISTS idx_notification_event_inbox_due
  ON notification_event_inbox (next_retry_at NULLS FIRST, received_at)
  WHERE status = 'pending';

-- Lease recovery for a worker that died mid-batch.
CREATE INDEX IF NOT EXISTS idx_notification_event_inbox_leases
  ON notification_event_inbox (lease_expires_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_notification_event_inbox_recipient
  ON notification_event_inbox (recipient_hub_user_id, received_at DESC)
  WHERE recipient_hub_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notification_event_inbox_aggregate
  ON notification_event_inbox (aggregate_type, aggregate_id, aggregate_version);

CREATE INDEX IF NOT EXISTS idx_notification_event_inbox_type
  ON notification_event_inbox (event_type, received_at DESC);

ALTER TABLE notification_event_inbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notification_event_inbox FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON notification_event_inbox TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 2. Quarantine
-- ═════════════════════════════════════════════════════════════════════════
-- Phase 0 found that an event Hub cannot own, and one gated off by rollout,
-- are both answered 200 with nothing but a console line. §4 requires a
-- durable record with a reason, reconcilable after safe linking and subject
-- to expiry. Nothing is ever guessed into a recipient.

CREATE TABLE IF NOT EXISTS notification_event_quarantine (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Null when the event was refused before an inbox row could exist, which
  -- is the payload_conflict case: the stored row belongs to the ORIGINAL
  -- payload and must not be adopted by the impostor.
  event_inbox_id       uuid        REFERENCES notification_event_inbox(id) ON DELETE CASCADE,

  producer             text        NOT NULL,
  event_id             text        NOT NULL,
  event_type           text        NOT NULL,

  -- 'subject_missing'    — member-scoped event with no subjectCanonicalId
  -- 'subject_unresolved' — canonical id has no Hub identity link yet
  -- 'subject_ambiguous'  — more than one Hub account for one canonical id
  -- 'rollout_gated'      — resolved, but the member is outside the rollout
  -- 'payload_conflict'   — same event_id, different payload hash
  -- 'unregistered_type'  — a type the registry does not know
  reason               text        NOT NULL
                         CHECK (reason IN ('subject_missing', 'subject_unresolved',
                                           'subject_ambiguous', 'rollout_gated',
                                           'payload_conflict', 'unregistered_type')),

  subject_canonical_id uuid,
  recipient_hub_user_id uuid,

  -- Redacted diagnosis only: hashes, counts, reasons. Never a device token,
  -- never merchant-supplied free text beyond what the envelope already bounds.
  details              jsonb       NOT NULL DEFAULT '{}'::jsonb,

  occurrences          integer     NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  first_seen_at        timestamptz NOT NULL DEFAULT now(),
  last_seen_at         timestamptz NOT NULL DEFAULT now(),

  -- §9's retention: an unreconciled quarantined payload is not kept forever.
  expires_at           timestamptz NOT NULL DEFAULT now() + interval '30 days',

  resolved_at          timestamptz,
  resolved_recipient   uuid,
  resolution_note      text        CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 500),

  -- One row per (event, reason): a producer retrying an unresolvable event
  -- bumps occurrences instead of growing the table without bound.
  CONSTRAINT notification_event_quarantine_key UNIQUE (producer, event_id, reason)
);

CREATE INDEX IF NOT EXISTS idx_notification_event_quarantine_open
  ON notification_event_quarantine (reason, last_seen_at DESC)
  WHERE resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_notification_event_quarantine_subject
  ON notification_event_quarantine (subject_canonical_id)
  WHERE resolved_at IS NULL AND subject_canonical_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notification_event_quarantine_expiry
  ON notification_event_quarantine (expires_at)
  WHERE resolved_at IS NULL;

ALTER TABLE notification_event_quarantine ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notification_event_quarantine FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON notification_event_quarantine TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 3. Request-id replay protection
-- ═════════════════════════════════════════════════════════════════════════
-- Freshness alone does not stop replay: a captured request can be resent as
-- often as you like inside the five-minute window, and each copy verifies.
-- §9 requires DURABLE request-id replay protection, so the id is stored and
-- a second sighting is refused. The event id is unaffected — a retry of the
-- same event carries a fresh request id by contract.

CREATE TABLE IF NOT EXISTS notification_event_requests (
  request_id text        PRIMARY KEY CHECK (char_length(request_id) BETWEEN 8 AND 64),
  key_id     text        NOT NULL CHECK (char_length(key_id) BETWEEN 1 AND 64),
  seen_at    timestamptz NOT NULL DEFAULT now(),
  -- Must outlive the freshness window by a wide margin, or a request could be
  -- pruned while it is still accepted. One day against five minutes.
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day'
);

CREATE INDEX IF NOT EXISTS idx_notification_event_requests_expiry
  ON notification_event_requests (expires_at);

ALTER TABLE notification_event_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notification_event_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON notification_event_requests TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 4. Notification type registry
-- ═════════════════════════════════════════════════════════════════════════
-- §3: "Every type registers its class, category, ... deduplication key,
-- expiry, priority, ... and experiment policy. Unregistered types cannot
-- send." This table is the SQL face of src/lib/notifications/registry.ts and
-- replaces the hard-coded template allowlist that has lived inside
-- enqueue_web_push_job() since 057 — a list reproduced by hand in 062, 069,
-- 123, 125 and 129, which is exactly how 062's marketing branch went missing
-- for months.
--
-- `push_categories` keeps the gate byte-equivalent to 129: today a row is
-- push-eligible when its template is in the list AND its category is in the
-- category set, so the pairing is a set membership, not a single value.

CREATE TABLE IF NOT EXISTS notification_type_registry (
  template         text        PRIMARY KEY CHECK (char_length(template) BETWEEN 1 AND 64),

  -- 'receipt'    — confirms a committed fact; never withheld, never experimental
  -- 'service'    — a member-impacting operational message
  -- 'security'   — dedicated policy; never experimental
  -- 'protective' — expiry reminders and the like; own allowance, no holdout in v1
  -- 'promotional'— discovery and nudges; shared cap and holdout
  -- 'summary'    — weekly recap; promotional budget
  class            text        NOT NULL
                     CHECK (class IN ('receipt', 'service', 'security',
                                      'protective', 'promotional', 'summary')),

  push_categories  text[]      NOT NULL DEFAULT '{}',
  push_eligible    boolean     NOT NULL DEFAULT true,
  push_priority    smallint    NOT NULL DEFAULT 0 CHECK (push_priority IN (0, 1)),
  push_delay       interval    NOT NULL DEFAULT interval '0'
                     CHECK (push_delay >= interval '0' AND push_delay <= interval '24 hours'),

  -- Remaining useful lifetime, from which the provider TTL is derived (§8).
  -- Null means "no intrinsic expiry"; a per-notification expires_at still wins.
  expires_after    interval    CHECK (expires_after IS NULL OR expires_after > interval '0'),

  experiment_policy text       NOT NULL DEFAULT 'never'
                     CHECK (experiment_policy IN ('never', 'holdout_eligible')),

  type_version     integer     NOT NULL DEFAULT 1 CHECK (type_version > 0),
  policy_version   integer     NOT NULL DEFAULT 1 CHECK (policy_version > 0),

  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE notification_type_registry ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notification_type_registry FROM PUBLIC, anon, authenticated;
GRANT SELECT ON notification_type_registry TO service_role;
GRANT INSERT, UPDATE, DELETE ON notification_type_registry TO service_role;

-- The transactional group. `push_categories` is 129's category set verbatim:
-- every one of these templates was eligible under any of those categories,
-- and that stays true so no existing producer changes behaviour.
INSERT INTO notification_type_registry
  (template, class, push_categories, push_priority, push_delay, expires_after, experiment_policy)
VALUES
  ('order_placed',                'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('order_accepted',              'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('order_dispatched',            'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('order_delivered',             'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('digital_delivered',           'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('order_cancelled',             'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  ('refund_initiated',            'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('refund_completed',            'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('refund_failed',               'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('voucher_ready',               'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('voucher_failed',              'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('voucher_reconciliation',      'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('referral_signup_held',        'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('referral_signup_released',    'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('referral_activation_held',    'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('referral_activation_released','receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('referral_manual_review',      'service',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '14 days', 'never'),
  ('miles_earned',                'receipt',    ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'never'),
  -- 123's 45-minute hold: asking "how was it?" at the till reads as noise.
  ('contribution_requested',      'promotional',ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '45 minutes', interval '3 days',  'holdout_eligible'),
  ('saved_place_offer',           'promotional',ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '7 days',  'holdout_eligible'),
  ('voucher_expiring',            'protective', ARRAY['orders','refunds','vouchers','rewards','earnings'], 0, interval '0',          interval '3 days',  'never'),
  -- 062's marketing branch, priority 1 so campaigns queue behind receipts.
  ('feature_announcement',        'promotional',ARRAY['marketing'], 1, interval '0', interval '7 days', 'holdout_eligible'),
  ('merchant_announcement',       'promotional',ARRAY['marketing'], 1, interval '0', interval '7 days', 'holdout_eligible'),
  ('general_announcement',        'promotional',ARRAY['marketing'], 1, interval '0', interval '7 days', 'holdout_eligible')
ON CONFLICT (template) DO NOTHING;

-- Defined here as well as in 046 so this migration applies to a scratch
-- cluster on its own; the body is identical and CREATE OR REPLACE is a no-op
-- against the live database.
CREATE OR REPLACE FUNCTION fn_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS trg_notification_type_registry_touch ON notification_type_registry;
CREATE TRIGGER trg_notification_type_registry_touch
  BEFORE UPDATE ON notification_type_registry
  FOR EACH ROW EXECUTE FUNCTION fn_touch_updated_at();

-- ═════════════════════════════════════════════════════════════════════════
-- 5. notification_outbox additions (§5: notifications store)
-- ═════════════════════════════════════════════════════════════════════════

ALTER TABLE notification_outbox
  ADD COLUMN IF NOT EXISTS type_version       integer,
  ADD COLUMN IF NOT EXISTS policy_version     integer,
  ADD COLUMN IF NOT EXISTS expires_at         timestamptz,
  ADD COLUMN IF NOT EXISTS action             jsonb,
  ADD COLUMN IF NOT EXISTS source_event_id    uuid
    REFERENCES notification_event_inbox(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS suppression_reason text;

DO $$
BEGIN
  -- Typed internal actions only (§9): {kind, id}, resolved to an allowlisted
  -- app route by the client. Never a URL, a scheme or merchant-supplied markup.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'notification_outbox'::regclass
      AND conname = 'chk_notification_outbox_action'
  ) THEN
    ALTER TABLE notification_outbox
      ADD CONSTRAINT chk_notification_outbox_action CHECK (
        action IS NULL OR (
          jsonb_typeof(action) = 'object'
          AND action ? 'kind'
          AND action->>'kind' IN ('voucher', 'offer', 'merchant', 'order',
                                  'activity', 'summary', 'none')
          AND (NOT action ? 'id' OR jsonb_typeof(action->'id') = 'string')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'notification_outbox'::regclass
      AND conname = 'chk_notification_outbox_versions'
  ) THEN
    ALTER TABLE notification_outbox
      ADD CONSTRAINT chk_notification_outbox_versions CHECK (
        (type_version IS NULL OR type_version > 0)
        AND (policy_version IS NULL OR policy_version > 0)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'notification_outbox'::regclass
      AND conname = 'chk_notification_outbox_suppression_reason'
  ) THEN
    ALTER TABLE notification_outbox
      ADD CONSTRAINT chk_notification_outbox_suppression_reason CHECK (
        suppression_reason IS NULL OR char_length(suppression_reason) BETWEEN 1 AND 120
      );
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_notification_outbox_source_event
  ON notification_outbox (source_event_id)
  WHERE source_event_id IS NOT NULL;

-- Expiry sweeps and TTL derivation read this; the partial index keeps it off
-- the overwhelming majority of rows that never carry an expiry.
CREATE INDEX IF NOT EXISTS idx_notification_outbox_expires
  ON notification_outbox (expires_at)
  WHERE expires_at IS NOT NULL;

-- ═════════════════════════════════════════════════════════════════════════
-- 6. enqueue_web_push_job(): registry-driven, behaviour unchanged
-- ═════════════════════════════════════════════════════════════════════════
-- 129's body with the two hard-coded template lists replaced by a registry
-- lookup, and 123's special-cased delay replaced by the registry's
-- push_delay. The seed above reproduces 129 exactly, so the first run of
-- this function enqueues precisely what the old one did. An unknown or
-- unregistered template still never reaches the worker.

CREATE OR REPLACE FUNCTION enqueue_web_push_job()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_type notification_type_registry%ROWTYPE;
BEGIN
  IF NEW.hub_user_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_type
  FROM notification_type_registry
  WHERE template = NEW.template;

  -- Unregistered type: no push, exactly as an allowlist miss behaved. The
  -- inbox row is still written, so the notification is visible in-app.
  IF NOT FOUND OR NOT v_type.push_eligible THEN
    RETURN NEW;
  END IF;
  IF NEW.category IS NULL OR NOT (NEW.category = ANY (v_type.push_categories)) THEN
    RETURN NEW;
  END IF;

  INSERT INTO web_push_jobs(notification_id, hub_user_id, available_at, priority)
  VALUES (NEW.id, NEW.hub_user_id, now() + v_type.push_delay, v_type.push_priority)
  ON CONFLICT (notification_id) DO NOTHING;

  RETURN NEW;
END
$$;

-- ── Quarantine recorder ──────────────────────────────────────────────────
-- Separate so the payload-conflict path (which has no new inbox row to hang
-- off) and the rollout gate can both write one.

CREATE OR REPLACE FUNCTION record_notification_event_quarantine(
  p_event_inbox_id       uuid,
  p_producer             text,
  p_event_id             text,
  p_event_type           text,
  p_reason               text,
  p_subject_canonical_id uuid DEFAULT NULL,
  p_recipient            uuid DEFAULT NULL,
  p_details              jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO notification_event_quarantine (
    event_inbox_id, producer, event_id, event_type, reason,
    subject_canonical_id, recipient_hub_user_id, details
  ) VALUES (
    p_event_inbox_id, p_producer, p_event_id, p_event_type, p_reason,
    p_subject_canonical_id, p_recipient, COALESCE(p_details, '{}'::jsonb)
  )
  ON CONFLICT (producer, event_id, reason) DO UPDATE
    SET occurrences  = notification_event_quarantine.occurrences + 1,
        last_seen_at = now(),
        -- Keep the newest diagnosis; the reason is what the row is keyed by.
        details      = COALESCE(EXCLUDED.details, notification_event_quarantine.details),
        -- A still-arriving event keeps its retention window open.
        expires_at   = GREATEST(notification_event_quarantine.expires_at,
                                now() + interval '30 days')
  RETURNING id INTO v_id;

  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION record_notification_event_quarantine(
  uuid, text, text, text, text, uuid, uuid, jsonb
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION record_notification_event_quarantine(
  uuid, text, text, text, text, uuid, uuid, jsonb
) TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 7. Ingest
-- ═════════════════════════════════════════════════════════════════════════
-- One statement does the whole of §4's atomic requirement: deduplicate,
-- persist, resolve the recipient and queue the job. The caller has already
-- verified the signature and validated the per-type schema; this function
-- owns durability and identity, not authentication.
--
-- Outcomes:
--   'accepted'  — new row, recipient resolved (or not needed), job queued
--   'duplicate' — (producer, event_id) already stored with the SAME hash;
--                 the original acknowledgement is returned unchanged
--   'conflict'  — same event_id, DIFFERENT payload hash. Nothing is written
--                 to the inbox; the caller audits and rejects.
--
-- Recipient resolution goes through hub_user_canonicals (054), Hub's own
-- trusted identity link — never the producer's word for who the member is.

CREATE OR REPLACE FUNCTION ingest_notification_event(
  p_producer             text,
  p_event_id             text,
  p_event_type           text,
  p_schema_version       integer,
  p_occurred_at          timestamptz,
  p_aggregate_type       text,
  p_aggregate_id         uuid,
  p_aggregate_version    bigint,
  p_subject_canonical_id uuid,
  p_merchant_id          uuid,
  p_correlation_id       uuid,
  p_payload              jsonb,
  p_payload_hash         text,
  p_key_id               text,
  p_request_id           text,
  -- True for member-scoped types. An offer-scoped event has no single
  -- recipient and is NOT quarantined for lacking one — Hub fans it out.
  p_subject_required     boolean,
  -- Types with no journey in this phase are stored 'deferred' rather than
  -- sitting in 'pending' forever and polluting the backlog metric.
  p_deferred             boolean DEFAULT false
)
RETURNS TABLE (
  outcome               text,
  inbox_id              uuid,
  event_status          text,
  recipient_hub_user_id uuid,
  quarantine_reason     text,
  stored_payload_hash   text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing     notification_event_inbox%ROWTYPE;
  v_match_count  integer := 0;
  v_recipient    uuid;
  v_reason       text;
  v_status       text;
  v_inbox_id     uuid;
BEGIN
  SELECT * INTO v_existing
  FROM notification_event_inbox
  WHERE producer = p_producer AND event_id = p_event_id;

  IF FOUND THEN
    IF v_existing.payload_hash = p_payload_hash THEN
      RETURN QUERY SELECT 'duplicate'::text, v_existing.id, v_existing.status,
                          v_existing.recipient_hub_user_id, NULL::text,
                          v_existing.payload_hash;
    ELSE
      -- The stored row belongs to the first payload and keeps it. Replacing
      -- it would let a forged retry rewrite an accepted business fact.
      RETURN QUERY SELECT 'conflict'::text, v_existing.id, v_existing.status,
                          v_existing.recipient_hub_user_id, 'payload_conflict'::text,
                          v_existing.payload_hash;
    END IF;
    RETURN;
  END IF;

  IF p_subject_required THEN
    IF p_subject_canonical_id IS NULL THEN
      v_reason := 'subject_missing';
    ELSE
      -- Counted first, then read: there is no min(uuid) to collapse several
      -- matches with, and collapsing them would be the wrong thing anyway.
      SELECT count(*) INTO v_match_count
      FROM hub_user_canonicals
      WHERE canonical_id = p_subject_canonical_id;

      IF v_match_count = 1 THEN
        SELECT hub_user_id INTO v_recipient
        FROM hub_user_canonicals
        WHERE canonical_id = p_subject_canonical_id;
      ELSIF v_match_count = 0 THEN
        v_reason := 'subject_unresolved';
        v_recipient := NULL;
      ELSE
        -- canonical_id is UNIQUE today, so this cannot happen from one table.
        -- It is checked anyway: an identity merge that ever relaxed that
        -- uniqueness must quarantine, not pick the lowest id.
        v_reason := 'subject_ambiguous';
        v_recipient := NULL;
      END IF;
    END IF;
  END IF;

  v_status := CASE
    WHEN v_reason IS NOT NULL THEN 'quarantined'
    WHEN p_deferred THEN 'deferred'
    ELSE 'pending'
  END;

  INSERT INTO notification_event_inbox (
    producer, event_id, event_type, schema_version, occurred_at,
    aggregate_type, aggregate_id, aggregate_version,
    subject_canonical_id, merchant_id, correlation_id,
    payload, payload_hash, key_id, request_id,
    recipient_hub_user_id, status, terminal_reason
  ) VALUES (
    p_producer, p_event_id, p_event_type, p_schema_version, p_occurred_at,
    p_aggregate_type, p_aggregate_id, p_aggregate_version,
    p_subject_canonical_id, p_merchant_id, p_correlation_id,
    COALESCE(p_payload, '{}'::jsonb), p_payload_hash, p_key_id, p_request_id,
    v_recipient, v_status,
    CASE
      WHEN v_reason IS NOT NULL THEN v_reason
      WHEN p_deferred THEN 'no_journey_in_phase'
      ELSE NULL
    END
  )
  RETURNING id INTO v_inbox_id;

  IF v_reason IS NOT NULL THEN
    PERFORM record_notification_event_quarantine(
      v_inbox_id, p_producer, p_event_id, p_event_type, v_reason,
      p_subject_canonical_id, NULL,
      jsonb_build_object('canonicalMatches', v_match_count)
    );
  END IF;

  RETURN QUERY SELECT 'accepted'::text, v_inbox_id, v_status, v_recipient,
                      v_reason, p_payload_hash;
END
$$;

REVOKE ALL ON FUNCTION ingest_notification_event(
  text, text, text, integer, timestamptz, text, uuid, bigint, uuid, uuid, uuid,
  jsonb, text, text, text, boolean, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION ingest_notification_event(
  text, text, text, integer, timestamptz, text, uuid, bigint, uuid, uuid, uuid,
  jsonb, text, text, text, boolean, boolean
) TO service_role;

-- ── Replay protection ────────────────────────────────────────────────────
-- Returns false when the request id has been seen, which is a rejection, not
-- a retry: the producer must sign a fresh request id per HTTP attempt.

CREATE OR REPLACE FUNCTION register_notification_event_request(
  p_request_id text,
  p_key_id     text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO notification_event_requests (request_id, key_id)
  VALUES (p_request_id, p_key_id);
  RETURN true;
EXCEPTION WHEN unique_violation THEN
  RETURN false;
END
$$;

REVOKE ALL ON FUNCTION register_notification_event_request(text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION register_notification_event_request(text, text) TO service_role;

CREATE OR REPLACE FUNCTION prune_notification_event_requests()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM notification_event_requests WHERE expires_at <= now();
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;

REVOKE ALL ON FUNCTION prune_notification_event_requests() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION prune_notification_event_requests() TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 8. Worker primitives
-- ═════════════════════════════════════════════════════════════════════════
-- FOR UPDATE SKIP LOCKED, an expiring lease and a unique fencing token (§8).
-- A stale worker cannot complete a newer attempt, because completion compares
-- the token it holds against the one on the row.

CREATE OR REPLACE FUNCTION claim_hub_notification_event_jobs(
  p_limit     integer DEFAULT 25,
  p_worker_id text DEFAULT 'unknown',
  p_lease     interval DEFAULT interval '5 minutes'
)
RETURNS SETOF notification_event_inbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Recover leases a dead worker never released. Attempts are NOT bumped
  -- here: the attempt was already counted when the lease was taken.
  UPDATE notification_event_inbox
  SET status = 'pending', lease_token = NULL, lease_expires_at = NULL,
      leased_by = NULL, updated_at = now()
  WHERE status = 'processing' AND lease_expires_at < now();

  RETURN QUERY
  UPDATE notification_event_inbox
  SET status = 'processing',
      attempts = notification_event_inbox.attempts + 1,
      lease_token = gen_random_uuid(),
      lease_expires_at = now() + p_lease,
      leased_by = left(COALESCE(p_worker_id, 'unknown'), 100),
      updated_at = now()
  WHERE id IN (
    SELECT id FROM notification_event_inbox
    WHERE status = 'pending'
      AND (next_retry_at IS NULL OR next_retry_at <= now())
    ORDER BY next_retry_at NULLS FIRST, received_at
    LIMIT GREATEST(COALESCE(p_limit, 25), 0)
    FOR UPDATE SKIP LOCKED
  )
  RETURNING *;
END
$$;

REVOKE ALL ON FUNCTION claim_hub_notification_event_jobs(integer, text, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_hub_notification_event_jobs(integer, text, interval) TO service_role;

-- Compare-and-set completion. `p_lease_token` must be the token the caller
-- was handed; anything else is a stale worker and is refused (returns false).
--
-- Eight attempts is the ceiling §8 proposes and the one Platform's own outbox
-- now uses, so neither side retries a permanently broken row forever.
CREATE OR REPLACE FUNCTION complete_hub_notification_event_job(
  p_inbox_id        uuid,
  p_lease_token     uuid,
  p_ok              boolean,
  p_error           text DEFAULT NULL,
  p_terminal_reason text DEFAULT NULL,
  p_recipient       uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row      notification_event_inbox%ROWTYPE;
  v_attempts integer;
BEGIN
  SELECT * INTO v_row FROM notification_event_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_row.lease_token IS DISTINCT FROM p_lease_token THEN RETURN false; END IF;

  IF p_ok THEN
    UPDATE notification_event_inbox
    SET status = 'processed', processed_at = now(),
        lease_token = NULL, lease_expires_at = NULL, leased_by = NULL,
        last_error = NULL,
        recipient_hub_user_id = COALESCE(p_recipient, recipient_hub_user_id),
        terminal_reason = p_terminal_reason,
        updated_at = now()
    WHERE id = p_inbox_id;
    RETURN true;
  END IF;

  v_attempts := v_row.attempts;

  -- A reason a retry cannot fix dead-letters immediately; otherwise back off
  -- and stop at the ceiling.
  IF p_terminal_reason IS NOT NULL OR v_attempts >= 8 THEN
    UPDATE notification_event_inbox
    SET status = 'dead',
        lease_token = NULL, lease_expires_at = NULL, leased_by = NULL,
        last_error = left(p_error, 500),
        terminal_reason = COALESCE(left(p_terminal_reason, 120), 'attempt_ceiling'),
        updated_at = now()
    WHERE id = p_inbox_id;
  ELSE
    UPDATE notification_event_inbox
    SET status = 'pending',
        lease_token = NULL, lease_expires_at = NULL, leased_by = NULL,
        last_error = left(p_error, 500),
        next_retry_at = now() + (LEAST(v_attempts, 6) * interval '2 minutes'),
        updated_at = now()
    WHERE id = p_inbox_id;
  END IF;

  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION complete_hub_notification_event_job(uuid, uuid, boolean, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION complete_hub_notification_event_job(uuid, uuid, boolean, text, text, uuid)
  TO service_role;

-- Marks an already-stored event as quarantined after the fact — the rollout
-- gate is the case: the recipient resolved fine, and the member is simply
-- outside the rollout, which Phase 0 found was a bare 200 with no record.
CREATE OR REPLACE FUNCTION quarantine_notification_event(
  p_inbox_id  uuid,
  p_reason    text,
  p_recipient uuid DEFAULT NULL,
  p_details   jsonb DEFAULT '{}'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row notification_event_inbox%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM notification_event_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE notification_event_inbox
  SET status = 'quarantined',
      terminal_reason = left(p_reason, 120),
      recipient_hub_user_id = COALESCE(p_recipient, recipient_hub_user_id),
      lease_token = NULL, lease_expires_at = NULL, leased_by = NULL,
      updated_at = now()
  WHERE id = p_inbox_id;

  RETURN record_notification_event_quarantine(
    p_inbox_id, v_row.producer, v_row.event_id, v_row.event_type, p_reason,
    v_row.subject_canonical_id, COALESCE(p_recipient, v_row.recipient_hub_user_id),
    p_details
  );
END
$$;

REVOKE ALL ON FUNCTION quarantine_notification_event(uuid, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION quarantine_notification_event(uuid, text, uuid, jsonb) TO service_role;

-- ═════════════════════════════════════════════════════════════════════════
-- 9. Quarantine reconciliation and retention
-- ═════════════════════════════════════════════════════════════════════════
-- §4: ambiguous or missing identities are "quarantined with a reason and
-- reconciled after safe linking, subject to expiry". Both halves live here;
-- the worker calls them on its schedule.

-- Re-arms events whose identity link has since appeared, so a member who
-- signed in after their purchase still gets the receipt.
--
-- Two deliberate exclusions:
--
--  * `rollout_gated` is never reconciled. That member was excluded on
--    purpose, and widening the rollout must not then deliver a backlog of
--    old receipts. It is an identity reconciliation, not a replay.
--  * `p_max_age` bounds how late a receipt may still be useful. A Miles
--    credit announced days after the purchase is noise, and 125 already
--    settled that question for offers: "a stale announcement is worse than
--    none". Past the window the row stays quarantined and expires.
CREATE OR REPLACE FUNCTION reconcile_notification_event_quarantine(
  p_limit    integer  DEFAULT 100,
  p_max_age  interval DEFAULT interval '48 hours'
)
RETURNS TABLE (reconciled integer, examined integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row         record;
  v_matches     integer;
  v_recipient   uuid;
  v_reconciled  integer := 0;
  v_examined    integer := 0;
BEGIN
  FOR v_row IN
    SELECT q.id AS quarantine_id, i.id AS inbox_id, i.subject_canonical_id
      FROM notification_event_quarantine q
      JOIN notification_event_inbox i ON i.id = q.event_inbox_id
     WHERE q.resolved_at IS NULL
       AND q.expires_at > now()
       AND q.reason IN ('subject_missing', 'subject_unresolved', 'subject_ambiguous')
       AND i.status = 'quarantined'
       AND i.subject_canonical_id IS NOT NULL
       AND i.occurred_at > now() - p_max_age
     ORDER BY i.occurred_at
     LIMIT GREATEST(COALESCE(p_limit, 100), 0)
     FOR UPDATE OF q SKIP LOCKED
  LOOP
    v_examined := v_examined + 1;

    SELECT count(*) INTO v_matches
    FROM hub_user_canonicals
    WHERE canonical_id = v_row.subject_canonical_id;

    -- Still unresolvable, or now ambiguous: leave it quarantined. The whole
    -- point is that nothing is ever guessed.
    CONTINUE WHEN v_matches <> 1;

    SELECT hub_user_id INTO v_recipient
    FROM hub_user_canonicals
    WHERE canonical_id = v_row.subject_canonical_id;

    UPDATE notification_event_inbox
    SET status = 'pending',
        recipient_hub_user_id = v_recipient,
        terminal_reason = NULL,
        next_retry_at = now(),
        updated_at = now()
    WHERE id = v_row.inbox_id;

    UPDATE notification_event_quarantine
    SET resolved_at = now(),
        resolved_recipient = v_recipient,
        resolution_note = 'identity link appeared; event re-armed'
    WHERE id = v_row.quarantine_id;

    v_reconciled := v_reconciled + 1;
  END LOOP;

  RETURN QUERY SELECT v_reconciled, v_examined;
END
$$;

REVOKE ALL ON FUNCTION reconcile_notification_event_quarantine(integer, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION reconcile_notification_event_quarantine(integer, interval) TO service_role;

-- Drops expired unresolved quarantine rows. The inbox row survives as the
-- dedupe tombstone §9 asks be retained for the replay horizon, and it carries
-- the same reason in `terminal_reason`, so deleting this row loses the
-- diagnosis detail and not the reason or the deduplication.
CREATE OR REPLACE FUNCTION prune_notification_event_quarantine()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM notification_event_quarantine
  WHERE resolved_at IS NULL AND expires_at <= now();
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$$;

REVOKE ALL ON FUNCTION prune_notification_event_quarantine() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION prune_notification_event_quarantine() TO service_role;

-- ── Health, for §8's "oldest pending age" and dead-letter alerting ───────
CREATE OR REPLACE FUNCTION notification_event_queue_health()
RETURNS TABLE (
  pending            bigint,
  processing         bigint,
  dead               bigint,
  quarantined        bigint,
  oldest_pending_age interval
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    count(*) FILTER (WHERE status = 'pending'),
    count(*) FILTER (WHERE status = 'processing'),
    count(*) FILTER (WHERE status = 'dead'),
    count(*) FILTER (WHERE status = 'quarantined'),
    -- Measured from when the event became DUE, not when it arrived, so a
    -- deliberate backoff does not read as a stalled queue.
    now() - min(COALESCE(next_retry_at, received_at)) FILTER (WHERE status = 'pending')
  FROM notification_event_inbox
$$;

REVOKE ALL ON FUNCTION notification_event_queue_health() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION notification_event_queue_health() TO service_role;

NOTIFY pgrst, 'reload schema';
