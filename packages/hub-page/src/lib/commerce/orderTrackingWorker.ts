import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";
import { createAdminClient } from "@/lib/supabase/admin";
import { classifyExpoTicket, nativePushConfigured, sendExpoPushChunk } from "@/lib/push/expo";

interface Snapshot {
  id: string;
  version: number;
  phase: string;
  title: string;
  deadline: string | null;
  ended: boolean;
  overdue: boolean;
  promoted: boolean;
  creditedMiles: number | null;
  merchantName?: string;
  progress?: { method: 'delivery' | 'pickup'; timing: 'prepaid' | 'at_handover'; confirmed: boolean; paymentConfirmed: boolean; handedOver: boolean; completed: boolean };
}
interface Delivery {
  claim_id: string;
  platform: "ios" | "android";
  token: string;
  snapshot: Snapshot;
  observed_at: string;
  buyer_id: string;
  delivery_key: string;
}

type Outcome = "sent" | "gone" | "retry";

function appleConfiguration() {
  const { ORDER_LIVE_APNS_KEY: key, ORDER_LIVE_APNS_KEY_ID: keyId, ORDER_LIVE_APNS_TEAM_ID: team,
    ORDER_LIVE_APNS_BUNDLE_ID: bundle, ORDER_LIVE_APNS_ENV: environment } = process.env;
  if (!key || !keyId || !team || !bundle || (environment !== "sandbox" && environment !== "production")) return null;
  return { key, keyId, team, bundle, sandbox: environment === "sandbox" };
}

type AppleConfiguration = NonNullable<ReturnType<typeof appleConfiguration>>;

export function appleOrderActivityPayload(snapshot: Snapshot, observedAt: string) {
  const timestamp = Math.floor(Date.parse(observedAt) / 1_000);
  return {
    aps: {
      timestamp,
      event: snapshot.ended ? "end" : "update",
      ...(snapshot.ended ? { "dismissal-date": timestamp + (snapshot.phase === "completed" ? 900 : 0) } : { "stale-date": timestamp + 60 * 60 }),
      // expo-widgets decodes the name and then parses props as JSON.
      "content-state": { name: "AkibaOrderTracking", props: JSON.stringify({
        title: snapshot.title, phase: snapshot.phase, overdue: snapshot.overdue, merchantName: snapshot.merchantName, progress: snapshot.progress,
        orderUrl: `akiba://profile/orders/${snapshot.id}`,
      }) },
    },
  };
}

function sendApple(delivery: Delivery, config: AppleConfiguration): Promise<Outcome> {
  const jwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${jwtPart({ alg: "ES256", kid: config.keyId })}.${jwtPart({ iss: config.team, iat: Math.floor(Date.now() / 1_000) })}`;
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: createPrivateKey(config.key.replaceAll("\\n", "\n")), dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return new Promise(resolve => {
    const client = connect(config.sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
    const finish = (outcome: Outcome) => { client.destroy(); resolve(outcome); };
    client.once("error", () => finish("retry"));
    client.setTimeout(8_000, () => finish("retry"));
    const request = client.request({
      ":method": "POST", ":path": `/3/device/${delivery.token}`,
      authorization: `bearer ${unsigned}.${signature}`, "apns-topic": `${config.bundle}.push-type.liveactivity`,
      "apns-push-type": "liveactivity", "apns-priority": "5", "content-type": "application/json",
    });
    let status = 0;
    let body = "";
    request.on("response", headers => { status = Number(headers[":status"]); });
    request.on("data", chunk => { if (body.length < 4096) body += String(chunk); });
    request.on("end", () => finish(status === 200 ? "sent" : status === 410 || (status === 400 && body.includes("BadDeviceToken")) ? "gone" : "retry"));
    request.once("error", () => finish("retry"));
    request.end(JSON.stringify(appleOrderActivityPayload(delivery.snapshot, delivery.observed_at)));
  });
}

async function sendAndroid(delivery: Delivery): Promise<Outcome> {
  const [ticket] = await sendExpoPushChunk([{
    to: delivery.token, priority: "high", ttl: 300, _contentAvailable: true,
    data: { orderTracking: { snapshot: delivery.snapshot, buyerId: delivery.buyer_id, observedAt: delivery.observed_at } },
  }]);
  if (!ticket) return "retry";
  const outcome = classifyExpoTicket(ticket);
  return outcome.status === "accepted" ? "sent" : outcome.retireDevice ? "gone" : "retry";
}

export async function dispatchOrderTracking() {
  const apple = appleConfiguration();
  const android = nativePushConfigured();
  if (!apple && !android) return null;
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("hub_claim_order_tracking", { p_android: android, p_ios: Boolean(apple) });
  if (error) throw new Error("order_tracking_claim_failed");
  const deliveries = (data ?? []) as Delivery[];
  const outcomes = await Promise.all(deliveries.map(async delivery => {
    let outcome: Outcome = "retry";
    try {
      if (delivery.platform === "android") outcome = await sendAndroid(delivery);
      else if (apple) outcome = await sendApple(delivery, apple);
    } catch {
      // The lease is released below so the next worker tick can retry.
    }
    const { error: finishError } = await admin.rpc("hub_finish_order_tracking", {
      p_claim: delivery.claim_id, p_key: delivery.delivery_key,
      p_end: outcome === "gone" || delivery.snapshot.ended, p_retry: outcome === "retry",
    });
    return finishError ? "retry" : outcome;
  }));
  return { sent: outcomes.filter(outcome => outcome === "sent").length, retrying: outcomes.filter(outcome => outcome === "retry").length };
}
