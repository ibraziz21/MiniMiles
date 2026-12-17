"use server";

import { revalidatePath } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { requireAdminSession } from "@/lib/auth";
import { canFollowUpCommerce, isCommerceId } from "@/lib/commerce/followup";
import { supabase } from "@/lib/supabase";

const path = "/commerce/pilot";

export async function changePilot(form: FormData) {
  const session = await requireAdminSession();
  if (!session || !canFollowUpCommerce(session) || session.role !== "super_admin") notFound();
  const scope = form.get("scope");
  const id = String(form.get("subject") ?? "").trim();
  const state = form.get("state");
  const reason = String(form.get("reason") ?? "").trim();
  if ((scope !== "admission" && scope !== "buyer" && scope !== "merchant") ||
      (scope === "admission" ? id !== "" : !isCommerceId(id)) ||
      (state !== "enable" && state !== "disable") || !reason || reason.length > 500) {
    redirect(`${path}?status=invalid#admission`);
  }
  const { error } = await supabase.rpc("commerce_manage_pilot", {
    p_actor: session.adminUserId, p_subject_type: scope, p_subject_id: id || null, p_enabled: state === "enable", p_reason: reason,
  });
  if (error) {
    const status = error.message === "PILOT_COHORT_EMPTY" ? "empty" :
      error.message === "PILOT_SUBJECT_UNAVAILABLE" ? "unknown" : "failed";
    redirect(`${path}?status=${status}#admission`);
  }
  revalidatePath(path);
  redirect(`${path}?status=saved#admission`);
}

export async function openReconciliationIncident(form: FormData) {
  const session = await requireAdminSession();
  if (!session || !canFollowUpCommerce(session)) notFound();
  const orderId = String(form.get("order") ?? "");
  if (!isCommerceId(orderId)) notFound();
  const { data, error } = await supabase.rpc("commerce_open_reconciliation_incident", {
    p_actor: session.adminUserId, p_order: orderId,
  });
  if (error || typeof data !== "string" || !isCommerceId(data)) {
    redirect(`${path}?status=${error?.message === "RECONCILIATION_ALREADY_CLEAR" ? "clear" : "incident-failed"}#reconciliation`);
  }
  revalidatePath(path);
  redirect(`/commerce/incidents/${data}`);
}
