import { randomUUID } from "node:crypto";
import { Type, type Static } from "typebox";
import type { AdaptiveDelegateOptions } from "../config/extension-options.js";
import type { EndpointIdentity } from "../config/policy.js";
import { ModelVisibleResultSchema, type LocalDisplayResult } from "../config/types.js";
import { BatchPlanError, planBatch, type BatchBudget } from "../planner/batch-plan.js";
import { batchSessionLimit, decideAdmission, type AdmissionEstimates } from "../planner/parallelism.js";
import { BatchQueue, type BatchExecutionResult, type BatchProgress, type BatchShardInput } from "./batch-queue.js";
import { createDelegateProcess } from "./delegate.js";
import type { DispatchPrivacy, PreparedDispatch } from "./dispatch-privacy.js";
import type { LatencyProfiler } from "./profiler.js";

const NonBlank = Type.String({ pattern: "\\S" });
export const BatchCandidateSchema = Type.Object({
  item_id: NonBlank,
  objective: NonBlank,
  target_paths: Type.Array(NonBlank),
  acceptance_criteria: Type.Array(NonBlank, { minItems: 1 }),
  depends_on: Type.Array(NonBlank, { uniqueItems: true }),
  read_only: Type.Optional(Type.Boolean()),
  requires_raw: Type.Optional(Type.Array(NonBlank)),
}, { additionalProperties: false });

export const BatchToolResultSchema = Type.Object({
  mode: Type.Literal("batch"),
  decision: Type.Union([Type.Literal("admitted"), Type.Literal("free_dispatch"), Type.Literal("rejected"), Type.Literal("preview")]),
  reason: Type.Optional(Type.String()),
  fallback: Type.Optional(Type.Literal("authorized_main_serial")),
  estimates: Type.Optional(Type.Unknown()),
  results: Type.Array(ModelVisibleResultSchema),
  execution: Type.Optional(Type.Unknown()),
  previews: Type.Optional(Type.Array(Type.Unknown())),
}, { additionalProperties: false });

type BatchCandidate = Static<typeof BatchCandidateSchema>;
type RejectedBatch = {
  readonly mode: "batch";
  readonly decision: "rejected";
  readonly reason: string;
  readonly fallback: "authorized_main_serial";
  readonly estimates?: AdmissionEstimates;
  readonly results: [];
};
type ExecutedBatch = {
  readonly mode: "batch";
  readonly decision: "admitted" | "free_dispatch";
  readonly estimates?: AdmissionEstimates;
  readonly results: Extract<BatchExecutionResult, { accepted: true }>["results"];
  readonly execution: Omit<Extract<BatchExecutionResult, { accepted: true }>, "accepted" | "results">;
};
type PreviewBatch = {
  readonly mode: "batch";
  readonly decision: "preview";
  readonly estimates?: AdmissionEstimates;
  readonly previews: ReturnType<DispatchPrivacy["preview"]>[];
  readonly results: [];
};

export function rejectBatch(reason: string, estimates?: AdmissionEstimates): RejectedBatch {
  return { mode: "batch", decision: "rejected", reason, fallback: "authorized_main_serial", estimates, results: [] };
}

