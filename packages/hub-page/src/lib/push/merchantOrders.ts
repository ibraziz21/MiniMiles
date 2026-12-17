import webpush from "web-push";
import { createAdminClient } from "@/lib/supabase/admin";

type Delivery = { id: string; lease_token: string };
type Target = { alert_id: string; order_id: string; event_type: string; endpoint: string; p256dh: string; auth_key: string; ttl: number };
type Result = "provider_accepted" | "device_gone" | "provider_rejected" | "provider_unavailable" | "stale";

function providerFailure(error: unknown): Result {
  const status = (error as { statusCode?: number } | null)?.statusCode;
  if (status === 404 || status === 410) return "device_gone";
  if (status === undefined || status === 408 || status === 429 || status >= 500) return "provider_unavailable";
  return "provider_rejected";
}

export async function processMerchantOrderPushes() {
  const publicKey = process.env.MERCHANT_ORDER_PUSH_VAPID_PUBLIC_KEY;
  const privateKey = process.env.MERCHANT_ORDER_PUSH_VAPID_PRIVATE_KEY;
  const subject = process.env.MERCHANT_ORDER_PUSH_VAPID_SUBJECT;
  if (!publicKey || !privateKey || !subject) throw new Error("Merchant push credentials unavailable");

  const admin = createAdminClient();
  const queued = await admin.rpc("commerce_queue_merchant_pushes", { p_limit: 100 });
  if (queued.error) throw new Error("Could not queue merchant pushes");
  const claimed = await admin.rpc("commerce_claim_merchant_pushes", { p_limit: 25 });
  if (claimed.error) throw new Error("Could not claim merchant pushes");

  const jobs = (claimed.data ?? []) as Delivery[];
  const completed = await Promise.allSettled(jobs.map(async job => {
    const args = { p_delivery: job.id, p_lease: job.lease_token };
    const lookup = await admin.rpc("commerce_merchant_push_target", args);
    if (lookup.error) throw new Error("Could not check merchant push target");
    const target = (lookup.data as Target[] | null)?.[0];
    let result: Result = "stale";
    if (target && target.ttl > 0) {
      const message = JSON.stringify({ v: 1, id: target.alert_id, type: target.event_type, url: `/commerce/orders/${target.order_id}` });
      try {
        await webpush.sendNotification({
          endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth_key },
        }, message, {
          vapidDetails: { subject, publicKey, privateKey }, TTL: target.ttl, timeout: 6000,
          urgency: "high", topic: target.alert_id.replace(/-/g, ""),
        });
        result = "provider_accepted";
      } catch (error) {
        result = providerFailure(error);
      }
    }
    const completion = await admin.rpc("commerce_complete_merchant_push", { ...args, p_result: result });
    if (completion.error || completion.data === "fenced") throw new Error("Could not settle merchant push");
    return completion.data as string;
  }));

  const summary = { queued: Number(queued.data), claimed: jobs.length, accepted: 0, suppressed: 0, retrying: 0, failed: 0, unsettled: 0 };
  for (const item of completed) {
    if (item.status === "rejected") summary.unsettled++;
    else if (item.value === "provider_accepted") summary.accepted++;
    else if (item.value === "suppressed") summary.suppressed++;
    else if (item.value === "retry") summary.retrying++;
    else if (item.value === "failed") summary.failed++;
  }
  return summary;
}
