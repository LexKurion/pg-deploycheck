import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const CLI = resolve("bin/pg-deploycheck.ts");

describe("pg-deploycheck CLI", () => {
  it("reports GitHub Actions annotations on unsafe SQL and secret leaks", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-deploycheck-cli-"));
    try {
      const sqlFile = join(dir, "001.sql");
      writeFileSync(sqlFile, "CREATE INDEX idx_a ON users (a);\n", "utf8");

      const exampleFile = join(dir, ".env.example");
      writeFileSync(exampleFile, "GH=ghp_1234567890ABCDEFGHIJKLMNOPQRSTUV\n", "utf8");

      const res = spawnSync(
        process.execPath,
        [CLI, "check", "--sql", sqlFile, "--example", exampleFile, "--format", "github"],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 1);
      assert.ok(res.stdout.includes("::error"));
      assert.ok(res.stdout.includes("pg-create-index-concurrently"));
      assert.ok(res.stdout.includes("env-example-secret-leak"));

      const init = spawnSync(
        process.execPath,
        [CLI, "init", "--out", join(dir, "env.schema.json")],
        { encoding: "utf8" },
      );
      assert.equal(init.status, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
