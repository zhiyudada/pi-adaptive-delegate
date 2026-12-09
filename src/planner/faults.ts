/** Structured validation output selected from a tool result by the calling adapter. */
export interface ValidationToolResult {
  readonly toolName: string;
  readonly structuredContent?: unknown;
  readonly isError: boolean;
}

/** Only a capability gap is eligible to create failure evidence. */
export type FaultClassification = "capability_gap" | "infra_fault" | "unknown";

const shellTools = new Set(["bash", "powershell"]);
const infrastructureCodes = new Set([
  "ETIMEDOUT", "ERR_TIMEOUT", "ENOENT", "EACCES", "ECONNREFUSED",
  "COMMAND_NOT_FOUND", "RATE_LIMIT_EXCEEDED", "RATE_LIMITED", "TOO_MANY_REQUESTS",
]);
const infrastructureMessages = [
  /\bcommand timed out\b|^\s*timeout:\d/im,
  /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status(?: code)?)[:\s]+429\b|\b429\s+too many requests\b|^\s*(?:error:\s*)?(?:rate limit exceeded|too many requests)\b/im,
  /\bcommand not found\b|\bCommandNotFoundException\b|\bis not recognized as (?:an internal or external command|the name of a cmdlet)\b/i,
  /\b(?:spawn|exec)\s+[^\r\n]+\s+(?:ENOENT|EACCES)\b|\bmissing required environment variable\b/i,
];
const fileLocation = /[\w.-]\.[a-z][\w-]{0,15}(?::\d+(?::\d+)?|\(\d+(?:\s*,\s*\d+)?\))(?=[:\s]|$)/i;
const failedTest = /^\s*(?:FAIL(?:ED)?[ \t]+\S+\.[\w-]+(?=\s|::|$)|not ok[ \t]+\d+[ \t]+-[ \t]+\S|[✖×][ \t]+\S)/im;

/** Whether a tool uses the supported structured shell result format. */
export function isValidationTool(toolName: string): boolean {
  return shellTools.has(toolName);
}

/** Selects a file location or named failed test from shell output. */
export function findValidationDiagnostic(output: string): string | undefined {
  return output.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/)
    .find((line) => fileLocation.test(line) || failedTest.test(line))?.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasInfrastructureStatus(fields: Record<string, unknown>): boolean {
  return fields.timeout === true || fields.timedOut === true || fields.timed_out === true ||
    fields.status === "timeout" || fields.status === "timed_out" ||
    [fields.status, fields.statusCode, fields.status_code].some((status) => status === 429 || status === "429") ||
    (typeof fields.code === "string" && infrastructureCodes.has(fields.code.toUpperCase()));
}

/**
 * Classifies explicit infrastructure signals before looking for shell validation
 * failures with a file position or named failing test. A bare error flag, an
 * unlocated failure or a successful exit yields unknown.
 */
export function classifyFault(result: ValidationToolResult): FaultClassification {
  const data = result.structuredContent;
  if (!isRecord(data)) return "unknown";

  const error = isRecord(data.error) ? data.error : undefined;
  if (hasInfrastructureStatus(data) || (error && hasInfrastructureStatus(error))) return "infra_fault";
  if (data.exit_code === 0 && !result.isError) return "unknown";

  const output = typeof data.output === "string" ? data.output.replace(/\u001b\[[0-9;]*m/g, "") : "";
  const messages = [output, data.message, data.error, error?.message]
    .filter((message): message is string => typeof message === "string")
    .join("\n");
  if (infrastructureMessages.some((pattern) => pattern.test(messages))) return "infra_fault";

  if (isValidationTool(result.toolName) && Number.isInteger(data.exit_code) && data.exit_code !== 0 &&
    findValidationDiagnostic(output)) return "capability_gap";
  return "unknown";
}
