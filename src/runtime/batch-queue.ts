import { BatchBudget, type BatchBudgetSnapshot, type BatchPlan } from "../planner/batch-plan.js";
import { validateTaskEnvelope, type ModelVisibleResult, type TaskEnvelope } from "../config/types.js";
import { runDelegateAttempt, type DelegateFile, type DelegateProcess } from "./delegate.js";
import type { LatencyProfiler, WaveShardLatency } from "./profiler.js";

/** The isolated prompt and explicitly projected read-only material for a shard. */
export interface BatchShardInput {
  readonly envelope: TaskEnvelope;
  readonly files?: readonly DelegateFile[];
}

/** Creates a fresh Pi process and isolated profile without starting it. */
export type BatchProcessFactory = (
  itemId: string, kind: "initial" | "retry", signal: AbortSignal,
) => Promise<DelegateProcess>;

export interface BatchProgress {
  readonly wave: number;
  readonly initialWaves: number;
  readonly retry: boolean;
  readonly finished: number;
  readonly total: number;
  readonly active: number;
  readonly tokens: number;
  readonly estimated: boolean;
}

export interface BatchAttemptTiming {
  readonly kind: "initial" | "retry";
  readonly elapsedMs: number;
  readonly tBootMs?: number;
  readonly settleMs?: number;
  readonly exitConfirmed: boolean;
}

export interface BatchExecutionOptions {
  readonly maxConcurrency: number;
  readonly sessionLimit: number;
  readonly tokensPerSession: number;
  readonly prepMs: number;
  readonly signal: AbortSignal;
  readonly settleTimeoutMs?: number;
  readonly onProgress?: (progress: BatchProgress) => void;
}

/** Results stay aligned to candidate order. Timing lives beside the visible results. */
export type BatchExecutionResult = { readonly accepted: false; readonly reason: "over_budget" } | {
  readonly accepted: true;
  readonly results: ModelVisibleResult[];
  readonly shards: { item_id: string; attempts: BatchAttemptTiming[] }[];
  readonly waves: { kind: "initial" | "retry"; shardIds: string[] }[];
  readonly peakConcurrency: number;
  readonly retryCount: number;
  readonly prepMs: number;
  readonly executionMs: number;
  readonly mergeMs: number;
  readonly budget: BatchBudgetSnapshot;
  readonly cleanupFailed: boolean;
  readonly profileWriteFailed: boolean;
};

/**
 * Executes fixed waves. A slot remains occupied until its process closes.
 * Failed shards may run once in separate retry waves, charged to the retry pool.
 */
export class BatchQueue {
  constructor(
    private readonly createProcess: BatchProcessFactory,
    private readonly budget: BatchBudget,
    private readonly profiler?: LatencyProfiler,
  ) {}

