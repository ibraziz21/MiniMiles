/**
 * The notification event worker (Phase 1a; spec §8).
 *
 * WHY THIS IS NOT OPTIONAL
 * ------------------------
 * The ingest route runs an event's journey inline and answers 503 when the
 * notification could not be written, so the producer's outbox retries. But
 * the retry deduplicates: ingest answers `duplicate` and the journey is
 * deliberately not re-run, because re-running it would let a replayed event
 * re-enter the rollout gate and quarantine a member whose receipt had already
 * been delivered.
 *
 * So a transiently failed event is left 'pending' and NO producer retry can
 * recover it. This worker is the only thing that drains those rows. Without
 * it the ingest path loses work on the first blip, which is exactly the
 * silent drop Phase 0 set out to end.
 *
 * It also closes two other loops §4 and §9 ask for and ingest cannot: events
 * whose identity link appeared after the fact, and the retention sweeps for
 * the replay and quarantine tables.
 *
 * Workers use bounded batches, FOR UPDATE SKIP LOCKED, expiring leases and
 * unique fencing tokens (§8) — all of which live in migration 130's
 * `claim_hub_notification_event_jobs` / `complete_hub_notification_event_job`. This
 * module is the loop around them, and it runs the journey through the same
 * entry point the ingest route uses, so the two cannot drift.
 */
import { randomUUID } from "crypto";

import { createAdminClient } from "@/lib/supabase/admin";
import { runStoredEventJourney, type StoredEventRow } from "./eventIngest";

type Admin = ReturnType<typeof createAdminClient>;

/**
 * Bounded so one run cannot outlive its serverless invocation and leave
 * leases held by a process that is already gone. The cron runs every minute;
 * at Phase 0's measured volume (~10 Miles-earned receipts a week) this is far
 * more headroom than the queue needs, and the ceiling matters only when
 * something has gone wrong and a backlog exists.
 */
const BATCH_SIZE = 25;

/**
 * The lease must outlive one event's processing but not the cron interval by
 * much: a longer lease delays recovery after a crash, a shorter one risks a
 * live worker's lease being re-armed under it.
 */
const LEASE = "2 minutes";

const RECONCILE_LIMIT = 100;

export type NotificationEventWorkerResult = {
  claimed: number;
  processed: number;
  quarantined: number;
  deadLettered: number;
  retried: number;
  /** Completions the RPC refused because the lease had moved on. */
  fenced: number;
  reconciled: number;
  prunedRequests: number;
  prunedQuarantine: number;
};

type ClaimedRow = StoredEventRow & {
  attempts: number;
  status: string;
};

/**
 * One pass: claim what is due, run each journey, then the housekeeping.
 *
 * Each event is independent. One that throws must not take the rest of the
 * batch with it — its lease expires and the next run re-arms it — so every
 * journey is guarded individually.
 */
