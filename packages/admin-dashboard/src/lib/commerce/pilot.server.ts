import { supabase } from "@/lib/supabase";

export type PilotSubject = "admission" | "buyer" | "merchant";
export const reconciliationAreas = ["payment", "refund", "miles", "voucher", "stock"] as const;
export type ReconciliationArea = (typeof reconciliationAreas)[number];

type Member = { subject_type: "buyer" | "merchant"; subject_id: string; name: string | null };
type Pilot = {
  enabled: boolean;
  buyers: number;
  merchants: number;
  members: Member[];
  changes: {
    id: number; subject_type: PilotSubject; subject_id: string | null;
    enabled: boolean; reason: string; operator: string; created_at: string;
  }[];
};
type Reconciliation = {
  as_of: string;
  order_count: number;
  stock_count: number;
  orders: {
    id: string; reference: string; merchant: string; reasons: string[];
    incident_id: string | null; assigned_to: string | null; assigned: boolean; updated_at: string;
    payable_minor: number | null; refundable_minor: number | null; reported_refund_minor: number | null;
  }[];
  stock: { id: string; name: string; merchant: string; reserved: number; held: number }[];
};

export async function readPilot(actor: string) {
  const { data, error } = await supabase.rpc("commerce_read_pilot", { p_actor: actor });
  return { data: data as Pilot | null, error };
}

export async function readReconciliation(actor: string, merchant: string | null, area: ReconciliationArea | null, offset: number) {
  const { data, error } = await supabase.rpc("commerce_read_reconciliation", {
    p_actor: actor, p_merchant: merchant, p_area: area, p_offset: offset,
  });
  return { data: data as Reconciliation | null, error };
}
