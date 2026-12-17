import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ role: "super_admin", send: vi.fn() }));
const actor = "22222222-2222-4222-8222-222222222222";
const order = "11111111-1111-4111-8111-111111111111";
const key = "33333333-3333-4333-8333-333333333333";
vi.mock("@/lib/auth", () => ({ requireAdminSession: async () => ({ adminUserId: actor, role: state.role }) }));
const { POST } = await import("@/app/api/admin/commerce/orders/[id]/commands/[command]/route");

const params = { id: order, command: "decide_appeal" };
const request = (origin = "https://admin.example.test") => new Request(`http://localhost:4263/api/admin/commerce/orders/${order}/commands/decide_appeal`, {
  method: "POST", body: JSON.stringify({ schemaVersion: 1, expectedVersion: 2 }),
  headers: { Host: "admin.example.test", Origin: origin, "X-Forwarded-Proto": "https", "Idempotency-Key": key },
});

describe("commerce appeal gateway", () => {
  beforeEach(() => {
    state.role = "super_admin";
    state.send.mockReset().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", state.send);
    vi.stubEnv("AKIBA_API_URL", "https://platform.example.test");
    vi.stubEnv("COMMERCE_ADMIN_ACTIVE_KEY_ID", "fixture");
    vi.stubEnv("COMMERCE_ADMIN_KEYS", JSON.stringify({ fixture: "synthetic-refund-appeal-signing-secret" }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("forwards the dashboard origin and signs the authenticated actor behind a proxy", async () => {
    expect((await POST(request(), { params })).status).toBe(200);
    const [url, options] = state.send.mock.calls[0];
    expect(url.pathname).toBe(`/api/internal/commerce-admin/orders/${order}/commands/decide_appeal`);
    expect(JSON.parse(options.body)).toMatchObject({ adminActorId: actor });
    expect(options.headers).toMatchObject({ "Idempotency-Key": key, "X-Akiba-Signature": expect.stringMatching(/^[a-f\d]{64}$/) });
  });

  it("rejects both cross-origin and Ops Admin decisions before calling Platform", async () => {
    expect((await POST(request("https://other.example.test"), { params })).status).toBe(403);
    state.role = "ops_admin";
    expect((await POST(request(), { params })).status).toBe(403);
    expect(state.send).not.toHaveBeenCalled();
  });
});
