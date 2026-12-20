"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";

const messages: Record<string, string> = {
  INCIDENT_ALREADY_ASSIGNED: "Another admin claimed this incident.",
  INCIDENT_NOT_ASSIGNED_TO_YOU: "Claim the incident before recording follow-up.",
  INCIDENT_CLOSED: "This incident is already closed.",
  ACTION_NOT_ALLOWED: "You don’t have access to update this incident.",
};
const control = "inline-flex min-h-11 items-center justify-center rounded-control border border-border px-4 py-2 text-sm font-semibold text-ink hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60";

export function IncidentActions({ id, canClaim, canUpdate }: { id: string; canClaim: boolean; canUpdate: boolean }) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState<{ action: string; note: string; key: string } | null>(null);
  const running = useRef(false);
  const busy = saving || refreshing;
  if (!canClaim && !canUpdate && !status && !error) return null;

  async function submit(action: "claim" | "note" | "resolve") {
    if (running.current || busy) return;
    const text = action === "claim" ? "" : note.trim();
    if (action !== "claim" && !text) {
      setError(action === "resolve" ? "Enter a resolution note before closing." : "Enter a follow-up note.");
      return;
    }
    const key = retry?.action === action && retry.note === text ? retry.key : crypto.randomUUID();
    running.current = true;
    setSaving(true);
    setStatus("");
    setError("");
    try {
      const result = await fetch(`/api/admin/commerce/incidents/${id}`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ action, ...(text ? { note: text } : {}) }),
      });
      if (!result.ok) {
        const body = await result.json().catch(() => ({}));
        setError(messages[body.error] ?? "Couldn’t save the update. Try again.");
        setRetry(result.status >= 500 ? { action, note: text, key } : null);
        if (result.status === 409) startTransition(() => router.refresh());
        return;
      }
      setRetry(null);
      if (action !== "claim") setNote("");
      setStatus(action === "claim" ? "Incident claimed." : action === "resolve" ? "Incident closed." : "Follow-up note saved.");
      startTransition(() => router.refresh());
    } catch {
      setRetry({ action, note: text, key });
      setError("Couldn’t save the update. Check your connection and try again.");
    } finally { running.current = false; setSaving(false); }
  }

  return (
    <section aria-labelledby="follow-up-heading" className="rounded-lg border border-border bg-surface p-4 sm:p-5" aria-busy={busy}>
      <h2 id="follow-up-heading" className="font-semibold text-ink">Follow-up</h2>
      {canClaim && <button type="button" className={`${control} mt-3`} disabled={busy} onClick={() => void submit("claim")}>Claim incident</button>}
      {canUpdate && <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); void submit("note"); }}>
        <label htmlFor="incident-note" className="block text-sm font-medium text-ink">Follow-up or resolution note</label>
        <textarea id="incident-note" value={note} maxLength={1000} rows={3} onChange={event => setNote(event.target.value)} className="w-full rounded-control border border-border bg-canvas px-3 py-2 text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary" />
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={control} disabled={busy}>Save note</button>
          <button type="button" className={control} disabled={busy} onClick={() => void submit("resolve")}>Close incident</button>
        </div>
      </form>}
      <p role="status" className={status ? "mt-3 text-sm text-ink" : "sr-only"}>{status}</p>
      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
    </section>
  );
}
