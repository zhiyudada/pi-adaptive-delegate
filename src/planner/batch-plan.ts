import { Type } from "typebox";
import { Check } from "typebox/value";
import type { AdmissionItem } from "./parallelism.js";

const NonBlank = Type.String({ pattern: "\\S" });
const CandidateSchema = Type.Object({
  mode: Type.Literal("batch"),
  items: Type.Array(Type.Object({
    item_id: NonBlank,
    target_paths: Type.Array(NonBlank),
    acceptance: Type.Union([NonBlank, Type.Array(NonBlank, { minItems: 1 })]),
    depends_on: Type.Array(NonBlank, { uniqueItems: true }),
    read_only: Type.Boolean(),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

/** Validated shard with acceptance normalized to a list of criteria. */
export interface BatchItem extends AdmissionItem {
  readonly target_paths: readonly string[];
  readonly acceptance: readonly string[];
}

/** A bounded set of shards from the same zero-based dependency layer. */
export interface BatchWave {
  readonly layer: number;
  readonly shards: readonly BatchItem[];
}

/** A validated candidate, its dependency layers and fixed execution waves. */
export interface BatchPlan {
  readonly items: readonly BatchItem[];
  readonly layers: readonly (readonly BatchItem[])[];
  readonly waves: readonly BatchWave[];
}

/** Machine-readable errors for invalid batch candidates. */
export type BatchPlanErrorCode = "invalid_candidate" | "duplicate_item_id" | "unknown_dependency" | "dependency_cycle";

/** Indicates a candidate that cannot be parsed into a dependency plan. */
export class BatchPlanError extends Error {
  /** Carries a stable error code and a human-readable validation message. */
  constructor(readonly code: BatchPlanErrorCode, message: string) {
    super(message);
    this.name = "BatchPlanError";
  }
}

/**
 * Parses delegate batch input, builds Kahn layers, and splits each layer into
 * waves of at most maxConcurrency shards. Original input order breaks ties.
 * Batch-external references must be in the completed set. Admission is a
 * separate check on the ready, independent shards selected for fan-out.
 */
export function planBatch(
  input: unknown,
  maxConcurrency: number,
  completedItemIds: ReadonlySet<string> = new Set<string>(),
): BatchPlan {
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) {
    throw new RangeError("maxConcurrency must be a positive safe integer");
  }
  if (!Check(CandidateSchema, input)) {
    throw new BatchPlanError("invalid_candidate", "Expected batch mode and valid shards with nonblank acceptance criteria");
  }
  const items: BatchItem[] = input.items.map((item) => ({
    ...item,
    target_paths: [...item.target_paths],
    depends_on: [...item.depends_on],
    acceptance: typeof item.acceptance === "string" ? [item.acceptance] : [...item.acceptance],
  }));
  const order = new Map(items.map((item, index) => [item.item_id, index]));
  if (order.size !== items.length) throw new BatchPlanError("duplicate_item_id", "Batch item IDs must be unique");
  const prerequisites = items.map(() => 0);
  const successors: number[][] = items.map(() => []);
  for (const [index, item] of items.entries()) {
    for (const dependency of item.depends_on) {
      const before = order.get(dependency);
      if (before !== undefined) {
        prerequisites[index]++;
        successors[before].push(index);
      } else if (!completedItemIds.has(dependency)) {
        throw new BatchPlanError("unknown_dependency", `Shard "${item.item_id}" references unavailable dependency "${dependency}"`);
      }
    }
  }

  const layers: BatchItem[][] = [];
  const waves: BatchWave[] = [];
  let ready = Array.from(prerequisites.keys()).filter((index) => prerequisites[index] === 0);
  let visited = 0;
  while (ready.length) {
    const layer = ready.map((index) => items[index]);
    for (let offset = 0; offset < layer.length; offset += maxConcurrency) {
      waves.push({ layer: layers.length, shards: layer.slice(offset, offset + maxConcurrency) });
    }
    layers.push(layer);
    visited += ready.length;
    const next: number[] = [];
    for (const index of ready) {
      for (const after of successors[index]) {
        prerequisites[after]--;
        if (prerequisites[after] === 0) next.push(after);
      }
    }
    ready = next.sort((a, b) => a - b);
  }
  if (visited !== items.length) throw new BatchPlanError("dependency_cycle", "Batch dependencies contain a cycle");
  return { items, layers, waves };
}

/** Identity of a batch reservation, valid only in the budget that issued it. */
export interface BatchReservation {
  readonly sessionLimit: number;
}

/** Identity of one launched session, linked to its shard and attempt kind. */
export interface BatchAttempt {
  readonly itemId: string;
  readonly kind: "initial" | "retry";
}

/** Detached counters for token accounting and attempt telemetry. */
export interface BatchBudgetSnapshot {
  readonly limitTokens: number;
  readonly reservedTokens: number;
  readonly usedTokens: number;
  readonly availableTokens: number;
  readonly reservedSessions: number;
  readonly startedSessions: number;
  readonly startedRetries: number;
}

interface HeldReservation {
  readonly tokensPerSession: number;
  readonly shards: Map<string, "unstarted" | "failed" | "completed" | BatchAttempt>;
  remainingSessions: number;
  remainingRetries: number;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Reserves fixed overhead for all planned attempts atomically. Starting work
 * charges it even if the attempt fails or is cancelled. Only unstarted work
 * is refunded at release.
 */
export class BatchBudget {
  private readonly held = new Map<BatchReservation, HeldReservation>();
  private reservedTokens = 0;
  private usedTokens = 0;
  private reservedSessions = 0;
  private startedSessions = 0;
  private startedRetries = 0;

  /** Creates a shared fixed-overhead budget with a non-negative whole-token limit. */
  constructor(private readonly limitTokens: number) {
    if (!isNonNegativeInteger(limitTokens)) throw new RangeError("Budget must be a non-negative safe integer");
  }

  /**
   * Holds sessionLimit × tokensPerSession without partial reservations.
   * Each shard owns an initial slot, and excess slots are pooled for retries.
   */
  tryReserve(itemIds: readonly string[], sessionLimit: number, tokensPerSession: number): BatchReservation | undefined {
    const shards = new Map(itemIds.map((id) => [id, "unstarted" as const]));
    if (!itemIds.length || shards.size !== itemIds.length || !isNonNegativeInteger(tokensPerSession) ||
      !Number.isSafeInteger(sessionLimit) || sessionLimit < itemIds.length) {
      throw new RangeError("Reservation requires unique shards, an initial slot per shard and a valid token cost");
    }
    const tokens = sessionLimit * tokensPerSession;
    if (tokens > this.limitTokens - this.usedTokens - this.reservedTokens) return undefined;
    if (!Number.isSafeInteger(this.startedSessions + this.reservedSessions + sessionLimit)) {
      throw new RangeError("Session counters exceed the supported numeric range");
    }
    const reservation = Object.freeze({ sessionLimit });
    this.held.set(reservation, {
      tokensPerSession,
      shards,
      remainingSessions: sessionLimit,
      remainingRetries: sessionLimit - itemIds.length,
    });
    this.reservedTokens += tokens;
    this.reservedSessions += sessionLimit;
    return reservation;
  }

  /** Charges an initial start or a retry of a previously failed shard. */
  startAttempt(reservation: BatchReservation, itemId: string): BatchAttempt | undefined {
    const batch = this.held.get(reservation);
    const shard = batch?.shards.get(itemId);
    if (!batch || (shard !== "unstarted" && shard !== "failed")) return undefined;
    if (shard === "failed" && batch.remainingRetries === 0) return undefined;
    const attempt: BatchAttempt = Object.freeze({ itemId, kind: shard === "failed" ? "retry" : "initial" });
    batch.shards.set(itemId, attempt);
    if (attempt.kind === "retry") {
      batch.remainingRetries--;
      this.startedRetries++;
    }
    batch.remainingSessions--;
    this.reservedSessions--;
    this.startedSessions++;
    this.reservedTokens -= batch.tokensPerSession;
    this.usedTokens += batch.tokensPerSession;
    return attempt;
  }

  /** Records a result only for the currently running attempt. */
  finishAttempt(reservation: BatchReservation, attempt: BatchAttempt, outcome: "completed" | "failed"): boolean {
    const batch = this.held.get(reservation);
    if (!batch || batch.shards.get(attempt.itemId) !== attempt) return false;
    batch.shards.set(attempt.itemId, outcome);
    return true;
  }

  /** Returns unused reservations and closes the batch to further starts or results. */
  release(reservation: BatchReservation): boolean {
    const batch = this.held.get(reservation);
    if (!batch) return false;
    this.held.delete(reservation);
    this.reservedTokens -= batch.remainingSessions * batch.tokensPerSession;
    this.reservedSessions -= batch.remainingSessions;
    return true;
  }

  /** Reports charged overhead, remaining reservations and actual starts. */
  snapshot(): BatchBudgetSnapshot {
    return {
      limitTokens: this.limitTokens,
      reservedTokens: this.reservedTokens,
      usedTokens: this.usedTokens,
      availableTokens: this.limitTokens - this.usedTokens - this.reservedTokens,
      reservedSessions: this.reservedSessions,
      startedSessions: this.startedSessions,
      startedRetries: this.startedRetries,
    };
  }
}
