/**
 * POST /api/internal/notification-events — the signed receiver.
 *
 * The database rules are proven against real Postgres in
 * src/__tests__/integration/notification-event-ingest.test.ts. What is tested
 * here is the route's own contract: that a bad signature is never answered by
 * falling back to the bearer bridge, that the raw bytes (not a
 * re-serialization) are what gets verified and hashed, that a duplicate
 * returns the original acknowledgement, and that a `miles.credited` event
 * produces exactly the notification the bearer path produces today, on the
 * same dedupe key.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "crypto";

import { sha256Hex } from "@/lib/notifications/eventSignature";

const KEY_ID = "akiba-notify-2026-11";
const SECRET = "akiba-notification-event-test-secret-0001";
const PATH = "/api/internal/notification-events";
const REQUEST_ID = "3f1d2c4b-5a69-4b7c-8d1e-9f0a1b2c3d4e";

const MEMBER = "11111111-1111-4111-8111-111111111111";
const CANONICAL = "1e9d6a2c-1b4f-4c8a-9d3e-2f5a7b8c9d01";
const MERCHANT = "0a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const CORRELATION = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
const PURCHASE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const OFFER = "33333333-3333-4333-8333-333333333333";

/** What each RPC answers, and what it was called with. */
const db = vi.hoisted(() => ({
  rateLimit: true as boolean | null,
  replayFresh: true as boolean | null,
  replayError: false,
  ingest: null as unknown,
  ingestError: null as string | null,
  calls: [] as Array<{ name: string; args: Record<string, unknown> }>,
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: Record<string, unknown>) => {
      db.calls.push({ name, args });
      switch (name) {
        case "check_rate_limit":
          return Promise.resolve({ data: db.rateLimit, error: null });
        case "register_notification_event_request":
          return Promise.resolve(
            db.replayError
              ? { data: null, error: { message: "connection reset" } }
              : { data: db.replayFresh, error: null },
          );
        case "ingest_notification_event":
          return Promise.resolve(
            db.ingestError
              ? { data: null, error: { message: db.ingestError } }
              : { data: [db.ingest], error: null },
          );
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

const { POST } = await import("@/app/api/internal/notification-events/route");

function accepted(overrides: Record<string, unknown> = {}) {
  return {
    outcome: "accepted",
    inbox_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    event_status: "pending",
    recipient_hub_user_id: MEMBER,
    quarantine_reason: null,
    stored_payload_hash: "a".repeat(64),
    ...overrides,
  };
}

function milesCreditedBody(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    eventId: `purchase-event:${PURCHASE}`,
    eventType: "miles.credited",
    schemaVersion: 1,
    occurredAt: "2026-11-23T09:00:00.000Z",
    producer: "akiba-platform",
    aggregateType: "purchase_event",
    aggregateId: PURCHASE,
    aggregateVersion: null,
    subjectCanonicalId: CANONICAL,
    merchantId: MERCHANT,
    correlationId: CORRELATION,
    data: {
      purchaseEventId: PURCHASE,
      milesCredited: 60,
      source: "merchant_scan",
      merchantName: "Baseline Cafe",
      channel: "in_store",
    },
    ...overrides,
  });
}

function sign(body: string, options: { timestamp?: number; requestId?: string; secret?: string } = {}) {
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const requestId = options.requestId ?? REQUEST_ID;
  const signature = createHmac("sha256", options.secret ?? SECRET)
    .update([String(timestamp), requestId, "POST", PATH, sha256Hex(body)].join("\n"), "utf8")
    .digest("hex");
  return {
    "content-type": "application/json",
    "x-akiba-key-id": KEY_ID,
    "x-akiba-timestamp": String(timestamp),
    "x-akiba-request-id": requestId,
    "x-akiba-signature": signature,
  };
}

function request(body: string, headers: Record<string, string>) {
  return new Request(`http://localhost${PATH}`, { method: "POST", headers, body });
}

function signed(body: string, options?: Parameters<typeof sign>[1]) {
  return request(body, sign(body, options));
}

function rpcArgs(name: string) {
  return db.calls.find((call) => call.name === name)?.args;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.calls = [];
  db.rateLimit = true;
  db.replayFresh = true;
  db.replayError = false;
  db.ingest = accepted();
  db.ingestError = null;
  mockProduce.mockResolvedValue({ ok: true });
  process.env.NOTIFICATION_EVENT_KEYS = JSON.stringify({ [KEY_ID]: SECRET });
  delete process.env.NOTIFICATION_EVENT_KEY_ID;
  // The bearer secret is configured, as it is in production during cutover.
  // Nothing below may use it.
  process.env.AKIBA_API_KEY = "svc-key-1";
});

describe("authentication", () => {
  it("accepts a correctly signed request", async () => {
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({ ok: true, duplicate: false });
  });

  it("rejects a tampered body even though the envelope is still valid", async () => {
    const body = milesCreditedBody();
    const headers = sign(body);
    const tampered = body.replace('"milesCredited":60', '"milesCredited":600');

    const res = await POST(request(tampered, headers));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ reason: "invalid_signature" });
    expect(mockProduce).not.toHaveBeenCalled();
    // Nothing was stored, so nothing has to be undone.
    expect(rpcArgs("ingest_notification_event")).toBeUndefined();
  });

  it("never falls back to bearer auth when the signature fails", async () => {
    const body = milesCreditedBody();
    const res = await POST(
      request(body, {
        ...sign(body, { secret: "a-different-secret-of-sufficient-length" }),
        authorization: "Bearer svc-key-1",
      }),
    );
    expect(res.status).toBe(401);
    expect(mockProduce).not.toHaveBeenCalled();
  });

  it("rejects a bearer-only request outright", async () => {
    // The bearer bridge lives at /api/internal/miles-credited and stays there
    // until P2 cuts over. It is not an alternative credential for this path.
    const res = await POST(
      request(milesCreditedBody(), {
        "content-type": "application/json",
        authorization: "Bearer svc-key-1",
      }),
    );
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ reason: "missing_headers" });
  });

  it("rejects a stale timestamp and an unknown key id", async () => {
    const stale = await POST(
      signed(milesCreditedBody(), { timestamp: Math.floor(Date.now() / 1000) - 400 }),
    );
    expect(stale.status).toBe(401);
    await expect(stale.json()).resolves.toMatchObject({ reason: "stale_timestamp" });

    const body = milesCreditedBody();
    const headers = { ...sign(body), "x-akiba-key-id": "akiba-notify-2027-01" };
    const unknown = await POST(request(body, headers));
    expect(unknown.status).toBe(401);
    await expect(unknown.json()).resolves.toMatchObject({ reason: "unknown_key_id" });
  });

  it("rejects a replayed request id", async () => {
    db.replayFresh = false;
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: "replayed_request_id" });
    expect(rpcArgs("ingest_notification_event")).toBeUndefined();
  });

  it("answers 503 rather than waving a request through when the replay check is down", async () => {
    db.replayError = true;
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(503);
    expect(rpcArgs("ingest_notification_event")).toBeUndefined();
  });

  it("answers 503 when the signing keys are unconfigured, never 200", async () => {
    delete process.env.NOTIFICATION_EVENT_KEYS;
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: "signing_keys_unavailable" });
  });

  it("answers 503 when the active key id names a key this side lacks", async () => {
    process.env.NOTIFICATION_EVENT_KEY_ID = "akiba-notify-2027-01";
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(503);
  });

  it("rate-limits per signing key, not per IP", async () => {
    // A producer behind a changing egress address would otherwise get a fresh
    // budget on every deploy.
    await POST(signed(milesCreditedBody()));
    expect(rpcArgs("check_rate_limit")).toMatchObject({
      p_scope: `notification-events:key:${KEY_ID}`,
    });

    db.rateLimit = false;
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(429);
  });

  it("refuses a body over the ceiling before verifying it", async () => {
    const body = milesCreditedBody({ eventId: "x".repeat(20_000) });
    const res = await POST(request(body, sign(body)));
    expect(res.status).toBe(413);
  });
});

