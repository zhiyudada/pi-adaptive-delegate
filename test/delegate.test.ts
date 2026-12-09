import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAdaptiveDelegateOptions } from "../src/config/extension-options.js";
import { GenerationRevTracker } from "../src/config/rev-tracker.js";
import { validateModelVisibleResult, type ModelVisibleResult } from "../src/config/types.js";
import { buildContinuationEntry } from "../src/index.js";
import { EscalationBudget } from "../src/planner/budget.js";
import { adaptToolResult } from "../src/planner/tool-adapter.js";

test("adapts stable shell exits and keeps a single located diagnostic", () => {
  const pass = adaptToolResult("powershell", { exit_code: 0, output: "ok" }, false);
  assert.equal(pass.outcome, "passed");
  assert.equal(adaptToolResult("bash", { exit_code: 0 }, false).outcome, "passed");
  const diagnostic = "src/example.ts(12,5): error TS2322: Bad type";
  assert.deepEqual(adaptToolResult("bash", {
    exit_code: 1,
    output: `unrelated log\n${diagnostic}\nsecond unrelated line`,
  }, true), { outcome: "capability_gap", summary: diagnostic, targetPath: "src/example.ts" });
});

test("filters infrastructure and unstructured errors from validation evidence", () => {
  assert.equal(adaptToolResult("powershell", {
    exit_code: 1, output: "src/example.ts:12:1: broken", timed_out: true,
  }, true).outcome, "infra_fault");
  assert.equal(adaptToolResult("bash", undefined, true).outcome, "unknown");
  assert.equal(adaptToolResult("read", { exit_code: 0 }, false).outcome, "unknown");
});

test("advances edit/write generations and accepts an injected revision source", () => {
  const tracker = new GenerationRevTracker();
  assert.equal(tracker.getWorkspaceRev(), 0);
  tracker.observeToolResult("read");
  tracker.observeToolResult("bash");
  assert.equal(tracker.getWorkspaceRev(), 0);
  tracker.observeToolResult("edit");
  tracker.observeToolResult("write");
  assert.equal(tracker.getWorkspaceRev(), 2);

  const fixed = { getWorkspaceRev: () => "test hash", observeToolResult: () => {} };
  const resolved = resolveAdaptiveDelegateOptions({ revTracker: fixed }, {
    PI_ADAPTIVE_SUB_PROVIDER: "test-provider",
    PI_ADAPTIVE_MAX_ESCALATIONS: "2",
  });
  assert.equal(resolved.revTracker.getWorkspaceRev(), "test hash");
  assert.equal(resolved.subProvider, "test-provider");
  assert.equal(resolved.maxEscalations, 2);
  assert.equal(resolved.maxSettleContinuations, 1);
  assert.equal(resolved.subTools, "none");
});

test("builds a hidden extension-authored custom_message with result and local budget details", () => {
  const result: ModelVisibleResult = {
    envelopeId: "123e4567-e89b-42d3-a456-426614174000", outcome: "completed", summary: "Use one numeric value",
  };
  const budget = new EscalationBudget().snapshot();
  const entry = buildContinuationEntry(result, budget);
  assert.equal(entry.type, "custom_message");
  assert.equal(entry.customType, "adaptive-delegate-result");
  assert.equal(entry.display, false);
  const payload: unknown = JSON.parse(entry.content.split("\n")[1]);
  assert.ok(validateModelVisibleResult(payload));
  assert.deepEqual(payload, result);
  assert.deepEqual(entry.details, { budget });
});
