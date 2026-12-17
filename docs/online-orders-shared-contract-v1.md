# Online Orders shared contract version 1

Status: Phase 0 implementation baseline, 2 December 2026. Proposed implementation defaults are identified below; they may be revised during build/test with a versioned change. Business authority: [BDR-009](BDR-009-direct-buyer-to-merchant-orders.md). This contract specifies new functionality; it does not claim the endpoints or RPCs are deployed.

## Identifiers and storage boundary

| Field | Authoritative mapping |
|---|---|
| buyerUserId | Verified Supabase user ID, `auth.users.id`; Hub `requireActor(request)` for bearer or cookie auth |
| buyerCanonicalId | `hub_user_canonicals.canonical_id` for that buyer; verify against trusted `identity_links`, never supplied as authorization by client |
| merchantId | `partners.id`; merchant session resolves active `partner_users(user_id,partner_id,status)` membership |
| locationId | Nullable `merchant_locations.id`, owned by the same partner and active. Required for physical pickup; nullable for online delivery-only merchants |
| merchantActorId | Verified Supabase user ID; distinct from partner ID even when initial owner provisioning happens to use the same UUID |
| adminActorId | Actual active MiniMiles `admin_users.id`; commerce decisions require role `super_admin` and a real session |
| orderId | New `commerce_orders.id` UUID; public reference is display-only and grants no access |

Existing membership is partner-wide. Pilot owner/admin order privileges cover the partner's locations; do not imply branch-restricted staff access exists today. Any later branch delegation requires an explicit grant table and scoped adapter. Identity merges must keep buyerUserId ownership intact and resolve the current canonical before award/reversal; no automatic use of stale canonical links.

Create `commerce_products` and `commerce_orders` plus related tables in Platform. Existing `merchant_products` requires `price_cusd`, is read by voucher/media APIs, and still has writers; do not silently relabel it as a KES catalogue. New product IDs are distinct and must not be passed to existing voucher `linked_product_id` fields. First import is explicit draft creation, never automatic conversion of old stablecoin prices. Add a product-scope mapping when supporting product-specific online vouchers. Reuse merchant identity, private media storage infrastructure and authoritative reward/voucher ledgers through adapters; leave retired commerce routes and historical transactions intact.

## HTTP contract

Buyer/Hub base: `/api/v1/commerce`. Merchant base on dashboard-merchant: `/api/merchant/commerce`. Admin base on MiniMiles admin host: `/api/admin/commerce`. Commands are `POST /orders/{id}/commands/{command}` on the relevant base. Creation is `POST /orders` for buyer requests, `POST /quotes` for merchant-created quotes. Product writes use merchant `/products`; import endpoints are `/imports`, `/imports/{id}`, `/imports/{id}/commit`. Reads use `/orders`, `/orders/{id}`, `/shops/{merchantId}`, `/products/{id}`; admin follow-up uses `/incidents` and `/incidents/{id}`. Buyer PIN uses `GET /orders/{id}/handover-pin` only.

Mutations require `Idempotency-Key` (UUID) and JSON body `{schemaVersion:1,expectedVersion:<integer>,...payload}`. New aggregate creation uses expectedVersion 0. Generated quotes start at revision 1; merchant counterproposals increment revision and `merchantRevisionCount`, whose maximum is 2. A saved draft edit does not consume the limit until sent. Buyer acceptance carries `quoteRevision`. Do not conflate quote revision with aggregate version.

An authenticated buyer can create a one-time code with `POST /quote-code`. The code expires after 30 minutes, and generating a replacement invalidates the previous unused code. Merchant quote creation resolves the buyer from the code and consumes it in the same transaction as the quote and any stock hold. The code is absent from order views and notifications. `GET /orders/active` returns one actionable order for the authenticated buyer, or `null`. `GET /orders/{id}/quote-vouchers` returns voucher options for an open merchant-created quote owned by that buyer.

All timestamps are UTC RFC3339 instants; durations below are elapsed time. KES amounts use nonnegative integer minor units, never floats or currency strings. IDs are UUIDs; bounded reason/evidence text is plain text. Quantities are positive integers. Reject unknown mutation fields. Standard proposed bounds: 50 lines, quantity 1–99 per line, reason 1–1000 characters, address 1–1000 characters, evidence references at most 10 per submission. Never accept arbitrary attachment URLs.

