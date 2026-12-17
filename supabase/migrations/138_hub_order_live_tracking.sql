BEGIN;

-- One subscription tracks one order on one install. The stored delivery key
-- includes the display state as well as the order version, since a countdown
-- can become overdue even when there is no new order write.
CREATE TABLE public.hub_order_live_watches (
  order_id uuid NOT NULL REFERENCES public.commerce_orders(id) ON DELETE CASCADE,
  installation_id uuid NOT NULL,
  buyer_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('android','ios')),
  activity_token text CHECK (activity_token IS NULL OR activity_token ~ '^[0-9a-f]{32,512}$'),
  delivered_key text,
  claim_id uuid,
  lease_until timestamptz,
  not_before timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(order_id, installation_id)
);
ALTER TABLE public.hub_order_live_watches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hub_order_live_watches FROM PUBLIC, anon, authenticated;
GRANT SELECT, DELETE ON public.hub_order_live_watches TO service_role;

CREATE FUNCTION public.hub_order_tracking_snapshot(target public.commerce_orders) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public AS $$
  WITH state AS (SELECT CASE
    WHEN (target).refund IN ('agreed','reported_sent','contested') THEN 'refund'
    WHEN (target).issue_state='closed_unresolved' THEN 'closed'
    WHEN public.commerce_can_submit_reported_payment(target) THEN 'payment_code'
    WHEN (target).payment IN ('submitted','issue_review') THEN 'payment_review'
    WHEN (target).issue_state='open' THEN 'support'
    WHEN (target).refund='confirmed' THEN 'refunded'
    WHEN (target).completed_at IS NOT NULL THEN 'completed'
    WHEN (target).agreement IN ('cancelled','rejected','expired') THEN (target).agreement
    WHEN (target).agreement='requested' THEN 'requested'
    WHEN (target).agreement='awaiting_buyer' THEN 'quote'
    WHEN (target).payment='needs_correction' THEN 'payment_code'
    WHEN (target).fulfilment='dispatched' THEN 'dispatched'
    WHEN (target).fulfilment='ready_for_pickup' THEN 'pickup'
    WHEN (target).fulfilment='handed_over' THEN 'handover'
    WHEN (target).payment='not_submitted' AND (target).timing='prepaid' THEN 'payment_due'
    ELSE 'preparing' END AS phase), display AS (
    SELECT phase,
      CASE phase WHEN 'requested' THEN (target).response_due_at WHEN 'quote' THEN (target).quote_due_at
        WHEN 'payment_due' THEN (target).payment_due_at WHEN 'payment_review' THEN (target).review_due_at
        WHEN 'preparing' THEN (target).fulfilment_due_at WHEN 'pickup' THEN (target).collection_due_at END AS due,
      phase IN ('closed','refunded','completed','cancelled','rejected','expired') AS ended
    FROM state
  ) SELECT jsonb_build_object('id',(target).id,'version',(target).version,'phase',phase,'deadline',due,'ended',ended,
    'title',CASE phase WHEN 'refund' THEN 'Refund in progress' WHEN 'closed' THEN 'Case closed'
      WHEN 'payment_code' THEN 'M-Pesa code needed' WHEN 'payment_review' THEN CASE WHEN due<=now() THEN 'Payment review delayed' ELSE 'Payment under review' END
      WHEN 'support' THEN 'Order needs attention' WHEN 'refunded' THEN 'Refund confirmed' WHEN 'completed' THEN 'Order completed'
      WHEN 'cancelled' THEN 'Order cancelled' WHEN 'rejected' THEN 'Order declined' WHEN 'expired' THEN 'Order expired'
      WHEN 'requested' THEN CASE WHEN due<=now() THEN 'Merchant response overdue' ELSE 'Waiting for merchant' END
      WHEN 'quote' THEN 'Review order terms' WHEN 'dispatched' THEN 'On the way' WHEN 'pickup' THEN 'Ready for pickup'
      WHEN 'handover' THEN 'Handover recorded' WHEN 'payment_due' THEN CASE WHEN due<=now() THEN 'Payment window ended' ELSE 'Ready to pay' END
      ELSE 'Preparing' END,
    'overdue',COALESCE(due<=now(),false),
    'promoted',COALESCE((phase='dispatched' AND (target).method='delivery' AND (target).dispatched_at>now()-interval '2 hours') OR
      (phase='pickup' AND due>now() AND due<=now()+interval '2 hours'),false),
    'creditedMiles',CASE WHEN (target).reward='credited' THEN (target).credited_miles END)
  FROM display;
$$;

