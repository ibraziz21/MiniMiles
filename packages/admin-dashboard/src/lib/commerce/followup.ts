import type { AdminSessionData } from "@/types";

export const isCommerceId = (value: string) => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
export const canFollowUpCommerce = (session: AdminSessionData) =>
  !session.openAccess && !session.mustChangePassword && ["ops_admin", "super_admin"].includes(session.role);

export const paymentLabels: Record<string, string> = {
  not_submitted: "No payment reference", submitted: "Awaiting payment review", needs_correction: "Correction requested",
  acknowledged: "Payment acknowledged", issue_review: "Payment under issue review",
};
export const incidentLabels: Record<string, string> = {
  payment_review_overdue: "Payment review overdue", merchant_response_overdue: "Merchant response overdue",
  issue_opened: "Order issue reported", pickup_collection_overdue: "Pickup overdue", fulfilment_overdue: "Fulfilment overdue",
  cancellation_requested: "Cancellation request",
  refund_disputed: "Refund disputed",
  reward_entitlement_review: "Miles entitlement review",
  reconciliation_review: "Order reconciliation",
};
export const formatCommerceDate = (value: string) => new Intl.DateTimeFormat("en-KE", {
  timeZone: "Africa/Nairobi", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short",
}).format(new Date(value));
