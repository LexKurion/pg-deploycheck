import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  discoverEnvExample,
  discoverMigrationDirs,
  getChangedSqlFiles,
} from "../src/discover.ts";
import { formatGithubActions } from "../src/reporter.ts";
import { analyzeSql } from "../src/sql-analyzer.ts";

const CLI = resolve("bin/pg-deploycheck.ts");

function git(args: string[], cwd: string): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

describe("pg-deploycheck discovery & changed-only mode", () => {
  it("auto-discovers Prisma, Drizzle, and .env.example", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-discover-"));
    try {
      mkdirSync(join(dir, "prisma/migrations"), { recursive: true });
      mkdirSync(join(dir, "drizzle"), { recursive: true });
      writeFileSync(join(dir, ".env.example"), "API_KEY=replace_me\n", "utf8");

      const dirs = discoverMigrationDirs(dir);
      assert.equal(dirs.length, 2);
      assert.ok(dirs.some((d) => d.endsWith("prisma/migrations")));
      assert.ok(dirs.some((d) => d.endsWith("drizzle")));
      assert.ok(discoverEnvExample(dir)?.endsWith(".env.example"));

      writeFileSync(
        join(dir, "prisma/migrations/001_bad.sql"),
        "CREATE INDEX idx_bad ON users (email);\n",
        "utf8",
      );
      const res = spawnSync(process.execPath, [CLI, "check", "--auto", "--format=json"], {
        cwd: dir,
        encoding: "utf8",
      });
      assert.equal(res.status, 1);
      const report = JSON.parse(res.stdout) as { totalErrors: number };
      assert.equal(report.totalErrors, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scans only changed .sql files against baseRef and rejects flag injection", () => {
    assert.throws(() => getChangedSqlFiles("--upload-pack=evil"), /must not start with/);
    assert.throws(() => getChangedSqlFiles("   "), /non-empty/);

    const dir = mkdtempSync(join(tmpdir(), "pg-changed-"));
    try {
      git(["init", "-b", "main"], dir);
      git(["config", "user.name", "Test"], dir);
      git(["config", "user.email", "test@example.com"], dir);

      mkdirSync(join(dir, "migrations"), { recursive: true });
      // Old unsafe migration already committed on main
      writeFileSync(
        join(dir, "migrations/001_legacy.sql"),
        "CREATE INDEX idx_legacy ON users (email);\n",
        "utf8",
      );
      git(["add", "."], dir);
      git(["commit", "-m", "legacy"], dir);

      // Feature branch adds a safe migration -> changed-only PASSES
      git(["checkout", "-b", "feat/safe"], dir);
      writeFileSync(
        join(dir, "migrations/002_safe.sql"),
        "CREATE INDEX CONCURRENTLY idx_safe ON users (name);\n",
        "utf8",
      );
      git(["add", "."], dir);
      git(["commit", "-m", "safe"], dir);

      const passRes = spawnSync(
        process.execPath,
        [CLI, "check", "--auto", "--changed-only", "--base", "main", "--format=json"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);
      const passReport = JSON.parse(passRes.stdout) as { sqlResults: Array<{ file: string }> };
      assert.equal(passReport.sqlResults.length, 1);
      assert.ok(passReport.sqlResults[0].file.endsWith("002_safe.sql"));

      // Adding a new unsafe migration fails only on the new file
      writeFileSync(
        join(dir, "migrations/003_bad.sql"),
        "DROP TABLE temp_old;\n",
        "utf8",
      );
      git(["add", "."], dir);
      git(["commit", "-m", "bad"], dir);

      const failRes = spawnSync(
        process.execPath,
        [CLI, "check", "--sql", "migrations", "--changed-only", "--base=main", "--format=json"],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(failRes.status, 1);
      const failReport = JSON.parse(failRes.stdout) as {
        totalErrors: number;
        sqlResults: Array<{ file: string }>;
      };
      assert.equal(failReport.sqlResults.length, 2);
      assert.equal(failReport.totalErrors, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("never passes without looking", () => {
    let root = "";
    let dir = "";
    const check = (...args: string[]) =>
      spawnSync(process.execPath, [CLI, "check", ...args], { cwd: dir, encoding: "utf8" });

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "pg-guard-"));
      dir = join(root, "repo");
      mkdirSync(join(dir, "migrations"), { recursive: true });
      git(["init", "-b", "main"], dir);
      git(["config", "user.name", "Test"], dir);
      git(["config", "user.email", "test@example.com"], dir);
      git(["commit", "--allow-empty", "-m", "base"], dir);
      git(["checkout", "-b", "feat"], dir);
      writeFileSync(join(dir, "migrations/002_a\u00e7\u00e3o.sql"), "DROP TABLE users;\n", "utf8");
      git(["add", "."], dir);
      git(["commit", "-m", "bad"], dir);
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("finds changed files with non-ASCII names", () => {
      assert.equal(check("--changed-only", "--base", "main").status, 1);
    });

    it("follows a symlinked --sql path", () => {
      symlinkSync(join(dir, "migrations"), join(root, "link"));
      const res = check("--sql", join(root, "link"), "--changed-only", "--base", "main");
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Checked 1 SQL file/);
    });

    it("rejects a --sql path that does not exist", () => {
      const res = check("--sql", "migrationz", "--changed-only", "--base", "main");
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Path not found: migrationz/);
    });

    it("explains a missing base ref", () => {
      const res = check("--changed-only", "--base", "origin/nope");
      assert.equal(res.status, 1);
      assert.match(res.stderr, /fetch-depth: 0/);
    });

    it("fails when there is nothing to check, but not when no migration changed", () => {
      mkdirSync(join(dir, "empty"));
      assert.equal(check("--sql", "empty").status, 1);
      assert.equal(spawnSync(process.execPath, [CLI, "check", "--auto"], { cwd: join(dir, "empty") }).status, 1);
      const res = check("--changed-only", "--base", "HEAD");
      assert.equal(res.status, 0);
      assert.match(res.stderr, /Checked 0 SQL file/);
    });
  });

  it("escapes file names in GitHub annotations", () => {
    const out = formatGithubActions({
      sqlResults: [analyzeSql("DROP TABLE users;", "a,b\n::error::x.sql")],
      envResults: [],
      totalErrors: 1,
      totalWarnings: 0,
      passed: false,
    });
    assert.match(out, /file=a%2Cb%0A%3A%3Aerror%3A%3Ax\.sql,line=/);
  });
});
