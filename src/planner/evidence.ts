/** A caller-owned workspace version, compared by identity equality. */
export type WorkspaceRevision = string | number;

/** Identifies a validation check and its exact target scope. */
export interface ValidationScope {
  readonly checkKey: string;
  readonly targetScope: string;
}

/** A completed validation carrying the workspace revision and order captured at dispatch. */
export interface ValidationEvidence extends ValidationScope {
  readonly workspaceRev: WorkspaceRevision;
  readonly outcome: "passed" | "failed";
  readonly summary: string;
  /** Validation dispatch timestamp in milliseconds. */
  readonly timestamp: number;
}

/** The latest unresolved failure for one check, target scope and workspace revision. */
export interface ActiveGap extends Omit<ValidationEvidence, "outcome"> {
  /** Stable deduplication key for this check and scope within the revision. */
  readonly gapId: string;
}

/** Tracks the latest validation evidence scoped to the current workspace revision. */
export class EvidenceStore {
  private revision: WorkspaceRevision | undefined;
  private readonly records = new Map<string, ValidationEvidence>();

  /**
   * Reads the current revision on write and query. Use distinct revision tokens
   * for distinct generations if the same content may be revisited.
   */
  constructor(private readonly getWorkspaceRev: () => WorkspaceRevision) {}

  /**
   * Records current-revision evidence and returns whether it was accepted.
   * A newer dispatch replaces older evidence within the same scope. At an
   * identical timestamp, a pass takes precedence over a failure.
   */
  record(evidence: ValidationEvidence): boolean {
    if (evidence.workspaceRev !== this.refreshRevision()) return false;

    const key = JSON.stringify([evidence.checkKey, evidence.targetScope]);
    const previous = this.records.get(key);
    if (previous && (
      evidence.timestamp < previous.timestamp ||
      (evidence.timestamp === previous.timestamp && previous.outcome === "passed" && evidence.outcome === "failed")
    )) return false;

    this.records.set(key, { ...evidence });
    return true;
  }

  /** Returns a snapshot of unresolved failures at the current revision. */
  activeGaps(): ActiveGap[] {
    this.refreshRevision();
    const gaps: ActiveGap[] = [];
    for (const { checkKey, targetScope, workspaceRev, summary, timestamp, outcome } of this.records.values()) {
      if (outcome === "failed") {
        gaps.push({
          gapId: JSON.stringify([checkKey, targetScope, typeof workspaceRev, String(workspaceRev)]),
          checkKey,
          targetScope,
          workspaceRev,
          summary,
          timestamp,
        });
      }
    }
    return gaps;
  }

  private refreshRevision(): WorkspaceRevision {
    const current = this.getWorkspaceRev();
    if (current !== this.revision) {
      this.records.clear();
      this.revision = current;
    }
    return current;
  }
}
