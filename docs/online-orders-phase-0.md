# Online Orders Phase 0 inventory and shared contract

Status: Phase 0 engineering handoff complete; pilot deployment gates remain\
Updated: 2 December 2026\
Decision: [BDR-009](BDR-009-direct-buyer-to-merchant-orders.md)\
Architecture: [Build plan](online-orders-upgrade-architecture-and-build-plan.md)

Phase 0 establishes the integration boundaries for direct merchant orders before shared migrations. The starting business policies are agreed. Exact implementation details can evolve through build and test evidence, with corresponding contract and decision updates.

## Decision register

| Policy | Starting decision |
|---|---|
| Merchant response | Accept, revise or reject within 30 elapsed minutes |
| Payment review | Within 30 elapsed minutes; overdue alerts go to merchant and admin; no automatic payment rejection |
| Revised terms | Two-hour buyer response; maximum two merchant revisions |
| Cash and M-Pesa | Eligible voucher redemption and completion Miles included from the pilot |
| Miles allowance shortage | Merchant usage overage; no dropped award because included allowance is exhausted |
| Refund scope | Whole-order merchandise cash amount after discount; delivery excluded |
| Assisted refund window | Seven days from confirmed receipt; timely cases continue; unresolved payment/non-delivery remains actionable |
| Spent Miles | Reverse award and offset shortfall against future earnings; no buyer money charge |
| Appeals and adjustments | Super Admin only, including ordering restriction/restoration |
| Fulfilment delays | Agreed deadline; notify all parties/admin, buyer-approved extension or cancellation/refund route |
| Uncollected pickup | Agreed collection deadline; safe unpaid closure, prepaid follow-up without forfeiture |
| Admin escalation | Durable follow-up incident for deadline breaches and immediate notification for reported issues |

## Source inventory

Paths beginning `Akiba-Platform/` are relative to the sibling repository `/Users/ibraziz21/Desktop/Work/Akiba-Platform`. Other paths are relative to MiniMiles. Source findings below are supplemented by the [verification report](online-orders-phase0-verification.md): 250 selected migrations replayed, 255 automated checks passed, and read-only metadata was checked against the configured shared project. No live business writes were performed.

| Area | Inspected source | Finding and required integration |
|---|---|---|
| Merchant session | `Akiba-Platform/packages/dashboard-merchant/lib/merchant-auth.ts` | Supabase verified user plus `partner_users` membership; session includes merchant auth ID, partner ID and role. Do not accept a merchant ID supplied by the browser as authority |
| Merchant permissions | Same auth module | Management generally owner/admin; redemption additionally allows developer. New order, cash/payment and fulfilment permissions need explicit helpers; do not inherit developer authority accidentally |
| Branch scoping | Merchant session interface | No branch claim; use partner-wide owner/admin permissions initially and validate each active `merchant_locations.partner_id` against that partner |
| Product persistence | `Akiba-Platform/supabase/migrations/047_merchant_products_and_store.sql`, `059_merchant_products_updated_at_fix.sql` | Mandatory stablecoin price and active voucher/media consumers confirmed; use new KES `commerce_products` as specified in shared v1 |
| Quota and overage | Platform migrations `048`, `051`, `094`; `packages/api/__tests__/db/billing_overage.db.test.ts` | `check_and_consume_miles_quota` and usage closure exist. Test source covers 2,000 issued against 1,500 included and 500 overage, with usage reset. Existing overage and anniversary database suites passed |
| Subscription state | `docs/akiba-platform-billing-policy-handoff.md` | Existing policy stops new Miles issuance on suspension. Shared v1 distinguishes ordinary paid overage from trial/suspension; preserve earlier promises as pending entitlement review rather than silently dropping them |
| Merchant notifications | `Akiba-Platform/packages/dashboard-merchant/app/api/merchant/notifications/route.ts` | Partner-scoped history reads `merchant_notification_log`; this proves history access, not push registration, retries or device delivery |
| Buyer identities | `packages/hub-page/src/lib/akiba/identities.ts` | Builds email/wallet identities for events; not an authorization substitute. Direct orders bind to canonical authenticated buyer identity |
| Purchase evidence | `packages/hub-page/src/lib/akiba/purchaseEarningChannel.ts` | Uses shared `purchase_visit_evidence` RPC. Direct orders must remain online and cannot emit merchant-scan evidence |
| Legacy orders | `packages/hub-page/src/app/api/shop/orders/route.ts`, `src/lib/directCommerceRetired.ts` | Existing GET/POST return 410. Introduce separate v1 direct-order endpoints and retain retired behavior |
| New notification ingest | `supabase/migrations/130_notification_event_ingest.sql` | Source defines durable inbox, quarantine, request deduplication, type registry and worker functions. Live OpenAPI does not expose Hub inbox/registry; corrected deployment and commerce type registration required before producers |
| Admin sessions | `packages/admin-dashboard/src/lib/auth.ts` | Real sessions refresh active role from `admin_users`; open-access mode returns synthetic `super_admin`. Privileged commerce commands must require real, active Super Admin and reject `openAccess` |
| Financial role precedent | `packages/admin-dashboard/src/lib/subscriptionPayments.ts` | Subscription decision roles include finance admin; do not reuse that broader role set for commerce appeals |

## Shared command contract

Platform owns migrations and transactional domain commands. Merchant adapters live in Platform `packages/dashboard-merchant/app/api/merchant`. MiniMiles owns Hub buyer adapters, native contracts, admin interfaces and notification orchestration. Keep one canonical commerce migration source in Platform; verify deployment coordination before applying it.

All mutations authenticate the actual caller, resolve resource ownership, validate a runtime schema, and invoke guarded domain commands. Caller input contains neither an authoritative actor role nor authoritative totals. A trusted adapter may pass actor context only after verification. Domain service permissions must prevent direct invocation that forges this context.

