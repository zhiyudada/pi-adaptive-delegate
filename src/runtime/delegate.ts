import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AdaptiveDelegateOptions } from "../config/extension-options.js";
import { isCredentialField, type EndpointIdentity } from "../config/policy.js";
import { validateTaskEnvelope, type ModelVisibleResult, type TaskEnvelope } from "../config/types.js";
import { PiRpcError, PiRpcModelError, PiRpcProcess } from "./rpc-runner.js";

/** A fresh Pi handle and the cleanup for its independently allocated profile. */
export interface DelegateProcess {
  readonly rpc: Pick<PiRpcProcess, "start" | "runPrompt" | "abort" | "dispose" | "tBootMs">;
  cleanProfile(): Promise<void>;
}

/** The bounded text snapshot of a selected project file. */
export interface DelegateFile {
  readonly path: string;
  readonly content: string;
}

/** Records execution and whether the process slot is safe to reuse. */
export interface DelegateAttemptResult {
  readonly result: ModelVisibleResult;
  readonly exitConfirmed: boolean;
  readonly tBootMs?: number;
  readonly settleMs?: number;
}

/** Local connection material pinned to the endpoint selected before projection. */
export interface DelegateTarget extends EndpointIdentity {
  readonly template?: string;
  readonly credentials: Readonly<Record<string, string>>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Resolves the exact configured endpoint and snapshots its template without launching Pi. */
export async function resolveDelegateTarget(options: AdaptiveDelegateOptions, reroute?: EndpointIdentity): Promise<DelegateTarget> {
  const chosen = reroute ?? { provider: options.subProvider, model: options.subModel, baseUrl: options.mockBaseUrl };
  if (options.mockBaseUrl && chosen.baseUrl) {
    const url = new URL(chosen.baseUrl);
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username && !url.password && ![...url.searchParams.keys()].some(isCredentialField)) {
      return { ...chosen, baseUrl: chosen.baseUrl, credentials: { apiKey: "mock-key" } };
    }
  }

  const template = await readFile(join(options.agentDirRoot, "models.json"), "utf8");
  const providers = record(record(JSON.parse(template.replace(/^\uFEFF/, "")))?.providers);
  const provider = record(providers?.[chosen.provider]);
  const model = Array.isArray(provider?.models)
    ? provider.models.map(record).find((entry) => entry?.id === chosen.model) : undefined;
  const baseUrl = model?.baseUrl ?? provider?.baseUrl;
  if (!model || typeof baseUrl !== "string" || (reroute && baseUrl !== reroute.baseUrl)) {
    throw new Error("No explicitly configured model matches the delegated endpoint");
  }
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
    [...url.searchParams.keys()].some(isCredentialField)) throw new Error("Invalid delegated endpoint URL");
  const credentials: Record<string, string> = {};
  function collect(value: unknown): void {
    if (Array.isArray(value)) {
      value.forEach(collect);
      return;
    }
    for (const [key, field] of Object.entries(record(value) ?? {})) {
      if (typeof field === "string" && isCredentialField(key)) {
        credentials[`credential${Object.keys(credentials).length}`] = field;
      } else if (typeof field === "object") collect(field);
    }
  }
  collect(providers);
  return { provider: chosen.provider, model: chosen.model, baseUrl, template, credentials };
}

function unsuccessful(envelopeId: string, signal: AbortSignal, error: unknown): ModelVisibleResult {
  return signal.aborted ? { envelopeId, outcome: "aborted", summary: "Delegation cancelled" } : {
    envelopeId, outcome: "failed", summary: "Delegation failed",
    errorMessage: error instanceof PiRpcError ? error.code : "child_profile_or_lifecycle_error",
  };
}

/** Prepares an isolated Pi profile and handle. The caller still owns process start. */
export async function createDelegateProcess(
  options: AdaptiveDelegateOptions, tools: AdaptiveDelegateOptions["subTools"], batch = false, target?: DelegateTarget,
): Promise<DelegateProcess> {
  await mkdir(options.agentDirRoot, { recursive: true });
  const root = await realpath(options.agentDirRoot);
  const agentDir = await mkdtemp(join(root, "delegate-"));
  const cleanProfile = async () => {
    const target = await realpath(agentDir);
    if (target !== agentDir || dirname(target) !== root) throw new Error("Unexpected child profile location");
    await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  };
  try {
    if (target?.template !== undefined) await writeFile(join(agentDir, "models.json"), target.template, "utf8");
    else await writeChildModel(agentDir, root, target ? {
      ...options, subProvider: target.provider, subModel: target.model, mockBaseUrl: target.baseUrl,
    } : options);
    if (batch) {
      // One provider attempt per charged batch session. The queue owns retries.
      await writeFile(join(agentDir, "settings.json"), JSON.stringify({
        retry: { enabled: false, provider: { maxRetries: 0 } },
      }), "utf8");
    }
    return {
      rpc: new PiRpcProcess({
        agentDir, provider: target?.provider ?? options.subProvider, model: target?.model ?? options.subModel,
        expectedBaseUrl: target?.baseUrl, tools,
      }),
      cleanProfile,
    };
  } catch (error) {
    await cleanProfile();
    throw error;
  }
}

