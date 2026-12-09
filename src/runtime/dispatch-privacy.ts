import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listAgents, type AgentDefinition } from "../config/agents.js";
import type { AdaptiveDelegateOptions } from "../config/extension-options.js";
import { PolicyStore, type EndpointIdentity, type ResolvedEndpoint } from "../config/policy.js";
import type { LocalDisplayResult, ModelVisibleResult, TaskEnvelope } from "../config/types.js";
import { Projector, type PlaceholderMap } from "../planner/projection.js";
import { RestoreEngine } from "../planner/restore.js";
import { resolveDelegateTarget, type DelegateTarget } from "./delegate.js";

/** The three in-memory operating modes of the user session. */
export type DelegationMode = "auto" | "dry-run" | "off";

/** Only the projected envelope is passed to a child process. */
export interface PreparedDispatch {
  readonly status: "prepared";
  readonly envelope: TaskEnvelope;
  readonly target: DelegateTarget;
  readonly endpoint: ResolvedEndpoint;
  readonly placeholders: PlaceholderMap;
  readonly knownCredentials: readonly string[];
}

/** A safe, prelaunch refusal with no projected payload. */
export type DispatchRefusal = {
  readonly status: "finalize_report" | "projection_unavailable";
  readonly missingFields: readonly string[];
};

const unknownMain: EndpointIdentity = { provider: "", baseUrl: "", model: "" };

/** Gets the model endpoint actually selected by Pi, without guessing from provider names. */
export function mainEndpoint(ctx: Pick<ExtensionContext, "model">): EndpointIdentity {
  const model = ctx.model;
  return model ? { provider: model.provider, baseUrl: model.baseUrl, model: model.id } : unknownMain;
}

function notFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Session-local policy, role declarations, and stable placeholder allocator. */
export class DispatchPrivacy {
  private readonly projector: Projector;
  private readonly restore: RestoreEngine;

  private constructor(
    readonly policy: PolicyStore,
    readonly roles: readonly AgentDefinition[],
    private readonly options: AdaptiveDelegateOptions,
    private readonly cwd: string,
  ) {
    this.projector = new Projector(policy);
    this.restore = new RestoreEngine(policy);
  }

  /** Only an operator override or a trusted project may supply grants. */
  static async load(options: AdaptiveDelegateOptions, cwd: string, trusted: boolean): Promise<DispatchPrivacy> {
    let policy = new PolicyStore({ endpoints: [] });
    if (options.policyPath) policy = await PolicyStore.load(resolve(cwd, options.policyPath));
    else if (trusted) {
      try {
        policy = await PolicyStore.load(join(cwd, ".pi", "adaptive-delegate", "policy.json"));
      } catch (error) {
        if (!notFound(error)) throw error;
      }
    }
    let roles: AgentDefinition[] = [];
    try {
      roles = await listAgents(options.agentsDir ? resolve(cwd, options.agentsDir) : join(cwd, ".pi", "agents"));
    } catch (error) {
      if (!notFound(error)) throw error;
    }
    if (options.role && !roles.some(({ name }) => name === options.role)) throw new Error("Configured delegate role is unavailable");
    return new DispatchPrivacy(policy, roles, options, cwd);
  }

  /** Resolves/reroutes first, then reads only selected file snapshots and projects them. */
  async prepare(
    envelope: TaskEnvelope, required: readonly string[], signal: AbortSignal,
  ): Promise<PreparedDispatch | DispatchRefusal> {
    const requirements = { requires_raw: [...new Set([...this.options.requiresRaw, ...required])] };
    try {
      signal.throwIfAborted();
      const initial = await resolveDelegateTarget(this.options);
      const route = this.restore.route(requirements, initial);
      if (route.status === "finalize_report") return route;
      let target = initial;
      if (route.status === "reroute_required") {
        const alternates = this.policy.listEndpoints().filter((endpoint) =>
          endpoint.id !== route.suggestedEndpoint.id &&
          this.restore.route(requirements, endpoint).status === "allowed",
        );
        const candidates = [route.suggestedEndpoint,
          ...alternates.filter(({ trust_tier }) => trust_tier === "local"),
          ...alternates.filter(({ trust_tier }) => trust_tier !== "local"),
        ];
        const replacement = await this.firstAvailableTarget(candidates, signal);
        if (!replacement) {
          return { status: "finalize_report", missingFields: route.missingFields };
        }
        target = replacement;
      }
      const scope = this.roles.find(({ name }) => name === this.options.role)?.context_scope ?? envelope.contextScope;
      const files = scope.includes("target_files") ? await this.readTargets(envelope.targetPaths, signal) : [];
      const credentials = Object.fromEntries([...new Set([
        ...Object.values(initial.credentials), ...Object.values(target.credentials),
      ])].map((value, index) => [`credential${index}`, value]));
      signal.throwIfAborted();
      const projection = this.projector.project({ ...envelope, ...requirements, files, credentials }, scope, target);
      if (projection.status !== "projected") return { status: "finalize_report", missingFields: projection.missingFields };
      return {
        status: "prepared", envelope: projection.projected, target,
        endpoint: this.policy.resolveEndpoint(target.provider, target.baseUrl, target.model),
        placeholders: projection.placeholderMap, knownCredentials: Object.values(credentials),
      };
    } catch {
      return { status: "projection_unavailable", missingFields: [] };
    }
  }

