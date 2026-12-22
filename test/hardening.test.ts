import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { analyzeEnv, scanExampleForSecrets, validateEnvSchema } from "../src/env-analyzer.ts";
import { analyzeSql } from "../src/sql-analyzer.ts";

const CLI = resolve("bin/pg-deploycheck.ts");

describe("pg-deploycheck hardening", () => {
  it("handles dollar-quoted functions and semicolons inside strings/comments accurately", () => {
    const sql = [
      "CREATE FUNCTION greet() RETURNS text AS $$",
      "BEGIN",
      "  -- DROP TABLE users; (commented out)",
      "  RETURN 'hello; UPDATE users SET a = 1';",
      "END;",
      "$$ LANGUAGE plpgsql;",
      "CREATE INDEX CONCURRENTLY idx_ok ON users (email);",
    ].join("\n");

    const res = analyzeSql(sql, "func.sql");
    assert.equal(res.errors, 0, JSON.stringify(res.findings, null, 2));
    assert.equal(res.warnings, 0, JSON.stringify(res.findings, null, 2));
  });

  it("detects Google API keys, npm tokens, Stripe restricted keys, JWTs, and real DB passwords", () => {
    const example = [
      "GOOGLE_KEY=AIzaSyA12345678901234567890123456789012",
      "NPM_TOKEN=npm_1234567890abcdefghijklmnopqrstuvwx",
      "STRIPE_RK=rk_live_1234567890abcdefghij",
      "SAMPLE_JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "REAL_DB=postgresql://admin:s3cr3tProdPass!@db.prod.internal:5432/app",
      "SAFE_DB=postgresql://user:password@localhost:5432/dev",
    ].join("\n");

    const res = scanExampleForSecrets(example, ".env.example");
    assert.equal(res.errors, 5, JSON.stringify(res.findings, null, 2));
  });

  it("validates env schema and guards against prototype env keys", () => {
    assert.throws(() => validateEnvSchema({ variables: { A: { type: "invalid" } } }), /must be one of/);
    assert.throws(() => validateEnvSchema({ variables: { A: { type: "string", pattern: "[" } } }), /valid regex/);

    const schema = validateEnvSchema({ variables: { toString: { type: "string" } } });
    const res = analyzeEnv(schema, {});
    assert.equal(res.errors, 1);
  });

  it("fails on empty check command and supports --sql=file CLI syntax", () => {
    const empty = spawnSync(process.execPath, [CLI, "check"], { encoding: "utf8" });
    assert.equal(empty.status, 1);
    assert.ok(empty.stderr.includes("Provide at least one target"));

    const dir = mkdtempSync(join(tmpdir(), "pg-deploycheck-hard-"));
    const sqlFile = join(dir, "bad.sql");
    writeFileSync(sqlFile, "CREATE INDEX idx_bad ON users (id);\n", "utf8");
    try {
      const res = spawnSync(process.execPath, [CLI, "check", `--sql=${sqlFile}`, "--format=json"], {
        encoding: "utf8",
      });
      assert.equal(res.status, 1);
      const parsed = JSON.parse(res.stdout) as { totalErrors: number };
      assert.equal(parsed.totalErrors, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
