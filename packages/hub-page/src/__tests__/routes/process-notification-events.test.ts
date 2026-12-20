/**
 * POST/GET /api/internal/process-notification-events — the worker loop.
 *
 * The queue mechanics (leases, fencing, backoff, the attempt ceiling,
 * reconciliation) are proven against real Postgres in
 * src/__tests__/integration/notification-event-ingest.test.ts. What is tested
 * here is the loop around them: that it carries the fencing token it was
 * handed, that it recovers the event an ingest retry can never recover, that
 * one event throwing does not abandon the rest of the batch, and that the
 * retention sweeps cannot fail a run which delivered notifications.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MEMBER = "11111111-1111-4111-8111-111111111111";
const CANONICAL = "1e9d6a2c-1b4f-4c8a-9d3e-2f5a7b8c9d01";
const MERCHANT = "0a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const PURCHASE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

const db = vi.hoisted(() => ({
  claimed: [] as unknown[],
  claimError: null as string | null,
  reconcileError: null as string | null,
  pruneError: null as string | null,
  health: {
    pending: 3,
    processing: 0,
    dead: 1,
    quarantined: 2,
    oldest_pending_age: "00:07:30",
  } as unknown,
  calls: [] as Array<{ name: string; args: Record<string, unknown> | undefined }>,
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: (name: string, args?: Record<string, unknown>) => {
      db.calls.push({ name, args });
      switch (name) {
        case "claim_hub_notification_event_jobs":
          return Promise.resolve(
            db.claimError
              ? { data: null, error: { message: db.claimError } }
              : { data: db.claimed, error: null },
          );
        case "reconcile_notification_event_quarantine":
          return Promise.resolve(
            db.reconcileError
              ? { data: null, error: { message: db.reconcileError } }
              : { data: [{ reconciled: 2, examined: 5 }], error: null },
          );
        case "prune_notification_event_requests":
          return Promise.resolve(
            db.pruneError
              ? { data: null, error: { message: db.pruneError } }
              : { data: 4, error: null },
          );
        case "prune_notification_event_quarantine":
          return Promise.resolve({ data: 1, error: null });
        case "notification_event_queue_health":
          return Promise.resolve({ data: [db.health], error: null });
        default:
          return Promise.resolve({ data: null, error: null });
      }
    },
  }),
}));

const mockProduce = vi.fn();
vi.mock("@/lib/akiba/milesEarnedNotification", () => ({
  produceMilesEarnedNotification: (...args: unknown[]) => mockProduce(...args),
}));

const { POST, GET } = await import("@/app/api/internal/process-notification-events/route");

function claimedEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    event_type: "miles.credited",
    occurred_at: "2026-11-23T09:00:00.000Z",
    subject_canonical_id: CANONICAL,
    merchant_id: MERCHANT,
    payload: {
      purchaseEventId: PURCHASE,
      milesCredited: 60,
      source: "merchant_scan",
      merchantName: "Baseline Cafe",
      channel: "in_store",
    },
    recipient_hub_user_id: MEMBER,
    lease_token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    attempts: 1,
    status: "processing",
    ...overrides,
  };
}

function workerRequest() {
  return new Request("http://localhost/api/internal/process-notification-events", {
    method: "POST",
    headers: { "x-webhook-secret": "hook-secret" },
  });
}

function cronRequest(token = "cron-secret") {
  return new Request("http://localhost/api/internal/process-notification-events", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
  });
}

function rpcCalls(name: string) {
  return db.calls.filter((call) => call.name === name);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.calls = [];
  db.claimed = [];
  db.claimError = null;
  db.reconcileError = null;
  db.pruneError = null;
  mockProduce.mockResolvedValue({ ok: true });
  process.env.INTERNAL_WEBHOOK_SECRET = "hook-secret";
  process.env.CRON_SECRET = "cron-secret";
});

describe("authentication", () => {
  it("accepts the operator webhook secret and the cron bearer", async () => {
    expect((await POST(workerRequest())).status).toBe(200);
    expect((await GET(cronRequest())).status).toBe(200);
  });

  it("rejects an unauthenticated or wrongly-credentialled caller", async () => {
    const bare = new Request("http://localhost/api/internal/process-notification-events", {
      method: "POST",
    });
    expect((await POST(bare)).status).toBe(401);
    expect((await GET(cronRequest("wrong"))).status).toBe(401);

    // The cron credential is not an operator credential: POST does not accept it.
    const crossed = new Request("http://localhost/api/internal/process-notification-events", {
      method: "POST",
      headers: { authorization: "Bearer cron-secret" },
    });
    expect((await POST(crossed)).status).toBe(401);
    expect(rpcCalls("claim_hub_notification_event_jobs")).toEqual([]);
  });
});

describe("cross-service commerce scheduling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("dispatches the Platform worker with its dedicated credential after Hub cron authorization", async () => {
    vi.stubEnv("COMMERCE_DEADLINE_WORKER_SECRET", "commerce-secret");
    vi.stubEnv("AKIBA_API_URL", "https://platform.example.test");
    const upstream = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", upstream);
    expect((await GET(cronRequest("wrong"))).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();

    const result = await GET(cronRequest());
    expect(await result.json()).toMatchObject({ commerce: { ok: true } });
    expect(upstream).toHaveBeenCalledWith(new URL("https://platform.example.test/api/internal/commerce-deadline-worker"), expect.objectContaining({
      headers: { Authorization: "Bearer commerce-secret" },
      redirect: "error",
    }));
  });
});

describe("draining the queue", () => {
  it("claims a bounded batch with a lease and a worker id", async () => {
    await POST(workerRequest());
    const [claim] = rpcCalls("claim_hub_notification_event_jobs");
    expect(claim.args).toMatchObject({ p_limit: 25, p_lease: "2 minutes" });
    expect(claim.args!.p_worker_id).toMatch(/^hub-cron:[0-9a-f]{8}$/);
  });

  it("recovers the event no producer retry can recover", async () => {
    // The whole reason this worker exists: ingest left the row pending after a
    // transient insert failure, and Platform's retry short-circuits as a
    // duplicate without re-running the journey.
    db.claimed = [claimedEvent()];
    const res = await POST(workerRequest());

    expect(mockProduce).toHaveBeenCalledTimes(1);
    expect(mockProduce.mock.calls[0][0]).toMatchObject({
      // Still the one key reconciliation and the bearer path both write.
      eventId: `purchase-event:${PURCHASE}`,
      hubUserId: MEMBER,
      milesAwarded: 60,
    });
    await expect(res.json()).resolves.toMatchObject({ claimed: 1, processed: 1 });
  });

  it("completes under the fencing token it was handed, not a null one", async () => {
    db.claimed = [claimedEvent()];
    await POST(workerRequest());
    const [complete] = rpcCalls("complete_hub_notification_event_job");
    expect(complete.args).toMatchObject({
      p_lease_token: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      p_ok: true,
      p_recipient: MEMBER,
    });
  });

  it("keeps going when one event's journey throws", async () => {
    // A single bad row must not abandon the rest of the batch. Its lease is
    // left to expire rather than released, so retries stay spaced out.
    db.claimed = [
      claimedEvent({ id: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      claimedEvent({ id: "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      claimedEvent({ id: "33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    ];
    mockProduce
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("supabase unreachable"))
      .mockResolvedValueOnce({ ok: true });

    const res = await POST(workerRequest());
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json).toMatchObject({ claimed: 3, processed: 2, fenced: 1 });
    expect(mockProduce).toHaveBeenCalledTimes(3);
  });

  it("counts each outcome the journey can reach", async () => {
    db.claimed = [
      claimedEvent({ id: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      claimedEvent({ id: "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      claimedEvent({ id: "33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
      claimedEvent({ id: "44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    ];
    mockProduce
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, skipped: "notifications_disabled" })
      .mockResolvedValueOnce({ ok: false, skipped: "exceeds_cap" })
      .mockResolvedValueOnce({ ok: false, skipped: "insert_failed" });

    const json = await (await POST(workerRequest())).json();
    expect(json).toMatchObject({
      claimed: 4,
      processed: 1,
      quarantined: 1,
      deadLettered: 1,
      retried: 1,
    });
  });

  it("does an empty run cheaply when nothing is due", async () => {
    const json = await (await POST(workerRequest())).json();
    expect(json).toMatchObject({ claimed: 0, processed: 0 });
    expect(mockProduce).not.toHaveBeenCalled();
    // Housekeeping still runs: retention does not wait for traffic.
    expect(rpcCalls("prune_notification_event_requests")).toHaveLength(1);
  });

  it("answers 500 when the queue itself cannot be read", async () => {
    db.claimError = "deadlock detected";
    const res = await POST(workerRequest());
    expect(res.status).toBe(500);
  });
});

describe("housekeeping", () => {
  it("reconciles quarantined events and sweeps both retention tables", async () => {
    const json = await (await POST(workerRequest())).json();
    expect(json).toMatchObject({ reconciled: 2, prunedRequests: 4, prunedQuarantine: 1 });
    expect(rpcCalls("reconcile_notification_event_quarantine")[0].args).toMatchObject({
      p_limit: 100,
    });
  });

  it("does not fail a run that delivered notifications when a sweep fails", async () => {
    // Losing a retention sweep is a nuisance; losing the receipt it ran
    // alongside is not.
    db.claimed = [claimedEvent()];
    db.reconcileError = "permission denied";
    db.pruneError = "permission denied";

    const res = await POST(workerRequest());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      processed: 1,
      reconciled: 0,
      prunedRequests: 0,
    });
  });
});

describe("queue health", () => {
  it("reports the backlog and dead letters with every run", async () => {
    const json = await (await POST(workerRequest())).json();
    expect(json.health).toEqual({
      pending: 3,
      processing: 0,
      dead: 1,
      quarantined: 2,
      oldestPendingSeconds: 450,
    });
  });

  it("parses an ISO 8601 duration as well as the Postgres text form", async () => {
    // PostgREST returns one shape, a direct pg connection another; an alert
    // acting on a misparsed age is worse than one acting on none.
    db.health = { pending: 1, processing: 0, dead: 0, quarantined: 0, oldest_pending_age: "PT2H5M3S" };
    let json = await (await POST(workerRequest())).json();
    expect(json.health.oldestPendingSeconds).toBe(7503);

    db.health = { pending: 1, processing: 0, dead: 0, quarantined: 0, oldest_pending_age: "1 day 00:00:30" };
    json = await (await POST(workerRequest())).json();
    expect(json.health.oldestPendingSeconds).toBe(86_430);
  });

  it("reports a null age rather than a wrong one for an empty queue or an unknown shape", async () => {
    db.health = { pending: 0, processing: 0, dead: 0, quarantined: 0, oldest_pending_age: null };
    let json = await (await POST(workerRequest())).json();
    expect(json.health.oldestPendingSeconds).toBeNull();

    db.health = { pending: 1, processing: 0, dead: 0, quarantined: 0, oldest_pending_age: "about a week" };
    json = await (await POST(workerRequest())).json();
    expect(json.health.oldestPendingSeconds).toBeNull();
  });
});

describe("the cron is scheduled", () => {
  it("runs every minute, like the push worker it feeds", async () => {
    const { crons } = await import("../../../vercel.json");
    const entry = crons.find(
      (cron: { path: string }) => cron.path === "/api/internal/process-notification-events",
    );
    // An unscheduled worker is the same bug as no worker: the route would
    // exist, pass its tests, and never run.
    expect(entry, "process-notification-events is not in vercel.json").toBeDefined();
    expect(entry!.schedule).toBe("*/1 * * * *");
  });
});