  private async firstAvailableTarget(candidates: readonly EndpointIdentity[], signal: AbortSignal) {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      try {
        return await resolveDelegateTarget(this.options, candidate);
      } catch {
        // A policy grant may name an endpoint with no local connection profile.
      }
    }
    return undefined;
  }

  private async readTargets(paths: readonly string[], signal: AbortSignal) {
    if (!paths.length) return [];
    const root = await realpath(this.cwd);
    const files = new Map<string, { path: string; content: string }>();
    for (const path of paths) {
      signal.throwIfAborted();
      const target = await realpath(resolve(root, path));
      const within = relative(root, target);
      if (!within || isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`) ||
        !(await stat(target)).isFile()) throw new Error("Invalid delegated file snapshot");
      if (!files.has(target)) files.set(target, {
        path: within.split(sep).join("/"), content: await readFile(target, { encoding: "utf8", signal }),
      });
    }
    return [...files.values()];
  }

  /** Marks integrity failures as failed instead of launching an additional attempt. */
  finish(prepared: PreparedDispatch, result: ModelVisibleResult, main: EndpointIdentity): {
    visible: ModelVisibleResult; local?: LocalDisplayResult;
  } {
    if (result.outcome !== "completed") return { visible: result };
    const restored = this.restore.restore(result, prepared.placeholders, main, {
      restoreModelPlaceholders: false, knownCredentialValues: prepared.knownCredentials,
    });
    if (restored.integrity === "violated") return { visible: {
      envelopeId: result.envelopeId, outcome: "failed", summary: "Delegation changed or omitted an expected placeholder.",
      errorMessage: "placeholder_integrity_violated",
    } };
    return {
      visible: restored.modelVisible,
      local: restored.localDisplay.summary !== restored.modelVisible.summary ? restored.localDisplay : undefined,
    };
  }

  /** Previews the selected dispatch without exposing values that the main endpoint cannot see. */
  preview(prepared: PreparedDispatch, main: EndpointIdentity) {
    const { envelope, endpoint } = prepared;
    const { modelVisible } = this.restore.restore({
      envelopeId: envelope.envelopeId, outcome: "completed", summary: envelope.objective,
      artifacts: [...envelope.targetPaths, ...envelope.acceptanceCriteria, ...envelope.contextScope],
    }, prepared.placeholders, main, { restoreModelPlaceholders: false, knownCredentialValues: prepared.knownCredentials });
    const parts = modelVisible.artifacts ?? [];
    const criteriaAt = envelope.targetPaths.length;
    const scopeAt = criteriaAt + envelope.acceptanceCriteria.length;
    return {
      decision: "dry_run" as const,
      endpointTier: endpoint.trust_tier,
      projected: {
        ...envelope, objective: modelVisible.summary,
        targetPaths: parts.slice(0, criteriaAt),
        acceptanceCriteria: parts.slice(criteriaAt, scopeAt),
        contextScope: parts.slice(scopeAt),
      },
    };
  }
}

/** A failure report safe to return to the main model. */
export function refusalResult(envelopeId: string, refusal: DispatchRefusal): ModelVisibleResult {
  return {
    envelopeId, outcome: "failed",
    summary: refusal.status === "finalize_report"
      ? `No available authorized endpoint for ${refusal.missingFields.length} required original field(s).`
      : "Delegation projection unavailable.",
    errorMessage: refusal.status,
  };
}
