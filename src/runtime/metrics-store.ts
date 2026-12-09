import { createHash } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EscalationBudget } from "../planner/budget.js";
import type { BatchBudgetSnapshot } from "../planner/batch-plan.js";

export const defaultDecisionMetricsPath = fileURLToPath(new URL("../../eval/metrics-decisions.jsonl", import.meta.url));

export type SchedulingDecision = "escalated" | "free_dispatch" | "kept_serial" | "infra_retry" | "discard_late" | "admitted" | "rejected" | "dry_run" | "finalize_report";
export type DecisionDisposition =
  | "no_active_gap" | "revalidation_required" | "revalidation_passed"
  | "continued" | "tool_result" | "child_failed" | "child_aborted" | "delegation_unavailable"
  | "provider_rate_limited" | "validation_infra_fault" | "stale_evidence" | "stale_result"
  | "batch_executed" | "batch_serial_fallback" | "projection_preview" | "missing_raw_permission"
  | "placeholder_integrity_violated" | "over_budget";

/** One scheduling decision, scoped to the user-run generation of its extension instance. */
export interface DecisionMetric {
  readonly timestamp: string;
  readonly taskGeneration: number;
  readonly decision: SchedulingDecision;
  readonly gapIds: readonly string[];
  readonly budgetSnapshot: ReturnType<EscalationBudget["snapshot"]>;
  readonly batchBudgetSnapshot?: BatchBudgetSnapshot;
  readonly disposition: DecisionDisposition;
}

/** Derives a stable metrics identifier without serializing the check command or scope. */
export function metricGapId(gapId: string): string {
  return createHash("sha256").update(gapId).digest("hex");
}

/** Appends whole JSONL records in submission order within an extension instance. */
export class MetricsStore {
  private readonly file: string;
  private pending: Promise<void> = Promise.resolve();

  constructor(path = defaultDecisionMetricsPath) {
    this.file = resolve(path);
  }

  /** Queues one line and reports any write failure to its caller. */
  append({ timestamp, taskGeneration, decision, gapIds, budgetSnapshot, batchBudgetSnapshot, disposition }: DecisionMetric): Promise<void> {
    const line = JSON.stringify({ timestamp, taskGeneration, decision, gapIds, budgetSnapshot, batchBudgetSnapshot, disposition }) + "\n";
    const writing = this.pending.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, line, "utf8");
    });
    this.pending = writing.catch(() => {});
    return writing;
  }

  /** Waits for the writes enqueued so far, including any rejected append calls. */
  flush(): Promise<void> {
    return this.pending;
  }
}