Success: `{schemaVersion:1,order:<OrderView>,eventIds:[<stable IDs>],idempotent:<boolean>}`. Event IDs may be empty only for an exact replay of a command that originally created none. Creation returns 201, normal mutation/replay 200. Failure: `{schemaVersion:1,error:{code,message,retryable},currentVersion?:<integer>}`. Authorized stale clients may receive a sanitized current quote/order, never another participant's data. Persist an actor/command/key-scoped normalized request hash and canonical result in the same transaction as effects. Check replay before stale-version rejection, so a successful command can be retried after later changes. A changed payload under the same key is a conflict.

| Command | Payload beyond common fields | Authorized caller and guard |
|---|---|---|
| create_request | merchantId, locationId?, items[{productId,variantId?,quantity}], fulfilment{method,address?,instructions?}, payment{timing,instrument}, voucherId?, quoteFingerprint? | Buyer; snapshot server prices; selected fulfilment common to all lines; payment cash only at handover. Native checkout includes the reviewed fingerprint. A changed price, fee, or discount returns `CHECKOUT_CHANGED` and rolls back the request. |
| create_account_bound_quote | buyerCode, locationId?, items with expectedPriceMinor, expectedDeliveryMinor, fulfilment, payment, dispatchDueAt or readyDueAt, collectionHours? | Merchant owner/admin; buyer ID is resolved server-side from an authenticated buyer's code; changed item prices or delivery fees roll back the quote |
| accept_request | quoteRevision, dispatchDueAt or readyDueAt, collectionHours? | Merchant owner/admin; accept the current items, fee, fulfilment method and payment choice |
| revise_quote | baseQuoteRevision, changes{items?,deliveryMinor?,dispatchDueAt?,readyDueAt?,collectionHours?}, reason | Merchant owner/admin; at most 2 sent revisions, before payment claim/submission; stock all-or-none. The promised fulfilment time must be after the buyer’s two-hour review window. |
| accept_quote | quoteRevision, voucherId?, expectedVoucherDiscountMinor? | Bound buyer; two-hour deadline and latest terms; reserve the selected merchant-funded voucher on acceptance and reject a changed discount |
| decline_quote | quoteRevision, reason? | Bound buyer; safe unpaid closure only |
| reject_request | reason | Merchant owner/admin; no paid closure |
| submit_reference | quoteRevision, reference | Buyer; trim/uppercase, proposed 10 ASCII alphanumerics pending real receipt validation; one correction; no browser claim of verified payment |
| report_payment_sent | reason, evidenceIds? | Buyer; durable claim pauses ordinary unpaid expiry |
| review_payment | submissionId, decision: acknowledge or reject, confirmedMinor for acknowledgement, reason for rejection | Merchant owner/admin; compare the code and amount against merchant records; acknowledgement amount must match the agreed total |
| acknowledge_cash | collectedMinor | Merchant owner/admin; at-handover instrument; exact agreed total; no synthetic reference |
| dispatch | note? | Merchant owner/admin; delivery, agreed terms, prepaid acknowledged; new dispatch cannot occur with blocking issue |
| mark_pickup_ready | note? | Merchant owner/admin; pickup, agreed terms, prepaid acknowledged; issue blocks new readiness |
| confirm_receipt | empty | Buyer after dispatch/readiness; records receipt timestamp, cannot independently acknowledge cash |
| redeem_pin | pin: four-digit string | Merchant owner/admin initially; later explicitly order-scoped delegate; rate-limited and single-use |
| cancel | reason? | Buyer before payment submission/report/acknowledgement or dispatch; merchant unpaid closure through guarded cancellation only |
| request_cancellation | reason, evidenceIds? | Either participant when direct cancellation unavailable; opens/links issue |
| propose_extension | deadlineType, proposedDueAt, reason | Merchant owner/admin; no silent clock reset |
| accept_extension | extensionId | Buyer; version check; update deadline only after approval |
| open_issue | type: payment/non_delivery/item_problem/cancellation/refund_not_received/other, reason, evidenceIds? | Either participant, scoped post-receipt refund rules; immediate admin notification |
| respond_issue | issueId, message, evidenceIds? | Participant on case |
| record_refund | issueId, reference, refundedMinor, sentAt | Merchant owner/admin; agreed whole merchandise amount; report only |
| confirm_refund | issueId, refundReportId | Buyer; or reviewer uses decide_appeal with evidence; restores/reconciles once |
| contest_refund | issueId, refundReportId, reason | Buyer; remains open |
| decide_appeal | issueId, outcome, reason, evidenceIds, accountingOutcome | Actual active Super Admin; allowed outcomes below |
| restrict_ordering / restore_ordering | subjectType: buyer/merchant, subjectId, issueId, reason | Actual active Super Admin; existing resolution access retained |

