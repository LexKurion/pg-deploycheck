import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_MIGRATION_DIRS: readonly string[] = [
  "prisma/migrations",
  "drizzle",
  "supabase/migrations",
  "migrations",
  "db/migrate",
  "sql/migrations",
];

export function discoverMigrationDirs(rootDir: string = process.cwd()): string[] {
  const found: string[] = [];
  for (const rel of DEFAULT_MIGRATION_DIRS) {
    const candidate = resolve(rootDir, rel);
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      found.push(candidate);
    }
  }
  return found;
}

export function discoverEnvExample(rootDir: string = process.cwd()): string | undefined {
  const candidate = resolve(rootDir, ".env.example");
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return candidate;
  }
  return undefined;
}

function isInsidePath(filePath: string, scopePath: string): boolean {
  const rel = relative(scopePath, filePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function getChangedSqlFiles(
  baseRef: string,
  cwd: string = process.cwd(),
  scopePaths?: string[],
): string[] {
  const trimmed = baseRef.trim();
  if (!trimmed) {
    throw new Error("baseRef must be a non-empty Git ref");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid baseRef "${trimmed}": must not start with "-"`);
  }

  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
  }).trim();

  const rawOutput = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=ACMR", `${trimmed}...HEAD`],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );

  const normalizedScopes = scopePaths?.map((p) => resolve(cwd, p));
  const files: string[] = [];
  for (const line of rawOutput.split("\n")) {
    const rel = line.trim();
    if (!rel || !rel.endsWith(".sql")) continue;
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    if (normalizedScopes && normalizedScopes.length > 0) {
      if (!normalizedScopes.some((scope) => isInsidePath(abs, scope))) continue;
    }
    files.push(abs);
  }

  return files.sort();
}
