import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveAdaptiveDelegateOptions } from "../src/config/extension-options.js";
import { LatencyProfiler, type LatencySample } from "../src/runtime/profiler.js";
import { createRpcWorkspace } from "./fixtures/rpc-workspace.js";

const timestamp = "2026-12-07T00:00:00.000Z";

async function profilePath(t: TestContext) {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  return join(workspace.dir, "latency.jsonl");
}

test("defaults to the package eval profile even from an isolated working directory", async (t) => {
  const expected = fileURLToPath(new URL("../eval/metrics-latency.jsonl", import.meta.url));
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const previous = process.env.PI_ADAPTIVE_LATENCY_PATH;
  const cwd = process.cwd();
  delete process.env.PI_ADAPTIVE_LATENCY_PATH;
  try {
    process.chdir(workspace.dir);
    assert.equal(new LatencyProfiler().path, expected);
    assert.equal(resolveAdaptiveDelegateOptions({}, {}).latencyPath, expected);
    assert.equal(resolveAdaptiveDelegateOptions({}, { PI_ADAPTIVE_LATENCY_PATH: "" }).latencyPath, expected);
  } finally {
    process.chdir(cwd);
    if (previous !== undefined) process.env.PI_ADAPTIVE_LATENCY_PATH = previous;
  }
});

test("records one maximum per wave and distinguishes p90 from the median", async (t) => {
  const path = await profilePath(t);
  const profiler = new LatencyProfiler({ path });
  const maxima = [10, 11, 12, 13, 14, 15, 16, 17, 90, 120];
  await Promise.all(maxima.map((valueMs, i) => profiler.recordWave({ timestamp, source: "dispatch" }, [
    { shardId: `fast-${i}`, valueMs: 1 },
    { shardId: `slow-${i}`, valueMs },
  ])));
  const summary = await profiler.summary("t_wave_sub", "dispatch");
  assert.deepEqual(summary, {
    kind: "t_wave_sub", source: "dispatch", min: 10, median: 14.5, p90: 90, max: 120,
    count: 10, percentile: 0.9, highPercentile: 90,
  });
  const saved = (await readFile(path, "utf8")).trimEnd().split("\n")
    .map((line) => JSON.parse(line) as LatencySample);
  assert.deepEqual(saved.map(({ shardId, valueMs }) => [shardId, valueMs]),
    maxima.map((valueMs, i) => [`slow-${i}`, valueMs]));
  const configured = await new LatencyProfiler({ path, percentile: 0.95 }).summary("t_wave_sub", "dispatch");
  assert.equal(configured?.p90, 90);
  assert.equal(configured?.highPercentile, 120);
  assert.throws(() => new LatencyProfiler({ path, percentile: 0.5 }), /percentile/);
});

test("keeps the main serial baseline independent of dispatch observations", async (t) => {
  const path = await profilePath(t);
  const profiler = new LatencyProfiler({ path });
  for (const valueMs of [100, 200, 300]) {
    await profiler.record({ timestamp, kind: "t_item_main", source: "calibration", valueMs });
  }
  const baseline = await profiler.summary("t_item_main", "calibration");
  assert.equal(baseline?.median, 200);
  assert.equal(baseline?.count, 3);
  await profiler.record({ timestamp, kind: "t_item_main", source: "dispatch", valueMs: 50_000 });
  assert.deepEqual(await profiler.summary("t_item_main", "calibration"), baseline);
  assert.equal(await profiler.summary("t_item_main", "dispatch"), undefined);

  await profiler.record({ timestamp, kind: "t_boot", source: "dispatch", valueMs: 50 });
  await profiler.record({ timestamp, kind: "t_boot", source: "calibration", valueMs: 75 });
  assert.equal((await profiler.summary("t_boot", "dispatch"))?.median, 50);
  assert.equal((await profiler.summary("t_boot", "calibration"))?.median, 75);
});

test("orders reset behind pending appends and keeps the next sample", async (t) => {
  const path = await profilePath(t);
  const profiler = new LatencyProfiler({ path });
  const before: LatencySample = { timestamp, kind: "token_overhead", source: "dispatch", valueMs: 120 };
  assert.equal(await profiler.summary("token_overhead", "dispatch"), undefined);
  const first = profiler.record(before);
  const resetting = profiler.reset();
  const after = profiler.record({ ...before, valueMs: 150, note: "after reset" });
  await Promise.all([first, resetting, after]);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...before, valueMs: 150, note: "after reset" });
  assert.equal((await profiler.summary("token_overhead", "dispatch"))?.count, 1);
  await profiler.reset();
  assert.equal(await profiler.summary("token_overhead", "dispatch"), undefined);
});

test("rejects malformed JSONL without silently admitting from incomplete data", async (t) => {
  const path = await profilePath(t);
  const profiler = new LatencyProfiler({ path });
  const sample: LatencySample = { timestamp, kind: "t_prep", source: "dispatch", valueMs: 8 };
  await assert.rejects(profiler.record({ ...sample, valueMs: Number.NaN }), /Invalid latency sample/);
  await writeFile(path, JSON.stringify(sample) + "\n{bad json\n", "utf8");
  await assert.rejects(profiler.summary("t_prep", "dispatch"), /line 2/);
  await profiler.reset();
  await profiler.record(sample);
  assert.equal((await profiler.summary("t_prep", "dispatch"))?.median, 8);
});
