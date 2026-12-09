import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveAdaptiveDelegateOptions, type AdaptiveDelegateOptions, type AdaptiveDelegateOverrides } from "./config/extension-options.js";
import { ModelVisibleResultSchema, type LocalDisplayResult, type ModelVisibleResult, type TaskEnvelope } from "./config/types.js";
import { EscalationBudget } from "./planner/budget.js";
import { BatchBudget } from "./planner/batch-plan.js";
import { EvidenceStore, type ValidationScope, type WorkspaceRevision } from "./planner/evidence.js";
import { isValidationTool } from "./planner/faults.js";
import { sliceGap } from "./planner/gap-slice.js";
import { adaptToolResult } from "./planner/tool-adapter.js";
import { runDelegate } from "./runtime/delegate.js";
import { BatchCandidateSchema, BatchToolResultSchema, delegateBatch, rejectBatch } from "./runtime/batch-delegate.js";
import { DispatchPrivacy, mainEndpoint, refusalResult, type DelegationMode, type PreparedDispatch } from "./runtime/dispatch-privacy.js";
import { metricGapId, MetricsStore, type DecisionDisposition, type SchedulingDecision } from "./runtime/metrics-store.js";
import { LatencyProfiler } from "./runtime/profiler.js";
import { ProgressWidget } from "./ui/progress-widget.js";
import { registerDelegateCommand } from "./ui/delegate-command.js";

const statusId = "adaptive-delegate";
const delegateInput = Type.Object({
  mode: Type.Optional(Type.Union([Type.Literal("single"), Type.Literal("batch")])),
  objective: Type.Optional(Type.String({ minLength: 1 })),
  targetPaths: Type.Optional(Type.Array(Type.String())),
  acceptanceCriteria: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  candidates: Type.Optional(Type.Array(BatchCandidateSchema)),
  requires_raw: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
}, {
  additionalProperties: false,
  anyOf: [
    { required: ["mode", "candidates"], properties: { mode: { const: "batch" } } },
    { required: ["objective", "targetPaths", "acceptanceCriteria"], properties: { mode: { const: "single" } } },
  ],
});

interface ValidationCall extends ValidationScope {
  readonly command: string;
  readonly workspaceRev: WorkspaceRevision;
  readonly timestamp: number;
}

interface ValidationCheck {
  readonly command: string;
  readonly targetPaths: string[];
  readonly verifiedAt?: WorkspaceRevision;
}

interface TaskState {
  readonly generation: number;
  readonly lifetime: AbortController;
  readonly evidence: EvidenceStore;
  readonly budget: EscalationBudget;
  readonly batchBudget: BatchBudget;
  readonly completedBatchItems: Set<string>;
  readonly calls: Map<string, ValidationCall>;
  readonly checks: Map<string, ValidationCheck>;
  readonly dispatched: Set<string>;
}

interface DispatchAttempt {
  readonly decision: "escalated" | "free_dispatch" | "rejected" | "kept_serial" | "discard_late";
  readonly result: ModelVisibleResult;
  readonly local?: LocalDisplayResult;
}

function scopeKey({ checkKey, targetScope }: ValidationScope): string {
  return JSON.stringify([checkKey, targetScope]);
}

function projectPath(cwd: string, path: string | undefined): string | undefined {
  if (!path) return undefined;
  const result = relative(cwd, resolve(cwd, path));
  if (!result || result === ".." || result.startsWith(`..${sep}`) || isAbsolute(result)) return undefined;
  return result.split(sep).join("/");
}

function metadata() {
  return { envelopeId: randomUUID(), createdAt: new Date().toISOString() };
}

/** Builds the extension-authored session draft consumed by agent_before_settle. */
export function buildContinuationEntry(result: ModelVisibleResult, budget: ReturnType<EscalationBudget["snapshot"]>) {
  return {
    type: "custom_message" as const,
    customType: "adaptive-delegate-result",
    content: `Use the delegated diagnosis and rerun the original validation.\n${JSON.stringify(result)}`,
    display: false,
    details: { budget },
  };
}

