/** Phase 0 evidence against actual shared-schema migrations, not a new order engine. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import { resolve } from "path";
import { replayAll, REPO_ROOT } from "./helpers/platformReplay";

const config = {
  host: process.env.PG_HOST ?? "127.0.0.1",
  port: Number(process.env.PG_PORT ?? 5432),
  user: process.env.PG_USER ?? "postgres",
  database: "postgres",
};
let pool: pg.Pool;
const reportPath = resolve(REPO_ROOT, "output/verification/online-orders-phase0/database-report.json");

beforeAll(async () => {
  // A named disposable database; never run against a supplied production URL.
  const replay = await replayAll("online_orders_phase0_test", config);
  pool = replay.pool;
  mkdirSync(resolve(REPO_ROOT, "output/verification/online-orders-phase0"), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(replay.report, null, 2));
  expect(replay.report.failures, "recorded baseline replay failures").toEqual([]);
  expect(replay.report.manifestDrift, "review manifest drift before trusting replay").toEqual([]);
}, 60000);
afterAll(async () => { await pool?.end(); });

describe("online orders Phase 0 existing foundations", () => {
  it("maps authenticated buyer, canonical identity, merchant membership and location ownership", async () => {
    const buyer = randomUUID(), merchant = randomUUID(), outsider = randomUUID();
    const email = `phase0-${buyer}@example.com`;
    await pool.query("INSERT INTO auth.users(id,email) VALUES($1,$2)", [buyer, email]);
    // Auth identity triggers may already have created the canonical link.
    await pool.query("INSERT INTO identity_links(canonical_id,identity_type,identity_value) VALUES($1,'email',$2) ON CONFLICT(identity_type,identity_value) DO NOTHING", [randomUUID(), email]);
    const identity = await pool.query("SELECT canonical_id FROM identity_links WHERE identity_type='email' AND identity_value=$1", [email]);
    const canonical = identity.rows[0].canonical_id;
    await pool.query("INSERT INTO hub_user_canonicals(hub_user_id,canonical_id) VALUES($1,$2) ON CONFLICT(hub_user_id) DO NOTHING", [buyer, canonical]);
    await pool.query("INSERT INTO partners(id,name,slug,type,status) VALUES($1::uuid,'Phase 0','phase0-'||$1::text,'merchant','active'),($2::uuid,'Other','phase0-'||$2::text,'merchant','active')", [merchant, outsider]);
    await pool.query("INSERT INTO partner_users(partner_id,user_id,role,status) VALUES($1,$2,'owner','active')", [merchant, buyer]);
    const location = await pool.query("INSERT INTO merchant_locations(partner_id,name,address_line_1,city) VALUES($1,'Pickup','Test street','Nairobi') RETURNING id", [merchant]);
    const own = await pool.query("SELECT l.id FROM merchant_locations l JOIN partner_users pu ON pu.partner_id=l.partner_id AND pu.status='active' JOIN hub_user_canonicals hc ON hc.hub_user_id=pu.user_id WHERE pu.user_id=$1 AND hc.canonical_id=$2 AND l.id=$3 AND l.partner_id=$4", [buyer, canonical, location.rows[0].id, merchant]);
    expect(own.rowCount).toBe(1);
    const other = await pool.query("SELECT id FROM merchant_locations WHERE id=$1 AND partner_id=$2", [location.rows[0].id, outsider]);
    expect(other.rowCount).toBe(0);
  });

  it("identifies the current voucher RPC as coupled redemption and reward issuance", async () => {
    const { rows } = await pool.query("SELECT pg_get_functiondef('redeem_kes_voucher_and_award_atomic(text,uuid,uuid,text,text,numeric,text,boolean,timestamptz)'::regprocedure) AS body");
    expect(rows[0].body).toContain("award_purchase_reward_v2");
    expect(rows[0].body).toContain("voucher_redeemable_by_partner");
  });

  it("offsets spent-Miles reversal against future earnings while denying further overspend", async () => {
    const canonical = randomUUID();
    const credit = (amount: number) => pool.query("INSERT INTO miles_ledger(canonical_id,amount,direction,source_type,source_id,on_chain) VALUES($1,$2,'credit','merchant',$3,false)", [canonical, amount, randomUUID()]);
    await credit(20);
    await pool.query("INSERT INTO miles_ledger(canonical_id,amount,direction,source_type,source_id,on_chain) VALUES($1,50,'debit','reversal',$2,false)", [canonical, randomUUID()]);
    const balance = async () => Number((await pool.query("SELECT balance FROM miles_member_balances WHERE canonical_id=$1", [canonical])).rows[0].balance);
    expect(await balance()).toBe(-30);
    await expect(pool.query("INSERT INTO miles_ledger(canonical_id,amount,direction,source_type,source_id,on_chain) VALUES($1,1,'debit','merchant',$2,false)", [canonical, randomUUID()])).rejects.toThrow(/INSUFFICIENT_MILES/);
    await credit(40);
    expect(await balance()).toBe(10);
  });

  it("has the actual reversal RPC and billing usage close function", async () => {
    const { rows } = await pool.query("SELECT proname FROM pg_proc JOIN pg_namespace n ON n.oid=pronamespace WHERE n.nspname='public' AND proname IN ('reverse_purchase_reward','close_subscription_usage_period','check_and_consume_miles_quota','purchase_visit_evidence')");
    expect(new Set(rows.map(r => r.proname))).toEqual(new Set(["reverse_purchase_reward", "close_subscription_usage_period", "check_and_consume_miles_quota", "purchase_visit_evidence"]));
  });
});
