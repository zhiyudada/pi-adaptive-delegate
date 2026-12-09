import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceRevision } from "../planner/evidence.js";
import type { AdmissionConfig } from "../planner/parallelism.js";
import { defaultDecisionMetricsPath } from "../runtime/metrics-store.js";
import { resolveLatencyMetricsPath } from "../runtime/profiler.js";
import { GenerationRevTracker, type RevTracker } from "./rev-tracker.js";

/** Read-only observation of the evidence status after a tool result. */
export interface ValidationObservation {
  readonly toolCallId: string;
  readonly workspaceRev: WorkspaceRevision;
  readonly activeGapIds: readonly string[];
  readonly kind: "revision" | "passed" | "failed";
  readonly evidenceRev?: WorkspaceRevision;
  readonly accepted?: boolean;
}

/** Configuration for one adaptive delegation extension instance. */
export interface AdaptiveDelegateOptions {
  /** Gated automation or model-initiated-only delegation. Defaults to gated. */
  readonly delegateMode: "gated" | "free";
  /** Provider ID selected in the isolated child. PI_ADAPTIVE_SUB_PROVIDER. */
  readonly subProvider: string;
  /** Model ID selected in the isolated child. PI_ADAPTIVE_SUB_MODEL. */
  readonly subModel: string;
  /** Root for temporary child profiles and the optional models.json template. PI_ADAPTIVE_AGENT_DIR_ROOT. */
  readonly agentDirRoot: string;
  /** Tools for explicit delegation, default none. PI_ADAPTIVE_SUB_TOOLS accepts a comma-separated list. */
  readonly subTools: "none" | readonly string[];
  /** Maximum child dispatches per user run, default one. PI_ADAPTIVE_MAX_ESCALATIONS. */
  readonly maxEscalations: number;
  /** Maximum settle continuations per user run, default one. PI_ADAPTIVE_MAX_SETTLE_CONTINUATIONS. */
  readonly maxSettleContinuations: number;
  /** Injected version source. Defaults to the edit/write generation tracker. */
  readonly revTracker: RevTracker;
  /** Optional HTTP loopback Mock base URL, including /v1. PI_ADAPTIVE_MOCK_BASE_URL. */
  readonly mockBaseUrl?: string;
  /** Append-only decision log location. PI_ADAPTIVE_METRICS_PATH. */
  readonly metricsPath: string;
  /** Local latency profile. PI_ADAPTIVE_LATENCY_PATH. */
  readonly latencyPath: string;
  /** Fixed-wave admission settings and initial estimates for prep, merge and token overhead. */
  readonly batch: AdmissionConfig;
  /** Optional observation of revision changes and accepted or discarded validation results. */
  readonly observeValidation?: (observation: ValidationObservation) => void;
  /** Explicit operator policy path. Defaults to the trusted project's .pi/adaptive-delegate/policy.json. */
  readonly policyPath?: string;
  /** Optional role name for dispatch context scope. */
  readonly role?: string;
  /** Local role directory. Defaults to the project's .pi/agents. */
  readonly agentsDir?: string;
  /** Original field requirements for the session, including automatic escalation. */
  readonly requiresRaw: readonly string[];
}