Catalogue commands use the same request metadata and owner/admin gates: create/edit draft, finalize uploaded media, publish/unpublish, adjust stock with reason, stage/correct/commit import, publish validated drafts. Published products require KES price, image, title, valid stock/made-to-order settings and at least one fulfilment method. Deletion is archival when referenced by an order. Imported files never execute formulas/macros or publish directly.

## Permissions and trusted adapters

| Capability | Buyer | Owner/admin merchant | Other merchant roles | Support/ops admin | Super Admin |
|---|---|---|---|---|---|
| Read order | Own | Own partner | Denied initially | Assigned operational scope | Authorized global scope |
| Submit payment/receipt/problem | Own allowed action | Merchant actions only | Denied initially | Intake and follow-up only | Audited case action |
| Products, accept/revise, payment acknowledgement, fulfilment | No | Own partner | Denied initially | No | No merchant impersonation; case decisions only |
| Assign/contact/note follow-up | No | Own responses | No | Yes, explicitly granted | Yes |
| Appeal, reward adjustment, restrict/restore | No | No | No | No | Yes, real active account only |

Buyer and merchant Platform command adapters must verify the actual Supabase JWT and resource ownership; shared service credentials alone do not prove participant identity. MiniMiles admin uses iron-session and Platform's `internal_admin_users` is a different identity source. Therefore add a dedicated authenticated server-to-server commerce admin gateway: per-attempt HMAC with separate `COMMERCE_ADMIN_KEYS`, timestamp, request ID, method/path and raw-body digest. Body includes the verified `adminActorId`; Platform re-reads active `admin_users.role='super_admin'` in the shared database. Reject synthetic/open-access sessions before signing; do not accept a supplied role, email match, partner API key or notification signing key as authority. Audit actual admin ID plus gateway request ID. Register/replay-protect requests for five minutes. This gateway is new Phase 1 functionality, not an existing capability.

## Facts states and invariants

Agreement: requested, awaiting_buyer, agreed, rejected, expired, cancelled. Payment review: not_submitted, submitted, needs_correction, acknowledged, issue_review. Fulfilment: not_started, preparing, dispatched, ready_for_pickup, handed_over. Issue: none, open, resolved, closed_unresolved. Refund: none, agreed, reported_sent, confirmed, contested. Reward: estimated, committed, held, pending_credit, credited, reversed, ineligible. Use `committed`, not a hard Miles-budget hold: ordinary paid allowance exhaustion is billable overage.

OrderView includes IDs and public reference, aggregateVersion, quoteRevision and acceptedQuoteRevision, independent states, fulfilment/payment choices, immutable accepted items and amounts, deadlines, receiptConfirmedAt, completedAt, completionMethod, merchantRevisionCount, issue summary, reward{estimatedMiles,creditedMiles,status}, allowedActions, nextAction, timeline and policyVersion. Role-specific projections redact contacts, evidence and references; PIN is absent. Amounts include subtotalMinor, discountMinor, merchandisePaidMinor, deliveryMinor, totalMinor and refundableMinor. Receipt confirms physical handover; timeout completion never sets receiptConfirmedAt.

Completion requires agreed terms, acknowledged payment, no blocking issue and either handover or eligible delivery timeout. Payment acknowledgement redeems the voucher but never issues completion Miles. Cash completion has the same reward lifecycle as M-Pesa. Any existing redemption helper that awards immediately must not be called as the online acknowledgement implementation.

