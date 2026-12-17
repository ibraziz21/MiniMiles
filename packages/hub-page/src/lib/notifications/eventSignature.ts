/**
 * HMAC-SHA256 verification for Platform → Hub notification events
 * (docs/notification-system-technical-spec.md §9; the "Shared contract"
 * section of docs/notification-system-phases.md).
 *
 *   X-Akiba-Key-Id:     <key id>
 *   X-Akiba-Timestamp:  <unix seconds>
 *   X-Akiba-Request-Id: <uuid, fresh per HTTP attempt>
 *   X-Akiba-Signature:  hex(HMAC-SHA256(secret, canonical))
 *
 *   canonical = "<timestamp>\n<request-id>\n<METHOD>\n<path>\n<hex sha256(raw body)>"
 *
 * This is Hub's half of a contract Akiba-Platform already ships against
 * (`packages/shared/utils/notificationEventSignature.ts` there). The two
 * repositories cannot share a package, so the canonical string, the header
 * names, the skew window and the key parsing are duplicated deliberately and
 * pinned on both sides by the same fixed vector — see
 * src/__tests__/lib/notifications/eventSignature.test.ts. Changing anything
 * here is a contract change and must land in both repos.
 *
 * Verification is over the RAW request bytes. A receiver that re-serializes
 * the body computes a different digest for the same event the moment a
 * producer's key order or number formatting differs by a byte, so the caller
 * must hash what arrived, never what it parsed.
 *
 * There is no weaker fallback. A failed signature is a rejection, never a
 * downgrade to the bearer bridge (§9, "never silently fall back").
 */
import { createHash, createHmac, timingSafeEqual } from "crypto";

export const NOTIFICATION_EVENT_SIGNATURE_HEADERS = {
  keyId: "x-akiba-key-id",
  timestamp: "x-akiba-timestamp",
  requestId: "x-akiba-request-id",
  signature: "x-akiba-signature",
} as const;

/** Five-minute request freshness, as the contract fixes it. */
export const NOTIFICATION_EVENT_MAX_SKEW_SECONDS = 300;

/** Shortest secret worth accepting; a 32-byte hex secret is 64 characters. */
const MIN_SECRET_LENGTH = 32;

export class NotificationEventKeyError extends Error {}

export type NotificationEventKeys = ReadonlyMap<string, string>;

/**
 * Parses `NOTIFICATION_EVENT_KEYS`: a JSON object of key id → secret, one set
 * per environment, held on both sides. Several entries are expected during
 * rotation.
 */
export function parseNotificationEventKeys(raw: string | undefined): NotificationEventKeys {
  if (!raw || raw.trim() === "") {
    throw new NotificationEventKeyError("NOTIFICATION_EVENT_KEYS is not configured");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NotificationEventKeyError("NOTIFICATION_EVENT_KEYS is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NotificationEventKeyError(
      "NOTIFICATION_EVENT_KEYS must be a JSON object of key id to secret",
    );
  }

  const keys = new Map<string, string>();
  for (const [keyId, secret] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
      throw new NotificationEventKeyError("NOTIFICATION_EVENT_KEYS has an invalid key id");
    }
    if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) {
      throw new NotificationEventKeyError(
        `NOTIFICATION_EVENT_KEYS secret for ${keyId} must be at least ${MIN_SECRET_LENGTH} characters`,
      );
    }
    keys.set(keyId, secret);
  }
  if (keys.size === 0) {
    throw new NotificationEventKeyError("NOTIFICATION_EVENT_KEYS contains no keys");
  }

  return keys;
}

/**
 * Hub only verifies, so it needs every configured key, not an active one.
 * `NOTIFICATION_EVENT_KEY_ID` is the producer's choice of signing key and is
 * read here solely to fail loudly when it names a key this side does not
 * hold — a rotation half-applied is otherwise invisible until every event
 * starts bouncing.
 */
export function loadNotificationEventKeys(
  env: Record<string, string | undefined> = process.env,
): NotificationEventKeys {
  const keys = parseNotificationEventKeys(env.NOTIFICATION_EVENT_KEYS);
  const activeKeyId = env.NOTIFICATION_EVENT_KEY_ID?.trim();
  if (activeKeyId && !keys.has(activeKeyId)) {
    throw new NotificationEventKeyError(
      `NOTIFICATION_EVENT_KEY_ID ${activeKeyId} is not present in NOTIFICATION_EVENT_KEYS`,
    );
  }
  return keys;
}

