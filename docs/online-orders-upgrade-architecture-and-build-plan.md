# Online Orders upgrade architecture and build plan

Status: Phase 0 baseline; shared contract v1 governs implementation detail\
Date: 1 December 2026\
Governing decision: [BDR-009](BDR-009-direct-buyer-to-merchant-orders.md)

Online Orders connects product discovery, merchant acceptance, direct payment, handover, and rewards through one account-bound order. Build the shared transactional lifecycle first, then ship buyer and merchant flows together behind merchant cohort flags. Every pilot must include cancellation, payment review, issue handling, and operational recovery.

The two supplied Stitch archives provide screen and interaction references. Their embedded design instructions and sample claims do not change the accepted business decision. This proposal preserves BDR-009; new choices below are proposals until incorporated into the shared contract. It does not modify that decision or deploy any functionality. Points where this plan departs from or adds to BDR-009 are collected under [Proposed BDR-009 amendments](#proposed-bdr-009-amendments) and must be recorded in the BDR before implementation.

## Scope and existing foundations

Launch supports one merchant per order, multiple items, delivery or pickup, prepaid M-Pesa or payment at handover, merchant-funded online vouchers, merchant-funded Miles, and whole-order issue/refund outcomes. Both buyer-created shop requests and merchant-created account-bound quotes enter the same lifecycle. Merchants fulfil orders and receive payments and send refunds directly. Akiba records acknowledgements and coordinates appeals. Payment initiation, escrow, courier tracking integrations, partial fulfilment, partial refunds, Akiba-funded welcome subsidies, and referral payouts are outside launch scope.

Repository evidence:

| Existing foundation | Consequence for this upgrade |
|---|---|
| `docs/BDR-009-direct-buyer-to-merchant-orders.md` | Accepted scope and repository ownership govern the implementation |
| `docs/online-merchant-orders-spec.md` | Earlier proposed flows are useful input; reconcile with BDR-009 and this contract before implementation |
| `supabase/migrations/032_order_lifecycle_backbone.sql` | Existing `merchant_transactions` lifecycle and guarded transitions serve older commerce; do not assume they implement the independent states needed here |
| `packages/hub-page/src/app/api/shop/orders/route.ts` | GET and POST delegate to `directCommerceRetired`; this is not an active API to simply re-enable. The same applies to `shop/orders/[id]/confirm`, `shop/orders/[id]/dispute`, `shop/orders/recover`, `shop/orders/recoverable` and `payments/mpesa/initiate`; none should be revived for this lifecycle |
| `packages/hub-page/docs/paid-order-recovery-spec.md` | Older provider-payment recovery remains a separate concern; never reinterpret confirmed legacy payments as unpaid direct orders |
| `supabase/migrations/044_internal_event_outbox.sql` | Durable event delivery pattern can be adapted, subject to the current notification contract |
| `packages/hub-page/docs/notification-system-technical-spec.md` | In-progress notification design separates Platform facts from Hub recipient selection and delivery; integrate rather than build a competing order sender |
| `supabase/migrations/130_notification_event_ingest.sql` | `notification_type_registry` already seeds legacy `order_*` and `refund_*` types (for example `refund_completed`) whose meaning assumes Akiba-executed payment or refund; direct orders need their own types |
| `Akiba-Platform/packages/dashboard-merchant` | Merchant dashboard has team membership, media upload/reorder, directory offerings and merchant notifications, but no orders or products surfaces; reuse its team roles and media handling rather than adding parallel ones |
| `supabase/migrations/` here and `Akiba-Platform/supabase/migrations/` | Both repositories already write migrations against the shared database; the canonical source for commerce migrations must be named, not assumed |
| `packages/akiba-app/src/contracts/` | Native API contracts belong here; add runtime-validated order contracts |

This review establishes local source behavior, not deployed schema or production readiness. Akiba-Platform and the merchant portal deployment must be inventoried in Phase 0. The merchant runtime is `Akiba-Platform/packages/dashboard-merchant`, the actively maintained merchant dashboard; the separate `akiba-merchant` repository is legacy voucher-redemption tooling. No MiniMiles package is a merchant dashboard. BDR-009 records this ownership in its 2026-12-01 amendment. Buyer-facing app, Hub API and admin work remain in MiniMiles.

## Architecture and ownership

Use a modular domain inside the existing API and Postgres architecture. No separate commerce microservice is needed for the pilot. Clients submit commands; the shared domain owns prices, permissions, deadlines, accounting, and state changes.

```mermaid
flowchart TD
    B[Buyer native app] --> H[Hub authenticated v1 APIs]
    M[Merchant dashboard] --> G[Merchant authenticated API adapter]
    A[Akiba admin dashboard] --> R[Restricted appeal API]
    H --> C[Platform guarded commerce commands]
    G --> C
    R --> C
    C --> D[(Shared Postgres orders and ledgers)]
    C --> O[(Transactional domain outbox)]
    W[Scheduled workers] --> C
    O --> N[Hub durable notification ingest]
    N --> I[Member inbox and push delivery]
    O --> Q[Merchant notification adapter]
    D --> V[Authorized queries and action projections]
    V --> H
    V --> G
    V --> R
```

| Owner | Responsibilities |
|---|---|
| Akiba-Platform | Shared schema/migrations; guarded transitions; inventory reservations; normalized reference registry; voucher and Miles accounting; expiry/completion jobs; audited appeal decisions; purchase-evidence classification |
| MiniMiles Hub | Buyer API facade under `/api/v1`; identity mapping; native contracts; discovery queries; authorized order projections; notification ingestion, member delivery and deep links |
| MiniMiles buyer app | Shop, cart, checkout, quote review, payment references, handover, issues, orders history and re-entry |
| Akiba-Platform `packages/dashboard-merchant` | Merchant Orders and Products destinations; product creation/edit/import, account-bound quotes, order queues, payment review, dispatch/pickup, PIN entry and issue follow-up; merchant API adapter under its existing authenticated `app/api/merchant` routes |
| MiniMiles admin UI | Intake, evidence, case assignment, reviewer decisions and accounting visibility using restricted shared commands |

Assign exactly one migration/function owner before implementation. If multiple repositories mirror migrations, document the canonical source and deployment procedure. Deploy compatible database support before dependent clients. Client-facing APIs must not expose service-role credentials or allow callers to choose their actor identity.

## Domain model

Recommended new aggregate: `commerce_orders`, explicitly tagged `channel=direct_merchant`. Keep legacy `merchant_transactions` unchanged initially. Platform must confirm this boundary after auditing existing reporting and accounting consumers; any ledger link is an explicit adapter, not a second writable order record.

| Entity | Core content and invariants |
|---|---|
| Products and product media | Merchant/branch, SKU, title, category, description, price in integer KES minor units, publication state, availability mode, lead time, allowed fulfilment methods, ordered images and revision |
| Inventory balances and reservations | Tracked on-hand quantity, active holds and available quantity; order/line-linked holds with immutable movements and unique release/consume operations |
| Commerce orders | Buyer, merchant/branch, source, public reference, agreement/payment/fulfilment states, version, selected fulfilment/payment timing, deadlines and terminal outcome |
| Order quotes and items | Immutable numbered revisions containing product/variant snapshots, quantities, prices, address, fees, voucher terms, payment destination snapshot and reward rule version; accepted revision recorded explicitly |
| Payment submissions and reference ownership | Normalized M-Pesa reference, order ownership, submission sequence, expected amount, review reason, reviewer and timestamps; superseded submissions retained |
| Handover credentials and events | Order-scoped secret, guess counters, expiry/revocation, single use and handover actor/method; no raw PIN in normal order payloads |
| Issues, evidence and appeal decisions | Case status, assigned reviewer, participant statements, private attachments, resolution and explicit accounting outcome |
| Refund reports | Merchant-reported amount/reference, buyer receipt confirmation or reviewer decision; report alone never means confirmed refund |
| Voucher and reward links | Existing entitlement/budget/ledger IDs plus order linkage and idempotency keys; reuse authoritative accounting services |
| Domain events, outbox and command receipts | Aggregate version, event ID, actor, timestamp, redacted payload; durable delivery and safe request replay |
| Import jobs and rows | Merchant-scoped staged file, row validation, corrections, draft creation result and replay protection |

A product edit or payment destination change cannot silently alter an accepted quote. For the pilot, reject ambiguous variant imports; where variants are offered, each sellable variant needs its own stable identity and stock key. For a cart, allowed fulfilment is the intersection of its items' capabilities. Treat delivery fees as one order-level quote rather than summing product-card fees.

## State and command logic

Do not use one status enum for all dimensions. Store independent facts and derive the screen label and available actions server-side.

| Dimension | Proposed values |
|---|---|
| Agreement | requested, awaiting_buyer, agreed, rejected, expired, cancelled |
| Payment timing and instrument | prepaid or at_handover; M-Pesa or cash, constrained by merchant policy; cash requires at_handover |
| Payment review | not_submitted, submitted, needs_correction, acknowledged, issue_review |
| Fulfilment | not_started, preparing, dispatched, ready_for_pickup, handed_over |
| Issue | none, open, resolved, closed_unresolved, with retained case history |
| Refund | none, agreed, reported_sent, confirmed, contested |
| Rewards | estimated, committed, held, pending_credit, credited, reversed, ineligible |

Store `completed_at` and `completion_method` separately from physical handover. Timeout completion must not fabricate a handover event. A post-completion case preserves completion history while holding or reconciling reward effects; a confirmed full cancellation/refund becomes a distinct terminal outcome with the original completion still auditable.

| Command | Guard and atomic effects |
|---|---|
| Create request | Authenticate buyer; validate merchant/product publication and quantities; calculate quote; reserve eligible voucher; record request and event. A cart does not reserve stock |
| Merchant accepts | Authorize merchant/branch; lock order and inventory in deterministic order; check version and expiry; reserve all tracked lines or none; agree unchanged terms and set next deadline |
| Merchant revises | Before payment submission or payment report (proposed restriction; BDR-009 is silent), create new quote requiring buyer approval; hold stock atomically. Replacing items transfers holds atomically; unavailable substitutions cannot be offered as held stock |
| Buyer accepts revision or merchant-created quote | Require latest quote/version and unexpired response window; recheck voucher and budget; agree final terms; prepaid deadline starts now. A merchant-created quote has no prior buyer request, so the buyer selects an eligible voucher here and it is reserved atomically with agreement |
| Buyer declines or response expires | Close unpaid request; release holds and unused voucher/budget exactly once. Any payment report routes to issue review instead |
| Submit payment reference | Require agreed quote and matching instrument; normalize and claim reference ownership; first submission plus one correction only; freeze ordinary unpaid expiry |
| Report payment sent without code | Persist the claim, pause unpaid expiry, open review and expose support/reference follow-up; never mark paid from this claim |
| Merchant reviews payment | Verify against merchant records; acknowledgement redeems reserved voucher atomically; rejection requires reason; second rejection opens an issue |
| Acknowledge cash | Authorized merchant records amount and acknowledgement against agreed total at handover; lower evidence tier; no fabricated reference |
| Dispatch or mark pickup ready | Require agreed terms; prepaid requires acknowledged payment; at_handover may proceed unpaid. Record merchant-reported event and issue PIN access |
| Fulfilment deadline missed | Worker records the miss and notifies the merchant. If no payment is submitted, reported or acknowledged, the buyer may cancel directly and holds release once; otherwise the buyer may request cancellation and a priority issue opens |
| At-handover payment unacknowledged | Worker escalates when handover is recorded but payment is neither submitted nor acknowledged within the review window; opens an issue rather than leaving the order waiting indefinitely |
| Buyer confirms receipt or merchant redeems PIN | Record handover once; complete only when payment is acknowledged and no issue blocks completion |
| Cancel directly | Allowed before payment submission/report and before dispatch. Once payment is acknowledged, cancellation also requires issue/refund handling; release only safe holds |
| Open issue or request cancellation | Record case, hold automatic completion and pending awards; retain payment and stock facts for reconciliation |
| Record refund sent | Require agreed whole-order merchandise refund excluding delivery fees; record direct merchant report; keep case open and voucher unrestored pending confirmation |
| Confirm refund or decide appeal | Buyer confirms receipt or authorized reviewer records evidence-based outcome; reconcile voucher, Miles and inventory disposition once |
| Restrict ordering access | Authorized reviewer, citing documented abuse on a case, restricts a buyer's or merchant's new-order admission; existing orders, payment reporting, issues and refunds stay accessible; restriction and lifting are audited |

Normal completion predicate: agreed terms, acknowledged payment, confirmed handover and no open issue. Delivery timeout alternative: agreed terms, acknowledged payment, recorded dispatch at least 72 hours ago and no open issue. Pickup readiness never starts this clock. Closing an issue does not automatically grant rewards; rerun completion and eligibility predicates or apply the reviewer's explicit accounting outcome.

Stock is reserved on merchant acceptance, including acceptance of a counterproposal pending buyer review. For competing requests, a failed reservation returns `STOCK_CONFLICT` without partially accepting the order. For tracked stock, consume the hold at dispatch/collection according to the agreed inventory contract; refunding goods does not automatically restock returned or undelivered goods. Record return disposition separately. Made-to-order products require explicit lead times and merchant acceptance; they do not claim live unit stock unless tracked.

Merchant-created quotes must bind to a resolved buyer account. An invite link only helps the intended authenticated buyer find the quote; possession alone grants no access. Show the same items, terms, voucher checks and acceptance screen. Do not create placeholder buyer identities from unverified contact details.

## Deadlines and scheduling

| Deadline | Rule | Decision status |
|---|---|---|
| Merchant acceptance | Respond by accepting, revising or rejecting within 30 elapsed minutes of request creation; no operating-hours extension. Only admit requests while the merchant is accepting online orders | Confirmed by user, 1 December 2026; reminder and expiry behavior proposed below |
| Buyer response to revised or merchant-created quote | 2 hours from issue; maximum 2 merchant revisions per order, enforced atomically | Confirmed by user, 1 December 2026 |
| Prepaid payment | 2 hours after final agreement | Accepted in BDR-009 |
| Payment review | Review due within 30 elapsed minutes of each payment submission/report; overdue review triggers enhanced merchant notifications and operational visibility, never automatic rejection or unpaid expiry | Confirmed by user, 1 December 2026; escalation cadence proposed below |
| Fulfilment after agreement | Merchant must supply promised dispatch/ready time in the accepted quote; no unbounded fallback | Starting behavior agreed; shared contract v1 specifies implementation |
| At-handover payment acknowledgement | Proposed: acknowledgement due within 30 minutes of recorded handover when no reference has been submitted; use the same merchant/admin overdue escalation | Pending confirmation |
| Delivery auto-completion | 72 hours from recorded dispatch; payment acknowledged and no issue | Accepted in BDR-009 |
| Auto-completion warning | Proposed 24 hours before due time, with catch-up warning on late payment acknowledgement | Pending confirmation |
| Pickup follow-up | Test default: collection within 48 hours of ready, duration agreed in quote; safely unpaid expiry can close, prepaid expiry enters follow-up | Implementation default in shared contract v1; may evolve in testing |

### Proposed notification and timeout behavior

The 30-minute deadlines above are confirmed; the following operational cadence remains proposed. Merchant response means an explicit acceptance, revision or rejection, not merely opening the order. Payment review means acknowledgement or a reasoned rejection, not merely opening the reference.

- New request: notify immediately; remind at 10 and 20 minutes; at 25 minutes alert the designated merchant owner/backup. At 30 minutes expire an unanswered unpaid request and release unused voucher holds. Notify the buyer with a route to other merchants, and notify admin with a merchant follow-up incident. Payment claims always override unpaid closure and enter review.
- Payment submission/report: notify immediately; remind at 10 and 20 minutes. At 30 minutes mark review overdue, repeat the merchant alert, escalate to the designated owner/backup, and notify admin with a payment-review incident. Show the buyer that payment review is delayed. Proposed at 45 minutes: another deduplicated alert; at 60 minutes: escalate the existing admin incident to the support lead if still unresolved, rather than creating a duplicate task. No automatic payment acknowledgement, rejection, cancellation or stock release.
- Use dashboard alerts plus push to registered merchant devices. A fallback channel such as SMS requires confirmed recipient configuration and provider capability; do not assume it exists. Track delivery failures and overdue work in an operations queue. Alerts carry order links, not payment references or PINs.
- Merchants explicitly enable online-order availability. Closed or paused shops remain browsable but cannot receive a new request; existing orders and payment review stay actionable. Repeated misses should surface merchant availability for operational review; automatic suspension thresholds remain a separate decision.

### Admin notification and merchant follow-up

Admin notification at either 30-minute breach is required, alongside merchant escalation. Publish typed `commerce.merchant_response_overdue` and `commerce.payment_review_overdue` events through the durable outbox to the MiniMiles admin dashboard. Maintain an actionable incident queue and unread admin notification; route to authorized operations/support recipients. An explicit buyer/merchant problem report or second payment-reference rejection also notifies admin immediately through the issue workflow rather than waiting for a timer.

Each incident contains order reference, merchant/branch, breach or problem type, deadline, elapsed time, payment-review status, merchant notification delivery outcomes, assigned operator, follow-up notes and authenticated links to the order/case and merchant contact details. Payment-review incidents take priority over unanswered unpaid requests. Notification previews exclude buyer contact details, payment references, PINs and attachments.

Deduplicate by order, trigger type and deadline/submission version. Retries update the same incident; reminder delivery does not create another task. For repeated misses, show the merchant's recent incident history so admin can identify a recurring problem. Operators acknowledge, assign and record merchant contact attempts. Acknowledging the alert does not resolve the order or payment review.

Recheck the order under lock before emitting an overdue event. If the merchant responds before the deadline, suppress it. If payment review is resolved after an incident opens, mark the breach cleared, retain the follow-up history and let admin close the task with an outcome. An unanswered request expiring does not clear the merchant follow-up task. Alert delivery failures remain visible and retryable; reading an alert is distinct from completing follow-up. Admin follow-up cannot itself acknowledge payment, restore a voucher or award Miles outside the guarded domain commands and reviewer permissions.

Use persisted UTC deadlines and versioned policy snapshots. A scheduled sweep claims due work with leases, rechecks predicates under the same order lock used by commands, and records event/outbox changes transactionally. Client countdowns are informational. A reference submitted concurrently with expiry, or an issue opened concurrently with completion, must serialize against the order. A late payment claim reopens review through an explicit command rather than being discarded because the request expired.

## Prices vouchers and rewards

Compute totals on the server using integer minor units: line totals plus agreed delivery fee minus eligible voucher discount. Return KES display values separately. Store the discount basis, any delivery exclusion, merchant funding, tax treatment and rule version; never claim VAT inclusion unless supported by merchant configuration. A final quote change requires buyer agreement and voucher revalidation. If eligibility is lost, show the new total and release the old reservation safely; never silently replace a selected voucher.

Reserve a merchant-funded, online-enabled voucher at request creation, or at acceptance of a merchant-created quote. Voucher redemption happens at payment acknowledgement, including cash acknowledgement. Release unused reservations on safe unpaid closure. Restore a redeemed voucher only after the agreed full cancellation and confirmed refund outcome. Preserve original expiry, or grant seven days from restoration if it has passed, preserving merchant restrictions and unique restoration linkage.

Miles and eligible voucher redemption are required for the initial pilot across cash and M-Pesa. Cash acknowledgement redeems the voucher; eligible completion awards merchant-funded Miles using existing rates. When included Miles allowance is exhausted, use merchant usage overage rather than suppressing the award. Platform must map the order to the existing billing allowance and overage machinery in Phase 0, including concurrency, reservations, reversals and invoice linkage; shortage must not silently remove promised Miles. Distinguish included allowance exhaustion from account suspension or a failed billing operation, whose handling still needs definition. Record the reward rate and applicable billing rule/version in the order. Completion schedules idempotent credit; display credited Miles only after ledger success. Reward-service failure leaves pending credit with retry, not a lost award. On a confirmed refund, reverse the awarded Miles. If already spent, offset the outstanding reversal against future Miles earnings without charging the buyer money. Phase 0 must verify ledger support and define how the outstanding adjustment appears in balances.

Refunds cover the whole order's merchandise cash payment after applied voucher discounts, excluding the separately quoted delivery fee. This remains whole-order cancellation, not item-level partial refunds. Retain merchandise paid, delivery paid and refundable amount separately so a valid merchandise refund is not rejected for being less than the total payment. Voucher restoration and Miles reconciliation use the confirmed merchandise-refund outcome; delivery-fee retention does not prevent that outcome. Akiba-assisted refund requests will have a time limit, after which buyer and merchant handle new refund requests directly. The agreed initial window is seven days from confirmed receipt to open a merchandise-related refund request. Timely opened cases remain supported until resolved. Non-delivery and payment problems remain actionable while the order is unresolved; a timeout completion is not confirmed receipt. New requests outside the window go directly to the merchant. Later voucher/Miles reconciliation for those external outcomes remains a technical/policy detail to settle.


Classify these orders as merchant-acknowledged direct commerce, with lower evidence for cash. They never create verified visits or in-store recommendations. No online welcome subsidy or referral event should escape through existing purchase consumers.

## API and client contract

Proposed Hub buyer namespace: `/api/v1/commerce`. Merchant/admin adapters use their existing authenticated hosts and call the same Platform commands. Final paths require contract agreement; retired `/api/shop/orders` stays retired.

| Surface | Proposed operations |
|---|---|
| Catalogue | Read merchant shop, product detail, paginated product discovery and search |
| Buyer orders | Create, list active/past, detail, accept/decline quote, cancel/request cancellation, submit reference, report payment, confirm receipt, report issue, confirm/contest refund |
| Merchant orders | Create account-bound quote, list queues, accept/reject/revise, review payment, acknowledge cash, dispatch, pickup ready, redeem PIN, record refund, respond to issue |
| Products | Draft create/update, media upload/finalize, publish/unpublish, stock adjustment, import preview/correct/commit and bulk publish |
| Appeals | Intake/list/detail, assign reviewer, request response, record evidence and decision; restricted accounting commands; restrict/lift ordering access |

Each mutation carries a random `Idempotency-Key` and `expectedVersion`; quote acceptance also carries `quoteRevision`. Store actor-scoped request hashes and canonical results. A replay returns the prior result; reuse with a different payload is rejected. Return typed conflict codes such as `STALE_VERSION`, `QUOTE_EXPIRED`, `STOCK_CONFLICT`, `VOUCHER_INELIGIBLE`, `REFERENCE_ALREADY_USED`, `PAYMENT_REVIEW_REQUIRED`, and `ACTION_NOT_ALLOWED`. Reference conflict errors expose no other order's details.

Order detail returns independent state facts, current quote, safe timeline, deadlines, `allowedActions`, `nextAction`, reward status and version. Buyer PIN is obtained through a separate owner-only authenticated endpoint; merchant responses expose entry eligibility only. Multiple active orders remain separately accessible. Explore chooses one by buyer action urgency/deadline and exposes an all-orders route. Re-fetch on foreground, mutation and push; authenticated realtime can accelerate updates but is not required for correctness. Never queue financial or handover mutations for blind offline replay.

## Permissions privacy and operations

Resolve buyer identity from the verified session and merchant membership/branch scope from authoritative records. Split merchant permissions for catalogue editing, payment acknowledgement, fulfilment and issue response. Delivery staff receive order-scoped PIN redemption access, not catalogue, financial history or unrestricted buyer details. Appeal decisions, reward adjustments and restricting/restoring ordering access are Super Admin only. Enforce the authoritative Super Admin role server-side on every privileged command, not just in navigation. Map `commerce.appeals.decide`, reward-adjustment and `commerce.ordering.restrict` permissions to that role; ordinary admin/support may handle authorized intake and follow-up but cannot perform those actions. Every privileged override records actor, reason, evidence and before/after facts.

Generate PINs with a cryptographic random source. Because four digits have low entropy, use protected keyed verification rather than an ordinary unsalted hash; any retrievable secret for buyer display must be encrypted under server-controlled keys. Proposed limit: five failed attempts per order followed by lock/support recovery, plus actor/device limits. Never include PINs or full payment references in push, analytics, public logs or merchant read models; revoke credentials on use/closure and audit access without the secret.

Evidence uploads use private object storage, bounded types/sizes, scoped upload authorization and participant/reviewer download checks. Define address, reference and evidence retention with operations before launch. Public catalogue projections exclude order/contact data; changing accounts clears private order caches.

State change, reservations, ledger intents, domain event and notification intent must commit in one database transaction. External Miles/notification delivery uses durable jobs with stable idempotency keys, retry/backoff, stale-lease recovery and dead-letter visibility. Notifications are hints; order detail remains authoritative. Use typed order events and existing Hub notification ingestion, registering new direct-commerce types rather than reusing legacy `order_*`/`refund_*` registry entries (for example, distinguish a merchant-reported refund from a buyer-confirmed one), including member preferences, merchant delivery routing and separate security/transactional categories. Reminders deduplicate by order, deadline and policy version and suppress themselves after state changes.

Monitor acceptance/payment-review age, inventory conflicts, oldest due worker job, outbox lag, unresolved issues/refunds, reward credit lag, reference conflicts, voucher reservation leaks and repeat buyer–merchant cash activity. Assign an operational owner and response procedure before traffic.

## UI reconciliation

| Reference screen or copy | Required behavior |
|---|---|
| Checkout and waiting for merchant | Send request first; show payment instructions only after final agreement |
| Revised terms and stock-conflict screens | Buyer accepts explicit latest quote; retain only stock actually reserved; prepaid acceptance leads to payment, not automatic dispatch |
| Payment reference examples | Several samples are shorter than 10 characters; use valid examples and confirm the draft format assumption against representative receipts before launch |
| Payment and issue verification labels | Say merchant acknowledged or under review; remove claims of Safaricom log access or independent verification |
| Welcome voucher examples | Use an eligible merchant-funded voucher; exclude Akiba-funded welcome value |
| Dispatched prepaid screen | No live courier location/ETA promise without a source; distinguish merchant-reported dispatch |
| Completed screen | Do not retain/show a usable PIN, promise credited Miles before ledger success, or label the order a verified visit |
| Issue resolution | Remove automatic rewards promises and unsupported four-hour resolution guarantee; show next step and explicit outcome |
| Refund screens | Merchant report awaits buyer confirmation or authorized evidence-based review; no Safaricom sync claim |
| Protection and guarantee labels | Replace with precise PIN sharing and direct-payment support wording consistent with BDR-009 |
| Product import | Correct invalid prices explicitly; preview does not silently turn letter O into zero or publish drafts |
| Explore product feed | Proposed earlier promotion differs from the older draft's row placement; confirm order through product review/measurement without changing lifecycle scope |

## Phased delivery and release gates

Phases describe dependency order, not a calendar commitment. Estimate effort after Phase 0 confirms Platform capabilities. Buyer and merchant work can proceed concurrently against approved contracts after the database/API foundation.

| Phase | Deliverables and owners | Exit gate |
|---|---|---|
| 0 Contract and policy | Joint Platform/MiniMiles inventory; canonical states/commands/errors; schema boundary; shared identity and permissions; deadline/cash cap/refund/reversal policies; UI discrepancy list; event contracts; separate implementation specs per repository | Both owners approve fixtures and ownership; canonical migration repository is named; unresolved policy blocks are explicit; no legacy consumer can interpret direct acknowledgement as verified payment |
| 1 Transactional foundation | Platform migrations/RPCs, quote snapshots, stock/voucher/budget holds, reference registry, PINs, issue/refund outcomes, ledger intents, outbox and deadline workers; Hub typed API adapters and native contracts | Concurrent stock, reference, expiry, issue and accounting tests pass; permissions deny cross-buyer and cross-merchant access; clean install/upgrade and legacy regressions pass |
| 2 Merchant catalogue | Guided product drafts/editing, photos, availability, publication, fulfilment rules; buyer shop reads; initial manual product entry | Only eligible published products appear; stale prices cannot change accepted quotes; merchant scoping and media access verified |
| 3 Paired order flow | Buyer shop/cart/request/revision/payment/order history; merchant inbox/accept/revise/reject/payment/dispatch/PIN; account-bound merchant quotes; native deep links and urgent active-order card | End-to-end prepaid delivery, cash delivery and M-Pesa pickup pass, including corrected references, stock conflict and multiple simultaneous orders |
| 4 Operational pilot readiness | Complete buyer/merchant/admin issue and refund interfaces, reviewer permissions, timers/reminders, durable buyer/merchant/admin notifications and merchant follow-up queue, voucher restoration/Miles reversal, support runbooks and reconciliation views | Failure and recovery drills pass; every held payment/refund/reward has an owner and visible queue; no participant is stranded after leaving the app |
| 5 Controlled pilot | Allowlisted merchants and buyers; limited catalogue; instrument request-to-completion and support load; inspect daily accounting and evidence classifications | Proposed minimum: 14 days including at least one timeout and refund drill; zero duplicate credits/redemptions or cross-account disclosures; no unexplained stock/voucher ledger differences; operations signs off expansion |
| 6 Discovery and scale | Explore product row/search/filter, CSV/XLSX imports, photo completion queues, bulk publication and performance work | Import replay makes no duplicate drafts; bounded file parsing/no macro execution; paginated discovery remains accurate; expansion tied to measured merchant response and issue capacity |

Import and Explore product discovery are sequenced after pilot safety to reduce the first build's surface area; pilot buyers reach products through merchant Shops and quotes. Both remain in the agreed launch scope (BDR-009 places search above the active-order card on Explore) and must ship before declaring the full BDR-009 launch complete. Order reviews are a later enhancement under the earlier draft and must remain separate from verified in-store recommendations.

Feature controls should separately govern new-order admission, merchant cohorts, product discovery and imports. Disabling new traffic must preserve access to existing orders, payment reporting, issues, refunds and workers. Roll back clients to compatible reads; do not erase live orders or reverse shared schema destructively. Monitor older app versions and require upgrade only where an unsupported command would be unsafe.

## Acceptance scenarios

1. Two merchants cannot see or act on each other's orders; a buyer cannot access another buyer's order, PIN or quote invite.
2. Two requests compete for the last unit: one acceptance succeeds, one gets a recoverable conflict, with no negative availability or partial holds.
3. A revision is accepted on two devices while the merchant edits again: exactly one current revision wins; stale actions return current terms.
4. Duplicate create, acknowledgement, completion and refund commands produce one order and one accounting effect.
5. A reference used on another order is rejected without disclosure; one correction is allowed; a second rejection opens an issue.
6. A buyer reports payment at the expiry boundary: expiry cannot silently close or release a potentially paid order.
7. Handover before M-Pesa acknowledgement shows waiting for payment confirmation and awards no Miles yet.
8. Wrong/reused PINs fail under limits; PIN and buyer receipt confirmation racing record one handover effect.
9. Delivery timeout racing a problem report cannot bypass the issue; pickup readiness never auto-completes.
10. Merchant refund report alone restores nothing; confirmed full refund restores the voucher once with the agreed expiry and reconciles Miles once.
11. Completed order plus reward outage retains pending credit; retry credits once. Worker crash and notification replay do not lose or duplicate business effects.
12. A completed online order never becomes a verified visit, referral payout or Akiba-funded welcome redemption through downstream consumers.
13. App restart, account switch and old deep links fetch authoritative state without leaking the prior user's cache.
14. Existing legacy paid orders retain their provider payment and recovery semantics throughout rollout.
15. An agreed order the merchant never dispatches, or a handover with no payment acknowledgement, reaches the buyer's cancellation route or an issue by deadline; no order, stock hold or voucher reservation waits indefinitely.
16. A buyer accepting a merchant-created quote can apply an eligible voucher, reserved once; declining or expiry releases it once.
17. A restricted buyer or merchant cannot admit new orders but can still act on existing orders, issues and refunds.
18. Both 30-minute breaches notify admin once and create a follow-up incident; retries deduplicate, merchant response races suppress obsolete alerts, and admin acknowledgement does not change payment or reward facts.
19. A problem report or second reference rejection notifies admin immediately and links the existing case; an expired unpaid request retains its merchant follow-up history.
20. Direct-order notifications use their own registry types; no legacy `refund_completed` or similar is emitted for a merchant-reported refund.

## Proposed BDR-009 amendments

Record these in BDR-009 before carrying them into implementation specs.

| Topic | BDR-009 today | Proposed |
|---|---|---|
| Explore discovery | In launch scope | Ships after the controlled pilot, before full launch is declared |
| Miles commitment | Award on eligible completion at existing rates | Confirmed: included Miles shortage uses merchant usage overage; exact billing integration to verify |
| Merchant revisions | No timing restriction | Revisions only before payment submission or report |
| Fulfilment and at-handover payment deadlines | Not addressed | Add both deadlines and their escalation paths |

## Phase 0 verification and remaining implementation details

- Confirm `commerce_orders` versus extending the existing aggregate after Platform consumer audit.
- Confirm the branch model and map order permissions onto `dashboard-merchant` team roles.
- Confirm the canonical repository for commerce migrations against the shared database.
- Approve the reminder/escalation cadence and unanswered-request expiry behavior for the confirmed 30-minute response and payment-review deadlines; settle revision/pickup/fulfilment and at-handover acknowledgement deadlines.
- Map confirmed Super Admin-only decision/adjustment/restriction authority to existing roles and define the restriction lifting procedure.
- Confirm existing Miles rates/limits for cash and M-Pesa; decide any additional cash-specific controls, usage-overage billing integration and implementation of future-earnings offsets for spent Miles. Cash Miles and voucher redemption ship with the pilot.
- Define appeal evidence/retention procedure and unresolved-case handling; authority is confirmed as Super Admin only.
- Implement the confirmed seven-day receipt-based refund window and continued handling of timely open cases; determine reconciliation for later merchant-only refunds.
- Confirm reference format from representative receipts and audited typo-conflict recovery.

The first implementation handoff should include the shared contract plus one Platform spec (schema, commands and `dashboard-merchant`) and one MiniMiles spec (buyer app, Hub API, notifications and admin) linked to BDR-009. Build the foundation and paired merchant/buyer flow before increasing discovery traffic.

## Agreed starting defaults for fulfilment

Each accepted quote must include a promised dispatch or pickup-ready deadline and, for pickup, a collection deadline. Missing the fulfilment deadline notifies buyer, merchant and admin. The buyer may approve an extension or request cancellation; paid orders enter refund handling and safely unpaid orders can cancel and release holds. Extensions require buyer approval. Before a collection deadline, remind the buyer; after it, safely unpaid orders can close, while prepaid orders enter merchant/admin follow-up without automatic forfeiture. These are the agreed starting behaviors; exact default durations and treatment of unresponsive paid cases remain Phase 0 details.

Phase 0 evidence and contract draft: [Online Orders Phase 0](online-orders-phase-0.md).

## Phase 0 handoff

The [shared contract v1](online-orders-shared-contract-v1.md), [Platform implementation spec](online-orders-platform-implementation-spec.md), [MiniMiles implementation spec](online-orders-minimiles-implementation-spec.md), and [verification report](online-orders-phase0-verification.md) resolve the technical choices and starting defaults previously listed here. Shared contract v1 takes precedence over older proposed implementation details in this plan. The configured live project does not yet expose the new Hub ingest tables; current Hub and Platform notification claiming RPC names also collide when combined. Deploy corrected compatible support before any order producer is enabled. See the verification report for the explicit limits on source, local-database and live metadata evidence.

## Phase 1 local implementation

Akiba-Platform migrations `193_commerce_foundation.sql` and `194_commerce_accounting_and_deadlines.sql` implement the core order and accounting transactions. MiniMiles adds the Hub buyer facade, native response schemas, an admin incident read endpoint and the signed Super Admin command adapter. Merchant commands use the merchant dashboard session and Platform membership checks. The Platform deadline schedule is disabled by default through `COMMERCE_DEADLINE_WORKER_ENABLED`.

The 30-minute breach creates a durable incident and notification jobs for follow-up. Migration 195 materializes merchant and admin alerts in-app from the existing queue, with role-scoped feeds and the reminder cadence. The 25-minute reminder targets active merchant owners, falling back to admins when no owner is active. The 60-minute escalation goes to active Ops Admins and Super Admins and links the existing incident. Both dashboards expose their alert feeds. Merchants reach payment review from Order alerts, and an acknowledged or rejected submission clears the action from the inbox. Admin staff can claim, document and close a follow-up through the incident history in migration 196. Closing a follow-up does not itself change payment, rewards or fulfilment. `COMMERCE_STAFF_ALERTS_ENABLED` gates this worker branch and defaults off. The local API supports simple products and variants, fee/item counterproposals, and text case messages. Counterproposals that change the payment or fulfilment method and private evidence attachments still need implementation. Keep pilot admission disabled until the remaining contract and rollout gates pass.

The native app can read paginated buyer order history and individual order status from the Hub API. Profile shows Online orders when `MOBILE_ONLINE_ORDERS_ENABLED` is enabled and Hub has a Platform API URL. The entry defaults off. Buyer alerts use `/me/online-orders/<id>` to open the native detail or Hub status page. Both surfaces verify ownership. The app distinguishes overdue requests, delayed payment review, reported and confirmed refunds, and estimated and credited Miles. Native order actions remain open.

Platform migration 197 forwards the two 30-minute buyer events to the existing signed notification outbox. Hub migration 132 verifies the source order and canonical buyer, writes one inbox notification, and enqueues push through the existing orders preference. Hub checks relevance again before either transport sends and limits push lifetime to the remainder of a 24-hour alert window. Apply Platform 197 and Hub 130–132 and deploy the compatible Hub receiver before enabling `COMMERCE_BUYER_ALERTS_ENABLED` on the Platform deadline worker. Signed forwarding also uses the existing `AKIBA_NOTIFICATION_EVENTS_ENABLED` sender flag. The buyer forwarding flag defaults off. Live provider receipt and device taps remain pilot gates.

Platform migration 198 adds immediate merchant alerts for new orders and payments awaiting review. Merchant owners and admins opt in per browser on Order alerts. The Hub push worker sends to current merchant registrations and rechecks the order and registration before sending. Push messages open the authenticated merchant order and carry no payment reference or handover PIN. Ops sees provider acceptance, failed attempts, retry state, and recipients without a registered device on the incident. Provider acceptance leaves device receipt unconfirmed.

Merchant device alerts default off. After applying migration 198, `COMMERCE_MERCHANT_PUSH_ENABLED` and `MERCHANT_ORDER_PUSH_VAPID_PUBLIC_KEY` are shared by the merchant dashboard and Hub. Hub also needs `MERCHANT_ORDER_PUSH_VAPID_PRIVATE_KEY` and `MERCHANT_ORDER_PUSH_VAPID_SUBJECT`. The Platform deadline and staff-alert workers supply the source alerts. Local verification uses synthetic registrations and a stub provider. Live receipt and tap verification on pilot devices remains open.

Hub migrations 130 and 131 give the Hub inbox worker its own claim and completion RPC names. A shared database test executes both Platform and Hub named claims after upgrading the original Hub signature. Deploy the namespaced Hub migration and worker together before enabling commerce event delivery.

## Phase 2 merchant catalogue publishing

Platform migration 199 adds the Products workflow to the merchant dashboard and the published product photo projection to the buyer Shop API. Merchant owners and admins can draft, edit, publish and unpublish a simple listing with a KES price, one cover photo, stock or made-to-order lead time, and pickup or delivery. The product editor follows the supplied Stitch catalogue and four-step product flow. Publishing requires accepted Merchant Terms and a cover photo. Buyer Shop exposure still depends on the merchant's existing online ordering setting.

Cover photos are resized to WebP and stored privately. The buyer photo endpoint serves only a published product in an enabled shop. Product edits use version checks, preserve reserved units and leave accepted quote snapshots unchanged. The later catalogue simulations below extend publishing with bulk import, variants and gallery selection.

The native merchant profile now exposes a Shop to signed-in members with the Online Orders capability when the buyer endpoint returns published products. The Shop displays KES prices, photos, stock or made-to-order lead time, and delivery and pickup filters. Buyers can refresh availability and pricing from the Shop.

## Phase 3 buyer cart and order review

The native Shop has a single-merchant cart that stays in the signed-in app session. Buyers explicitly confirm before replacing the cart with items from another merchant. The review screen checks the fulfilment methods common to all items and collects a delivery address or pickup location.

Platform migration 200 adds an authenticated `POST /api/v1/commerce/orders/preview` read. It returns current KES item prices and the proposed delivery fee, allowed payment instruments, eligible merchant-funded vouchers, and Miles estimates. Checkout submits the reviewed fingerprint with its idempotency key. If a price changes, the affected request and its effects roll back. Retries after an uncertain response reuse the request and key during the app session. The existing acceptance, payment and completion flows still determine stock holds, payment acknowledgement and Miles credit.

## Phase 3 merchant and buyer order decisions

The merchant dashboard groups new requests, orders awaiting buyer review, and order history. Owners and admins can accept a request with a promised dispatch or pickup time, revise items, the delivery fee and timing, or reject a new request with a reason.

Platform migration 201 publishes the prior quote for comparison and checks the promised time against the two-hour buyer response window. The app submits the buyer’s decision against the displayed quote revision. Hub migration 133 handles revised-terms alerts and suppresses push after a proposal is superseded, resolved, or expired. Apply Platform 201 and Hub 133 and deploy the receiving event registry before enabling revised-terms delivery.

## Phase 3 paired M-Pesa payment review

In the buyer app, the agreed order displays its saved merchant Till or PayBill, the exact KES amount and a transaction-code form. Buyers can submit one corrected code after a rejection or report a payment for which they cannot find the code. Payment activity shows each decision and a masked code. A second rejection moves the order to a support case.

The merchant dashboard has a Payment review queue and a payment settings page for authorized merchant staff. The reviewer compares the code and received amount with their own M-Pesa records. Platform migration 202 validates the agreed amount, timestamps reviews, preserves the destination snapshot, and sends overdue reviews to the existing merchant and Ops follow-up workflow.

## Phase 3 paired fulfilment and handover

The merchant dashboard has a Fulfilment queue and separate actions for dispatch, pickup readiness, cash received and PIN confirmation. Prepaid orders can start fulfilment after the merchant acknowledges payment. At-handover orders can start fulfilment before payment. Cash acknowledgement records the exact agreed amount, separately from physical handover.

The buyer order screen shows the delivery address or pickup branch, the pickup deadline if applicable, and the delivery confirmation reminder when the deadline worker has issued it. The buyer can reveal the PIN, confirm receipt directly, or open an issue for Akiba follow-up. Platform migration 203 publishes the pickup branch, hides locked and consumed PINs, and prevents receipt confirmation after automated delivery completion. The existing accounting worker credits eligible Miles after completion.

## Phase 3 fulfilment alerts and deadline follow-up

Platform migration 204 and Hub migration 134 deliver buyer alerts for dispatch, pickup readiness and missed deadlines through the signed order-event pipeline. Pickup reminders run 24 hours after readiness and in the final two hours when the collection window permits. A changed deadline or completed handover suppresses queued reminders. The worker creates one overdue incident per missed deadline and sends current incidents to merchant and Akiba admin inboxes, with merchant device push for registered staff. Safely unpaid pickups can expire and release their holds. Paid and possibly paid pickups stay open for follow-up.

Enable the new buyer alerts after applying both migrations and deploying the updated Hub receiver and Platform signer. The local simulation uses disposable orders, synthetic identities and mocked push providers.

## Phase 4 extensions and cancellation intake

Merchant owners and admins can propose a later dispatch, pickup-ready, or collection deadline through the order page. Buyers see the current and proposed times and the merchant’s reason. Only the buyer’s acceptance updates the deadline. Platform migration 205 binds acceptance to the current proposal and stage, and Hub migration 135 sends an order alert that is suppressed if the proposal is replaced or accepted before delivery.

If the database already contains a pending proposal created before migration 205, the merchant must reissue it so the buyer can see and approve the recorded current deadline.

Buyers can directly cancel a safely unpaid order before dispatch or receipt. A paid or possibly paid order, or an order already dispatched, goes to cancellation review before handover. An existing payment issue keeps its evidence and gains the cancellation request and a linked Ops incident. Akiba’s incident screen shows the cancellation reason, and payment remains available for review. This slice adds cancellation intake. Refund execution and appeal interfaces remain part of the next operational build.

## Phase 4 refund and appeal screens

Platform migration 206 exposes the order case history and valid appeal decisions. The merchant reports the exact merchandise amount sent directly to the buyer, with a reference and time. The buyer sees the amount and reference suffix and can confirm receipt or dispute the report. Buyers and merchants can exchange case messages. Refund reports and decisions go to the buyer through Hub migration 136. A buyer dispute opens merchant and Akiba admin follow-up for the affected report.

Only a Super Admin can decide an appeal. The dashboard shows the case history, refund report, exact merchandise amount and excluded delivery fee. Confirmed refunds trigger the existing once-only voucher restoration and Miles reversal. The receipt-based refund window is seven days and timely cases can continue after the window closes. Verify the shared migrations, signed admin gateway, and notification delivery in staging before pilot use.

## Phase 3 merchant-created quotes and active orders

Buyers generate a single-use code in Profile → Online orders and share it with the merchant. Codes expire after 30 minutes. Merchant owners and admins create quotes in Orders using published products, a supported payment choice and a pickup or delivery commitment. Platform migration 207 binds the quote to the buyer who issued the code. The transaction verifies the reviewed item prices, delivery fee and stock before creating the quote and consuming the code. A price change returns the merchant to review.

The buyer has two hours to accept or decline. The order screen shows eligible merchant-funded vouchers and the revised payable total. Acceptance checks the discount and reserves the selected voucher. Payment acknowledgement and completion continue through the existing voucher and Miles lifecycle. Explore and Profile surface the buyer's most actionable active order and link to its details. Order history lists the buyer's other orders.

Apply Platform migration 207 and Hub migration 137 and deploy the updated sender and receiver together before enabling their notification delivery. The buyer alert opens the signed-in buyer's order and is suppressed after the quote is answered, revised or expired. The buyer entry points use the existing native Online Orders capability.

## Pilot admission and reconciliation simulation

Platform migration 208 initializes admission as paused. Opening the gate requires both a buyer and a merchant allowlist. New checkout previews and order creation check both memberships, an active merchant, and a paid-plan entitlement in active or past-due grace. The order-insert guard covers buyer checkout and merchant quotes, including requests sent from different app versions. Removing an account or pausing takes effect on subsequent new orders. Existing order actions, worker processing and exact successful retries continue.

In the admin dashboard, open **Queue → Order alerts → Pilot operations**. Super Admins can change admission and cohort membership with a reason. Every effective change records the actual actor, account or gate, reason, and timestamp. Ops Admins and Super Admins can read and filter reconciliation and start follow-ups. Pilot membership controls admission only. Active ordering restrictions and the merchant's Online Orders setting still apply.

For each review, check overdue or held payment, open or inconsistent merchandise refunds, Miles work held or pending for more than 15 minutes, reward and reversal ledger differences, voucher redemption and restoration links, and outstanding stock holds. The stock comparison matches catalogue reservations to held units on orders. Filter by issue area and merchant, then open or start an incident and claim it in the existing follow-up queue. Use the order's recorded amounts and merchant records for payment and refund review. For a product-level stock difference, give Ops the displayed product ID and compare the order holds before making any catalogue correction. Recheck the report after correcting the source. Neither viewing the report nor closing an incident changes balances, stock, or payment records.

The simulation uses a disposable Postgres cluster, synthetic admin sessions and order fixtures, and localhost browser requests. Before admitting real traffic, apply the migration with the gate paused, confirm the actual cohort and staff coverage, verify worker and device delivery, and complete a controlled accounting review. The pilot evaluation period and product discovery and imports remain separate release milestones.

### Connected pilot drill · 11 December 2026

Two synthetic prepaid delivery orders completed the refund cycle. The browser used the app’s Shop, cart, order review, and order details components in a web preview, the merchant and admin dashboards, the Hub buyer gateway, the Platform API, and local Postgres. The test harness supplied identities, a local Supabase transport, and simulated M-Pesa records. The worker sent signed notifications to the local Hub inbox. Physical push receipt, bank transfers, and a multi-day live pilot remain unverified.

| Check | Observed result |
|---|---|
| Admission | The allowlisted buyer and merchant could trade. A second buyer outside the cohort received an ordering-unavailable response. |
| Checkout | Each order had KES 1,600 merchandise, a KES 150 voucher, and KES 250 delivery. The merchant acknowledged KES 1,700. |
| Payment review | The original review window measured 1,800 seconds. Moving the test deadline into the past raised one overdue event per order. Both orders retained their payment submissions, stock holds, and voucher holds. The buyer inbox, merchant alerts, and admin follow-up received the event. Ops claimed and closed each incident. |
| Completion | Acknowledgement redeemed the voucher. Delivery PIN confirmation completed the order. The worker posted one 14-Mile credit per order through usage overage after the included allowance was exhausted. |
| Refund | The buyer reported damaged merchandise, a Super Admin approved a refund, the merchant reported KES 1,450 sent, and the buyer confirmed receipt. Each refund excluded KES 250 delivery and reversed 14 Miles and the corresponding usage overage. Damaged units stayed out of sellable stock. |
| Retry and recovery | Order AK-D7D5C316912E exposed cached worker results. The Platform deadline route now forces fresh RPC calls. The pending credit settled on retry. Order AK-BDBB972CF0C0 used the first order’s restored voucher and passed from checkout through refund with repeated checkout, deadline, accounting, and refund requests. Each order had one redemption, one credit, one reversal and one refund report. |
| Closeout | No open incidents for either order. The simulated merchant had zero flagged orders, zero stock differences, zero reserved units and zero remaining overage from these orders. |

## Explore and bulk catalogue simulation · 11 December 2026

Platform migration 209 adds merchant import jobs and rows, a display-only browse category, and a buyer discovery query. The merchant dashboard uses its existing authenticated owner/admin session and product editor commands. The Hub forwards the authenticated buyer token to Platform. Three new switches default off. The simulation enabled them only for localhost.

| Service | Switch | Scope |
|---|---|---|
| Merchant dashboard | `COMMERCE_IMPORTS_ENABLED=true` | Products → Import products, Needs photo and the import API |
| Platform API | `COMMERCE_DISCOVERY_ENABLED=true` | Authenticated GET /api/v1/commerce/products |
| Hub | `MOBILE_PRODUCT_DISCOVERY_ENABLED=true` | Explore product row, product search and gateway. Also requires the existing Online Orders flag and Platform URL. |

The Stitch Explore layout places Shop online after New on Akiba. The existing toolbar keeps place search and offers a product search for the same text. See all opens the searchable grid. Discovery checks the pilot gate, both memberships, canonical buyer, restrictions, published merchant directory entry, active plan or grace, enabled ordering and payment settings, publication, cover, available inventory or made-to-order status, and a current KES reward rate. Product cards show an estimate before discounts. Checkout remains authoritative. A card opens Shop with that item first. If the item is outside the initial 100 listings, the app fetches it separately and checks ownership.

Use the supplied CSV or single-sheet XLSX template. Pilot bounds are 1 MiB, 200 data rows, 48 ZIP entries and 5 MiB expanded. Keep all eight columns. Prices use plain KES with at most two decimals. Choose pickup, delivery or both. Enter whole stock including zero, or leave stock blank and specify 1–43,200 lead minutes. SKU, category and description are optional. Category filters do not change voucher rules. Extra variant columns, macros and workbook cell formulas are rejected. CSV formula-like values are blocked during review. Corrections are explicit.

The database stores staged cells and a merchant-scoped fingerprint, with one product link per committed row. Reopening identical rows resumes that job. Edited files can create another job, so use unique SKUs when preparing overlapping batches. Importing ready rows leaves invalid lines in review. The merchant can resume the ten most recent batches or reselect the original file. Covers use the existing private WebP upload path. Only explicitly selected, version-checked, photo-ready drafts publish. The transaction rolls back the selection on conflict. Turning either feature off preserves existing catalogue editing, order support, refunds and worker processing.

### Local evidence

- The merchant browser flagged `65O`, accepted an explicit correction to KES 650 and imported three CSV drafts. Two covers were uploaded, the dashboard reloaded, and two selected products were published. The item without a cover stayed private. Replaying the CSV resumed the same batch. A separate Excel workbook created one private draft.
- A 200-row CSV created 200 drafts. After reloading, all 200 were available in the photo queue. The buyer still saw only the two published items. The buyer outside the pilot saw zero products.
- The buyer web preview loaded both covers through Hub and Platform, searched by product and merchant, filtered by fulfilment and category, showed an empty result, opened the matching Shop item and added it to the cart. A one-item cursor query returned two distinct pages and then stopped.
- The test used synthetic accounts, local Postgres, simulated Supabase Auth and object storage, and React Native Web with navigation and unrelated feed data stubbed. Live storage, physical devices, large multi-merchant load, and operational pilot performance remain unverified.

## Variants, listing photos and merchant gallery simulation · 11 December 2026

Platform migration 210 extends the existing catalogue, reservations, checkout, quote and reconciliation functions. Apply it before testing these clients in an isolated database. The merchant switch `COMMERCE_CATALOGUE_OPTIONS_ENABLED=true` enables editing options, the product gallery, and photo reuse in the import queue when imports are enabled. The switch defaults off. Existing published variants still require an option at checkout when editing is paused. Deploy compatible buyer clients before a merchant enables variant sales. Older clients cannot select an option.

### Merchant workflow

- Under Products, create or edit a listing. Add a named variant for each sellable option, such as 250 g or 500 g. The simulation supports 30 options per listing, each with an optional SKU, KES price and tracked stock. Made-to-order listings remain single products. A merchant can pause sales for the whole listing. The product editor prevents removing or renaming reserved options and reducing their stock below held quantities.
- Under Photos, upload or select up to eight photos shared across the listing's variants. The first photo is the cover, following the Stitch editor. Reorder by dragging or using the arrow buttons. Removing a photo from the listing leaves the file in the gallery. A draft may have no photo. Publishing requires a cover.
- Products → Photo gallery shows usage across drafts and published products. Search, rename, archive unused photos or restore them. When business media is enabled, merchants may copy a published business photo into the private product gallery. This creates an independent copy. It does not alter the public business gallery.
- CSV and XLSX imports continue to create simple drafts. Reuse an existing cover in the photo queue, or edit the draft to add options and additional photos. The importer rejects variant columns to avoid guessing which rows belong together.

### Buyer and operations

Explore shows the lowest available price with “From”. Shop displays ordered photos and requires an explicit option selection. The buyer can add two sizes to one cart, adjust each quantity, and review separate lines. The same identity follows merchant-created quotes, revised terms and order history. The server prices each option and snapshots the selected label and price. A parent listing's stock and reserved counts are totals. Holds, release and consumption operate on each option. Stock reconciliation also checks held quantities for each option individually.

### Local evidence and limits

Using synthetic accounts, the merchant uploaded two photos, changed the cover and published three sizes of Highland coffee. The buyer opened it from Explore and switched photos. The 1 kg option was sold out. Adding 250 g at KES 450 and 500 g at KES 800 produced a KES 1,250 pickup request. Increasing just the smaller size by one produced KES 1,700. After restoring the original quantities, the merchant accepted both lines and availability fell from seven units to five. The order showed 12 estimated Miles. Acceptance did not credit Miles.

The merchant copied a business photo, renamed a gallery item, archived and restored an unused photo, changed the listing's secondary photo and reused the cover for a CSV draft. After publication, the gallery reported two listings for the same cover. The integration suite separately exercises completion and declined quotes, including stock consumption and release.

The browser used React Native Web with simulated navigation, directory, Auth and object storage, plus local Hub, Platform, merchant and PostgreSQL services. The dashboard's billing banner was unpopulated by the fixture. The underlying test merchant had a provisioned subscription. No hosted services or real orders were changed. Native devices, hosted media permissions and performance under a large gallery load remain unverified.

## Production schema cutover · 17 December 2026

Applied Platform commerce migrations 193–214 and MiniMiles migrations 129–140 to the shared Supabase main project. The transaction ran Hub 129–131 first, then Platform 193–214, then Hub 132–140. Each group ran in number order. The combined SQL SHA-256 was `9e9cfaf43d658eefb323996d2a0a1ad039bde0bbff4b11965cc665a853a3db15`.

The same transaction passed against a local restore of the production schema. A separate read-only production check confirmed that the commerce tables, buyer notification ingest, both notification worker claim functions, and order progress RPC exist. Pilot admission is paused with an empty cohort. Akiba Store matches one active merchant with an eligible subscription. The schema cutover copied no test catalogue, orders, users, or payments from staging.
