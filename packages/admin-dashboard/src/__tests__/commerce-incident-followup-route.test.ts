import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ session: null as Record<string, unknown> | null, rpc: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireAdminSession: async () => state.session }));
vi.mock("@/lib/supabase", () => ({ supabase: { rpc: state.rpc } }));
const { POST } = await import("@/app/api/admin/commerce/incidents/[id]/route");
const id = "11111111-1111-4111-8111-111111111111";
const actor = "22222222-2222-4222-8222-222222222222";
const requestId = "33333333-3333-4333-8333-333333333333";
const request = (origin = "https://admin.example.com", payload: object = { action: "claim" }) => new Request(
  `http://localhost:4110/api/admin/commerce/incidents/${id}`,
  { method: "POST", headers: { Host: "admin.example.com", Origin: origin, "X-Forwarded-Proto": "https", "Idempotency-Key": requestId }, body: JSON.stringify(payload) },
);

describe("commerce incident follow-up route", () => {
  beforeEach(() => {
    state.session = { adminUserId: actor, role: "ops_admin" };
    state.rpc.mockReset().mockResolvedValue({ error: null });
  });

  it("accepts the browser-facing origin behind a local Next proxy and uses the session actor", async () => {
    const response = await POST(request(), { params: { id } });
    expect(response.status).toBe(200);
    expect(state.rpc).toHaveBeenCalledWith("commerce_follow_up_incident", {
      p_incident: id, p_actor: actor, p_action: "claim", p_note: null, p_request_id: requestId,
    });
  });

  it("rejects cross-origin requests and caller-supplied actors before any write", async () => {
    expect((await POST(request("https://other.example.com"), { params: { id } })).status).toBe(403);
    expect((await POST(request(undefined, { action: "claim", actor }), { params: { id } })).status).toBe(400);
    expect(state.rpc).not.toHaveBeenCalled();
  });

  it("rejects the open-access super role", async () => {
    state.session = { adminUserId: actor, role: "super_admin", openAccess: true };
    expect((await POST(request(), { params: { id } })).status).toBe(403);
    expect(state.rpc).not.toHaveBeenCalled();
  });
});
