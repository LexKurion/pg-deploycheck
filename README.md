<p align="center">
  <img src="https://raw.githubusercontent.com/LexKurion/.github/main/assets/icons/pg-deploycheck.svg" width="76" height="76" alt="pg-deploycheck icon" />
</p>

<h1 align="center">pg-deploycheck</h1>

<p align="center">Zero-config PostgreSQL migration lock analyzer, env validator & secret-leak scanner.</p>

<p align="center">
  <a href="https://github.com/LexKurion/pg-deploycheck/actions/workflows/ci.yml"><img src="https://github.com/LexKurion/pg-deploycheck/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-1d4ed8?style=flat-square&logo=node.js&logoColor=white" alt="Node >=22.18" />
  <img src="https://img.shields.io/badge/Dependencies-0%20runtime-0f172a?style=flat-square" alt="Zero Dependencies" />
  <a href="https://github.com/sponsors/lexkurion"><img src="https://img.shields.io/badge/Sponsor-LexKurion-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white" alt="Sponsor LexKurion" /></a>
</p>

---

Zero-config **PostgreSQL migration lock analyzer, env schema validator & `.env.example` secret-leak scanner** for CI/CD.

## Why It Exists

One accidental `CREATE INDEX` without `CONCURRENTLY` can lock a production table for 20 minutes. One missing env var can crash a deploy at 2 AM. One pasted token in `.env.example` triggers a security incident. `pg-deploycheck` catches all three in PR checks with zero dependencies.

## Features

- **16 PostgreSQL Safety Rules:**
  1. `pg-create-index-concurrently`
  2. `pg-drop-index-concurrently`
  3. `pg-add-column-not-null-no-default`
  4. `pg-add-foreign-key-not-valid`
  5. `pg-add-check-not-valid`
  6. `pg-alter-column-type`
  7. `pg-destructive-drop-or-truncate`
  8. `pg-explicit-lock-table`
  9. `pg-missing-lock-timeout`
  10. `pg-reindex-concurrently`
  11. `pg-vacuum-full`
  12. `pg-dml-without-where`
  13. `pg-concurrently-in-transaction`
  14. `pg-set-not-null`
  15. `pg-add-unique-using-index`
  16. `pg-add-column-volatile-default`
- **Limits:** `DO` blocks are analyzed, but SQL built at runtime (`EXECUTE '...'`) and function bodies are not.
- **Inline Ignores:** Add `-- pg-deploycheck-ignore: <rule-id>` directly above intentional exceptions, or at the end of the same line.
- **Env Schema Validation:** Type-checks `string`, `number`, `boolean`, `url`, `email`, `enum`, `port`, `minLength`, and regex patterns.
- **`.env.example` Secret Leak Detection:** Flags AWS, Stripe live, OpenAI/Anthropic, GitHub, Slack, and PEM private keys.
- **Auto-Detection (`--auto`):** Automatically finds `prisma/migrations`, `drizzle`, `supabase/migrations`, `migrations`, `db/migrate`, `sql/migrations`, and `.env.example`.
- **PR Changed-Files Mode (`--changed-only --base <ref>`):** Only scans `.sql` files added or modified since the base branch so legacy migrations do not block new PRs.
- **GitHub Actions Native:** Emits `::error` / `::warning` annotations + Markdown step summary (`action.yml` included).

## Quickstart

Requires **Node.js >=22.18.0**.

### Via npm / npx

```bash
npm install -D @lexkurion/pg-deploycheck

# 1. Create starter env schema
npx @lexkurion/pg-deploycheck init --out env.schema.json

# 2. Analyze SQL migrations
npx @lexkurion/pg-deploycheck check-sql ./migrations

# 3. Validate env & scan .env.example
npx @lexkurion/pg-deploycheck check-env --schema env.schema.json --env .env --example .env.example

# 4. Run combined CI check with GitHub annotations
npx @lexkurion/pg-deploycheck check --sql ./migrations --example .env.example --format github

# 5. Zero-config auto-detect (Prisma, Drizzle, Supabase, .env.example) + PR changed-only mode
npx @lexkurion/pg-deploycheck check --auto --changed-only --base origin/main --format github
```

### Programmatic Usage

```ts
import { analyzeSql, analyzeEnv, scanExampleForSecrets } from "@lexkurion/pg-deploycheck";
```

### From source

```bash
node ./bin/pg-deploycheck.ts init --out env.schema.json
node ./bin/pg-deploycheck.ts check-sql ./migrations
node ./bin/pg-deploycheck.ts check-env --schema env.schema.json --env .env --example .env.example
node ./bin/pg-deploycheck.ts check --sql ./migrations --example .env.example --format github
```

## GitHub Actions

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0 # changed-only needs the base branch history
- uses: actions/setup-node@v4
  with:
    node-version: 24
- uses: LexKurion/pg-deploycheck@v0.1.2
  with:
    auto: "true"
    changed-only: "true"
    base-ref: origin/main
    format: github
```

## Testing

```bash
node --test
```

## Sponsor LexKurion

If `pg-deploycheck` saved your team from a locked-table outage, consider sponsoring at [github.com/sponsors/lexkurion](https://github.com/sponsors/lexkurion). Corporate tiers: `sponsors@lexkurion.com`.

## Repository & License

- GitHub: [github.com/LexKurion/pg-deploycheck](https://github.com/LexKurion/pg-deploycheck)
- MIT © 2026 [LexKurion](https://lexkurion.com)

---

## Part of the LexKurion Open-Source Suite

Built by **[LexKurion Technology](https://lexkurion.com)** — zero-dependency, MIT-licensed production infrastructure.

- Browse all 12 tools: **[github.com/LexKurion](https://github.com/LexKurion)** · **[lexkurion.com/open-source.html](https://lexkurion.com/open-source.html)**
- Back ongoing maintenance: **[GitHub Sponsors](https://github.com/sponsors/lexkurion)**
