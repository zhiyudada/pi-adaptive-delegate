import assert from "node:assert/strict";
import { test } from "node:test";
import { validateTaskEnvelope } from "../../src/config/types.js";
import { EvidenceStore } from "../../src/planner/evidence.js";
import { sliceGap } from "../../src/planner/gap-slice.js";

const scope = { checkKey: "typecheck", targetScope: "widget" };
const options = {
  ...scope,
  envelopeId: "123e4567-e89b-42d3-a456-426614174000",
  createdAt: "2026-12-06T07:00:00Z",
  targetPaths: ["src/widget.ts", "src/widget.ts"],
  contextScope: ["target_files"],
  recheckCommand: "npm run typecheck",
  expectedResult: "exit code 0",
};

const store = new EvidenceStore(() => 2);
const summary = "src/widget.ts:12:5: Type mismatch";
store.record({ ...scope, workspaceRev: 2, outcome: "failed", summary, timestamp: 20 });
const [gap] = store.activeGaps();

test("projects a schema-valid envelope with only the selected gap context", () => {
  const input = {
    ...options,
    transcript: ["Unrelated conversation"],
    workspaceFiles: ["src/widget.ts", "src/unrelated.ts"],
    credentials: "synthetic-unused-secret",
  };
  const envelope = sliceGap(gap, input);
  assert.ok(validateTaskEnvelope(envelope));
  assert.deepEqual(envelope, {
    envelopeId: options.envelopeId,
    taskKind: "analyze",
    objective: summary,
    targetPaths: ["src/widget.ts"],
    contextScope: ["target_files"],
    acceptanceCriteria: ["Recheck with npm run typecheck", "Expect exit code 0"],
    createdAt: options.createdAt,
  });
});

test("rejects slice criteria from a different check or target scope", () => {
  assert.throws(() => sliceGap(gap, { ...options, checkKey: "tests" }), /match the active check and target scope/);
  assert.throws(() => sliceGap(gap, { ...options, targetScope: "other-feature" }), /match the active check and target scope/);
});

test("requires a recheck criterion and validates the envelope metadata", () => {
  assert.throws(() => sliceGap(gap, { ...options, expectedResult: " " }), /requires a failure summary/);
  assert.throws(() => sliceGap(gap, { ...options, envelopeId: "invalid-uuid" }), /valid TaskEnvelope/);
});
