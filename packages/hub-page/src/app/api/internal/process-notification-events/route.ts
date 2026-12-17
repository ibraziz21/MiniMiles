/**
 * POST/GET /api/internal/process-notification-events
 *
 * Drains the notification event inbox (Phase 1a; spec §8). Scheduled every
 * minute in vercel.json, matching process-push-jobs: an event that failed
 * transiently should not wait longer for its receipt than the push it
 * produces.
 *
 * This is NOT only a recovery path. The ingest route deduplicates a
 * producer's retry, so an event whose notification insert failed is left
 * pending and no retry from Platform can recover it — see the header of
 * lib/notifications/eventWorker.ts. This cron is what finishes that work.
 *
 * Two invocation paths, the convention every worker route here follows:
 *  - POST, x-webhook-secret header (INTERNAL_WEBHOOK_SECRET) — operators.
 *  - GET, Authorization: Bearer <CRON_SECRET> — Vercel Cron.
 */
import { NextResponse } from "next/server";

import { isInternalWorkerRequest } from "@/lib/internalWorkerAuth";
import { dispatchOrderTracking } from "@/lib/commerce/orderTrackingWorker";
import {
  notificationEventQueueHealth,
  processNotificationEvents,
} from "@/lib/notifications/eventWorker";

async function drain() {
  try {
    const [result, orderTracking] = await Promise.all([
      processNotificationEvents(),
      dispatchOrderTracking().catch(() => ({ failed: true })),
    ]);
    // Returned with every run so a backlog or a dead letter is visible in the
    // cron's own response, rather than only in a query someone has to think
    // to run (§8's oldest-pending-age and dead-letter monitoring).
    const health = await notificationEventQueueHealth();
    return NextResponse.json({ ok: true, ...result, health, ...(orderTracking ? { orderTracking } : {}) });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "notification_event_worker_failed";
    console.error("[process-notification-events] failed:", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!isInternalWorkerRequest(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return drain();
}

export async function GET(request: Request) {
  if (!isInternalWorkerRequest(request, true)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return drain();
}