/** Runs a batch through the shared privacy and executor path, applying admission only in gated mode. */
export async function delegateBatch(
  candidates: readonly BatchCandidate[],
  options: AdaptiveDelegateOptions,
  run: {
    cwd: string;
    signal: AbortSignal;
    profiler: LatencyProfiler;
    budget: BatchBudget;
    completedItems: ReadonlySet<string>;
    onProgress: (state: BatchProgress) => void;
    privacy?: DispatchPrivacy;
    main?: () => EndpointIdentity;
    dryRun?: boolean;
    display?: (result: LocalDisplayResult) => void;
  },
): Promise<ExecutedBatch | RejectedBatch | PreviewBatch> {
  const prepStarted = performance.now();
  const free = options.delegateMode === "free";
  let plan;
  try {
    plan = planBatch({
      mode: "batch",
      items: candidates.map(({ item_id, target_paths, acceptance_criteria, depends_on, read_only }) => ({
        // All children have no tools. A free proposal can ask for advice about
        // a write, but the executor still only operates on read-only snapshots.
        item_id, target_paths, acceptance: acceptance_criteria, depends_on, read_only: free || (read_only ?? true),
      })),
    }, options.batch.max_concurrency, run.completedItems);
  } catch (error) {
    if (error instanceof BatchPlanError) {
      return rejectBatch(!free && error.code === "unknown_dependency" ? "serial_dependency" : error.code);
    }
    throw error;
  }

  let estimates: AdmissionEstimates | undefined;
  if (free) {
    if (!plan.items.length) return rejectBatch("invalid_candidate");
  } else {
    // Apply structural gates even when no profile has been collected yet.
    const structural = decideAdmission(plan.items, {}, options.batch, run.completedItems);
    if (!structural.admitted && !structural.missingProfile) return rejectBatch(structural.reason);

    try {
      const [main, boot, wave, prep, merge] = await Promise.all([
        run.profiler.summary("t_item_main", "calibration"),
        run.profiler.summary("t_boot", "dispatch"),
        run.profiler.summary("t_wave_sub", "dispatch"),
        run.profiler.summary("t_prep", "dispatch"),
        run.profiler.summary("t_merge", "dispatch"),
      ]);
      const admission = decideAdmission(plan.items, {
        t_item_main: main,
        t_boot: boot ?? await run.profiler.summary("t_boot", "calibration"),
        t_wave_sub: wave ?? await run.profiler.summary("t_wave_sub", "calibration"),
      }, {
        ...options.batch,
        t_prep: prep?.median ?? options.batch.t_prep,
        t_merge: merge?.median ?? options.batch.t_merge,
        collab_overhead_budget_tokens: run.budget.snapshot().availableTokens,
      }, run.completedItems);
      if (!admission.admitted) return rejectBatch(admission.reason, admission.estimates);
      estimates = admission.estimates;
    } catch {
      return rejectBatch("profile_unavailable");
    }
  }
  const sessionLimit = estimates?.S ?? batchSessionLimit(plan.items.length, options.batch.retry_reserve_ratio ?? 0.2);
  const tokensPerSession = options.batch.Tok_overhead;
  if (free && (!Number.isSafeInteger(sessionLimit) ||
    sessionLimit * tokensPerSession > run.budget.snapshot().availableTokens)) return rejectBatch("over_budget");
  if (run.signal.aborted) return rejectBatch("cancelled", estimates);

  const privacy = run.privacy;
  if (!privacy || !run.main) return rejectBatch("projection_unavailable", estimates);
  const prepared = new Map<string, PreparedDispatch>();
  const inputs = new Map<string, BatchShardInput>();
  for (const shard of candidates) {
    if (run.signal.aborted) return rejectBatch("cancelled", estimates);
    const projection = await privacy.prepare({
      envelopeId: randomUUID(), createdAt: new Date().toISOString(), taskKind: "analyze",
      objective: shard.objective, targetPaths: shard.target_paths,
      contextScope: shard.target_paths.length ? ["target_files"] : [], acceptanceCriteria: shard.acceptance_criteria,
    }, shard.requires_raw ?? [], run.signal);
    if (projection.status !== "prepared") return rejectBatch(projection.status, estimates);
    prepared.set(shard.item_id, projection);
    inputs.set(shard.item_id, { envelope: projection.envelope });
  }
  if (run.signal.aborted) return rejectBatch("cancelled", estimates);
  const main = run.main;
  if (run.dryRun) return {
    mode: "batch", decision: "preview", estimates,
    previews: [...prepared.values()].map((projection) => privacy.preview(projection, main())), results: [],
  };
  const queue = new BatchQueue((itemId, _kind, signal) => {
    signal.throwIfAborted();
    return createDelegateProcess(options, "none", true, prepared.get(itemId)!.target);
  }, run.budget, run.profiler);
  const finished = await queue.run(plan, inputs, {
    maxConcurrency: estimates?.C ?? options.batch.max_concurrency,
    sessionLimit,
    tokensPerSession,
    prepMs: performance.now() - prepStarted,
    signal: run.signal,
    onProgress: run.onProgress,
  });
  if (!finished.accepted) return rejectBatch(finished.reason, estimates);
  const { accepted: _accepted, results, ...execution } = finished;
  const visible = results.map((result, index) => {
    const returned = privacy.finish(prepared.get(plan.items[index].item_id)!, result, main());
    if (returned.local && !run.signal.aborted) run.display?.(returned.local);
    return returned.visible;
  });
  return { mode: "batch", decision: free ? "free_dispatch" : "admitted", estimates, results: visible, execution };
}