  /** Reserves the whole batch before launching any process. */
  async run(
    plan: BatchPlan, inputs: ReadonlyMap<string, BatchShardInput>, options: BatchExecutionOptions,
  ): Promise<BatchExecutionResult> {
    const executionStarted = performance.now();
    const ids = plan.items.map(({ item_id }) => item_id);
    const plannedIds = plan.waves.flatMap(({ shards }) => shards.map(({ item_id }) => item_id));
    const scheduled = new Set(plannedIds);
    if (!Number.isSafeInteger(options.maxConcurrency) || options.maxConcurrency < 1 ||
      !Number.isFinite(options.prepMs) || options.prepMs < 0 ||
      plan.items.some(({ read_only }) => !read_only) ||
      plan.waves.some(({ shards }) => shards.length > options.maxConcurrency) ||
      plannedIds.length !== ids.length || scheduled.size !== ids.length ||
      ids.some((id) => !scheduled.has(id) || !validateTaskEnvelope(inputs.get(id)?.envelope))) {
      throw new Error("Invalid read-only batch plan or shard envelopes");
    }
    const reservation = this.budget.tryReserve(ids, options.sessionLimit, options.tokensPerSession);
    if (!reservation) return { accepted: false, reason: "over_budget" };

    const results = new Map<string, ModelVisibleResult>();
    const timings = new Map(ids.map((id) => [id, [] as BatchAttemptTiming[]]));
    const retryable = new Set<string>();
    const waves: { kind: "initial" | "retry"; shardIds: string[] }[] = [];
    const observations: { kind: "initial" | "retry"; shards: WaveShardLatency[] }[] = [];
    let active = 0;
    let peakConcurrency = 0;
    let retryCount = 0;
    let cleanupFailed = false;
    let tokens = 0;
    let estimated = false;
    let pendingUsage = 0;

    const update = (kind: "initial" | "retry") => {
      if (!options.onProgress) return;
      try {
        options.onProgress({
          wave: waves.length, initialWaves: plan.waves.length, retry: kind === "retry",
          finished: results.size, total: ids.length, active,
          tokens: tokens + pendingUsage * options.tokensPerSession,
          estimated: estimated || pendingUsage > 0,
        });
      } catch {
        // Rendering failure must not interrupt process cleanup.
      }
    };
    const runWave = async (shardIds: string[], kind: "initial" | "retry") => {
      waves.push({ kind, shardIds });
      update(kind);
      const measured = await Promise.all(shardIds.map(async (itemId): Promise<WaveShardLatency | undefined> => {
        if (options.signal.aborted) return undefined;
        const input = inputs.get(itemId)!;
        const startedAt = performance.now();
        let child: DelegateProcess;
        try {
          child = await this.createProcess(itemId, kind, options.signal);
        } catch {
          results.set(itemId, {
            envelopeId: input.envelope.envelopeId,
            outcome: options.signal.aborted ? "aborted" : "failed",
            summary: "Child process profile could not be prepared.",
          });
          update(kind);
          return undefined;
        }
        const attempt = options.signal.aborted ? undefined : this.budget.startAttempt(reservation, itemId);
        if (attempt) {
          active++;
          pendingUsage++;
          peakConcurrency = Math.max(peakConcurrency, active);
          if (attempt.kind === "retry") retryCount++;
        }
        const signal = attempt ? options.signal : AbortSignal.abort();
        const running = runDelegateAttempt(child, input.envelope, signal, input.files, options.settleTimeoutMs);
        if (attempt) update(kind);
        const execution = await running;
        results.set(itemId, execution.result);
        if (!execution.exitConfirmed) cleanupFailed = true;
        if (!attempt) return undefined;
        pendingUsage--;
        if (execution.exitConfirmed) active--;
        const elapsedMs = performance.now() - startedAt;
        timings.get(itemId)!.push({
          kind: attempt.kind, elapsedMs, tBootMs: execution.tBootMs, settleMs: execution.settleMs,
          exitConfirmed: execution.exitConfirmed,
        });
        const succeeded = execution.result.outcome === "completed";
        this.budget.finishAttempt(reservation, attempt, succeeded ? "completed" : "failed");
        if (kind === "initial" && execution.result.outcome === "failed" && execution.exitConfirmed) retryable.add(itemId);
        const usage = execution.result.usage;
        tokens += usage ? usage.inputTokens + usage.outputTokens : options.tokensPerSession;
        estimated ||= usage === undefined;
        update(kind);
        return { shardId: itemId, valueMs: Math.max(0, elapsedMs - (execution.tBootMs ?? 0)) };
      }));
      observations.push({ kind, shards: measured.filter((entry) => entry !== undefined) });
    };

    try {
      for (const wave of plan.waves) {
        if (options.signal.aborted || cleanupFailed) break;
        await runWave(wave.shards.map(({ item_id }) => item_id), "initial");
      }
      const retries = ids.filter((id) => retryable.has(id)).slice(0, options.sessionLimit - ids.length);
      for (let start = 0; start < retries.length; start += options.maxConcurrency) {
        if (options.signal.aborted || cleanupFailed) break;
        await runWave(retries.slice(start, start + options.maxConcurrency), "retry");
      }
    } finally {
      this.budget.release(reservation);
    }

    const mergeStarted = performance.now();
    const executionMs = mergeStarted - executionStarted;
    const merged = ids.map((id): ModelVisibleResult => results.get(id) ?? {
      envelopeId: inputs.get(id)!.envelope.envelopeId,
      outcome: options.signal.aborted ? "aborted" : "failed",
      summary: "Shard was not dispatched.",
    });
    const shards = ids.map((item_id) => ({ item_id, attempts: timings.get(item_id)! }));
    const mergeMs = performance.now() - mergeStarted;
    const profileWriteFailed = await this.recordProfile(options.prepMs, mergeMs, observations, shards);
    return {
      accepted: true, results: merged, shards, waves, peakConcurrency, retryCount,
      prepMs: options.prepMs, executionMs, mergeMs, budget: this.budget.snapshot(), cleanupFailed, profileWriteFailed,
    };
  }

  private async recordProfile(
    prepMs: number, mergeMs: number, observations: { kind: "initial" | "retry"; shards: WaveShardLatency[] }[],
    shards: { item_id: string; attempts: BatchAttemptTiming[] }[],
  ): Promise<boolean> {
    if (!this.profiler) return false;
    const context = { timestamp: new Date().toISOString(), source: "dispatch" as const };
    const writes = [
      this.profiler.record({ ...context, kind: "t_prep", valueMs: prepMs }),
      this.profiler.record({ ...context, kind: "t_merge", valueMs: mergeMs }),
    ];
    for (const { kind, shards: observed } of observations) {
      if (observed.length) writes.push(this.profiler.recordWave({ ...context, note: kind }, observed));
    }
    for (const { item_id, attempts } of shards) {
      for (const { tBootMs, kind } of attempts) {
        if (tBootMs !== undefined) writes.push(this.profiler.record({
          ...context, kind: "t_boot", valueMs: tBootMs, shardId: item_id, note: kind,
        }));
      }
    }
    return (await Promise.allSettled(writes)).some(({ status }) => status === "rejected");
  }
}
