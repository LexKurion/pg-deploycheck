import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  discoverEnvExample,
  discoverMigrationDirs,
  getChangedSqlFiles,
} from "../src/discover.ts";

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
});