/** Resolves explicit options ahead of environment values and phase defaults. */
export function resolveAdaptiveDelegateOptions(
  overrides: AdaptiveDelegateOverrides = {},
  env: NodeJS.ProcessEnv = process.env,
): AdaptiveDelegateOptions {
  const tools = env.PI_ADAPTIVE_SUB_TOOLS;
  const mockBaseUrl = overrides.mockBaseUrl ?? env.PI_ADAPTIVE_MOCK_BASE_URL;
  if (mockBaseUrl) {
    const url = new URL(mockBaseUrl);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password) {
      throw new Error("PI_ADAPTIVE_MOCK_BASE_URL must be an HTTP loopback endpoint");
    }
  }
  const maxEscalations = overrides.maxEscalations ?? Number(env.PI_ADAPTIVE_MAX_ESCALATIONS ?? 1);
  const maxSettleContinuations = overrides.maxSettleContinuations ?? Number(env.PI_ADAPTIVE_MAX_SETTLE_CONTINUATIONS ?? 1);
  for (const limit of [maxEscalations, maxSettleContinuations]) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Delegation budgets must be non-negative integers");
  }
  const configured = overrides.batch ?? {};
  const batch: AdmissionConfig = {
    max_concurrency: configured.max_concurrency ?? Number(env.PI_ADAPTIVE_MAX_CONCURRENCY ?? 2),
    min_net_speedup_ms: configured.min_net_speedup_ms ?? Number(env.PI_ADAPTIVE_MIN_NET_SPEEDUP_MS ?? 100),
    retry_reserve_ratio: configured.retry_reserve_ratio ?? Number(env.PI_ADAPTIVE_RETRY_RESERVE_RATIO ?? 0.2),
    collab_overhead_budget_tokens: configured.collab_overhead_budget_tokens ?? Number(env.PI_ADAPTIVE_COLLAB_OVERHEAD_BUDGET_TOKENS ?? 4096),
    t_prep: configured.t_prep ?? Number(env.PI_ADAPTIVE_T_PREP_MS ?? 25),
    t_merge: configured.t_merge ?? Number(env.PI_ADAPTIVE_T_MERGE_MS ?? 25),
    Tok_overhead: configured.Tok_overhead ?? Number(env.PI_ADAPTIVE_TOK_OVERHEAD ?? 512),
  };
  if (!Number.isSafeInteger(batch.max_concurrency) || batch.max_concurrency < 1 ||
    !Number.isSafeInteger(batch.collab_overhead_budget_tokens) || batch.collab_overhead_budget_tokens < 0 ||
    !Number.isSafeInteger(batch.Tok_overhead) || batch.Tok_overhead < 0 ||
    [batch.min_net_speedup_ms, batch.retry_reserve_ratio!, batch.t_prep, batch.t_merge]
      .some((value) => !Number.isFinite(value) || value < 0)) {
    throw new RangeError("Invalid batch concurrency, timing or token settings");
  }
  return {
    delegateMode: overrides.delegateMode ?? "gated",
    subProvider: overrides.subProvider ?? env.PI_ADAPTIVE_SUB_PROVIDER ?? "adaptive-mock",
    subModel: overrides.subModel ?? env.PI_ADAPTIVE_SUB_MODEL ?? "probe-model",
    agentDirRoot: overrides.agentDirRoot ?? env.PI_ADAPTIVE_AGENT_DIR_ROOT ?? join(tmpdir(), "pi-adaptive-delegate"),
    subTools: overrides.subTools ?? (!tools || tools.trim() === "none" ? "none" : tools.split(",").map((tool) => tool.trim()).filter(Boolean)),
    maxEscalations,
    maxSettleContinuations,
    revTracker: overrides.revTracker ?? new GenerationRevTracker(),
    mockBaseUrl,
    metricsPath: overrides.metricsPath ?? env.PI_ADAPTIVE_METRICS_PATH ?? defaultDecisionMetricsPath,
    latencyPath: resolveLatencyMetricsPath(overrides.latencyPath ?? env.PI_ADAPTIVE_LATENCY_PATH),
    batch,
    observeValidation: overrides.observeValidation,
    policyPath: overrides.policyPath ?? env.PI_ADAPTIVE_POLICY_PATH,
    role: overrides.role ?? env.PI_ADAPTIVE_ROLE,
    agentsDir: overrides.agentsDir ?? env.PI_ADAPTIVE_AGENTS_DIR,
    requiresRaw: overrides.requiresRaw ?? (env.PI_ADAPTIVE_REQUIRES_RAW_FIELDS ?? "").split(",").map((field) => field.trim()).filter(Boolean),
  };
}

/** Optional per-field overrides, including partial batch configuration. */
export type AdaptiveDelegateOverrides = Omit<Partial<AdaptiveDelegateOptions>, "batch"> & {
  readonly batch?: Partial<AdmissionConfig>;
};
