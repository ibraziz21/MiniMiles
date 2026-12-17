import { requireAdminSession } from "@/lib/auth";
import { canFollowUpCommerce } from "@/lib/commerce/followup";
import { getCommerceStaffAlerts } from "@/lib/commerce/followup.server";

const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  const session = await requireAdminSession();
  if (!session) return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers });
  if (!canFollowUpCommerce(session)) {
    return Response.json({ error: "ACTION_NOT_ALLOWED" }, { status: 403, headers });
  }
  const { data, error } = await getCommerceStaffAlerts(session.adminUserId);
  if (error) {
    const status = error.code === "42501" ? 403 : 503;
    return Response.json({ error: status === 403 ? "ACTION_NOT_ALLOWED" : "COMMERCE_UNAVAILABLE" }, { status, headers });
  }
  return Response.json({ schemaVersion: 1, alerts: data }, { headers });
}
