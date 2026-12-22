#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  discoverEnvExample,
  discoverMigrationDirs,
  getChangedSqlFiles,
} from "../src/discover.ts";
import {
  analyzeEnv,
  parseEnvFile,
  scanExampleForSecrets,
  validateEnvSchema,
} from "../src/env-analyzer.ts";
import { formatGithubActions, formatJson, formatTerminal } from "../src/reporter.ts";
import { analyzeSql } from "../src/sql-analyzer.ts";
import type { EnvAnalysisResult, EnvSchema, GuardReport, SqlAnalysisResult } from "../src/types.ts";

function printHelp(): void {
  console.log(`pg-deploycheck — PostgreSQL Migration Safety & Env Schema Guard (LexKurion)

Usage:
  pg-deploycheck init [--out env.schema.json]
  pg-deploycheck check-sql <file-or-dir> [--format terminal|json|github]
  pg-deploycheck check-env --schema <file> --env <file> [--example <file>] [--format terminal|json|github]
  pg-deploycheck check [--sql <file-or-dir>] [--auto] [--changed-only] [--base <ref>] [--schema <file>] [--env <file>] [--example <file>] [--format terminal|json|github]
  pg-deploycheck --help

Options:
  --auto          Auto-detect common migration dirs (prisma/migrations, drizzle, supabase/migrations, migrations, db/migrate, sql/migrations) and .env.example
  --changed-only  Only analyze .sql files added/changed compared to --base (default: origin/main)
  --base <ref>    Git base ref for --changed-only (default: origin/main)
`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    let value: string | undefined;
    if (args[i] === flag) value = args[i + 1];
    else if (args[i].startsWith(prefix)) value = args[i].slice(prefix.length);
    else continue;
    if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  }
  return undefined;
}

function collectSqlFiles(target: string): string[] {
  const abs = resolve(target);
  const st = statSync(abs);
  if (st.isFile()) return [abs];
  const out: string[] = [];
  for (const entry of readdirSync(abs).sort()) {
    const full = join(abs, entry);
    const est = statSync(full);
    if (est.isDirectory()) {
      out.push(...collectSqlFiles(full));
    } else if (entry.endsWith(".sql")) {
      out.push(full);
    }
  }
  return out;
}

function buildReport(
  sqlResults: SqlAnalysisResult[],
  envResults: EnvAnalysisResult[],
): GuardReport {
  const totalErrors =
    sqlResults.reduce((s, r) => s + r.errors, 0) +
    envResults.reduce((s, r) => s + r.errors, 0);
  const totalWarnings =
    sqlResults.reduce((s, r) => s + r.warnings, 0) +
    envResults.reduce((s, r) => s + r.warnings, 0);
  return {
    sqlResults,
    envResults,
    totalErrors,
    totalWarnings,
    passed: totalErrors === 0,
  };
}

