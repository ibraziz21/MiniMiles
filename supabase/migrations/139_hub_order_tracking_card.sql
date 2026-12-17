BEGIN;

-- The in-app card needs order milestones and public store contacts. Keep
-- those fields out of the smaller snapshots sent to the phone's system UI.
CREATE OR REPLACE FUNCTION public.hub_read_order_tracking(p_buyer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT jsonb_build_object(
    'observedAt', now(),
    'orders', coalesce(jsonb_agg(s.snapshot ORDER BY s.created_at DESC, s.id DESC), '[]'),
    'phoneEnabled', coalesce((SELECT p.orders_enabled FROM hub_notification_preferences p WHERE p.hub_user_id=p_buyer), true)
  )
  FROM (
    SELECT o.id, o.created_at, tracking.snapshot || jsonb_build_object(
      'reference', o.reference,
      'merchantName', p.name,
      'progress', jsonb_build_object(
        'method', o.method,
        'timing', o.timing,
        'confirmed', o.accepted_revision IS NOT NULL,
        'paymentConfirmed', o.payment='acknowledged',
        'handedOver', o.fulfilment='handed_over',
        'completed', o.completed_at IS NOT NULL
      ),
      'storeContacts', jsonb_build_object(
        'phone', coalesce(nullif(btrim(l.public_phone), ''), ps.public_phone),
        'email', coalesce(nullif(btrim(l.public_email), ''), ps.public_email),
        'whatsapp', coalesce(nullif(btrim(l.public_whatsapp), ''), ps.public_whatsapp)
      )
    ) AS snapshot
    FROM commerce_orders o
    JOIN partners p ON p.id=o.merchant_id
    LEFT JOIN partner_settings ps ON ps.partner_id=p.id AND ps.directory_status='published'
      AND p.type='merchant' AND p.status='active' AND NOT (p.id=ANY(_hidden_partner_ids()))
    LEFT JOIN merchant_locations l ON ps.partner_id=l.partner_id AND l.id=o.location_id
      AND l.active AND l.public_confirmed_at IS NOT NULL
    CROSS JOIN LATERAL (SELECT hub_order_tracking_snapshot(o) AS snapshot) tracking
    WHERE o.buyer_user_id=p_buyer AND (o.updated_at>now()-interval '24 hours' OR NOT (tracking.snapshot->>'ended')::boolean)
    ORDER BY (tracking.snapshot->>'ended')::boolean, o.created_at DESC, o.id DESC
    LIMIT 25
  ) s;
$$;

COMMIT;
