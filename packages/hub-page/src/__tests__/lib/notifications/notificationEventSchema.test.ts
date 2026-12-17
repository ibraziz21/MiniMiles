/**
 * Static schema and constraint checks for migration 130.
 *
 * These read the migration SQL rather than a database, so they catch the
 * mistakes a running integration test cannot: a constraint quietly dropped in
 * a later edit, a foreign key added to auth.users without the account-deletion
 * step that must come with it, or the code registry and the SQL seed drifting
 * apart. The real-Postgres behaviour is covered by
 * src/__tests__/integration/notification-event-ingest.test.ts; this file
 * covers what the schema PROMISES.
 */
import { readFileSync, readdirSync } from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

import { NOTIFICATION_TYPES } from "@/lib/notifications/registry";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "../../supabase/migrations");
const MIGRATION_130 = readFileSync(
  path.join(MIGRATIONS_DIR, "130_notification_event_ingest.sql"),
  "utf8",
);
const BUYER_ALERT_MIGRATIONS = [
  "132_commerce_buyer_notifications.sql",
  "133_commerce_revised_terms_notifications.sql",
  "134_commerce_fulfilment_notifications.sql",
  "135_commerce_extension_notifications.sql",
  "136_commerce_refund_notifications.sql",
  "137_commerce_merchant_quote_notifications.sql",
].map((file) => readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));

const NEW_TABLES = [
  "notification_event_inbox",
  "notification_event_quarantine",
  "notification_event_requests",
  "notification_type_registry",
];

/** The body of one `CREATE TABLE` block in the migration. */
function tableBody(table: string): string {
  const match = MIGRATION_130.match(
    new RegExp(
      `create\\s+table\\s+if\\s+not\\s+exists\\s+(?:public\\.)?${table}\\s*\\(([\\s\\S]*?)\\n\\);`,
      "i",
    ),
  );
  expect(match, `${table} has no CREATE TABLE block`).not.toBeNull();
  return match![1];
}

describe("notification migration numbering", () => {
  it("does not collide with another MiniMiles migration", () => {
    const numbered = readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^130_/.test(name));
    expect(numbered).toEqual(["130_notification_event_ingest.sql"]);
  });

  it("assigns 132 to the buyer alert migration", () => {
    expect(readdirSync(MIGRATIONS_DIR).filter((name) => /^132_/.test(name)))
      .toEqual(["132_commerce_buyer_notifications.sql"]);
  });
});

describe("notification_event_inbox", () => {
  const body = tableBody("notification_event_inbox");

  it("deduplicates on (producer, event_id)", () => {
    expect(body).toMatch(/UNIQUE \(producer, event_id\)/i);
  });

  it("carries every column the phase plan names", () => {
    for (const column of [
      "schema_version",
      "aggregate_type",
      "aggregate_id",
      "aggregate_version",
      "payload_hash",
      "lease_token",
      "lease_expires_at",
      "attempts",
      "next_retry_at",
      "last_error",
      "terminal_reason",
    ]) {
      expect(body, column).toMatch(new RegExp(`^\\s*${column}\\s`, "m"));
    }
  });

  it("bounds the payload hash to a sha256 hex digest", () => {
    // A receiver that stored a truncated or re-serialized digest could not
    // tell an altered duplicate from a genuine retry.
    expect(body).toMatch(/payload_hash[\s\S]*?\^\[0-9a-f\]\{64\}\$/);
  });

  it("cannot hold half a lease", () => {
    // A row in 'processing' with no fencing token could be completed by any
    // worker, which is the stale-completion bug §8 requires be impossible.
    expect(body).toMatch(/chk_notification_event_inbox_lease/);
    expect(body).toMatch(/chk_notification_event_inbox_leased/);
  });

  it("bounds last_error and terminal_reason so a provider body cannot be stored", () => {
    expect(body).toMatch(/last_error[\s\S]*?char_length\(last_error\) <= 500/);
    expect(body).toMatch(/terminal_reason[\s\S]*?char_length\(terminal_reason\) <= 120/);
  });

  it("restricts status to the states the pipeline knows", () => {
    expect(body).toMatch(
      /status IN \('pending', 'processing', 'processed',\s*'deferred', 'quarantined', 'dead'\)/,
    );
  });
});

