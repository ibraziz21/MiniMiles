# Online Orders Phase 0 verification

Checked: 2 December 2026. Scope: cross-repository source inventory, disposable PostgreSQL tests and read-only metadata from the shared project configured in local app environments. No live order, payment, voucher, billing or notification write was performed.

## Results

| Check | Result | What it establishes |
|---|---|---|
| Cross-repository migration replay | 250 selected migrations applied; zero failures, drift or stale skips | The explicit shared test baseline now includes current Platform files 173–192 present on disk |
| New Phase 0 database foundation tests | 4 passed | Sanitized buyer/canonical/partner/location joins, actual coupled voucher RPC, required accounting RPCs and reversal/future-credit behavior |
| Existing Hub notification ingest database tests | 35 passed | Durable deduplication, altered duplicates, recipient resolution/quarantine, leasing/retry, registry and access restrictions on that test scaffold |
| Existing Platform database tests | 54 passed across billing overage, anniversary, Miles balance integrity and identity merge | Included/overage usage, period behavior, concurrency and immutable identity/balance transfers on the replayed baseline |
| Existing Hub unit/route tests | 111 passed across 7 files | Actor/auth behavior, purchase channel classification, event HMAC/contract, ingest/worker routes and legacy commerce retirement |
| Existing secondary-merchant voucher accounting | 48 passed | Cross-merchant redemption, funding, permissions, replay/concurrency, batching and statement pagination against the updated manifest |
| New contract fixture checks | 3 passed | Synthetic refund/reward arithmetic, elapsed-time examples and fixed commerce-event HMAC compatibility; not the unbuilt domain engine |
| RPC coexistence probe | Reproduced ambiguous-function error; transaction rolled back | Current Hub claim signature cannot safely coexist with Platform's named two-argument call |
| Shared live project metadata | Four configurations point to one project; OpenAPI request succeeded | Identity, voucher, ledger, billing, location and general Platform outbox shapes are exposed in that configured project |
| Active Super Admin aggregate count | 3 active accounts | A role-based recipient pool exists; no identities, addresses or credentials were recorded |

Total passing automated checks: 255. The signature coexistence probe is a separate diagnosis, not included in that total. Early fixture failures were corrected (auth-trigger-created identity and explicit UUID parameter typing), and the final listed suites passed. A subsequent 7-failure financial regression exposed a cluster-wide test role created without BYPASSRLS by another suite; replay scaffolding now explicitly restores Supabase’s service-role attribute and all 48 financial checks passed on rerun. No failure was waived or converted to a skip.

The original migration replay manifest omitted 15 newer Platform files. They were appended explicitly after source/dependency review, and replay passed as whole-file transactions. Historical exclusions remain visible in `migration-excluded.json`; this is not a claim that both repositories' entire history cleanly installs or that the manifest matches live applied-migration order. The existing `MIGRATION_ORDER_VERIFIED_AGAINST_PRODUCTION=false` flag remains unchanged. Member auth/profile scaffolds are synthetic, as documented in the replay helper; this is not a real user login or end-to-end session test.

## Live metadata boundary

The configured shared project exposes:

- `hub_user_canonicals`, `hub_user_profiles`, `partners`, `partner_users`, `merchant_locations` including `store_code`.
- `issued_vouchers` including Hub/canonical ownership and funding/rules snapshots; `spend_voucher_templates` without the new online eligibility field.
- `miles_ledger`, `miles_member_balances`, `partner_subscriptions`, `subscription_usage_periods`, `purchase_events`.
- `admin_users`, `merchant_notification_log`, `native_push_deliveries`, `web_push_jobs`, Platform `notification_event_outbox`.
- Expected award, reversal, quota, usage-close, purchase-evidence and current voucher-redemption RPC names/parameter lists.

OpenAPI does not expose Hub `notification_event_inbox`, `notification_type_registry`, `ingest_notification_event`, or new `commerce_orders`/`commerce_products`. Absence from OpenAPI can mean missing objects or schema-cache/exposure state; check the actual migration records before deployment rather than assuming which. Existing `claim_notification_event_jobs` exposure belongs to Platform's outbox and does not prove Hub inbox support.

This was metadata and an aggregate admin count only: no financial records, contact details, credentials or notification contents were exported. RPC definitions and deployed migration checksums were not accessible through this metadata endpoint. Local configuration alignment does not prove deployed application environment variables are identical.