The order view includes the selected pickup branch name and its current address when available. The buyer can reveal the four-digit PIN through the authenticated handover endpoint after dispatch or pickup readiness. Five incorrect PIN attempts lock PIN use. The buyer can still confirm receipt in their app. Confirmation consumes the handover credential once. Delivery timeout closes both confirmation routes and leaves the receipt timestamp unset. Buyers can report non-delivery after timeout through the existing issue workflow.

## Clocks and operational defaults

Orders awaiting a buyer’s response include the immediately previous quote, with totals and line items for comparison. The current quote includes the merchant’s reason and promised time. The buyer and merchant can read the merchant’s rejection reason. Previous quotes omit payment destinations.

An agreed M-Pesa order uses the merchant destination captured in its quote. Merchant owners and admins can configure a Buy Goods Till or a PayBill and account for future requests. The buyer’s payment history has the last four characters of submitted codes and the merchant’s review decision and reason. Merchant reviewers see the full code for their own order. A missing-code payment report opens follow-up, and a second rejected code immediately opens an issue for Ops. A zero-total order covered by a voucher can proceed without a transaction code.

Confirmed durations: request response 30 minutes; revised quote response 2 hours; prepaid payment 2 hours from final agreement; payment review 30 minutes from each submission/claim; delivery timeout 72 hours from dispatch; merchandise issue window 168 hours from confirmed receipt. At exact deadline, expiry/overdue guards apply (`now >= dueAt`); eligibility to open a new receipt-based refund case uses `now < refundRequestDueAt`. Cases already open continue. Store the policy version per order.

Implementation defaults for testing: request/payment merchant reminders at 10/20 minutes, request backup at 25, admin incident at 30, additional payment reminder at 45 and support lead escalation at 60. Response breach expires an unanswered safely unpaid request. Payment breach never closes a possibly paid order. Scheduler runs every minute; deadline enforcement uses database time, not scheduler punctuality. Incident and outbox intent commit together with expiry/overdue state; at most one per order/trigger/deadline version.

Merchants must supply dispatch/ready deadlines, rather than accepting an unbounded default. Pickup collection default is 48 hours after readiness, previewed as a duration in the accepted quote and converted to a dueAt on readiness; merchant may propose another duration before buyer agreement. Remind at 24 hours after ready and shortly before collection due. Prepaid pickup expiry opens follow-up, never forfeits funds. Made-to-order lead time is part of the quote. Extensions require buyer approval and record old/new deadlines; existing breach history is retained.

Buyer alerts are sent at dispatch, pickup readiness, and when the fulfilment or collection deadline is missed. The final pickup reminder enters the queue in the last two hours, after at least 30 minutes of readiness, to avoid an immediate second alert on a short window. Reminder jobs deduplicate by order, collection deadline, and reminder type. The buyer alert worker rechecks the current state and deadline before push. Missed fulfilment and collection deadlines reach the merchant and Akiba Ops inboxes with the incident linked. Merchant device push uses the existing registered-device channel. A safely unpaid pickup can expire and release its holds, while acknowledged or possibly paid orders stay open for follow-up.

An extension proposal records the current deadline, the later proposed time and the merchant’s reason. The buyer gets an order alert and can accept the current proposal while its stage and deadline still match. Replacing a proposal supersedes the previous one, including its queued push. Cancellation closes a safely unpaid order before dispatch or handover and releases its holds. A cancellation request on a paid, possibly paid or dispatched order opens an Akiba case before handover and preserves payment and refund state for review. Merchants can request cancellation through the same case workflow. A confirmed handover uses the separate issue and refund path.

For timeout-completed deliveries with no confirmed receipt, do not invent a seven-day receipt clock: report non-delivery through a case; Super Admin resolves evidence. Later merchant-only refunds do not grant ordinary support a policy override; keep private history and require Super Admin evidence-backed accounting reconciliation if requested. These handling rules are explicit implementation defaults, subject to pilot review.

After the confirmed-receipt window closes, any new refund case is blocked, including differently labelled reports. An open case may continue. Merchant refund reporting requires the exact merchandise amount, a reference and a sent time. Buyers see the reference suffix. A dispute preserves the report and its case, and it creates an admin follow-up incident for that report. Super Admin decision reasons entered on the case screen are visible to both participants.

