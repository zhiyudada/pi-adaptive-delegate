import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { validateModelVisibleResult } from "../src/config/types.js";
import { PiRpcProcess } from "../src/runtime/rpc-runner.js";
import { batchE2E, batchToolStep, messageText, readBatchResponse, readFixtureStep, setupBatchHost, shell } from "./fixtures/batch-rpc.js";
import { createRpcWorkspace, writeMockModel } from "./fixtures/rpc-workspace.js";
import { MOCK_MODEL, startOpenAIMock } from "./mock/openai-mock.js";

const fixtureDelayMs = { a: 1050, b: 1320, c: 1130, d: 1470 };
const profileSeed = { serialMs: 1300, bootMs: 350, waveMs: 1470 };

function delayFor(id: string): number {
  assert.ok(id in fixtureDelayMs);
  return fixtureDelayMs[id as keyof typeof fixtureDelayMs];
}

async function measureSerial(t: TestContext, ids: readonly string[], sourceDir: string) {
  const workspace = await createRpcWorkspace();
  const provider = "batch-serial-control";
  let rpc: PiRpcProcess | undefined;
  let mock: Awaited<ReturnType<typeof startOpenAIMock>> | undefined;
  t.after(async () => {
    try { await rpc?.dispose(); } finally {
      if (rpc?.stderr) t.diagnostic(rpc.stderr);
      try { await mock?.close(); } finally { await workspace.clean(); }
    }
  });
  const observed: string[] = [];
  mock = await startOpenAIMock(0, {
    async selectCompletion(body) {
      const payload = JSON.parse(body);
      assert.equal(payload.tools, undefined);
      const user = payload.messages.filter(({ role }: { role: string }) => role === "user").at(-1);
      const envelope = JSON.parse(messageText(user.content).split("\n").at(-1)!);
      const id: string = envelope.objective;
      assert.ok(messageText(user.content).includes(`fixture-${id}`));
      observed.push(id);
      await delay(delayFor(id), undefined, { signal: t.signal });
      return { text: `Reviewed ${id}` };
    },
  });
  await writeMockModel(workspace.agentDir, provider, mock.baseUrl);
  rpc = new PiRpcProcess({
    agentDir: workspace.agentDir, provider, model: MOCK_MODEL, tools: "none",
    shutdownGraceMs: 5_000,
  });
  await rpc.start({ readyTimeoutMs: 25_000 });
  const samples: { itemId: string; settleMs: number; summary: string }[] = [];
  // The control uses an already-ready Pi, as assumed by N × T_item_main.
  const started = performance.now();
  for (const id of ids) {
    const target = `src/${id}.ts`;
    const files = [{ path: target, content: await readFile(join(sourceDir, target), "utf8") }];
    const envelope = {
      envelopeId: randomUUID(), createdAt: new Date().toISOString(), taskKind: "analyze",
      objective: id, targetPaths: [target], contextScope: ["target_files"], acceptanceCriteria: ["Return one observation"],
    };
    const result = await rpc.runPrompt(
      `Analyze this delegated task and return concise guidance.\nSelected read-only file snapshots:\n${JSON.stringify(files)}\n${JSON.stringify(envelope)}`,
      { settleTimeoutMs: 20_000 },
    );
    assert.ok(result.settled && result.outcome === "completed");
    assert.equal(result.assistantText, `Reviewed ${id}`);
    samples.push({ itemId: id, settleMs: result.timings.settleMs, summary: result.assistantText });
  }
  const actualSerialMs = performance.now() - started;
  assert.deepEqual(observed, ids);
  assert.equal(mock.requests.length, ids.length);
  assert.equal((await rpc.dispose()).exitCode, 0);
  return { actualSerialMs, samples };
}