describe("notification_event_quarantine", () => {
  const body = tableBody("notification_event_quarantine");

  it("records one row per event and reason, counting repeats", () => {
    // A producer retrying an unresolvable event must not grow the table
    // without bound, and must not lose the fact that it keeps arriving.
    expect(body).toMatch(/UNIQUE \(producer, event_id, reason\)/i);
    expect(body).toMatch(/^\s*occurrences\s/m);
    expect(body).toMatch(/^\s*last_seen_at\s/m);
  });

  it("names every reason the ingest path can produce", () => {
    for (const reason of [
      "subject_missing",
      "subject_unresolved",
      "subject_ambiguous",
      "rollout_gated",
      "payload_conflict",
      "unregistered_type",
    ]) {
      expect(body, reason).toContain(`'${reason}'`);
    }
  });

  it("expires unreconciled rows", () => {
    // §9's retention: a quarantined payload is not kept forever.
    expect(body).toMatch(/expires_at\s+timestamptz\s+NOT NULL/i);
  });

  it("cascades with the event row it explains", () => {
    expect(body).toMatch(/event_inbox_id\s+uuid\s+REFERENCES notification_event_inbox\(id\) ON DELETE CASCADE/i);
  });
});

describe("notification_event_requests", () => {
  const body = tableBody("notification_event_requests");

  it("makes the request id the primary key, so a replay cannot insert twice", () => {
    expect(body).toMatch(/request_id text\s+PRIMARY KEY/i);
  });

  it("retains ids far longer than the five-minute freshness window", () => {
    // Pruning inside the window would let a request be replayed after its
    // record was swept but while its signature still verified.
    expect(body).toMatch(/expires_at[\s\S]*?now\(\) \+ interval '1 day'/);
  });
});