describe("validation", () => {
  it("rejects an invalid payload as a permanent 400 and lists every failure", async () => {
    const body = milesCreditedBody({
      data: { purchaseEventId: "nope", milesCredited: 0, source: "x", merchantName: "" },
    });
    const res = await POST(request(body, sign(body)));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("invalid_event");
    expect(json.failures.map((f: { field: string }) => f.field)).toEqual(
      expect.arrayContaining([
        "data.purchaseEventId",
        "data.milesCredited",
        "data.source",
        "data.merchantName",
      ]),
    );
    expect(rpcArgs("ingest_notification_event")).toBeUndefined();
  });

  it("audits an unknown event type instead of only logging it", async () => {
    // A divergence between the two registries belongs in a table, not a log
    // search.
    const body = milesCreditedBody({ eventType: "miles.doubled" });
    const res = await POST(request(body, sign(body)));
    expect(res.status).toBe(400);
    expect(rpcArgs("record_notification_event_quarantine")).toMatchObject({
      p_reason: "unregistered_type",
      p_event_type: "miles.doubled",
    });
  });

  it("rejects malformed JSON as a 400", async () => {
    const res = await POST(signed("{not json"));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: "invalid_json" });
  });

  it("rejects a member-scoped event with no subject before storing it", async () => {
    const body = milesCreditedBody({ subjectCanonicalId: null });
    const res = await POST(request(body, sign(body)));
    expect(res.status).toBe(400);
  });
});

