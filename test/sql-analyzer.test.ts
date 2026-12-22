import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeSql } from "../src/sql-analyzer.ts";

describe("analyzeSql", () => {
  it("flags all 12 production PostgreSQL safety rules", () => {
    const riskySql = [
      "CREATE INDEX idx_users_email ON users (email);",
      "DROP INDEX idx_old;",
      "ALTER TABLE users ADD COLUMN role text NOT NULL;",
      "ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id);",
      "ALTER TABLE orders ADD CONSTRAINT chk_amt CHECK (amount > 0);",
      "ALTER TABLE users ALTER COLUMN age TYPE bigint;",
      "DROP TABLE legacy_logs;",
      "LOCK TABLE users IN ACCESS EXCLUSIVE MODE;",
      "REINDEX TABLE users;",
      "VACUUM FULL users;",
      "UPDATE users SET active = false;",
    ].join("\n");

    const res = analyzeSql(riskySql, "001_risky.sql");
    const ids = new Set(res.findings.map((f) => f.ruleId));

    const expected = [
      "pg-create-index-concurrently",
      "pg-drop-index-concurrently",
      "pg-add-column-not-null-no-default",
      "pg-add-foreign-key-not-valid",
      "pg-add-check-not-valid",
      "pg-alter-column-type",
      "pg-destructive-drop-or-truncate",
      "pg-explicit-lock-table",
      "pg-missing-lock-timeout",
      "pg-reindex-concurrently",
      "pg-vacuum-full",
      "pg-dml-without-where",
    ];
    for (const rule of expected) {
      assert.ok(ids.has(rule), `Expected rule "${rule}" to trigger`);
    }
    assert.ok(res.errors >= 10);
    assert.ok(res.warnings >= 2);
  });

  it("passes safe rewritten migrations and respects pg-deploycheck-ignore comments", () => {
    const safeSql = [
      "SET lock_timeout = '2s';",
      "CREATE INDEX CONCURRENTLY idx_users_email ON users (email);",
      "DROP INDEX CONCURRENTLY idx_old;",
      "ALTER TABLE users ADD COLUMN role text NOT NULL DEFAULT 'member';",
      "ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;",
      "ALTER TABLE orders ADD CONSTRAINT chk_amt CHECK (amount > 0) NOT VALID;",
      "REINDEX INDEX CONCURRENTLY idx_users_email;",
      "UPDATE users SET active = true WHERE id = 1;",
      "-- pg-deploycheck-ignore: pg-destructive-drop-or-truncate",
      "DROP TABLE temp_scratch;",
    ].join("\n");

    const res = analyzeSql(safeSql, "002_safe.sql");
    assert.equal(res.findings.length, 0, JSON.stringify(res.findings, null, 2));
  });
});
