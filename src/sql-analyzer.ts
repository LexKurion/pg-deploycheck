import type { Finding, Severity, SqlAnalysisResult } from "./types.ts";

interface SqlStatement {
  /** SQL on one line, without comments; string contents are blanked and quoted names made keyword-safe. */
  code: string;
  startLine: number;
  ignoredRules: Set<string>;
  /** True for statements inside a DO block, which always run in a transaction. */
  nested: boolean;
}

// Only the comma-separated rule list counts, so a reason may follow it.
const IGNORE_COMMENT_RE = /--\s*pg-deploycheck-ignore:\s*([a-z0-9_.-]+(?:\s*,\s*[a-z0-9_.-]+)*)/gi;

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

const DOLLAR_TAG_RE = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;

/** Index just past the quoted text that opens at `start`. */
function endOfQuoted(sql: string, start: number, quote: string, backslashEscapes: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (backslashEscapes && sql[i] === "\\") i += 2;
    else if (sql[i] !== quote) i += 1;
    else if (sql[i + 1] === quote) i += 2;
    else return i + 1;
  }
  return sql.length;
}

/** Index just past the block comment that opens at `start`. PostgreSQL block comments nest. */
function endOfBlockComment(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql.startsWith("/*", i)) {
      depth += 1;
      i += 2;
    } else if (sql.startsWith("*/", i)) {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else i += 1;
  }
  return sql.length;
}

function splitStatements(
  sql: string,
  firstLine = 1,
  inheritedIgnores: Iterable<string> = [],
  nested = false,
): SqlStatement[] {
  const statements: SqlStatement[] = [];
  let line = firstLine;
  let code = "";
  let startLine = firstLine;
  let ignores = new Set(inheritedIgnores);
  let bodies: Array<{ text: string; line: number }> = [];
  // The statements flushed last, for an ignore comment that trails them on the same line.
  let last: SqlStatement[] = [];
  let lastLine = 0;

  const append = (text: string): void => {
    if (code === "") startLine = line;
    code += text;
  };

  const flush = (): void => {
    let clean = code.replace(/\s+/g, " ").trim();
    if (nested) clean = stripBlockKeywords(clean);
    if (clean) {
      const first = statements.length;
      statements.push({ code: clean, startLine, ignoredRules: ignores, nested });
      // A DO block runs its body right away; a function body only runs when called.
      if (/^DO\b/i.test(clean)) {
        for (const body of bodies) statements.push(...splitStatements(body.text, body.line, ignores, true));
      }
      ignores = new Set(inheritedIgnores);
      last = statements.slice(first);
      lastLine = line;
    }
    code = "";
    bodies = [];
  };

  const addIgnores = (start: number, end: number): void => {
    const trailing = code === "" && line === lastLine && /^[ \t\r]*(?:\n|$)/.test(sql.slice(end));
    for (const rule of extractIgnoredRules(sql.slice(start, end))) {
      if (trailing) for (const stmt of last) stmt.ignoredRules.add(rule);
      else ignores.add(rule);
    }
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    let end = i + 1;

    if (sql.startsWith("--", i)) {
      end = sql.indexOf("\n", i);
      if (end === -1) end = sql.length;
      addIgnores(i, end);
      if (code) code += " ";
    } else if (sql.startsWith("/*", i)) {
      end = endOfBlockComment(sql, i);
      addIgnores(i, end);
      if (code) code += " ";
    } else if (ch === "'") {
      end = endOfQuoted(sql, i, "'", /(?:^|[^\w$])E$/i.test(code));
      const text = sql.slice(i + 1, end - 1);
      // Plain amounts such as '2s' stay readable for the lock_timeout check.
      append(/^\s*\d+(?:\.\d+)?\s*[a-z]*\s*$/i.test(text) ? `'${text}'` : "''");
    } else if (ch === '"') {
      end = endOfQuoted(sql, i, '"', false);
      append(`"q_${sql.slice(i + 1, end - 1).replace(/\W/g, "_")}"`);
    } else if (ch === "$" && !/[\w$]$/.test(code)) {
      DOLLAR_TAG_RE.lastIndex = i;
      const tag = DOLLAR_TAG_RE.exec(sql)?.[0];
      if (tag) {
        const bodyStart = i + tag.length;
        const close = sql.indexOf(tag, bodyStart);
        const bodyEnd = close === -1 ? sql.length : close;
        end = close === -1 ? sql.length : close + tag.length;
        bodies.push({ text: sql.slice(bodyStart, bodyEnd), line });
        append("''");
      } else append(ch);
    } else if (ch === ";") {
      flush();
    } else if (/\s/.test(ch)) {
      if (code) code += " ";
    } else {
      append(ch);
    }

    for (let k = i; k < end; k += 1) if (sql[k] === "\n") line += 1;
    i = end;
  }
  flush();
  return statements;
}

