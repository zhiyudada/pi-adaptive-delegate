import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveAdaptiveDelegateOptions } from "../src/config/extension-options.js";
import { createAdaptiveDelegate } from "../src/index.js";
import { BatchBudget } from "../src/planner/batch-plan.js";
import { delegateBatch } from "../src/runtime/batch-delegate.js";
import type { DispatchPrivacy } from "../src/runtime/dispatch-privacy.js";
import { LatencyProfiler } from "../src/runtime/profiler.js";

const candidate = {
  item_id: "a", objective: "Review a proposal", target_paths: [], acceptance_criteria: ["Return findings"],
  depends_on: [], read_only: false,
};

test("free proposals skip profiling, small-batch and dependency admission but still reach privacy", async (t) => {
  const profiler = new LatencyProfiler();
  const summarize = t.mock.method(profiler, "summary", async () => { throw new Error("should not read the profile"); });
  const prepare = t.mock.fn(async () => ({ status: "finalize_report", missingFields: ["internal_identifiers"] }));
  const run = {
    cwd: process.cwd(), profiler, signal: new AbortController().signal, budget: new BatchBudget(1000),
    completedItems: new Set<string>(), onProgress() {},
    privacy: { prepare } as unknown as DispatchPrivacy, main: () => ({ provider: "main", model: "model", baseUrl: "http://127.0.0.1" }),
  };
  const free = resolveAdaptiveDelegateOptions({ delegateMode: "free", batch: { Tok_overhead: 64 } }, {});
  const gated = resolveAdaptiveDelegateOptions({ batch: { Tok_overhead: 64 } }, {});
  assert.equal(gated.delegateMode, "gated");
  const smallGated = await delegateBatch([candidate], gated, run);
  assert.equal(smallGated.decision === "rejected" && smallGated.reason, "too_few_items");
  const smallFree = await delegateBatch([candidate], free, run);
  assert.equal(smallFree.decision === "rejected" && smallFree.reason, "finalize_report");
  const dependent = await delegateBatch([candidate, { ...candidate, item_id: "b", depends_on: ["a"] }], free, run);
  assert.equal(dependent.decision === "rejected" && dependent.reason, "finalize_report");
  assert.equal(summarize.mock.callCount(), 0);
  assert.equal(prepare.mock.callCount(), 2);

  // One initial and one retry slot cost 128 even though this is a single shard.
  const shortBudget = { ...run, budget: new BatchBudget(127) };
  const rejected = await delegateBatch([candidate], free, shortBudget);
  assert.equal(rejected.decision === "rejected" && rejected.reason, "over_budget");
  assert.equal(shortBudget.budget.snapshot().startedSessions, 0);
  assert.equal(prepare.mock.callCount(), 2);
});

test("free mode keeps validation faults observable and never upgrades on settle", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-free-unit-"));
  try {
    const path = join(root, "decisions.jsonl");
    type Hook = (...args: unknown[]) => unknown;
    const hooks = new Map<string, Hook>();
    const statuses: string[] = [];
    const pi = {
      on: (name: string, handler: Hook) => hooks.set(name, handler),
      registerCommand() {}, registerTool() {},
    };
    createAdaptiveDelegate({ delegateMode: "free", metricsPath: path })(pi as unknown as ExtensionAPI);
    const ctx = { cwd: root, ui: { setStatus: (_key: string, value: string) => statuses.push(value) } };
    const emit = (name: string, event: unknown = {}) => hooks.get(name)?.(event, ctx);
    await emit("session_start");
    await emit("before_agent_start");
    await emit("tool_call", { toolName: "powershell", toolCallId: "validation", input: { command: "check" } });
    await emit("tool_result", {
      toolName: "powershell", toolCallId: "validation", structuredContent: { exit_code: 1, output: "src/file.ts:2: error TS1234" },
    });
    assert.equal(await emit("agent_before_settle", { outcome: "completed", entries: [], context: { pendingMessages: [] } }), undefined);
    await emit("tool_result", {
      toolName: "powershell", toolCallId: "infra", structuredContent: { exit_code: 1, code: "ENOENT", output: "spawn check ENOENT" },
    });
    await emit("agent_settled");
    const rows = readFileSync(path, "utf8").trim().split("\n").map((row) => JSON.parse(row));
    assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [["infra_retry", "validation_infra_fault"]]);
    assert.equal(rows[0].budgetSnapshot.escalation.used, 0);
    assert.equal(rows[0].budgetSnapshot.settle_continuation.used, 0);
    assert.deepEqual(statuses, ["Free｜待命"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