Artifacts in `output/verification/online-orders-phase0/`: `database-report.json` and `live-metadata.json`. These are local verification outputs, not the shared schema source. Reproducible read-only inventory command: `node scripts/verify-online-orders-live-metadata.cjs`.

## Findings carried into implementation

| Finding | Required action and owner |
|---|---|
| Hub/Platform claim RPC collision | MiniMiles: distinct `claim_hub_notification_event_jobs` and `complete_hub_notification_event_job` names in Hub migration/clients/tests; combined-schema named-call test before deploy |
| Hub ingest not exposed live | MiniMiles: verify migration prerequisite shapes, deploy corrected ingest support and verify worker acceptance before enabling any commerce event producer |
| Existing voucher scan both redeems and awards | Platform: new online redemption-only adapter plus later completion award; guard all in-store writers against active online voucher holds |
| Stablecoin catalogue still has consumers | Platform: new KES commerce catalogue, explicit media/voucher product-scope integration, no silent reinterpretation |
| Included Miles shortage versus trial/suspension | Platform: paid usage overage; trial/no-overage and post-agreement suspension handled explicitly as in shared contract v1 |
| Two admin identity sources | Joint: commerce admin gateway bridges real MiniMiles admin session to shared active `admin_users`; never equate it with Platform internal-admin membership |
| Admin open-access synthetic super role | MiniMiles: deny synthetic sessions for every commerce appeal/reward/restriction command |
| Existing reversal deficit | Joint: reuse ledger debit and future-credit offset; show spendable/adjustment separately and test all spending readers |

## Worker routing and operational ownership

Source schedules: Platform API runs general notification/reward workers every minute and billing lifecycle every 15 minutes. MiniMiles Hub source runs event/push workers every minute and push receipts every 15 minutes. No existing commerce deadline worker is deployed by this Phase 0 work. New commerce deadlines belong to Platform API's every-minute protected worker; notifications are durable downstream consumers, not the deadline source.

Implementation recipient default: admin follow-up is a shared unassigned queue visible to authorized Ops Admins and Super Admins; all active Super Admins receive deadline/issue alerts. Operators explicitly claim incidents; only Super Admins decide accounting/appeals/restrictions. Merchant escalation targets active owner/admin members and their registered device/channel recipients. A merchant history endpoint does not prove those devices/channels are registered.

The recipient roster, signing configuration, deployed scheduler heartbeat and actual device/email delivery are not verified by source or metadata tests. They remain release gates for the built pilot. No person was assigned an incident or sent a test message during Phase 0.

## Phase 0 handoff versus pilot release

Phase 0 planning and foundation verification are complete locally: identity/storage choices, state/command/payload/error/permission contract, accounting keys, source/live gap inventory, elapsed clock defaults, both repository specs and test fixtures are available. Production readiness is not asserted.

Before pilot traffic: fix the RPC collision; deploy compatible Hub ingest and new domain migrations; verify applied schema/RPC definitions and signing keys; configure recipient/channel routing and named on-call cover; run the built lifecycle concurrency and paired app journeys; prove scheduler heartbeat and delivery on canary devices. These gates cannot be passed by testing functionality that does not exist yet and are explicit Phase 1/operational dependencies rather than undisclosed Phase 0 work.

## Reproduction

Disposable database port used: 55441, database `online_orders_phase0_test`. Run only against a disposable local instance. The foundation suite recreates its named database.

```sh
PG_HOST=127.0.0.1 PG_PORT=55441 PG_USER=postgres pnpm --filter @akibamiles/hub-page test:integration src/__tests__/integration/online-orders-phase0-foundations.test.ts src/__tests__/integration/notification-event-ingest.test.ts
```

In Platform `packages/api`, using that replayed database:

```sh
DATABASE_URL=postgresql://postgres@127.0.0.1:55441/online_orders_phase0_test pnpm exec vitest run --config vitest.db.config.ts __tests__/db/billing_overage.db.test.ts __tests__/db/billing_anniversary.db.test.ts __tests__/db/miles_balance_integrity.db.test.ts __tests__/db/identity_merge.db.test.ts
```

The test shell reported Node 20.19.1, below the repository's declared Node 22.13 minimum. These selected tests passed; use supported Node in CI before broad builds. No production build, native UI review or real delivery test was claimed.
