import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/shell/PageHeader";
import { requireAdminSession } from "@/lib/auth";
import { canFollowUpCommerce, formatCommerceDate, incidentLabels, paymentLabels } from "@/lib/commerce/followup";
import { getCommerceStaffAlerts, listCommerceIncidents, type CommerceIncident } from "@/lib/commerce/followup.server";

const rowLink = "inline-flex min-h-11 shrink-0 items-center self-start rounded-control border border-border px-3 text-sm font-semibold text-ink hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";

export default async function CommerceAlertsPage() {
  const session = await requireAdminSession();
  if (!session) redirect("/login");
  if (!canFollowUpCommerce(session)) notFound();
  const [inbox, queue] = await Promise.all([getCommerceStaffAlerts(session.adminUserId), listCommerceIncidents()]);
  const incidents = (queue.data ?? []) as unknown as CommerceIncident[];

  return <>
    <PageHeader title="Order alerts" />
    <div className="mx-auto grid max-w-5xl gap-6 p-4 sm:p-6">
      <Link href="/commerce/pilot" className={`${rowLink} w-fit`}>Pilot operations</Link>
      <section aria-labelledby="commerce-queue-heading" className="overflow-hidden rounded-lg border border-border bg-surface">
        <div className="border-b border-border px-4 py-3 sm:px-5">
          <h2 id="commerce-queue-heading" className="font-semibold text-ink">Open follow-ups</h2>
          <p className="mt-1 text-sm text-ink-muted">Claim an incident to record contact with the merchant and track the outcome.</p>
        </div>
        {queue.error ? <p role="alert" className="p-4 text-sm text-ink">The follow-up queue is unavailable. Refresh to try again.</p> : incidents.length === 0 ? (
          <p className="p-4 text-sm text-ink-muted sm:px-5">There are no open incidents.</p>
        ) : <ul className="divide-y divide-border">
          {incidents.map(incident => <li key={incident.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-5">
            <div className="min-w-0">
              <p className="font-semibold text-ink">{incidentLabels[incident.trigger] ?? "Order follow-up"}</p>
              <p className="mt-0.5 break-words text-sm text-ink-muted">{incident.commerce_orders.partners.name} · {incident.commerce_orders.reference}</p>
              <p className="mt-1 text-sm text-ink">{paymentLabels[incident.commerce_orders.payment] ?? "Payment status unavailable"} · {incident.assigned_to === session.adminUserId ? "Assigned to you" : incident.assigned_to ? "Assigned" : "Unassigned"}</p>
            </div>
            <Link className={rowLink} href={`/commerce/incidents/${incident.id}`} aria-label={`Open incident for ${incident.commerce_orders.reference}`}>Open incident</Link>
          </li>)}
        </ul>}
      </section>
      <section aria-labelledby="commerce-inbox-heading" className="overflow-hidden rounded-lg border border-border bg-surface">
        <h2 id="commerce-inbox-heading" className="border-b border-border px-4 py-3 font-semibold text-ink sm:px-5">Alerts sent to you</h2>
        {inbox.error ? <p role="alert" className="p-4 text-sm text-ink">Your alerts are unavailable. Refresh to try again.</p> : !inbox.data?.length ? (
          <p className="p-4 text-sm text-ink-muted sm:px-5">You have no order alerts yet.</p>
        ) : <ul className="divide-y divide-border">
          {inbox.data.map(alert => <li key={alert.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:justify-between sm:px-5">
            <div className="min-w-0"><p className="font-semibold text-ink">{alert.title}</p><p className="mt-0.5 text-sm text-ink-muted">{alert.order_reference} · <time dateTime={alert.created_at}>{formatCommerceDate(alert.created_at)}</time></p></div>
            {alert.incident_id && <Link className={rowLink} href={`/commerce/incidents/${alert.incident_id}`} aria-label={`View alert incident for ${alert.order_reference}`}>View incident</Link>}
          </li>)}
        </ul>}
      </section>
    </div>
  </>;
}
