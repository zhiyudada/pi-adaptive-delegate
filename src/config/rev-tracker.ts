import type { WorkspaceRevision } from "../planner/evidence.js";

/** Workspace version source for binding validation results to their dispatch revision. */
export interface RevTracker {
  getWorkspaceRev(): WorkspaceRevision;
  observeToolResult(toolName: string): void;
}

/**
 * Phase 2 uses a generation counter. It observes edit/write results including
 * failed edits. Shell writes and out-of-band changes require a caller-provided
 * tracker, such as a content hash.
 */
export class GenerationRevTracker implements RevTracker {
  private revision = 0;

  getWorkspaceRev(): number {
    return this.revision;
  }

  observeToolResult(toolName: string): void {
    if (toolName === "edit" || toolName === "write") this.revision++;
  }
}
