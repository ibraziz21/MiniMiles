-- 129_restore_marketing_push_enqueue.sql
-- Admin push campaigns reach devices again, behind transactional pushes.
--
-- 062 gave enqueue_web_push_job() a second branch for the three
-- marketing-scoped campaign templates. 069 redefined the function from the
-- older 057 copy and dropped that branch; 123 and 125 each reproduced 069's
-- body, so it stayed dropped. Since then create_web_push_campaign() has
-- written one notification_outbox row per opted-in member (visible in the
-- web inbox only) and no web_push_jobs at all — the admin dashboard showed
-- "queued N" and nothing was ever sent.
--
-- 1. enqueue_web_push_job() is 125's body unchanged, plus 062's marketing
--    branch. Unknown/custom template names still never reach the worker.
--
-- 2. Campaign jobs are claimed after transactional ones. claim_web_push_jobs
--    (047) took the oldest 25 per run, so a campaign to a large audience
--    would sit ahead of every Miles-earned or voucher push queued after it
--    until the whole campaign drained. web_push_jobs.priority (0 =
--    transactional, 1 = marketing) is set at enqueue and claimed first.
--
-- Campaigns already created while the branch was missing are deliberately
-- NOT backfilled: their notification rows are weeks or months old, and a
-- stale announcement is worse than none. Re-send from the dashboard instead.

-- ── 1. Priority column ────────────────────────────────────────────────────
ALTER TABLE web_push_jobs
  ADD COLUMN IF NOT EXISTS priority smallint NOT NULL DEFAULT 0
    CHECK (priority IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_web_push_jobs_claim_priority
  ON web_push_jobs(priority, created_at)
  WHERE status IN ('pending', 'retry');

-- ── 2. Enqueue (125 + 062's marketing branch) ─────────────────────────────
CREATE OR REPLACE FUNCTION enqueue_web_push_job()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.hub_user_id IS NOT NULL
     AND (
       (
         NEW.category IN ('orders', 'refunds', 'vouchers', 'rewards', 'earnings')
         AND NEW.template IN (
           'order_placed', 'order_accepted', 'order_dispatched',
           'order_delivered', 'digital_delivered', 'order_cancelled',
           'refund_initiated', 'refund_completed', 'refund_failed',
           'voucher_ready', 'voucher_failed', 'voucher_reconciliation',
           'referral_signup_held', 'referral_signup_released',
           'referral_activation_held', 'referral_activation_released',
           'referral_manual_review',
           'miles_earned',
           'contribution_requested',
           'saved_place_offer',
           'voucher_expiring'
         )
       )
       OR (
         NEW.category = 'marketing'
         AND NEW.template IN (
           'feature_announcement',
           'merchant_announcement',
           'general_announcement'
         )
       )
     )
  THEN
    INSERT INTO web_push_jobs(notification_id, hub_user_id, available_at, priority)
    VALUES (
      NEW.id,
      NEW.hub_user_id,
      CASE WHEN NEW.template = 'contribution_requested'
        THEN now() + interval '45 minutes'
        ELSE now()
      END,
      CASE WHEN NEW.category = 'marketing' THEN 1 ELSE 0 END
    )
    ON CONFLICT (notification_id) DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;

-- ── 3. Claim (047, ordering changed only) ─────────────────────────────────
CREATE OR REPLACE FUNCTION claim_web_push_jobs(p_limit integer, p_worker_id text)
RETURNS TABLE(
  job_id          uuid,
  notification_id uuid,
  hub_user_id     uuid,
  template        text,
  category        text,
  deep_link       text,
  metadata        jsonb,
  attempts        integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Re-arm stale processing jobs (a worker died mid-batch).
  UPDATE web_push_jobs
  SET status = 'pending', processing_started_at = NULL
  WHERE status = 'processing'
    AND processing_started_at < now() - interval '10 minutes';

  RETURN QUERY
  UPDATE web_push_jobs j
  SET status = 'processing',
      attempts = j.attempts + 1,
      processing_started_at = now()
  FROM (
    SELECT id
    FROM web_push_jobs
    WHERE status IN ('pending', 'retry')
      AND available_at <= now()
    ORDER BY priority, created_at
    LIMIT GREATEST(p_limit, 0)
    FOR UPDATE SKIP LOCKED
  ) claimable
  WHERE j.id = claimable.id
  RETURNING
    j.id,
    j.notification_id,
    j.hub_user_id,
    (SELECT n.template FROM notification_outbox n WHERE n.id = j.notification_id),
    (SELECT n.category FROM notification_outbox n WHERE n.id = j.notification_id),
    (SELECT n.deep_link FROM notification_outbox n WHERE n.id = j.notification_id),
    (SELECT n.metadata FROM notification_outbox n WHERE n.id = j.notification_id),
    j.attempts;
END
$$;

REVOKE ALL ON FUNCTION claim_web_push_jobs(integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_web_push_jobs(integer, text) TO service_role;

NOTIFY pgrst, 'reload schema';
