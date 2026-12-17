import { apiError, apiSuccess } from "@/lib/api/v1/response";
import { assertMutationAllowed, ForbiddenOriginError, UnsupportedContentTypeError } from "@/lib/api/v1/mutationGuard";
import { requireActor, UnauthorizedError } from "@/lib/auth/requestActor";
import { isValidInstallationId } from "@/lib/push/devices";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

async function handle(request: Request) {
  try {
    const actor = await requireActor(request);
    const admin = createAdminClient();
    if (request.method === "GET") {
      const { data, error } = await admin.rpc("hub_read_order_tracking", { p_buyer: actor.userId });
      if (!error) {
        const response = apiSuccess(request, data);
        response.headers.set("Cache-Control", "private, no-store");
        return response;
      }
    } else {
      await assertMutationAllowed(request, actor);
      const body = await request.json().catch(() => null) as Record<string, unknown> | null;
      const installationId = body?.installationId;
      if (!isValidInstallationId(installationId)) return apiError(request, "INVALID_INSTALLATION", "Invalid installation", 400);
      if (request.method === "DELETE") {
        const { error } = await admin.from("hub_order_live_watches").delete()
          .eq("buyer_id", actor.userId).eq("installation_id", installationId);
        if (!error) return apiSuccess(request, { watching: false });
      } else {
        const platform = body?.platform;
        const orderId = body?.orderId;
        const activityToken = body?.activityToken;
        if (!isValidInstallationId(orderId) || (platform !== "ios" && platform !== "android") ||
          (platform === "ios" && (typeof activityToken !== "string" || !/^[a-f0-9]{32,512}$/.test(activityToken)))) {
          return apiError(request, "INVALID_ORDER_WATCH", "Invalid order tracking request", 400);
        }
        const { data, error } = await admin.rpc("hub_watch_order_tracking", {
          p_buyer: actor.userId, p_order: orderId, p_installation: installationId,
          p_platform: platform, p_token: platform === "ios" ? activityToken : null,
        });
        if (!error) return apiSuccess(request, { watching: data === true });
      }
    }
    return apiError(request, "ORDER_TRACKING_UNAVAILABLE", "Order tracking is temporarily unavailable", 503, { retryable: true });
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenOriginError || error instanceof UnsupportedContentTypeError) {
      return apiError(request, error.code, error.message, error.status);
    }
    throw error;
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
