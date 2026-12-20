/**
 * Integration tests for migration 130 (notification event ingest, Phase 1a).
 *
 * Every rule that matters here lives in SQL — dedupe on (producer, event_id),
 * the altered-duplicate rejection, recipient resolution through Hub's own
 * identity links, the quarantine row that replaces Phase 0's bare 200, the
 * fencing token, the attempt ceiling, and the registry-driven push gate. None
 * of that can be shown with mocks: a fake query builder has no unique
 * constraints and no triggers, so it would agree with whatever the code did.
 *
 * The scaffold below carries the columns 130 reads, with their real foreign
 * keys, and reproduces 129's enqueue function so the "behaviour is unchanged"
 * claim is tested against the thing it replaced rather than asserted.
 *
 * Requires a local PostgreSQL (there is no Docker on this machine, so
 * `supabase start` is unavailable):
 *   pg_isready → should report "accepting connections"
 *   pnpm --filter @akibamiles/hub-page test:integration
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { readFileSync } from "fs";
import { PLATFORM_AVAILABLE, PLATFORM_ROOT } from "./helpers/platformReplay";
import { resolve } from "path";

const { Pool } = pg;

const DB_NAME = "hub_notification_event_ingest_test";

const ADMIN_CONFIG = {
  host: process.env.PG_HOST ?? "localhost",
  port: Number(process.env.PG_PORT ?? 5432),
  user: process.env.PG_USER ?? process.env.USER ?? "postgres",
  password: process.env.PG_PASSWORD ?? "",
  database: process.env.PG_ADMIN_DATABASE ?? "postgres",
};

const MIGRATION_130 = readFileSync(
  resolve(__dirname, "../../../../../supabase/migrations/130_notification_event_ingest.sql"),
  "utf8",
);

const MIGRATION_129 = readFileSync(
  resolve(__dirname, "../../../../../supabase/migrations/129_restore_marketing_push_enqueue.sql"),
  "utf8",
);

/** 129's enqueue function, lifted verbatim, to compare 130's against. */
const ENQUEUE_129 = MIGRATION_129.match(
  /CREATE OR REPLACE FUNCTION enqueue_web_push_job\(\)[\s\S]*?\n\$\$;/,
)![0];

const SETUP_SQL = `
DROP SCHEMA IF EXISTS public CASCADE;
DROP SCHEMA IF EXISTS auth CASCADE;
CREATE SCHEMA public;
CREATE SCHEMA auth;
GRANT ALL ON SCHEMA public TO public;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;

CREATE TABLE auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text);

-- Hub's trusted identity link (MiniMiles 054). canonical_id is UNIQUE there,
-- which is why 'subject_ambiguous' cannot be produced through this table and
-- is tested against a deliberately relaxed copy below.
CREATE TABLE hub_user_canonicals (
  hub_user_id  uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  canonical_id uuid NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notification_outbox (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_ref    text NOT NULL,
  hub_user_id uuid REFERENCES auth.users(id),
  template    text NOT NULL,
  channel     text NOT NULL DEFAULT 'in_app',
  status      text NOT NULL DEFAULT 'pending',
  category    text,
  deep_link   text,
  dedupe_key  text UNIQUE,
  metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);

CREATE TABLE web_push_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid NOT NULL UNIQUE REFERENCES notification_outbox(id),
  hub_user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'pending',
  attempts        integer NOT NULL DEFAULT 0,
  available_at    timestamptz NOT NULL DEFAULT now(),
  priority        smallint NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- 129's trigger wiring, so the gate is exercised exactly as production does.
${ENQUEUE_129}

DROP TRIGGER IF EXISTS trg_notification_outbox_enqueue_push ON notification_outbox;
CREATE TRIGGER trg_notification_outbox_enqueue_push
  AFTER INSERT ON notification_outbox
  FOR EACH ROW EXECUTE FUNCTION enqueue_web_push_job();
`;

const MEMBER = "11111111-1111-4111-8111-111111111111";
const CANONICAL = "1e9d6a2c-1b4f-4c8a-9d3e-2f5a7b8c9d01";
const MERCHANT = "0a1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const CORRELATION = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
const PURCHASE = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const OFFER = "33333333-3333-4333-8333-333333333333";

let pool: pg.Pool;

type IngestArgs = {
  eventId: string;
  eventType?: string;
  aggregateType?: string;
  aggregateId?: string;
  aggregateVersion?: number | null;
  subject?: string | null;
  payload?: Record<string, unknown>;
  payloadHash?: string;
  requestId?: string;
  subjectRequired?: boolean;
  deferred?: boolean;
};

