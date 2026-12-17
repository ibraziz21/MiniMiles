# Online Orders Platform implementation spec

Status: Phase 0 handoff baseline, 2 December 2026. Target repository: Akiba-Platform. No code or migrations in that repository have been changed by this handoff.

Governing references: [BDR-009](BDR-009-direct-buyer-to-merchant-orders.md), [shared contract v1](online-orders-shared-contract-v1.md), [architecture and phases](online-orders-upgrade-architecture-and-build-plan.md).

## Problem and resulting behavior

Customers request an order before paying the merchant directly. Merchants in `packages/dashboard-merchant` agree terms, acknowledge payment, fulfil goods and respond to issues. The shared database coordinates stock, vouchers, handover, rewards and admin follow-up. Existing till redemption combines voucher redemption with immediate Miles, so it cannot implement the new online timing unchanged.

Platform owns all new commerce schema, guarded transitions, billing/reward adapters, deadline jobs and merchant UI. MiniMiles owns buyer/Hub/admin experiences. The shared contract is the single payload/state/error authority. Keep this spec with the Platform implementation handoff until adopted in that repository; do not duplicate executable SQL in MiniMiles.

## Integration findings

- Merchant auth: `packages/dashboard-merchant/lib/merchant-auth.ts` and `ensure-merchant-profile.ts`; active partner membership is the authority, not metadata or mere Supabase sign-in.
- Branches: `merchant_locations` is partner-owned; migration 189 adds `store_code` and `purchase_events.location_id`. It is attribution, not a branch staff permission system.
- Existing catalogue: migration 047 `merchant_products` has mandatory `price_cusd`, and current product/media/voucher APIs still reference it. Build KES `commerce_products` with explicit integration, not a renamed currency field.
- Latest replayed voucher redemption: migration 163 `redeem_kes_voucher_and_award_atomic(TEXT,UUID,UUID,TEXT,TEXT,NUMERIC,TEXT,BOOLEAN,TIMESTAMPTZ)` calls `award_purchase_reward_v2` and expects presentation tokens. New online payment acknowledgement needs an ownership/hold-based redemption-only path.
- Quota: `check_and_consume_miles_quota(UUID,INTEGER)` handles included usage/overage; trial changes in 168/170 have a hard allowance and no overage.
- Reversal: `reverse_purchase_reward(UUID,TEXT,TEXT,TEXT,TEXT,NUMERIC,TEXT,TEXT,TIMESTAMPTZ,JSONB)` is idempotent and tracks usage reversal. Existing balance projection permits reversal-created deficits and future credit offsets.
- Notifications: 173 extends actual Miles receipts; 178 introduces general outbox limited to voucher aggregates/types; Hub and Platform validators must be widened before order events are produced.

## Schema changes

Allocate new migration numbers from the actual current head at implementation time, rather than reserving stale numbers in this document. New objects use a commerce prefix. Use UUID primary keys, timestamptz, checked integers for minor units, foreign keys and explicit service/participant read permissions.

| Group | Required schema |
|---|---|
| Catalogue | commerce_products, commerce_product_variants, commerce_product_media, commerce_import_jobs/rows; publication/version/availability; KES prices; merchant/location linkage |
| Inventory | commerce_inventory_balances/movements/reservations; product or variant stock key; unique order-line reservation and consume/release keys; adjustment reason |
| Aggregate | commerce_orders, commerce_order_quotes/items; independent state dimensions, accepted quote, version, policy snapshot, payment destination snapshot, deadlines and receipt/completion method |
| Payments | commerce_payment_submissions/reviews plus shared normalized reference ownership registry; retained corrected references and ownership conflict resolution audit |
| Handover | commerce_handover_credentials/attempts/events; protected credential, attempt limits, single use and revocation |
| Issues | commerce_issues/messages/evidence/refund_reports/appeal_decisions; durable merchant/admin incidents, assignments and contact history |
| Voucher | commerce_voucher_reservations; unique active reservation for an issued voucher, original rules/expiry and restoration lineage |
| Accounting | commerce_accounting_effects, reward commitment and award/refund linkage; pending delivery state, original usage-period reference and unique effect key |
| Reliability | commerce_command_receipts/events, deadline jobs/leases, merchant/admin notification jobs and admin-gateway replay registry; general outbox extensions |