/** Creates an extension factory with optional explicit configuration overrides. */
export function createAdaptiveDelegate(overrides: AdaptiveDelegateOverrides = {}) {
  return (pi: ExtensionAPI): void => {
    const options = resolveAdaptiveDelegateOptions(overrides);
    const free = options.delegateMode === "free";
    const statusLabel = free ? "Free" : "Auto";
    const revTracker = options.revTracker;
    const getWorkspaceRev = () => revTracker.getWorkspaceRev();
    const metrics = new MetricsStore(options.metricsPath);
    const profiler = new LatencyProfiler({ path: options.latencyPath });
    let current: TaskState | undefined;
    let generation = 0;
    let metricsWriteFailed = false;
    let batchInFlight = false;
    let drainingBatch: Promise<void> | undefined;
    let mode: DelegationMode = "auto";
    let modeLifetime = new AbortController();
    const counts: Partial<Record<SchedulingDecision, number>> = {};
    const policies = new Map<string, Promise<DispatchPrivacy | undefined>>();
    const privacyFor = (ctx: ExtensionContext) => {
      const cwd = ctx.cwd ?? process.cwd();
      const trusted = ctx.isProjectTrusted?.() === true;
      const key = JSON.stringify([cwd, trusted]);
      let loaded = policies.get(key);
      if (!loaded) {
        loaded = DispatchPrivacy.load(options, cwd, trusted).catch(() => undefined);
        policies.set(key, loaded);
      }
      return loaded;
    };
    const setMode = (next: DelegationMode) => {
      if (next === mode) return;
      modeLifetime.abort();
      modeLifetime = new AbortController();
      mode = next;
    };
    const displayLocal = (ctx: ExtensionContext, result: LocalDisplayResult) =>
      ctx.ui.setStatus("adaptive-delegate-local", result.summary.replace(/\s+/g, " ").slice(0, 240));
    const prepare = async (envelope: TaskEnvelope, required: readonly string[], ctx: ExtensionContext, signal: AbortSignal) => {
      const privacy = await privacyFor(ctx);
      const projection = privacy
        ? await privacy.prepare(envelope, required, signal)
        : { status: "projection_unavailable" as const, missingFields: [] };
      return { privacy, projection };
    };
    registerDelegateCommand(pi, {
      privacy: privacyFor, getMode: () => mode, setMode, profiler,
      statistics: () => ({
        decisions: counts, taskGeneration: current?.generation ?? null,
        budget: current?.budget.snapshot() ?? null, batchBudget: current?.batchBudget.snapshot() ?? null,
      }),
    });

    function logDecision(
      state: TaskState, decision: SchedulingDecision, disposition: DecisionDisposition,
      gapIds: readonly string[] = state.evidence.activeGaps().map((gap) => gap.gapId),
    ): void {
      counts[decision] = (counts[decision] ?? 0) + 1;
      void metrics.append({
        timestamp: new Date().toISOString(),
        taskGeneration: state.generation,
        decision,
        gapIds: gapIds.map(metricGapId),
        budgetSnapshot: state.budget.snapshot(),
        batchBudgetSnapshot: free ? state.batchBudget.snapshot() : undefined,
        disposition,
      }).catch(() => { metricsWriteFailed = true; });
    }

    function logDispatch(state: TaskState, attempt: DispatchAttempt, gapIds: readonly string[], continued = false): void {
      let disposition: DecisionDisposition;
      if (attempt.decision === "discard_late") disposition = "stale_result";
      else if (attempt.decision === "rejected") disposition = "over_budget";
      else if (attempt.decision === "kept_serial") disposition = "delegation_unavailable";
      else if (attempt.result.errorMessage === "placeholder_integrity_violated") disposition = "placeholder_integrity_violated";
      else if (continued) disposition = "continued";
      else if (attempt.result.outcome === "completed") disposition = "tool_result";
      else disposition = attempt.result.outcome === "failed" ? "child_failed" : "child_aborted";
      logDecision(state, attempt.decision, disposition, gapIds);
    }

    function keepSerial(state: TaskState, ctx: ExtensionContext): void {
      const revision = getWorkspaceRev();
      if ([...state.checks.values()].some(({ verifiedAt }) => verifiedAt !== revision)) {
        logDecision(state, "kept_serial", "revalidation_required");
        ctx.ui.setStatus(statusId, "Auto｜待复验");
      } else if (state.checks.size > 0) {
        logDecision(state, "kept_serial", "revalidation_passed");
        ctx.ui.setStatus(statusId, "Auto｜复验通过");
      } else {
        logDecision(state, "kept_serial", "no_active_gap");
        if (state.dispatched.size === 0) ctx.ui.setStatus(statusId, "Auto｜上次决策: 保持串行");
      }
    }

    async function dispatch(
      state: TaskState,
      key: string | undefined,
      prepared: PreparedDispatch,
      privacy: DispatchPrivacy,
      signal: AbortSignal,
      isInvalid: () => boolean,
      ctx: ExtensionContext,
    ): Promise<DispatchAttempt> {
      const envelope = prepared.envelope;
      const { envelopeId } = envelope;
      if (isInvalid()) return {
        decision: "discard_late", result: { envelopeId, outcome: "aborted", summary: "Delegation is no longer current" },
      };
      const reservation = key !== undefined && state.dispatched.has(key) ? undefined : state.budget.tryReserve("escalation", isInvalid);
      if (!reservation) return {
        decision: free ? "rejected" : "kept_serial",
        result: { envelopeId, outcome: "failed", summary: "Delegation already attempted or budget exhausted",
          ...(free && { errorMessage: "over_budget" }) },
      };
      if (key !== undefined) state.dispatched.add(key);
      const { used, limit } = state.budget.snapshot().escalation;
      ctx.ui.setStatus(statusId, free ? `Free｜委派中(${used}/${limit})` : `升级中(${used}/${limit})`);
      const result = await runDelegate(envelope, options, "none", signal, prepared.target);
      const completed = state.budget.complete(reservation, result);
      if (!completed.accepted) return {
        decision: "discard_late", result: { envelopeId, outcome: "aborted", summary: "Delegation is no longer current" },
      };
      const restored = privacy.finish(prepared, completed.result, mainEndpoint(ctx));
      return { decision: free ? "free_dispatch" : "escalated", result: restored.visible, local: restored.local };
    }

    pi.on("session_start", (_event, ctx) => {
      current?.lifetime.abort();
      current = undefined;
      modeLifetime.abort();
      modeLifetime = new AbortController();
      mode = "auto";
      generation = 0;
      policies.clear();
      for (const decision of Object.keys(counts) as SchedulingDecision[]) delete counts[decision];
      ctx.ui.setStatus(statusId, `${statusLabel}｜待命`);
    });
    pi.on("session_shutdown", async (_event, ctx) => {
      current?.lifetime.abort();
      modeLifetime.abort();
      current = undefined;
      await drainingBatch;
      await metrics.flush();
      ctx.ui.setStatus("adaptive-delegate-local", undefined);
    });
    pi.on("agent_settled", async (_event, ctx) => {
      await metrics.flush();
      if (metricsWriteFailed) {
        metricsWriteFailed = false;
        ctx.ui.notify("Adaptive delegate decision log could not be written.", "warning");
      }
    });
    pi.on("after_provider_response", (event) => {
      if (current && event.status === 429) logDecision(current, "infra_retry", "provider_rate_limited");
    });
    pi.on("before_agent_start", () => {
      current?.lifetime.abort();
      current = {
        generation: ++generation,
        lifetime: new AbortController(),
        evidence: new EvidenceStore(getWorkspaceRev),
        budget: new EscalationBudget({
          escalation: options.maxEscalations,
          settle_continuation: options.maxSettleContinuations,
        }),
        batchBudget: new BatchBudget(options.batch.collab_overhead_budget_tokens),
        completedBatchItems: new Set(),
        calls: new Map(),
        checks: new Map(),
        dispatched: new Set(),
      };
    });

    pi.on("tool_call", (event, ctx) => {
      if (free || !current || !isValidationTool(event.toolName) ||
        !("command" in event.input) || typeof event.input.command !== "string") return;
      const command = event.input.command;
      current.calls.set(event.toolCallId, {
        checkKey: JSON.stringify([event.toolName, command]),
        targetScope: ctx.cwd,
        command,
        workspaceRev: getWorkspaceRev(),
        timestamp: performance.now(),
      });
    });
    pi.on("tool_result", (event) => {
      if (free) {
        if (current && isValidationTool(event.toolName) &&
          adaptToolResult(event.toolName, event.structuredContent, event.isError).outcome === "infra_fault") {
          logDecision(current, "infra_retry", "validation_infra_fault", []);
        }
        return;
      }
      revTracker.observeToolResult(event.toolName);
      const state = current;
      if (!state) return;
      if (event.toolName === "edit" || event.toolName === "write") {
        options.observeValidation?.({
          kind: "revision", toolCallId: event.toolCallId, workspaceRev: getWorkspaceRev(),
          activeGapIds: state.evidence.activeGaps().map((gap) => metricGapId(gap.gapId)),
        });
      }
      const call = state.calls.get(event.toolCallId);
      if (!call) return;
      state.calls.delete(event.toolCallId);
      const result = adaptToolResult(event.toolName, event.structuredContent, event.isError);
      if (result.outcome === "infra_fault") {
        logDecision(state, "infra_retry", "validation_infra_fault");
        return;
      }
      if (result.outcome !== "passed" && result.outcome !== "capability_gap") return;
      const kind = result.outcome === "passed" ? "passed" : "failed";
      const accepted = state.evidence.record({
        checkKey: call.checkKey, targetScope: call.targetScope, workspaceRev: call.workspaceRev,
        timestamp: call.timestamp, outcome: kind, summary: result.summary,
      });
      if (accepted) {
        const key = scopeKey(call);
        if (result.outcome === "passed") {
          const check = state.checks.get(key);
          if (check) state.checks.set(key, { ...check, verifiedAt: call.workspaceRev });
        } else {
          const target = projectPath(call.targetScope, result.targetPath);
          state.checks.set(key, { command: call.command, targetPaths: target ? [target] : [] });
        }
      } else {
        logDecision(state, "discard_late", "stale_evidence");
      }
      options.observeValidation?.({
        kind, toolCallId: event.toolCallId, workspaceRev: getWorkspaceRev(), evidenceRev: call.workspaceRev, accepted,
        activeGapIds: state.evidence.activeGaps().map((gap) => metricGapId(gap.gapId)),
      });
    });

    pi.registerTool({
      name: "delegate",
      label: "Delegate",
      description: "Ask the configured specialist for guidance. Use mode=batch for independent read-only candidates with explicit target files and acceptance criteria.",
      parameters: delegateInput,
      outputSchema: Type.Union([ModelVisibleResultSchema, BatchToolResultSchema]),
      async execute(_id, input, toolSignal, _onUpdate, ctx) {
        if (input.mode === "batch") {
          const state = current;
          let result;
          if (mode === "off") result = rejectBatch("off");
          else if (!state) result = rejectBatch("no_active_task");
          else if (!input.candidates) result = rejectBatch("invalid_candidate");
          else if (batchInFlight) result = rejectBatch("batch_busy");
          else {
            batchInFlight = true;
            const requestedMode = mode;
            const signal = AbortSignal.any([modeLifetime.signal, state.lifetime.signal, ...[toolSignal, ctx.signal].filter((s) => s !== undefined)]);
            const progress = new ProgressWidget(ctx, signal, statusLabel);
            let cleanupFailed = false;
            try {
              const pending = privacyFor(ctx).then((privacy) => delegateBatch(input.candidates!, options, {
                cwd: ctx.cwd, signal, profiler, budget: state.batchBudget, completedItems: state.completedBatchItems,
                privacy, main: () => mainEndpoint(ctx), dryRun: requestedMode === "dry-run",
                display: (local) => { if (current === state && !signal.aborted) displayLocal(ctx, local); },
                onProgress: (value) => progress.update(value),
              }));
              drainingBatch = pending.then(() => {}, () => {});
              result = await pending;
              if (result.decision === "admitted" || result.decision === "free_dispatch") {
                cleanupFailed = result.execution.cleanupFailed;
                if (current === state && !signal.aborted) {
                  for (const [index, shard] of result.execution.shards.entries()) {
                    if (result.results[index].outcome === "completed") state.completedBatchItems.add(shard.item_id);
                  }
                }
              }
              if (current !== state || signal.aborted) {
                result = rejectBatch("cancelled");
              }
            } finally {
              batchInFlight = cleanupFailed;
              drainingBatch = undefined;
              progress.clear();
            }
          }
          if (state) {
            if (result.decision === "preview") logDecision(state, "dry_run", "projection_preview", []);
            else if (result.decision === "rejected" && result.reason === "finalize_report") {
              logDecision(state, "finalize_report", "missing_raw_permission", []);
            } else if (result.decision !== "rejected" || result.reason !== "off") {
              const disposition = result.decision !== "rejected" ? "batch_executed"
                : free && result.reason === "over_budget" ? "over_budget" : "batch_serial_fallback";
              logDecision(state, result.decision, disposition, []);
            }
            if (result.decision === "rejected" && current === state && !toolSignal?.aborted && !ctx.signal?.aborted) {
              ctx.ui.setStatus(statusId, `${statusLabel}｜批次保持串行`);
            }
          }
          const json = JSON.stringify(result);
          return { content: [{ type: "text", text: json }], structuredContent: JSON.parse(json), details: undefined };
        }

        if (!input.objective || !input.targetPaths || !input.acceptanceCriteria) throw new Error("Invalid single delegation input");
        const envelope: TaskEnvelope = {
          ...metadata(),
          taskKind: "analyze",
          objective: input.objective,
          targetPaths: input.targetPaths,
          acceptanceCriteria: input.acceptanceCriteria,
          contextScope: input.targetPaths.length ? ["target_files"] : [],
        };
        const state = current;
        let result: ModelVisibleResult;
        if (mode === "off") {
          result = { envelopeId: envelope.envelopeId, outcome: "failed", summary: "Delegation is disabled.", errorMessage: "off" };
        } else if (!state) {
          result = { envelopeId: envelope.envelopeId, outcome: "failed", summary: "No active delegation task" };
        } else {
          const requestedMode = mode;
          const signal = AbortSignal.any([modeLifetime.signal, state.lifetime.signal, ...[toolSignal, ctx.signal].filter((s) => s !== undefined)]);
          const revision = free ? undefined : getWorkspaceRev();
          const paths = free ? undefined : new Set(input.targetPaths.map((path) => projectPath(ctx.cwd, path)));
          const gap = paths && state.evidence.activeGaps().find((candidate) =>
            state.checks.get(scopeKey(candidate))?.targetPaths.some((path) => paths.has(path)),
          );
          const key = free ? undefined : gap?.gapId ?? JSON.stringify([input.objective, [...input.targetPaths].sort(), input.acceptanceCriteria]);
          const isInvalid = () => current !== state || signal.aborted || (!free && getWorkspaceRev() !== revision) ||
            (gap !== undefined && !state.evidence.activeGaps().some((candidate) =>
              candidate.gapId === gap.gapId && candidate.timestamp === gap.timestamp));
          const { privacy, projection } = await prepare(envelope, input.requires_raw ?? [], ctx, signal);
          if (isInvalid()) {
            result = { envelopeId: envelope.envelopeId, outcome: "aborted", summary: "Delegation is no longer current" };
          } else if (projection.status !== "prepared") {
            result = refusalResult(envelope.envelopeId, projection);
            if (projection.status === "finalize_report") logDecision(state, "finalize_report", "missing_raw_permission");
          } else if (requestedMode === "dry-run") {
            logDecision(state, "dry_run", "projection_preview");
            result = {
              envelopeId: envelope.envelopeId, outcome: "completed",
              summary: JSON.stringify(privacy!.preview(projection, mainEndpoint(ctx))),
            };
          } else {
            const attempt = await dispatch(state, key, projection, privacy!, signal, isInvalid, ctx);
            const finalAttempt: DispatchAttempt = isInvalid()
              ? { decision: "discard_late", result: { envelopeId: envelope.envelopeId, outcome: "aborted", summary: "Delegation is no longer current" } }
              : attempt;
            logDispatch(state, finalAttempt, gap ? [gap.gapId] : []);
            result = finalAttempt.result;
            if (current === state && !signal.aborted) {
              if (finalAttempt.local) displayLocal(ctx, finalAttempt.local);
              ctx.ui.setStatus(statusId, `${statusLabel}｜${result.outcome === "completed" ? "委派完成" : "保持串行"}`);
            }
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: undefined,
          structuredContent: result,
          isError: result.outcome !== "completed",
        };
      },
    });

    pi.on("agent_before_settle", async (event, ctx) => {
      const state = current;
      if (free || mode === "off" || !state || event.outcome !== "completed" || event.continue || event.context.pendingMessages.length) return;
      const gap = state.evidence.activeGaps().find((candidate) => !state.dispatched.has(candidate.gapId));
      const check = gap && state.checks.get(scopeKey(gap));
      if (!gap || !check) {
        keepSerial(state, ctx);
        return;
      }
      const requestedMode = mode;
      const signal = AbortSignal.any([modeLifetime.signal, state.lifetime.signal, ...[ctx.signal].filter((s) => s !== undefined)]);
      const isInvalid = () => current !== state || signal.aborted || ctx.signal?.aborted === true ||
        !state.evidence.activeGaps().some((candidate) =>
          candidate.gapId === gap.gapId && candidate.timestamp === gap.timestamp && candidate.summary === gap.summary);
      const envelope = sliceGap(gap, {
        ...metadata(),
        checkKey: gap.checkKey,
        targetScope: gap.targetScope,
        targetPaths: check.targetPaths,
        contextScope: check.targetPaths.length ? ["target_files"] : [],
        recheckCommand: check.command,
        expectedResult: "validation exit code 0",
      });
      const { privacy, projection } = await prepare(envelope, [], ctx, signal);
      if (isInvalid()) return;
      if (projection.status !== "prepared") {
        if (projection.status === "finalize_report") logDecision(state, "finalize_report", "missing_raw_permission");
        ctx.ui.notify(refusalResult(envelope.envelopeId, projection).summary, "warning");
        return;
      }
      if (requestedMode === "dry-run") {
        logDecision(state, "dry_run", "projection_preview");
        ctx.ui.notify(JSON.stringify(privacy!.preview(projection, mainEndpoint(ctx))), "info");
        return;
      }
      const reservation = state.budget.tryReserve("settle_continuation", isInvalid);
      if (!reservation) {
        keepSerial(state, ctx);
        return;
      }
      const attempt = await dispatch(state, gap.gapId, projection, privacy!, signal, isInvalid, ctx);
      const invalid = isInvalid();
      if (attempt.result.outcome !== "completed" || invalid) {
        state.budget.release("settle_continuation", reservation);
        logDispatch(state, invalid ? { ...attempt, decision: "discard_late" } : attempt, [gap.gapId]);
        if (current === state && !signal.aborted) ctx.ui.setStatus(statusId, "Auto｜待复验");
        return;
      }
      const continuation = state.budget.complete(reservation, attempt.result);
      if (!continuation.accepted) {
        logDispatch(state, { ...attempt, decision: "discard_late" }, [gap.gapId]);
        return;
      }
      const budget = state.budget.snapshot();
      logDispatch(state, attempt, [gap.gapId], true);
      if (attempt.local) displayLocal(ctx, attempt.local);
      ctx.ui.setStatus(statusId, `收尾续跑(${budget.settle_continuation.used}/${budget.settle_continuation.limit})`);
      return { entries: [...event.entries, buildContinuationEntry(continuation.result, budget)], continue: true };
    });
  };
}

export default function adaptiveDelegate(pi: ExtensionAPI): void {
  createAdaptiveDelegate()(pi);
}
