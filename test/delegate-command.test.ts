import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAdaptiveDelegateOptions } from "../src/config/extension-options.js";
import { validateModelVisibleResult, validateTaskEnvelope } from "../src/config/types.js";
import { createAdaptiveDelegate } from "../src/index.js";
import { DispatchPrivacy } from "../src/runtime/dispatch-privacy.js";
import { LatencyProfiler } from "../src/runtime/profiler.js";
import { createRpcWorkspace } from "./fixtures/rpc-workspace.js";

const host = "internal-host-71.corp";
const credential = "SYNTH-SECRET-711";
const marker = "{{INTERNAL_HOST_1}}";
const timestamp = "2026-12-08T03:00:00.000Z";
const model = "fixture-model";
const sub = {
  id: "masked-child", provider: "fixture-sub", baseUrl: "http://127.0.0.1:1/v1", model,
  trust_tier: "public", allow_raw_fields: ["public"], allow_masked_fields: ["internal_identifiers"],
} as const;
const main = {
  id: "main", provider: "fixture-main", baseUrl: "http://127.0.0.1:2/v1", model,
  trust_tier: "public", allow_raw_fields: ["public"], allow_masked_fields: [],
} as const;

async function unitHost(t: TestContext) {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const agentDirRoot = join(workspace.dir, "children");
  const agentsDir = join(workspace.dir, "roles");
  const policyPath = join(workspace.dir, "policy.json");
  const latencyPath = join(workspace.dir, "latency.jsonl");
  await mkdir(agentsDir);
  await Promise.all([
    writeFile(policyPath, JSON.stringify({ endpoints: [main, sub] }), "utf8"),
    writeFile(join(agentsDir, "reviewer.md"), [
      "---", "name: reviewer", "description: Review public fixtures", "capabilities: [review]",
      "tools: none", "context_scope: [target_files]", "preferred_model_tier: balanced", "---",
      "Read only the selected material.", "",
    ].join("\n"), "utf8"),
    writeFile(join(workspace.dir, "sample.md"), `Review ${host}\napi_key=${credential}\n`, "utf8"),
  ]);
  const profiler = new LatencyProfiler({ path: latencyPath });
  await profiler.record({ timestamp, source: "calibration", kind: "t_item_main", valueMs: 2000 });
  await profiler.record({ timestamp, source: "dispatch", kind: "t_boot", valueMs: 100 });
  await profiler.recordWave({ timestamp, source: "dispatch" }, [{ shardId: "seed", valueMs: 200 }]);

  const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
  const hooks = new Map<string, (event: object, ctx: ExtensionContext) => unknown>();
  const notices: string[] = [];
  const ctx = {
    cwd: workspace.dir, mode: "rpc", model: { provider: main.provider, baseUrl: main.baseUrl, id: main.model },
    ui: { setStatus() {}, notify(text: string) { notices.push(text); } },
  } as unknown as ExtensionContext;
  type Tool = {
    execute(id: string, args: object, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<{ structuredContent: unknown }>;
  };
  let tool: Tool | undefined;
  const api = {
    registerCommand(name: string, options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, options.handler);
    },
    registerTool(value: Tool) { tool = value; },
    on(name: string, handler: (event: object, ctx: ExtensionContext) => unknown) { hooks.set(name, handler); },
  } as unknown as ExtensionAPI;
  createAdaptiveDelegate({
    policyPath, agentsDir, role: "reviewer", latencyPath, agentDirRoot,
    subProvider: sub.provider, subModel: sub.model, mockBaseUrl: sub.baseUrl,
    metricsPath: join(workspace.dir, "decisions.jsonl"), requiresRaw: [],
  })(api);
  const handler = commands.get("delegate");
  assert.ok(handler && tool);
  return {
    agentDirRoot, profiler,
    start: () => hooks.get("before_agent_start")?.({}, ctx),
    reopen: () => hooks.get("session_start")?.({}, ctx),
    flush: () => hooks.get("agent_settled")?.({}, ctx),
    run: async (args: object) => (await tool!.execute("test-call", args, undefined, undefined, ctx)).structuredContent,
    command: async (args: string) => {
      await handler(args, ctx);
      return JSON.parse(notices.at(-1)!);
    },
  };
}

test("delegate status describes the active endpoint, roles and budgets and mode is session-local", async (t) => {
  const session = await unitHost(t);
  session.start();
  const status = await session.command("status");
  assert.equal(status.mode, "auto");
  assert.equal(status.mainEndpoint.id, "main");
  assert.deepEqual(status.roles, [{ name: "reviewer", context_scope: ["target_files"] }]);
  assert.deepEqual(status.endpoints.map(({ id }: { id: string }) => id), ["main", "masked-child"]);
  assert.equal(status.statistics.budget.escalation.used, 0);
  for (const mode of ["dry-run", "off", "auto"]) {
    assert.deepEqual(await session.command(`mode ${mode}`), { mode });
    assert.equal((await session.command("status")).mode, mode);
  }
  await session.command("mode off");
  session.reopen();
  const reset = await session.command("status");
  assert.equal(reset.mode, "auto");
  assert.equal(reset.statistics.taskGeneration, null);
});

