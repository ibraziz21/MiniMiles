import { afterEach, describe, expect, it, vi } from "vitest";
import { requestCommerce } from "@/lib/commerce/platformClient";
import { requireActor } from "@/lib/auth/requestActor";

vi.mock("@/lib/auth/requestActor", () => ({ requireActor: vi.fn(), UnauthorizedError: Error }));

const id = "c64f4077-e151-4631-b8a1-28c3bcc5c588";
const path = `/api/v1/commerce/products/${id}/photo`;
const request = () => new Request(`http://hub.test${path}`);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("buyer catalogue photo proxy", () => {
  it("forwards the public product image with no cache and without a member session", async () => {
    vi.stubEnv("AKIBA_API_URL", "http://platform.test");
    const bytes = Uint8Array.of(1, 2, 3);
    const fetchPhoto = vi.fn().mockResolvedValue(new Response(bytes, { headers: { "Content-Type": "image/webp" } }));
    vi.stubGlobal("fetch", fetchPhoto);
    const response = await requestCommerce(request(), ["products", id, "photo"]);
    expect(fetchPhoto).toHaveBeenCalledWith(new URL(`http://platform.test${path}`), expect.objectContaining({ redirect: "error", cache: "no-store" }));
    expect(requireActor).not.toHaveBeenCalled();
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it.each([[404, "image/webp", 404], [200, "text/html", 503]])("rejects an unavailable or unexpected photo response (%s, %s)", async (status, type, expected) => {
    vi.stubEnv("AKIBA_API_URL", "http://platform.test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("upstream", { status, headers: { "Content-Type": type } })));
    const response = await requestCommerce(request(), ["products", id, "photo"]);
    expect(response.status).toBe(expected);
    expect(response.headers.get("content-type")).toContain("application/json");
  });
});

it("only forwards a single valid attached-photo identifier, never a caller-supplied path", async () => {
  vi.stubEnv("AKIBA_API_URL", "http://platform.test");
  const upstream = vi.fn().mockResolvedValue(new Response("image", { headers: { "Content-Type": "image/webp" } }));
  vi.stubGlobal("fetch", upstream);
  const get = (query: string) => requestCommerce(new Request(request().url + "?" + query), ["products", id, "photo"]);
  expect((await get("photoId=../private")).status).toBe(400);
  expect((await get("photoId=" + id + "&photoId=" + id)).status).toBe(400);
  expect((await get("photoId=" + id + "&v=33&key=secret")).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream.mock.calls[0][0].href).toBe("http://platform.test" + path + "?photoId=" + id);
});