New order FK to products uses restrictive deletion/history preservation. Existing legacy tables remain historical and retain their own APIs. New RLS denies anonymous order reads; authenticated participant reads use safe projections or APIs. Revoke PUBLIC execution on security-definer functions and set controlled search paths. Store action facts append-only where appropriate.

## Command implementation

Implement a domain command entry point and narrow named wrappers, not unrestricted table mutation from routes. Lock order first, then shared resources in a documented deterministic order (voucher, inventory sorted by key, subscription and canonical balance where needed). Reuse that ordering in job commands. Where existing ledger/RPC lock order differs, document the actual dependency and use bounded transaction retry; test deadlock recovery rather than assuming order locks serialize all shared resources.

Every command checks actor, aggregate version, policy/deadline and permitted state, writes business effects/command receipt/events/outbox atomically, and returns a role-safe snapshot. Creation uses actor/key advisory locking or a command-receipt unique constraint to serialize the absence of an order. Reference registry uniqueness must cover every supported direct order regardless of merchant. Keep the registry abstraction compatible with other reference writers before claiming global Akiba uniqueness; do not rewrite unrelated subscription payment references as shopper evidence.

Reserve tracked stock on acceptance or revised terms being sent, not cart creation. Reject all lines if any stock is unavailable. Counterproposal substitutions atomically transfer holds. Dispatch consumes delivery stock; collection consumes pickup stock. Cancellation releases only unconsumed holds; refunded dispatched goods require explicit return disposition before restock. Expiry/revision commands release stock/voucher once, except paid/payment-claimed orders use issue reconciliation.

Two sent merchant revisions maximum; transaction count guard prevents two concurrent third revisions. Quote must define dispatch/ready time and pickup collection duration. Persist extension proposals; only buyer approval changes a committed deadline. Owner/admin staff can manage the partner's locations; other roles are denied initially. Delivery delegation is optional later functionality requiring an explicit order grant, not a launch blocker.

## Voucher adapter

Add server-validated online eligibility, default off, merchant funding checks and explicit product/category eligibility resolution against the new product IDs. Snapshot fixed/percent/free-item benefit rules; calculate in minor units and cap at merchandise basis. Handle zero merchandise net without generating an invalid positive purchase reward.

Reservation is not redemption: one active online hold must block another online request and every in-store presentation/redemption writer. Add the reservation check to the latest presentation, redemption and claim/void paths under the same issued-voucher lock. Do not rely on hiding the voucher in the app. Define no drift between scan preview and redemption. Existing Akiba-funded reservation tables reserve funding, not order usage, and must not be reused by name alone.

On acknowledgement redeem via new redemption-only function, recording online channel, owner, accepted discount and order linkage; no till proof, immediate Miles or reimbursement payable. Orders preserve a valid accepted hold through payment review even if the original voucher expires meanwhile; no new order can claim it. Restoration following confirmed merchandise refund reinstates the original entitlement rules and expiry (seven days if already expired), linked once to original redemption. Reconcile offer caps and any changed template publication state explicitly; do not mint a generic new unrestricted voucher.

## Rewards billing and reversal adapter

New `complete_commerce_reward_atomic` validates stored eligible completion, canonical recipient and accepted rate snapshot. Idempotency key `commerce:{orderId}:award` links one purchase/reward/ledger and quota consumption transaction. Use shared rate calculation and quota/reversal primitives with guarded online context. Do not call current award RPC with forged occurredAt to select an old rate or spoof a merchant_scan source. Preserve completedAt and rate snapshot separately. Zero eligible spend records explicit zero Miles without calling positive-amount-only award code.

Ordinary paid allowance exhaustion uses existing overage. No standalone quota call outside the award transaction; otherwise a retried worker could bill twice. Use subscription's successful-award usage period and retain its ID for reversal. Paid pilot admission excludes suspended/cancelled/no-subscription and trial-only merchants, whose existing no-overage terms cannot be silently bypassed. Post-agreement suspension leaves the promised award pending entitlement review and raises an admin incident; define resolution through reactivation or an explicit audited Super Admin decision without an unapproved billing bypass.

`confirm_commerce_refund_atomic` consumes buyer confirmation or Super Admin decision, verifies exact refundable merchandise amount, restores voucher and schedules/calls reward reversal once. Purchase basis excludes delivery, so full merchandise refund reverses the whole order award despite retained delivery fees. Already-spent Miles may make net ledger negative; future credits offset it. No parallel debt debit. If a refund completes before award, cancel pending award; if award wins first, reverse it once. Serialize this race on the accounting/order effect.