async function ingest(args: IngestArgs) {
  const { rows } = await pool.query(
    `SELECT * FROM ingest_notification_event(
       'akiba-platform', $1, $2, 1, now(), $3, $4, $5, $6, $7, $8, $9, $10, 'akiba-notify-2026-11', $11, $12, $13
     )`,
    [
      args.eventId,
      args.eventType ?? "miles.credited",
      args.aggregateType ?? "purchase_event",
      args.aggregateId ?? PURCHASE,
      args.aggregateVersion ?? null,
      args.subject === undefined ? CANONICAL : args.subject,
      MERCHANT,
      CORRELATION,
      JSON.stringify(args.payload ?? { milesCredited: 60 }),
      args.payloadHash ?? "a".repeat(64),
      args.requestId ?? "3f1d2c4b-5a69-4b7c-8d1e-9f0a1b2c3d4e",
      args.subjectRequired ?? true,
      args.deferred ?? false,
    ],
  );
  return rows[0];
}

beforeAll(async () => {
  const admin = new Pool(ADMIN_CONFIG);
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } finally {
    await admin.end();
  }

  pool = new Pool({ ...ADMIN_CONFIG, database: DB_NAME });
  await pool.query(SETUP_SQL);
  // The migration applies whole or not at all — the same rule the replay
  // helper enforces, so a partially applied schema can never look like a pass.
  await pool.query(MIGRATION_130);
}, 60_000);

afterAll(async () => {
  await pool?.end();
  const admin = new Pool(ADMIN_CONFIG);
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  } finally {
    await admin.end();
  }
});

beforeEach(async () => {
  await pool.query(`
    DELETE FROM notification_event_quarantine;
    DELETE FROM web_push_jobs;
    DELETE FROM notification_outbox;
    DELETE FROM notification_event_inbox;
    DELETE FROM notification_event_requests;
    DELETE FROM hub_user_canonicals;
    DELETE FROM auth.users;
  `);
  await pool.query("INSERT INTO auth.users (id, email) VALUES ($1, 'member@example.com')", [MEMBER]);
  await pool.query(
    "INSERT INTO hub_user_canonicals (hub_user_id, canonical_id) VALUES ($1, $2)",
    [MEMBER, CANONICAL],
  );
});

