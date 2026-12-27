import type { EnvAnalysisResult, EnvSchema, EnvVarSpec, EnvVarType, Finding } from "./types.ts";

const VALID_VAR_TYPES: readonly EnvVarType[] = [
  "string",
  "number",
  "boolean",
  "url",
  "email",
  "enum",
  "port",
];

const SECRET_LEAK_PATTERNS: readonly { name: string; regex: RegExp; placeholder?: RegExp }[] = [
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Stripe live secret", regex: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  { name: "Stripe restricted live key", regex: /\brk_live_[0-9A-Za-z]{16,}\b/ },
  {
    name: "OpenAI/Anthropic key",
    regex: /\bsk-[0-9A-Za-z_-]{20,}\b/,
    placeholder: /your|replace|example|placeholder|xxx/i,
  },
  { name: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "GitHub token", regex: /\bgh[pousr]_[0-9A-Za-z_]{20,}\b/ },
  { name: "npm token", regex: /\bnpm_[0-9A-Za-z]{30,}\b/ },
  { name: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "JWT token", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: "PEM private key", regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
];

const PLACEHOLDER_PASSWORDS = new Set([
  "password",
  "pass",
  "postgres",
  "changeme",
  "replace_me",
  "your_password",
  "example",
  "secret",
  "xxx",
]);

const DB_URL_CRED_RE = /\bpostgres(?:ql)?:\/\/[^:\s/]+:([^@\s/]+)@/i;

export function validateEnvSchema(input: unknown): EnvSchema {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid env schema: root must be a JSON object");
  }
  const obj = input as Record<string, unknown>;
  if (obj.variables === null || typeof obj.variables !== "object" || Array.isArray(obj.variables)) {
    throw new Error('Invalid env schema: "variables" must be an object');
  }

  const errors: string[] = [];
  for (const [key, rawSpec] of Object.entries(obj.variables as Record<string, unknown>)) {
    if (rawSpec === null || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
      errors.push(`variables.${key} must be an object`);
      continue;
    }
    const spec = rawSpec as Record<string, unknown>;
    if (!VALID_VAR_TYPES.includes(spec.type as EnvVarType)) {
      errors.push(`variables.${key}.type must be one of: ${VALID_VAR_TYPES.join(", ")}`);
    }
    if (spec.type === "enum" && (!Array.isArray(spec.values) || spec.values.length === 0)) {
      errors.push(`variables.${key}.values must be a non-empty array for enum type`);
    }
    if (spec.pattern !== undefined) {
      if (typeof spec.pattern !== "string") {
        errors.push(`variables.${key}.pattern must be a regex string`);
      } else {
        try {
          new RegExp(spec.pattern);
        } catch {
          errors.push(`variables.${key}.pattern "${spec.pattern}" is not a valid regex`);
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid env schema:\n  - ${errors.join("\n  - ")}`);
  }

  return input as EnvSchema;
}

export function parseEnvFile(content: string): { values: Record<string, string>; lines: Record<string, number> } {
  const values: Record<string, string> = {};
  const lines: Record<string, number> = {};
  const rawLines = content.split("\n");

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/, "");
    const raw = trimmed.slice(eqIdx + 1);
    // `#` starts a comment after a closing quote, or after a space in an unquoted value.
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(raw.trim());
    const val = quoted ? quoted[2] : raw.replace(/\s+#.*$/, "").trim();
    values[key] = val;
    lines[key] = i + 1;
  }

  return { values, lines };
}

function validateValue(key: string, value: string, spec: EnvVarSpec): string | null {
  if (spec.minLength !== undefined && value.length < spec.minLength) {
    return `"${key}" length ${value.length} is shorter than minLength ${spec.minLength}`;
  }

  if (spec.pattern && !new RegExp(spec.pattern).test(value)) {
    return `"${key}" does not match pattern /${spec.pattern}/`;
  }

  switch (spec.type) {
    case "number":
      if (value.trim() === "" || !Number.isFinite(Number(value))) {
        return `"${key}" must be a valid number`;
      }
      return null;
    case "port": {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 65_535) {
        return `"${key}" must be a valid TCP port (1-65535)`;
      }
      return null;
    }
    case "boolean":
      if (!["true", "false", "1", "0"].includes(value.toLowerCase())) {
        return `"${key}" must be a boolean (true/false/1/0)`;
      }
      return null;
    case "url":
      try {
        new URL(value);
        return null;
      } catch {
        return `"${key}" must be a valid URL`;
      }
    case "email":
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return `"${key}" must be a valid email address`;
      }
      return null;
    case "enum":
      if (!spec.values || !spec.values.includes(value)) {
        return `"${key}" must be one of [${(spec.values ?? []).join(", ")}]`;
      }
      return null;
    case "string":
    default:
      return null;
  }
}

export function scanExampleForSecrets(content: string, file = ".env.example"): EnvAnalysisResult {
  const findings: Finding[] = [];
  const rawLines = content.split("\n");

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.trim().startsWith("#")) continue;
    for (const pat of SECRET_LEAK_PATTERNS) {
      const matches = line.match(new RegExp(pat.regex, "g")) ?? [];
      if (matches.some((match) => !pat.placeholder?.test(match))) {
        findings.push({
          ruleId: "env-example-secret-leak",
          severity: "error",
          file,
          line: i + 1,
          message: `Possible real ${pat.name} leaked in ${file}`,
          hint: "Replace real credentials with dummy placeholders (e.g. sk_live_replace_me).",
        });
      }
    }

    const dbMatch = line.match(DB_URL_CRED_RE);
    if (dbMatch) {
      const pw = dbMatch[1].toLowerCase();
      const isPlaceholder =
        PLACEHOLDER_PASSWORDS.has(pw) ||
        pw.includes("replace") ||
        pw.includes("example") ||
        pw.includes("placeholder") ||
        /^<.*>$/.test(pw);
      if (!isPlaceholder && pw.length >= 6) {
        findings.push({
          ruleId: "env-example-secret-leak",
          severity: "error",
          file,
          line: i + 1,
          message: `Possible real database password leaked in ${file}`,
          hint: "Use a clear placeholder like postgres://user:password@localhost:5432/db in .env.example.",
        });
      }
    }
  }

  return {
    file,
    findings,
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
  };
}