## Merchant and admin API adapters

Merchant `/api/merchant/commerce` routes use verified Supabase user plus active membership; add named helpers such as canManageCommerceProducts, canReviewCommercePayment and canFulfilCommerceOrder (owner/admin initially). Never reuse developer-inclusive till permission for online cash acknowledgement.

A trusted Platform participant gateway accepts forwarded user JWT and revalidates Supabase identity, membership and ownership before commands. MiniMiles admin sessions cannot masquerade as Platform internal-admin sessions: implement the separate signed commerce-admin gateway in the shared contract, re-read actual active shared `admin_users` role and audit actor. Signatures prevent untrusted callers inventing an admin ID; database service-only privileges prevent direct participant bypass.

Merchant dashboard adds Orders/Products navigation, availability toggle, inbox queues, draft/import/photo flow, account-bound quotes, quote revision diff, payment review, cash acknowledgement, dispatch/pickup/PIN and issue responses. Display overdue review prominently with the admin follow-up state. All actions derive from API allowedActions and refresh on stale conflict. Never display buyer PIN through merchant read APIs.

## Workers and notifications

Add protected `/api/internal/commerce-deadline-worker` on Platform API host, every minute; deploy only after schema and read-side compatibility. It claims leases and invokes the same domain command guards. Deadline processing covers 30-minute response/review, quote/prepaid expiry, fulfilment/collection follow-up, warning and delivery auto-completion. Late acknowledgement after the 72-hour dispatch deadline still requires a buyer warning before automatic timeout closure; proposed safety default is a fresh 24-hour warning window, subject to pilot review.

Extend existing Platform event outbox and HMAC sender for commerce aggregates; widen type constraints and mirrored schemas first. Actual reward notifications remain in existing Miles outbox. Separate merchant/admin adapters persist their own jobs/recipient scope; member outbox success alone cannot mark admin or merchant notified. Dashboard in-app incident visibility is required at pilot; merchant push capability must be proven or an explicit fallback configured. Never claim SMS without configured delivery support.

Operational incidents are created atomically at the breach, can be assigned/contacted/closed, and remain auditable after the underlying order changes. Request expiry does not erase the merchant problem. Payment incidents are higher priority. Redact secrets from worker errors.

## Build sequence and tests

1. Schema/core commands plus authorization, idempotency and action projections. Gate traffic off.
2. Stock/voucher holds and cross-channel reservation guards; atomic race tests.
3. Payment/handover/issues/refunds and accounting adapters; live service delivery still off.
4. Deadlines/outbox, incident routing, signed admin gateway; lease/retry/failure tests.
5. Merchant UI against the same contract and paired MiniMiles flows.

Required database fixtures are those in shared contract v1 plus: zero net merchandise, held voucher expiry, in-store scan competing with online hold, trial exhaustion, suspension after agreement, invoice period close racing award, refund after invoice issuance, concurrent canonical merge/reward, admin gateway replay/alteration and worker restart. Test a clean migrated fixture and upgrade fixture with legacy commerce data. Do not describe the new lifecycle as implemented based on existing foundation tests alone.

Release gates: domain tests pass, migrations applied before clients, no cross-role access, supported merchant/admin delivery channel configured, named on-call/admin recipient roster, deployed schema/RPC definitions compared to tested hashes, and canonical shared migration dependency manifest approved. No provider shopper-payment or merchant-payout integration is introduced.

## Shared notification RPC compatibility requirement

The read-only deployed schema inventory exposes Platform notification claiming, while Hub migration 130 is not exposed. A local signature-only coexistence probe confirmed that adding Hub's defaulted `claim_notification_event_jobs(integer,text,interval)` beside Platform's `claim_notification_event_jobs(text,integer)` makes Platform's two-named-argument call ambiguous. Before deploying Hub ingest, use distinct Hub names `claim_hub_notification_event_jobs` and `complete_hub_notification_event_job` in the Hub migration, worker and tests; preserve the Platform outbox functions unchanged. Add a combined-schema test that executes both paths by named arguments. Do not ship migration 130 as currently named without this fix. This is a Phase 1 prerequisite found by Phase 0, not proof that live delivery already works.
