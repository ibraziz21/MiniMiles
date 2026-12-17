import { requireActor, UnauthorizedError } from "@/lib/auth/requestActor";
import { nativeOnlineOrdersFlag, nativeProductDiscoveryFlag } from "@/lib/featureFlags.server";

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const buyerCommands = new Set([
  "accept_quote", "decline_quote", "submit_reference", "report_payment_sent",
  "confirm_receipt", "cancel", "request_cancellation", "accept_extension",
  "open_issue", "respond_issue", "confirm_refund", "contest_refund",
]);

function failure(status: number, code: string) {
  return Response.json({ schemaVersion: 1, error: { code, retryable: status === 503 } }, {
    status, headers: { "Cache-Control": "private, no-store" },
  });
}

function isBuyerPath(method: string, segments: string[]) {
  const [root, id, branch, action] = segments;
  if (method === "GET") {
    if (root === "products" && segments.length === 1) return true;
    if (root === "orders") return segments.length === 1 || (segments.length === 2 && id === "active") ||
      (UUID.test(id) && (segments.length === 2 || (segments.length === 3 && ["handover-pin", "quote-vouchers"].includes(branch))));
    return UUID.test(id) && ((["shops", "products"].includes(root) && segments.length === 2) ||
      (root === "products" && branch === "photo" && segments.length === 3));
  }
  if (method === "POST" && root === "quote-code") return segments.length === 1;
  return method === "POST" && root === "orders" && (segments.length === 1 ||
    (segments.length === 2 && id === "preview") ||
    (segments.length === 4 && UUID.test(id) && branch === "commands" && buyerCommands.has(action)));
}

export async function requestCommerce(request: Request, segments: string[]) {
  if (!isBuyerPath(request.method, segments)) return failure(404, "NOT_FOUND");
  const baseUrl = process.env.AKIBA_API_URL;
  if (!baseUrl) return failure(503, "COMMERCE_UNAVAILABLE");

  try {
    const destination = new URL(`/api/v1/commerce/${segments.join("/")}`, baseUrl);
    if (request.method === "GET" && segments[0] === "products" && segments[2] === "photo") {
      const ids = new URL(request.url).searchParams.getAll("photoId");
      if (ids.length > 1 || (ids.length && !UUID.test(ids[0]))) return failure(400, "INVALID_PAYLOAD");
      if (ids.length) destination.searchParams.set("photoId", ids[0]);
      const photo = await fetch(destination, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (photo.status === 404) return failure(404, "NOT_FOUND");
      if (!photo.ok || photo.headers.get("content-type")?.split(";")[0] !== "image/webp") {
        return failure(503, "COMMERCE_UNAVAILABLE");
      }
      return new Response(photo.body, { headers: {
        "Cache-Control": "no-store", "Content-Type": "image/webp", "X-Content-Type-Options": "nosniff",
      } });
    }
    const actor = await requireActor(request);
    const checkoutPreview = request.method === "POST" && segments[0] === "orders" && segments[1] === "preview";
    const startsOrder = request.method === "POST" && segments[0] === "orders" && segments.length === 1;
    const issuesQuoteCode = request.method === "POST" && segments[0] === "quote-code";
    if ((checkoutPreview || startsOrder || issuesQuoteCode) && !nativeOnlineOrdersFlag().enabled) return failure(404, "NOT_FOUND");
    const incoming = new URL(request.url);
    if (segments[0] === "products" && segments.length === 1) {
      if (!nativeProductDiscoveryFlag().enabled) return failure(404, "NOT_FOUND");
      for (const [key, value] of incoming.searchParams) {
        if (!["q", "method", "category", "cursor", "limit"].includes(key) || value.length > 80 ||
            destination.searchParams.has(key)) return failure(400, "INVALID_PAYLOAD");
        destination.searchParams.set(key, value);
      }
    } else if (request.method === "GET") {
      for (const key of ["cursor", "limit", "status"]) {
        const value = incoming.searchParams.get(key);
        if (value !== null) destination.searchParams.set(key, value);
      }
    }
    const headers = new Headers({ Authorization: `Bearer ${actor.accessToken}` });
    let body: string | undefined;
    if (request.method === "POST") {
      if (!checkoutPreview) {
        const key = request.headers.get("Idempotency-Key");
        if (!key || !UUID.test(key)) return failure(400, "INVALID_IDEMPOTENCY_KEY");
        headers.set("Idempotency-Key", key);
      }
      body = await request.text();
      if (Buffer.byteLength(body) > 32 * 1024) return failure(413, "PAYLOAD_TOO_LARGE");
      headers.set("Content-Type", "application/json");
    }
    const response = await fetch(destination, {
      method: request.method, headers, body, cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 500) return failure(503, "COMMERCE_UNAVAILABLE");
    if (!response.headers.get("content-type")?.includes("application/json")) {
      return failure(response.status === 404 ? 404 : 503, "COMMERCE_UNAVAILABLE");
    }
    return Response.json(await response.json(), {
      status: response.status, headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof UnauthorizedError) return failure(error.status, error.code);
    return failure(503, "COMMERCE_UNAVAILABLE");
  }
}
