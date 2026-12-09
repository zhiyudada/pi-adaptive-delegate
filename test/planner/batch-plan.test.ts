import assert from "node:assert/strict";
import { test } from "node:test";
import { BatchBudget, planBatch } from "../../src/planner/batch-plan.js";

function shard(id: string, depends_on: string[] = []) {
  return { item_id: id, target_paths: [`src/${id}.ts`], acceptance: ["report diagnostics"], depends_on, read_only: true };
}

test("plans three dependency layers for a chain", () => {
  const plan = planBatch({ mode: "batch", items: [shard("third", ["second"]), shard("first"), shard("second", ["first"])] }, 3);
  assert.deepEqual(plan.layers.map((layer) => layer.map(({ item_id }) => item_id)), [["first"], ["second"], ["third"]]);
  assert.deepEqual(plan.waves.map(({ layer, shards }) => [layer, shards.map(({ item_id }) => item_id)]), [
    [0, ["first"]], [1, ["second"]], [2, ["third"]],
  ]);
});

test("keeps diamond siblings together and splits layers at the wave cap", () => {
  const input = { mode: "batch", items: [shard("join", ["left", "right"]), shard("right", ["root"]), shard("root"), shard("left", ["root"])] };
  const all = planBatch(input, 2);
  assert.deepEqual(all.layers.map((layer) => layer.map(({ item_id }) => item_id)), [["root"], ["right", "left"], ["join"]]);
  const capped = planBatch(input, 1);
  assert.deepEqual(capped.waves.map(({ layer, shards }) => [layer, shards[0].item_id]), [
    [0, "root"], [1, "right"], [1, "left"], [2, "join"],
  ]);
});

test("rejects cycles and self dependencies", () => {
  for (const items of [[shard("a", ["b"]), shard("b", ["a"])], [shard("a", ["a"])]]) {
    assert.throws(() => planBatch({ mode: "batch", items }, 2), { code: "dependency_cycle" });
  }
});

test("rejects duplicate IDs, unknown references and blank acceptance", () => {
  assert.throws(() => planBatch({ mode: "batch", items: [shard("a"), shard("a")] }, 2), { code: "duplicate_item_id" });
  assert.throws(() => planBatch({ mode: "batch", items: [shard("a", ["missing"])] }, 2), { code: "unknown_dependency" });
  for (const acceptance of [" ", [], [" "], undefined]) {
    assert.throws(() => planBatch({ mode: "batch", items: [{ ...shard("a"), acceptance }] }, 2), { code: "invalid_candidate" });
  }
  const input = { mode: "batch", items: [{ ...shard("a", ["completed"]), acceptance: "review one file" }] };
  const plan = planBatch(input, 2, new Set(["completed"]));
  assert.deepEqual(plan.waves[0].shards[0].acceptance, ["review one file"]);
});

test("reserves five sessions and charges retries only against the extra slot", () => {
  const budget = new BatchBudget(60);
  const reservation = budget.tryReserve(["a", "b", "c", "d"], 5, 10);
  assert.ok(reservation);
  assert.deepEqual(budget.snapshot(), {
    limitTokens: 60, reservedTokens: 50, usedTokens: 0, availableTokens: 10,
    reservedSessions: 5, startedSessions: 0, startedRetries: 0,
  });
  const first = budget.startAttempt(reservation, "a");
  assert.ok(first);
  assert.equal(first.kind, "initial");
  assert.equal(budget.startAttempt(reservation, "a"), undefined);
  assert.ok(budget.finishAttempt(reservation, first, "failed"));
  const retry = budget.startAttempt(reservation, "a");
  assert.ok(retry);
  assert.equal(retry.kind, "retry");
  assert.equal(budget.finishAttempt(reservation, first, "completed"), false);
  assert.ok(budget.finishAttempt(reservation, retry, "failed"));
  assert.equal(budget.startAttempt(reservation, "a"), undefined);
  const second = budget.startAttempt(reservation, "b");
  assert.ok(second);
  assert.ok(budget.finishAttempt(reservation, second, "completed"));
  assert.equal(budget.startAttempt(reservation, "b"), undefined);
  assert.deepEqual(budget.snapshot(), {
    limitTokens: 60, reservedTokens: 20, usedTokens: 30, availableTokens: 10,
    reservedSessions: 2, startedSessions: 3, startedRetries: 1,
  });
  assert.ok(budget.release(reservation));
  assert.equal(budget.snapshot().availableTokens, 30);
  assert.equal(budget.startAttempt(reservation, "c"), undefined);
});

test("rejects an over-reservation atomically and refunds only unstarted sessions", () => {
  const budget = new BatchBudget(50);
  const reservation = budget.tryReserve(["a", "b"], 3, 10);
  assert.ok(reservation);
  const snapshot = budget.snapshot();
  assert.equal(budget.tryReserve(["x", "y"], 3, 10), undefined);
  assert.deepEqual(budget.snapshot(), snapshot);

  const started = budget.startAttempt(reservation, "a");
  assert.ok(started);
  assert.ok(budget.release(reservation));
  assert.equal(budget.release(reservation), false);
  assert.equal(budget.finishAttempt(reservation, started, "failed"), false);
  assert.equal(budget.snapshot().usedTokens, 10);
  assert.equal(budget.snapshot().availableTokens, 40);
  assert.ok(budget.tryReserve(["x", "y"], 4, 10));
});
