# Online Orders MiniMiles implementation spec

Status: Phase 0 handoff baseline, 2 December 2026. Target repository: MiniMiles. The work below is new implementation, not functionality already enabled.

Governing references: [BDR-009](BDR-009-direct-buyer-to-merchant-orders.md), [shared contract v1](online-orders-shared-contract-v1.md), [Platform spec](online-orders-platform-implementation-spec.md).

## Responsibilities and boundaries

MiniMiles owns native buyer flows, Hub API facade and runtime contracts, Explore/product discovery, member notifications and admin incident/appeal interfaces. Merchant Orders/Products and transactional order commands belong to Akiba-Platform `packages/dashboard-merchant` and shared database migrations. Do not reintroduce a MiniMiles merchant dashboard or reactivate `/api/shop/orders`.

The Hub already has verified cookie/bearer `requireActor`, direct-commerce retirement responses, purchase-evidence classification and durable notification ingestion. Reuse these boundaries. Current notification schemas only accept purchase/voucher aggregates/types; commerce additions must be rolled out to both repositories before enabling producer traffic.

## Hub API

Create `/api/v1/commerce` routes according to shared contract v1. Resolve actor with `requireActor`, then forward the actual verified access token to Platform's participant API so Platform can revalidate ownership. Server environments own service/HMAC secrets; native clients never receive them. Do not forward actor IDs from browser input as authorization. Auth infrastructure failures return retryable 503, not an apparent logout or anonymous mutation.

Routes create/read/list orders, quote decisions, payment reference/report, receipt confirmation, cancellation, issue evidence/refund confirmation, shops/product discovery and buyer-only PIN access. Requests reject unknown fields and validate shape/bounds before forwarding. The Platform response remains the authority for amounts, deadlines, allowed actions and nextAction. Do not duplicate stock/reward transitions in Hub code. Mutation command receipt and persistence are Platform-owned; Hub transport retries reuse the client key and payload.

Public shop/product reads may be cacheable by publication version. Authenticated order, evidence and PIN responses always use no-store; list scopes derive from actor. Orders/history use cursor pagination, default 20, maximum 100, with stable createdAt/ID cursor. Do not cache a user's response under public product/search keys. Member account restriction blocks new orders, not resolution of existing payment/issues.

Proposed modules: `src/lib/commerce/platformClient.ts`, `validation.ts`, `projections.ts`, `events.ts`; they are thin adapters with runtime validation and typed failures. Native contracts: `packages/akiba-app/src/contracts/commerce.ts`, exported from index. Contract changes affecting both repos require versioned fixtures and mirrored parser tests, not unchecked `as` casts.

## Native buyer flows

| Surface | Required behavior |
|---|---|
| Merchant Shop | Eligible published KES products, stock/lead-time and fulfilment choices; maintain one-merchant cart, explicitly ask before replacing another merchant cart |
| Product detail | Description/photos/variant/quantity; availability is informational until merchant acceptance; no promise that cart reserves stock |
| Checkout | Items, address/pickup, proposed delivery fee, eligible merchant-funded voucher, payment timing/instrument, estimated Miles and send request |
| Waiting/revised terms | 30-minute merchant timer; side-by-side fee/item/fulfilment changes; two-hour buyer response and explicit latest quote acceptance |
| Ready to pay | Accepted merchant destination snapshot and exact agreed amount; copy details and reference entry; no Akiba STK or independently verified payment claim |
| Payment review | Submission history/reason, one correction, report-sent-without-code path, overdue state and support access; no repay CTA for reported payment |
| Dispatch/pickup | Merchant-reported status, buyer-only PIN and received action; receipt can precede payment acknowledgement |
| Order completion | Correct method, pending versus credited Miles, merchandise refund deadline after actual receipt; hide consumed PIN |
| Issues/refunds | Evidence upload, case progress, merchant-reported refund versus buyer-confirmed receipt, continued access to timely cases |
| Orders/re-entry | Profile active/past list and deep links from notification/activity; Explore search above urgent active-order card, with all-orders access |
| Balance | Nonnegative spendable amount plus outstanding Miles adjustment; retain original award/reversal receipts rather than mutating history |

Refresh on foreground, push/deep link, successful command and conflict. Keep draft address/cart local without treating it as an accepted quote. Offline read state is explicitly stale; no blind offline replay of payment, handover or refund actions. Retrying after an uncertain network response retains the same idempotency key, enabling a safe canonical result. Account switch/logout clears private caches and PIN state. Old app versions need a compatible read or update requirement before mutation, not a generic payment retry.

Do not reproduce reference mockup promises of buyer protection guarantees, Safaricom sync/log access, live courier tracking, fixed resolution SLA or verified visits. Cash includes voucher redemption and Miles. An unresolved issue does not display automatically credited rewards on resolution.

## Member event ingestion and notification delivery

Extend `src/lib/notifications/eventContract.ts`, per-type schemas, fixed signature vectors, Platform mirror and SQL registry to accept `commerce_order` plus exact event types in shared v1. Preserve raw-body HMAC verification, freshness/replay controls, durable acknowledgement and altered-duplicate rejection. Extend `notification_event_inbox`/outbox constraints where current aggregate/type checks require it. Add no order event producer ahead of the compatible receiver rollout.