## Accounting keys and adapters

| Effect | Stable key and timing |
|---|---|
| Voucher hold | `commerce:{orderId}:voucher:{voucherId}:hold`; request or account-bound quote acceptance; one active hold per voucher across online and in-store writers |
| Voucher redemption | `commerce:{orderId}:voucher:redeem`; payment acknowledgement |
| Voucher release | `commerce:{orderId}:voucher:release`; safe unused closure |
| Voucher restoration | `commerce:{orderId}:voucher:restore`; confirmed merchandise refund, original expiry or seven days if expired |
| Purchase/reward | external purchase ID `commerce:{orderId}` and idempotency `commerce:{orderId}:award`; eligible completion only |
| Reward reversal | external refund ID/idempotency `commerce:{orderId}:refund`; confirmed merchandise refund only |
| Usage overage | In same once-only award transaction via existing quota machinery; link purchase_event and subscription usage record, never call quota separately on retry |
| Follow-up incident | `commerce:{orderId}:{trigger}:{deadlineVersion or issueId}` |

Miles eligible spend is merchandise cash amount after voucher discount, excluding delivery. Snapshot effective platform rate/rule at agreement for estimate and commitment; completion adapter must honor that snapshot rather than silently recalculate at a changed rate. Do not use purchase amount including delivery or a retained delivery fee will leave residual Miles after merchandise refund. Zero eligible merchandise spend yields zero Miles with an explicit no-award result, while valid voucher and fulfilment effects still work. Existing reward RPC requires positive amount; add a guarded zero-spend branch instead of calling it with zero.

Reversal appends an actual reversal debit, which may make net off-chain Miles negative. Future credits naturally reduce the deficit. Show spendable balance floored at zero with outstanding adjustment separately; never floor the authoritative ledger, add a second reversal, or charge buyer money. Preserve original receipts. Do not debit on-chain assets; existing off-chain reversal and partner buckets remain authoritative. Existing spending/hold consumers must continue to reject spends against a deficit.

Billing default: admit new pilot orders only for active/past_due paid subscription entitlement; do not bypass a trial's no-overage rule. Trials may browse and must upgrade before joining the direct-order pilot. Suspension blocks new commitments. If suspension happens after agreement, retain promised reward as pending entitlement review, notify admin and resolve through reactivation or explicit Super Admin decision; never silently label it ineligible or bypass the billing gate. Overage after included allowance exhaustion continues normally for eligible paid subscriptions. This contingency does not change the confirmed included-shortage overage policy; test it before launch.

Usage period is the successful award transaction's period under existing billing logic. Preserve original period in reversals and create later-period credit adjustments using current reversal semantics rather than rewriting issued invoices. Confirm in fixtures that duplicate award/reversal never consumes/refunds quota twice. Voucher restoration must not silently issue extra claim capacity or funding; it is linked reinstatement under the original merchant restrictions.

## Notification envelope and delivery

Extend the existing signed Platform-to-Hub envelope, not a competing transport. Keep `/api/internal/notification-events` and its existing raw-body HMAC contract. Add `aggregateType='commerce_order'` to both validators/SQL constraints before enabling producers. Base envelope:

```json
{
  "eventId": "commerce:11111111-1111-4111-8111-111111111111:7:payment_review_overdue",
  "eventType": "commerce.payment_review_overdue",
  "schemaVersion": 1,
  "occurredAt": "2026-12-02T08:30:00.000Z",
  "producer": "akiba-platform",
  "aggregateType": "commerce_order",
  "aggregateId": "11111111-1111-4111-8111-111111111111",
  "aggregateVersion": 7,
  "subjectCanonicalId": "22222222-2222-4222-8222-222222222222",
  "merchantId": "33333333-3333-4333-8333-333333333333",
  "correlationId": "44444444-4444-4444-8444-444444444444",
  "data": {"orderReference":"AK-7F3K","deadlineVersion":1,"dueAt":"2026-12-02T08:30:00.000Z"}
}
```

