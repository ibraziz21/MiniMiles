/**
 * The fixed signature vector, and the rejections around it.
 *
 * Akiba-Platform pins the identical values in
 * `packages/shared/__tests__/utils/notificationEventSignature.test.ts`. The
 * two repositories cannot share a package, so this vector is the only thing
 * tying Hub's verifier to Platform's signer: if the two disagree, one of
 * these two files fails rather than every event silently bouncing in
 * production. Changing any value below is a contract change and must land in
 * both repos (docs/notification-system-phases.md, "Fixed signature vector").
 */
import { describe, expect, it } from "vitest";

import {
  canonicalRequestString,
  loadNotificationEventKeys,
  NotificationEventKeyError,
  parseNotificationEventKeys,
  sha256Hex,
  verifyNotificationEventRequest,
} from "@/lib/notifications/eventSignature";

const KEY_ID = "akiba-notify-2026-11";
const SECRET = "akiba-notification-event-test-secret-0001";
const TIMESTAMP = 1764000000;
const REQUEST_ID = "3f1d2c4b-5a69-4b7c-8d1e-9f0a1b2c3d4e";
const PATH = "/api/internal/notification-events";

/** Exactly 613 bytes, no whitespace, keys in the contract's order. */
const BODY =
  '{"eventId":"purchase:7c9e6679-7425-40de-944b-e07fc1f90ae7","eventType":"miles.credited","schemaVersion":1,"occurredAt":"2026-11-23T09:00:00.000Z","producer":"akiba-platform","aggregateType":"purchase_event","aggregateId":"7c9e6679-7425-40de-944b-e07fc1f90ae7","aggregateVersion":null,"subjectCanonicalId":"1e9d6a2c-1b4f-4c8a-9d3e-2f5a7b8c9d01","merchantId":"0a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d","correlationId":"b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e","data":{"purchaseEventId":"7c9e6679-7425-40de-944b-e07fc1f90ae7","milesCredited":60,"source":"merchant_scan","merchantName":"Baseline Cafe","channel":"in_store"}}';

const EXPECTED_BODY_HASH = "7cd62a90f1a961793921a9455d8360b9d9a227b99ed30e8e5f11c0a7938743c7";
const EXPECTED_SIGNATURE = "4e363280b68f77aa4f9cefd488602f5ec65a50feb6b060e25690a89d7d0c41b9";

const KEYS = parseNotificationEventKeys(JSON.stringify({ [KEY_ID]: SECRET }));

function headers(overrides: Record<string, string> = {}) {
  return {
    "x-akiba-key-id": KEY_ID,
    "x-akiba-timestamp": String(TIMESTAMP),
    "x-akiba-request-id": REQUEST_ID,
    "x-akiba-signature": EXPECTED_SIGNATURE,
    ...overrides,
  };
}

function verify(overrides: Record<string, string> = {}, body = BODY, now = TIMESTAMP) {
  return verifyNotificationEventRequest({
    keys: KEYS,
    headers: headers(overrides),
    method: "POST",
    path: PATH,
    body,
    now,
  });
}

describe("fixed signature vector", () => {
  it("is still exactly 613 bytes", () => {
    // The byte count is part of the pinned vector: an editor that
    // reformatted this string would change the digest and the failure would
    // otherwise read as a crypto bug.
    expect(Buffer.byteLength(BODY, "utf8")).toBe(613);
  });

  it("hashes the body to the pinned digest", () => {
    expect(sha256Hex(BODY)).toBe(EXPECTED_BODY_HASH);
  });

  it("builds the pinned canonical string", () => {
    expect(canonicalRequestString({
      timestamp: TIMESTAMP,
      requestId: REQUEST_ID,
      method: "POST",
      path: PATH,
      body: BODY,
    })).toBe(
      `${TIMESTAMP}\n${REQUEST_ID}\nPOST\n${PATH}\n${EXPECTED_BODY_HASH}`,
    );
  });

  it("verifies the pinned signature", () => {
    const result = verify();
    expect(result).toEqual({
      ok: true,
      keyId: KEY_ID,
      requestId: REQUEST_ID,
      timestamp: TIMESTAMP,
      bodyHash: EXPECTED_BODY_HASH,
    });
  });

  it("verifies regardless of header casing", () => {
    const result = verifyNotificationEventRequest({
      keys: KEYS,
      headers: {
        "X-Akiba-Key-Id": KEY_ID,
        "X-Akiba-Timestamp": String(TIMESTAMP),
        "X-Akiba-Request-Id": REQUEST_ID,
        "X-Akiba-Signature": EXPECTED_SIGNATURE,
      },
      method: "post",
      path: PATH,
      body: BODY,
      now: TIMESTAMP,
    });
    expect(result.ok).toBe(true);
  });
});

