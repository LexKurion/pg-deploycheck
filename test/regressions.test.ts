import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnvFile, scanExampleForSecrets } from "../src/env-analyzer.ts";
import { analyzeSql } from "../src/sql-analyzer.ts";

const CLI = fileURLToPath(new URL("../bin/pg-deploycheck.ts", import.meta.url));
const LT = "SET lock_timeout = '2s';\n";
const rules = (sql: string): string[] => analyzeSql(sql).findings.map((f) => f.ruleId).sort();

const DROP = "pg-destructive-drop-or-truncate";
const CASES: Array<[sql: string, expected: string[]]> = [
  // Text that only looks like dangerous SQL
  ["COMMENT ON TABLE a IS 'do not DROP TABLE t';", []],
  ["INSERT INTO log VALUES ('TRUNCATE users');", []],
  ["INSERT INTO log VALUES (E'it\\'s; DROP TABLE t');", []],
  ['SELECT "drop table" FROM t;', []],
  ["/* a /* nested */ DROP TABLE t; */ SELECT 1;", []],
  ["CREATE FUNCTION f() RETURNS void AS $$ BEGIN DROP TABLE t; END $$ LANGUAGE plpgsql;", []],
  [`${LT}ALTER TABLE t ADD CONSTRAINT c CHECK (x IS NOT NULL) NOT VALID;`, []],
  [`${LT}ALTER TABLE t ADD CONSTRAINT c FOREIGN KEY (a) REFERENCES b (id) NOT VALID;`, []],
  [`${LT}ALTER TABLE t ADD COLUMN a text, ADD COLUMN b int NOT NULL DEFAULT 0;`, []],
  [`${LT}ALTER TABLE t ADD CONSTRAINT u UNIQUE USING INDEX t_u;`, []],
  [`${LT}ALTER TABLE t DROP CONSTRAINT c;`, []],
  [`${LT}ALTER TABLE t ALTER COLUMN type SET DEFAULT 'x';`, []],
  [`${LT}ALTER TABLE t ALTER COLUMN type TYPE bigint;`, ["pg-alter-column-type"]],
  ["CREATE INDEX CONCURRENTLY i ON t (a);", []],
  ["BEGIN; SELECT 1; COMMIT; CREATE INDEX CONCURRENTLY i ON t (a);", []],
  ["VACUUM (ANALYZE) t;", []],
  ["UPDATE t SET a = 1 WHERE id = 2;", []],

  // Dangerous SQL that used to slip through
  [`${LT}ALTER TABLE t ALTER COLUMN a SET DEFAULT '--x', DROP COLUMN b;`, [DROP]],
  [`${LT}ALTER TABLE t DROP b;`, [DROP]],
  ["SELECT '/*'; DROP TABLE t; SELECT '*/';", [DROP]],
  ["DO $$ BEGIN IF true THEN DROP TABLE t; END IF; END $$;", [DROP]],
  [`${LT}ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES b (id);`, ["pg-add-foreign-key-not-valid"]],
  [`${LT}ALTER TABLE t ADD CHECK (a > 0);`, ["pg-add-check-not-valid"]],
  [
    `${LT}ALTER TABLE t ADD CONSTRAINT c CHECK (a > 0) NOT VALID, ADD CONSTRAINT d CHECK (b > 0);`,
    ["pg-add-check-not-valid"],
  ],
  [
    `${LT}ALTER TABLE t ADD COLUMN a int DEFAULT 0, ADD COLUMN b int NOT NULL;`,
    ["pg-add-column-not-null-no-default"],
  ],
  [`${LT}ALTER TABLE "s"."t" ALTER c TYPE bigint;`, ["pg-alter-column-type"]],
  [`${LT}ALTER TABLE t ALTER COLUMN c SET NOT NULL;`, ["pg-set-not-null"]],
  [`${LT}ALTER TABLE t ADD CONSTRAINT u UNIQUE (a);`, ["pg-add-unique-using-index"]],
  [`${LT}ALTER TABLE t ADD PRIMARY KEY (id);`, ["pg-add-unique-using-index"]],
  ["UPDATE ONLY t SET a = 1;", ["pg-dml-without-where"]],
  ["UPDATE t SET a = (SELECT b FROM c WHERE c.id = 1);", ["pg-dml-without-where"]],
  ["VACUUM (FULL) t;", ["pg-vacuum-full"]],
  ["VACUUM (VERBOSE, FULL) t;", ["pg-vacuum-full"]],
  ["CREATE INDEX concurrently_i ON t (a);", ["pg-create-index-concurrently"]],
  ["BEGIN; CREATE INDEX CONCURRENTLY i ON t (a); COMMIT;", ["pg-concurrently-in-transaction"]],
  ["SET lock_timeout = 0; ALTER TABLE t ADD COLUMN a int;", ["pg-missing-lock-timeout"]],
  ["SET lock_timeout = '0s'; ALTER TABLE t ADD COLUMN a int;", ["pg-missing-lock-timeout"]],
  ["ALTER TABLE t ADD COLUMN a int; SET lock_timeout = '2s';", ["pg-missing-lock-timeout"]],
];

