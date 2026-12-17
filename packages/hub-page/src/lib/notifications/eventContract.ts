/**
 * The Platform → Hub notification event envelope, as Hub validates it.
 *
 * Mirror of Akiba-Platform `packages/shared/schemas/notificationEvent.ts`.
 * The two repositories cannot share a package and hub-page has no zod
 * dependency, so the field names, the per-type `data` shapes and the
 * DECLARATION ORDER of those fields are reproduced by hand here and pinned
 * by the fixed signature vector both sides test against
 * (src/__tests__/lib/notifications/eventContract.test.ts). Key order inside
 * `data` matters: it is what the vector's digest is taken over, so a
 * reordering here would silently disagree with every signature Platform
 * produces.
 *
 * Validation is deliberately strict and permanent-failure shaped: a malformed
 * envelope is a 400 the producer's outbox must stop retrying, not a 500 it
 * retries until it dead-letters.
 */

export const NOTIFICATION_EVENT_PRODUCER = "akiba-platform" as const;

/** Hub's ingestion path. Part of the signed canonical string, so it is fixed. */
export const NOTIFICATION_EVENT_PATH = "/api/internal/notification-events" as const;

/** Bounded raw body (§9). Platform fails fast at the same ceiling. */
export const MAX_NOTIFICATION_EVENT_BODY_BYTES = 16 * 1024;

export const NOTIFICATION_EVENT_TYPES = [
  "miles.credited",
  "miles.reversed",
  "voucher.qualification_unlocked",
  "voucher_offer.published",
  "voucher_offer.availability_changed",
  "voucher_offer.price_changed",
  "commerce.merchant_response_overdue",
  "commerce.payment_review_overdue",
  "commerce.revise_quote",
  "commerce.dispatch",
  "commerce.mark_pickup_ready",
  "commerce.fulfilment_overdue",
  "commerce.pickup_collection_reminder",
  "commerce.pickup_collection_due_soon",
  "commerce.pickup_collection_overdue",
  "commerce.propose_extension",
  "commerce.record_refund",
  "commerce.decide_appeal",
  "commerce.quote_revised",
] as const;

export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Stable across every retry of the same business fact, and the key Hub
 * deduplicates on. Deliberately NOT a bare UUID: a Miles credit arrives as
 * `purchase-event:<purchase_event_id>`. A bare UUID is still accepted.
 */
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export type ContractFailure = { field: string; message: string };

// ── Primitive checks ────────────────────────────────────────────────────────

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function isPositiveInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

/**
 * Merchant-supplied text reaching a member-facing template: bounded and free
 * of control characters (§9, "templates accept bounded escaped text, not
 * merchant HTML"). Escaping happens at render time, not here.
 */
function isMerchantText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 200) return false;
  /* eslint-disable-next-line no-control-regex */
  return !/[\u0000-\u001f\u007f]/.test(value);
}

function isIsoInstant(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

// ── Per-type `data` schemas ────────────────────────────────────────────────
// Field order below IS the contract's order; see the file header.

type DataValidator = (data: Record<string, unknown>) => ContractFailure[];

const milesCreditedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.purchaseEventId)) bad.push({ field: "data.purchaseEventId", message: "must be a uuid" });
  if (!isPositiveInt(d.milesCredited)) bad.push({ field: "data.milesCredited", message: "must be a positive integer" });
  if (d.source !== "merchant_scan" && d.source !== "merchant_purchase") {
    bad.push({ field: "data.source", message: "must be merchant_scan or merchant_purchase" });
  }
  if (!isMerchantText(d.merchantName)) bad.push({ field: "data.merchantName", message: "must be bounded text" });
  // Absent means "not established", never "online" — Platform only ever sets
  // this from server-recorded evidence (its migration 172).
  if (d.channel !== undefined && d.channel !== "in_store" && d.channel !== "online") {
    bad.push({ field: "data.channel", message: "must be in_store or online when present" });
  }
  return bad;
};

const milesReversedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.purchaseEventId)) bad.push({ field: "data.purchaseEventId", message: "must be a uuid" });
  if (!isUuid(d.purchaseRefundId)) bad.push({ field: "data.purchaseRefundId", message: "must be a uuid" });
  if (!isPositiveInt(d.milesReversed)) bad.push({ field: "data.milesReversed", message: "must be a positive integer" });
  if (!isNonNegativeInt(d.netMilesAwarded)) {
    bad.push({ field: "data.netMilesAwarded", message: "must be a non-negative integer" });
  }
  if (typeof d.fullyRefunded !== "boolean") bad.push({ field: "data.fullyRefunded", message: "must be a boolean" });
  if (!isMerchantText(d.merchantName)) bad.push({ field: "data.merchantName", message: "must be bounded text" });
  return bad;
};

const qualificationUnlockedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.offerId)) bad.push({ field: "data.offerId", message: "must be a uuid" });
  // Increments on every false→true transition, so Hub can tell a genuine
  // re-unlock from a replay (§4).
  if (!isPositiveInt(d.qualificationRevision)) {
    bad.push({ field: "data.qualificationRevision", message: "must be a positive integer" });
  }
  if (!isUuid(d.ruleSetId)) bad.push({ field: "data.ruleSetId", message: "must be a uuid" });
  if (!isPositiveInt(d.ruleSetVersion)) {
    bad.push({ field: "data.ruleSetVersion", message: "must be a positive integer" });
  }
  return bad;
};

const offerPublishedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.offerId)) bad.push({ field: "data.offerId", message: "must be a uuid" });
  if (!isMerchantText(d.title)) bad.push({ field: "data.title", message: "must be bounded text" });
  if (d.accessPolicy !== "public" && d.accessPolicy !== "loyalty_qualified") {
    bad.push({ field: "data.accessPolicy", message: "must be public or loyalty_qualified" });
  }
  if (d.acquisitionMode !== "miles" && d.acquisitionMode !== "free") {
    bad.push({ field: "data.acquisitionMode", message: "must be miles or free" });
  }
  if (!isNonNegativeInt(d.milesPrice)) {
    bad.push({ field: "data.milesPrice", message: "must be a non-negative integer" });
  }
  // Claim deadline, when the offer carries one. Hub caps provider TTL by it.
  if (d.endsAt !== undefined && !isIsoInstant(d.endsAt)) {
    bad.push({ field: "data.endsAt", message: "must be an ISO instant when present" });
  }
  return bad;
};

/**
 * `available` means claimable, not merely published. An out-of-stock offer
 * being republished therefore reports `available: false` with reason
 * `republished`; `cap_restored` is the counterpart of `cap_exhausted` and
 * exists so Hub's cached availability cannot go stale with no event to
 * correct it (phases doc, "What Hub needs to accept").
 */
const AVAILABILITY_REASONS = new Set([
  "unpublished",
  "republished",
  "cap_exhausted",
  "cap_restored",
  "window_closed",
  "window_opened",
]);

const offerAvailabilityChangedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.offerId)) bad.push({ field: "data.offerId", message: "must be a uuid" });
  if (typeof d.available !== "boolean") bad.push({ field: "data.available", message: "must be a boolean" });
  if (typeof d.reason !== "string" || !AVAILABILITY_REASONS.has(d.reason)) {
    bad.push({ field: "data.reason", message: `must be one of ${[...AVAILABILITY_REASONS].join(", ")}` });
  }
  return bad;
};

const offerPriceChangedData: DataValidator = (d) => {
  const bad: ContractFailure[] = [];
  if (!isUuid(d.offerId)) bad.push({ field: "data.offerId", message: "must be a uuid" });
  if (!isNonNegativeInt(d.milesPrice)) {
    bad.push({ field: "data.milesPrice", message: "must be a non-negative integer" });
  }
  if (!isNonNegativeInt(d.previousMilesPrice)) {
    bad.push({ field: "data.previousMilesPrice", message: "must be a non-negative integer" });
  }
  return bad;
};

const commerceDeadlineData: DataValidator = (d) => {
  const failures: ContractFailure[] = [];
  if (typeof d.orderReference !== "string" || !/^AK-[A-Z0-9]{4,32}$/.test(d.orderReference)) {
    failures.push({ field: "data.orderReference", message: "must be an Akiba order reference" });
  }
  if (!isPositiveInt(d.deadlineVersion) || d.deadlineVersion > 2147483647) {
    failures.push({ field: "data.deadlineVersion", message: "must be a positive 32-bit integer" });
  }
  if (!isIsoInstant(d.dueAt) || typeof d.dueAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(d.dueAt)) {
    failures.push({ field: "data.dueAt", message: "must be an ISO instant with a timezone" });
  }
  return failures;
};

