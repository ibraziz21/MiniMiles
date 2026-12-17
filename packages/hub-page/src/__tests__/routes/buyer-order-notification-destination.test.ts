import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ getUser: vi.fn(), orderQuery: vi.fn(), redirect: vi.fn(), notFound: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getUser: fixture.getUser } }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: fixture.orderQuery }) }));
vi.mock("next/navigation", () => ({ redirect: fixture.redirect, notFound: fixture.notFound }));
vi.mock("next/link", () => ({ default: (props: React.ComponentProps<"a">) => React.createElement("a", props) }));

import OnlineOrderStatus from "@/app/(protected)/me/online-orders/[id]/page";

const id = "11111111-1111-4111-8111-111111111111";
const buyer = "22222222-2222-4222-8222-222222222222";

describe("buyer notification web destination", () => {
  const select = vi.fn().mockReturnThis();
  const eq = vi.fn().mockReturnThis();
  const maybeSingle = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("React", React);
    fixture.redirect.mockImplementation(() => { throw new Error("sign-in required"); });
    fixture.notFound.mockImplementation(() => { throw new Error("order unavailable"); });
    fixture.orderQuery.mockReturnValue({ select, eq, maybeSingle });
  });
  afterAll(() => vi.unstubAllGlobals());

  it("keeps the order destination through sign-in without reading orders", async () => {
    fixture.getUser.mockResolvedValue({ data: { user: null } });
    await expect(OnlineOrderStatus({ params: { id } })).rejects.toThrow("sign-in required");
    expect(fixture.redirect).toHaveBeenCalledWith(`/login?next=${encodeURIComponent(`/me/online-orders/${id}`)}`);
    expect(fixture.orderQuery).not.toHaveBeenCalled();
  });

  it("scopes the lookup to the signed-in buyer and shows current status", async () => {
    fixture.getUser.mockResolvedValue({ data: { user: { id: buyer } } });
    maybeSingle.mockResolvedValue({ data: { reference: "AK-7F3K", agreement: "agreed", payment: "acknowledged" }, error: null });
    const markup = renderToStaticMarkup(await OnlineOrderStatus({ params: { id } }));
    expect(fixture.orderQuery).toHaveBeenCalledWith("commerce_orders");
    expect(eq.mock.calls).toEqual([["id", id], ["buyer_user_id", buyer]]);
    expect(markup).toContain("Merchant acknowledged");
    expect(markup).not.toContain("Payment review delayed");
  });

  it("shows the same unavailable result for inaccessible and unknown orders", async () => {
    fixture.getUser.mockResolvedValue({ data: { user: { id: buyer } } });
    maybeSingle.mockResolvedValue({ data: null, error: null });
    await expect(OnlineOrderStatus({ params: { id } })).rejects.toThrow("order unavailable");
    expect(fixture.notFound).toHaveBeenCalledTimes(1);
  });
});
