import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { ArrowLeft, Bell, XCircle, Ticket, AlertTriangle, Gift, Store } from "lucide-react";
import { PushNotificationSettings } from "@/components/PushNotificationSettings";
import { EarnIcon, MilesAmount } from "@/components/MilesIcon";
import { MilesEarnedLink } from "./MilesEarnedLink";

export const metadata = { title: "Notifications — Akiba Pass" };

const TEMPLATE_CONFIG: Record<string, { label: string; icon: React.ReactNode }> = {
  voucher_ready:          { label: "Voucher ready",             icon: <Ticket className="h-4 w-4" /> },
  voucher_failed:         { label: "Voucher purchase failed",   icon: <XCircle className="h-4 w-4" /> },
  voucher_reconciliation: { label: "Voucher purchase in review", icon: <AlertTriangle className="h-4 w-4" /> },
  referral_signup_held:        { label: "Friend joined — Miles pending",   icon: <Gift className="h-4 w-4" /> },
  referral_signup_released:    { label: "Referral Miles earned",           icon: <Gift className="h-4 w-4" /> },
  referral_activation_held:    { label: "Friend became active — Miles pending", icon: <Gift className="h-4 w-4" /> },
  referral_activation_released:{ label: "Referral complete",               icon: <Gift className="h-4 w-4" /> },
  referral_manual_review:      { label: "Referral reward under review",    icon: <AlertTriangle className="h-4 w-4" /> },
  miles_earned:                { label: "Miles earned",                    icon: <EarnIcon className="h-4 w-4" /> },
  contribution_requested:      { label: "Share a recommendation",          icon: <Store className="h-4 w-4" /> },
  saved_place_offer:           { label: "New offer at a place you saved",  icon: <Store className="h-4 w-4" /> },
  voucher_expiring:            { label: "Voucher expires soon",            icon: <Ticket className="h-4 w-4" /> },
  commerce_merchant_response_overdue: { label: "Order request expired",  icon: <AlertTriangle className="h-4 w-4" /> },
  commerce_revise_quote: { label: "Review updated order terms", icon: <Bell className="h-4 w-4" /> },
  commerce_payment_review_overdue:    { label: "Payment review delayed", icon: <AlertTriangle className="h-4 w-4" /> },
  commerce_dispatch: { label: "Your order is on its way", icon: <Bell className="h-4 w-4" /> },
  commerce_mark_pickup_ready: { label: "Your order is ready for pickup", icon: <Bell className="h-4 w-4" /> },
  commerce_fulfilment_overdue: { label: "Your order is taking longer", icon: <Bell className="h-4 w-4" /> },
  commerce_pickup_collection_reminder: { label: "Your order is waiting for pickup", icon: <Bell className="h-4 w-4" /> },
  commerce_pickup_collection_due_soon: { label: "Pickup deadline soon", icon: <Bell className="h-4 w-4" /> },
  commerce_pickup_collection_overdue: { label: "Pickup deadline passed", icon: <Bell className="h-4 w-4" /> },
  commerce_propose_extension: { label: "The merchant proposed a new deadline", icon: <Bell className="h-4 w-4" /> },
  commerce_record_refund: { label: "Merchant reported a refund", icon: <Bell className="h-4 w-4" /> },
  commerce_decide_appeal: { label: "Akiba updated your order case", icon: <Bell className="h-4 w-4" /> },
  commerce_quote_revised: { label: "A merchant sent you a quote", icon: <Bell className="h-4 w-4" /> },
  feature_announcement:        { label: "Akiba feature update",            icon: <Bell className="h-4 w-4" /> },
  merchant_announcement:       { label: "New Akiba merchant",              icon: <Store className="h-4 w-4" /> },
  general_announcement:        { label: "Akiba update",                    icon: <Bell className="h-4 w-4" /> },
};

type NotificationRow = {
  id: string;
  template: string;
  created_at: string;
  metadata: Record<string, unknown>;
  deep_link: string | null;
};

const RETIRED_COMMERCE_TEMPLATES = new Set([
  "order_placed",
  "order_accepted",
  "order_dispatched",
  "order_delivered",
  "digital_delivered",
  "order_cancelled",
  "refund_initiated",
  "refund_completed",
]);

