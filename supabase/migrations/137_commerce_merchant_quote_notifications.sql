-- Apply after Platform 207 and Hub 136.
BEGIN;

INSERT INTO public.notification_type_registry
  (template,class,push_categories,push_priority,push_delay,expires_after,experiment_policy)
VALUES
  ('commerce_quote_revised','service',ARRAY['orders'],0,interval '0',interval '2 hours','never');

CREATE OR REPLACE FUNCTION public.hub_commerce_alert_state(
  inbox public.notification_event_inbox, target public.commerce_orders
) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = public AS $$
DECLARE source commerce_events; source_due timestamptz; source_actor text;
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

  source_actor := CASE WHEN (inbox).event_type IN ('commerce.revise_quote', 'commerce.dispatch', 'commerce.mark_pickup_ready', 'commerce.propose_extension','commerce.record_refund','commerce.quote_revised') THEN 'merchant'
    WHEN (inbox).event_type='commerce.decide_appeal' THEN 'admin' ELSE 'system' END;
  SELECT * INTO source FROM commerce_events WHERE id = (inbox).correlation_id;
  IF NOT FOUND OR source.order_id <> (target).id OR source.actor_kind <> source_actor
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
  IF NOT (CASE WHEN source.event_type='commerce.propose_extension'
       THEN coalesce(commerce_extension_alert_is_current(target,source.data,source_due),false)
       WHEN source.event_type IN ('commerce.record_refund','commerce.decide_appeal')
       THEN coalesce(commerce_case_alert_is_current(target,source.event_type,source.data),false)
       ELSE commerce_buyer_alert_is_current(target,source.event_type,source_due) END)
     OR (source.event_type='commerce.revise_quote' AND (source.data->>'deadlineVersion')::int IS DISTINCT FROM (target).deadline_version) THEN
    RETURN 'stale_order_alert';
  END IF;
  RETURN 'current';
END $$;

-- Claim fencing, recipient binding, in-app notification and push job enqueue
-- commit together. Concurrent inline and cron attempts can't create two alerts.
CREATE OR REPLACE FUNCTION public.hub_materialize_commerce_alert(p_inbox_id uuid, p_lease_token uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE inbox notification_event_inbox; target commerce_orders; config notification_type_registry;
  alert_state text; expiry timestamptz;
BEGIN
  SELECT * INTO inbox FROM notification_event_inbox WHERE id = p_inbox_id FOR UPDATE;
  IF NOT FOUND OR inbox.status NOT IN ('pending', 'processing')
     OR inbox.lease_token IS DISTINCT FROM p_lease_token
     OR (inbox.lease_expires_at IS NOT NULL AND inbox.lease_expires_at <= now()) THEN RETURN 'fenced'; END IF;

  SELECT * INTO config FROM notification_type_registry WHERE template = replace(inbox.event_type, '.', '_')
    AND template IN ('commerce_merchant_response_overdue', 'commerce_payment_review_overdue', 'commerce_revise_quote',
      'commerce_dispatch', 'commerce_mark_pickup_ready', 'commerce_fulfilment_overdue',
      'commerce_pickup_collection_reminder', 'commerce_pickup_collection_due_soon', 'commerce_pickup_collection_overdue', 'commerce_propose_extension', 'commerce_record_refund', 'commerce_decide_appeal', 'commerce_quote_revised');
  IF NOT FOUND THEN RETURN 'fenced'; END IF;
  SELECT * INTO target FROM commerce_orders WHERE id = inbox.aggregate_id FOR SHARE;
  alert_state := hub_commerce_alert_state(inbox, target);
  IF alert_state NOT IN ('current', 'stale_order_alert') THEN
    PERFORM quarantine_notification_event(inbox.id, 'commerce_event_mismatch', NULL, jsonb_build_object('reason', alert_state));
    RETURN 'quarantined';
  END IF;

  expiry := inbox.occurred_at + config.expires_after;
  IF inbox.event_type IN ('commerce.revise_quote','commerce.quote_revised','commerce.propose_extension','commerce.mark_pickup_ready','commerce.pickup_collection_reminder','commerce.pickup_collection_due_soon') THEN
    expiry:=least(expiry,(inbox.payload->>'dueAt')::timestamptz
      - CASE inbox.event_type WHEN 'commerce.pickup_collection_reminder' THEN interval '2 hours' ELSE interval '0' END);
  END IF;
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
CREATE OR REPLACE FUNCTION public.hub_commerce_push_ttl(p_notification_id uuid, p_recipient uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((
    SELECT CASE WHEN n.expires_at > now() AND hub_commerce_alert_state(e, o) = 'current'
      THEN greatest(0, floor(extract(epoch FROM (n.expires_at - now())))::integer) ELSE 0 END
    FROM notification_outbox n
    JOIN notification_event_inbox e ON e.id = n.source_event_id
    JOIN commerce_orders o ON o.id = e.aggregate_id
    WHERE n.id = p_notification_id AND n.hub_user_id = p_recipient AND o.buyer_user_id = p_recipient
      AND n.template IN ('commerce_merchant_response_overdue', 'commerce_payment_review_overdue', 'commerce_revise_quote',
      'commerce_dispatch', 'commerce_mark_pickup_ready', 'commerce_fulfilment_overdue',
      'commerce_pickup_collection_reminder', 'commerce_pickup_collection_due_soon', 'commerce_pickup_collection_overdue', 'commerce_propose_extension', 'commerce_record_refund', 'commerce_decide_appeal', 'commerce_quote_revised')
  ), 0)
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