Request metadata: `idempotencyKey`, `expectedVersion`; quote actions also use `quoteRevision`. Store actor-scoped request hash and canonical result. Retries with identical content return the prior result; changed content under the same key fails. Domain event ID and aggregate version accompany successful mutations.

| Commands | Key atomic guarantees |
|---|---|
| create_request, create_account_bound_quote | Server quote and canonical buyer binding; correct voucher reservation timing; no stock hold for unaccepted cart |
| accept_request, revise_quote, accept_quote, decline_quote | Latest version, deadline and two-revision cap; all-or-none tracked stock hold; revalidated voucher and immutable agreed amount |
| submit_reference, report_payment_sent, review_payment, acknowledge_cash | Unique normalized reference ownership, one correction, reasoned rejection, paused unpaid expiry; voucher redemption once at acknowledgement |
| dispatch, mark_pickup_ready, confirm_receipt, redeem_pin | Payment timing guards, scoped credential access, one handover and completion effect; timeout never fabricates receipt |
| cancel, request_cancellation, open_issue | Lock against completion and expiry; protect paid/payment-claimed orders; hold reward effects during issues |
| record_refund, confirm_refund, decide_appeal | Merchandise-only refund basis; refund report distinct from confirmation; idempotent voucher and reward reconciliation |
| restrict_ordering, restore_ordering | Real active Super Admin; auditable reason; preserve existing-order resolution access |

Independent facts: agreement, payment, fulfilment, issue, refund and reward state. Orders also retain `completedAt`, `completionMethod`, `receiptConfirmedAt`, accepted quote and policy version. Seven-day eligibility uses confirmed receipt, not dispatch or timeout completion. Exact boundary comparisons use server timestamps and require tests at the deadline.

Read projections include safe current quote, state dimensions, deadlines, timeline, allowed actions, next action, reward status and version. Separate buyer-only PIN access. Error codes include stale version, quote expired, revision limit reached, stock conflict, voucher ineligible, reference already used, payment review required, action not allowed and real Super Admin required. Resource-conflict responses disclose no other order or participant.

## Notification contract

Commit events and outbox intent with the business transaction. Recipient adapters select authorized buyer, merchant and admin recipients; no arbitrary broadcast destination from client input. Deduplicate by event ID plus recipient, and reminder by order/deadline version.

| Event group | Routing |
|---|---|
| request_created; quote_revised; quote_agreed; request_closed | Buyer and relevant merchant recipients |
| payment_submitted; payment_claimed; payment_reviewed | Buyer/merchant according to next action |
| merchant_response_overdue; payment_review_overdue | Merchant escalation plus admin follow-up incident |
| dispatched; pickup_ready; handover_recorded; completion_due; order_completed | Appropriate buyer/merchant update without PIN/reference in preview |
| issue_opened; refund_reported; refund_confirmed; appeal_decided | Participants and authorized admin queue |
| reward_credited; reward_reversed | Buyer receipt and auditable ledger linkage, not a new verified-visit event |

Use a `commerce.` prefix in the agreed registry. Exact event names, per-type payload fields, envelope compatibility and signature fixture are specified in [shared contract v1](online-orders-shared-contract-v1.md). A minimal envelope contains event ID, schema version, order ID, aggregate version, merchant ID, canonical buyer ID, occurred-at time, type and permitted metadata. Admin follow-up is an incident lifecycle, distinct from notification read state. Delivery retries cannot duplicate cases, awards or invoices.

## Completed handoff

| Deliverable | Result |
|---|---|
| Shared contract | [Version 1](online-orders-shared-contract-v1.md): exact identifiers, APIs, command payloads, states, clocks, permission matrix, events, accounting keys and failure codes |
| Platform implementation spec | [Platform handoff](online-orders-platform-implementation-spec.md): schema/RPCs, billing and voucher adapters, merchant dashboard, workers and rollout |
| MiniMiles implementation spec | [MiniMiles handoff](online-orders-minimiles-implementation-spec.md): Hub/native contracts, buyer journeys, notifications/admin, permissions and rollout |
| Acceptance inputs | [Synthetic fixtures](fixtures/online-orders-v1.json): prepaid/cash/pickup, refunds, revisions, stock/payment/timeout races and fixed HMAC vector |
| Identity and branch mapping | Live exposed shape plus sanitized local database joins; partner-wide owner/admin permission initially, not invented branch delegation |
| Accounting integration | Existing reversal/overage primitives verified; separate redemption-only and completion adapters specified with once-only keys |
| Clock defaults | Elapsed 168-hour refund window, explicit promised fulfilment deadline, testing default 48-hour pickup window, unresolved paid cases retained |
| Notification/deployment inventory | Live metadata compared with source; missing Hub ingest exposure and reproduced RPC naming collision recorded with owners |
| Operational routing | Admin shared Ops/Super Admin queue; active Super Admin alert pool; merchant owner/admin recipients; real delivery remains a pilot gate |

The initial inventory above is retained as source context. Shared contract v1 supersedes its draft implementation choices, including reward commitment terminology and transport details.

## Scope of completion

The Phase 0 architecture, integration inventory, implementation contracts and local foundation checks are complete. The [verification report](online-orders-phase0-verification.md) records evidence and limitations. The Platform spec is staged here as a handoff; no sibling-repository code or migrations were changed.

Phase 1 must implement the new order domain and address the identified prerequisite defects. Before pilot traffic, verify live migration/function versions, signing/worker configuration, scheduler heartbeat, recipient roster/on-call cover and actual notification delivery. Missing live Hub ingest and the RPC collision are concrete deployment gates, not functionality assumed to work. These checks do not claim the new order engine, device delivery or a production rollout has been tested.
