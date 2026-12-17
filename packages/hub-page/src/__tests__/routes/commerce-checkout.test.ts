import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestCommerce } from "@/lib/commerce/platformClient";

vi.mock("@/lib/auth/requestActor", () => ({
  requireActor: async () => ({ accessToken: "verified-member-token" }),
  UnauthorizedError: class extends Error {},
}));

const gateway = "https://hub.example.test/api/v1/commerce";
const platform = "https://platform.example.test";
const key = "6c304802-5aa7-47d4-8a19-6a68141551f0";

function checkout(path: string, idempotencyKey?: string) {
  return new Request(`${gateway}/${path}`, {
    method: "POST",
    headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
    body: JSON.stringify({ schemaVersion: 1 }),
  });
}

describe("buyer checkout gateway", () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ schemaVersion: 1 }));
  beforeEach(() => {
    vi.stubEnv("MOBILE_ONLINE_ORDERS_ENABLED", "1");
    vi.stubEnv("AKIBA_API_URL", platform);
    vi.stubGlobal("fetch", fetcher);
  });
  afterEach(() => {
    fetcher.mockClear();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("forwards a read-only preview with the verified member token and no idempotency key", async () => {
    const result = await requestCommerce(checkout("orders/preview"), ["orders", "preview"]);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe(`${platform}/api/v1/commerce/orders/preview`);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer verified-member-token");
    expect(new Headers(init.headers).has("idempotency-key")).toBe(false);
  });

  it("gates discovery independently and forwards only known filters with no caching", async () => {
    const browse = (query: string) => requestCommerce(new Request(gateway + "/products?" + query), ["products"]);
    vi.stubEnv("MOBILE_PRODUCT_DISCOVERY_ENABLED", "false");
    expect((await browse("q=tea")).status).toBe(404);
    vi.stubEnv("MOBILE_PRODUCT_DISCOVERY_ENABLED", "true");
    for (const bad of ["buyer=spoof", "method=pickup&method=delivery", "q=" + "x".repeat(81)]) {
      expect((await browse(bad)).status).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
    const filters = "q=tea&method=pickup&category=Coffee+%26+tea&limit=12&cursor=" + key;
    expect((await browse(filters)).status).toBe(200);
    expect(String(fetcher.mock.calls[0][0])).toBe(platform + "/api/v1/commerce/products?" + filters);
    expect(fetcher.mock.calls[0][1].cache).toBe("no-store");
  });

  it("requires and forwards the client key for order creation", async () => {
    expect((await requestCommerce(checkout("orders"), ["orders"])).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await requestCommerce(checkout("orders", key), ["orders"])).status).toBe(200);
    const [, init] = fetcher.mock.calls[0];
    expect(new Headers(init.headers).get("idempotency-key")).toBe(key);
  });

  it("keeps buyer history accessible when new native orders are disabled", async () => {
    vi.stubEnv("MOBILE_ONLINE_ORDERS_ENABLED", "");
    expect((await requestCommerce(checkout("orders", key), ["orders"])).status).toBe(404);
    expect((await requestCommerce(checkout("orders/preview"), ["orders", "preview"])).status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await requestCommerce(new Request(`${gateway}/orders`), ["orders"])).status).toBe(200);
  });
});
