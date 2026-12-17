-- Apply after Platform 197 and Hub 130/131. Uses the shared order and event tables.
ALTER TABLE public.notification_event_quarantine
  DROP CONSTRAINT notification_event_quarantine_reason_check,
  ADD CONSTRAINT notification_event_quarantine_reason_check CHECK (reason IN (
    'subject_missing', 'subject_unresolved', 'subject_ambiguous', 'rollout_gated',
    'payload_conflict', 'unregistered_type', 'commerce_event_mismatch'
  ));

ALTER TABLE public.notification_outbox DROP CONSTRAINT chk_notification_outbox_action;
ALTER TABLE public.notification_outbox ADD CONSTRAINT chk_notification_outbox_action CHECK (
  action IS NULL OR (
    jsonb_typeof(action) = 'object' AND action ? 'kind'
    AND action->>'kind' IN ('voucher', 'offer', 'merchant', 'order', 'commerce_order', 'activity', 'summary', 'none')
    AND (NOT action ? 'id' OR jsonb_typeof(action->'id') = 'string')
    AND (action->>'kind' <> 'commerce_order' OR action ? 'id')
  )
);

INSERT INTO public.notification_type_registry
  (template, class, push_categories, push_priority, push_delay, expires_after, experiment_policy)
VALUES
  ('commerce_merchant_response_overdue', 'service', ARRAY['orders'], 0, interval '0', interval '24 hours', 'never'),
  ('commerce_payment_review_overdue', 'service', ARRAY['orders'], 0, interval '0', interval '24 hours', 'never');

CREATE FUNCTION public.hub_commerce_alert_state(
  inbox public.notification_event_inbox, target public.commerce_orders
) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE source commerce_events; source_due timestamptz;
BEGIN
  IF (target).id IS NULL OR (inbox).aggregate_type <> 'commerce_order'
     OR (inbox).aggregate_id IS DISTINCT FROM (target).id
     OR (inbox).recipient_hub_user_id IS DISTINCT FROM (target).buyer_user_id
     OR (inbox).merchant_id IS DISTINCT FROM (target).merchant_id
     OR NOT EXISTS (SELECT 1 FROM hub_user_canonicals WHERE hub_user_id = (target).buyer_user_id
       AND canonical_id = (inbox).subject_canonical_id)
     OR (SELECT count(*) FROM hub_user_canonicals WHERE canonical_id = (inbox).subject_canonical_id) <> 1 THEN
    RETURN 'recipient_or_order_mismatch';
  END IF;

  SELECT * INTO source FROM commerce_events WHERE id = (inbox).correlation_id;
  IF NOT FOUND OR source.order_id <> (target).id OR source.actor_kind <> 'system'
     OR source.event_type <> (inbox).event_type OR source.version IS DISTINCT FROM (inbox).aggregate_version
     OR date_trunc('milliseconds', source.created_at) IS DISTINCT FROM (inbox).occurred_at
     OR (inbox).event_id IS DISTINCT FROM ('commerce:' || (target).id || ':' || source.version || ':' || split_part(source.event_type, '.', 2))
     OR (inbox).payload->>'orderReference' IS DISTINCT FROM (target).reference THEN
    RETURN 'source_event_mismatch';
  END IF;
  source_due := (source.data->>'dueAt')::timestamptz;
  IF date_trunc('milliseconds', source_due) IS DISTINCT FROM ((inbox).payload->>'dueAt')::timestamptz
     OR (source.data ? 'deadlineVersion'
       AND source.data->>'deadlineVersion' IS DISTINCT FROM (inbox).payload->>'deadlineVersion') THEN
    RETURN 'source_deadline_mismatch';
  END IF;
  IF NOT commerce_buyer_alert_is_current(target, source.event_type, source_due) THEN
    RETURN 'stale_order_alert';
  END IF;
  RETURN 'current';
END $$;

-- Claim fencing, recipient binding, in-app notification and push job enqueue
-- commit together. Concurrent inline and cron attempts can't create two alerts.
CREATE FUNCTION public.hub_materialize_commerce_alert(p_inbox_id uuid, p_lease_token uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inbox notification_event_inbox; target commerce_orders; config notification_type_registry;
  alert_state text; expiry timestamptz;
BEGIN
  SELECT * INTO inbox FROM notification_event_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND OR inbox.status NOT IN ('pending', 'processing')
     OR inbox.lease_token IS DISTINCT FROM p_lease_token
     OR (inbox.lease_expires_at IS NOT NULL AND inbox.lease_expires_at <= now()) THEN RETURN 'fenced'; END IF;

  SELECT * INTO config FROM notification_type_registry WHERE template = replace(inbox.event_type, '.', '_')
    AND template IN ('commerce_merchant_response_overdue', 'commerce_payment_review_overdue');
  IF NOT FOUND THEN RETURN 'fenced'; END IF;
  SELECT * INTO target FROM commerce_orders WHERE id = inbox.aggregate_id FOR SHARE;
  alert_state := hub_commerce_alert_state(inbox, target);
  IF alert_state NOT IN ('current', 'stale_order_alert') THEN
    PERFORM quarantine_notification_event(inbox.id, 'commerce_event_mismatch', NULL, jsonb_build_object('reason', alert_state));
    RETURN 'quarantined';
  END IF;

  expiry := inbox.occurred_at + config.expires_after;
  IF alert_state = 'stale_order_alert' OR expiry <= now() THEN
    PERFORM complete_hub_notification_event_job(inbox.id, p_lease_token, true, NULL,
      CASE WHEN expiry <= now() THEN 'order_alert_expired' ELSE alert_state END, inbox.recipient_hub_user_id);
    RETURN 'processed';
  END IF;

  INSERT INTO notification_outbox (
    user_ref, hub_user_id, template, category, deep_link, dedupe_key, action,
    type_version, policy_version, expires_at, source_event_id
  ) VALUES (
    target.buyer_user_id::text, target.buyer_user_id, config.template, 'orders',
    '/me/online-orders/' || target.id, 'notif:' || inbox.event_id,
    jsonb_build_object('kind', 'commerce_order', 'id', target.id),
    1, target.policy_version, expiry, inbox.id
  ) ON CONFLICT (dedupe_key) DO NOTHING;
  PERFORM complete_hub_notification_event_job(inbox.id, p_lease_token, true, NULL, NULL, target.buyer_user_id);
  RETURN 'processed';
END $$;

-- Send-time guard for both transports. Zero means the push must be suppressed.
CREATE FUNCTION public.hub_commerce_push_ttl(p_notification_id uuid, p_recipient uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((
    SELECT CASE WHEN n.expires_at > now() AND hub_commerce_alert_state(e, o) = 'current'
      THEN greatest(0, floor(extract(epoch FROM (n.expires_at - now())))::integer) ELSE 0 END
    FROM notification_outbox n
    JOIN notification_event_inbox e ON e.id = n.source_event_id
    JOIN commerce_orders o ON o.id = e.aggregate_id
    WHERE n.id = p_notification_id AND n.hub_user_id = p_recipient AND o.buyer_user_id = p_recipient
      AND n.template IN ('commerce_merchant_response_overdue', 'commerce_payment_review_overdue')
  ), 0)
$$;

REVOKE ALL ON FUNCTION public.hub_commerce_alert_state(public.notification_event_inbox, public.commerce_orders),
  public.hub_materialize_commerce_alert(uuid, uuid), public.hub_commerce_push_ttl(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_materialize_commerce_alert(uuid, uuid), public.hub_commerce_push_ttl(uuid, uuid)
  TO service_role;

NOTIFY pgrst, 'reload schema';
