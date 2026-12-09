import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type LocalDisplayResult,
  type ModelVisibleResult,
  type TaskEnvelope,
  validateLocalDisplayResult,
  validateModelVisibleResult,
  validateTaskEnvelope,
} from "../src/config/types.js";

const envelopeId = "123e4567-e89b-42d3-a456-426614174000";
const envelope = {
  envelopeId,
  taskKind: "analyze",
  objective: "Verify the public interface",
  contextScope: ["target_files", "public_interfaces"],
  targetPaths: ["src/example.ts"],
  acceptanceCriteria: ["Report incompatible changes"],
  createdAt: "2026-12-06T12:00:00Z",
} satisfies TaskEnvelope;

const modelResult = {
  envelopeId,
  outcome: "completed",
  summary: "Reviewed {{INTERNAL_NAME_1}}",
} satisfies ModelVisibleResult;

const displayResult = {
  ...modelResult,
  rawText: "Reviewed example-service",
  restoredFields: ["summary"],
} satisfies LocalDisplayResult;

test("TaskEnvelope accepts minimal, scoped, and redaction-rule tasks", () => {
  assert.ok(validateTaskEnvelope(envelope));
  assert.ok(validateTaskEnvelope({ ...envelope, taskKind: "review", targetPaths: [] }));
  assert.ok(validateTaskEnvelope({
    ...envelope,
    taskKind: "doc",
    contextScope: ["internal_identifiers"],
    redactionRules: ["internal-host"],
  }));
});

test("TaskEnvelope rejects invalid fields and unknown data", () => {
  assert.equal(validateTaskEnvelope({ ...envelope, envelopeId: "not-a-uuid" }), false);
  assert.equal(validateTaskEnvelope({ ...envelope, taskKind: "deploy" }), false);
  assert.equal(validateTaskEnvelope({ ...envelope, createdAt: "yesterday" }), false);
  assert.equal(validateTaskEnvelope({ ...envelope, contextScope: [1] }), false);
  assert.equal(validateTaskEnvelope({ ...envelope, arbitrary: "extra" }), false);
});

test("ModelVisibleResult accepts completed, failed, and aborted outcomes", () => {
  assert.ok(validateModelVisibleResult(modelResult));
  assert.ok(validateModelVisibleResult({
    ...modelResult,
    outcome: "failed",
    errorMessage: "mock failure",
    usage: { inputTokens: 0, outputTokens: 0 },
  }));
  assert.ok(validateModelVisibleResult({ ...modelResult, outcome: "aborted", artifacts: ["draft"] }));
});

test("ModelVisibleResult excludes local fields in the static type and at runtime", () => {
  type LocalOnlyKeys = Exclude<keyof LocalDisplayResult, keyof ModelVisibleResult>;
  const excluded = ["rawText", "restoredFields"] satisfies LocalOnlyKeys[];
  for (const key of excluded) {
    assert.equal(validateModelVisibleResult({ ...modelResult, [key]: displayResult[key] }), false);
  }

  assert.equal(validateModelVisibleResult(displayResult), false);
  assert.equal(validateModelVisibleResult({ ...modelResult, outcome: "ok" }), false);
  assert.equal(validateModelVisibleResult({
    ...modelResult,
    usage: { inputTokens: -1, outputTokens: 4.5 },
  }), false);
});

test("LocalDisplayResult accepts model-only, raw, and restored results", () => {
  assert.ok(validateLocalDisplayResult(modelResult));
  assert.ok(validateLocalDisplayResult({ ...modelResult, rawText: "local" }));
  assert.ok(validateLocalDisplayResult(displayResult));
});

test("LocalDisplayResult rejects bad restored fields and invalid base results", () => {
  assert.equal(validateLocalDisplayResult({ ...displayResult, rawText: 12 }), false);
  assert.equal(validateLocalDisplayResult({ ...displayResult, restoredFields: [12] }), false);
  assert.equal(validateLocalDisplayResult({ ...displayResult, envelopeId: "bad-id" }), false);
});
