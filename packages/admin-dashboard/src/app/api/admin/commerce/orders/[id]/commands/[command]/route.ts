import { createHash, createHmac, randomUUID } from "node:crypto";
import { requireAdminSession } from "@/lib/auth";

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const commands = new Set(["decide_appeal", "restrict_ordering", "restore_ordering"]);
const headers = { "Cache-Control": "private, no-store" };
const error = (status: number, code: string) => Response.json({ schemaVersion: 1, error: { code, retryable: status === 503 } }, { status, headers });

export async function POST(request: Request, { params }: { params: { id: string; command: string } }) {
  if (!uuid.test(params.id) || !commands.has(params.command)) return error(404, "NOT_FOUND");
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") === "https" ? "https:" : url.protocol;
  if (request.headers.get("origin") !== `${protocol}//${host}`) return error(403, "ACTION_NOT_ALLOWED");
  const session = await requireAdminSession();
  if (!session) return error(401, "UNAUTHORIZED");
  if (session.openAccess || session.role !== "super_admin" || session.mustChangePassword || !uuid.test(session.adminUserId)) return error(403, "ACTION_NOT_ALLOWED");
  const key = request.headers.get("Idempotency-Key");
  if (!key || !uuid.test(key)) return error(400, "INVALID_IDEMPOTENCY_KEY");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 30 * 1024) return error(413, "PAYLOAD_TOO_LARGE");
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return error(400, "INVALID_PAYLOAD"); }
  if (!body || typeof body !== "object" || Array.isArray(body) || "adminActorId" in body) return error(400, "INVALID_PAYLOAD");
  const base = process.env.AKIBA_API_URL;
  const keyId = process.env.COMMERCE_ADMIN_ACTIVE_KEY_ID;
  if (!base || !keyId) return error(503, "COMMERCE_UNAVAILABLE");
  try {
    const secret = JSON.parse(process.env.COMMERCE_ADMIN_KEYS ?? "{}")[keyId];
    if (typeof secret !== "string" || secret.length < 32) return error(503, "COMMERCE_UNAVAILABLE");
    const path = `/api/internal/commerce-admin/orders/${params.id}/commands/${params.command}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const requestId = randomUUID();
    const payload = JSON.stringify({ ...body, adminActorId: session.adminUserId });
    const canonical = [timestamp, requestId, "POST", path, createHash("sha256").update(payload).digest("hex")].join("\n");
    const response = await fetch(new URL(path, base), {
      method: "POST", body: payload, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-Akiba-Timestamp": timestamp,
        "X-Akiba-Request-Id": requestId, "X-Akiba-Key-Id": keyId, "X-Akiba-Signature": createHmac("sha256", secret).update(canonical).digest("hex") },
    });
    if (response.status >= 500) return error(503, "COMMERCE_UNAVAILABLE");
    return Response.json(await response.json(), { status: response.status, headers });
  } catch { return error(503, "COMMERCE_UNAVAILABLE"); }
}