All commerce order events carry a subjectCanonicalId for ownership validation; buyerUserId is resolved from trusted links and the order itself, not blindly trusted event metadata. Admin/merchant recipients resolve separately from authorized accounts. The body is bounded by existing 16 KiB transport and 8 KiB data limits. Aggregate version is a positive integer. All per-type data objects reject unknown fields; raw participant text belongs behind authenticated order queries rather than in event payloads.

| Exact eventType suffix after `commerce.` | Required data fields; optional fields in parentheses |
|---|---|
| request_created | orderReference |
| quote_revised, quote_agreed | orderReference, quoteRevision |
| request_closed | orderReference, reasonCode |
| payment_submitted, payment_claimed | orderReference, reviewDueAt, submissionSequence |
| payment_reviewed | orderReference, decision: acknowledged/needs_correction/issue_review |
| merchant_response_overdue, payment_review_overdue | orderReference, deadlineVersion, dueAt |
| dispatch, mark_pickup_ready | orderReference, deadlineVersion, dueAt (dispatch time or collection deadline, respectively) |
| fulfilment_overdue, pickup_collection_reminder, pickup_collection_due_soon, pickup_collection_overdue | orderReference, deadlineVersion, dueAt |
| handover_recorded | orderReference, method: pin/buyer_received |
| completion_due | orderReference, dueAt |
| order_completed | orderReference, method: pin/buyer_received/delivery_timeout |
| issue_opened, issue_updated | orderReference, issueId |
| refund_reported, refund_confirmed | orderReference, issueId, refundReportId, merchandiseRefundMinor |
| appeal_decided | orderReference, issueId, outcome |
| extension_proposed, extension_accepted | orderReference, extensionId, dueAt |

Positive sequence/revision/deadlineVersion fields; UUID IDs; reasonCode/outcome bounded enums defined by the domain. Appeal outcomes: proceed, cancellation_unpaid, cancellation_refund_pending, refund_confirmed, resolved_no_refund, closed_unresolved. Accounting outcome is explicit: hold/release_if_eligible/reverse/no_award plus restoreVoucher boolean; invalid combinations are rejected. A reported refund cannot select refund_confirmed without receipt evidence/authorized review.

Use existing `miles.credited` and `miles.reversed` producers for actual ledger receipts, adding online order linkage as a versioned compatible field if needed. Do not create parallel `commerce.reward_credited` pushes and duplicate the existing Miles receipt. Order completion can show pending credit until that receipt lands. Merchant/admin transports have separate durable jobs and recipient scope; extending member ingestion does not make merchant push magically available.

## Failure semantics

400: invalid payload/reference shape or unsupported schema. 401: no valid actor. 403: forbidden capability/real Super Admin required. 404: unknown or non-owned resource. 409: STALE_VERSION, QUOTE_EXPIRED, REVISION_LIMIT_REACHED, STOCK_CONFLICT, VOUCHER_INELIGIBLE, REFERENCE_ALREADY_USED, IDEMPOTENCY_CONFLICT, PAYMENT_REVIEW_REQUIRED, ACTION_NOT_ALLOWED. 429: PIN/action limits. 503: transient auth/storage/worker dependency failure; never return success after a failed durable write. No external provider error changes an acknowledged payment into unpaid.

## Acceptance fixtures

1. Prepaid delivery: 160000 merchandise + 25000 delivery − 15000 voucher = 170000 due; redeem at payment acknowledgement, award on 145000 merchandise basis at completion, refund 145000 not 170000, restore once and reverse all order Miles.
2. Cash pickup: hold voucher, acknowledge actual agreed cash, handover independently, complete once and use paid subscription overage when allowance is exhausted.
3. M-Pesa pickup: handover first shows waiting for payment confirmation; second rejected reference opens issue/admin follow-up; no Miles yet.
4. Last-unit race: one merchant acceptance wins; losing request has no partial holds. A revision cannot claim unavailable substitute stock.
5. Thirty-minute race: valid submission/report before expiry prevents unpaid closure; overdue event suppresses itself if review completed under lock.
6. Two quote revisions: third sent revision fails; a stale buyer acceptance fails; an exact prior successful retry still returns its original response.
7. Refund replay after Miles spent: one reversal, net negative ledger, future credit offsets deficit; no second overage reversal or voucher restoration.
8. Open issue races delivery timeout: cannot auto-complete or release reward; receipt window does not close an already-open case.
9. Worker dies after commit: leased retries recover durable effects without duplicate notifications, accounting or incident creation.
10. Wrong buyer/partner/location, viewer/developer merchant, finance-only admin and synthetic Super Admin are denied; account-bound quote links do not authorize their holder.

