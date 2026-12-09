import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BatchBudget, planBatch } from "../src/planner/batch-plan.js";
import { resolveAdaptiveDelegateOptions } from "../src/config/extension-options.js";
import { delegateBatch } from "../src/runtime/batch-delegate.js";
import { BatchQueue, type BatchShardInput } from "../src/runtime/batch-queue.js";
import { LatencyProfiler } from "../src/runtime/profiler.js";
import { PiRpcProcess } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace } from "./fixtures/rpc-workspace.js";

const cliPath = fileURLToPath(new URL("./fixtures/batch-child.mjs", import.meta.url));

function gate() {
  const signals = new AbortController();
  return {
    open: () => signals.abort(),
    wait: (signal: AbortSignal) => signals.signal.aborted ? Promise.resolve() : once(signals.signal, "abort", { signal }),
  };
}

function shardInputs(ids: readonly string[]) {
  return new Map<string, BatchShardInput>(ids.map((item_id) => [item_id, {
    envelope: {
      envelopeId: randomUUID(), createdAt: new Date().toISOString(), taskKind: "analyze",
      objective: item_id, contextScope: [], targetPaths: [], acceptanceCriteria: ["return advice"],
    },
  }]));
}

test("fixed waves wait for process exit, preserve successes and spend only pooled retries", { timeout: 30_000 }, async (t) => {
  const workspace = await createRpcWorkspace();
  const plan = planBatch({ mode: "batch", items: ["a", "b", "c"].map((item_id) => ({
    item_id, read_only: true, target_paths: [], acceptance: ["return advice"], depends_on: [],
  })) }, 2);
  const inputs = shardInputs(["a", "b", "c"]);
  const bClosing = gate();
  const allowBExit = gate();
  const aExited = gate();
  const bothReady = gate();
  let initialReady = 0;
  const signals = AbortSignal.any([t.signal, AbortSignal.timeout(20_000)]);
  const starts: string[] = [];
  const profiler = new LatencyProfiler({ path: join(workspace.dir, "latency.jsonl") });
  const budget = new BatchBudget(40);
  const queue = new BatchQueue(async (id, kind) => {
    starts.push(`${id}:${kind}`);
    const agentDir = join(workspace.dir, `${id}-${kind}`);
    await mkdir(agentDir);
    await writeFile(join(agentDir, "case.json"), JSON.stringify({ outcome: id === "b" ? "failed" : "completed" }), "utf8");
    const rpc = new PiRpcProcess({ cliPath, agentDir, provider: "fixture", model: "fixture" });
    return {
      rpc: {
        async start(options) {
          await rpc.start(options);
          if (kind === "initial" && (id === "a" || id === "b")) {
            if (++initialReady === 2) bothReady.open();
            await bothReady.wait(signals);
          }
        },
        runPrompt: rpc.runPrompt.bind(rpc), abort: rpc.abort.bind(rpc),
        get tBootMs() { return rpc.tBootMs; },
        async dispose() {
          if (id === "b" && kind === "initial") {
            bClosing.open();
            await allowBExit.wait(signals).catch(() => {});
          }
          return rpc.dispose();
        },
      },
      async cleanProfile() { if (id === "a") aExited.open(); },
    };
  }, budget, profiler);
  const running = queue.run(plan, inputs, { maxConcurrency: 2, sessionLimit: 4, tokensPerSession: 10, prepMs: 4, signal: signals });
  t.after(async () => {
    allowBExit.open();
    bothReady.open();
    try { await running; } finally { await workspace.clean(); }
  });

  await Promise.all([aExited.wait(signals), bClosing.wait(signals)]);
  assert.deepEqual(starts, ["a:initial", "b:initial"]);
  assert.equal(budget.snapshot().startedSessions, 2);
  allowBExit.open();
  const result = await running;
  assert.ok(result.accepted);
  assert.deepEqual(starts, ["a:initial", "b:initial", "c:initial", "b:retry"]);
  assert.equal(result.peakConcurrency, 2);
  assert.equal(result.retryCount, 1);
  assert.deepEqual(result.results.map(({ outcome }) => outcome), ["completed", "failed", "completed"]);
  assert.equal(result.budget.usedTokens, 40);
  assert.equal(result.budget.reservedSessions, 0);
  assert.ok(result.shards.every(({ attempts }) => attempts.every(({ exitConfirmed }) => exitConfirmed)));
  assert.equal((await profiler.summary("t_wave_sub", "dispatch"))?.count, 3);
  assert.equal((await profiler.summary("t_boot", "dispatch"))?.count, 4);
  assert.equal((await profiler.summary("t_prep", "dispatch"))?.median, 4);
  assert.equal((await profiler.summary("t_merge", "dispatch"))?.count, 1);
});

test("a timed out shard cannot retry beyond its reservation and keeps completed peers", { timeout: 15_000 }, async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const ids = ["slow", "ok"];
  const plan = planBatch({ mode: "batch", items: ids.map((item_id) => ({
    item_id, read_only: true, target_paths: [], acceptance: ["return advice"], depends_on: [],
  })) }, 2);
  const budget = new BatchBudget(20);
  const queue = new BatchQueue(async (id) => {
    const agentDir = join(workspace.dir, id);
    await mkdir(agentDir);
    await writeFile(join(agentDir, "case.json"), JSON.stringify({ outcome: id === "slow" ? "slow" : "completed" }), "utf8");
    return {
      rpc: new PiRpcProcess({ cliPath, agentDir, provider: "fixture", model: "fixture" }),
      async cleanProfile() {},
    };
  }, budget);
  const executed = await queue.run(plan, shardInputs(ids), {
    maxConcurrency: 2, sessionLimit: 2, tokensPerSession: 10, prepMs: 1, signal: t.signal, settleTimeoutMs: 600,
  });
  assert.ok(executed.accepted);
  assert.deepEqual(executed.results.map(({ outcome }) => outcome), ["failed", "completed"]);
  assert.equal(executed.results[0].errorMessage, "settle_timeout");
  assert.equal(executed.retryCount, 0);
  assert.ok(executed.shards[0].attempts[0].exitConfirmed);
  assert.equal(executed.budget.usedTokens, 20);
});

test("the batch entrypoint returns serial fallback for blocked work before projection", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const options = resolveAdaptiveDelegateOptions({}, {});
  const budget = new BatchBudget(1000);
  const candidate = {
    item_id: "a", objective: "inspect one file", acceptance_criteria: ["return advice"],
    target_paths: ["missing.ts"], depends_on: [],
  };
  const run = {
    cwd: workspace.dir, signal: t.signal, profiler: new LatencyProfiler({ path: join(workspace.dir, "missing.jsonl") }),
    budget, completedItems: new Set<string>(), onProgress: () => assert.fail("a rejected batch must not start"),
  };
  const rejected = await delegateBatch([candidate, { ...candidate, item_id: "b", read_only: false }], options, run);
  assert.equal(rejected.decision, "rejected");
  assert.ok(rejected.decision === "rejected");
  assert.equal(rejected.reason, "not_read_only");
  assert.equal(rejected.fallback, "authorized_main_serial");
  assert.deepEqual(rejected.results, []);
  assert.equal(budget.snapshot().startedSessions, 0);
});
