"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

const decisions = {
  cancellation_refund_pending: { label: "Approve a merchandise refund", reward: "hold", restoreVoucher: false },
  refund_confirmed: { label: "Confirm refund from evidence", reward: "reverse", restoreVoucher: true },
  cancellation_unpaid: { label: "Cancel the unpaid order", reward: "no_award", restoreVoucher: false },
  proceed: { label: "Allow the order to proceed", reward: "release_if_eligible", restoreVoucher: false },
  resolved_no_refund: { label: "Resolve without a refund", reward: "release_if_eligible", restoreVoucher: false },
  closed_unresolved: { label: "Close without resolution", reward: "hold", restoreVoucher: false },
} as const;
type Outcome = keyof typeof decisions;
type Attempt = { key: string; body: string };
const control = "min-h-11 rounded-control border border-border px-3 py-2 text-sm font-semibold text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50";
const field = "mt-1 min-h-11 w-full rounded-control border border-border bg-canvas px-3 py-2 text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";

export function AppealDecision({ orderId, version, issueId, available, amountMinor }: {
  orderId: string; version: number; issueId: string; available: string[]; amountMinor: number;
}) {
  const router = useRouter();
  const [refreshing, transition] = useTransition();
  const [outcome, setOutcome] = useState<Outcome | "">("");
  const [reason, setReason] = useState("");
  const [evidenceRead, setEvidenceRead] = useState(false);
  const [pending, setPending] = useState<Attempt | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const busy = useRef(false);
  const disabled = saving || refreshing;
  const options = (Object.keys(decisions) as Outcome[]).filter(option => available.includes(option));

  if (!options.length && !pending && !message && !error) return null;

  async function send(attempt: Attempt) {
    if (busy.current) return;
    busy.current = true;
    setPending(attempt);
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const response = await fetch(`/api/admin/commerce/orders/${orderId}/commands/decide_appeal`, {
        method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.key }, body: attempt.body,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 429 || response.status >= 500) {
          setError("Couldn’t confirm the decision. Retry to check the same submission.");
          return;
        }
        setPending(null);
        setError("This decision could not be recorded. Review the current case and your access before retrying.");
        transition(() => router.refresh());
        return;
      }
      setPending(null);
      setOutcome("");
      setReason("");
      setEvidenceRead(false);
      setMessage("Case decision recorded.");
      transition(() => router.refresh());
    } catch { setError("Couldn’t confirm the decision. Retry to check the same submission."); }
    finally { busy.current = false; setSaving(false); }
  }

  function submit() {
    if (disabled || pending || !outcome || !options.includes(outcome) || !reason.trim() || (outcome === "refund_confirmed" && !evidenceRead)) return;
    const { reward, restoreVoucher } = decisions[outcome];
    void send({ key: crypto.randomUUID(), body: JSON.stringify({ schemaVersion: 1, expectedVersion: version, issueId, outcome,
      reason: reason.trim(), accountingOutcome: { reward, restoreVoucher } }) });
  }

  return <section aria-labelledby="appeal-decision-heading" className="grid gap-3 rounded-lg border border-border bg-surface p-4 sm:p-5" aria-busy={disabled}>
    <h2 id="appeal-decision-heading" className="font-semibold text-ink">Super Admin decision</h2>
    {options.length > 0 && !pending && <form className="grid gap-3" onSubmit={event => { event.preventDefault(); submit(); }}>
      <label className="text-sm font-medium">Outcome
        <select className={field} required value={outcome} disabled={disabled} onChange={event => {
          setOutcome(event.target.value as Outcome | ""); setEvidenceRead(false); setError("");
        }}>
          <option value="">Choose an outcome</option>
          {options.map(option => <option value={option} key={option}>{decisions[option].label}</option>)}
        </select>
      </label>
      {outcome === "cancellation_refund_pending" && <p className="text-sm text-ink-muted">The merchant will need to report sending the agreed merchandise refund directly.</p>}
      {outcome === "refund_confirmed" && <label className="flex items-start gap-2 text-sm text-ink">
        <input type="checkbox" className="mt-1" required checked={evidenceRead} disabled={disabled} onChange={event => setEvidenceRead(event.target.checked)} />
        I reviewed evidence for the {new Intl.NumberFormat("en-KE", { style: "currency", currency: "KES" }).format(amountMinor / 100)} merchandise refund outcome.
      </label>}
      <label className="text-sm font-medium">Decision reason shared with the buyer and merchant
        <textarea value={reason} onChange={event => setReason(event.target.value)} rows={3} required maxLength={1000} disabled={disabled} className={field} />
      </label>
      <button type="submit" className={`${control} justify-self-start`} disabled={disabled || !outcome || !reason.trim() || (outcome === "refund_confirmed" && !evidenceRead)}>Record case decision</button>
    </form>}
    {pending && <button type="button" className={`${control} justify-self-start`} disabled={disabled} onClick={() => void send(pending)}>{saving ? "Recording…" : "Retry case decision"}</button>}
    {message && <p role="status" className="text-sm text-ink">{message}</p>}
    {error && <p role="alert" className="text-sm text-ink">{error}</p>}
  </section>;
}
