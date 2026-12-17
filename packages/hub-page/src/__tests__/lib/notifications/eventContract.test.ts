/**
 * The event contract, and its parity with Akiba-Platform's schema file.
 *
 * Hub has no zod dependency, so the per-type `data` shapes are hand-written
 * (lib/notifications/eventContract.ts). The risk that creates is drift: a
 * field renamed or reordered on Platform's side would be accepted here, or
 * silently change the digest every signature is taken over. The parity suite
 * below reads Platform's actual source when the checkout is next door, so the
 * drift fails a test instead of production.
 */
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

import { describe, expect, it } from "vitest";

import {
  MAX_NOTIFICATION_EVENT_BODY_BYTES,
  NOTIFICATION_EVENT_CONTRACT,
  NOTIFICATION_EVENT_PATH,
  NOTIFICATION_EVENT_PRODUCER,
  NOTIFICATION_EVENT_TYPES,
  milesCreditEventKey,
  parseNotificationEvent,
} from "@/lib/notifications/eventContract";

const PURCHASE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const CANONICAL = "1e9d6a2c-1b4f-4c8a-9d3e-2f5a7b8c9d01";
const MERCHANT = "0a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const CORRELATION = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
const OFFER = "33333333-3333-4333-8333-333333333333";

function milesCredited(overrides: Record<string, unknown> = {}) {
  return {
    eventId: `purchase-event:${PURCHASE}`,
    eventType: "miles.credited",
    schemaVersion: 1,
    occurredAt: "2026-11-23T09:00:00.000Z",
    producer: NOTIFICATION_EVENT_PRODUCER,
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
  };
}

function offerPublished(overrides: Record<string, unknown> = {}) {
  return {
    eventId: `offer-published:${OFFER}:4`,
    eventType: "voucher_offer.published",
    schemaVersion: 1,
    occurredAt: "2026-11-23T09:00:00.000Z",
    producer: NOTIFICATION_EVENT_PRODUCER,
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
    ...overrides,
  };
}

function failureFields(body: unknown): string[] {
  const parsed = parseNotificationEvent(body);
  if (parsed.ok) return [];
  return parsed.failures.map((failure) => failure.field);
}

