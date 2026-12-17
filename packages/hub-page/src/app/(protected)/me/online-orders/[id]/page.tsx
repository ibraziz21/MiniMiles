import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const metadata = { title: "Online order status — Akiba Pass" };
export const dynamic = "force-dynamic";
const ORDER_ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

export default async function OnlineOrderStatus({ params }: { params: { id: string } }) {
  if (!ORDER_ID.test(params.id)) notFound();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/me/online-orders/${params.id}`)}`);

  const { data: order, error } = await createAdminClient().from("commerce_orders")
    .select("reference, agreement, payment, review_due_at")
    .eq("id", params.id).eq("buyer_user_id", user.id).maybeSingle();
  if (error) throw new Error("Could not load online order status");
  if (!order) notFound();

  const underReview = ["submitted", "issue_review"].includes(order.payment);
  const delayed = underReview && order.review_due_at && Date.parse(order.review_due_at) <= Date.now();
  const agreementLabels: Record<string, string> = {
    expired: "Order expired", cancelled: "Order cancelled", rejected: "Order declined",
    agreed: "Order accepted", requested: "Waiting for the merchant", awaiting_buyer: "Terms ready for review",
  };
  const paymentLabels: Record<string, string> = {
    not_submitted: "Not recorded", acknowledged: "Merchant acknowledged", needs_correction: "Correction requested",
  };
  const payment = delayed ? "Payment review delayed" : underReview ? "Under review" : paymentLabels[order.payment];

  return (
    <main className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
      <Link href="/me/notifications" className="mb-5 inline-block text-sm font-medium text-akiba-teal underline underline-offset-4">Back to notifications</Link>
      <section className="rounded-2xl border border-akiba-line bg-white p-5 sm:p-7">
        <p className="mb-2 text-sm font-medium text-akiba-muted">Online order {order.reference}</p>
        <h1 className="font-sterling text-2xl font-semibold text-akiba-ink">{agreementLabels[order.agreement] ?? "Order status"}</h1>
        <dl className="mt-5 border-t border-akiba-line pt-4">
          <dt className="text-sm text-akiba-muted">Payment</dt>
          <dd className="mt-1 font-medium text-akiba-ink">{payment ?? "Check the app for details"}</dd>
        </dl>
        {underReview && <p className="mt-4 text-sm text-akiba-muted">Wait for the merchant to finish reviewing your payment before taking another payment action.</p>}
        {order.agreement === "awaiting_buyer" && (
          <a href={`akiba://profile/orders/${params.id.toLowerCase()}`}
            className="mt-5 inline-flex min-h-11 items-center rounded-lg bg-akiba-teal px-4 font-semibold text-white">
            Review terms in the Akiba app
          </a>
        )}
        {order.agreement === "expired" && <Link href="/merchants" className="mt-5 inline-block font-medium text-akiba-teal underline underline-offset-4">Browse merchants</Link>}
      </section>
    </main>
  );
}
