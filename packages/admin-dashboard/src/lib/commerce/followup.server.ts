import { supabase } from "@/lib/supabase";

const incidentProjection = "id,trigger,dedupe_key,priority,state,assigned_to,created_at,resolved_at,commerce_orders!inner(id,reference,merchant_id,payment,partners!inner(name))";

export function listCommerceIncidents() {
  return supabase.from("commerce_incidents").select(incidentProjection)
    .in("state", ["open", "acknowledged"]).order("priority", { ascending: false })
    .order("created_at", { ascending: true }).limit(50);
}

export function getCommerceIncident(id: string) {
  return supabase.from("commerce_incidents").select(incidentProjection).eq("id", id).maybeSingle();
}

export function getCommerceIncidentActivity(id: string) {
  return supabase.from("commerce_incident_activity").select("id,actor_id,action,note,created_at")
    .eq("incident_id", id).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(100);
}

export async function getCancellationForIncident(incident: CommerceIncident) {
  if (!["issue_opened", "cancellation_requested"].includes(incident.trigger)) return { data: null, error: null };
  const issueId = incident.dedupe_key.match(/^(?:issue|cancellation):([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1];
  if (!issueId) return { data: null, error: null };
  const { data, error } = await supabase.from("commerce_issues").select("kind,reason,cancellation_request_reason").eq("id", issueId)
    .eq("order_id", incident.commerce_orders.id).maybeSingle();
  return { data: data?.cancellation_request_reason ?? (data?.kind === "cancellation" ? data.reason : null), error };
}

type AppealOrder = {
  aggregateVersion: number;
  refund: string;
  quote: { refundableMinor: number; deliveryMinor: number };
  issue: {
    id: string; state: string; outcome: string | null; openedReason: string;
    appealOptions: string[];
    messages: { id: string; author: "buyer" | "merchant" | "admin"; message: string; createdAt: string }[];
    refundReport: { reference: string | null; amountMinor: number; sentAt: string; confirmedAt: string | null } | null;
  } | null;
};

export async function getAppealOrder(incident: CommerceIncident, actorId: string) {
  const caseId = incident.dedupe_key.match(/^(?:issue|cancellation):([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1];
  const disputeReportId = incident.trigger === "refund_disputed" ? incident.dedupe_key.match(/^refund-dispute:([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1] : undefined;
  if (!caseId && !disputeReportId) return { data: null, error: null };

  const orderId = incident.commerce_orders.id;
  const [view, linkedReport] = await Promise.all([
    supabase.rpc("commerce_order_view", { p_order_id: orderId, p_actor: actorId, p_kind: "admin" }),
    disputeReportId ? supabase.from("commerce_refund_reports").select("issue_id")
      .eq("order_id", orderId).eq("id", disputeReportId).maybeSingle() : null,
  ]);
  const error = view.error ?? linkedReport?.error ?? null;
  const order = view.data as AppealOrder | null;
  const linkedId = caseId ?? linkedReport?.data?.issue_id;
  return { data: order?.issue && order.issue.id === linkedId ? order : null, error };
}

export async function getMerchantPushOutcome(incidentId: string, actorId: string) {
  const result = await supabase.rpc("commerce_incident_merchant_push", { p_incident: incidentId, p_actor: actorId });
  return { ...result, data: result.data as { status: string; targets: number; last_updated_at: string }[] | null };
}

export async function getCommerceStaffAlerts(actorId: string) {
  const result = await supabase.rpc("commerce_list_staff_alerts", { p_audience: "admin", p_actor: actorId });
  return { ...result, data: result.data as StaffAlert[] | null };
}

interface StaffAlert {
  id: string;
  title: string;
  order_reference: string;
  incident_id: string | null;
  created_at: string;
}

export interface CommerceIncident {
  id: string;
  state: "open" | "acknowledged" | "resolved";
  trigger: string;
  dedupe_key: string;
  priority: number;
  assigned_to: string | null;
  created_at: string;
  resolved_at: string | null;
  commerce_orders: { id: string; reference: string; payment: string; merchant_id: string; partners: { name: string } };
}
