import { requireAdminSession } from "@/lib/auth";
import { supabase } from "@/lib/supabase";

const headers = { "Cache-Control": "private, no-store" };

export async function GET() {
  const session = await requireAdminSession();
  if (!session) return Response.json({ error: "UNAUTHORIZED" }, { status: 401, headers });
  if (session.openAccess || session.mustChangePassword || !["ops_admin", "super_admin"].includes(session.role)) {
    return Response.json({ error: "ACTION_NOT_ALLOWED" }, { status: 403, headers });
  }
  const { data, error } = await supabase.from("commerce_incidents")
    .select("id,order_id,trigger,priority,state,assigned_to,created_at,commerce_orders(reference,merchant_id,payment)")
    .in("state", ["open", "acknowledged"])
    .order("priority", { ascending: false }).order("created_at", { ascending: true }).limit(50);
  if (error) return Response.json({ error: "COMMERCE_UNAVAILABLE" }, { status: 503, headers });
  return Response.json({ schemaVersion: 1, incidents: data }, { headers });
}