describe("storage and acknowledgement", () => {
  it("hashes the raw bytes it received, not a re-serialization", async () => {
    const body = milesCreditedBody();
    await POST(request(body, sign(body)));
    expect(rpcArgs("ingest_notification_event")).toMatchObject({
      p_payload_hash: sha256Hex(body),
      p_key_id: KEY_ID,
      p_request_id: REQUEST_ID,
    });
  });

  it("tells the RPC which types are member-scoped and which have a journey", async () => {
    const body = milesCreditedBody();
    await POST(request(body, sign(body)));
    expect(rpcArgs("ingest_notification_event")).toMatchObject({
      p_subject_required: true,
      p_deferred: false,
    });
  });

  it("returns the original acknowledgement on a duplicate without re-notifying", async () => {
    db.ingest = accepted({ outcome: "duplicate", event_status: "processed" });
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      duplicate: true,
      status: "processed",
    });
    expect(mockProduce).not.toHaveBeenCalled();
  });

  it("rejects and audits the same event id with a different payload", async () => {
    db.ingest = accepted({ outcome: "conflict", stored_payload_hash: "b".repeat(64) });
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: "payload_conflict",
      storedPayloadHash: "b".repeat(64),
    });
    expect(mockProduce).not.toHaveBeenCalled();

    const audit = rpcArgs("record_notification_event_quarantine");
    expect(audit).toMatchObject({ p_reason: "payload_conflict" });
    // Hashes only — the rejected payload is unverified content claiming an id
    // that already belongs to an accepted fact.
    expect(JSON.stringify(audit!.p_details)).not.toContain("Baseline Cafe");
  });

  it("answers 503 when the event could not be stored", async () => {
    db.ingestError = "deadlock detected";
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: "ingest_failed" });
  });

  it("accepts and defers a type with no journey in this phase", async () => {
    const body = JSON.stringify({
      eventId: `offer-published:${OFFER}:4`,
      eventType: "voucher_offer.published",
      schemaVersion: 1,
      occurredAt: "2026-11-23T09:00:00.000Z",
      producer: "akiba-platform",
      aggregateType: "voucher_offer",
      aggregateId: OFFER,
      aggregateVersion: 4,
      subjectCanonicalId: null,
      merchantId: MERCHANT,
      correlationId: CORRELATION,
      data: {
        offerId: OFFER,
        title: "Free coffee",
        accessPolicy: "public",
        acquisitionMode: "miles",
        milesPrice: 120,
      },
    });
    db.ingest = accepted({ event_status: "deferred", recipient_hub_user_id: null });

    const res = await POST(request(body, sign(body)));
    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({ status: "deferred" });
    expect(rpcArgs("ingest_notification_event")).toMatchObject({
      p_subject_required: false,
      p_deferred: true,
    });
    expect(mockProduce).not.toHaveBeenCalled();
  });
});

