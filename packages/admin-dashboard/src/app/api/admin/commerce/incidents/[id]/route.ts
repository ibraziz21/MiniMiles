import { requireAdminSession } from "@/lib/auth";
import { isCommerceId, canFollowUpCommerce } from "@/lib/commerce/followup";
import { supabase } from "@/lib/supabase";

const headers = { "Cache-Control": "private, no-store" };
const errors: Record<string, number> = {
  ACTION_NOT_ALLOWED: 403, INCIDENT_NOT_FOUND: 404, INVALID_FOLLOW_UP: 400,
  INCIDENT_CLOSED: 409, INCIDENT_NOT_ASSIGNED_TO_YOU: 409, INCIDENT_ALREADY_ASSIGNED: 409, IDEMPOTENCY_CONFLICT: 409,
};
const fail = (error: string, status: number) => Response.json({ error }, { status, headers });

export async function POST(request: Request, { params }: { params: { id: string } }) {
  if (!isCommerceId(params.id)) return fail("INCIDENT_NOT_FOUND", 404);
  const url = new URL(request.url);
  const host = request.headers.get("host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") === "https" ? "https:" : url.protocol;
  if (request.headers.get("origin") !== `${protocol}//${host}`) return fail("ACTION_NOT_ALLOWED", 403);
  const session = await requireAdminSession();
  if (!session) return fail("UNAUTHORIZED", 401);
  if (!canFollowUpCommerce(session)) return fail("ACTION_NOT_ALLOWED", 403);
  const key = request.headers.get("Idempotency-Key");
  if (!key || !isCommerceId(key)) return fail("INVALID_FOLLOW_UP", 400);
  const raw = await request.text();
  if (Buffer.byteLength(raw) > 8 * 1024) return fail("INVALID_FOLLOW_UP", 400);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return fail("INVALID_FOLLOW_UP", 400); }
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => k !== "action" && k !== "note")) {
    return fail("INVALID_FOLLOW_UP", 400);
  }
  if (typeof body.action !== "string" || !["claim", "note", "resolve"].includes(body.action) ||
      (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 1000))) {
    return fail("INVALID_FOLLOW_UP", 400);
  }
  const { error } = await supabase.rpc("commerce_follow_up_incident", {
    p_incident: params.id, p_actor: session.adminUserId, p_action: body.action, p_note: body.note ?? null, p_request_id: key,
  });
  if (error) {
    const status = errors[error.message] ?? (error.code === "42501" ? 403 : 503);
    return fail(status === 503 ? "COMMERCE_UNAVAILABLE" : error.message, status);
  }
  return Response.json({ ok: true }, { headers });
}