describe("rejections", () => {
  it("rejects a body altered by one byte", () => {
    // The whole point of signing the raw bytes: 60 Miles becoming 61 must
    // not verify, even though the envelope stays perfectly valid.
    const tampered = BODY.replace('"milesCredited":60', '"milesCredited":61');
    expect(tampered).not.toBe(BODY);
    expect(verify({}, tampered)).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects a re-serialization that reordered the keys", () => {
    // A receiver that rebuilt the envelope from its own field order, rather
    // than hashing what arrived, would produce this: semantically identical
    // and cryptographically different. This vector's own bytes happen to be
    // in JSON.stringify order, so a plain round-trip is byte-identical —
    // which is precisely why the dangerous case has to be constructed.
    const parsed = JSON.parse(BODY) as Record<string, unknown>;
    const reordered = JSON.stringify({
      eventType: parsed.eventType,
      eventId: parsed.eventId,
      ...parsed,
    });
    expect(reordered).not.toBe(BODY);
    expect(verify({}, reordered)).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("rejects an unknown key id", () => {
    expect(verify({ "x-akiba-key-id": "akiba-notify-2027-01" })).toEqual({
      ok: false,
      reason: "unknown_key_id",
    });
  });

  it("rejects a timestamp older than five minutes", () => {
    expect(verify({}, BODY, TIMESTAMP + 301)).toEqual({ ok: false, reason: "stale_timestamp" });
    expect(verify({}, BODY, TIMESTAMP + 300).ok).toBe(true);
  });

  it("rejects a clock running ahead by more than five minutes", () => {
    // A future timestamp would extend the replay window past the receiver's
    // request-id retention.
    expect(verify({}, BODY, TIMESTAMP - 301)).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("names each missing header case rather than guessing", () => {
    for (const header of [
      "x-akiba-key-id",
      "x-akiba-timestamp",
      "x-akiba-request-id",
      "x-akiba-signature",
    ]) {
      const incomplete = headers();
      delete (incomplete as Record<string, string>)[header];
      expect(
        verifyNotificationEventRequest({
          keys: KEYS,
          headers: incomplete,
          method: "POST",
          path: PATH,
          body: BODY,
          now: TIMESTAMP,
        }),
      ).toEqual({ ok: false, reason: "missing_headers" });
    }
  });

  it("rejects malformed timestamps, request ids and signatures", () => {
    expect(verify({ "x-akiba-timestamp": "not-a-number" }).ok).toBe(false);
    expect(verify({ "x-akiba-request-id": "short" })).toEqual({
      ok: false,
      reason: "malformed_request_id",
    });
    expect(verify({ "x-akiba-signature": "deadbeef" })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
    // Uppercase hex is not what the signer emits, and accepting it would mean
    // timingSafeEqual over a differently-decoded buffer.
    expect(verify({ "x-akiba-signature": EXPECTED_SIGNATURE.toUpperCase() })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
  });

  it("rejects a signature made over a different path", () => {
    expect(
      verifyNotificationEventRequest({
        keys: KEYS,
        headers: headers(),
        method: "POST",
        path: "/api/internal/miles-credited",
        body: BODY,
        now: TIMESTAMP,
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });
});

describe("key configuration", () => {
  it("refuses an absent, malformed or weak key map", () => {
    expect(() => parseNotificationEventKeys(undefined)).toThrow(NotificationEventKeyError);
    expect(() => parseNotificationEventKeys("")).toThrow(NotificationEventKeyError);
    expect(() => parseNotificationEventKeys("not json")).toThrow(NotificationEventKeyError);
    expect(() => parseNotificationEventKeys("[]")).toThrow(NotificationEventKeyError);
    expect(() => parseNotificationEventKeys("{}")).toThrow(NotificationEventKeyError);
    // A 31-character secret is below the floor; a weak shared secret is the
    // one failure mode signing was supposed to remove.
    expect(() => parseNotificationEventKeys(JSON.stringify({ k: "a".repeat(31) }))).toThrow(
      NotificationEventKeyError,
    );
    expect(() => parseNotificationEventKeys(JSON.stringify({ "bad key!": SECRET }))).toThrow(
      NotificationEventKeyError,
    );
  });

  it("holds every configured key, because Hub only verifies", () => {
    const keys = loadNotificationEventKeys({
      NOTIFICATION_EVENT_KEYS: JSON.stringify({ old: SECRET, [KEY_ID]: SECRET }),
      NOTIFICATION_EVENT_KEY_ID: KEY_ID,
    });
    expect([...keys.keys()].sort()).toEqual([KEY_ID, "old"].sort());
  });

  it("fails loudly when the active key id is one this side does not hold", () => {
    // A half-applied rotation is otherwise invisible until every event starts
    // bouncing with unknown_key_id.
    expect(() =>
      loadNotificationEventKeys({
        NOTIFICATION_EVENT_KEYS: JSON.stringify({ old: SECRET }),
        NOTIFICATION_EVENT_KEY_ID: KEY_ID,
      }),
    ).toThrow(NotificationEventKeyError);
  });
});
