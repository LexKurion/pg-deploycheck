export type Severity = "error" | "warning";

export interface Finding {
  ruleId: string;
  severity: Severity;
  file: string;
  line: number;
  message: string;
  hint: string;
}

export interface SqlAnalysisResult {
  file: string;
  findings: Finding[];
  errors: number;
  warnings: number;
}

export type EnvVarType =
  | "string"
  | "number"
  | "boolean"
  | "url"
  | "email"
  | "enum"
  | "port";

export interface EnvVarSpec {
  type: EnvVarType;
  required?: boolean;
  minLength?: number;
  pattern?: string;
  values?: string[];
  description?: string;
}

export interface EnvSchema {
  variables: Record<string, EnvVarSpec>;
}

export interface EnvAnalysisResult {
  file: string;
  findings: Finding[];
  errors: number;
  warnings: number;
}

export interface GuardReport {
  sqlResults: SqlAnalysisResult[];
  envResults: EnvAnalysisResult[];
  totalErrors: number;
  totalWarnings: number;
  passed: boolean;
}