describe("analyzeSql regressions", () => {
  for (const [sql, expected] of CASES) {
    it(sql.replace(LT, "").replace(/\s+/g, " "), () => assert.deepEqual(rules(sql), expected));
  }

  it("accepts every way of writing a real lock_timeout", () => {
    for (const set of ["SET LOCAL lock_timeout TO '2s'", "SET lock_timeout=2000", "set session lock_timeout = '1.5min'"]) {
      assert.deepEqual(rules(`${set}; ALTER TABLE t ADD COLUMN a int;`), [], set);
    }
  });

  it("reports the right lines, also inside DO blocks", () => {
    const sql = "SELECT 'a\nb';\n-- note\nDROP TABLE a;\nDO $$\nBEGIN\n  DROP TABLE b;\nEND $$;\n";
    assert.deepEqual(analyzeSql(sql).findings.map((f) => f.line), [4, 6]);
  });

  it("honours an ignore comment for its own statement only", () => {
    const sql = `-- pg-deploycheck-ignore: ${DROP}\nDROP TABLE a;\nDROP TABLE b;`;
    assert.deepEqual(analyzeSql(sql).findings.map((f) => f.line), [3]);
    assert.deepEqual(rules(`SELECT '-- pg-deploycheck-ignore: all'; DROP TABLE a;`), [DROP]);
  });
});

describe("CLI regressions", () => {
  it("rejects an option without a value", () => {
    const res = spawnSync(process.execPath, [CLI, "check", "--sql"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /--sql needs a value/);
  });
});

describe("audit findings", () => {
  it("applies a trailing ignore comment to its own statement, and allows a reason", () => {
    const trailing = `DROP TABLE old_tmp; -- pg-deploycheck-ignore: ${DROP}\nDROP TABLE users;`;
    assert.deepEqual(analyzeSql(trailing).findings.map((f) => f.line), [2]);
    assert.deepEqual(rules(`-- pg-deploycheck-ignore: ${DROP} - unused, all gone\nDROP TABLE a;`), []);
    assert.deepEqual(rules(`SELECT 1; /* -- pg-deploycheck-ignore: ${DROP} */ DROP TABLE a;`), []);
  });

  it("flags destructive and table-rewriting statements", () => {
    for (const sql of [
      "DROP SCHEMA public CASCADE;",
      "DROP DATABASE app;",
      "DROP OWNED BY app;",
      "DROP TYPE status CASCADE;",
    ]) {
      assert.deepEqual(rules(sql), [DROP], sql);
    }
    for (const column of [
      "id uuid NOT NULL DEFAULT gen_random_uuid()",
      "r float DEFAULT (random() * 10)",
      "n bigserial",
    ]) {
      assert.deepEqual(rules(`${LT}ALTER TABLE t ADD COLUMN ${column};`), ["pg-add-column-volatile-default"], column);
    }
    for (const column of [
      "a timestamptz DEFAULT now()",
      "a timestamptz DEFAULT CURRENT_TIMESTAMP",
      "a text DEFAULT 'random()'",
      "a int NOT NULL DEFAULT 0",
      "serial text",
    ]) {
      assert.deepEqual(rules(`${LT}ALTER TABLE t ADD COLUMN ${column};`), [], column);
    }
    assert.deepEqual(rules("WITH x AS (SELECT 1) DELETE FROM users;"), ["pg-dml-without-where"]);
    assert.deepEqual(rules("WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE;"), []);
  });

  it("does not flag index and constraint rules on a table the file creates", () => {
    const after = (table: string): string =>
      [
        `CREATE UNIQUE INDEX i ON ${table} (a);`,
        `ALTER TABLE ${table} ADD CONSTRAINT f FOREIGN KEY (a) REFERENCES ${table} (id);`,
        `ALTER TABLE ${table} ADD CONSTRAINT u UNIQUE (a);`,
      ].join("\n");
    assert.deepEqual(rules(`CREATE TABLE "Post" (id int);\n${after('"Post"')}`), []);
    assert.deepEqual(rules(`CREATE TABLE public.post (id int);\n${after("Post")}`), []);
    assert.deepEqual(rules(`CREATE TABLE "s"."t" (id int);\n${after("s.t")}`), []);

    const flagged = [
      "pg-add-foreign-key-not-valid",
      "pg-add-unique-using-index",
      "pg-create-index-concurrently",
      "pg-missing-lock-timeout",
    ];
    for (const create of [
      "",
      "CREATE TABLE IF NOT EXISTS post (id int);",
      'CREATE TABLE "Post" (id int);',
      "CREATE TABLE other.post (id int);",
      "CREATE TABLE post (id int); DROP TABLE IF EXISTS x; ALTER TABLE post RENAME TO archived;",
    ]) {
      const found = rules(`${create}\n${after("post")}`).filter((r) => r !== DROP);
      assert.deepEqual([...new Set(found)], flagged, create);
    }
    assert.deepEqual(
      rules("CREATE TABLE a (id int); ALTER TABLE a ADD FOREIGN KEY (id) REFERENCES users (id);"),
      ["pg-missing-lock-timeout"],
    );
  });

  it("reads common .env syntax and skips placeholder keys", () => {
    const { values } = parseEnvFile(`export API=abc\nPORT=3000 # web\nQ="a # b" # c\nH=ab#cd\nE= # none`);
    assert.deepEqual(values, { API: "abc", PORT: "3000", Q: "a # b", H: "ab#cd", E: "" });
    assert.equal(scanExampleForSecrets("OPENAI_API_KEY=sk-your-openai-api-key-here").errors, 0);
    assert.equal(scanExampleForSecrets(`K=sk-${"a1".repeat(12)}`).errors, 1);
  });
});
