import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireAdminSession } from "@/lib/auth";
import { canFollowUpCommerce, formatCommerceDate, isCommerceId } from "@/lib/commerce/followup";
import { readPilot, readReconciliation, reconciliationAreas, type ReconciliationArea } from "@/lib/commerce/pilot.server";
import { changePilot, openReconciliationIncident } from "./actions";

const selectClass = "h-11 w-full rounded-control border border-border bg-surface px-3 text-base text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary sm:text-sm";
const fieldClass = "grid min-w-0 gap-1.5 text-sm font-medium text-ink";
const panel = "min-w-0 overflow-hidden rounded-lg border border-border bg-surface";
const inner = "p-4 sm:p-5";
const heading = "text-base font-semibold text-ink";
const rowLink = "inline-flex min-h-11 items-center self-start rounded-control border border-border px-3 text-sm font-semibold text-ink hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";
const areas: Record<ReconciliationArea, string> = { payment: "Payment", refund: "Refunds", miles: "Miles", voucher: "Vouchers", stock: "Stock" };
const signals: Record<string, string> = {
  payment_attention: "Payment needs follow-up",
  refund_open: "Refund needs confirmation or review",
  refund_amount_mismatch: "Confirmed refund differs from the merchandise amount",
  miles_pending: "Miles processing needs attention",
  miles_credit_mismatch: "Miles credit or usage differs from the order",
  miles_reversal_mismatch: "Miles reversal differs from the ledger",
  voucher_mismatch: "Voucher redemption or restoration differs from the order",
  closed_stock_hold: "Closed order still holds stock",
  closed_voucher_hold: "Closed order still holds a voucher",
};
const messages: Record<string, string> = {
  saved: "Pilot settings saved.",
  invalid: "Enter a valid account ID and a reason for the change.",
  empty: "Allowlist at least one buyer and one merchant before opening admission.",
  unknown: "The buyer account or active merchant could not be found.",
  failed: "The pilot settings could not be saved. Try again.",
  clear: "This discrepancy has cleared. The queue has been refreshed.",
  "incident-failed": "The follow-up could not be opened. Try again.",
};
const kes = new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES" });
const pageSize = 25;

