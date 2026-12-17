# BDR-009 — Direct buyer-to-merchant orders

**Status** Accepted
**Date** 2026-11-18
**Decision owner** Ibrahim

Related documents include the [online merchant orders draft](online-merchant-orders-spec.md), [BDR-006 on funded vouchers](BDR-006-multi-merchant-funded-vouchers.md), and [BDR-008 on the welcome offer](BDR-008-new-user-welcome-offer.md). This decision governs the two forthcoming implementation specs for Akiba-Platform and MiniMiles. Reconcile the earlier draft with this record before implementation.

## Purpose

Allow customers to order from businesses through Akiba, use eligible vouchers, and receive Miles automatically when an eligible order completes. Merchants manage products, orders, payment acknowledgements, and fulfilment in their existing dashboard. Each order belongs to one merchant and one authenticated buyer.

## Money flow and payment evidence

Customers pay the merchant directly using the merchant’s own payment details, either before dispatch or at delivery or pickup. Merchants handle settlement, fulfilment, returns, and refunds. Akiba’s role is order coordination, recording payment acknowledgements, rewards accounting, and appeal review. Payment initiation, Daraja, escrow, and refund execution are outside the agreed launch scope.

The merchant accepts the order after checking availability and confirming delivery or pickup terms. Payment instructions appear once both sides agree to the final terms. Merchant revisions require buyer approval before the revised amount becomes payable.

For M-Pesa, the buyer submits a transaction reference and the merchant checks the reference and amount against their own payment records. A normalized reference can belong to only one order across Akiba. A rejected reference requires a reason. Allow one corrected submission, then open an issue on a second rejection. Cash collection is acknowledged by the merchant and carries a lower evidence tier.

These are records of the parties’ statements. Independently verified payment requires an additional evidence source and a separate decision. Online orders stay outside verified visits and in-store recommendations. Coordinate classification with the shared purchase-evidence function owned by Akiba-Platform.

## Launch scope and navigation

Launch both entry points through the same order lifecycle.

- Buyers order products from a merchant’s Shop.
- Merchants create account-bound quotes for customers whose order started on WhatsApp, Instagram, or another channel. The buyer reviews and accepts the quote in Akiba.

Merchant Home links to Orders and Products. Orders has a dedicated navigation destination, action queues, and access to all orders. Multiple concurrent orders retain separate references, buyers, payment states, and next actions.

Product creation uses short guided steps. Editing opens the relevant product section directly. CSV and Excel import creates drafts, followed by photo completion and publication. Products become available to buyers only after publication and ordering eligibility checks.

The buyer flow includes product discovery on Explore, merchant Shop, order review, order detail, and Profile → Orders. Search appears above the compact active-order card on Explore. The delivery PIN appears on the active order detail screen. Pass remains the in-store QR destination.

Launch handles whole orders. Partial fulfilment and partial refunds are outside the agreed scope.

## Stock, deadlines, and cancellation

Reserve tracked stock when the merchant accepts the order. Retain that reservation while revised terms await buyer approval. Acceptance of competing orders must respect available stock atomically. A stock conflict gives the merchant a route to revise or reject the affected request.

For prepaid orders, the payment deadline is two hours after final terms are accepted. A submitted payment reference or buyer report of payment pauses ordinary unpaid expiry and routes the order for review. Release stock on rejection, unpaid expiry, or cancellation. For paid orders and unresolved payment issues, reconcile the outcome before releasing stock or closing the order. Accepted pay-on-delivery orders retain their reservation through fulfilment or cancellation.

The buyer can cancel directly until payment is submitted or dispatch is recorded, whichever happens first. A recorded report of payment also moves cancellation into review. After that point, the buyer requests cancellation and the parties resolve payment and fulfilment through the issue process.

The implementation specs must define merchant acceptance and revised-quote response deadlines, review reminders, and pickup expiry. Those exact durations remain pending.

## Handover and completion

The merchant records dispatch or pickup readiness. The buyer confirms receipt through **I received it** or shares a single-use four-digit PIN at handover for the merchant or authorized delivery staff to enter. Keep PIN access scoped to the order participants and rate-limit attempts.

Track payment acknowledgement, handover, and issues independently. If handover is recorded before payment is acknowledged, display **Handover confirmed · Waiting for payment confirmation**.

An order completes when payment is acknowledged and handover is confirmed, provided no issue is open. An undisputed dispatched delivery can also auto-complete 72 hours after dispatch if payment is acknowledged. Warn the buyer before that deadline and provide **Report a problem**. Retain the completion method for support and accounting. Pickup readiness alone does not start the delivery auto-completion clock.

## Vouchers and Miles

Reserve an eligible merchant-funded voucher at order creation. Recheck eligibility when the final quote changes. Redeem the reservation when the merchant acknowledges payment. Release an unused reservation on rejection, unpaid expiry, or cancellation after resolving any payment issue.

After a full cancellation and confirmed refund, restore the redeemed voucher with its original expiry. If that expiry has passed, give seven days from restoration. Preserve merchant restrictions and record restoration once. Define refund confirmation through the appeal and refund process below.

Award merchant-funded Miles automatically on eligible completion using the existing Miles rates and applicable rules. Open issues hold pending awards. Reconcile cancellation and refund outcomes with any awarded Miles and voucher restoration through idempotent accounting.