test("stage 3 scene 1: admitted read-only waves report predicted and actual time against a serial control", batchE2E, async (t) => {
  const ids = ["a", "b", "c", "d"];
  const plannedWaves = [["a", "b"], ["c", "d"]];
  const gates = plannedWaves.map(() => ({ seen: new Set<string>(), ready: new AbortController() }));
  const host = await setupBatchHost(t, {
    ids, budget: 320, profileSeed,
    script: [batchToolStep(ids), readFixtureStep("a", "call_verify_batch"), { text: "Completed the four read-only reviews." }],
    async subStep({ id }) {
      const index = plannedWaves.findIndex((wave) => wave.includes(id));
      const gate = gates[index];
      gate.seen.add(id);
      if (gate.seen.size === plannedWaves[index].length) gate.ready.abort();
      if (!gate.ready.signal.aborted) {
        await once(gate.ready.signal, "abort", { signal: AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]) });
      }
      await delay(delayFor(id), undefined, { signal: t.signal });
      return { text: `Reviewed ${id}` };
    },
  });
  const serial = await measureSerial(t, ids, host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const final = await host.rpc.runPrompt("Review the four independent read-only fixtures.", { settleTimeoutMs: 70_000 });
  assert.ok(final.settled && final.outcome === "completed");
  assert.equal(final.assistantText, "Completed the four read-only reviews.");

  assert.deepEqual(host.observed.slice(0, 2).sort(), plannedWaves[0]);
  assert.deepEqual(host.observed.slice(2).sort(), plannedWaves[1]);
  assert.equal(host.sub.requests.length, ids.length);
  const result = readBatchResponse(host.main.requests[1].body);
  assert.ok(result.decision === "admitted");
  assert.deepEqual(result.execution.waves, plannedWaves.map((shardIds) => ({ kind: "initial", shardIds })));
  assert.equal(result.execution.peakConcurrency, 2);
  assert.equal(result.execution.retryCount, 0);
  assert.equal(result.execution.budget.startedSessions, 4);
  assert.equal(result.estimates.S, 5);
  assert.equal(result.execution.budget.reservedSessions, 0);
  assert.equal(result.results.length, ids.length);
  assert.ok(result.results.every(validateModelVisibleResult));
  assert.deepEqual(result.results.map(({ summary }) => summary), serial.samples.map(({ summary }) => summary));
  assert.deepEqual(await readdir(host.children), []);
  const decisions = (await readFile(host.metricsPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(decisions.filter(({ decision }: { decision: string }) => decision === "admitted").length, 1);

  const { prepMs, executionMs, mergeMs } = result.execution;
  const actualParallelMs = prepMs + executionMs + mergeMs;
  const predictedParallelMs = result.estimates.T_par;
  const predictedSerialMs = result.estimates.T_seq;
  const predictedSavingsMs = result.estimates.netSpeedupMs;
  const actualSavingsMs = serial.actualSerialMs - actualParallelMs;
  const parallelDeviationPercent = 100 * Math.abs(actualParallelMs - predictedParallelMs) / predictedParallelMs;
  const savingsDeviationPercent = 100 * Math.abs(actualSavingsMs - predictedSavingsMs) / predictedSavingsMs;
  const mockResponses = host.sub.completionTimings.map(({ receivedAt, responseStartedAt }, index) => {
    assert.ok(responseStartedAt !== undefined && responseStartedAt >= receivedAt);
    return { itemId: host.observed[index], waitMs: responseStartedAt - receivedAt };
  });
  assert.ok(actualParallelMs > 0 && serial.actualSerialMs > 0);
  assert.ok(Number.isFinite(parallelDeviationPercent) && Number.isFinite(savingsDeviationPercent));
  assert.equal(predictedSavingsMs, predictedSerialMs - predictedParallelMs);
  assert.equal((await host.rpc.dispose()).exitCode, 0);
  t.diagnostic(JSON.stringify({
    scenario: "admitted_with_serial_control", fixtureDelayMs, profileSeed, waves: plannedWaves,
    peak: result.execution.peakConcurrency, sessionsStarted: result.execution.budget.startedSessions,
    resultCount: result.results.length, estimates: result.estimates, actual: { prepMs, executionMs, mergeMs },
    shardAttempts: result.execution.shards,
    predictedSerialMs, actualSerialMs: serial.actualSerialMs, serialSamples: serial.samples,
    predictedParallelMs, actualParallelMs, predictedSavingsMs, actualSavingsMs,
    parallelDeviationPercent, savingsDeviationPercent, mockResponses,
  }));
});

for (const { reason, ids, budget, tokensPerSession } of [
  { reason: "too_few_items", ids: ["a"], budget: 256, tokensPerSession: 64 },
  { reason: "over_budget", ids: ["a", "b"], budget: 256, tokensPerSession: 150 },
]) {
  test(`stage 3 scene 2: ${reason} completes every shard on the authorized main Pi`, batchE2E, async (t) => {
    const finalText = "Completed the requested files serially.";
    const host = await setupBatchHost(t, {
      ids, budget, tokensPerSession, profileSeed,
      script: [batchToolStep(ids), ...ids.map((id) => readFixtureStep(id, `call_serial_${id}`)), { text: finalText }],
    });
    await host.rpc.start({ readyTimeoutMs: 25_000 });
    const final = await host.rpc.runPrompt("Review the files, handling a denied batch on the main Pi.");
    assert.ok(final.settled && final.outcome === "completed");
    assert.equal(final.assistantText, finalText);
    const rejected = readBatchResponse(host.main.requests[1].body);
    assert.ok(rejected.decision === "rejected");
    assert.equal(rejected.reason, reason);
    assert.equal(rejected.fallback, "authorized_main_serial");
    assert.deepEqual(rejected.results, []);
    if (reason === "over_budget") {
      assert.equal(rejected.estimates?.collabOverheadTokens, 450);
      assert.ok(rejected.estimates!.netSpeedupMs > 100);
    }
    assert.deepEqual(host.observed, []);
    assert.equal(host.sub.requests.length, 0);
    await assert.rejects(stat(host.children), { code: "ENOENT" });
    assert.equal(await host.profiler.summary("t_boot", "dispatch"), undefined);
    assert.equal(host.main.requests.length, ids.length + 2);
    const completed = host.events.filter((event) => event.type === "tool_execution_end" && event.toolName === shell);
    assert.deepEqual(completed.map(({ toolCallId }) => toolCallId), ids.map((id) => `call_serial_${id}`));
    for (const [index, event] of completed.entries()) {
      const output = (event.result as { structuredContent: { output: string; exit_code: number } }).structuredContent;
      assert.equal(output.exit_code, 0);
      assert.ok(output.output.includes(`fixture-${ids[index]}`));
    }
    const decisions = (await readFile(host.metricsPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(decisions.filter(({ decision }: { decision: string }) => decision === "admitted").length, 0);
    assert.equal(decisions.filter(({ decision }: { decision: string }) => decision === "rejected").length, 1);
    assert.equal((await host.rpc.dispose()).exitCode, 0);
    t.diagnostic(JSON.stringify({ scenario: "serial_fallback", reason, sessionsStarted: 0, completedIds: ids }));
  });
}