export function analyzeEnv(
  schema: EnvSchema,
  envValues: Record<string, string>,
  options?: { file?: string; lineMap?: Record<string, number> },
): EnvAnalysisResult {
  const file = options?.file ?? ".env";
  const lineMap = options?.lineMap ?? {};
  const findings: Finding[] = [];

  for (const [key, spec] of Object.entries(schema.variables)) {
    const value = Object.hasOwn(envValues, key) ? envValues[key] : undefined;
    const isRequired = spec.required !== false;

    if (value === undefined || value.length === 0) {
      if (isRequired) {
        findings.push({
          ruleId: "env-missing-required",
          severity: "error",
          file,
          line: Object.hasOwn(lineMap, key) ? lineMap[key] : 1,
          message: `Required environment variable "${key}" is missing or empty`,
          hint: spec.description ?? `Set ${key} (${spec.type}) before deploying.`,
        });
      }
      continue;
    }

    const errorMsg = validateValue(key, value, spec);
    if (errorMsg) {
      findings.push({
        ruleId: "env-invalid-value",
        severity: "error",
        file,
        line: Object.hasOwn(lineMap, key) ? lineMap[key] : 1,
        message: errorMsg,
        hint: spec.description ?? `Expected type "${spec.type}".`,
      });
    }
  }

  return {
    file,
    findings,
    errors: findings.filter((f) => f.severity === "error").length,
    warnings: findings.filter((f) => f.severity === "warning").length,
  };
}