describe("the Miles bridge", () => {
  it("produces the same notification as the bearer path, on the same dedupe key", async () => {
    await POST(signed(milesCreditedBody()));

    expect(mockProduce).toHaveBeenCalledTimes(1);
    expect(mockProduce.mock.calls[0][0]).toEqual({
      // `notif:miles-earned:` + this is the row reconciliation has written
      // since 28 Sep, so the bearer path, this path and reconciliation
      // collapse onto one notification.
      eventId: `purchase-event:${PURCHASE}`,
      hubUserId: MEMBER,
      canonicalId: CANONICAL,
      merchantId: MERCHANT,
      merchantName: "Baseline Cafe",
      milesAwarded: 60,
      source: "merchant_scan",
      occurredAt: "2026-11-23T09:00:00.000Z",
      purchaseEventId: PURCHASE,
      channel: "in_store",
      sourceItemRef: `purchase_event:${PURCHASE}`,
    });
  });

  it("keys on data.purchaseEventId even when the event id is a bare uuid", async () => {
    // The contract allows a bare UUID event id. Keying on it would mint a
    // second notification for a purchase reconciliation already announced.
    const body = milesCreditedBody({ eventId: "99999999-9999-4999-8999-999999999999" });
    await POST(request(body, sign(body)));
    expect(mockProduce.mock.calls[0][0].eventId).toBe(`purchase-event:${PURCHASE}`);
  });

  it("addresses the notification to the member Hub resolved, not one the producer named", async () => {
    // §4: "a producer-supplied recipient ID alone is insufficient". The
    // envelope carries no hubUserId at all, and the recipient comes from the
    // RPC's own identity lookup.
    db.ingest = accepted({ recipient_hub_user_id: "22222222-2222-4222-8222-222222222222" });
    await POST(signed(milesCreditedBody()));
    expect(mockProduce.mock.calls[0][0].hubUserId).toBe("22222222-2222-4222-8222-222222222222");
  });

  it("treats an absent channel as unknown, never as online", async () => {
    const body = milesCreditedBody({
      data: {
        purchaseEventId: PURCHASE,
        milesCredited: 60,
        source: "merchant_purchase",
        merchantName: "Baseline Cafe",
      },
    });
    await POST(request(body, sign(body)));
    expect(mockProduce.mock.calls[0][0].channel).toBe("unknown");
  });

  it("marks the event processed once the notification exists", async () => {
    await POST(signed(milesCreditedBody()));
    expect(rpcArgs("complete_hub_notification_event_job")).toMatchObject({
      p_ok: true,
      p_recipient: MEMBER,
    });
  });

  it("quarantines a rollout-gated member instead of answering a bare 200", async () => {
    // Phase 0's finding: a gated-off member got notifications_disabled, a
    // 200, and no record at all — not even an inbox row.
    mockProduce.mockResolvedValue({ ok: false, skipped: "notifications_disabled" });
    const res = await POST(signed(milesCreditedBody()));

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({
      quarantined: true,
      quarantineReason: "rollout_gated",
    });
    expect(rpcArgs("quarantine_notification_event")).toMatchObject({
      p_reason: "rollout_gated",
      p_recipient: MEMBER,
    });
  });

  it("dead-letters a credit above the per-event cap rather than retrying it", async () => {
    mockProduce.mockResolvedValue({ ok: false, skipped: "exceeds_cap" });
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(202);
    expect(rpcArgs("complete_hub_notification_event_job")).toMatchObject({
      p_ok: false,
      p_terminal_reason: "miles_earned_exceeds_cap",
    });
  });

  it("answers 503 on a transient insert failure so the producer retries", async () => {
    mockProduce.mockResolvedValue({ ok: false, skipped: "insert_failed" });
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ error: "ingest_incomplete" });
    // Left pending for the worker, not dead-lettered.
    expect(rpcArgs("complete_hub_notification_event_job")).toMatchObject({
      p_ok: false,
      p_terminal_reason: null,
    });
  });

  it("does not notify when ingest quarantined the event", async () => {
    db.ingest = accepted({
      event_status: "quarantined",
      recipient_hub_user_id: null,
      quarantine_reason: "subject_unresolved",
    });
    const res = await POST(signed(milesCreditedBody()));
    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({
      quarantined: true,
      quarantineReason: "subject_unresolved",
    });
    expect(mockProduce).not.toHaveBeenCalled();
  });
});