Recipient validation checks the authoritative order buyer and current canonical link; signed producer metadata alone cannot select an unrelated account. Merchant/admin recipients use separate scoped routing, not member fanout. Add typed deep link `commerce_order` with order ID; navigate through sign-in and recheck ownership. No bearer token, PIN, payment reference or private attachment in notification preview.

Register transactional order updates/preferences. Reminders deduplicate by deadline version and suppress after state changes. Exactly one notification journey owns each event/recipient: actual Miles credit/reversal uses existing miles events, while order completion can say rewards are pending. Send-attempt checks respect account/resource activity, preferences, expiration and current relevance. Worker retry/dead-letter operations preserve event and incident history.

## Admin follow-up and appeals

New authenticated admin destinations: `/commerce/incidents`, `/commerce/orders/[id]`, `/commerce/issues/[id]`. Add named read/intake/follow-up permissions to existing support/ops roles as appropriate; actions that decide an appeal, adjust a reward, restrict or restore ordering are real active Super Admin only.

Server guard must reject `session.openAccess`, synthetic IDs, inactive/changed role and missing credentials on every privileged route, even if `requireAdminSession` returns role super_admin. Do not reuse broader subscription-payment finance permission. Ordinary admin follow-up is separate from the guarded accounting decision endpoint. System tests must prove a hidden button is not the permission enforcement.

Admin requests cross into Platform through the dedicated signed commerce-admin gateway. MiniMiles verifies real iron-session and active role, signs actual admin ID with per-request freshness/replay metadata; Platform independently verifies HMAC and re-reads shared `admin_users`. Keep key sets separate from notification keys. No arbitrary actor/role supplied by the browser. Decision writes and ledger effects are Platform atomic commands.

Incident list shows merchant/branch, order, trigger, age, payment state, delivery failures, priority, assigned operator and follow-up history. Reading a notification does not acknowledge a task; acknowledging does not resolve payment. Provide assign, acknowledge, contact-attempt note and close-with-outcome. Payment review overdue has priority; repeated merchant incidents are visible for follow-up. Immediate issue alerts link the existing case. A refund report is not a confirmed refund and cannot unlock reward/voucher actions by UI assertion.

Before pilot, configure an actual admin recipient group and operational owner. Dashboard notifications and persistent queue are the required baseline; email/push is additional delivery only after recipient/channel validation. Scheduled job success is not evidence that an admin device received anything.

## Schema ownership and rollout

Platform owns commerce domain migrations. MiniMiles migrations cover member notification registry/ingest additions and admin-facing safe projections only where they are MiniMiles-owned; any FK dependency on commerce tables ships after Platform domain tables. Use additive schema and a feature matrix to avoid mutually dependent deployment:

1. Platform additive tables/commands and commerce event schema support, producers disabled.
2. MiniMiles compatible receiver/contracts/admin gateway client and safe reads, traffic disabled.
3. Both repositories' adapter tests against the same shared fixture.
4. Platform deadline/outbox workers, MiniMiles consumers and admin incident projection, canary events only.
5. Native/merchant paired canary, then allowlist order admission.

Add flags for order admission, merchant cohort, discovery and imports. Turning admission off leaves order reads, reference reporting, issues/refunds and processing on. Do not roll back live schema destructively. Migration replay manifest must be updated explicitly at both repositories' actual current heads; this Phase 0 baseline added Platform 173–192 files present on disk without pretending missing sequence numbers exist.

## Tests and acceptance

Unit/route: actor resolution and ownership, strict command fields, idempotency-key forwarding, typed conflicts, redaction, synthetic/admin/finance-role denials, notification signature vectors, current order relevance and uncertain-network retry. Read the applicable native/admin working agreements and design skills before UI implementation.

Integration: signed event acceptance once, altered duplicate rejection, recipient ambiguity/quarantine, failed delivery recovery, admin deadline incident dedupe, wrong account deep links and latest-version projection. Paired journeys cover prepaid delivery, cash pickup, M-Pesa handover-before-review, two revisions and third rejection, last-unit conflict, paid cancellation and merchandise-only refund, spent-Miles reversal offset and app restart after each stage.

Actual direct-order concurrency/ledger tests require Phase 1 domain functions; existing Phase 0 foundation tests establish dependencies only. Browser/native UI checks and physical push delivery belong to the built pilot release, not a design-only completion claim.

Release gates: Platform prerequisites applied, real deployment migration/function inventory compared to local evidence, production signing/worker configuration checked without exposing secrets, named admin follow-up recipient/on-call roster, and paired device delivery proof. No order admission until all lifecycle failure paths are accessible.

## Shared notification RPC compatibility requirement

The read-only deployed schema inventory exposes Platform notification claiming, while Hub migration 130 is not exposed. A local signature-only coexistence probe confirmed that adding Hub's defaulted `claim_notification_event_jobs(integer,text,interval)` beside Platform's `claim_notification_event_jobs(text,integer)` makes Platform's two-named-argument call ambiguous. Before deploying Hub ingest, use distinct Hub names `claim_hub_notification_event_jobs` and `complete_hub_notification_event_job` in the Hub migration, worker and tests; preserve the Platform outbox functions unchanged. Add a combined-schema test that executes both paths by named arguments. Do not ship migration 130 as currently named without this fix. This is a Phase 1 prerequisite found by Phase 0, not proof that live delivery already works.
