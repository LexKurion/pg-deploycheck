import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeEnv, parseEnvFile, scanExampleForSecrets } from "../src/env-analyzer.ts";
import type { EnvSchema } from "../src/types.ts";

describe("env-analyzer", () => {
  const schema: EnvSchema = {
    variables: {
      NODE_ENV: { type: "enum", values: ["dev", "prod"] },
      PORT: { type: "port" },
      DATABASE_URL: { type: "url", minLength: 10 },
      SUPPORT_EMAIL: { type: "email" },
      DEBUG: { type: "boolean", required: false },
      API_KEY: { type: "string", minLength: 16 },
    },
  };

  it("validates env file types, required flags, and constraints", () => {
    const content = [
      'NODE_ENV="staging"',
      "PORT=99999",
      "DATABASE_URL=not-a-url",
      "SUPPORT_EMAIL=invalid",
      "DEBUG=maybe",
    ].join("\n");

    const parsed = parseEnvFile(content);
    const res = analyzeEnv(schema, parsed.values, { file: ".env", lineMap: parsed.lines });
    assert.equal(res.errors, 6);

    const good = analyzeEnv(schema, {
      NODE_ENV: "prod",
      PORT: "8080",
      DATABASE_URL: "postgres://localhost/db",
      SUPPORT_EMAIL: "ops@example.com",
      DEBUG: "false",
      API_KEY: "1234567890123456",
    });
    assert.equal(good.errors, 0);
  });

  it("catches leaked credentials in .env.example", () => {
    const example = [
      "STRIPE_KEY=sk_live_1234567890abcdefghij",
      "AWS_KEY=AKIAIOSFODNN7EXAMPLE",
      "SAFE_PLACEHOLDER=replace_me",
    ].join("\n");

    const res = scanExampleForSecrets(example, ".env.example");
    assert.equal(res.errors, 2);
  });
});
