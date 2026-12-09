import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAdaptiveDelegate } from "../src/index.js";
import { EscalationBudget } from "../src/planner/budget.js";
import { metricGapId, MetricsStore, type DecisionMetric } from "../src/runtime/metrics-store.js";
import { createRpcWorkspace } from "./fixtures/rpc-workspace.js";

test("decision metrics append in submission order and retain existing lines", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const file = join(workspace.dir, "logs", "decisions.jsonl");
  const store = new MetricsStore(file);
  const first = {
    timestamp: "2026-12-06T00:00:00.000Z",
    taskGeneration: 1,
    decision: "infra_retry",
    gapIds: [],
    budgetSnapshot: new EscalationBudget().snapshot(),
    disposition: "provider_rate_limited",
  } satisfies DecisionMetric;
  const second = {
    ...first, decision: "kept_serial", disposition: "no_active_gap",
  } satisfies DecisionMetric;
  const third = {
    ...first, taskGeneration: 2, decision: "discard_late",
    gapIds: [metricGapId("local command and workspace identifier")], disposition: "stale_result",
  } satisfies DecisionMetric;

  await Promise.all([store.append(first), store.append(second)]);
  await new MetricsStore(file).append(third);
  const raw = await readFile(file, "utf8");
  assert.ok(raw.endsWith("\n"));
  assert.ok(!raw.includes("local command"));
  assert.deepEqual(raw.trimEnd().split("\n").map((line) => JSON.parse(line)), [first, second, third]);
});

test("an edit invalidates both a failure and any earlier successful recheck", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const metricsPath = join(workspace.dir, "decisions.jsonl");
  const statuses: string[] = [];
  const ctx = {
    cwd: workspace.dir,
    ui: { setStatus: (_id: string, status: string) => statuses.push(status) },
  };
  const handlers = new Map<string, (event: object, context: typeof ctx) => unknown>();
  const host = {
    on(name: string, handler: (event: object, context: typeof ctx) => unknown) { handlers.set(name, handler); },
    registerTool() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;
  createAdaptiveDelegate({ metricsPath })(host);
  const emit = (name: string, event: object = {}) => {
    const handle = handlers.get(name);
    assert.ok(handle);
    return handle(event, ctx);
  };
  function validate(toolCallId: string, exitCode: number, output: string) {
    const toolName = "powershell";
    emit("tool_call", { toolCallId, toolName, input: { command: "validate fixture" } });
    emit("tool_result", { toolCallId, toolName, isError: exitCode !== 0, structuredContent: { exit_code: exitCode, output } });
  }
  for (const rechecked of [false, true]) {
    emit("before_agent_start");
    validate("validate", 1, "src/sample.ts:1:1: validation failed");
    if (rechecked) validate("old_pass", 0, "validation passed");
    emit("tool_result", { toolCallId: "edit", toolName: "write", isError: false });
    const result = await emit("agent_before_settle", { outcome: "completed", context: { pendingMessages: [] } });
    assert.equal(result, undefined);
    await emit("agent_settled");
  }
  assert.deepEqual(statuses, ["Auto｜待复验", "Auto｜待复验"]);
  const raw = await readFile(metricsPath, "utf8");
  const rows = raw.trimEnd().split("\n").map((line) => JSON.parse(line) as DecisionMetric);
  assert.deepEqual(rows.map(({ taskGeneration, decision, disposition }) => [taskGeneration, decision, disposition]), [
    [1, "kept_serial", "revalidation_required"], [2, "kept_serial", "revalidation_required"],
  ]);
  for (const row of rows) {
    assert.deepEqual(row.gapIds, []);
    assert.equal(row.budgetSnapshot.escalation.used, 0);
    assert.equal(row.budgetSnapshot.settle_continuation.used, 0);
  }
});