it.skipIf(!PLATFORM_AVAILABLE)("keeps both named claim RPCs callable in the same database", async () => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE TABLE partners (id uuid PRIMARY KEY)");
    await client.query(readFileSync(resolve(PLATFORM_ROOT, "supabase/migrations/178_notification_event_outbox_store.sql"), "utf8"));
    // Simulate the original Hub overload for an already migrated environment.
    await client.query("ALTER FUNCTION claim_hub_notification_event_jobs(integer,text,interval) RENAME TO claim_notification_event_jobs");
    await client.query("ALTER FUNCTION complete_hub_notification_event_job(uuid,uuid,boolean,text,text,uuid) RENAME TO complete_notification_event_job");
    await client.query(readFileSync(resolve(__dirname, "../../../../../supabase/migrations/131_hub_notification_rpc_namespace.sql"), "utf8"));
    expect((await client.query("SELECT * FROM claim_notification_event_jobs(p_worker_id => 'platform', p_limit => 1)")).rowCount).toBe(0);
    expect((await client.query("SELECT * FROM claim_hub_notification_event_jobs(p_worker_id => 'hub', p_limit => 1)")).rowCount).toBe(0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

describe("the migration applies and creates what it claims", () => {
  it("creates the four tables with RLS enabled and no anon grant", () => {
    // Service credentials never reach clients (§9), so an accidental anon
    // grant on an event table is a disclosure, not a convenience.
    return Promise.all(
      [
        "notification_event_inbox",
        "notification_event_quarantine",
        "notification_event_requests",
        "notification_type_registry",
      ].map(async (table) => {
        const { rows } = await pool.query(
          "SELECT relrowsecurity FROM pg_class WHERE relname = $1 AND relkind = 'r'",
          [table],
        );
        expect(rows, table).toHaveLength(1);
        expect(rows[0].relrowsecurity, table).toBe(true);

        const { rows: grants } = await pool.query(
          `SELECT privilege_type FROM information_schema.role_table_grants
            WHERE table_name = $1 AND grantee IN ('anon', 'authenticated', 'PUBLIC')`,
          [table],
        );
        expect(grants, `${table} is reachable by anon/authenticated`).toEqual([]);
      }),
    );
  });

  it("is idempotent, so a re-run during a staged release is safe", async () => {
    await pool.query(MIGRATION_130);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notification_type_registry");
    expect(rows[0].n).toBe(24);
  });

  it("keeps every security-definer RPC off PUBLIC with a fixed search path", async () => {
    const { rows } = await pool.query(
      `SELECT proname, prosecdef, proconfig
         FROM pg_proc
        WHERE proname IN ('ingest_notification_event', 'claim_hub_notification_event_jobs',
                          'complete_hub_notification_event_job', 'quarantine_notification_event',
                          'record_notification_event_quarantine',
                          'register_notification_event_request',
                          'prune_notification_event_requests',
                          'reconcile_notification_event_quarantine',
                          'prune_notification_event_quarantine',
                          'notification_event_queue_health')`,
    );
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(row.prosecdef, row.proname).toBe(true);
      // An unqualified search path on a security-definer function is the
      // classic privilege-escalation route (§9).
      expect(row.proconfig, row.proname).toContain("search_path=public");
    }
  });
});

describe("deduplication and the altered duplicate", () => {
  it("accepts a new event once and resolves its recipient", async () => {
    const row = await ingest({ eventId: `purchase-event:${PURCHASE}` });
    expect(row.outcome).toBe("accepted");
    expect(row.event_status).toBe("pending");
    expect(row.recipient_hub_user_id).toBe(MEMBER);
    expect(row.quarantine_reason).toBeNull();
  });

  it("returns the original acknowledgement for the same event and payload", async () => {
    const first = await ingest({ eventId: `purchase-event:${PURCHASE}` });
    const second = await ingest({
      eventId: `purchase-event:${PURCHASE}`,
      // A retry carries a FRESH request id by contract; only the event id is
      // stable, and only the event id deduplicates.
      requestId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
    });
    expect(second.outcome).toBe("duplicate");
    expect(second.inbox_id).toBe(first.inbox_id);

    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notification_event_inbox");
    expect(rows[0].n).toBe(1);
  });

  it("refuses the same event id with a different payload and keeps the first", async () => {
    await ingest({ eventId: `purchase-event:${PURCHASE}`, payloadHash: "a".repeat(64) });
    const conflict = await ingest({
      eventId: `purchase-event:${PURCHASE}`,
      payload: { milesCredited: 9_999 },
      payloadHash: "b".repeat(64),
    });

    expect(conflict.outcome).toBe("conflict");
    expect(conflict.quarantine_reason).toBe("payload_conflict");
    expect(conflict.stored_payload_hash).toBe("a".repeat(64));

    // The accepted business fact is not rewritten by a second claim on its id.
    const { rows } = await pool.query(
      "SELECT payload, payload_hash FROM notification_event_inbox WHERE event_id = $1",
      [`purchase-event:${PURCHASE}`],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual({ milesCredited: 60 });
    expect(rows[0].payload_hash).toBe("a".repeat(64));
  });

  it("lets two different producers use the same event id", async () => {
    await ingest({ eventId: "shared-id" });
    await pool.query(
      `INSERT INTO notification_event_inbox
         (producer, event_id, event_type, schema_version, occurred_at,
          aggregate_type, aggregate_id, payload_hash)
       VALUES ('akiba-hub', 'shared-id', 'miles.credited', 1, now(),
               'purchase_event', $1, $2)`,
      [PURCHASE, "c".repeat(64)],
    );
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM notification_event_inbox WHERE event_id = 'shared-id'",
    );
    // The key is (producer, event_id): one producer's ids say nothing about
    // another's.
    expect(rows[0].n).toBe(2);
  });

  it("rejects an event id outside the contracted token shape", async () => {
    await expect(ingest({ eventId: "has spaces" })).rejects.toThrow(/event_id/);
  });
});

describe("recipient resolution and quarantine", () => {
  it("quarantines an unresolvable canonical id instead of guessing", async () => {
    const row = await ingest({
      eventId: "purchase-event:22222222-2222-4222-8222-222222222222",
      aggregateId: "22222222-2222-4222-8222-222222222222",
      subject: "99999999-9999-4999-8999-999999999999",
    });

    expect(row.outcome).toBe("accepted");
    expect(row.event_status).toBe("quarantined");
    expect(row.recipient_hub_user_id).toBeNull();
    expect(row.quarantine_reason).toBe("subject_unresolved");

    const { rows } = await pool.query(
      `SELECT reason, occurrences, subject_canonical_id, details, event_inbox_id,
              expires_at > now() + interval '29 days' AS retained
         FROM notification_event_quarantine`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe("subject_unresolved");
    expect(rows[0].subject_canonical_id).toBe("99999999-9999-4999-8999-999999999999");
    expect(rows[0].event_inbox_id).toBe(row.inbox_id);
    expect(rows[0].details).toEqual({ canonicalMatches: 0 });
    expect(rows[0].retained).toBe(true);
  });

  it("quarantines a member-scoped event with no subject at all", async () => {
    const row = await ingest({ eventId: "no-subject", subject: null });
    expect(row.event_status).toBe("quarantined");
    expect(row.quarantine_reason).toBe("subject_missing");
  });

  it("never picks one account when a canonical id resolves to several", async () => {
    // hub_user_canonicals.canonical_id is UNIQUE today, so the ambiguity has
    // to be constructed. It is still worth proving: an identity merge that
    // ever relaxed that uniqueness must quarantine rather than address the
    // notification to whichever row sorts first.
    await pool.query("ALTER TABLE hub_user_canonicals DROP CONSTRAINT hub_user_canonicals_canonical_id_key");
    const second = "22222222-2222-4222-8222-222222222222";
    await pool.query("INSERT INTO auth.users (id) VALUES ($1)", [second]);
    await pool.query(
      "INSERT INTO hub_user_canonicals (hub_user_id, canonical_id) VALUES ($1, $2)",
      [second, CANONICAL],
    );

    try {
      const row = await ingest({ eventId: "ambiguous" });
      expect(row.event_status).toBe("quarantined");
      expect(row.quarantine_reason).toBe("subject_ambiguous");
      expect(row.recipient_hub_user_id).toBeNull();

      const { rows } = await pool.query(
        "SELECT details FROM notification_event_quarantine WHERE reason = 'subject_ambiguous'",
      );
      expect(rows[0].details).toEqual({ canonicalMatches: 2 });
    } finally {
      await pool.query("DELETE FROM hub_user_canonicals WHERE hub_user_id = $1", [second]);
      await pool.query(
        "ALTER TABLE hub_user_canonicals ADD CONSTRAINT hub_user_canonicals_canonical_id_key UNIQUE (canonical_id)",
      );
    }
  });

  it("does not quarantine an offer-scoped event for having no recipient", async () => {
    // Hub fans those out itself (§4); a missing subject is correct, not a
    // failure to resolve one.
    const row = await ingest({
      eventId: `offer-published:${OFFER}:4`,
      eventType: "voucher_offer.published",
      aggregateType: "voucher_offer",
      aggregateId: OFFER,
      aggregateVersion: 4,
      subject: null,
      subjectRequired: false,
      deferred: true,
    });
    expect(row.event_status).toBe("deferred");
    expect(row.quarantine_reason).toBeNull();

    const { rows } = await pool.query("SELECT terminal_reason FROM notification_event_inbox");
    // 'deferred' rather than left 'pending', so the oldest-pending-age metric
    // §8 alerts on keeps measuring work that is actually waiting.
    expect(rows[0].terminal_reason).toBe("no_journey_in_phase");

    const { rows: quarantine } = await pool.query("SELECT * FROM notification_event_quarantine");
    expect(quarantine).toEqual([]);
  });

  it("counts a repeatedly unresolvable event instead of growing the table", async () => {
    const stored = await ingest({ eventId: "retried", subject: null });
    await pool.query(
      "SELECT quarantine_notification_event($1, 'rollout_gated', $2, '{\"gate\":\"x\"}'::jsonb)",
      [stored.inbox_id, MEMBER],
    );
    await pool.query(
      "SELECT quarantine_notification_event($1, 'rollout_gated', $2, '{\"gate\":\"x\"}'::jsonb)",
      [stored.inbox_id, MEMBER],
    );

    const { rows } = await pool.query(
      "SELECT reason, occurrences FROM notification_event_quarantine ORDER BY reason",
    );
    expect(rows).toEqual([
      { reason: "rollout_gated", occurrences: 2 },
      { reason: "subject_missing", occurrences: 1 },
    ]);
  });
});

describe("request-id replay protection", () => {
  it("accepts a request id once and refuses it afterwards", async () => {
    const id = "3f1d2c4b-5a69-4b7c-8d1e-9f0a1b2c3d4e";
    const first = await pool.query("SELECT register_notification_event_request($1, 'k') AS ok", [id]);
    const second = await pool.query("SELECT register_notification_event_request($1, 'k') AS ok", [id]);
    expect(first.rows[0].ok).toBe(true);
    expect(second.rows[0].ok).toBe(false);
  });

  it("prunes only expired ids", async () => {
    await pool.query("SELECT register_notification_event_request('fresh-request-id', 'k')");
    await pool.query(
      `INSERT INTO notification_event_requests (request_id, key_id, seen_at, expires_at)
       VALUES ('stale-request-id', 'k', now() - interval '2 days', now() - interval '1 day')`,
    );
    const { rows } = await pool.query("SELECT prune_notification_event_requests() AS n");
    expect(rows[0].n).toBe(1);
    const { rows: left } = await pool.query("SELECT request_id FROM notification_event_requests");
    expect(left.map((row) => row.request_id)).toEqual(["fresh-request-id"]);
  });
});

describe("the processing job", () => {
  it("leases a due event with a fencing token and refuses a stale completion", async () => {
    const stored = await ingest({ eventId: "leased" });
    const { rows: claimed } = await pool.query(
      "SELECT id, lease_token, attempts, status, leased_by FROM claim_hub_notification_event_jobs(5, 'worker-a')",
    );
    expect(claimed).toHaveLength(1);
    expect(claimed[0].id).toBe(stored.inbox_id);
    expect(claimed[0].status).toBe("processing");
    expect(claimed[0].attempts).toBe(1);
    expect(claimed[0].leased_by).toBe("worker-a");

    // A stale worker cannot complete a newer attempt (§8).
    const stale = await pool.query(
      "SELECT complete_hub_notification_event_job($1, gen_random_uuid(), true) AS ok",
      [stored.inbox_id],
    );
    expect(stale.rows[0].ok).toBe(false);

    const ok = await pool.query(
      "SELECT complete_hub_notification_event_job($1, $2, true, NULL, NULL, $3) AS ok",
      [stored.inbox_id, claimed[0].lease_token, MEMBER],
    );
    expect(ok.rows[0].ok).toBe(true);

    const { rows } = await pool.query(
      "SELECT status, processed_at IS NOT NULL AS done, lease_token FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(rows[0]).toEqual({ status: "processed", done: true, lease_token: null });
  });

  it("does not hand the same event to two workers at once", async () => {
    await ingest({ eventId: "contended" });
    const [a, b] = await Promise.all([
      pool.query("SELECT id FROM claim_hub_notification_event_jobs(5, 'worker-a')"),
      pool.query("SELECT id FROM claim_hub_notification_event_jobs(5, 'worker-b')"),
    ]);
    expect(a.rows.length + b.rows.length).toBe(1);
  });

  it("recovers a lease a dead worker never released, without charging an attempt", async () => {
    const stored = await ingest({ eventId: "abandoned" });
    await pool.query("SELECT id FROM claim_hub_notification_event_jobs(5, 'worker-a')");
    await pool.query(
      "UPDATE notification_event_inbox SET lease_expires_at = now() - interval '1 minute' WHERE id = $1",
      [stored.inbox_id],
    );

    const { rows } = await pool.query(
      "SELECT attempts FROM claim_hub_notification_event_jobs(5, 'worker-b')",
    );
    // One attempt for the dead worker's claim, one for this one. Re-arming
    // must not add a third.
    expect(rows[0].attempts).toBe(2);
  });

  it("backs off on a retryable failure and dead-letters at eight attempts", async () => {
    const stored = await ingest({ eventId: "flaky" });

    for (let attempt = 1; attempt <= 7; attempt += 1) {
      await pool.query(
        "UPDATE notification_event_inbox SET next_retry_at = NULL WHERE id = $1",
        [stored.inbox_id],
      );
      const { rows } = await pool.query(
        "SELECT lease_token FROM claim_hub_notification_event_jobs(5, 'worker-a')",
      );
      await pool.query(
        "SELECT complete_hub_notification_event_job($1, $2, false, 'transient') AS ok",
        [stored.inbox_id, rows[0].lease_token],
      );
      const { rows: state } = await pool.query(
        "SELECT status, attempts, next_retry_at IS NOT NULL AS backoff FROM notification_event_inbox WHERE id = $1",
        [stored.inbox_id],
      );
      expect(state[0].attempts, `attempt ${attempt}`).toBe(attempt);
      expect(state[0].status, `attempt ${attempt}`).toBe("pending");
      expect(state[0].backoff, `attempt ${attempt}`).toBe(true);
    }

    await pool.query("UPDATE notification_event_inbox SET next_retry_at = NULL WHERE id = $1", [
      stored.inbox_id,
    ]);
    const { rows } = await pool.query(
      "SELECT lease_token FROM claim_hub_notification_event_jobs(5, 'worker-a')",
    );
    await pool.query("SELECT complete_hub_notification_event_job($1, $2, false, 'transient')", [
      stored.inbox_id,
      rows[0].lease_token,
    ]);

    const { rows: dead } = await pool.query(
      "SELECT status, attempts, terminal_reason FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(dead[0]).toEqual({ status: "dead", attempts: 8, terminal_reason: "attempt_ceiling" });
  });

  it("dead-letters straight away for a failure no retry can fix", async () => {
    const stored = await ingest({ eventId: "permanent" });
    const { rows } = await pool.query(
      "SELECT lease_token FROM claim_hub_notification_event_jobs(5, 'worker-a')",
    );
    await pool.query(
      "SELECT complete_hub_notification_event_job($1, $2, false, 'over cap', 'miles_earned_exceeds_cap')",
      [stored.inbox_id, rows[0].lease_token],
    );
    const { rows: state } = await pool.query(
      "SELECT status, attempts, terminal_reason FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(state[0]).toEqual({
      status: "dead",
      attempts: 1,
      terminal_reason: "miles_earned_exceeds_cap",
    });
  });

  it("leaves a quarantined event out of the claim queue", async () => {
    await ingest({ eventId: "quarantined-event", subject: null });
    const { rows } = await pool.query("SELECT id FROM claim_hub_notification_event_jobs(5, 'worker-a')");
    expect(rows).toEqual([]);
  });

  it("truncates a long error rather than refusing to record it", async () => {
    // A 500-character ceiling exists so a provider body cannot be stored, but
    // losing the failure entirely would be worse than losing its tail.
    const stored = await ingest({ eventId: "noisy" });
    const { rows } = await pool.query(
      "SELECT lease_token FROM claim_hub_notification_event_jobs(5, 'worker-a')",
    );
    await pool.query("SELECT complete_hub_notification_event_job($1, $2, false, $3)", [
      stored.inbox_id,
      rows[0].lease_token,
      "x".repeat(900),
    ]);
    const { rows: state } = await pool.query(
      "SELECT char_length(last_error) AS n FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(state[0].n).toBe(500);
  });
});

describe("notification_outbox additions", () => {
  it("links a notification to the event that produced it and releases it on delete", async () => {
    const stored = await ingest({ eventId: "linked" });
    await pool.query(
      `INSERT INTO notification_outbox
         (user_ref, hub_user_id, template, category, dedupe_key, source_event_id,
          type_version, policy_version, expires_at, action)
       VALUES ($1::text, $1::uuid, 'miles_earned', 'earnings', $2, $3, 1, 1, now() + interval '7 days',
               '{"kind":"activity"}'::jsonb)`,
      [MEMBER, `notif:miles-earned:purchase-event:${PURCHASE}`, stored.inbox_id],
    );

    await pool.query("DELETE FROM notification_event_inbox WHERE id = $1", [stored.inbox_id]);
    const { rows } = await pool.query("SELECT source_event_id FROM notification_outbox");
    // ON DELETE SET NULL: retention on the event side must never take the
    // member's receipt with it.
    expect(rows[0].source_event_id).toBeNull();
  });

  it("accepts only typed internal actions", async () => {
    const attempts: Array<[string, boolean]> = [
      ['{"kind":"voucher","id":"abc"}', true],
      ['{"kind":"none"}', true],
      ['"/vouchers/abc"', false],
      ['{"kind":"http","id":"https://evil.example"}', false],
      ['{"id":"abc"}', false],
      ['{"kind":"voucher","id":{"nested":true}}', false],
    ];

    for (const [action, allowed] of attempts) {
      const insert = pool.query(
        "INSERT INTO notification_outbox (user_ref, template, action) VALUES ($1, 'miles_earned', $2::jsonb)",
        [MEMBER, action],
      );
      if (allowed) await expect(insert).resolves.toBeTruthy();
      else await expect(insert, action).rejects.toThrow(/chk_notification_outbox_action/);
    }
  });

  it("leaves every new column nullable, so existing producers are untouched", async () => {
    const { rows } = await pool.query(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_name = 'notification_outbox'
          AND column_name IN ('type_version','policy_version','expires_at','action',
                              'source_event_id','suppression_reason')`,
    );
    expect(rows).toHaveLength(6);
    for (const row of rows) expect(row.is_nullable, row.column_name).toBe("YES");
  });
});

describe("the registry gate matches 129 exactly", () => {
  /**
   * Every (template, category) pair either function could see, run through
   * both. Equality here is what "additive only, no behaviour change" means.
   */
  const CATEGORIES = ["orders", "refunds", "vouchers", "rewards", "earnings", "marketing", null];
  const TEMPLATES = [
    "order_placed", "refund_initiated", "voucher_ready", "referral_manual_review",
    "miles_earned", "contribution_requested", "saved_place_offer", "voucher_expiring",
    "feature_announcement", "merchant_announcement", "general_announcement",
    "totally_unknown", "voucher_reconciliation",
  ];

  async function jobFor(template: string, category: string | null) {
    const { rows } = await pool.query(
      `WITH inserted AS (
         INSERT INTO notification_outbox (user_ref, hub_user_id, template, category)
         VALUES ($1::text, $1::uuid, $2, $3) RETURNING id
       )
       SELECT j.priority,
              round(extract(epoch FROM j.available_at - now()) / 60)::int AS delay_minutes
         FROM inserted LEFT JOIN web_push_jobs j ON j.notification_id = inserted.id`,
      [MEMBER, template, category],
    );
    return rows[0].priority === null ? null : rows[0];
  }

  it("enqueues the same jobs, with the same priority and delay, as 129", async () => {
    const differences: string[] = [];

    for (const template of TEMPLATES) {
      for (const category of CATEGORIES) {
        await pool.query("DELETE FROM web_push_jobs; DELETE FROM notification_outbox;");

        // 129's function, restored over 130's.
        await pool.query(ENQUEUE_129);
        const before = await jobFor(template, category);

        await pool.query("DELETE FROM web_push_jobs; DELETE FROM notification_outbox;");

        // 130's registry-driven function.
        await pool.query(
          MIGRATION_130.match(
            /CREATE OR REPLACE FUNCTION enqueue_web_push_job\(\)[\s\S]*?\n\$\$;/,
          )![0],
        );
        const after = await jobFor(template, category);

        if (JSON.stringify(before) !== JSON.stringify(after)) {
          differences.push(
            `${template}/${category ?? "null"}: 129 ${JSON.stringify(before)} vs 130 ${JSON.stringify(after)}`,
          );
        }
      }
    }

    expect(differences).toEqual([]);
  });

  it("still enqueues nothing for an unregistered template", async () => {
    await pool.query("DELETE FROM web_push_jobs; DELETE FROM notification_outbox;");
    expect(await jobFor("totally_unknown", "earnings")).toBeNull();
    // And the in-app row is still written — an allowlist miss was never meant
    // to hide the notification, only the push.
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM notification_outbox");
    expect(rows[0].n).toBe(1);
  });

  it("enqueues nothing without a recipient", async () => {
    await pool.query("DELETE FROM web_push_jobs; DELETE FROM notification_outbox;");
    await pool.query(
      "INSERT INTO notification_outbox (user_ref, template, category) VALUES ('orphan', 'miles_earned', 'earnings')",
    );
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM web_push_jobs");
    expect(rows[0].n).toBe(0);
  });
});

describe("quarantine reconciliation", () => {
  it("re-arms an event once the identity link appears", async () => {
    // A member who signed in after their purchase: the canonical id had no
    // Hub account at ingest, and now does.
    const unlinked = "99999999-9999-4999-8999-999999999999";
    const stored = await ingest({ eventId: "late-linker", subject: unlinked });
    expect(stored.event_status).toBe("quarantined");

    // Before the link exists, nothing is re-armed and nothing is guessed.
    const { rows: early } = await pool.query(
      "SELECT * FROM reconcile_notification_event_quarantine(100)",
    );
    expect(early[0]).toEqual({ reconciled: 0, examined: 1 });

    const newMember = "44444444-4444-4444-8444-444444444444";
    await pool.query("INSERT INTO auth.users (id) VALUES ($1)", [newMember]);
    await pool.query(
      "INSERT INTO hub_user_canonicals (hub_user_id, canonical_id) VALUES ($1, $2)",
      [newMember, unlinked],
    );

    const { rows } = await pool.query("SELECT * FROM reconcile_notification_event_quarantine(100)");
    expect(rows[0]).toEqual({ reconciled: 1, examined: 1 });

    const { rows: event } = await pool.query(
      `SELECT status, recipient_hub_user_id, terminal_reason, next_retry_at IS NOT NULL AS due
         FROM notification_event_inbox WHERE id = $1`,
      [stored.inbox_id],
    );
    expect(event[0]).toEqual({
      status: "pending",
      recipient_hub_user_id: newMember,
      terminal_reason: null,
      due: true,
    });

    // Now claimable, which is the whole point of re-arming it.
    const { rows: claimed } = await pool.query(
      "SELECT id FROM claim_hub_notification_event_jobs(5, 'worker-a')",
    );
    expect(claimed.map((row) => row.id)).toEqual([stored.inbox_id]);

    const { rows: quarantine } = await pool.query(
      "SELECT resolved_at IS NOT NULL AS resolved, resolved_recipient, resolution_note FROM notification_event_quarantine",
    );
    expect(quarantine[0]).toEqual({
      resolved: true,
      resolved_recipient: newMember,
      resolution_note: "identity link appeared; event re-armed",
    });
  });

  it("never reconciles a rollout-gated event", async () => {
    // That member was excluded deliberately. Widening the rollout must not
    // then deliver a backlog of old receipts.
    const stored = await ingest({ eventId: "gated" });
    await pool.query("SELECT quarantine_notification_event($1, 'rollout_gated', $2)", [
      stored.inbox_id,
      MEMBER,
    ]);

    const { rows } = await pool.query("SELECT * FROM reconcile_notification_event_quarantine(100)");
    // Not even examined: the reason is filtered out of the candidate set.
    expect(rows[0]).toEqual({ reconciled: 0, examined: 0 });

    const { rows: event } = await pool.query(
      "SELECT status FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(event[0].status).toBe("quarantined");
  });

  it("leaves a receipt too stale to be useful alone", async () => {
    // 125 settled this for offers: "a stale announcement is worse than none".
    const unlinked = "99999999-9999-4999-8999-999999999999";
    const stored = await ingest({ eventId: "ancient", subject: unlinked });
    await pool.query(
      "UPDATE notification_event_inbox SET occurred_at = now() - interval '5 days' WHERE id = $1",
      [stored.inbox_id],
    );
    const newMember = "44444444-4444-4444-8444-444444444444";
    await pool.query("INSERT INTO auth.users (id) VALUES ($1)", [newMember]);
    await pool.query(
      "INSERT INTO hub_user_canonicals (hub_user_id, canonical_id) VALUES ($1, $2)",
      [newMember, unlinked],
    );

    const { rows } = await pool.query("SELECT * FROM reconcile_notification_event_quarantine(100)");
    expect(rows[0]).toEqual({ reconciled: 0, examined: 0 });

    // A wider window does reach it, so the exclusion is the age and not a
    // broken query.
    const { rows: wider } = await pool.query(
      "SELECT * FROM reconcile_notification_event_quarantine(100, interval '30 days')",
    );
    expect(wider[0]).toEqual({ reconciled: 1, examined: 1 });
  });

  it("will not re-arm into an ambiguous identity", async () => {
    const unlinked = "99999999-9999-4999-8999-999999999999";
    await ingest({ eventId: "ambiguous-later", subject: unlinked });

    await pool.query("ALTER TABLE hub_user_canonicals DROP CONSTRAINT hub_user_canonicals_canonical_id_key");
    try {
      for (const id of [
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
      ]) {
        await pool.query("INSERT INTO auth.users (id) VALUES ($1)", [id]);
        await pool.query(
          "INSERT INTO hub_user_canonicals (hub_user_id, canonical_id) VALUES ($1, $2)",
          [id, unlinked],
        );
      }

      const { rows } = await pool.query("SELECT * FROM reconcile_notification_event_quarantine(100)");
      expect(rows[0]).toEqual({ reconciled: 0, examined: 1 });
    } finally {
      await pool.query("DELETE FROM hub_user_canonicals WHERE canonical_id = $1", [unlinked]);
      await pool.query(
        "ALTER TABLE hub_user_canonicals ADD CONSTRAINT hub_user_canonicals_canonical_id_key UNIQUE (canonical_id)",
      );
    }
  });

  it("prunes expired unresolved rows and keeps resolved ones", async () => {
    const stored = await ingest({ eventId: "expiring", subject: null });
    await pool.query(
      "UPDATE notification_event_quarantine SET expires_at = now() - interval '1 day'",
    );

    const { rows } = await pool.query("SELECT prune_notification_event_quarantine() AS n");
    expect(rows[0].n).toBe(1);

    // The inbox row survives as the dedupe tombstone §9 asks be retained,
    // carrying the same reason, so the diagnosis detail goes and the reason
    // and the deduplication do not.
    const { rows: tombstone } = await pool.query(
      "SELECT status, terminal_reason FROM notification_event_inbox WHERE id = $1",
      [stored.inbox_id],
    );
    expect(tombstone[0]).toEqual({ status: "quarantined", terminal_reason: "subject_missing" });
  });
});

describe("queue health", () => {
  it("counts each state and measures the oldest DUE event", async () => {
    const due = await ingest({ eventId: "due-now" });
    await ingest({ eventId: "gone-bad", subject: null });
    await pool.query(
      "UPDATE notification_event_inbox SET received_at = now() - interval '10 minutes' WHERE id = $1",
      [due.inbox_id],
    );

    const { rows } = await pool.query("SELECT * FROM notification_event_queue_health()");
    expect(rows[0].pending).toBe("1");
    expect(rows[0].quarantined).toBe("1");
    expect(rows[0].oldest_pending_age.minutes).toBeGreaterThanOrEqual(9);
  });

  it("does not read a deliberate backoff as a stalled queue", async () => {
    // Age is measured from when the event became DUE, not when it arrived, or
    // every backed-off retry would look like a worker that had stopped.
    const stored = await ingest({ eventId: "backed-off" });
    await pool.query(
      `UPDATE notification_event_inbox
          SET received_at = now() - interval '1 hour',
              next_retry_at = now() + interval '30 minutes'
        WHERE id = $1`,
      [stored.inbox_id],
    );

    const { rows } = await pool.query("SELECT * FROM notification_event_queue_health()");
    // A future due time gives a negative age; what matters is that it is not
    // the hour since arrival.
    expect(rows[0].oldest_pending_age.minutes).toBeLessThanOrEqual(0);
  });
});