Akiba-funded welcome subsidies and referral payouts are outside this online pilot. Independently verified evidence and additional abuse controls would require a separate decision before enabling that value. Monitor repeated buyer–merchant pairs and linked-account activity, including cash orders.

## Issues, refunds, and appeals

Provide a third-party appeal queue in the Akiba admin dashboard. Buyers and merchants can submit their accounts and supporting evidence. Akiba support handles intake and communication. An authorized reviewer owns each case and records an auditable decision.

Reviewers can request a response from either party, record payment acknowledgement or an agreed cancellation, track a merchant-reported refund, and close a case as resolved or unresolved. They can hold, release, or reverse Miles and restore vouchers under the agreed rules. Documented abuse can lead to restrictions on ordering access under the applicable admin permissions.

Merchants send refunds directly to buyers outside Akiba and record the reference. Buyers confirm receipt or report that the refund has not arrived. A merchant’s refund report leaves the issue open pending buyer confirmation or an authorized reviewer’s evidence-based decision. Closing a case as unresolved preserves the case history and its explicit rewards outcome. It does not record a confirmed refund.

Akiba can request and track a refund. Payment recovery remains between buyer and merchant. Communicate that boundary in the order and issue flows.

The specific admin role authorized to decide appeals and adjust rewards remains pending. Define that permission and the review procedure before enabling appeal actions.

## Repository ownership and implementation handoff

Produce one implementation spec per repository, linked to this BDR and sharing a single contract for states, payloads, permissions, errors, and acceptance criteria.

| Repository | Responsibilities |
|---|---|
| Akiba-Platform | Own shared schema and migrations, guarded order transitions, atomic stock holds, reference uniqueness, voucher and Miles accounting, expiry and completion jobs, and audited appeal decisions. `packages/dashboard-merchant` owns merchant flows: Orders and Products, product entry and import, account-bound quotes, payment acknowledgement, fulfilment, PIN entry, and issue responses |
| MiniMiles | Own buyer app flows, Explore discovery, Hub order API routes and native contracts, admin appeal interfaces, and order notifications |

Assign each shared database function one owner. Coordinate changes with the existing purchase-evidence, voucher, reward, dispute, and notification systems. Deploy shared database support before enabling dependent application traffic.

The merchant research will inform pilot recruitment and rollout. Record any change to the accepted launch scope in this BDR before carrying it into implementation.

## Amendments

**2026-12-01 — Merchant dashboard ownership.** Merchant flows move from MiniMiles to Akiba-Platform `packages/dashboard-merchant`, which is the maintained merchant dashboard; no MiniMiles package serves merchants. MiniMiles keeps buyer, Hub API, notification and admin appeal work. Launch scope is unchanged. See the [Online Orders build plan](online-orders-upgrade-architecture-and-build-plan.md).

**2026-12-01 — Response times and cash rewards.** Merchant response must occur within 30 elapsed minutes of an order request. Payment review is due within 30 elapsed minutes of a payment submission or report; an overdue review triggers enhanced merchant notification and follow-up, without treating the payment as rejected or allowing ordinary unpaid expiry. Notification cadence and escalation mechanics remain to be agreed in the implementation contract. Miles awards on eligible completion and eligible voucher redemption are required in the initial pilot for cash as well as M-Pesa. Cash rewards are not deferred. Existing merchant funding and issue/refund reconciliation rules remain applicable.

**2026-12-01 — Admin merchant follow-up notifications.** Notify authorized Akiba admin operations/support when a merchant misses the 30-minute order-response or payment-review deadline, alongside merchant escalation. Explicit problem reports and a second payment-reference rejection also notify admin immediately. Link each notification to a durable, deduplicated follow-up incident or existing issue, with assignment, merchant contact history and resolution tracking. Admin notification or acknowledgement does not itself confirm payment, resolve an issue or change rewards.

**2026-12-01 — Quote revisions, refund scope, authority and Miles shortage.** Buyers have two hours to respond to revised terms; merchants may issue at most two revisions per order. Whole-order refunds exclude delivery fees and refund the merchandise cash amount after applied voucher discounts. Akiba-assisted refund requests will have a limited window; its duration, start event and treatment of open cases remain pending. Appeal decisions, reward adjustments and restriction/restoration of ordering access are Super Admin only. Included merchant Miles shortages use usage overage rather than excluding completion rewards. Billing integration details and already-spent Miles reversal remain to be settled.

**2026-12-01 — Starting refund and fulfilment defaults.** The initial Akiba-assisted merchandise refund request window is seven days from confirmed receipt, excluding delivery fees. Cases opened in time remain supported until resolved; non-delivery and payment issues remain actionable while unresolved. Later new refund requests are handled directly between buyer and merchant. On confirmed refund, reverse awarded Miles and offset any already-spent shortfall against future Miles earnings without charging buyer money. Accepted quotes carry promised fulfilment and applicable pickup collection deadlines. Missed fulfilment deadlines notify buyer, merchant and admin; buyers may approve an extension or request cancellation, with paid orders using refund handling. Expired unpaid pickups may close safely; prepaid pickups enter follow-up without automatic payment forfeiture. Exact default durations remain implementation details. These starting policies may be revised through build/test evidence with explicit decision updates.