export async function processNotificationEvents(
  admin: Admin = createAdminClient(),
): Promise<NotificationEventWorkerResult> {
  const workerId = `hub-cron:${randomUUID().slice(0, 8)}`;

  const { data, error } = await admin.rpc("claim_hub_notification_event_jobs", {
    p_limit: BATCH_SIZE,
    p_worker_id: workerId,
    p_lease: LEASE,
  });
  if (error) {
    throw new Error(`claim_hub_notification_event_jobs failed: ${error.message}`);
  }

  const claimed = (data ?? []) as ClaimedRow[];

  const result: NotificationEventWorkerResult = {
    claimed: claimed.length,
    processed: 0,
    quarantined: 0,
    deadLettered: 0,
    retried: 0,
    fenced: 0,
    reconciled: 0,
    prunedRequests: 0,
    prunedQuarantine: 0,
  };

  for (const row of claimed) {
    try {
      const journey = await runStoredEventJourney(admin, row);
      switch (journey.status) {
        case "processed":
          result.processed += 1;
          break;
        case "quarantined":
          result.quarantined += 1;
          break;
        case "dead":
          result.deadLettered += 1;
          break;
        default:
          // 'pending' (a transient failure, backed off) or 'deferred'.
          result.retried += 1;
      }
    } catch (journeyError) {
      // The lease is deliberately NOT released here. Releasing it would hand
      // the same event straight back on the next run; letting it expire
      // spaces the retries out and keeps the attempt count honest.
      console.error(
        "[process-notification-events] journey threw for event",
        row.id,
        journeyError instanceof Error ? journeyError.message : journeyError,
      );
      result.fenced += 1;
    }
  }

  // Housekeeping runs whatever happened above, and a failure in it is logged
  // rather than thrown: losing a retention sweep must not fail a run that
  // delivered notifications.
  const { data: reconciled, error: reconcileError } = await admin.rpc(
    "reconcile_notification_event_quarantine",
    { p_limit: RECONCILE_LIMIT },
  );
  if (reconcileError) {
    console.error("[process-notification-events] reconcile failed:", reconcileError.message);
  } else {
    const row = (Array.isArray(reconciled) ? reconciled[0] : reconciled) as
      | { reconciled: number }
      | undefined;
    result.reconciled = row?.reconciled ?? 0;
  }

  const { data: prunedRequests, error: pruneRequestsError } = await admin.rpc(
    "prune_notification_event_requests",
  );
  if (pruneRequestsError) {
    console.error("[process-notification-events] request prune failed:", pruneRequestsError.message);
  } else {
    result.prunedRequests = typeof prunedRequests === "number" ? prunedRequests : 0;
  }

  const { data: prunedQuarantine, error: pruneQuarantineError } = await admin.rpc(
    "prune_notification_event_quarantine",
  );
  if (pruneQuarantineError) {
    console.error(
      "[process-notification-events] quarantine prune failed:",
      pruneQuarantineError.message,
    );
  } else {
    result.prunedQuarantine = typeof prunedQuarantine === "number" ? prunedQuarantine : 0;
  }

  return result;
}

export type NotificationEventQueueHealth = {
  pending: number;
  processing: number;
  dead: number;
  quarantined: number;
  oldestPendingSeconds: number | null;
};

/**
 * §8's monitoring surface: oldest pending age and dead-letter count. Returned
 * alongside every worker run so a backlog is visible in the cron's own
 * response rather than only in a query someone has to think to run.
 */
export async function notificationEventQueueHealth(
  admin: Admin = createAdminClient(),
): Promise<NotificationEventQueueHealth | null> {
  const { data, error } = await admin.rpc("notification_event_queue_health");
  if (error) {
    console.error("[process-notification-events] health check failed:", error.message);
    return null;
  }

  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        pending: number | string;
        processing: number | string;
        dead: number | string;
        quarantined: number | string;
        oldest_pending_age: unknown;
      }
    | undefined;
  if (!row) return null;

  return {
    pending: Number(row.pending ?? 0),
    processing: Number(row.processing ?? 0),
    dead: Number(row.dead ?? 0),
    quarantined: Number(row.quarantined ?? 0),
    oldestPendingSeconds: intervalToSeconds(row.oldest_pending_age),
  };
}

/**
 * Postgres intervals arrive over PostgREST as an ISO 8601 duration string.
 * Only the shapes an age can actually take are handled — hours, minutes,
 * seconds and days — and anything else returns null rather than a wrong
 * number that an alert would act on.
 */
function intervalToSeconds(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value !== "string") return null;

  const iso = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(value);
  if (iso) {
    const [, days, hours, minutes, seconds] = iso;
    return (
      Number(days ?? 0) * 86_400 +
      Number(hours ?? 0) * 3_600 +
      Number(minutes ?? 0) * 60 +
      Number(seconds ?? 0)
    );
  }

  // `HH:MM:SS(.ms)`, optionally preceded by `N days`, which is what a direct
  // pg connection returns for an interval cast to text.
  const postgres = /^(?:(\d+) days? ?)?(\d+):(\d{2}):([\d.]+)$/.exec(value);
  if (postgres) {
    const [, days, hours, minutes, seconds] = postgres;
    return (
      Number(days ?? 0) * 86_400 +
      Number(hours) * 3_600 +
      Number(minutes) * 60 +
      Number(seconds)
    );
  }

  return null;
}
