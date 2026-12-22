import type { Finding, Severity, SqlAnalysisResult } from "./types.ts";

interface SqlStatement {
  text: string;
  startLine: number;
  ignoredRules: Set<string>;
}

const IGNORE_COMMENT_RE = /--\s*pg-deploycheck-ignore:\s*([a-z0-9_.,-\s]+)/gi;

function extractIgnoredRules(text: string): Set<string> {
  const ignored = new Set<string>();
  IGNORE_COMMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = IGNORE_COMMENT_RE.exec(text)) !== null) {
    for (const raw of match[1].split(",")) {
      const rule = raw.trim().toLowerCase();
      if (rule) ignored.add(rule);
    }
  }
  return ignored;
}

function stripComments(sql: string): string {
  return sql
    .replace(/--.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitStatements(sql: string): SqlStatement[] {
  const statements: SqlStatement[] = [];
  const len = sql.length;
  let i = 0;
  let line = 1;
  let stmtStartLine: number | null = null;
  let stmtStartIdx = 0;
  let pendingIgnores = new Set<string>();
  let inSingle = false;
  let inDouble = false;
  let dollarTag: string | null = null;

  const flush = (endIdx: number): void => {
    const raw = sql.slice(stmtStartIdx, endIdx);
    const cleaned = stripComments(raw).trim();
    if (cleaned.length > 0 && stmtStartLine !== null) {
      const allIgnores = new Set<string>(pendingIgnores);
      for (const r of extractIgnoredRules(raw)) allIgnores.add(r);
      statements.push({
        text: raw,
        startLine: stmtStartLine,
        ignoredRules: allIgnores,
      });
      pendingIgnores = new Set<string>();
    }
    stmtStartLine = null;
    stmtStartIdx = endIdx + 1;
  };

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : "";

    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }

    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      if (ch === "\n") line += 1;
      i += 1;
      continue;
    }

    // Line comment --
    if (ch === "-" && next === "-") {
      const commentEnd = sql.indexOf("\n", i);
      const sliceEnd = commentEnd === -1 ? len : commentEnd;
      const commentText = sql.slice(i, sliceEnd);
      for (const r of extractIgnoredRules(commentText)) pendingIgnores.add(r);
      if (commentEnd === -1) break;
      i = commentEnd + 1;
      line += 1;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      const commentEnd = sql.indexOf("*/", i + 2);
      const sliceEnd = commentEnd === -1 ? len : commentEnd + 2;
      const commentText = sql.slice(i, sliceEnd);
      for (const r of extractIgnoredRules(commentText)) pendingIgnores.add(r);
      for (let k = i; k < sliceEnd; k += 1) {
        if (sql[k] === "\n") line += 1;
      }
      if (commentEnd === -1) break;
      i = sliceEnd;
      continue;
    }

    // Dollar-quoted block $$...$$ or $tag$...$tag$
    if (ch === "$") {
      const tagMatch = sql.slice(i).match(/^\$[A-Za-z_0-9]*\$/);
      if (tagMatch) {
        if (stmtStartLine === null) {
          stmtStartLine = line;
          stmtStartIdx = i;
        }
        dollarTag = tagMatch[0];
        i += dollarTag.length;
        continue;
      }
    }

    if (ch === "'") {
      if (stmtStartLine === null) {
        stmtStartLine = line;
        stmtStartIdx = i;
      }
      inSingle = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      if (stmtStartLine === null) {
        stmtStartLine = line;
        stmtStartIdx = i;
      }
      inDouble = true;
      i += 1;
      continue;
    }

    if (ch === ";") {
      flush(i);
      i += 1;
      continue;
    }

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }

    if (stmtStartLine === null && !/\s/.test(ch)) {
      stmtStartLine = line;
      stmtStartIdx = i;
    }
    i += 1;
  }

  flush(len);
  return statements;
}

