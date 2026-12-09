import assert from "node:assert/strict";
import { test } from "node:test";
import { EscalationBudget } from "../../src/planner/budget.js";

test("limits each kind to one charged attempt by default", () => {
  const budget = new EscalationBudget();
  const escalation = budget.tryReserve("escalation");
  const continuation = budget.tryReserve("settle_continuation");
  assert.ok(escalation);
  assert.ok(continuation);
  assert.equal(budget.tryReserve("escalation"), undefined);
  assert.equal(budget.tryReserve("settle_continuation"), undefined);
  assert.deepEqual(budget.complete(escalation, "diagnosis"), { accepted: true, result: "diagnosis" });
  assert.deepEqual(budget.snapshot(), {
    escalation: { limit: 1, used: 1, pending: 0, remaining: 0 },
    settle_continuation: { limit: 1, used: 1, pending: 1, remaining: 0 },
  });
});

test("discards a cancelled late result and keeps the dispatched unit consumed", () => {
  const budget = new EscalationBudget();
  let cancelled = false;
  const reservation = budget.tryReserve("escalation", () => cancelled);
  assert.ok(reservation);

  cancelled = true;
  assert.deepEqual(budget.complete(reservation, "late diagnosis"), { accepted: false });
  assert.deepEqual(budget.complete(reservation, "duplicate"), { accepted: false });
  assert.deepEqual(budget.snapshot().escalation, { limit: 1, used: 1, pending: 0, remaining: 0 });
  assert.equal(budget.release("escalation", reservation), false);
  assert.equal(budget.tryReserve("escalation"), undefined);
});

test("rejects superseded or expired work on completion", () => {
  const budget = new EscalationBudget();
  let generation = 1;
  let evidenceCurrent = true;
  const escalation = budget.tryReserve("escalation", () => generation !== 1);
  const continuation = budget.tryReserve("settle_continuation", () => !evidenceCurrent);
  assert.ok(escalation);
  assert.ok(continuation);

  generation++;
  evidenceCurrent = false;
  assert.deepEqual(budget.complete(escalation, "stale task"), { accepted: false });
  assert.deepEqual(budget.complete(continuation, "stale evidence"), { accepted: false });
});

test("refunds an undispatched unit without accepting the released token", () => {
  const budget = new EscalationBudget();
  assert.equal(budget.tryReserve("escalation", () => true), undefined);
  const first = budget.tryReserve("escalation");
  assert.ok(first);
  assert.equal(budget.release("escalation"), true);
  const replacement = budget.tryReserve("escalation");
  assert.ok(replacement);
  assert.deepEqual(budget.complete(first, "released work"), { accepted: false });
  assert.deepEqual(budget.complete(replacement, "replacement"), { accepted: true, result: "replacement" });
});

test("requires a token for release when a configured kind has multiple reservations", () => {
  const budget = new EscalationBudget({ escalation: 2, settle_continuation: 0 });
  const first = budget.tryReserve("escalation");
  const second = budget.tryReserve("escalation");
  assert.ok(first);
  assert.ok(second);
  assert.equal(budget.tryReserve("settle_continuation"), undefined);
  assert.equal(budget.release("escalation"), false);
  assert.equal(budget.release("settle_continuation", second), false);
  assert.equal(budget.release("escalation", second), true);
  assert.deepEqual(budget.snapshot().escalation, { limit: 2, used: 1, pending: 1, remaining: 1 });
});
