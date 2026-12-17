/**
 * Integration tests for migration 129 (restore marketing push enqueue).
 *
 * 069 dropped 062's marketing branch from enqueue_web_push_job(), and 123 and
 * 125 copied that body forward, so admin campaigns queued notification rows
 * and never a push job. These tests run the real campaign RPC from 062 over
 * the trigger as it stands after 125 + 129, so the next redefinition of the
 * trigger that loses a branch fails here instead of in production.
 *
 * Requires a local PostgreSQL:
 *   pg_isready → should report "accepting connections"
 *   pnpm --filter @akibamiles/hub-page test:integration
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { readFileSync } from "fs";
import { resolve } from "path";

const { Pool } = pg;

const DB_NAME = "hub_marketing_push_enqueue_test";

const DB_CONFIG = {
  host: process.env.PG_HOST ?? "localhost",
  port: Number(process.env.PG_PORT ?? 5432),
  user: process.env.PG_USER ?? process.env.USER ?? "postgres",
  password: process.env.PG_PASSWORD ?? "",
  database: DB_NAME,
};

const MIGRATIONS = resolve(__dirname, "../../../../../supabase/migrations");
const MIGRATION_062 = resolve(MIGRATIONS, "062_web_push_campaigns.sql");
const MIGRATION_129 = resolve(MIGRATIONS, "129_restore_marketing_push_enqueue.sql");

// The 047 tables, as later migrations leave the columns these functions
// touch, with 047's trigger binding. 062 then adds web_push_campaigns, the
// campaign RPC and (temporarily) its own enqueue body, which 129 replaces —
// the same order production applied them in.
const SETUP_SQL = `
DROP SCHEMA IF EXISTS public CASCADE;
CREATE SCHEMA public;
GRANT ALL ON SCHEMA public TO public;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE notification_outbox (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_ref    text,
  hub_user_id uuid,
  template    text NOT NULL,
  category    text,
  deep_link   text,
  dedupe_key  text UNIQUE,
  metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE web_push_jobs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id       uuid NOT NULL UNIQUE REFERENCES notification_outbox(id),
  hub_user_id           uuid NOT NULL,
  status                text NOT NULL DEFAULT 'pending',
  attempts              integer NOT NULL DEFAULT 0,
  available_at          timestamptz NOT NULL DEFAULT now(),
  processing_started_at timestamptz,
  completed_at          timestamptz,
  last_error            text,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE web_push_deliveries (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid, status text);

CREATE TABLE hub_notification_preferences (
  hub_user_id       uuid PRIMARY KEY,
  marketing_enabled boolean NOT NULL DEFAULT false
);

CREATE TABLE web_push_subscriptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hub_user_id uuid NOT NULL,
  status      text NOT NULL DEFAULT 'active'
);

CREATE FUNCTION enqueue_web_push_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RETURN NEW; END $$;

CREATE TRIGGER trg_notification_outbox_enqueue_push
  AFTER INSERT ON notification_outbox
  FOR EACH ROW EXECUTE FUNCTION enqueue_web_push_job();
`;

let pool: pg.Pool;

async function withAdmin<T>(run: (admin: pg.Pool) => Promise<T>): Promise<T> {
  const admin = new Pool({ ...DB_CONFIG, database: "postgres" });
  try {
    return await run(admin);
  } finally {
    await admin.end();
  }
}

async function optedInMember(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("SELECT gen_random_uuid() AS id");
  const id = rows[0].id;
  await pool.query("INSERT INTO hub_notification_preferences (hub_user_id, marketing_enabled) VALUES ($1, true)", [id]);
  await pool.query("INSERT INTO web_push_subscriptions (hub_user_id) VALUES ($1)", [id]);
  return id;
}

async function createCampaign(key: string): Promise<{ queued: number }> {
  const { rows } = await pool.query<{ queued_count: number }>(
    "SELECT queued_count FROM create_web_push_campaign('general', 'Hello', 'Body', '/me', 'admin@test', $1)",
    [key],
  );
  return { queued: rows[0].queued_count };
}

async function enqueue(template: string, category: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO notification_outbox (hub_user_id, template, category) VALUES (gen_random_uuid(), $1, $2) RETURNING id",
    [template, category],
  );
  return rows[0].id;
}

async function jobFor(notificationId: string) {
  const { rows } = await pool.query<{ priority: number; delay_seconds: string }>(
    `SELECT priority, EXTRACT(EPOCH FROM (available_at - now()))::text AS delay_seconds
       FROM web_push_jobs WHERE notification_id = $1`,
    [notificationId],
  );
  return rows[0] ? { priority: rows[0].priority, delaySeconds: Number(rows[0].delay_seconds) } : null;
}

beforeAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  });
  pool = new Pool(DB_CONFIG);
  await pool.query(SETUP_SQL);
  await pool.query(readFileSync(MIGRATION_062, "utf8"));
  await pool.query(readFileSync(MIGRATION_129, "utf8"));
});

afterAll(async () => {
  await pool?.end();
  await withAdmin(async (admin) => {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  });
});

beforeEach(async () => {
  await pool.query(
    "TRUNCATE web_push_jobs, notification_outbox, web_push_campaigns, hub_notification_preferences, web_push_subscriptions CASCADE",
  );
});

describe("migration 129 — marketing push enqueue", () => {
  it("gives every campaign recipient a push job", async () => {
    await optedInMember();
    await optedInMember();

    const { queued } = await createCampaign("campaign-1");
    expect(queued).toBe(2);

    const { rows } = await pool.query<{ jobs: string; marketing: string }>(
      `SELECT count(j.id) AS jobs, count(j.id) FILTER (WHERE j.priority = 1) AS marketing
         FROM notification_outbox n JOIN web_push_jobs j ON j.notification_id = n.id
        WHERE n.campaign_id IS NOT NULL`,
    );
    expect(Number(rows[0].jobs)).toBe(2);
    expect(Number(rows[0].marketing)).toBe(2);
  });

  it("still refuses templates outside both allowlists", async () => {
    expect(await jobFor(await enqueue("custom_blast", "marketing"))).toBeNull();
    expect(await jobFor(await enqueue("feature_announcement", "vouchers"))).toBeNull();
    expect(await jobFor(await enqueue("miles_earned", "marketing"))).toBeNull();
  });

  it("keeps 125's transactional templates and the 45-minute hold", async () => {
    for (const [template, category] of [
      ["miles_earned", "earnings"],
      ["saved_place_offer", "vouchers"],
      ["voucher_expiring", "vouchers"],
      ["order_delivered", "orders"],
      ["referral_signup_released", "rewards"],
    ]) {
      const job = await jobFor(await enqueue(template, category));
      expect(job, template).toEqual({ priority: 0, delaySeconds: expect.any(Number) });
      expect(job!.delaySeconds, template).toBeLessThanOrEqual(1);
    }

    const held = await jobFor(await enqueue("contribution_requested", "earnings"));
    expect(held!.delaySeconds).toBeGreaterThan(44 * 60);
  });

  it("claims transactional pushes ahead of an older campaign backlog", async () => {
    for (let i = 0; i < 5; i++) await optedInMember();
    await createCampaign("campaign-backlog");
    // Queued after the whole campaign, so oldest-first would claim it last.
    const milesEarned = await enqueue("miles_earned", "earnings");

    const { rows } = await pool.query<{ notification_id: string; category: string }>(
      "SELECT notification_id, category FROM claim_web_push_jobs(2, 'test-worker')",
    );
    // UPDATE ... RETURNING has no row order, so assert which jobs made the
    // batch, not their position in it.
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.notification_id)).toContain(milesEarned);
    expect(rows.filter((row) => row.category === "marketing")).toHaveLength(1);
  });
});
