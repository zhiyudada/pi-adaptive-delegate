import type { LatencySummary } from "../runtime/profiler.js";

/** A shard's identity, read-only promise and dependencies for admission. */
export interface AdmissionItem {
  readonly item_id: string;
  readonly depends_on: readonly string[];
  readonly read_only: boolean;
}

/** The three measured populations needed to estimate time. */
export interface AdmissionProfile {
  readonly t_item_main?: LatencySummary;
  readonly t_boot?: LatencySummary;
  readonly t_wave_sub?: LatencySummary;
}

/** Time values are milliseconds. Fixed session overhead and its budget are tokens. */
export interface AdmissionConfig {
  readonly max_concurrency: number;
  readonly min_net_speedup_ms: number;
  readonly retry_reserve_ratio?: number;
  readonly collab_overhead_budget_tokens: number;
  readonly t_prep: number;
  readonly t_merge: number;
  readonly Tok_overhead: number;
}

/** The input estimates, wave geometry, attempt slots and cost used by both gates. */
export interface AdmissionEstimates {
  readonly N: number;
  readonly C: number;
  readonly B: number;
  readonly r: number;
  readonly S: number;
  readonly T_item_main: number;
  readonly T_boot: number;
  readonly T_wave_sub: number;
  readonly T_prep: number;
  readonly T_merge: number;
  readonly T_seq: number;
  readonly T_par: number;
  readonly netSpeedupMs: number;
  readonly Tok_overhead: number;
  readonly collabOverheadTokens: number;
}

/** Reasons for falling back to the authorized serial route. */
export type AdmissionRejection =
  | "insufficient_speedup" | "over_budget" | "serial_dependency" | "not_read_only" | "too_few_items";

/** Available estimates are returned even when a quantitative gate rejects the batch. */
export type AdmissionDecision =
  | { readonly admitted: true; readonly estimates: AdmissionEstimates }
  | {
    readonly admitted: false;
    readonly reason: AdmissionRejection;
    readonly estimates?: AdmissionEstimates;
    readonly missingProfile?: readonly (keyof AdmissionProfile)[];
  };

function assertConfig(config: AdmissionConfig, ratio: number): void {
  if (!Number.isSafeInteger(config.max_concurrency) || config.max_concurrency < 1) {
    throw new RangeError("max_concurrency must be a positive safe integer");
  }
  for (const value of [config.min_net_speedup_ms, config.t_prep, config.t_merge, ratio]) {
    if (!Number.isFinite(value) || value < 0) throw new RangeError("Time estimates and retry ratio must be finite and non-negative");
  }
  for (const value of [config.collab_overhead_budget_tokens, config.Tok_overhead]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Token settings must be non-negative safe integers");
  }
}

function estimate(summary: LatencySummary | undefined, kind: keyof AdmissionProfile): number | undefined {
  if (!summary || summary.kind !== kind || !Number.isSafeInteger(summary.count) || summary.count < 1) return undefined;
  if (kind === "t_item_main" && summary.source !== "calibration") return undefined;
  if (kind === "t_wave_sub" &&
    !(summary.percentile > 0.5 && summary.percentile <= 1 && summary.highPercentile >= summary.median)) return undefined;
  const value = kind === "t_wave_sub" ? summary.highPercentile : summary.median;
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Returns the initial attempt slots plus the retry reserve, rounded up. */
export function batchSessionLimit(itemCount: number, retryRatio: number): number {
  // Compare the integer share to the ratio to avoid rounding up a floating-point artifact.
  const lowerRetryCount = Math.floor(itemCount * retryRatio);
  return itemCount + lowerRetryCount + (lowerRetryCount / itemCount < retryRatio ? 1 : 0);
}

/**
 * Checks ready read-only shards, then requires strictly positive savings
 * above the configured margin and fixed overhead within the inclusive budget.
 * Time uses calibration median for the main item, boot median and the
 * configured high percentile of per-wave maxima. An unavailable population
 * fails the speed gate and identifies the missing kinds.
 */
export function decideAdmission(
  items: readonly AdmissionItem[],
  profile: AdmissionProfile,
  config: AdmissionConfig,
  completedItemIds: ReadonlySet<string> = new Set<string>(),
): AdmissionDecision {
  const r = config.retry_reserve_ratio ?? 0.2;
  assertConfig(config, r);
  const N = items.length;
  if (N < 2) return { admitted: false, reason: "too_few_items" };
  const candidateIds = new Set(items.map(({ item_id }) => item_id));
  if (candidateIds.size !== N) throw new Error("Batch admission requires unique item IDs");
  if (items.some(({ read_only }) => !read_only)) return { admitted: false, reason: "not_read_only" };
  if (items.some(({ depends_on }) => depends_on.some((id) => candidateIds.has(id) || !completedItemIds.has(id)))) {
    return { admitted: false, reason: "serial_dependency" };
  }

  const T_item_main = estimate(profile.t_item_main, "t_item_main");
  const T_boot = estimate(profile.t_boot, "t_boot");
  const T_wave_sub = estimate(profile.t_wave_sub, "t_wave_sub");
  if (T_item_main === undefined || T_boot === undefined || T_wave_sub === undefined) {
    const missingProfile: (keyof AdmissionProfile)[] = [];
    if (T_item_main === undefined) missingProfile.push("t_item_main");
    if (T_boot === undefined) missingProfile.push("t_boot");
    if (T_wave_sub === undefined) missingProfile.push("t_wave_sub");
    return { admitted: false, reason: "insufficient_speedup", missingProfile };
  }

  const C = Math.min(N, config.max_concurrency);
  const B = Math.ceil(N / C);
  const S = batchSessionLimit(N, r);
  const T_prep = config.t_prep;
  const T_merge = config.t_merge;
  const Tok_overhead = config.Tok_overhead;
  const T_seq = N * T_item_main;
  const T_par = T_prep + B * (T_boot + T_wave_sub) + T_merge;
  const netSpeedupMs = T_seq - T_par;
  const collabOverheadTokens = S * Tok_overhead;
  if (!Number.isSafeInteger(S) || !Number.isFinite(T_seq) || !Number.isFinite(T_par)) {
    throw new RangeError("Batch estimates exceed the supported numeric range");
  }
  const estimates: AdmissionEstimates = {
    N, C, B, r, S, T_item_main, T_boot, T_wave_sub, T_prep, T_merge,
    T_seq, T_par, netSpeedupMs, Tok_overhead, collabOverheadTokens,
  };
  if (netSpeedupMs <= config.min_net_speedup_ms) return { admitted: false, reason: "insufficient_speedup", estimates };
  if (collabOverheadTokens > config.collab_overhead_budget_tokens) return { admitted: false, reason: "over_budget", estimates };
  return { admitted: true, estimates };
}
