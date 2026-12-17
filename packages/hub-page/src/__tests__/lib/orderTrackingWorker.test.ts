import { describe, expect, it, vi } from "vitest";
import { appleOrderActivityPayload, dispatchOrderTracking } from "@/lib/commerce/orderTrackingWorker";

const fake = vi.hoisted(() => ({ rpc: vi.fn(), expo: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ rpc: fake.rpc }) }));
vi.mock("@/lib/push/expo", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/push/expo")>(),
  nativePushConfigured: () => true,
  sendExpoPushChunk: fake.expo,
}));

const snapshot = {
  id: "724e6ee4-36a7-49d8-987e-567e69f99f87", version: 8, phase: "dispatched", title: "On the way",
  deadline: null, ended: false, overdue: false, promoted: true, creditedMiles: null,
  merchantName: "Demo shop", progress: { method: "delivery", timing: "prepaid", confirmed: true, paymentConfirmed: true, handedOver: false, completed: false } as const,
};
const observedAt = "2026-12-15T09:00:00Z";

describe("order tracking delivery", () => {
  it("builds ActivityKit content in the installed Expo widget's native format", () => {
    const active = appleOrderActivityPayload(snapshot, observedAt).aps;
    expect(active.event).toBe("update");
    expect(active["content-state"].name).toBe("AkibaOrderTracking");
    expect(JSON.parse(active["content-state"].props)).toEqual({ title: "On the way", phase: "dispatched", overdue: false, merchantName: snapshot.merchantName,
      progress: snapshot.progress, orderUrl: `akiba://profile/orders/${snapshot.id}` });
    const ended = appleOrderActivityPayload({ ...snapshot, phase: "completed", ended: true, title: "Order completed" }, observedAt).aps;
    expect(ended.event).toBe("end");
    expect(ended).toHaveProperty("dismissal-date", ended.timestamp + 900);
  });

  it("sends one data-only Android message and finishes the terminal watch after acceptance", async () => {
    const terminal = { ...snapshot, version: 9, phase: "completed", ended: true, title: "Order completed" };
    fake.rpc.mockReset().mockResolvedValueOnce({ data: [{ claim_id: "claim", delivery_key: "version-9", platform: "android",
      observed_at: observedAt, buyer_id: "buyer", token: "ExpoPushToken[fixture]", snapshot: terminal }] }).mockResolvedValueOnce({});
    fake.expo.mockReset().mockResolvedValueOnce([{ status: "ok", id: "ticket" }]);
    expect(await dispatchOrderTracking()).toEqual({ sent: 1, retrying: 0 });
    const [[message]] = fake.expo.mock.calls[0];
    expect(message).toMatchObject({ _contentAvailable: true, data: { orderTracking: { snapshot: terminal } } });
    expect(message).not.toHaveProperty("title");
    expect(message).not.toHaveProperty("body");
    expect(fake.rpc).toHaveBeenLastCalledWith("hub_finish_order_tracking", { p_claim: "claim", p_key: "version-9", p_end: true, p_retry: false });
  });
});
