/**
 * Notification event ingest — persistence, recipient resolution, quarantine
 * and the Miles bridge (Phase 1a; spec §4, §5).
 *
 * The route owns authentication and the raw bytes; this module owns what
 * happens to a verified event. Everything durable goes through migration
 * 130's RPCs, so one statement deduplicates, persists, resolves the recipient
 * and queues the job — §4's "in one transaction before returning acceptance"
 * is structural rather than something the caller must remember to do.
 *
 * Nothing here ever guesses a recipient. A member-scoped event whose
 * canonical id has no Hub identity link is quarantined with a reason, and so
 * is one the rollout gate holds back — Phase 0 found both were answered 200
 * with nothing but a console line, and that is the silent drop this phase
 * exists to end.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { produceMilesEarnedNotification } from "@/lib/akiba/milesEarnedNotification";
import {
  milesCreditEventKey,
  NOTIFICATION_EVENT_PRODUCER,
  NOTIFICATION_EVENT_CONTRACT,
  type NotificationEventEnvelope,
  type NotificationEventType,
  type NotificationEventTypeDefinition,
} from "./eventContract";
import { journeyForEvent } from "./registry";

type Admin = ReturnType<typeof createAdminClient>;

export type IngestOutcome = "accepted" | "duplicate" | "conflict";

export type QuarantineReason =
  | "subject_missing"
  | "subject_unresolved"
  | "subject_ambiguous"
  | "rollout_gated"
  | "payload_conflict"
  | "unregistered_type"
  | "commerce_event_mismatch";

type IngestRow = {
  outcome: IngestOutcome;
  inbox_id: string;
  event_status: string;
  recipient_hub_user_id: string | null;
  quarantine_reason: QuarantineReason | null;
  stored_payload_hash: string;
};

export type IngestResult =
  | {
      ok: true;
      outcome: IngestOutcome;
      inboxId: string;
      status: string;
      recipientHubUserId: string | null;
      quarantineReason: QuarantineReason | null;
      /** True when this call created the notification (or decided not to). */
      processed: boolean;
    }
  | { ok: false; error: "ingest_failed"; message: string }
  | { ok: false; error: "payload_conflict"; inboxId: string; storedPayloadHash: string };

/**
 * Durable request-id replay protection (§9). Freshness alone does not stop a
 * captured request being resent inside the five-minute window, and each copy
 * verifies, so the id is stored and a second sighting is refused.
 */
export async function registerRequestId(
  admin: Admin,
  requestId: string,
  keyId: string,
): Promise<{ fresh: boolean; failed: boolean }> {
  const { data, error } = await admin.rpc("register_notification_event_request", {
    p_request_id: requestId,
    p_key_id: keyId,
  });
  if (error) {
    // A replay check that cannot run must not be waved through: the caller
    // answers 503 so the producer retries with a fresh request id.
    console.error("[notification-events] replay check failed:", error.message);
    return { fresh: false, failed: true };
  }
  return { fresh: data === true, failed: false };
}

