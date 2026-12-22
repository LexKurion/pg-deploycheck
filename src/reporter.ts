import type { Finding, GuardReport } from "./types.ts";

function collectFindings(report: GuardReport): Finding[] {
  const all: Finding[] = [];
  for (const r of report.sqlResults) all.push(...r.findings);
  for (const r of report.envResults) all.push(...r.findings);
  return all;
}

export function formatTerminal(report: GuardReport): string {
  const findings = collectFindings(report);
  const lines: string[] = [];
  lines.push(
    `pg-deploycheck — ${report.passed ? "PASS" : "FAIL"} (${report.totalErrors} error(s), ${report.totalWarnings} warning(s))`,
  );
  for (const f of findings) {
    const tag = f.severity === "error" ? "ERROR" : "WARN ";
    lines.push(`  [${tag}] ${f.file}:${f.line} (${f.ruleId}) — ${f.message}`);
    lines.push(`          Hint: ${f.hint}`);
  }
  return lines.join("\n");
}

export function formatJson(report: GuardReport): string {
  return JSON.stringify(report, null, 2);
}

export function formatGithubActions(report: GuardReport): string {
  const findings = collectFindings(report);
  const lines: string[] = [];
  for (const f of findings) {
    lines.push(`::${f.severity} file=${f.file},line=${f.line},title=${f.ruleId}::${f.message} (${f.hint})`);
  }
  lines.push("");
  lines.push(`## pg-deploycheck — ${report.passed ? "PASS" : "FAIL"}`);
  lines.push(`- Errors: **${report.totalErrors}**`);
  lines.push(`- Warnings: **${report.totalWarnings}**`);
  return lines.join("\n");
}