describe("envelope", () => {
  it("accepts only the registered event types", () => {
    expect([...NOTIFICATION_EVENT_TYPES]).toEqual([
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
    ]);
    const parsed = parseNotificationEvent(milesCredited({ eventType: "miles.doubled" }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toBe("unknown_event_type");
  });

  it.each(NOTIFICATION_EVENT_TYPES.filter(type => NOTIFICATION_EVENT_CONTRACT[type].aggregateType === "commerce_order"))(
    "validates the version and bounded deadline data for %s", (eventType) => {
    const data = { orderReference: "AK-7F3K", deadlineVersion: 1, dueAt: "2026-12-02T08:30:00.000Z" };
    const envelope = milesCredited({ eventType, aggregateType: "commerce_order", aggregateVersion: 7, data });
    expect(parseNotificationEvent(envelope).ok).toBe(true);
    expect(failureFields({ ...envelope, aggregateVersion: 0 })).toContain("aggregateVersion");
    expect(failureFields({ ...envelope, subjectCanonicalId: null })).toContain("subjectCanonicalId");
    expect(failureFields({ ...envelope, data: { ...data, paymentReference: "NOT-IN-NOTIFICATION" } })).toContain("data.paymentReference");
    expect(failureFields({ ...envelope, data: { ...data, dueAt: "2026-12-02" } })).toContain("data.dueAt");
  });

  it("accepts a valid member-scoped event", () => {
    const parsed = parseNotificationEvent(milesCredited());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.envelope.subjectCanonicalId).toBe(CANONICAL);
      expect(parsed.definition.subject).toBe("member");
    }
  });

  it("accepts a valid offer-scoped event with no subject", () => {
    const parsed = parseNotificationEvent(offerPublished());
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.envelope.subjectCanonicalId).toBeNull();
      expect(parsed.definition.subject).toBe("merchant");
      // Set for every voucher_offer.* event so availability and price changes
      // can be ordered.
      expect(parsed.envelope.aggregateVersion).toBe(4);
    }
  });

  it("requires a subject on a member-scoped event and forbids one otherwise", () => {
    expect(failureFields(milesCredited({ subjectCanonicalId: null }))).toContain("subjectCanonicalId");
    // Accepting a subject on an offer event would let the producer pick Hub's
    // recipient for it, which §4 forbids outright.
    expect(failureFields(offerPublished({ subjectCanonicalId: CANONICAL }))).toContain(
      "subjectCanonicalId",
    );
  });

  it("accepts an opaque event id but not an arbitrary string", () => {
    expect(parseNotificationEvent(milesCredited({ eventId: PURCHASE })).ok).toBe(true);
    expect(parseNotificationEvent(milesCredited({ eventId: "purchase-event:x.1_2-3" })).ok).toBe(true);
    expect(failureFields(milesCredited({ eventId: "has spaces" }))).toContain("eventId");
    expect(failureFields(milesCredited({ eventId: "" }))).toContain("eventId");
    expect(failureFields(milesCredited({ eventId: `a${"b".repeat(160)}` }))).toContain("eventId");
  });

  it("pins producer, schema version and aggregate type per type", () => {
    expect(failureFields(milesCredited({ producer: "merchant-dashboard" }))).toContain("producer");
    expect(failureFields(milesCredited({ schemaVersion: 2 }))).toContain("schemaVersion");
    expect(failureFields(milesCredited({ aggregateType: "voucher_offer" }))).toContain("aggregateType");
  });

  it("reports every failure at once rather than the first", () => {
    // One 400 should tell the producer everything wrong with the event
    // instead of making it guess through a series of retries.
    const fields = failureFields(
      milesCredited({ merchantId: "nope", correlationId: "nope", aggregateId: "nope" }),
    );
    expect(fields).toEqual(expect.arrayContaining(["merchantId", "correlationId", "aggregateId"]));
  });

  it("rejects an unknown field inside data", () => {
    // An unexpected field means the two registries have diverged; accepting
    // it would store a payload Hub does not understand.
    const fields = failureFields(
      milesCredited({ data: { ...milesCredited().data, campaignId: "x" } }),
    );
    expect(fields).toContain("data.campaignId");
  });
});

