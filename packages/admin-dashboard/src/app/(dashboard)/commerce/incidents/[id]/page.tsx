import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/shell/PageHeader";
import { IncidentActions } from "@/components/commerce/IncidentActions";
import { AppealDecision } from "@/components/commerce/AppealDecision";
import { requireAdminSession } from "@/lib/auth";
import { canFollowUpCommerce, formatCommerceDate, incidentLabels, isCommerceId, paymentLabels } from "@/lib/commerce/followup";
import { getAppealOrder, getCancellationForIncident, getCommerceIncident, getCommerceIncidentActivity, getMerchantPushOutcome, type CommerceIncident } from "@/lib/commerce/followup.server";

const historyLabels: Record<string, string> = { claim: "Claimed incident", note: "Added follow-up note", resolve: "Closed incident" };
const caseAuthors = { buyer: "Buyer", merchant: "Merchant", admin: "Akiba" };
const currency = new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES" });
const refundLabels: Record<string, string> = { none: "Pending review", agreed: "Refund agreed", reported_sent: "Refund reported", contested: "Refund disputed", confirmed: "Refund confirmed" };
const deliveryLabels: Record<string, string> = {
  provider_accepted: "Accepted by push service", no_device: "Recipient without a registered device",
  pending: "Queued", processing: "Sending", retry: "Scheduled to retry", failed: "Delivery failed",
  suppressed: "Skipped after eligibility check", unrecorded: "Merchant dashboard alert only",
};