/** Runs a single envelope in a disposable, independently configured Pi process. */
export async function runDelegate(
  envelope: TaskEnvelope, options: AdaptiveDelegateOptions,
  tools: AdaptiveDelegateOptions["subTools"], signal: AbortSignal, target?: DelegateTarget,
): Promise<ModelVisibleResult> {
  try {
    signal.throwIfAborted();
    if (!validateTaskEnvelope(envelope)) throw new Error("Invalid task envelope");
    const process = await createDelegateProcess(options, tools, false, target);
    return (await runDelegateAttempt(process, envelope, signal)).result;
  } catch (error) {
    return unsuccessful(envelope.envelopeId, signal, error);
  }
}

/** Executes one attempt and confirms process exit before cleaning its profile. */
export async function runDelegateAttempt(
  child: DelegateProcess, envelope: TaskEnvelope, signal: AbortSignal,
  files: readonly DelegateFile[] = [], settleTimeoutMs?: number,
): Promise<DelegateAttemptResult> {
  const { rpc } = child;
  const { envelopeId } = envelope;
  let stopping: Promise<void> | undefined;
  let settleMs: number | undefined;
  const stop = () => {
    stopping ??= (async () => {
      if (rpc.tBootMs !== undefined) await rpc.abort().catch(() => {});
      await rpc.dispose();
    })().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  let result: ModelVisibleResult;
  try {
    signal.throwIfAborted();
    await rpc.start({ readyTimeoutMs: 25_000 });
    signal.throwIfAborted();
    const context = files.length ? `Selected read-only file snapshots:\n${JSON.stringify(files)}\n` : "";
    const response = await rpc.runPrompt(
      `Analyze this delegated task and return concise guidance.\n${context}${JSON.stringify(envelope)}`,
      { settleTimeoutMs },
    );
    settleMs = response.timings.settleMs ?? undefined;
    signal.throwIfAborted();
    if (!response.settled) throw new Error("Child prompt was handled without running");
    result = response.aborted
      ? { envelopeId, outcome: "aborted", summary: "Delegation cancelled" }
      : {
        envelopeId, outcome: "completed", summary: response.assistantText,
        ...(response.usage ? { usage: response.usage } : {}),
      };
  } catch (error) {
    if (error instanceof PiRpcModelError) settleMs = error.timings.settleMs;
    if (error instanceof PiRpcError && (error.code === "settle_timeout" || error.code === "request_timeout")) {
      await rpc.abort().catch(() => {});
    }
    result = unsuccessful(envelopeId, signal, error);
  } finally {
    signal.removeEventListener("abort", stop);
  }

  await stopping;
  const timing = { tBootMs: rpc.tBootMs, settleMs };
  let exit;
  try {
    exit = await rpc.dispose();
  } catch {
    return { ...timing, exitConfirmed: false, result: {
      envelopeId, outcome: "failed", summary: "Child process exit could not be confirmed", errorMessage: "cleanup_failed",
    } };
  }
  try {
    await child.cleanProfile();
    if (signal.aborted) result = unsuccessful(envelopeId, signal, undefined);
    else if (result.outcome === "completed" && (exit.exitCode !== 0 || exit.forced)) {
      result = unsuccessful(envelopeId, signal, new Error("Child did not exit gracefully"));
    }
  } catch (error) {
    result = unsuccessful(envelopeId, signal, error);
  }
  return { ...timing, exitConfirmed: true, result };
}

async function writeChildModel(dir: string, root: string, options: AdaptiveDelegateOptions): Promise<void> {
  const target = join(dir, "models.json");
  if (!options.mockBaseUrl) {
    await copyFile(join(root, "models.json"), target);
    return;
  }
  await writeFile(target, JSON.stringify({
    providers: {
      [options.subProvider]: {
        baseUrl: options.mockBaseUrl,
        api: "openai-completions",
        apiKey: "mock-key",
        models: [{
          id: options.subModel,
          name: options.subModel,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
        }],
      },
    },
  }), "utf8");
}