describe("per-type data schemas", () => {
  it("miles.credited", () => {
    expect(failureFields(milesCredited({ data: { ...milesCredited().data, milesCredited: 0 } })))
      .toContain("data.milesCredited");
    expect(failureFields(milesCredited({ data: { ...milesCredited().data, milesCredited: 1.5 } })))
      .toContain("data.milesCredited");
    expect(failureFields(milesCredited({ data: { ...milesCredited().data, source: "self_report" } })))
      .toContain("data.source");
    // Absent means "not established", never "online".
    const withoutChannel = { ...milesCredited().data } as Record<string, unknown>;
    delete withoutChannel.channel;
    expect(parseNotificationEvent(milesCredited({ data: withoutChannel })).ok).toBe(true);
    expect(failureFields(milesCredited({ data: { ...milesCredited().data, channel: "unknown" } })))
      .toContain("data.channel");
  });

  it("miles.reversed", () => {
    const base = {
      eventId: `refund:44444444-4444-4444-8444-444444444444`,
      eventType: "miles.reversed",
      schemaVersion: 1,
      occurredAt: "2026-11-23T09:00:00.000Z",
      producer: NOTIFICATION_EVENT_PRODUCER,
      aggregateType: "purchase_event",
      aggregateId: PURCHASE,
      aggregateVersion: null,
      subjectCanonicalId: CANONICAL,
      merchantId: MERCHANT,
      correlationId: CORRELATION,
      data: {
        purchaseEventId: PURCHASE,
        purchaseRefundId: "44444444-4444-4444-8444-444444444444",
        milesReversed: 60,
        // 0 means fully reversed, so non-negative rather than positive.
        netMilesAwarded: 0,
        fullyRefunded: true,
        merchantName: "Baseline Cafe",
      },
    };
    expect(parseNotificationEvent(base).ok).toBe(true);
    expect(failureFields({ ...base, data: { ...base.data, netMilesAwarded: -1 } }))
      .toContain("data.netMilesAwarded");
    expect(failureFields({ ...base, data: { ...base.data, fullyRefunded: "yes" } }))
      .toContain("data.fullyRefunded");
  });

  it("voucher.qualification_unlocked", () => {
    const base = {
      eventId: `qualification:${OFFER}:3`,
      eventType: "voucher.qualification_unlocked",
      schemaVersion: 1,
      occurredAt: "2026-11-23T09:00:00.000Z",
      producer: NOTIFICATION_EVENT_PRODUCER,
      aggregateType: "voucher_offer",
      aggregateId: OFFER,
      aggregateVersion: 2,
      subjectCanonicalId: CANONICAL,
      merchantId: MERCHANT,
      correlationId: CORRELATION,
      data: {
        offerId: OFFER,
        qualificationRevision: 3,
        ruleSetId: "55555555-5555-4555-8555-555555555555",
        ruleSetVersion: 1,
      },
    };
    expect(parseNotificationEvent(base).ok).toBe(true);
    // A revision of 0 would make a replay indistinguishable from a genuine
    // re-unlock.
    expect(failureFields({ ...base, data: { ...base.data, qualificationRevision: 0 } }))
      .toContain("data.qualificationRevision");
  });

  it("voucher_offer.published", () => {
    // A free offer prices at 0, so milesPrice is non-negative.
    expect(parseNotificationEvent(offerPublished({
      data: { ...offerPublished().data, acquisitionMode: "free", milesPrice: 0 },
    })).ok).toBe(true);
    expect(parseNotificationEvent(offerPublished({
      data: { ...offerPublished().data, endsAt: "2026-12-01T00:00:00.000Z" },
    })).ok).toBe(true);
    expect(failureFields(offerPublished({ data: { ...offerPublished().data, endsAt: "soon" } })))
      .toContain("data.endsAt");
    expect(failureFields(offerPublished({ data: { ...offerPublished().data, accessPolicy: "secret" } })))
      .toContain("data.accessPolicy");
    // Merchant text reaches a member-facing template, so control characters
    // and unbounded length are refused here (§9).
    expect(failureFields(offerPublished({ data: { ...offerPublished().data, title: "a\u0000b" } })))
      .toContain("data.title");
    expect(failureFields(offerPublished({ data: { ...offerPublished().data, title: "x".repeat(201) } })))
      .toContain("data.title");
  });

  it("voucher_offer.availability_changed accepts all six reasons", () => {
    for (const reason of [
      "unpublished", "republished", "cap_exhausted",
      "cap_restored", "window_closed", "window_opened",
    ]) {
      const parsed = parseNotificationEvent(offerPublished({
        eventId: `offer-availability:${OFFER}:7`,
        eventType: "voucher_offer.availability_changed",
        data: { offerId: OFFER, available: reason.endsWith("opened"), reason },
      }));
      expect(parsed.ok, reason).toBe(true);
    }
    expect(failureFields(offerPublished({
      eventType: "voucher_offer.availability_changed",
      data: { offerId: OFFER, available: true, reason: "because" },
    }))).toContain("data.reason");
  });

  it("voucher_offer.price_changed", () => {
    expect(parseNotificationEvent(offerPublished({
      eventType: "voucher_offer.price_changed",
      data: { offerId: OFFER, milesPrice: 100, previousMilesPrice: 120 },
    })).ok).toBe(true);
    expect(failureFields(offerPublished({
      eventType: "voucher_offer.price_changed",
      data: { offerId: OFFER, milesPrice: -1, previousMilesPrice: 120 },
    }))).toContain("data.milesPrice");
  });
});