export default async function CommercePilotPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const session = await requireAdminSession();
  if (!session) redirect("/login");
  if (!canFollowUpCommerce(session)) notFound();
  const subject = typeof searchParams.merchant === "string" ? searchParams.merchant.trim() : "";
  const validMerchant = !subject || isCommerceId(subject);
  const area = reconciliationAreas.find(value => value === searchParams.area) ?? null;
  const requestedPage = Number(typeof searchParams.page === "string" ? searchParams.page : 1);
  const page = Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= 1_000_000 ? requestedPage : 1;
  const [pilot, reconciliation] = await Promise.all([
    readPilot(session.adminUserId),
    validMerchant ? readReconciliation(session.adminUserId, subject || null, area, (page - 1) * pageSize) : null,
  ]);
  const status = typeof searchParams.status === "string" && Object.hasOwn(messages, searchParams.status) ? searchParams.status : "";
  const report = reconciliation?.data;
  const state = pilot.data;
  const admin = session.role === "super_admin";

  function pageLink(next: number) {
    const params = new URLSearchParams({ page: String(next) });
    if (subject) params.set("merchant", subject);
    if (area) params.set("area", area);
    return `/commerce/pilot?${params}#reconciliation`;
  }

  return <>
    <PageHeader title="Pilot operations" />
    <div className="mx-auto grid max-w-6xl gap-5 p-4 sm:gap-6 sm:p-6">
      <nav aria-label="Pilot operations" className="flex flex-wrap gap-2">
        <Link href="/commerce/alerts" className={rowLink}>Order alerts</Link>
        <a href="#reconciliation" className={rowLink}>Reconciliation</a>
        <a href="#admission" className={rowLink}>Admission</a>
      </nav>

      <section id="reconciliation" aria-labelledby="reconciliation-heading" className={`${panel} scroll-mt-32`}>
        <div className={`${inner} border-b border-border`}>
          <h2 id="reconciliation-heading" className={heading}>Reconciliation</h2>
          <p className="mt-1 max-w-prose text-sm text-ink-muted">Review orders and stock that need follow-up. Amounts reflect the order and its recorded merchant activity.</p>
          <form action="/commerce/pilot#reconciliation" className="mt-4 grid items-end gap-3 sm:grid-cols-[minmax(10rem,1fr)_minmax(12rem,2fr)_auto]">
            <label className={fieldClass}>Area
              <select className={selectClass} name="area" defaultValue={area ?? ""}>
                <option value="">All areas</option>
                {reconciliationAreas.map(value => <option key={value} value={value}>{areas[value]}</option>)}
              </select>
            </label>
            <label className={fieldClass}>Merchant ID (optional)
              <Input className="h-11" name="merchant" defaultValue={subject} autoComplete="off" />
            </label>
            <Button variant="outline" className="min-h-11">Apply filters</Button>
          </form>
        </div>
        {status.startsWith("incident-") || status === "clear" ? <p role="status" className={`${inner} text-sm text-ink`}>{messages[status]}</p> : null}
        {!validMerchant ? <p role="alert" className={`${inner} text-sm text-ink`}>Enter a valid merchant account ID.</p> :
          !report ? <p role="alert" className={`${inner} text-sm text-ink`}>Reconciliation is unavailable. Refresh to try again.</p> : <>
          <div className={`${inner} flex flex-wrap items-baseline justify-between gap-2 border-b border-border bg-surface-subtle`}>
            <p className="text-sm font-semibold text-ink">{report.order_count} {report.order_count === 1 ? "order" : "orders"} · {report.stock_count} stock {report.stock_count === 1 ? "difference" : "differences"}</p>
            <p className="text-xs text-ink-muted">Checked <time dateTime={report.as_of}>{formatCommerceDate(report.as_of)}</time></p>
          </div>
          {!report.order_count && !report.stock_count ? <p className={`${inner} text-sm text-ink-muted`}>No discrepancies or unresolved items match these filters.</p> : null}
          {report.orders.length ? <ul aria-label="Orders requiring review" className="divide-y divide-border">
            {report.orders.map(order => <li key={order.id} className={`${inner} grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]`}>
              <div className="min-w-0">
                <h3 className="break-words font-semibold text-ink">{order.reference} <span className="font-normal text-ink-muted">· {order.merchant}</span></h3>
                <ul className="mt-1 grid gap-1 text-sm text-ink">{order.reasons.map(reason => <li key={reason}>{signals[reason] ?? "Order check needs review"}</li>)}</ul>
                {order.reasons.some(reason => reason.startsWith("payment")) && order.payable_minor != null ?
                  <p className="mt-1 text-sm text-ink-muted">Agreed total {kes.format(order.payable_minor / 100)}</p> : null}
                {order.reasons.some(reason => reason.startsWith("refund")) && order.refundable_minor != null ?
                  <p className="mt-1 text-sm text-ink-muted">Merchandise {kes.format(order.refundable_minor / 100)}
                    {order.reported_refund_minor != null && ` · Reported ${kes.format(order.reported_refund_minor / 100)}`}</p> : null}
                <p className="mt-2 text-xs text-ink-muted">{order.assigned ? `Assigned to ${order.assigned_to ?? "an operator"}` : "Unassigned · Ops"}</p>
              </div>
              {order.incident_id ? <Link className={rowLink} href={`/commerce/incidents/${order.incident_id}`} aria-label={`Open incident for ${order.reference}`}>Open incident</Link> :
                <form action={openReconciliationIncident}>
                  <input type="hidden" name="order" value={order.id} />
                  <Button variant="outline" className="min-h-11" aria-label={`Start follow-up for ${order.reference}`}>Start follow-up</Button>
                </form>}
            </li>)}
          </ul> : null}
          {report.stock.length ? <section aria-labelledby="stock-heading" className="border-t border-border">
            <h3 id="stock-heading" className={`${inner} pb-2 font-semibold text-ink`}>Stock differences</h3>
            <ul className="divide-y divide-border">{report.stock.map(item => <li key={item.id} className={`${inner} grid gap-1.5 sm:grid-cols-2`}>
              <div><p className="break-words font-semibold text-ink">{item.name} <span className="font-normal text-ink-muted">· {item.merchant}</span></p>
                <p className="break-all font-mono text-xs text-ink-muted">{item.id}</p></div>
              <p className="text-sm text-ink">{item.reserved} reserved in catalogue · {item.held} held on orders</p>
            </li>)}</ul>
          </section> : null}
          {page > 1 || page * pageSize < Math.max(report.order_count, report.stock_count) ?
            <nav className={`${inner} flex flex-wrap items-center gap-2 border-t border-border`} aria-label="Reconciliation pages">
              {page > 1 && <Link href={pageLink(page - 1)} className={rowLink}>Previous page</Link>}
              <span className="text-sm text-ink-muted">Page {page}</span>
              {page * pageSize < Math.max(report.order_count, report.stock_count) && <Link href={pageLink(page + 1)} className={rowLink}>Next page</Link>}
            </nav> : null}
        </>}
      </section>

      <section id="admission" aria-labelledby="admission-heading" className={`${panel} scroll-mt-32`}>
        <div className={`${inner} border-b border-border`}>
          <h2 id="admission-heading" className={heading}>Pilot admission</h2>
          <p className="mt-1 max-w-prose text-sm text-ink-muted">New orders require an allowlisted buyer and merchant. Existing orders remain available while admission is paused.</p>
        </div>
        {status && !["clear","incident-failed"].includes(status) && <p role="status" className={`${inner} border-b border-border text-sm text-ink`}>{messages[status]}</p>}
        {!state ? <p role="alert" className={`${inner} text-sm text-ink`}>Pilot admission settings are unavailable.</p> : <>
          <div className={`${inner} flex flex-wrap items-center gap-x-4 gap-y-2 bg-surface-subtle`}>
            <strong className="text-sm text-ink">{state.enabled ? "Admission open" : "Admission paused"}</strong>
            <span className="text-sm text-ink-muted">{state.buyers} {state.buyers === 1 ? "buyer" : "buyers"} · {state.merchants} {state.merchants === 1 ? "merchant" : "merchants"} allowlisted</span>
          </div>
          {admin && <div className="grid divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
            <form action={changePilot} className={`${inner} grid content-start gap-3`}>
              <h3 className="font-semibold text-ink">Open or pause admission</h3>
              <input type="hidden" name="scope" value="admission" />
              <input type="hidden" name="state" value={state.enabled ? "disable" : "enable"} />
              <label className={fieldClass}>Reason for admission change<Input name="reason" required maxLength={500} className="h-11" /></label>
              <Button variant={state.enabled ? "outline" : "default"} className="min-h-11 justify-self-start">{state.enabled ? "Pause admission" : "Open admission"}</Button>
            </form>
            <form action={changePilot} className={`${inner} grid content-start gap-3`}>
              <h3 className="font-semibold text-ink">Change an account’s access</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className={fieldClass}>Account type
                  <select className={selectClass} name="scope"><option value="buyer">Buyer</option><option value="merchant">Merchant</option></select>
                </label>
                <label className={fieldClass}>Access
                  <select className={selectClass} name="state"><option value="enable">Add to allowlist</option><option value="disable">Remove from allowlist</option></select>
                </label>
              </div>
              <label className={fieldClass}>Account ID<Input name="subject" required maxLength={36} className="h-11" autoComplete="off" /></label>
              <label className={fieldClass}>Reason for access change<Input name="reason" required maxLength={500} className="h-11" /></label>
              <Button variant="outline" className="min-h-11 justify-self-start">Save access</Button>
            </form>
          </div>}
          <details className={`${inner} border-t border-border`}>
            <summary className="w-fit cursor-pointer rounded text-sm font-semibold text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">Allowlist</summary>
            {state.members.length ? <ul className="mt-3 grid gap-2 text-sm text-ink">{state.members.map(member =>
              <li key={`${member.subject_type}:${member.subject_id}`} className="break-all"><span className="capitalize">{member.subject_type}</span>{member.name && ` · ${member.name}`} · <span className="font-mono text-xs">{member.subject_id}</span></li>)}</ul> :
              <p className="mt-3 text-sm text-ink-muted">No accounts have been allowlisted.</p>}
            {state.buyers + state.merchants > state.members.length && <p className="mt-3 text-sm text-ink-muted">Showing the first 100 accounts.</p>}
          </details>
          <details className={`${inner} border-t border-border`}>
            <summary className="w-fit cursor-pointer rounded text-sm font-semibold text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">Recent changes</summary>
            {state.changes.length ? <ul className="mt-3 grid gap-3 text-sm">{state.changes.map(change =>
              <li key={change.id} className="break-words"><p className="text-ink">
                {change.subject_type === "admission" ? (change.enabled ? "Admission opened" : "Admission paused") :
                  `${change.enabled ? "Added" : "Removed"} ${change.subject_type} ${change.subject_id}`} · {change.operator}</p>
                <p className="text-ink-muted">{change.reason} · <time dateTime={change.created_at}>{formatCommerceDate(change.created_at)}</time></p></li>)}</ul> :
              <p className="mt-3 text-sm text-ink-muted">There are no recorded changes.</p>}
          </details>
        </>}
      </section>
    </div>
  </>;
}