async function getNotifications(userId: string, email: string | null): Promise<NotificationRow[]> {
  const admin = createAdminClient();

  const { data: walletRows } = await admin
    .from("hub_user_wallets")
    .select("address")
    .eq("user_id", userId);

  const refs = [
    ...(walletRows ?? []).map((r: { address: string }) => r.address),
    ...(email ? [email] : []),
    userId,
  ];

  const { data } = await admin
    .from("notification_outbox")
    .select("id, template, created_at, metadata, deep_link")
    .in("user_ref", refs)
    .order("created_at", { ascending: false })
    .limit(50);

  return ((data ?? []) as NotificationRow[]).filter(
    (notification) => !RETIRED_COMMERCE_TEMPLATES.has(notification.template),
  );
}

export default async function NotificationsPage() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login?next=/me/notifications");

  const notifications = await getNotifications(user.id, user.email ?? null);

  return (
    <main className="mx-auto max-w-2xl px-4 py-8 sm:px-6">
      <a href="/me" className="mb-6 flex items-center gap-1.5 text-sm text-akiba-muted hover:text-akiba-ink">
        <ArrowLeft className="h-4 w-4" /> My profile
      </a>

      <h1 className="mb-6 font-sterling text-2xl font-semibold text-akiba-ink">Notifications</h1>

      <div className="mb-6">
        <PushNotificationSettings />
      </div>

      {notifications.length === 0 ? (
        <div className="flex flex-col items-center rounded-2xl border border-dashed border-akiba-line bg-white py-14 text-center">
          <Bell className="mb-3 h-10 w-10 text-akiba-line" />
          <p className="font-medium text-akiba-ink">No notifications yet</p>
          <p className="mt-1 text-sm text-akiba-muted">Voucher, Miles and reward updates will show up here.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {notifications.map((n) => {
            const cfg = TEMPLATE_CONFIG[n.template] ?? { label: n.template, icon: <Bell className="h-4 w-4" /> };
            const announcementTitle =
              n.template.endsWith("_announcement") && typeof n.metadata.title === "string"
                ? n.metadata.title
                : null;
            const announcementBody =
              n.template.endsWith("_announcement") && typeof n.metadata.body === "string"
                ? n.metadata.body
                : null;
            // §8 — feed row shows "N Miles earned / Merchant · date / View
            // progress". Malformed/missing amount degrades to the plain
            // "Miles earned" label (cfg.label), never raw metadata.
            const milesEarnedAmount =
              n.template === "miles_earned" && typeof n.metadata.amountMiles === "number" && Number.isFinite(n.metadata.amountMiles)
                ? n.metadata.amountMiles
                : null;
            const milesEarnedMerchant =
              n.template === "miles_earned" && typeof n.metadata.merchantName === "string" && n.metadata.merchantName.trim()
                ? n.metadata.merchantName.trim()
                : null;
            const dateLabel = new Date(n.created_at).toLocaleString("en-KE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
            return (
              <div key={n.id} className="flex items-start gap-3 rounded-2xl border border-akiba-line bg-white p-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-akiba-tint text-akiba-teal">
                  {cfg.icon}
                </div>
                <div className="min-w-0 flex-1">
                  {milesEarnedAmount !== null ? (
                    <p className="flex items-center gap-1 font-medium text-akiba-ink">
                      <MilesAmount amount={milesEarnedAmount} size="sm" /> earned
                    </p>
                  ) : (
                    <p className="font-medium text-akiba-ink">{announcementTitle ?? cfg.label}</p>
                  )}
                  {announcementBody && <p className="mt-0.5 text-sm text-akiba-muted">{announcementBody}</p>}
                  {n.deep_link ? (
                    n.template === "miles_earned" ? (
                      <MilesEarnedLink href={n.deep_link} />
                    ) : (
                      <a href={n.deep_link} className="text-xs text-akiba-teal hover:underline">
                        View details
                      </a>
                    )
                  ) : null}
                  <p className="mt-0.5 text-xs text-akiba-muted">
                    {milesEarnedMerchant ? `${milesEarnedMerchant} · ` : ""}
                    {dateLabel}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </main>
  );
}