describe("Miles dedupe key", () => {
  it("is the key reconciliation already writes", () => {
    // verifiedEarningReconciliation.ts has written `purchase-event:<id>`
    // since 28 Sep; produceMilesEarnedNotification prefixes it with
    // `notif:miles-earned:`. The bearer path, the signed path and
    // reconciliation therefore collapse onto one notification_outbox row.
    expect(milesCreditEventKey(PURCHASE)).toBe(`purchase-event:${PURCHASE}`);
  });
});

/**
 * Parity with the producer. Skipped rather than failed when the sibling
 * checkout is absent, so this suite still runs in a bare clone — but on a
 * machine with both repos (CI and every developer here) the drift is caught.
 */
describe("parity with Akiba-Platform's schema", () => {
  const PLATFORM_SCHEMA = resolve(
    process.cwd(),
    "../../../Akiba-Platform/packages/shared/schemas/notificationEvent.ts",
  );
  const available = existsSync(PLATFORM_SCHEMA);
  const source = available ? readFileSync(PLATFORM_SCHEMA, "utf8") : "";

  it.runIf(available)("agrees on the producer, path and body ceiling", () => {
    expect(source).toContain(`export const NOTIFICATION_EVENT_PRODUCER = '${NOTIFICATION_EVENT_PRODUCER}'`);
    expect(source).toContain(`export const NOTIFICATION_EVENT_PATH = '${NOTIFICATION_EVENT_PATH}'`);
    expect(source).toContain(`MAX_NOTIFICATION_EVENT_BODY_BYTES = ${MAX_NOTIFICATION_EVENT_BODY_BYTES / 1024} * 1024`);
  });

  it.runIf(available)("agrees on the event type list and its order", () => {
    const block = source.match(/NOTIFICATION_EVENT_TYPES = \[([\s\S]*?)\] as const/);
    expect(block).not.toBeNull();
    const theirs = [...block![1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(theirs).toEqual([...NOTIFICATION_EVENT_TYPES]);
  });

  it.runIf(available)("agrees on each type's data field order", () => {
    // Key order inside `data` is what the fixed vector's digest is taken
    // over. A validator change on either side that reordered these fields
    // would silently change every signature.
    const schemaFor: Record<string, string> = {
      "miles.credited": "MilesCreditedData",
      "miles.reversed": "MilesReversedData",
      "voucher.qualification_unlocked": "QualificationUnlockedData",
      "voucher_offer.published": "OfferPublishedData",
      "voucher_offer.availability_changed": "OfferAvailabilityChangedData",
      "voucher_offer.price_changed": "OfferPriceChangedData",
    };

    for (const [eventType, definition] of Object.entries(NOTIFICATION_EVENT_CONTRACT)) {
      const name = definition.aggregateType === "commerce_order" ? "CommerceDeadlineData" : schemaFor[eventType];
      const body = source.match(new RegExp(`const ${name} = z\\.object\\(\\{([\\s\\S]*?)\\n\\}\\)(?:\\.strict\\(\\))?;`));
      expect(body, `${name} not found in Platform's schema`).not.toBeNull();
      // Field names at the object's own indentation level; nested lines in
      // zod chains and comments are indented further or start with a symbol.
      const theirs = [...body![1].matchAll(/^ {2}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]);
      expect(theirs, eventType).toEqual([...definition.dataFields]);
    }
  });

  it.runIf(available)("agrees on which types are member-scoped", () => {
    for (const [eventType, definition] of Object.entries(NOTIFICATION_EVENT_CONTRACT)) {
      const entry = source.match(
        new RegExp(`'${eventType.replace(".", "\\.")}': \\{([\\s\\S]*?)\\n  \\},`),
      );
      expect(entry, eventType).not.toBeNull();
      expect(entry![1], eventType).toContain(`subject: '${definition.subject}'`);
      expect(entry![1], eventType).toContain(`aggregateType: '${definition.aggregateType}'`);
      expect(entry![1], eventType).toContain(`schemaVersion: ${definition.schemaVersion}`);
    }
  });
});
