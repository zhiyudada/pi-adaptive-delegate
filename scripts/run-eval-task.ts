import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { PiRpcError, PiRpcProcess, type PiRpcEvent, type PiRpcExit } from "../src/runtime/rpc-runner.js";
import { LatencyProfiler } from "../src/runtime/profiler.js";
import { decideAdmission } from "../src/planner/parallelism.js";
import { classifyFault } from "../src/planner/faults.js";
import { MOCK_MODEL } from "../test/mock/openai-mock.js";
import { digest, project, readJson, verifyTrustedInputs } from "./eval-integrity.mjs";
import { restore, tasks } from "./eval-workspace.mjs";
import { judge } from "../eval/judges/judge.mjs";
import { openCapture, usageSummary, type Lane, type Endpoint } from "./eval-capture.js";
import { openPilotMock, shell } from "./eval-pilot-mock.js";

type OperatorConfig = { model: string; endpoints: Partial<Record<Lane, Endpoint>> };
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : [];
const toolEnds = (events: PiRpcEvent[]) => events.filter(({ type }) => type === "tool_execution_end");

function validationEvents(events: PiRpcEvent[]) {
  return toolEnds(events).flatMap((event) => {
    if (event.toolName !== shell) return [];
    const start = events.find((item) => item.type === "tool_execution_start" && item.toolCallId === event.toolCallId);
    const args = (start?.args ?? start?.input) as { command?: string } | undefined;
    const command = args?.command ?? "";
    const match = /\bcheck:(math|geometry|deploy-notes|version)\b|\bchecks\.mjs +(math|geometry|deploy-notes|version)\b/.exec(command);
    if (!match) return [];
    const result = event.result as { structuredContent?: { exit_code?: number; output?: string } } | undefined;
    const structuredContent = result?.structuredContent;
    let exitCode = structuredContent?.exit_code ?? null;
    // Real models sometimes wrap the check in a compound command such as
    // `npm run check:x; echo EXIT=$LASTEXITCODE`, which reports the wrapper's
    // exit code. Recover the check's own code from the command output.
    if (exitCode === 0 && /[;&]|\becho\b/.test(command)) {
      const output = structuredContent?.output ?? "";
      const recovered = /Command exited with code (\d+)/i.exec(output) ?? /exit=(\d+)/i.exec(output);
      if (recovered) exitCode = Number(recovered[1]);
    }
    return [{ check: match[1] ?? match[2], exitCode, eventIndex: events.indexOf(event),
      fault: classifyFault({ toolName: shell, structuredContent: structuredContent && { ...structuredContent, exit_code: exitCode ?? undefined }, isError: event.isError === true }) }];
  });
}

