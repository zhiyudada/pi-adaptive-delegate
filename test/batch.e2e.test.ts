import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { validateModelVisibleResult } from "../src/config/types.js";
import { batchE2E, batchToolStep, readBatchResponse, readFixtureStep, setupBatchHost } from "./fixtures/batch-rpc.js";

test("real batch delegate executes two fixed waves and retries only the failed shard", batchE2E, async (t) => {
  const ids = ["a", "b", "c"];
  const initialArrivals = new Set<string>();
  const firstWaveArrived = new AbortController();
  let initialProfiles: Promise<string[]> | undefined;
  let thirdProfile: string | undefined;
  let retriedProfile: string | undefined;
  const host = await setupBatchHost(t, {
    ids,
    script: [batchToolStep(ids), readFixtureStep("a", "call_verify_batch"), { text: "Batch review completed." }],
    profileSeed: { serialMs: 3000, bootMs: 30, waveMs: 40 },
    async subStep({ id, count, children }) {
      if (count === 1 && (id === "a" || id === "b")) {
        initialArrivals.add(id);
        if (initialArrivals.size === 2) firstWaveArrived.abort();
        if (!firstWaveArrived.signal.aborted) {
          await once(firstWaveArrived.signal, "abort", { signal: AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]) });
        }
        const profiles = await (initialProfiles ??= readdir(children));
        assert.equal(profiles.length, 2);
      } else {
        assert.ok(initialProfiles);
        const profiles = await readdir(children);
        assert.equal(profiles.length, 1);
        assert.ok(!(await initialProfiles).includes(profiles[0]));
        if (id === "c") thirdProfile = profiles[0];
        else {
          assert.ok(thirdProfile);
          assert.notEqual(profiles[0], thirdProfile);
          retriedProfile = profiles[0];
        }
      }
      if (id === "b" && count === 1) return { httpError: { status: 500, message: "One synthetic shard failure" } };
      return { text: `Reviewed ${id}` };
    },
  });

  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const final = await host.rpc.runPrompt("Review the three independent synthetic files in a read-only batch.", { settleTimeoutMs: 70_000 });
  assert.ok(final.settled && final.outcome === "completed");
  assert.equal(final.assistantText, "Batch review completed.");

  assert.deepEqual(host.observed.slice(0, 2).sort(), ["a", "b"]);
  assert.deepEqual(host.observed.slice(2), ["c", "b"]);
  assert.ok(retriedProfile);
  assert.equal(host.main.requests.length, 3);
  const batch = readBatchResponse(host.main.requests[1].body);
  assert.equal(batch.decision, "admitted");
  assert.ok(batch.decision === "admitted");
  assert.equal(batch.estimates.B, 2);
  assert.equal(batch.estimates.S, 4);
  assert.deepEqual(batch.execution.waves, [
    { kind: "initial", shardIds: ["a", "b"] }, { kind: "initial", shardIds: ["c"] },
    { kind: "retry", shardIds: ["b"] },
  ]);
  assert.equal(batch.execution.peakConcurrency, 2);
  assert.ok(batch.execution.peakConcurrency <= batch.estimates.C);
  assert.equal(batch.execution.retryCount, 1);
  assert.equal(batch.execution.budget.startedSessions, 4);
  assert.equal(batch.execution.budget.startedRetries, 1);
  assert.ok(batch.execution.budget.startedSessions <= batch.estimates.S);
  assert.equal(batch.execution.budget.usedTokens, 256);
  assert.equal(batch.execution.budget.reservedSessions, 0);
  assert.ok(batch.execution.shards.every(({ attempts }) => attempts.every(({ exitConfirmed }) => exitConfirmed)));
  assert.equal(batch.results.length, 3);
  assert.ok(batch.results.every(validateModelVisibleResult));
  assert.deepEqual(batch.results.map(({ summary }) => summary), ["Reviewed a", "Reviewed b", "Reviewed c"]);
  assert.deepEqual(await readdir(host.children), []);
  assert.equal((await host.profiler.summary("t_wave_sub", "dispatch"))?.count, 3);
  const decisions = (await readFile(host.metricsPath, "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(decisions.filter(({ decision }: { decision: string }) => decision === "admitted").length, 1);
  assert.equal((await host.rpc.dispose()).exitCode, 0);
  t.diagnostic(JSON.stringify({
    scenario: "local_retry", initialWaves: batch.estimates.B, peak: batch.execution.peakConcurrency,
    resultCount: batch.results.length, sessionLimit: batch.estimates.S,
    sessionsStarted: batch.execution.budget.startedSessions, retries: batch.execution.retryCount,
    distinctRetryProfile: true,
  }));
});
