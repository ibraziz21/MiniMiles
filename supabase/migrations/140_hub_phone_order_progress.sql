BEGIN;

CREATE OR REPLACE FUNCTION public.hub_claim_order_tracking(p_android boolean,p_ios boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE result jsonb;
BEGIN
  DELETE FROM hub_order_live_watches WHERE expires_at<=now();
  WITH candidates AS (
    SELECT w.order_id,w.installation_id,w.platform,w.buyer_id,
      CASE w.platform WHEN 'ios' THEN w.activity_token ELSE d.expo_push_token END AS token,
      s.snapshot, s.snapshot::text AS delivery_key
    FROM hub_order_live_watches w
    JOIN commerce_orders o ON o.id=w.order_id AND o.buyer_user_id=w.buyer_id
    JOIN partners m ON m.id=o.merchant_id
    LEFT JOIN hub_user_devices d ON d.hub_user_id=w.buyer_id AND d.installation_id=w.installation_id AND d.platform=w.platform AND d.status='active'
    LEFT JOIN hub_notification_preferences p ON p.hub_user_id=w.buyer_id
    CROSS JOIN LATERAL (SELECT hub_order_tracking_snapshot(o) || jsonb_build_object(
      'merchantName', m.name,
      'progress', jsonb_build_object(
        'method', o.method,
        'timing', o.timing,
        'confirmed', o.accepted_revision IS NOT NULL,
        'paymentConfirmed', o.payment='acknowledged',
        'handedOver', o.fulfilment='handed_over',
        'completed', o.completed_at IS NOT NULL
      )
    ) || CASE WHEN p.orders_enabled IS FALSE THEN '{"ended":true}'::jsonb ELSE '{}'::jsonb END AS snapshot) s
    WHERE ((w.platform='android' AND p_android AND d.expo_push_token IS NOT NULL) OR
      (w.platform='ios' AND p_ios AND w.activity_token IS NOT NULL))
      AND w.not_before<=now() AND coalesce(w.lease_until,'-infinity')<=now()
      AND w.delivered_key IS DISTINCT FROM s.snapshot::text
    ORDER BY w.not_before,w.order_id,w.installation_id LIMIT 30 FOR UPDATE OF w SKIP LOCKED
  ), claimed AS (
    UPDATE hub_order_live_watches w SET claim_id=gen_random_uuid(),lease_until=now()+interval '90 seconds'
    FROM candidates c WHERE (w.order_id,w.installation_id)=(c.order_id,c.installation_id)
    RETURNING w.claim_id,c.*,now() AS observed_at
  ) SELECT coalesce(jsonb_agg(to_jsonb(claimed)),'[]') INTO result FROM claimed;
  RETURN result;
END;
$$;

COMMIT;