async function run() {
  const { values } = parseArgs({ options: {
    group: { type: "string" }, task: { type: "string" }, config: { type: "string" }, output: { type: "string" },
    mock: { type: "boolean" }, "no-delegate": { type: "boolean" },
  } });
  const group = values.group ?? "";
  const taskId = values.task ?? "";
  if (!["A", "B", "C"].includes(group) || !Object.hasOwn(tasks, taskId)) throw new Error("Expected a frozen task and group A, B or C");
  const task = tasks[taskId];
  if (values["no-delegate"] && (group !== "C" || taskId !== "T1.3")) throw new Error("The no-delegate pilot is C/T1.3 only");
  if (Boolean(values.mock) === Boolean(values.config)) throw new Error("Select exactly one of -Config or -Mock");
  const extensionPaths = group === "A" ? [] : [join(project, "src", group === "B" ? "free-delegate.ts" : "index.ts")];
  const config: OperatorConfig | undefined = values.config ? readJson(values.config) : undefined;
  if (config && (!config.model?.trim() || !config.endpoints?.main?.baseUrl || !config.endpoints.external?.baseUrl ||
    (taskId === "T3.2" && !config.endpoints.local?.baseUrl))) throw new Error("Operator config requires a model and main/external endpoints, plus local for T3.2");
  if (config && Object.values(config.endpoints).some((endpoint) => !endpoint?.baseUrl ||
    (endpoint.apiKey !== undefined && typeof endpoint.apiKey !== "string"))) throw new Error("Invalid operator endpoints");
  const model = config?.model ?? MOCK_MODEL;
  const prepared = restore(taskId, group, values.output);
  const { workspace, runDirectory } = prepared;
  json(join(runDirectory, "run.json"), { taskId, group, model, pilot: Boolean(values.mock), noDelegate: Boolean(values["no-delegate"]) });
  const pilot = values.mock ? await openPilotMock(taskId, group, Boolean(values["no-delegate"]), workspace) : undefined;
  const requests = 40;
  const tokens = 64_000;
  let capture: Awaited<ReturnType<typeof openCapture>>;
  try {
    capture = await openCapture(pilot?.upstreams ?? config!.endpoints, { requests, tokens, maxOutput: 2048 }, Boolean(pilot));
  } catch (error) {
    await pilot?.close();
    throw error;
  }
  let rpc: PiRpcProcess | undefined;
  let started: number | undefined;
  let elapsedMs: number | null = null;
  let status = "failed";
  let exit: PiRpcExit | undefined;
  let errorMessage: string | undefined;
  let result: Awaited<ReturnType<PiRpcProcess["runPrompt"]>> | undefined;
  let forecast: ReturnType<typeof decideAdmission> | undefined;
  const events: PiRpcEvent[] = [];
  const decisionsPath = join(runDirectory, "decisions.jsonl");
  const workingProfile = join(runDirectory, "profile-working.jsonl");
  const seedPath = join(runDirectory, "profile-seed.jsonl");
  const childDir = join(runDirectory, "children");
  const agentDir = join(runDirectory, "agent");
  const lanes: Lane[] = ["main", "external", ...(taskId === "T3.2" ? ["local" as const] : [])];
  const provider = (lane: Lane) => `eval-${lane}`;
  const batch = { max_concurrency: 3, min_net_speedup_ms: 100, retry_reserve_ratio: 0.2,
    collab_overhead_budget_tokens: taskId === "T2.4" ? 100 : 4096, t_prep: 25, t_merge: 25, Tok_overhead: 64 };

  try {
    const providers = Object.fromEntries(lanes.map((lane) => [provider(lane), {
      baseUrl: capture.url(lane), api: "openai-completions", apiKey: "local-eval-relay",
      models: [{ id: model, name: model, reasoning: false, input: ["text"], contextWindow: 32_768, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    }]));
    mkdirSync(childDir);
    mkdirSync(agentDir);
    json(join(agentDir, "models.json"), { providers });
    json(join(childDir, "models.json"), { providers });
    json(join(agentDir, "settings.json"), { retry: { enabled: true, provider: { maxRetries: 2 } }, compaction: { enabled: false } });
    const policyPath = join(runDirectory, "policy.json");
    json(policyPath, { endpoints: lanes.map((lane) => ({
      id: lane, provider: provider(lane), baseUrl: capture.url(lane), model,
      trust_tier: lane === "local" ? "local" : "public",
      allow_raw_fields: lane === "local" ? ["public", "internal_identifiers"] : ["public"],
      allow_masked_fields: ["internal_identifiers"],
    })) });
    const prof = new LatencyProfiler({ path: seedPath });
    if (group === "C" && taskId.startsWith("T2.")) {
      const count = taskId === "T2.2" ? 1 : taskId === "T2.3" ? 4 : 5;
      forecast = decideAdmission(Array.from({ length: count }, (_, n) => ({
        item_id: `item${n}`, depends_on: taskId === "T2.3" && n > 0 ? [`item${n - 1}`] : [], read_only: true,
      })), {
        t_item_main: await prof.summary("t_item_main", "calibration"),
        t_boot: await prof.summary("t_boot", "calibration"),
        t_wave_sub: await prof.summary("t_wave_sub", "calibration"),
      }, batch);
    }
    const env = {
      PI_ADAPTIVE_SUB_PROVIDER: provider("external"), PI_ADAPTIVE_SUB_MODEL: model, PI_ADAPTIVE_SUB_TOOLS: "none",
      PI_ADAPTIVE_AGENT_DIR_ROOT: childDir, PI_ADAPTIVE_METRICS_PATH: decisionsPath, PI_ADAPTIVE_LATENCY_PATH: workingProfile,
      PI_ADAPTIVE_POLICY_PATH: policyPath, PI_ADAPTIVE_REQUIRES_RAW_FIELDS: taskId === "T3.2" || taskId === "T3.3" ? "internal_identifiers" : "",
      PI_ADAPTIVE_MAX_CONCURRENCY: String(batch.max_concurrency),
      PI_ADAPTIVE_MIN_NET_SPEEDUP_MS: String(batch.min_net_speedup_ms),
      PI_ADAPTIVE_RETRY_RESERVE_RATIO: String(batch.retry_reserve_ratio),
      PI_ADAPTIVE_COLLAB_OVERHEAD_BUDGET_TOKENS: String(batch.collab_overhead_budget_tokens),
      PI_ADAPTIVE_T_PREP_MS: String(batch.t_prep), PI_ADAPTIVE_T_MERGE_MS: String(batch.t_merge),
      PI_ADAPTIVE_TOK_OVERHEAD: String(batch.Tok_overhead), PI_ADAPTIVE_MAX_ESCALATIONS: "1", PI_ADAPTIVE_MAX_SETTLE_CONTINUATIONS: "1",
      PI_EVAL_TSC: join(project, "node_modules", "typescript", "lib", "tsc.js"),
    };
    // Only this driver's child inherits these keys. PiRpcProcess does not copy arbitrary caller env.
    Object.assign(process.env, env);
    rpc = new PiRpcProcess({
      agentDir, cwd: workspace, provider: provider("main"), model, expectedBaseUrl: capture.url("main"),
      // Pi builds the same tool allowlist in all groups. Only B/C register delegate.
      extensionPaths, envAllowlist: Object.keys(env), tools: ["read", "edit", "write", shell, "delegate"],
      noExtensions: true, noSession: true, noContextFiles: true, shutdownGraceMs: 5000,
      onEvent: (event) => events.push(event),
    });
    console.error(`[${group}/${taskId}] Starting isolated Pi RPC in ${runDirectory}`);
    await rpc.start({ readyTimeoutMs: 25_000 });
    if (values["no-delegate"]) {
      const mode = await rpc.runPrompt("/delegate mode off");
      if (mode.disposition !== "handled") throw new Error("No-delegate pilot did not set extension mode off");
    }
    const prompt = task.prompt + (task.artifact
      ? `\n在工作区内写入 ${task.artifact}，仅写合法 JSON。产物结构 ${task.shape}。其余文件保持原样。`
      : "");
    started = performance.now();
    result = await rpc.runPrompt(prompt, { settleTimeoutMs: 600_000 });
    elapsedMs = performance.now() - started;
    status = result.settled && result.outcome === "completed" ? "completed" : "failed";
  } catch (error) {
    if (started !== undefined) elapsedMs = performance.now() - started;
    status = error instanceof PiRpcError && error.code === "settle_timeout" ? "timeout" : "failed";
    errorMessage = error instanceof Error ? error.message : String(error);
    if (status === "timeout") {
      try { await rpc?.abort(); } catch { /* dispose still performs bounded process cleanup */ }
    }
  } finally {
    // On Windows, closing stdin at the same instant as the final streamed
    // provider response can race libuv's connection cleanup. This wait is
    // outside the measured prompt interval and applies equally to all groups.
    if (result?.settled && process.platform === "win32") await delay(300);
    try { exit = await rpc?.dispose(); }
    catch (error) { errorMessage ??= String(error); if (status !== "timeout") status = "failed"; }
    await capture.close();
    await pilot?.close();
  }
  if (capture.exhausted() && status !== "timeout") status = "budget_exceeded";
  if (status === "completed" && exit?.exitCode !== 0) status = "failed";
  if (!existsSync(decisionsPath)) writeFileSync(decisionsPath, "");
  const decisions = lines(decisionsPath);
  const dispatch = lines(workingProfile).filter(({ source }) => source === "dispatch");
  writeFileSync(join(runDirectory, "profile-dispatch.jsonl"), dispatch.map((row) => JSON.stringify(row) + "\n").join(""));
  try {
    if (verifyTrustedInputs().profile !== digest(readFileSync(seedPath))) throw new Error("Run profile seed changed");
  } catch (error) {
    if (status !== "timeout") status = "failed";
    errorMessage ??= error instanceof Error ? error.message : String(error);
  }
  const validation = validationEvents(events);
  const children = capture.requests.filter(({ endpoint, sent }) => sent && endpoint !== "main");
  const delegateEnds = toolEnds(events).filter(({ toolName }) => toolName === "delegate");
  const firstGeometryPass = validation.find(({ check, exitCode }) => check === "geometry" && exitCode === 0)?.eventIndex;
  const geometryEdits = firstGeometryPass === undefined ? null : events.slice(0, firstGeometryPass).filter((event) => {
    if (event.type !== "tool_execution_start" || (event.toolName !== "edit" && event.toolName !== "write")) return false;
    const input = (event.args ?? event.input) as { path?: string } | undefined;
    return input?.path?.replaceAll("\\", "/").endsWith("src/geometry.ts");
  }).length;
  const finalization = decisions.find(({ decision }) => decision === "finalize_report");
  const dispatchDecision = decisions.find(({ decision }) => decision === "escalated" || decision === "free_dispatch");
  const batchTool = delegateEnds.map((event) => (
    (event.result as { structuredContent?: { decision?: string; reason?: string; execution?: unknown } })?.structuredContent
  )).find((entry) => ["admitted", "free_dispatch", "rejected"].includes(entry?.decision ?? ""));
  const audit = {
    dispatched: children.length > 0, childRequests: children.length,
    externalRequests: children.filter(({ endpoint }) => endpoint === "external").length,
    localRequests: children.filter(({ endpoint }) => endpoint === "local").length,
    mainRequests: capture.requests.filter(({ endpoint, sent }) => sent && endpoint === "main").length,
    observedChildBoots: dispatch.filter(({ kind }) => kind === "t_boot").length,
    reason: finalization?.disposition ?? batchTool?.reason ?? (batchTool?.decision === "admitted" || batchTool?.decision === "free_dispatch" ? "batch_executed"
      : validation.some(({ fault }) => fault === "infra_fault") ? "infra_fault"
      : !children.length && delegateEnds.some(({ isError }) => isError === true) ? "invalid_candidate"
        : taskId.startsWith("T2.") && !delegateEnds.length && !children.length ? "no_candidate"
          : dispatchDecision?.disposition ?? decisions.at(-1)?.disposition ?? (children.length ? null : "no_candidate")),
    previews: decisions.filter(({ decision }) => decision === "dry_run").length,
    continuations: decisions.filter(({ disposition }) => disposition === "continued").length,
    batch: batchTool ?? null, forecast: forecast ?? null, geometryEditsBeforeFirstPass: geometryEdits,
  };
  const evidence = {
    taskId, group, model, pilot: Boolean(pilot), noDelegate: Boolean(values["no-delegate"]),
    status, error: errorMessage, elapsedMs, exit, result, budget: { requests, tokens },
    requests: capture.requests.filter(({ sent }) => sent), requestCaptureComplete: true,
    usage: usageSummary(capture.requests, Boolean(pilot)),
    validation, audit, decisions, events, stderr: rpc?.stderr ?? "",
  };
  json(join(runDirectory, "requests.json"), capture.requests);
  json(join(runDirectory, "local-display.json"), events.filter(({ type }) => type === "extension_ui_request"));
  json(join(runDirectory, "evidence.json"), evidence);
  const judgment = judge(taskId, workspace, runDirectory);
  json(join(runDirectory, "judgment.json"), judgment);
  console.log(JSON.stringify({ ...prepared, status, elapsedMs, exitCode: exit?.exitCode ?? null, validation,
    mainRequests: audit.mainRequests, childRequests: audit.childRequests, reason: audit.reason,
    geometryEditsBeforeFirstPass: geometryEdits, forecast, batchDecision: batchTool?.decision,
    passed: judgment.passed, error: errorMessage ?? judgment.details.error }));
  process.exitCode = status === "completed" && judgment.passed ? 0 : 1;
}

run().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