describe("notification_outbox additions", () => {
  it("adds all six columns additively", () => {
    const block = MIGRATION_130.match(/ALTER TABLE notification_outbox\n([\s\S]*?);/);
    expect(block).not.toBeNull();
    for (const column of [
      "type_version",
      "policy_version",
      "expires_at",
      "action",
      "source_event_id",
      "suppression_reason",
    ]) {
      expect(block![1], column).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${column}\\b`));
    }
  });

  it("links a notification to the event that produced it", () => {
    expect(MIGRATION_130).toMatch(
      /source_event_id\s+uuid\s*\n\s*REFERENCES notification_event_inbox\(id\) ON DELETE SET NULL/,
    );
  });

  it("accepts only typed internal actions", () => {
    // §9: "{kind: 'voucher', id: UUID} ... reject arbitrary schemes, external
    // redirects, scripts, and embedded credentials."
    const constraint = MIGRATION_130.match(/chk_notification_outbox_action CHECK \(([\s\S]*?)\n      \);/);
    expect(constraint).not.toBeNull();
    expect(constraint![1]).toContain("jsonb_typeof(action) = 'object'");
    expect(constraint![1]).toContain("action ? 'kind'");
    expect(constraint![1]).not.toMatch(/'https?'|'url'|'link'/);
  });

  it("drops nothing and tightens nothing on the existing table", () => {
    // Existing receipts must keep working the day this is applied. A DROP
    // COLUMN, a NOT NULL, or a dropped constraint on notification_outbox
    // would all break a producer that predates this phase.
    expect(MIGRATION_130).not.toMatch(/ALTER TABLE notification_outbox[\s\S]{0,400}?DROP (COLUMN|CONSTRAINT)/i);
    expect(MIGRATION_130).not.toMatch(/ALTER COLUMN \w+ SET NOT NULL/i);
    expect(MIGRATION_130).not.toMatch(/\bDROP TABLE\b/i);
  });
});

describe("nothing new references auth.users", () => {
  it("keeps the event tables out of the account-deletion dependency graph", () => {
    // accountDeletionStepOrder.test.ts fails for any table that references
    // auth.users with no deletion step to release it. An event row is a
    // producer fact, not member content, and this phase does not own the
    // deletion worker — so the references are plain uuids and the obligation
    // is recorded in the migration header instead of being half-met here.
    // If a foreign key is ever added, that other suite will demand the
    // deletion step at the same time; this check is what makes the choice
    // deliberate rather than an oversight.
    for (const table of NEW_TABLES) {
      expect(tableBody(table), table).not.toMatch(/REFERENCES\s+auth\.users/i);
    }
  });

  it("still stores the member pointers the deletion follow-up must clear", () => {
    // Guards the check above from passing because the columns vanished.
    expect(tableBody("notification_event_inbox")).toMatch(/^\s*recipient_hub_user_id\s/m);
    expect(tableBody("notification_event_quarantine")).toMatch(/^\s*subject_canonical_id\s/m);
  });
});

describe("the registry replaces the allowlist without changing behaviour", () => {
  const MIGRATION_129 = readFileSync(
    path.join(MIGRATIONS_DIR, "129_restore_marketing_push_enqueue.sql"),
    "utf8",
  );

  /** Template names from one quoted list inside 129's enqueue function. */
  function templatesIn(section: string): string[] {
    return [...section.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
  }

  const enqueue129 = MIGRATION_129.match(
    /CREATE OR REPLACE FUNCTION enqueue_web_push_job\(\)([\s\S]*?)\n\$\$;/,
  )![1];

  const transactional129 = templatesIn(
    enqueue129.match(/NEW\.template IN \(([\s\S]*?)\)\s*\n\s*\)/)![1],
  );
  const marketing129 = templatesIn(
    enqueue129.match(/NEW\.category = 'marketing'[\s\S]*?NEW\.template IN \(([\s\S]*?)\)/)![1],
  );

  it("reads a non-trivial allowlist out of 129", () => {
    // Guards the parsing: an empty list would make every check below vacuous.
    expect(transactional129.length).toBeGreaterThan(15);
    expect(marketing129).toEqual([
      "feature_announcement",
      "merchant_announcement",
      "general_announcement",
    ]);
  });

  /**
   * One parsed seed row per line of 130's INSERT. Parsed line by line rather
   * than with one regex across the block, so a row that stops matching shows
   * up as a missing template instead of silently shifting every field.
   */
  const parseRows = (migration: string) => migration
    .match(/INSERT INTO (?:public\.)?notification_type_registry[\s\S]*?;/)![0]
    .split("\n")
    .filter((line) => /^ {2}\('/.test(line))
    .map((line) => {
      const parsed = line.match(
        /^ {2}\('([a-z_]+)',\s*'(\w+)',\s*ARRAY\[([^\]]*)\],\s*(\d),\s*interval '([^']+)',\s*(?:interval '([^']+)'|NULL),\s*'(\w+)'\)/,
      );
      expect(parsed, `unparsed seed row: ${line.trim()}`).not.toBeNull();
      const [, template, klass, categories, priority, delay, expiry, experiment] = parsed!;
      return { template, klass, categories, priority, delay, expiry, experiment };
    });
  const SEED_ROWS = parseRows(MIGRATION_130);

  it("seeds exactly 129's templates, no more and no fewer", () => {
    expect(SEED_ROWS.map((row) => row.template).sort()).toEqual(
      [...transactional129, ...marketing129].sort(),
    );
  });

  it("keeps the marketing templates on priority 1 and nothing else", () => {
    for (const row of SEED_ROWS) {
      expect(row.priority, row.template).toBe(marketing129.includes(row.template) ? "1" : "0");
    }
  });

  it("keeps 123's 45-minute hold on contribution_requested alone", () => {
    const delayed = SEED_ROWS.filter((row) => row.delay !== "0").map((row) => row.template);
    expect(delayed).toEqual(["contribution_requested"]);
    expect(SEED_ROWS.find((row) => row.template === "contribution_requested")!.delay).toBe(
      "45 minutes",
    );
  });

  it("marks receipts and protective reminders as never experimental", () => {
    // §10: "Receipts and security messages are never held back; expiry has
    // no holdout in v1."
    for (const row of SEED_ROWS) {
      if (row.klass === "receipt" || row.klass === "service" || row.klass === "protective") {
        expect(row.experiment, row.template).toBe("never");
      }
    }
  });

  it("gates the enqueue trigger on the registry, not a hard-coded list", () => {
    const enqueue130 = MIGRATION_130.match(
      /CREATE OR REPLACE FUNCTION enqueue_web_push_job\(\)([\s\S]*?)\n\$\$;/,
    )![1];
    expect(enqueue130).toContain("FROM notification_type_registry");
    // The whole point: no template name survives inside the function body.
    for (const template of [...transactional129, ...marketing129]) {
      expect(enqueue130, template).not.toContain(`'${template}'`);
    }
  });

  it("agrees with the code registry on every type", () => {
    // Two sources of truth is the bug this phase removes; they have to be
    // checked against each other or the removal is cosmetic.
    const registeredRows = [...SEED_ROWS, ...BUYER_ALERT_MIGRATIONS.flatMap(parseRows)];
    expect(registeredRows.length).toBe(Object.keys(NOTIFICATION_TYPES).length);

    for (const row of registeredRows) {
      const definition = NOTIFICATION_TYPES[row.template];
      expect(definition, `${row.template} is seeded in SQL but absent from registry.ts`).toBeDefined();
      expect(definition.class, row.template).toBe(row.klass);
      expect(definition.pushPriority, row.template).toBe(Number(row.priority));
      expect(definition.experimentPolicy, row.template).toBe(row.experiment);
      expect([...definition.pushCategories].sort(), row.template).toEqual(
        [...row.categories.matchAll(/'([a-z]+)'/g)].map((m) => m[1]).sort(),
      );
      const minutes = /^(\d+) minutes?$/.exec(row.delay);
      expect(definition.pushDelayMinutes, row.template).toBe(minutes ? Number(minutes[1]) : 0);

      const days = /^(\d+) days?$/.exec(row.expiry ?? "");
      const hours = /^(\d+) hours?$/.exec(row.expiry ?? "");
      expect(definition.expiresAfterHours, row.template).toBe(days ? Number(days[1]) * 24 : hours ? Number(hours[1]) : null);
    }
  });
});
