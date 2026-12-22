import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const ACTION_PATH = resolve(".");
const ACTION_YML = join(ACTION_PATH, "action.yml");

interface ParsedStep {
  env: Record<string, string>;
  run: string;
}

function parseActionStep(ymlPath: string): ParsedStep {
  const lines = readFileSync(ymlPath, "utf8").split("\n");
  const env: Record<string, string> = {};
  const runLines: string[] = [];
  let section: "none" | "env" | "run" = "none";
  let runIndent = 0;

  for (const line of lines) {
    if (section === "run") {
      if (line.trim() === "") {
        runLines.push("");
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent < runIndent) {
        section = "none";
      } else {
        runLines.push(line.slice(runIndent));
        continue;
      }
    }

    if (/^\s{6}env:\s*$/.test(line)) {
      section = "env";
      continue;
    }
    if (/^\s{6}run:\s*\|\s*$/.test(line)) {
      section = "run";
      runIndent = 8;
      continue;
    }
    if (section === "env") {
      const m = line.match(/^\s{8}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
      if (m) {
        env[m[1]] = m[2].trim();
      } else if (line.trim() !== "") {
        section = "none";
      }
    }
  }

  return { env, run: runLines.join("\n") };
}

function substitute(template: string, inputs: Record<string, string>): string {
  return template.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_match, expr: string) => {
    if (expr === "github.action_path") return ACTION_PATH;
    if (expr.startsWith("inputs.")) {
      const key = expr.slice("inputs.".length);
      return inputs[key] ?? "";
    }
    return "";
  });
}

function runAction(inputs: Record<string, string>, cwd: string, summaryFile?: string) {
  const step = parseActionStep(ACTION_YML);
  const fullInputs: Record<string, string> = {
    sql: "",
    auto: "false",
    "changed-only": "false",
    "base-ref": "",
    schema: "",
    env: "",
    example: "",
    format: "github",
    ...inputs,
  };
  const script = substitute(step.run, fullInputs);
  const stepEnv: NodeJS.ProcessEnv = { ...process.env };
  if (summaryFile) stepEnv.GITHUB_STEP_SUMMARY = summaryFile;
  for (const [k, v] of Object.entries(step.env)) {
    stepEnv[k] = substitute(v, fullInputs);
  }

  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    env: stepEnv,
    encoding: "utf8",
  });
}

describe("pg-deploycheck action.yml", () => {
  it("does not interpolate ${{ }} directly inside run:", () => {
    const step = parseActionStep(ACTION_YML);
    assert.ok(!step.run.includes("${{"), "run: block must pass inputs via env: instead of ${{ }}");
  });

  it("passes on safe SQL under bash -eo pipefail", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-action-pass-"));
    const summaryFile = join(dir, "summary.md");
    try {
      const sqlFile = join(dir, "safe.sql");
      writeFileSync(sqlFile, "CREATE INDEX CONCURRENTLY idx_ok ON users (email);\n", "utf8");
      const res = runAction({ sql: sqlFile }, dir, summaryFile);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.ok(res.stdout.includes("pg-deploycheck — PASS"));
      assert.ok(readFileSync(summaryFile, "utf8").includes("pg-deploycheck — PASS"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails with annotation report and GITHUB_STEP_SUMMARY on unsafe SQL", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-action-fail-"));
    const summaryFile = join(dir, "summary.md");
    try {
      const sqlFile = join(dir, "unsafe.sql");
      writeFileSync(sqlFile, "CREATE INDEX idx_bad ON users (email);\n", "utf8");
      const res = runAction({ sql: sqlFile }, dir, summaryFile);
      assert.notEqual(res.status, 0);
      assert.ok(res.stdout.includes("::error"));
      assert.ok(res.stdout.includes("pg-create-index-concurrently"));
      assert.ok(readFileSync(summaryFile, "utf8").includes("pg-deploycheck — FAIL"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports auto and changed-only mode against base-ref", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-action-changed-"));
    const summaryFile = join(dir, "summary.md");
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir, stdio: "pipe" });
      mkdirSync(join(dir, "drizzle"), { recursive: true });
      writeFileSync(join(dir, "drizzle/001.sql"), "CREATE INDEX idx_old ON a (b);\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });

      execFileSync("git", ["checkout", "-b", "pr"], { cwd: dir, stdio: "pipe" });
      writeFileSync(join(dir, "drizzle/002.sql"), "CREATE INDEX CONCURRENTLY idx_ok ON a (c);\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: dir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "safe"], { cwd: dir, stdio: "pipe" });

      const res = runAction(
        { auto: "true", "changed-only": "true", "base-ref": "main" },
        dir,
        summaryFile,
      );
      assert.equal(res.status, 0, res.stdout + res.stderr);
      assert.ok(res.stdout.includes("pg-deploycheck — PASS"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not execute command injection payloads in sql or base-ref", () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-action-inj-"));
    const marker = join(dir, "hacked");
    try {
      runAction({ sql: `$(touch ${marker})`, "base-ref": `$(touch ${marker})` }, dir);
      assert.equal(existsSync(marker), false, "command injection executed!");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