export async function recordQuarantine(
  admin: Admin,
  input: {
    inboxId: string | null;
    eventId: string;
    eventType: string;
    reason: QuarantineReason;
    subjectCanonicalId?: string | null;
    recipient?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  const { error } = await admin.rpc("record_notification_event_quarantine", {
    p_event_inbox_id: input.inboxId,
    p_producer: NOTIFICATION_EVENT_PRODUCER,
    p_event_id: input.eventId,
    p_event_type: input.eventType,
    p_reason: input.reason,
    p_subject_canonical_id: input.subjectCanonicalId ?? null,
    p_recipient: input.recipient ?? null,
    p_details: input.details ?? {},
  });
  if (error) {
    // The event itself is already rejected or stored; failing to write the
    // audit row must not change the answer the producer gets, but it is the
    // one thing here worth shouting about.
    console.error("[notification-events] quarantine write failed:", error.message);
  }
}

/**
 * Persists a verified event and runs whatever journey this phase registers
 * for it.
 *
 * `payloadHash` is sha256 of the RAW request bytes. The same event id
 * arriving with a different hash is a contract violation: the stored row
 * keeps the first payload and the caller rejects and audits the second.
 */
export async function ingestNotificationEvent(
  envelope: NotificationEventEnvelope,
  definition: NotificationEventTypeDefinition,
  context: { payloadHash: string; keyId: string; requestId: string },
  admin: Admin = createAdminClient(),
): Promise<IngestResult> {
  const journey = journeyForEvent(envelope.eventType);

  const { data, error } = await admin.rpc("ingest_notification_event", {
    p_producer: envelope.producer,
    p_event_id: envelope.eventId,
    p_event_type: envelope.eventType,
    p_schema_version: envelope.schemaVersion,
    p_occurred_at: envelope.occurredAt,
    p_aggregate_type: envelope.aggregateType,
    p_aggregate_id: envelope.aggregateId,
    p_aggregate_version: envelope.aggregateVersion,
    p_subject_canonical_id: envelope.subjectCanonicalId,
    p_merchant_id: envelope.merchantId,
    p_correlation_id: envelope.correlationId,
    p_payload: envelope.data,
    p_payload_hash: context.payloadHash,
    p_key_id: context.keyId,
    p_request_id: context.requestId,
    p_subject_required: definition.subject === "member",
    // No journey in this phase: stored 'deferred', not left 'pending' where
    // it would pollute the oldest-pending-age metric §8 alerts on.
    p_deferred: journey === null,
  });

  if (error) {
    return { ok: false, error: "ingest_failed", message: error.message };
  }

  const row = (Array.isArray(data) ? data[0] : data) as IngestRow | undefined;
  if (!row) {
    return { ok: false, error: "ingest_failed", message: "ingest returned no row" };
  }

  if (row.outcome === "conflict") {
    await recordQuarantine(admin, {
      inboxId: null,
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      reason: "payload_conflict",
      subjectCanonicalId: envelope.subjectCanonicalId,
      // Hashes only. The rejected payload is deliberately not stored: it is
      // unverified content claiming an id that already belongs to an
      // accepted business fact.
      details: { storedPayloadHash: row.stored_payload_hash, offeredPayloadHash: context.payloadHash },
    });
    return { ok: false, error: "payload_conflict", inboxId: row.inbox_id, storedPayloadHash: row.stored_payload_hash };
  }

  // A duplicate returns the original acknowledgement unchanged (§5). Running
  // the journey again would be harmless — every producer here is idempotent
  // on the dedupe key — but re-running it would also mean a replayed event
  // could re-enter the rollout gate and quarantine a member whose event was
  // already delivered.
  if (row.outcome === "duplicate") {
    return {
      ok: true,
      outcome: "duplicate",
      inboxId: row.inbox_id,
      status: row.event_status,
      recipientHubUserId: row.recipient_hub_user_id,
      quarantineReason: null,
      processed: false,
    };
  }

  const base = {
    ok: true as const,
    outcome: "accepted" as const,
    inboxId: row.inbox_id,
    status: row.event_status,
    recipientHubUserId: row.recipient_hub_user_id,
    quarantineReason: row.quarantine_reason,
  };

  // Quarantined at ingest (no resolvable recipient), or no journey yet.
  if (row.quarantine_reason || journey === null) {
    return { ...base, processed: false };
  }

  if (!row.recipient_hub_user_id) {
    // Defensive: a member-scoped event reaching here without a recipient and
    // without a quarantine reason would be a hole in the RPC, not something
    // to paper over by picking someone.
    await recordQuarantine(admin, {
      inboxId: row.inbox_id,
      eventId: envelope.eventId,
      eventType: envelope.eventType,
      reason: "subject_unresolved",
      subjectCanonicalId: envelope.subjectCanonicalId,
    });
    return { ...base, status: "quarantined", quarantineReason: "subject_unresolved", processed: false };
  }

  // Runs the journey through the SAME entry point the worker uses, on a row
  // shaped like the stored one. The inline path holds no lease, so its token
  // is null — see markProcessed.
  const processed = await runStoredEventJourney(admin, {
    id: row.inbox_id,
    event_type: envelope.eventType,
    occurred_at: envelope.occurredAt,
    subject_canonical_id: envelope.subjectCanonicalId,
    merchant_id: envelope.merchantId,
    payload: envelope.data,
    recipient_hub_user_id: row.recipient_hub_user_id,
    lease_token: null,
  });
  return { ...base, status: processed.status, quarantineReason: processed.quarantineReason, processed: processed.ok };
}

export type JourneyResult = {
  ok: boolean;
  status: string;
  quarantineReason: QuarantineReason | null;
};

/**
 * One stored event, as both callers see it: the ingest route synthesizes this
 * from the envelope it just verified, and the worker gets it straight out of
 * `claim_hub_notification_event_jobs`.
 */
export type StoredEventRow = {
  id: string;
  event_type: NotificationEventType;
  occurred_at: string;
  subject_canonical_id: string | null;
  merchant_id: string | null;
  payload: Record<string, unknown>;
  recipient_hub_user_id: string | null;
  /** The fencing token the worker holds; null for the inline ingest path. */
  lease_token: string | null;
};

/**
 * Runs whatever journey this phase registers for a stored event, and records
 * the outcome against its row.
 *
 * The ingest route and the worker both come through here, which is the point:
 * two implementations of "what does a miles.credited event produce" would
 * drift, and the one that ran less often would be the one nobody noticed had
 * drifted.
 */
export async function runStoredEventJourney(
  admin: Admin,
  row: StoredEventRow,
): Promise<JourneyResult> {
  if (!row.recipient_hub_user_id) {
    // Never reached through either caller — ingest quarantines first, and the
    // worker only claims rows that are 'pending'. It stays a refusal rather
    // than a path that could pick a recipient.
    return { ok: false, status: "quarantined", quarantineReason: "subject_unresolved" };
  }

  if (row.event_type === "miles.credited") {
    return milesCreditedBridge(admin, row, row.recipient_hub_user_id);
  }

  if (NOTIFICATION_EVENT_CONTRACT[row.event_type]?.aggregateType === "commerce_order") {
    const { data, error } = await admin.rpc("hub_materialize_commerce_alert", {
      p_inbox_id: row.id,
      p_lease_token: row.lease_token,
    });
    if (error) {
      console.error("[notification-events] could not materialize commerce alert:", error.code);
      await failStored(admin, row.id, row.lease_token, "commerce_alert_materialization_failed", null);
    } else if (data === "processed") {
      return { ok: true, status: "processed", quarantineReason: null };
    } else if (data === "quarantined") {
      return { ok: false, status: "quarantined", quarantineReason: "commerce_event_mismatch" };
    }
    return { ok: false, status: "pending", quarantineReason: null };
  }

  // journeyForEvent() returns null for every other type, so neither caller
  // gets here; an explicit refusal rather than a fall-through that would
  // quietly send the wrong notification if a journey were added without a
  // branch here.
  return { ok: false, status: "deferred", quarantineReason: null };
}

/**
 * The Miles bridge.
 *
 * A `miles.credited` event arriving signed must produce exactly the
 * notification `/api/internal/miles-credited` produces today, deduped on the
 * same key, so the bearer path, this path and Hub's own reconciliation can
 * all run at once during cutover without a member seeing two pushes.
 *
 * The dedupe key is derived from `data.purchaseEventId`, not from the
 * envelope's `eventId`: the contract allows a bare UUID there, and a credit
 * that arrived under one would otherwise mint a second notification for a
 * purchase reconciliation has already announced. Platform's migration 173
 * sends `purchase-event:<id>` as the event id too, so in practice the two
 * agree — deriving it just removes the dependency on that staying true.
 *
 * The envelope carries no `hubUserId`: Platform does not get to choose the
 * recipient (§4). `recipient` is what Hub resolved through its own identity
 * links, and that is what the notification is addressed to.
 */
async function milesCreditedBridge(
  admin: Admin,
  row: StoredEventRow,
  recipient: string,
): Promise<JourneyResult> {
  const data = row.payload as {
    purchaseEventId: string;
    milesCredited: number;
    source: "merchant_scan" | "merchant_purchase";
    merchantName: string;
    channel?: "in_store" | "online";
  };

  // The contract requires merchantId on every envelope, so a stored row
  // without one was written by something other than this endpoint. Refused
  // rather than notified with an empty merchant, which would reach a member.
  if (!row.merchant_id) {
    await failStored(admin, row.id, row.lease_token, "miles_earned_missing_merchant", "missing_merchant");
    return { ok: false, status: "dead", quarantineReason: null };
  }

  const result = await produceMilesEarnedNotification({
    eventId: milesCreditEventKey(data.purchaseEventId),
    hubUserId: recipient,
    canonicalId: row.subject_canonical_id ?? undefined,
    merchantId: row.merchant_id,
    merchantName: data.merchantName,
    milesAwarded: data.milesCredited,
    source: data.source,
    occurredAt: row.occurred_at,
    purchaseEventId: data.purchaseEventId,
    // Absent means "not established" on the wire, which is this path's
    // "unknown" — never silently "online".
    channel: data.channel ?? "unknown",
    sourceItemRef: `purchase_event:${data.purchaseEventId}`,
  });

  if (result.ok) {
    await markProcessed(admin, row.id, row.lease_token, recipient);
    return { ok: true, status: "processed", quarantineReason: null };
  }

  // The rollout gate. Phase 0: "a gated-off member returns
  // notifications_disabled with a 200 and no record. The inbox row is skipped
  // too, not just the push." It now leaves a durable row with a reason.
  if (result.skipped === "notifications_disabled") {
    await quarantineStored(admin, row.id, "rollout_gated", recipient, {
      gate: "miles_earned_rollout",
    });
    return { ok: false, status: "quarantined", quarantineReason: "rollout_gated" };
  }

  // A credit this large, or non-positive, is an upstream bug: permanent, and
  // no retry will change it.
  if (result.skipped === "non_positive_amount" || result.skipped === "exceeds_cap") {
    const reason = `miles_earned_${result.skipped}`;
    await failStored(admin, row.id, row.lease_token, reason, reason);
    return { ok: false, status: "dead", quarantineReason: null };
  }

  // insert_failed: transient. Left for the worker to retry, and the route
  // answers 503 so the producer's outbox comes back.
  await failStored(admin, row.id, row.lease_token, "miles_earned_insert_failed", null);
  return { ok: false, status: "pending", quarantineReason: null };
}

/**
 * Marks an event complete, under whatever lease the caller holds.
 *
 * The ingest path holds none — it did the work inline rather than claiming a
 * job — so it passes null, which is the row's current token, and the RPC's
 * compare-and-set accepts it. The worker passes the token it was handed. A
 * worker whose lease has since been re-armed by another passes a token that
 * no longer matches, and its completion is correctly refused.
 */
async function markProcessed(
  admin: Admin,
  inboxId: string,
  leaseToken: string | null,
  recipient: string,
): Promise<void> {
  const { error } = await admin.rpc("complete_hub_notification_event_job", {
    p_inbox_id: inboxId,
    p_lease_token: leaseToken,
    p_ok: true,
    p_error: null,
    p_terminal_reason: null,
    p_recipient: recipient,
  });
  if (error) console.error("[notification-events] completion failed:", error.message);
}

async function failStored(
  admin: Admin,
  inboxId: string,
  leaseToken: string | null,
  message: string,
  terminalReason: string | null,
): Promise<void> {
  const { error } = await admin.rpc("complete_hub_notification_event_job", {
    p_inbox_id: inboxId,
    p_lease_token: leaseToken,
    p_ok: false,
    p_error: message,
    p_terminal_reason: terminalReason,
    p_recipient: null,
  });
  if (error) console.error("[notification-events] failure record failed:", error.message);
}

async function quarantineStored(
  admin: Admin,
  inboxId: string,
  reason: QuarantineReason,
  recipient: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  const { error } = await admin.rpc("quarantine_notification_event", {
    p_inbox_id: inboxId,
    p_reason: reason,
    p_recipient: recipient,
    p_details: details,
  });
  if (error) console.error("[notification-events] quarantine failed:", error.message);
}