export function sha256Hex(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export interface CanonicalRequestInput {
  timestamp: number;
  requestId: string;
  method: string;
  path: string;
  body: string;
}

/**
 * The string both sides HMAC. The body contributes only as a digest, so the
 * canonical string stays bounded whatever the payload size, while the raw
 * bytes still cannot be altered without detection.
 */
export function canonicalRequestString(input: CanonicalRequestInput): string {
  return [
    String(input.timestamp),
    input.requestId,
    input.method.toUpperCase(),
    input.path,
    sha256Hex(input.body),
  ].join("\n");
}

export type NotificationEventVerificationFailure =
  | "missing_headers"
  | "unknown_key_id"
  | "malformed_timestamp"
  | "stale_timestamp"
  | "malformed_request_id"
  | "malformed_signature"
  | "invalid_signature";

export type NotificationEventVerificationResult =
  | { ok: true; keyId: string; requestId: string; timestamp: number; bodyHash: string }
  | { ok: false; reason: NotificationEventVerificationFailure };

export interface VerifyNotificationEventRequestInput {
  keys: NotificationEventKeys;
  headers: Record<string, string | string[] | undefined>;
  method: string;
  path: string;
  /** The raw request bytes, decoded as UTF-8 — never a re-serialization. */
  body: string;
  /** Unix seconds; defaults to now. */
  now?: number;
  maxSkewSeconds?: number;
}

/**
 * Header names are case-insensitive in HTTP and different runtimes hand them
 * over differently, so the lookup normalises rather than assuming a shape.
 */
function lowercaseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Map<string, string> {
  const normalised = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (first !== undefined) normalised.set(name.toLowerCase(), first);
  }
  return normalised;
}

/**
 * Verifies a signed request, returning a reason rather than throwing so the
 * receiver can audit the rejection (§12: "expired/replayed signatures and
 * altered duplicate payloads are rejected").
 *
 * Replay protection is NOT here: it needs durable storage of seen request
 * ids, which belongs to the receiver (migration 130's
 * `register_notification_event_request`). Freshness alone does not prevent a
 * captured request being resent inside the window.
 */
export function verifyNotificationEventRequest(
  input: VerifyNotificationEventRequestInput,
): NotificationEventVerificationResult {
  const headers = lowercaseHeaders(input.headers);
  const keyId = headers.get(NOTIFICATION_EVENT_SIGNATURE_HEADERS.keyId);
  const timestampRaw = headers.get(NOTIFICATION_EVENT_SIGNATURE_HEADERS.timestamp);
  const requestId = headers.get(NOTIFICATION_EVENT_SIGNATURE_HEADERS.requestId);
  const signature = headers.get(NOTIFICATION_EVENT_SIGNATURE_HEADERS.signature);

  if (!keyId || !timestampRaw || !requestId || !signature) {
    return { ok: false, reason: "missing_headers" };
  }

  const secret = input.keys.get(keyId);
  if (!secret) {
    return { ok: false, reason: "unknown_key_id" };
  }

  if (!/^\d{1,12}$/.test(timestampRaw)) {
    return { ok: false, reason: "malformed_timestamp" };
  }
  const timestamp = Number(timestampRaw);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? NOTIFICATION_EVENT_MAX_SKEW_SECONDS;
  // Rejects a clock running ahead too: a future timestamp would otherwise
  // extend the replay window past this receiver's request-id retention.
  if (Math.abs(now - timestamp) > maxSkew) {
    return { ok: false, reason: "stale_timestamp" };
  }

  if (!/^[0-9a-fA-F-]{16,64}$/.test(requestId)) {
    return { ok: false, reason: "malformed_request_id" };
  }
  if (!/^[0-9a-f]{64}$/.test(signature)) {
    return { ok: false, reason: "malformed_signature" };
  }

  const bodyHash = sha256Hex(input.body);
  const expected = createHmac("sha256", secret)
    .update(
      [
        String(timestamp),
        requestId,
        input.method.toUpperCase(),
        input.path,
        bodyHash,
      ].join("\n"),
      "utf8",
    )
    .digest();

  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    return { ok: false, reason: "invalid_signature" };
  }

  return { ok: true, keyId, requestId, timestamp, bodyHash };
}