export interface NotificationEventTypeDefinition {
  readonly aggregateType: "purchase_event" | "voucher_offer" | "commerce_order";
  /**
   * 'member': the event is about one member and `subjectCanonicalId` is
   * required. 'merchant': the event is about an offer with no single
   * recipient — Hub fans it out to qualified members itself, bounded and
   * paginated (§4), which is Phase 5's work.
   */
  readonly subject: "member" | "merchant";
  readonly schemaVersion: number;
  readonly data: DataValidator;
  /** Declared field order, pinned so the vector's digest stays reproducible. */
  readonly dataFields: readonly string[];
}

export const NOTIFICATION_EVENT_CONTRACT: Record<
  NotificationEventType,
  NotificationEventTypeDefinition
> = {
  "miles.credited": {
    aggregateType: "purchase_event",
    subject: "member",
    schemaVersion: 1,
    data: milesCreditedData,
    dataFields: ["purchaseEventId", "milesCredited", "source", "merchantName", "channel"],
  },
  "miles.reversed": {
    aggregateType: "purchase_event",
    subject: "member",
    schemaVersion: 1,
    data: milesReversedData,
    dataFields: [
      "purchaseEventId",
      "purchaseRefundId",
      "milesReversed",
      "netMilesAwarded",
      "fullyRefunded",
      "merchantName",
    ],
  },
  "voucher.qualification_unlocked": {
    aggregateType: "voucher_offer",
    subject: "member",
    schemaVersion: 1,
    data: qualificationUnlockedData,
    dataFields: ["offerId", "qualificationRevision", "ruleSetId", "ruleSetVersion"],
  },
  "voucher_offer.published": {
    aggregateType: "voucher_offer",
    subject: "merchant",
    schemaVersion: 1,
    data: offerPublishedData,
    dataFields: ["offerId", "title", "accessPolicy", "acquisitionMode", "milesPrice", "endsAt"],
  },
  "voucher_offer.availability_changed": {
    aggregateType: "voucher_offer",
    subject: "merchant",
    schemaVersion: 1,
    data: offerAvailabilityChangedData,
    dataFields: ["offerId", "available", "reason"],
  },
  "voucher_offer.price_changed": {
    aggregateType: "voucher_offer",
    subject: "merchant",
    schemaVersion: 1,
    data: offerPriceChangedData,
    dataFields: ["offerId", "milesPrice", "previousMilesPrice"],
  },
  "commerce.merchant_response_overdue": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.payment_review_overdue": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.revise_quote": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.dispatch": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.mark_pickup_ready": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.fulfilment_overdue": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.pickup_collection_reminder": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.pickup_collection_due_soon": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.pickup_collection_overdue": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.propose_extension": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.record_refund": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.decide_appeal": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
  "commerce.quote_revised": {
    aggregateType: "commerce_order",
    subject: "member",
    schemaVersion: 1,
    data: commerceDeadlineData,
    dataFields: ["orderReference", "deadlineVersion", "dueAt"],
  },
};

export interface NotificationEventEnvelope {
  eventId: string;
  eventType: NotificationEventType;
  schemaVersion: number;
  /** Normalised to an ISO instant; the raw body keeps whatever was signed. */
  occurredAt: string;
  producer: typeof NOTIFICATION_EVENT_PRODUCER;
  aggregateType: NotificationEventTypeDefinition["aggregateType"];
  aggregateId: string;
  aggregateVersion: number | null;
  subjectCanonicalId: string | null;
  merchantId: string;
  correlationId: string;
  data: Record<string, unknown>;
}

