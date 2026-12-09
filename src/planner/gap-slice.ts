import { validateTaskEnvelope, type TaskEnvelope } from "../config/types.js";
import type { ActiveGap, ValidationScope } from "./evidence.js";

/** Caller-selected files, context categories and recheck criteria for one validation scope. */
export interface GapSliceOptions extends ValidationScope {
  readonly envelopeId: string;
  readonly createdAt: string;
  readonly targetPaths: readonly string[];
  readonly contextScope: readonly string[];
  readonly recheckCommand: string;
  readonly expectedResult: string;
}

/**
 * Projects one active gap into an analysis envelope. The caller supplies
 * envelope metadata and the paths already selected for this check and scope.
 * The recheck command is recorded as acceptance criteria.
 */
export function sliceGap(gap: ActiveGap, options: GapSliceOptions): TaskEnvelope {
  if (gap.checkKey !== options.checkKey || gap.targetScope !== options.targetScope) {
    throw new Error("Gap slice options must match the active check and target scope");
  }
  if (!gap.summary.trim() || !options.recheckCommand.trim() || !options.expectedResult.trim()) {
    throw new Error("Gap slice requires a failure summary, a recheck command and an expected result");
  }

  const envelope: TaskEnvelope = {
    envelopeId: options.envelopeId,
    taskKind: "analyze",
    objective: gap.summary,
    contextScope: [...new Set(options.contextScope)],
    targetPaths: [...new Set(options.targetPaths)],
    acceptanceCriteria: [`Recheck with ${options.recheckCommand}`, `Expect ${options.expectedResult}`],
    createdAt: options.createdAt,
  };
  if (!validateTaskEnvelope(envelope)) throw new Error("Gap slice must produce a valid TaskEnvelope");
  return envelope;
}