/** Removes PL/pgSQL control flow in front of a statement, e.g. `BEGIN IF x THEN ALTER TABLE …`. */
function stripBlockKeywords(code: string): string {
  const lead =
    /^(?:(?:BEGIN|ELSE|LOOP|EXCEPTION)\b|(?:IF|ELSIF|ELSEIF|CASE|WHEN)\b.*?\bTHEN\b|(?:FOR|FOREACH|WHILE)\b.*?\bLOOP\b)\s*/i;
  let rest = code;
  while (lead.test(rest)) rest = rest.replace(lead, "");
  return rest;
}

/** Drops everything in parentheses, so that keywords inside expressions are not mistaken for clauses. */
function topLevel(code: string): string {
  let depth = 0;
  let out = "";
  for (const ch of code) {
    if (ch === "(") depth += 1;
    if (depth === 0) out += ch;
    if (ch === ")") {
      depth -= 1;
      out += " ";
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

const NAME = String.raw`(?:"[^"]*"|[^\s.,()"]+)`;
const QUALIFIED_NAME = String.raw`${NAME}(?: ?\. ?${NAME})*`;
const ALTER_TABLE_RE = new RegExp(
  String.raw`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QUALIFIED_NAME})(?: ?\*)? ?`,
  "i",
);
// IF NOT EXISTS is left out on purpose: the table may already be there, with data.
const CREATE_TABLE_RE = new RegExp(
  String.raw`^CREATE (?:(?:GLOBAL |LOCAL )?(?:TEMP |TEMPORARY )|UNLOGGED )?TABLE (?!IF NOT EXISTS\b)(${QUALIFIED_NAME})`,
  "i",
);
const CREATE_INDEX_TABLE_RE = new RegExp(
  String.raw`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?(?:(?!ON )${NAME} )?ON (?:ONLY )?(${QUALIFIED_NAME})`,
  "i",
);
const REFERENCES_RE = new RegExp(String.raw`\bREFERENCES (${QUALIFIED_NAME})`, "gi");
const VOLATILE_DEFAULT_RE =
  /\bDEFAULT\b.*\b(?:random|gen_random_uuid|gen_random_bytes|uuid_generate_v\w+|uuidv[47]|clock_timestamp|timeofday|nextval) ?\(/i;
const SERIAL_COLUMN_RE = new RegExp(
  String.raw`^ADD (?:COLUMN )?(?!COLUMN )(?:IF NOT EXISTS )?${NAME} (?:small|big)?serial[248]?\b`,
  "i",
);
const WITH_DML_RE = new RegExp(
  String.raw`^WITH (?:RECURSIVE )?(?:${NAME} ?AS (?:NOT )?(?:MATERIALIZED )?,? ?)+(?:UPDATE|DELETE FROM)\b`,
  "i",
);

/** A table name as PostgreSQL compares it: unquoted names fold to lower case, and `public.` is the default. */
function tableKey(name: string): string {
  return name
    .split(".")
    .map((part) => part.trim())
    .map((part) => (part.startsWith('"q_') ? part.slice(3, -1) : part.toLowerCase()))
    .join(".")
    .replace(/^public\./, "");
}
const ALTER_COLUMN = String.raw`^ALTER (?:COLUMN )?(?!COLUMN )${NAME} ?`;
const ALTER_TYPE_RE = new RegExp(`${ALTER_COLUMN}(?:SET DATA )?TYPE\\b`, "i");
const SET_NOT_NULL_RE = new RegExp(`${ALTER_COLUMN}SET NOT NULL\\b`, "i");
const ADD_CONSTRAINT_RE = new RegExp(
  String.raw`^ADD (?:CONSTRAINT ${NAME} ?)?(FOREIGN KEY|CHECK|UNIQUE|PRIMARY KEY|EXCLUDE|NOT NULL)\b`,
  "i",
);

/** The comma-separated actions of an ALTER TABLE statement. */
function alterTableActions(code: string): string[] {
  if (!ALTER_TABLE_RE.test(code)) return [];
  const actions = [""];
  let depth = 0;
  for (const ch of code.replace(ALTER_TABLE_RE, "")) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) actions.push("");
    else actions[actions.length - 1] += ch;
  }
  return actions.map((action) => action.trim());
}

export function analyzeSql(sql: string, file = "migration.sql"): SqlAnalysisResult {
  const findings: Finding[] = [];
  const statements = splitStatements(sql);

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
    // One statement can repeat a problem across its actions; report it once.
    if (reported.has(ruleId)) return;
    reported.add(ruleId);
    findings.push({ ruleId, severity, file, line: stmt.startLine, message, hint });
  };

  let reported = new Set<string>();
  let unguardedAlter: SqlStatement | null = null;
  let hasLockTimeout = false;
  let inTransaction = false;
  // Tables this file has created: still empty and unused, so locking them stalls nobody.
  const newTables = new Set<string>();

  for (const stmt of statements) {
    const clean = stmt.code;
    const rawActions = alterTableActions(clean);
    const actions = rawActions.map(topLevel);
    reported = new Set();

    const altered = ALTER_TABLE_RE.exec(clean)?.[1];
    const indexed = CREATE_INDEX_TABLE_RE.exec(clean)?.[1];
    const target = altered ?? indexed;
    const onNewTable = target !== undefined && newTables.has(tableKey(target));
    // A foreign key also locks the table it points to.
    const locksOnlyNewTables =
      onNewTable && [...clean.matchAll(REFERENCES_RE)].every((m) => newTables.has(tableKey(m[1])));

    // A table created inside a DO block may be conditional, so it does not count.
    const created = stmt.nested ? undefined : CREATE_TABLE_RE.exec(clean)?.[1];
    if (created) newTables.add(tableKey(created));
    for (const dropped of /^DROP TABLE (?:IF EXISTS )?(.*)/i.exec(clean)?.[1].split(",") ?? []) {
      newTables.delete(tableKey(dropped.replace(/ (?:CASCADE|RESTRICT)$/i, "")));
    }
    if (altered) {
      const renamed = actions.map((a) => /^RENAME TO (\S+)/i.exec(a)?.[1]).find(Boolean);
      if (renamed) {
        const schema = tableKey(altered).replace(/[^.]*$/, "");
        newTables.delete(tableKey(altered));
        if (onNewTable) newTables.add(schema + tableKey(renamed));
        else newTables.delete(schema + tableKey(renamed));
      }
      if (actions.some((a) => /^SET SCHEMA\b/i.test(a))) newTables.delete(tableKey(altered));
    }

    if (!stmt.nested) {
      if (/^(?:BEGIN|START TRANSACTION)\b/i.test(clean)) inTransaction = true;
      if (/^(?:COMMIT|END|ABORT|ROLLBACK(?! (?:WORK |TRANSACTION )?TO\b))\b/i.test(clean)) inTransaction = false;
    }

    const lockTimeout = /^SET (?:SESSION |LOCAL )?lock_timeout ?(?:=|TO\b) ?'?\s*([\w.]+)/i.exec(clean);
    if (lockTimeout) hasLockTimeout = Number.parseFloat(lockTimeout[1]) > 0;
    if (/^RESET (?:lock_timeout|ALL)\b/i.test(clean)) hasLockTimeout = false;
    if (/^ALTER TABLE\b/i.test(clean) && !hasLockTimeout && !locksOnlyNewTables) unguardedAlter ??= stmt;

    // 1. CREATE [UNIQUE] INDEX without CONCURRENTLY
    if (!onNewTable && /^CREATE (?:UNIQUE )?INDEX\b(?! CONCURRENTLY\b)/i.test(clean)) {
      push(
        stmt,
        "pg-create-index-concurrently",
        "error",
        "CREATE INDEX without CONCURRENTLY locks writes on the table",
        "Use CREATE INDEX CONCURRENTLY (outside a transaction block).",
      );
    }

    // 2. DROP INDEX without CONCURRENTLY
    if (/^DROP INDEX\b(?! CONCURRENTLY\b)/i.test(clean)) {
      push(
        stmt,
        "pg-drop-index-concurrently",
        "error",
        "DROP INDEX without CONCURRENTLY acquires an ACCESS EXCLUSIVE lock",
        "Use DROP INDEX CONCURRENTLY (outside a transaction block).",
      );
    }

    // 3. ADD COLUMN ... NOT NULL without DEFAULT
    const addsColumn = (a: string): boolean => /^ADD\b/i.test(a) && !ADD_CONSTRAINT_RE.test(a);
    if (actions.some((a) => addsColumn(a) && /\bNOT NULL\b/i.test(a) && !/\bDEFAULT\b/i.test(a))) {
      push(
        stmt,
        "pg-add-column-not-null-no-default",
        "error",
        "Adding a NOT NULL column without a DEFAULT fails on non-empty tables or requires a lock",
        "Add the column nullable first, backfill in batches, then add a CHECK/NOT NULL constraint.",
      );
    }

    // 16. ADD COLUMN that rewrites the table to fill in a value per row
    if (
      !onNewTable &&
      rawActions.some((a) => addsColumn(a) && (SERIAL_COLUMN_RE.test(a) || VOLATILE_DEFAULT_RE.test(a)))
    ) {
      push(
        stmt,
        "pg-add-column-volatile-default",
        "error",
        "Adding a serial column or a column with a volatile DEFAULT rewrites the table under an ACCESS EXCLUSIVE lock",
        "Add the column without a default, set the default in a second statement, then backfill in batches.",
      );
    }

    // 4. ADD CONSTRAINT ... FOREIGN KEY without NOT VALID
    const addsUnvalidated = (kind: string): boolean =>
      !onNewTable &&
      actions.some((a) => ADD_CONSTRAINT_RE.exec(a)?.[1].toUpperCase() === kind && !/\bNOT VALID\b/i.test(a));
    if (addsUnvalidated("FOREIGN KEY")) {
      push(
        stmt,
        "pg-add-foreign-key-not-valid",
        "error",
        "Adding a FOREIGN KEY constraint without NOT VALID scans and locks both tables",
        "Add with NOT VALID, then run ALTER TABLE ... VALIDATE CONSTRAINT in a follow-up migration.",
      );
    }

    // 5. ADD CONSTRAINT ... CHECK without NOT VALID
    if (addsUnvalidated("CHECK")) {
      push(
        stmt,
        "pg-add-check-not-valid",
        "error",
        "Adding a CHECK constraint without NOT VALID holds a lock while scanning the entire table",
        "Add with NOT VALID, then validate in a separate step with VALIDATE CONSTRAINT.",
      );
    }

    // 6. ALTER COLUMN ... TYPE
    if (actions.some((a) => ALTER_TYPE_RE.test(a))) {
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
      /^(?:DROP (?:TABLE|SCHEMA|DATABASE|OWNED)|TRUNCATE)\b/i.test(clean) ||
      /^DROP\b.*\bCASCADE$/i.test(clean) ||
      actions.some((a) => /^DROP (?!CONSTRAINT\b)/i.test(a))
    ) {
      push(
        stmt,
        "pg-destructive-drop-or-truncate",
        "error",
        "Destructive DROP (table, column, schema, database, owned or CASCADE) or TRUNCATE statement detected",
        "Ensure all running code stopped referencing it; acknowledge explicitly with -- pg-deploycheck-ignore: pg-destructive-drop-or-truncate if intentional.",
      );
    }

    // 8. Explicit LOCK TABLE
    if (/^LOCK\b/i.test(clean)) {
      push(
        stmt,
        "pg-explicit-lock-table",
        "error",
        "Explicit LOCK TABLE can stall production traffic and cause cascading timeouts",
        "Avoid explicit table locks in migrations or break the operation into safe batched steps.",
      );
    }

    // 10. REINDEX without CONCURRENTLY
    if (/^REINDEX\b/i.test(clean) && !/\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmt,
        "pg-reindex-concurrently",
        "error",
        "REINDEX without CONCURRENTLY blocks writes on the indexed table",
        "Use REINDEX INDEX/TABLE CONCURRENTLY (PostgreSQL 12+).",
      );
    }

    // 11. VACUUM FULL
    if (/^VACUUM ?(?:FULL\b|\([^)]*\bFULL\b(?! (?:false|off|0)\b))/i.test(clean)) {
      push(
        stmt,
        "pg-vacuum-full",
        "error",
        "VACUUM FULL rewrites the table with an ACCESS EXCLUSIVE lock",
        "Use standard VACUUM or pg_repack instead of VACUUM FULL in production.",
      );
    }

    // 12. UPDATE or DELETE FROM without WHERE
    const outer = topLevel(clean);
    if ((/^(?:UPDATE|DELETE FROM)\b/i.test(outer) || WITH_DML_RE.test(outer)) && !/\bWHERE\b/i.test(outer)) {
      push(
        stmt,
        "pg-dml-without-where",
        "warning",
        "UPDATE/DELETE statement without a WHERE clause affects every row in the table",
        "Add an explicit WHERE clause (and batch large backfills).",
      );
    }

    // 13. CONCURRENTLY inside a transaction block
    if ((inTransaction || stmt.nested) && /^(?:CREATE (?:UNIQUE )?INDEX|DROP INDEX|REINDEX)\b.*\bCONCURRENTLY\b/i.test(clean)) {
      push(
        stmt,
        "pg-concurrently-in-transaction",
        "error",
        "CONCURRENTLY cannot run inside a transaction block, so this migration will fail",
        "Move the statement out of BEGIN ... COMMIT, into its own migration.",
      );
    }

    // 14. SET NOT NULL scans the table
    if ((!onNewTable && actions.some((a) => SET_NOT_NULL_RE.test(a))) || addsUnvalidated("NOT NULL")) {
      push(
        stmt,
        "pg-set-not-null",
        "warning",
        "SET NOT NULL scans the whole table under an ACCESS EXCLUSIVE lock",
        "First add CHECK (col IS NOT NULL) NOT VALID and validate it; PostgreSQL 12+ then skips the scan. If that is done, acknowledge with -- pg-deploycheck-ignore: pg-set-not-null.",
      );
    }

    // 15. UNIQUE / PRIMARY KEY that builds its index under a lock
    if (
      !onNewTable &&
      actions.some(
        (a) =>
          (/^(?:UNIQUE|PRIMARY KEY)$/i.test(ADD_CONSTRAINT_RE.exec(a)?.[1] ?? "") ||
            (addsColumn(a) && /\b(?:UNIQUE|PRIMARY KEY)\b/i.test(a))) &&
          !/\bUSING INDEX\b(?! TABLESPACE\b)/i.test(a),
      )
    ) {
      push(
        stmt,
        "pg-add-unique-using-index",
        "error",
        "Adding a UNIQUE or PRIMARY KEY constraint builds its index while blocking the table",
        "Run CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT ... UNIQUE USING INDEX.",
      );
    }
  }

  // 9. ALTER TABLE runs before lock_timeout is set
  if (unguardedAlter) {
    reported = new Set();
    push(
      unguardedAlter,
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
