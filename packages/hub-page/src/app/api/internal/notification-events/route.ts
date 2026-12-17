/**
 * POST /api/internal/notification-events
 *
 * The signed Platform → Hub notification event receiver (Phase 1a; spec §4,
 * §9; the "Shared contract" section of
 * docs/notification-system-phases.md). Akiba-Platform already ships against
 * this contract behind `AKIBA_NOTIFICATION_EVENTS_ENABLED`, which stays off
 * until this endpoint is live.
 *
 * Authentication is HMAC-SHA256 over the RAW request bytes, a timestamp, a
 * per-attempt request id, the method and this path. There is NO bearer
 * fallback: a signature failure is a rejection, never a downgrade to the
 * shared `AKIBA_API_KEY` bridge (§9, "never silently fall back"). The old
 * bearer endpoint `/api/internal/miles-credited` keeps working untouched
 * until Platform's P2 flag switches over; both paths produce the same
 * notification, deduped on the same key, so they can run at once.
 *
 * Response contract, as Platform's outbox reads it:
 *   202  accepted  — stored, and the journey for this phase has run
 *   200  duplicate — already stored with the same payload; the original
 *                    acknowledgement is returned unchanged, so a retry is free
 *   400  permanent — malformed envelope or per-type payload. Stop retrying.
 *   401  rejected  — signature, freshness or key id. Stop retrying.
 *   409  conflict  — same event id, different payload. Audited. Stop retrying.
 *   503  transient — Hub could not store it. Retry.
 *
 * A 2xx means Hub has durably accepted the event, not that a device was
 * reached (§8).
 */
import { NextResponse } from "next/server";

import { createAdminClient } from "@/lib/supabase/admin";
import {
  MAX_NOTIFICATION_EVENT_BODY_BYTES,
  NOTIFICATION_EVENT_PATH,
  parseNotificationEvent,
} from "@/lib/notifications/eventContract";
import {
  loadNotificationEventKeys,
  NotificationEventKeyError,
  verifyNotificationEventRequest,
} from "@/lib/notifications/eventSignature";
import {
  ingestNotificationEvent,
  recordQuarantine,
  registerRequestId,
} from "@/lib/notifications/eventIngest";

/** Per-producer-IP ceiling (§9, "per-member/IP/producer limits"). */
const RATE_LIMIT_PER_MINUTE = 600;

function headerRecord(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  return headers;
}

export async function POST(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";

  let keys;
  try {
    keys = loadNotificationEventKeys();
  } catch (err) {
    if (err instanceof NotificationEventKeyError) {
      // Unconfigured or half-rotated keys are an operator error, not a
      // producer error: 503 so Platform's outbox retries once it is fixed,
      // and never an authentication downgrade.
      console.error("[notification-events] key configuration rejected:", err.message);
      return NextResponse.json({ error: "signing_keys_unavailable" }, { status: 503 });
    }
    throw err;
  }

  // Read the raw bytes, exactly as received. Everything downstream hashes
  // THIS string; re-serializing a parsed body would compute a digest for
  // something the producer never signed.
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_NOTIFICATION_EVENT_BODY_BYTES) {
    return NextResponse.json({ error: "body_too_large" }, { status: 413 });
  }

  const verification = verifyNotificationEventRequest({
    keys,
    headers: headerRecord(request),
    method: "POST",
    path: NOTIFICATION_EVENT_PATH,
    body: raw,
  });

  if (!verification.ok) {
    // The reason is returned so a misconfigured producer can tell a clock
    // skew from a wrong key; it reveals nothing a caller holding the request
    // does not already know, and no secret material.
    console.warn("[notification-events] rejected:", verification.reason, "ip:", ip);
    return NextResponse.json({ error: "unauthorized", reason: verification.reason }, { status: 401 });
  }

  const admin = createAdminClient();

  const { data: withinLimit, error: rateLimitError } = await admin.rpc("check_rate_limit", {
    p_scope: `notification-events:key:${verification.keyId}`,
    p_limit: RATE_LIMIT_PER_MINUTE,
    p_window_seconds: 60,
  });
  if (rateLimitError) {
    console.error("[notification-events] rate limit check failed:", rateLimitError.message);
  } else if (withinLimit === false) {
    return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  // Durable replay protection, before anything is stored. A retry of the same
  // event is expected and welcome — it carries a fresh request id by
  // contract, and the event id is what deduplicates.
  const replay = await registerRequestId(admin, verification.requestId, verification.keyId);
  if (replay.failed) {
    return NextResponse.json({ error: "replay_check_unavailable" }, { status: 503 });
  }
  if (!replay.fresh) {
    console.warn("[notification-events] replayed request id:", verification.requestId);
    return NextResponse.json({ error: "replayed_request_id" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const parsed = parseNotificationEvent(body);
  if (!parsed.ok) {
    // An unknown event type is audited rather than only logged: it means the
    // two sides' registries have diverged, which is worth finding in a table
    // instead of in a log search. Everything we can safely name is recorded;
    // an envelope too broken to carry an id is logged alone.
    if (
      parsed.error === "unknown_event_type" &&
      typeof (body as { eventId?: unknown })?.eventId === "string" &&
      typeof (body as { eventType?: unknown })?.eventType === "string"
    ) {
      const rejected = body as { eventId: string; eventType: string };
      await recordQuarantine(admin, {
        inboxId: null,
        eventId: rejected.eventId.slice(0, 160),
        eventType: rejected.eventType.slice(0, 80),
        reason: "unregistered_type",
      });
    }
    console.warn("[notification-events] invalid event:", parsed.error, parsed.failures.slice(0, 5));
    return NextResponse.json(
      { error: parsed.error, failures: parsed.failures.slice(0, 20) },
      { status: 400 },
    );
  }

  const result = await ingestNotificationEvent(
    parsed.envelope,
    parsed.definition,
    {
      payloadHash: verification.bodyHash,
      keyId: verification.keyId,
      requestId: verification.requestId,
    },
    admin,
  );

  if (!result.ok) {
    if (result.error === "payload_conflict") {
      return NextResponse.json(
        {
          error: "payload_conflict",
          eventId: parsed.envelope.eventId,
          storedPayloadHash: result.storedPayloadHash,
        },
        { status: 409 },
      );
    }
    console.error("[notification-events] ingest failed:", result.message);
    return NextResponse.json({ error: "ingest_failed" }, { status: 503 });
  }

  // An event whose notification could not be written for a transient reason
  // stays 'pending' for the worker; telling the producer it is accepted would
  // hide a real backlog behind a 202.
  if (result.status === "pending" && result.outcome === "accepted") {
    return NextResponse.json(
      { error: "ingest_incomplete", eventId: parsed.envelope.eventId, inboxId: result.inboxId },
      { status: 503 },
    );
  }

  const acknowledgement = {
    ok: true,
    eventId: parsed.envelope.eventId,
    inboxId: result.inboxId,
    status: result.status,
    duplicate: result.outcome === "duplicate",
    quarantined: result.status === "quarantined",
    quarantineReason: result.quarantineReason,
  };

  // 200 for a duplicate, 202 for newly accepted work. Both are terminal for
  // the producer's outbox.
  return NextResponse.json(acknowledgement, { status: result.outcome === "duplicate" ? 200 : 202 });
}