export type ParsedNotificationEvent =
  | { ok: true; envelope: NotificationEventEnvelope; definition: NotificationEventTypeDefinition }
  | { ok: false; error: string; failures: ContractFailure[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a parsed envelope against the contract. Returns every failure
 * rather than the first, so one 400 tells the producer everything wrong with
 * the event instead of making it guess through a series of retries.
 */
export function parseNotificationEvent(body: unknown): ParsedNotificationEvent {
  if (!isPlainObject(body)) {
    return { ok: false, error: "invalid_envelope", failures: [{ field: "(root)", message: "must be an object" }] };
  }

  const failures: ContractFailure[] = [];

  if (typeof body.eventId !== "string" || !EVENT_ID_RE.test(body.eventId)) {
    failures.push({ field: "eventId", message: "must be an opaque token of [A-Za-z0-9._:-], 1-160 chars" });
  }

  const eventType = body.eventType;
  if (typeof eventType !== "string" || !(NOTIFICATION_EVENT_TYPES as readonly string[]).includes(eventType)) {
    // Nothing further can be checked without a type, and an unknown type is
    // the one failure the caller must treat as unregistered rather than
    // malformed, so it returns on its own.
    return {
      ok: false,
      error: "unknown_event_type",
      failures: [{ field: "eventType", message: "is not a registered event type" }],
    };
  }
  const definition = NOTIFICATION_EVENT_CONTRACT[eventType as NotificationEventType];

  if (body.producer !== NOTIFICATION_EVENT_PRODUCER) {
    failures.push({ field: "producer", message: `must be ${NOTIFICATION_EVENT_PRODUCER}` });
  }
  if (body.schemaVersion !== definition.schemaVersion) {
    failures.push({
      field: "schemaVersion",
      message: `must be ${definition.schemaVersion} for ${eventType}`,
    });
  }
  if (!isIsoInstant(body.occurredAt)) {
    failures.push({ field: "occurredAt", message: "must be an ISO instant" });
  }
  if (body.aggregateType !== definition.aggregateType) {
    failures.push({ field: "aggregateType", message: `must be ${definition.aggregateType} for ${eventType}` });
  }
  if (!isUuid(body.aggregateId)) {
    failures.push({ field: "aggregateId", message: "must be a uuid" });
  }
  if (definition.aggregateType === "commerce_order" && !isPositiveInt(body.aggregateVersion)) {
    failures.push({ field: "aggregateVersion", message: "must be a positive integer for commerce orders" });
  } else if (body.aggregateVersion !== null && !isNonNegativeInt(body.aggregateVersion)) {
    failures.push({ field: "aggregateVersion", message: "must be null or a non-negative integer" });
  }

  // A member-scoped event always carries a subject; an offer-scoped one never
  // does. Accepting a subject on an offer event would invite a producer to
  // pick Hub's recipient for it, which §4 forbids outright.
  if (definition.subject === "member") {
    if (!isUuid(body.subjectCanonicalId)) {
      failures.push({ field: "subjectCanonicalId", message: `is required for member-scoped ${eventType}` });
    }
  } else if (body.subjectCanonicalId !== null && body.subjectCanonicalId !== undefined) {
    failures.push({ field: "subjectCanonicalId", message: `${eventType} is not member-scoped and must not carry one` });
  }

  if (!isUuid(body.merchantId)) failures.push({ field: "merchantId", message: "must be a uuid" });
  if (!isUuid(body.correlationId)) failures.push({ field: "correlationId", message: "must be a uuid" });

  if (!isPlainObject(body.data)) {
    failures.push({ field: "data", message: "must be an object" });
  } else {
    failures.push(...definition.data(body.data));
    for (const key of Object.keys(body.data)) {
      if (!definition.dataFields.includes(key)) {
        failures.push({ field: `data.${key}`, message: `is not part of the ${eventType} schema` });
      }
    }
  }

  if (failures.length > 0) {
    return { ok: false, error: "invalid_event", failures };
  }

  return {
    ok: true,
    definition,
    envelope: {
      eventId: body.eventId as string,
      eventType: eventType as NotificationEventType,
      schemaVersion: definition.schemaVersion,
      occurredAt: new Date(body.occurredAt as string).toISOString(),
      producer: NOTIFICATION_EVENT_PRODUCER,
      aggregateType: definition.aggregateType,
      aggregateId: body.aggregateId as string,
      aggregateVersion: body.aggregateVersion as number | null,
      subjectCanonicalId: (body.subjectCanonicalId as string | null | undefined) ?? null,
      merchantId: body.merchantId as string,
      correlationId: body.correlationId as string,
      data: body.data as Record<string, unknown>,
    },
  };
}

/**
 * The one key every Miles-earned producer dedupes on — Hub's reconciliation
 * (`verifiedEarningReconciliation.ts`) has written this string since 28 Sep,
 * and Platform's migration 173 was corrected onto it rather than the other
 * way round, because Hub's is the key with persisted history.
 *
 * Derived from `data.purchaseEventId` rather than from the envelope's
 * `eventId`: the contract allows a bare UUID there, and a Miles credit that
 * arrived under one would otherwise mint a second notification for a purchase
 * reconciliation has already announced.
 */
export function milesCreditEventKey(purchaseEventId: string): string {
  return `purchase-event:${purchaseEventId}`;
}