These are Phase 1 acceptance fixtures, not assertions that an unbuilt lifecycle already passes. Existing foundation test evidence is recorded in the Phase 0 verification report.

## Shared notification RPC compatibility requirement

The read-only deployed schema inventory exposes Platform notification claiming, while Hub migration 130 is not exposed. A local signature-only coexistence probe confirmed that adding Hub's defaulted `claim_notification_event_jobs(integer,text,interval)` beside Platform's `claim_notification_event_jobs(text,integer)` makes Platform's two-named-argument call ambiguous. Before deploying Hub ingest, use distinct Hub names `claim_hub_notification_event_jobs` and `complete_hub_notification_event_job` in the Hub migration, worker and tests; preserve the Platform outbox functions unchanged. Add a combined-schema test that executes both paths by named arguments. Do not ship migration 130 as currently named without this fix. This is a Phase 1 prerequisite found by Phase 0, not proof that live delivery already works.

### Discovery and staged catalogue imports

Authenticated buyer `GET /api/v1/commerce/products` accepts `q` (up to 80 characters), `method` (all, pickup or delivery), `category` (up to 48 characters), UUID `cursor` and `limit` (1–40, default 20). The response contains schemaVersion 1, products, total, categories and nextCursor. Each product carries id, merchantId, merchantSlug, merchantName, name, priceMinor, version, category, delivery, pickup and estimatedMiles. Covers use the existing product photo endpoint. Keep filters fixed while traversing a cursor and reset the cursor when a filter changes.

Merchant `POST /api/merchant/commerce/imports` accepts the raw file and a URI-encoded `X-File-Name` header. GET on that collection lists recent batches. GET on `/imports/{id}` returns the batch version and rows with line, cells, errors and any created product. POST to the job's `correct` endpoint with version, line and eight cells. POST to `commit` with version and lines. POST to `publish` with products containing id and version. The server derives merchant and actor from the session. Normalized file contents identify a batch, row links make commit retries safe, and publication uses product versions. Reload the batch after an uncertain response.

## Catalogue options and photos · local extension for migration 210

- Merchant product saves accept optional `details.variants` and `details.photoIds` in the existing versioned multipart form. Omission preserves the corresponding collection. An explicit array replaces it in order. Empty arrays remove options or detach photos, subject to outstanding reservations and the cover requirement. Legacy single-cover uploads are retained in the gallery.
- Each option has `id` (stable UUID, generated if omitted), `label`, optional `sku`, integer `priceMinor` and integer `onHand`. The pilot allows 30 tracked options and one million combined units. Active labels are unique within a product and active variant SKUs are unique within a merchant, ignoring case. The merchant may set the entire listing out of stock.
- Shop and product reads add ordered `variants[{id,label,priceMinor,available}]` and `photo_ids`. Discovery adds `hasVariants`. The price is the lowest in-stock option price, falling back to the lowest option price if all are sold out. The public image path remains `GET /api/v1/commerce/products/{productId}/photo`. Optional `photoId` selects another currently attached image. No storage keys are exposed.
- Item identity is the pair `(productId, variantId)`. The variant is required for an option listing and omitted for simple products. Quotes preserve `variantId`, `variantLabel` and a human-readable combined name. Fingerprints distinguish options, even at the same amount. Voucher product eligibility uses the parent product. Promised prices and reward timing are unchanged.
- Merchant `GET /api/merchant/commerce/gallery` lists 24 items per page with optional `page`, `q` and `archived=1`. With `photoId` it streams a merchant-owned image. Same-origin multipart POST supports `add`, `rename`, `archive` and `restore`. Add takes a title and an uploaded JPEG, PNG or WebP up to 3 MiB, or a published business media ID. The service re-encodes the image to WebP. The gallery never hard-deletes shared files.