export default async function CommerceIncidentPage({ params }: { params: { id: string } }) {
  const session = await requireAdminSession();
  if (!session) redirect("/login");
  if (!canFollowUpCommerce(session) || !isCommerceId(params.id)) notFound();
  const [incidentResult, history, delivery] = await Promise.all([
    getCommerceIncident(params.id), getCommerceIncidentActivity(params.id), getMerchantPushOutcome(params.id, session.adminUserId),
  ]);
  if (incidentResult.error) return <><PageHeader title="Order incident" /><p className="p-4 text-ink" role="alert">This incident is unavailable. Refresh to try again.</p></>;
  if (!incidentResult.data) notFound();
  const incident = incidentResult.data as unknown as CommerceIncident;
  const [cancellation, appeal] = await Promise.all([
    getCancellationForIncident(incident),
    session.role === "super_admin" ? getAppealOrder(incident, session.adminUserId) : null,
  ]);
  const appealOrder = appeal?.data;
  const issue = appealOrder?.issue;
  const order = incident.commerce_orders;
  const assignee = incident.assigned_to === session.adminUserId ? "You" : incident.assigned_to ? "Another admin" : "Unassigned";
  const active = incident.state !== "resolved";
  const state = incident.state === "resolved" ? "Closed" : incident.state === "acknowledged" ? "In follow-up" : "Open";

  return <>
    <PageHeader title="Order incident" />
    <div className="mx-auto grid max-w-3xl gap-4 p-4 sm:p-6">
      {incident.trigger === "reconciliation_review" ?
        <Link className="flex min-h-11 w-fit items-center rounded-control text-sm font-semibold text-ink underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" href="/commerce/pilot#reconciliation">Back to reconciliation</Link> :
        <Link className="flex min-h-11 w-fit items-center rounded-control text-sm font-semibold text-ink underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" href="/commerce/alerts">Back to order alerts</Link>}
      <section aria-labelledby="incident-heading" className="rounded-lg border border-border bg-surface p-4 sm:p-5">
        <p className="text-sm text-ink-muted">{order.reference} · {order.partners.name}</p>
        <h2 id="incident-heading" className="mt-1 text-xl font-semibold text-ink">
          {cancellation.data ? "Cancellation request" : incidentLabels[incident.trigger] ?? "Order follow-up"}
        </h2>
        {cancellation.data && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-ink">{cancellation.data}</p>}
        {cancellation.error && <p role="alert" className="mt-2 text-sm text-ink">Issue details are unavailable. Refresh to try again.</p>}
        <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
          <div><dt className="text-ink-muted">Incident status</dt><dd className="font-medium text-ink">{state}</dd></div>
          <div><dt className="text-ink-muted">Assigned to</dt><dd className="font-medium text-ink">{assignee}</dd></div>
          <div><dt className="text-ink-muted">Payment status</dt><dd className="font-medium text-ink">{paymentLabels[order.payment] ?? "Unknown"}</dd></div>
          <div><dt className="text-ink-muted">Opened</dt><dd className="font-medium text-ink"><time dateTime={incident.created_at}>{formatCommerceDate(incident.created_at)}</time></dd></div>
        </dl>
      </section>
      {appeal?.error && <p role="alert" className="text-sm text-ink">The case is unavailable. Refresh to try again.</p>}
      {appealOrder && issue && <>
        <section aria-labelledby="case-details-heading" className="grid gap-3 rounded-lg border border-border bg-surface p-4 sm:p-5">
          <h2 id="case-details-heading" className="font-semibold text-ink">Case and refund details</h2>
          {issue.openedReason && issue.openedReason !== cancellation.data && <p className="whitespace-pre-wrap break-words text-sm text-ink">{issue.openedReason}</p>}
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div><dt className="text-ink-muted">Refund status</dt><dd>{issue.state === "closed_unresolved" ? "Closed without resolution" : refundLabels[appealOrder.refund]}</dd></div>
            <div><dt className="text-ink-muted">Merchandise amount</dt><dd>{currency.format(appealOrder.quote.refundableMinor / 100)}</dd></div>
            {appealOrder.quote.deliveryMinor > 0 && <div><dt className="text-ink-muted">Excluded delivery fee</dt><dd>{currency.format(appealOrder.quote.deliveryMinor / 100)}</dd></div>}
            {issue.refundReport?.reference && <div><dt className="text-ink-muted">Refund reference</dt><dd className="break-all">{issue.refundReport.reference}</dd></div>}
            {issue.refundReport?.sentAt && <div><dt className="text-ink-muted">Reported sent</dt><dd>{formatCommerceDate(issue.refundReport.sentAt)}</dd></div>}
          </dl>
          {issue.messages?.map(entry => <div key={entry.id} className="border-t border-border pt-2 text-sm">
            <p className="text-ink-muted">{caseAuthors[entry.author]} · {formatCommerceDate(entry.createdAt)}</p>
            <p className="whitespace-pre-wrap break-words text-ink">{entry.message}</p>
          </div>)}
        </section>
        <AppealDecision key={issue.id} orderId={order.id} issueId={issue.id} version={appealOrder.aggregateVersion}
          amountMinor={appealOrder.quote.refundableMinor} available={issue.appealOptions ?? []} />
      </>}
      <section aria-labelledby="merchant-push" className="rounded-lg border border-border bg-surface p-4 sm:p-5">
        <h2 id="merchant-push" className="font-semibold text-ink">Merchant device notifications</h2>
        {delivery.error ? <p role="alert" className="mt-2 text-sm text-ink">Device notification status is unavailable. Refresh to try again.</p>
          : !delivery.data?.length ? <p className="mt-2 text-sm text-ink-muted">No device notification activity is recorded for this incident.</p>
          : <>
            <ul className="mt-2 divide-y divide-border">
              {delivery.data.map(item => <li key={item.status} className="flex justify-between gap-3 py-2 text-sm text-ink">
                <span>{deliveryLabels[item.status] ?? "Unknown status"}</span><span>{item.targets}</span>
              </li>)}
            </ul>
            {delivery.data.some(item => item.status === "provider_accepted") && <p className="mt-2 text-sm text-ink-muted">The push service accepted the alert. Device receipt is unconfirmed.</p>}
          </>}
      </section>
      <IncidentActions id={incident.id} canClaim={active && !incident.assigned_to} canUpdate={active && (incident.assigned_to === session.adminUserId || session.role === "super_admin")} />
      <section aria-labelledby="incident-history" className="overflow-hidden rounded-lg border border-border bg-surface">
        <h2 className="border-b border-border px-4 py-3 font-semibold text-ink sm:px-5" id="incident-history">Follow-up history</h2>
        {history.error ? <p role="alert" className="p-4 text-sm text-ink">History is unavailable. Refresh to try again.</p> : history.data.length === 0 ? (
          <p className="p-4 text-sm text-ink-muted">No follow-up recorded yet.</p>
        ) : <ol className="divide-y divide-border">
          {history.data.map(entry => <li key={entry.id} className="px-4 py-3 sm:px-5">
            <p className="text-sm font-semibold text-ink">{historyLabels[entry.action] ?? "Updated incident"}</p>
            <p className="mt-0.5 text-sm text-ink-muted">{entry.actor_id === session.adminUserId ? "You" : "Admin"} · <time dateTime={entry.created_at}>{formatCommerceDate(entry.created_at)}</time></p>
            {entry.note && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-ink">{entry.note}</p>}
          </li>)}
        </ol>}
      </section>
    </div>
  </>;
}