export function analyzeSql(sql: string, file = "migration.sql"): SqlAnalysisResult {
  const findings: Finding[] = [];
  const statements = splitStatements(sql);
  const fullClean = stripComments(sql);

  const push = (
    stmt: SqlStatement,
    ruleId: string,
    severity: Severity,
    message: string,
    hint: string,
  ): void => {
    if (stmt.ignoredRules.has(ruleId.toLowerCase()) || stmt.ignoredRules.has("all")) {
      return;
    }
    findings.push({ ruleId, severity, file, line: stmt.startLine, message, hint });
  };

  let firstAlterStmt: SqlStatement | null = null;
  let hasLockTimeout = /\bSET\s+(?:LOCAL\s+)?lock_timeout\b/i.test(fullClean);

  for (const stmt of statements) {
    const clean = stripComments(stmt.text).replace(/\s+/g, " ").trim();
    if (!clean) continue;

    if (/\bALTER\s+TABLE\b/i.test(clean) && !firstAlterStmt) {
      firstAlterStmt = stmt;
    }
    if (/\bSET\s+(?:LOCAL\s+)?lock_timeout\b/i.test(clean)) {
      hasLockTimeout = true;
    }

    // 1. CREATE [UNIQUE] INDEX without CONCURRENTLY
    if (/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(clean) && !/\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmt,
        "pg-create-index-concurrently",
        "error",
        "CREATE INDEX without CONCURRENTLY locks writes on the table",
        "Use CREATE INDEX CONCURRENTLY (outside a transaction block).",
      );
    }

    // 2. DROP INDEX without CONCURRENTLY
    if (/\bDROP\s+INDEX\b/i.test(clean) && !/\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmt,
        "pg-drop-index-concurrently",
        "error",
        "DROP INDEX without CONCURRENTLY acquires an ACCESS EXCLUSIVE lock",
        "Use DROP INDEX CONCURRENTLY (outside a transaction block).",
      );
    }

    // 3. ADD COLUMN ... NOT NULL without DEFAULT
    if (
      /\bALTER\s+TABLE\b/i.test(clean) &&
      /\bADD\s+(?:COLUMN\s+)?/i.test(clean) &&
      /\bNOT\s+NULL\b/i.test(clean) &&
      !/\bDEFAULT\b/i.test(clean)
    ) {
      push(
        stmt,
        "pg-add-column-not-null-no-default",
        "error",
        "Adding a NOT NULL column without a DEFAULT fails on non-empty tables or requires a lock",
        "Add the column nullable first, backfill in batches, then add a CHECK/NOT NULL constraint.",
      );
    }

    // 4. ADD CONSTRAINT ... FOREIGN KEY without NOT VALID
    if (
      /\bADD\s+CONSTRAINT\b/i.test(clean) &&
      /\bFOREIGN\s+KEY\b/i.test(clean) &&
      !/\bNOT\s+VALID\b/i.test(clean)
    ) {
      push(
        stmt,
        "pg-add-foreign-key-not-valid",
        "error",
        "Adding a FOREIGN KEY constraint without NOT VALID scans and locks both tables",
        "Add with NOT VALID, then run ALTER TABLE ... VALIDATE CONSTRAINT in a follow-up migration.",
      );
    }

    // 5. ADD CONSTRAINT ... CHECK without NOT VALID
    if (
      /\bADD\s+CONSTRAINT\b/i.test(clean) &&
      /\bCHECK\s*\(/i.test(clean) &&
      !/\bNOT\s+VALID\b/i.test(clean)
    ) {
      push(
        stmt,
        "pg-add-check-not-valid",
        "error",
        "Adding a CHECK constraint without NOT VALID holds a lock while scanning the entire table",
        "Add with NOT VALID, then validate in a separate step with VALIDATE CONSTRAINT.",
      );
    }

    // 6. ALTER COLUMN ... TYPE
    if (/\bALTER\s+COLUMN\b/i.test(clean) && /\b(?:SET\s+DATA\s+)?TYPE\b/i.test(clean)) {
      push(
        stmt,
        "pg-alter-column-type",
        "error",
        "ALTER COLUMN TYPE can rewrite the entire table under an ACCESS EXCLUSIVE lock",
        "Use expand/contract: add a new column, dual-write, backfill, swap reads, then drop old column.",
      );
    }

    // 7. Destructive DROP TABLE / DROP COLUMN / TRUNCATE
    if (
      /\bDROP\s+TABLE\b/i.test(clean) ||
      /\bDROP\s+COLUMN\b/i.test(clean) ||
      /\bTRUNCATE\b/i.test(clean)
    ) {
      push(
        stmt,
        "pg-destructive-drop-or-truncate",
        "error",
        "Destructive DROP TABLE / DROP COLUMN / TRUNCATE statement detected",
        "Ensure all running code stopped referencing it; acknowledge explicitly with -- pg-deploycheck-ignore: pg-destructive-drop-or-truncate if intentional.",
      );
    }

    // 8. Explicit LOCK TABLE
    if (/\bLOCK\s+TABLE\b/i.test(clean)) {
      push(
        stmt,
        "pg-explicit-lock-table",
        "error",
        "Explicit LOCK TABLE can stall production traffic and cause cascading timeouts",
        "Avoid explicit table locks in migrations or break the operation into safe batched steps.",
      );
    }

    // 10. REINDEX without CONCURRENTLY
    if (/\bREINDEX\b/i.test(clean) && !/\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmt,
        "pg-reindex-concurrently",
        "error",
        "REINDEX without CONCURRENTLY blocks writes on the indexed table",
        "Use REINDEX INDEX/TABLE CONCURRENTLY (PostgreSQL 12+).",
      );
    }

    // 11. VACUUM FULL
    if (/\bVACUUM\s+FULL\b/i.test(clean)) {
      push(
        stmt,
        "pg-vacuum-full",
        "error",
        "VACUUM FULL rewrites the table with an ACCESS EXCLUSIVE lock",
        "Use standard VACUUM or pg_repack instead of VACUUM FULL in production.",
      );
    }

    // 12. UPDATE or DELETE FROM without WHERE
    if (
      (/^\s*UPDATE\s+[A-Za-z0-9_."]+\s+SET\b/i.test(clean) ||
        /^\s*DELETE\s+FROM\s+[A-Za-z0-9_."]+/i.test(clean)) &&
      !/\bWHERE\b/i.test(clean)
    ) {
      push(
        stmt,
        "pg-dml-without-where",
        "warning",
        "UPDATE/DELETE statement without a WHERE clause affects every row in the table",
        "Add an explicit WHERE clause (and batch large backfills).",
      );
    }
  }

  // 9. File has ALTER TABLE without SET lock_timeout
  if (firstAlterStmt && !hasLockTimeout) {
    push(
      firstAlterStmt,
      "pg-missing-lock-timeout",
      "warning",
      "Migration runs ALTER TABLE without setting lock_timeout",
      "Prepend `SET lock_timeout = '2s';` so blocked migrations fail fast instead of queueing traffic.",
    );
  }

  return {
    file,
    findings,
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
  };
}