function emitReport(report: GuardReport, format: string): void {
  console.error(`Checked ${report.sqlResults.length} SQL file(s) and ${report.envResults.length} env file(s).`);
  if (format === "json") console.log(formatJson(report));
  else if (format === "github") console.log(formatGithubActions(report));
  else console.log(formatTerminal(report));
  process.exitCode = report.passed ? 0 : 1;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }

  const command = argv[0];
  const format = getFlag(argv, "--format") ?? "terminal";

  if (command === "init") {
    const outPath = resolve(getFlag(argv, "--out") ?? "env.schema.json");
    if (existsSync(outPath) && !argv.includes("--force")) {
      console.error(`File already exists: ${outPath} (use --force to overwrite)`);
      process.exitCode = 1;
      return;
    }
    const starter: EnvSchema = {
      variables: {
        NODE_ENV: { type: "enum", values: ["development", "staging", "production"] },
        PORT: { type: "port", required: false },
        DATABASE_URL: { type: "url", minLength: 12 },
        API_SECRET: { type: "string", minLength: 16 },
      },
    };
    writeFileSync(outPath, `${JSON.stringify(starter, null, 2)}\n`, "utf8");
    console.log(`Created starter env schema at ${outPath}`);
    return;
  }

  if (command === "check-sql") {
    const target = argv[1];
    if (!target) {
      console.error("Usage: pg-deploycheck check-sql <file-or-dir>");
      process.exitCode = 1;
      return;
    }
    const files = collectSqlFiles(target);
    const sqlResults = files.map((file) => analyzeSql(readFileSync(file, "utf8"), file));
    emitReport(buildReport(sqlResults, []), format);
    return;
  }

  if (command === "check-env") {
    const schemaPath = getFlag(argv, "--schema");
    const envPath = getFlag(argv, "--env");
    const examplePath = getFlag(argv, "--example");
    const envResults: EnvAnalysisResult[] = [];

    if (schemaPath && envPath) {
      const schema = validateEnvSchema(JSON.parse(readFileSync(resolve(schemaPath), "utf8")) as unknown);
      const parsed = parseEnvFile(readFileSync(resolve(envPath), "utf8"));
      envResults.push(analyzeEnv(schema, parsed.values, { file: envPath, lineMap: parsed.lines }));
    }
    if (examplePath) {
      envResults.push(scanExampleForSecrets(readFileSync(resolve(examplePath), "utf8"), examplePath));
    }
    if (envResults.length === 0) {
      console.error("Provide --schema <file> --env <file> and/or --example <file>");
      process.exitCode = 1;
      return;
    }
    emitReport(buildReport([], envResults), format);
    return;
  }

  if (command === "check") {
    const sqlTarget = getFlag(argv, "--sql");
    const autoMode = argv.includes("--auto");
    const changedOnly = argv.includes("--changed-only");
    const baseFlag = getFlag(argv, "--base");
    const schemaPath = getFlag(argv, "--schema");
    const envPath = getFlag(argv, "--env");
    const explicitExample = getFlag(argv, "--example");

    const sqlTargets: string[] = [];
    if (sqlTarget) sqlTargets.push(sqlTarget);
    else if (autoMode) sqlTargets.push(...discoverMigrationDirs(process.cwd()));

    const examplePath = explicitExample ?? (autoMode ? discoverEnvExample(process.cwd()) : undefined);

    if (sqlTargets.length === 0 && !changedOnly && !(schemaPath && envPath) && !examplePath) {
      console.error(
        autoMode
          ? "--auto found no migration folder or .env.example here. Use --sql <file-or-dir>."
          : "Provide at least one target: --sql <file-or-dir>, --auto, --changed-only, --schema/--env, or --example",
      );
      process.exitCode = 1;
      return;
    }

    let sqlFiles: string[] = [];
    if (changedOnly) {
      const baseRef = baseFlag ?? "origin/main";
      const scopePaths = sqlTarget ? [sqlTarget] : sqlTargets.length > 0 ? sqlTargets : undefined;
      sqlFiles = getChangedSqlFiles(baseRef, process.cwd(), scopePaths);
    } else {
      const seen = new Set<string>();
      for (const target of sqlTargets) {
        for (const file of collectSqlFiles(target)) {
          if (!seen.has(file)) {
            seen.add(file);
            sqlFiles.push(file);
          }
        }
      }
    }

    const sqlResults = sqlFiles.map((f) => analyzeSql(readFileSync(f, "utf8"), f));
    const envResults: EnvAnalysisResult[] = [];
    if (schemaPath && envPath) {
      const schema = validateEnvSchema(JSON.parse(readFileSync(resolve(schemaPath), "utf8")) as unknown);
      const parsed = parseEnvFile(readFileSync(resolve(envPath), "utf8"));
      envResults.push(analyzeEnv(schema, parsed.values, { file: envPath, lineMap: parsed.lines }));
    }
    if (examplePath) {
      envResults.push(scanExampleForSecrets(readFileSync(resolve(examplePath), "utf8"), examplePath));
    }

    // With --changed-only, no changed migrations is a normal result. Otherwise it means a wrong path.
    if (!changedOnly && sqlResults.length === 0 && envResults.length === 0) {
      console.error("Nothing to check: no .sql files found.");
      process.exitCode = 1;
      return;
    }

    emitReport(buildReport(sqlResults, envResults), format);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

try {
  main();
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
