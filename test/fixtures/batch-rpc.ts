import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ModelVisibleResult } from "../../src/config/types.js";
import type { AdmissionEstimates } from "../../src/planner/parallelism.js";
import type { BatchExecutionResult } from "../../src/runtime/batch-queue.js";
import { LatencyProfiler } from "../../src/runtime/profiler.js";
import { PiRpcProcess, type PiRpcEvent } from "../../src/runtime/rpc-runner.js";
import { MOCK_MODEL, startOpenAIMock, type MockCompletionStep } from "../mock/openai-mock.js";
import { createRpcWorkspace, writeMockModel } from "./rpc-workspace.js";

const extension = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
export const shell = process.platform === "win32" ? "powershell" : "bash";
export const batchE2E = {
  skip: process.env.PI_RPC_E2E !== "1" && "set PI_RPC_E2E=1 to run Pi RPC",
  timeout: 100_000,
};

export function messageText(content: string | { type: string; text?: string }[]): string {
  return typeof content === "string" ? content : content.filter(({ type }) => type === "text").map(({ text }) => text).join("");
}

export function batchToolStep(ids: readonly string[]): MockCompletionStep {
  return { toolCalls: [{ id: "call_batch", name: "delegate", arguments: {
    mode: "batch", candidates: ids.map((item_id) => ({
      item_id, objective: item_id, target_paths: [`src/${item_id}.ts`],
      acceptance_criteria: ["Return one observation"], depends_on: [],
    })),
  } }] };
}

export function readFixtureStep(id: string, toolCallId: string): MockCompletionStep {
  const command = shell === "powershell" ? `Get-Content -LiteralPath './src/${id}.ts'` : `cat './src/${id}.ts'`;
  return { toolCalls: [{ id: toolCallId, name: shell, arguments: { command } }] };
}

type BatchResponse =
  | { decision: "rejected"; reason: string; fallback: string; results: ModelVisibleResult[]; estimates?: AdmissionEstimates }
  | {
    decision: "admitted"; estimates: AdmissionEstimates; results: ModelVisibleResult[];
    execution: Omit<Extract<BatchExecutionResult, { accepted: true }>, "accepted" | "results">;
  };

export function readBatchResponse(responseBody: string): BatchResponse {
  const body = JSON.parse(responseBody);
  const tool = body.messages.find(({ role, tool_call_id }: { role: string; tool_call_id?: string }) =>
    role === "tool" && tool_call_id === "call_batch",
  );
  assert.ok(tool);
  return JSON.parse(messageText(tool.content));
}

interface HostOptions {
  ids: readonly string[];
  script: readonly MockCompletionStep[];
  subStep?: (item: { id: string; count: number; children: string }) => MockCompletionStep | Promise<MockCompletionStep>;
  profileSeed?: { serialMs: number; bootMs: number; waveMs: number };
  budget?: number;
  tokensPerSession?: number;
}

export async function setupBatchHost(t: TestContext, options: HostOptions) {
  const workspace = await createRpcWorkspace();
  const mainProvider = "batch-main";
  const subProvider = "batch-sub";
  const children = join(workspace.dir, "children");
  const metricsPath = join(workspace.dir, "decisions.jsonl");
  const latencyPath = join(workspace.dir, "latency.jsonl");
  const observed: string[] = [];
  const events: PiRpcEvent[] = [];
  const requestsPerShard = new Map<string, number>();
  const saved = new Map<string, string | undefined>();
  let rpc: PiRpcProcess | undefined;
  let main: Awaited<ReturnType<typeof startOpenAIMock>> | undefined;
  let sub: typeof main;
  t.after(async () => {
    try {
      await rpc?.dispose();
    } finally {
      if (rpc?.stderr) t.diagnostic(rpc.stderr);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      try { await Promise.all([main?.close(), sub?.close()]); } finally { await workspace.clean(); }
    }
  });
  main = await startOpenAIMock(0, { script: options.script });
  sub = await startOpenAIMock(0, {
    selectCompletion(body) {
      const payload = JSON.parse(body);
      assert.equal(payload.tools, undefined);
      const user = payload.messages.find(({ role }: { role: string }) => role === "user");
      const text = messageText(user.content);
      const envelope = JSON.parse(text.split("\n").at(-1)!);
      const objective = options.ids.find((id) => envelope.targetPaths?.includes(`src/${id}.ts`));
      assert.ok(objective);
      assert.equal(envelope.objective.split("\n\n")[0], objective);
      assert.ok(text.includes(`fixture-${objective}`));
      for (const other of options.ids.filter((id) => id !== objective)) assert.ok(!text.includes(`fixture-${other}`));
      observed.push(objective);
      const count = (requestsPerShard.get(objective) ?? 0) + 1;
      requestsPerShard.set(objective, count);
      if (!options.subStep) assert.fail("serial fallback started a child request");
      return options.subStep({ id: objective, count, children });
    },
  });

  await mkdir(join(workspace.dir, "src"));
  await Promise.all(options.ids.map((id) => writeFile(join(workspace.dir, "src", `${id}.ts`), `// fixture-${id}\n`, "utf8")));
  await writeMockModel(workspace.agentDir, mainProvider, main.baseUrl);
  const profiler = new LatencyProfiler({ path: latencyPath });
  if (options.profileSeed) {
    const { serialMs, bootMs, waveMs } = options.profileSeed;
    const sample = { timestamp: new Date().toISOString(), source: "calibration" as const, note: "independent synthetic admission seed" };
    await profiler.record({ ...sample, kind: "t_item_main", valueMs: serialMs });
    await profiler.record({ ...sample, kind: "t_boot", valueMs: bootMs });
    await profiler.recordWave(sample, [{ shardId: "independent-pilot", valueMs: waveMs }]);
  }
  const env = {
    PI_ADAPTIVE_MOCK_BASE_URL: sub.baseUrl, PI_ADAPTIVE_SUB_PROVIDER: subProvider,
    PI_ADAPTIVE_SUB_MODEL: MOCK_MODEL, PI_ADAPTIVE_AGENT_DIR_ROOT: children,
    PI_ADAPTIVE_METRICS_PATH: metricsPath, PI_ADAPTIVE_LATENCY_PATH: latencyPath,
    PI_ADAPTIVE_MAX_CONCURRENCY: "2", PI_ADAPTIVE_COLLAB_OVERHEAD_BUDGET_TOKENS: String(options.budget ?? 256),
    PI_ADAPTIVE_TOK_OVERHEAD: String(options.tokensPerSession ?? 64), PI_ADAPTIVE_RETRY_RESERVE_RATIO: "0.2",
    PI_ADAPTIVE_T_PREP_MS: "25", PI_ADAPTIVE_T_MERGE_MS: "25", PI_ADAPTIVE_MIN_NET_SPEEDUP_MS: "100",
  };
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  rpc = new PiRpcProcess({
    agentDir: workspace.agentDir, cwd: workspace.dir, provider: mainProvider, model: MOCK_MODEL,
    extensionPaths: [extension], envAllowlist: Object.keys(env), tools: ["delegate", shell], shutdownGraceMs: 5_000,
    onEvent: (event) => events.push(event),
  });
  return { workspace, rpc, children, main, sub, observed, events, metricsPath, profiler };
}