CREATE FUNCTION public.hub_read_order_tracking(p_buyer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT jsonb_build_object('observedAt',now(),'orders',coalesce(jsonb_agg(s.snapshot ORDER BY s.created_at DESC,s.id DESC),'[]'),
    'phoneEnabled',coalesce((SELECT p.orders_enabled FROM hub_notification_preferences p WHERE p.hub_user_id=p_buyer),true))
  FROM (
    SELECT o.id,o.created_at,hub_order_tracking_snapshot(o)||jsonb_build_object('reference',o.reference,'merchantName',p.name) AS snapshot
    FROM commerce_orders o JOIN partners p ON p.id=o.merchant_id
    WHERE o.buyer_user_id=p_buyer AND (o.updated_at>now()-interval '24 hours' OR NOT (hub_order_tracking_snapshot(o)->>'ended')::boolean)
    ORDER BY (hub_order_tracking_snapshot(o)->>'ended')::boolean,o.created_at DESC,o.id DESC LIMIT 25
  ) s;
$$;

CREATE FUNCTION public.hub_watch_order_tracking(p_buyer uuid,p_order uuid,p_installation uuid,p_platform text,p_token text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF (p_platform='ios') IS DISTINCT FROM (p_token IS NOT NULL) THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM commerce_orders o WHERE o.id=p_order AND o.buyer_user_id=p_buyer
    AND NOT (hub_order_tracking_snapshot(o)->>'ended')::boolean) THEN RETURN false; END IF;
  INSERT INTO hub_order_live_watches(order_id,installation_id,buyer_id,platform,activity_token,expires_at)
    VALUES(p_order,p_installation,p_buyer,p_platform,p_token,now()+CASE WHEN p_platform='ios' THEN interval '8 hours' ELSE interval '7 days' END)
    ON CONFLICT(order_id,installation_id) DO UPDATE SET activity_token=excluded.activity_token,
      expires_at=CASE WHEN hub_order_live_watches.activity_token IS DISTINCT FROM excluded.activity_token OR excluded.platform='android'
        THEN excluded.expires_at ELSE hub_order_live_watches.expires_at END,
      delivered_key=CASE WHEN hub_order_live_watches.activity_token IS DISTINCT FROM excluded.activity_token THEN NULL ELSE hub_order_live_watches.delivered_key END,
      claim_id=CASE WHEN hub_order_live_watches.activity_token IS DISTINCT FROM excluded.activity_token THEN NULL ELSE hub_order_live_watches.claim_id END,
      lease_until=CASE WHEN hub_order_live_watches.activity_token IS DISTINCT FROM excluded.activity_token THEN NULL ELSE hub_order_live_watches.lease_until END
    WHERE hub_order_live_watches.buyer_id=p_buyer AND hub_order_live_watches.platform=p_platform;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION public.hub_claim_order_tracking(p_android boolean,p_ios boolean) RETURNS jsonb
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
    LEFT JOIN hub_user_devices d ON d.hub_user_id=w.buyer_id AND d.installation_id=w.installation_id AND d.platform=w.platform AND d.status='active'
    LEFT JOIN hub_notification_preferences p ON p.hub_user_id=w.buyer_id
    CROSS JOIN LATERAL (SELECT CASE WHEN p.orders_enabled IS FALSE THEN hub_order_tracking_snapshot(o)||'{"ended":true}'::jsonb
      ELSE hub_order_tracking_snapshot(o) END AS snapshot) s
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

CREATE FUNCTION public.hub_finish_order_tracking(p_claim uuid,p_key text,p_end boolean,p_retry boolean) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$
  DELETE FROM hub_order_live_watches WHERE claim_id=p_claim AND p_end AND NOT p_retry;
  UPDATE hub_order_live_watches SET delivered_key=CASE WHEN p_retry THEN delivered_key ELSE p_key END,
    not_before=CASE WHEN p_retry THEN now()+interval '1 minute' ELSE now() END,
    claim_id=NULL,lease_until=NULL WHERE claim_id=p_claim;
$$;

REVOKE ALL ON FUNCTION public.hub_order_tracking_snapshot(public.commerce_orders),public.hub_read_order_tracking(uuid),
  public.hub_watch_order_tracking(uuid,uuid,uuid,text,text),public.hub_claim_order_tracking(boolean,boolean),
  public.hub_finish_order_tracking(uuid,text,boolean,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hub_read_order_tracking(uuid),public.hub_watch_order_tracking(uuid,uuid,uuid,text,text),
  public.hub_claim_order_tracking(boolean,boolean),public.hub_finish_order_tracking(uuid,text,boolean,boolean) TO service_role;

COMMIT;
