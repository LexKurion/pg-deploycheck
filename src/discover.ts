import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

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
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function runGit(args: string[], cwd: string, failure: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (err: unknown) {
    const { stderr, message } = err as { stderr?: string; message: string };
    const detail = (stderr?.trim() || message).split("\n")[0];
    throw new Error(`${failure} (${detail})`);
  }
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

  const repoRoot = realpathSync(
    runGit(["rev-parse", "--show-toplevel"], cwd, "--changed-only needs a Git repository").replace(/\r?\n$/, ""),
  );

  // -z keeps file names exact; without it Git quotes names such as "002_ação.sql".
  const rawOutput = runGit(
    ["diff", "--name-only", "-z", "--diff-filter=ACMR", `${trimmed}...HEAD`],
    repoRoot,
    `Cannot compare with base "${trimmed}". Check --base, and in GitHub Actions use actions/checkout with fetch-depth: 0`,
  );

  const scopes = scopePaths?.map((p) => {
    const abs = resolve(cwd, p);
    if (!existsSync(abs)) throw new Error(`Path not found: ${p}`);
    return realpathSync(abs);
  });
  const files: string[] = [];
  for (const rel of rawOutput.split("\0")) {
    if (!rel.endsWith(".sql")) continue;
    const abs = resolve(repoRoot, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    if (scopes && scopes.length > 0 && !scopes.some((scope) => isInsidePath(abs, scope))) continue;
    files.push(abs);
  }

  return files.sort();
}
