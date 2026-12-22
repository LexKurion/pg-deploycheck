import type { EnvAnalysisResult, EnvSchema, EnvVarSpec, Finding } from "./types.ts";

const SECRET_LEAK_PATTERNS: readonly Array<{ name: string; regex: RegExp }> = [
  { name: "AWS access key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Stripe live secret", regex: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  { name: "OpenAI/Anthropic key", regex: /\bsk-[0-9A-Za-z_-]{20,}\b/ },
  { name: "GitHub token", regex: /\bgh[pousr]_[0-9A-Za-z_]{20,}\b/ },
  { name: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "PEM private key", regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
];

export function parseEnvFile(content: string): { values: Record<string, string>; lines: Record<string, number> } {
  const values: Record<string, string> = {};
  const lines: Record<string, number> = {};
  const rawLines = content.split("\n");

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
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
      if (pat.regex.test(line)) {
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
    const value = envValues[key];
    const isRequired = spec.required !== false;

    if (value === undefined || value.length === 0) {
      if (isRequired) {
        findings.push({
          ruleId: "env-missing-required",
          severity: "error",
          file,
          line: lineMap[key] ?? 1,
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
        line: lineMap[key] ?? 1,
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
