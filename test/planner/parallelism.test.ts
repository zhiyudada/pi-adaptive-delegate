import assert from "node:assert/strict";
import { test } from "node:test";
import { decideAdmission, type AdmissionConfig, type AdmissionItem } from "../../src/planner/parallelism.js";
import type { LatencyKind, LatencySource, LatencySummary } from "../../src/runtime/profiler.js";

function population(kind: LatencyKind, source: LatencySource, median: number, p90 = median): LatencySummary {
  return { kind, source, min: median, median, p90, max: p90, count: 10, percentile: 0.9, highPercentile: p90 };
}

const profile = {
  t_item_main: population("t_item_main", "calibration", 250),
  t_boot: population("t_boot", "dispatch", 50),
  t_wave_sub: population("t_wave_sub", "dispatch", 40, 200),
};
const config: AdmissionConfig = {
  max_concurrency: 10,
  min_net_speedup_ms: 100,
  collab_overhead_budget_tokens: 400,
  t_prep: 20,
  t_merge: 30,
  Tok_overhead: 80,
};

function items(count: number): AdmissionItem[] {
  return Array.from({ length: count }, (_, i) => ({ item_id: `shard-${i}`, depends_on: [], read_only: true }));
}

test("exposes each formula term for one wave and rounds four shards to five sessions", () => {
  const result = decideAdmission(items(4), profile, config);
  assert.deepEqual(result, {
    admitted: true,
    estimates: {
      N: 4, C: 4, B: 1, r: 0.2, S: 5,
      T_item_main: 250, T_boot: 50, T_wave_sub: 200, T_prep: 20, T_merge: 30,
      T_seq: 1000, T_par: 300, netSpeedupMs: 700, Tok_overhead: 80, collabOverheadTokens: 400,
    },
  });
});

test("rounds up fixed waves and keeps attempt count independent of concurrency", () => {
  const result = decideAdmission(items(5), profile, { ...config, max_concurrency: 2, collab_overhead_budget_tokens: 480 });
  assert.ok(result.admitted);
  assert.equal(result.estimates.C, 2);
  assert.equal(result.estimates.B, 3);
  assert.equal(result.estimates.S, 6);
  assert.equal(result.estimates.T_seq, 1250);
  assert.equal(result.estimates.T_par, 800);
});

test("does not reserve an extra session for a whole retry share", () => {
  const result = decideAdmission(items(50), profile, {
    ...config, max_concurrency: 50, retry_reserve_ratio: 0.14, collab_overhead_budget_tokens: 4560,
  });
  assert.ok(result.admitted);
  assert.equal(result.estimates.S, 57);
  assert.equal(result.estimates.collabOverheadTokens, 4560);
});

test("rejects savings exactly equal to the required margin", () => {
  const result = decideAdmission(items(4), profile, { ...config, min_net_speedup_ms: 700 });
  assert.ok(!result.admitted);
  assert.equal(result.reason, "insufficient_speedup");
  assert.equal(result.estimates?.netSpeedupMs, 700);
  assert.ok(decideAdmission(items(4), profile, { ...config, min_net_speedup_ms: 699 }).admitted);
});

test("uses the configured high percentile rather than the fast median to admit waves", () => {
  const slowWave = { ...population("t_wave_sub", "dispatch", 40, 200), percentile: 0.95, highPercentile: 550, max: 550 };
  const result = decideAdmission(items(2), { ...profile, t_wave_sub: slowWave }, config);
  assert.ok(!result.admitted);
  assert.equal(result.reason, "insufficient_speedup");
  assert.equal(result.estimates?.T_wave_sub, 550);
  assert.equal(result.estimates?.T_par, 650);
});

test("rejects overhead one token over budget and accepts exact equality", () => {
  const result = decideAdmission(items(4), profile, { ...config, collab_overhead_budget_tokens: 399 });
  assert.ok(!result.admitted);
  assert.equal(result.reason, "over_budget");
  assert.equal(result.estimates?.collabOverheadTokens, 400);
  assert.ok(decideAdmission(items(4), profile, config).admitted);
});

test("rejects writable shards", () => {
  const [first, second] = items(2);
  assert.deepEqual(decideAdmission([first, { ...second, read_only: false }], profile, config), {
    admitted: false, reason: "not_read_only",
  });
});

test("allows completed external dependencies and rejects internal or pending ones", () => {
  const [first, second] = items(2);
  assert.ok(decideAdmission([first, { ...second, depends_on: ["ready"] }], profile, config, new Set(["ready"])).admitted);
  for (const dependency of [first.item_id, "pending"]) {
    const result = decideAdmission([first, { ...second, depends_on: [dependency] }], profile, config, new Set([first.item_id]));
    assert.deepEqual(result, { admitted: false, reason: "serial_dependency" });
  }
});

test("rejects batches with fewer than two items", () => {
  for (const count of [0, 1]) {
    assert.deepEqual(decideAdmission(items(count), profile, config), { admitted: false, reason: "too_few_items" });
  }
});

test("fails the speed gate when the only main item estimate is from dispatch", () => {
  const result = decideAdmission(items(4), {
    ...profile, t_item_main: population("t_item_main", "dispatch", 1_000),
  }, config);
  assert.deepEqual(result, { admitted: false, reason: "insufficient_speedup", missingProfile: ["t_item_main"] });
});
