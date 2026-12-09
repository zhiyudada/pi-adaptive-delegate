import { classifyFault, findValidationDiagnostic, isValidationTool } from "./faults.js";

/** Evidence-relevant output of a completed tool. */
export type AdaptedValidation =
  | { outcome: "passed"; summary: string }
  | { outcome: "capability_gap"; summary: string; targetPath?: string }
  | { outcome: "infra_fault" | "unknown" };

/** Uses structured shell exits and diagnostics. An unstructured tool error is unknown. */
export function adaptToolResult(toolName: string, structuredContent: unknown, isError: boolean): AdaptedValidation {
  const fault = classifyFault({ toolName, structuredContent, isError });
  if (!isValidationTool(toolName) || !structuredContent || typeof structuredContent !== "object") {
    return { outcome: fault === "infra_fault" ? fault : "unknown" };
  }
  const { exit_code, output } = structuredContent as { exit_code?: unknown; output?: unknown };
  if (fault === "infra_fault") return { outcome: fault };
  if (exit_code === 0) return { outcome: "passed", summary: "Validation exited with code 0" };
  if (fault === "capability_gap" && typeof output === "string") {
    const diagnostic = findValidationDiagnostic(output);
    if (diagnostic) {
      const targetPath = /^(?:FAIL(?:ED)?\s+)?([^\r\n]+?\.[a-z][\w-]{0,15})(?=:\d|\(\d|::|\s|$)/i.exec(diagnostic)?.[1];
      return { outcome: fault, summary: diagnostic.slice(0, 1_000), targetPath };
    }
  }
  return { outcome: "unknown" };
}