test("delegate profile summarizes measurements and explicit reset preserves dispatch rows", async (t) => {
  const session = await unitHost(t);
  const initial = await session.command("profile");
  assert.equal(initial.t_item_main.median, 2000);
  assert.equal(initial.t_boot.median, 100);
  assert.equal(initial.t_wave_sub.median, 200);
  const reset = await session.command("profile reset");
  assert.ok(reset.calibrationReset);
  assert.equal(reset.t_item_main, null);
  assert.equal(reset.t_boot.median, 100);
  assert.equal((await session.profiler.summary("t_wave_sub", "dispatch"))?.count, 1);
});

test("single and batch dry-run expose projected previews without reservations or child profiles", async (t) => {
  const session = await unitHost(t);
  session.start();
  await session.command("mode dry-run");
  const objective = `Review ${host}.`;
  const acceptanceCriteria = ["Respond with the placeholder"];
  const single = await session.run({ objective, targetPaths: ["sample.md"], acceptanceCriteria });
  assert.ok(validateModelVisibleResult(single));
  const singlePreview = JSON.parse(single.summary);
  assert.equal(singlePreview.decision, "dry_run");
  assert.ok(validateTaskEnvelope(singlePreview.projected));
  assert.ok(singlePreview.projected.objective.includes(marker));
  const batchArgs = { mode: "batch", candidates: ["a", "b"].map((item_id) => ({
    item_id, objective, target_paths: ["sample.md"], acceptance_criteria: acceptanceCriteria, depends_on: [],
  })) };
  const batch = await session.run(batchArgs) as { decision: string; previews: [{ projected: unknown }, { projected: unknown }] };
  assert.equal(batch.decision, "preview");
  assert.equal(batch.previews.length, 2);
  assert.ok(batch.previews.every(({ projected }) => validateTaskEnvelope(projected)));
  for (const output of [single, batch]) {
    const json = JSON.stringify(output);
    assert.ok(json.includes(marker) && !json.includes(host) && !json.includes(credential));
  }
  await session.flush();
  const stats = (await session.command("status")).statistics;
  assert.deepEqual(stats.decisions, { dry_run: 2 });
  assert.equal(stats.budget.escalation.used, 0);
  assert.equal(stats.batchBudget.startedSessions, 0);
  await session.command("mode off");
  const disabled = await session.run({ objective, targetPaths: ["sample.md"], acceptanceCriteria });
  assert.ok(validateModelVisibleResult(disabled));
  assert.equal(disabled.errorMessage, "off");
  assert.equal((await session.run(batchArgs) as { reason: string }).reason, "off");
  await assert.rejects(stat(session.agentDirRoot), { code: "ENOENT" });
});

test("dispatch preflight reroutes to a configured local endpoint or finalizes without a payload", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const policyPath = join(workspace.dir, "policy.json");
  const firstLocal = {
    ...sub, id: "unconfigured-local", baseUrl: "https://unconfigured.example.test/v1",
    trust_tier: "local", allow_raw_fields: ["public", "internal_identifiers"], allow_masked_fields: [],
  };
  const available = { ...firstLocal, id: "configured-local", baseUrl: "http://127.0.0.1:3/v1" };
  await writeFile(policyPath, JSON.stringify({ endpoints: [sub, firstLocal, available] }), "utf8");
  const options = resolveAdaptiveDelegateOptions({
    policyPath, mockBaseUrl: sub.baseUrl, subModel: sub.model, subProvider: sub.provider,
    agentDirRoot: join(workspace.dir, "children"), requiresRaw: [],
  }, {});
  const session = await DispatchPrivacy.load(options, workspace.dir, false);
  const envelope = {
    envelopeId: "123e4567-e89b-42d3-a456-426614174000", createdAt: timestamp, taskKind: "analyze" as const,
    objective: `Investigate ${host}.`, targetPaths: [], acceptanceCriteria: ["Summarize"], contextScope: [],
  };
  const allowed = await session.prepare(envelope, ["internal_identifiers"], t.signal);
  assert.ok(allowed.status === "prepared");
  assert.equal(allowed.endpoint.id, "configured-local");
  assert.equal(allowed.target.baseUrl, available.baseUrl);
  assert.ok(allowed.envelope.objective.includes(host));
  const denied = await session.prepare(envelope, ["api_key"], t.signal);
  assert.deepEqual(denied, { status: "finalize_report", missingFields: ["api_key"] });
  await assert.rejects(stat(options.agentDirRoot), { code: "ENOENT" });
});
