import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFault } from "../../src/planner/faults.js";

const diagnostic = "src/widget.ts(12,5): error TS2322: Type mismatch";
const powershell = { toolName: "powershell", isError: true };
const bash = { toolName: "bash", isError: false };

test("classifies a locatable nonzero shell validation as a capability gap", () => {
  assert.equal(classifyFault({
    ...powershell, structuredContent: { exit_code: 1, output: diagnostic },
  }), "capability_gap");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 1, output: "\u001b[31mnot ok 1 - checks the public shape\u001b[0m" },
  }), "capability_gap");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 1, output: "FAILED tests/test_widget.py::test_shape" },
  }), "capability_gap");
});

test("classifies a structured timeout before its partial diagnostics", () => {
  assert.equal(classifyFault({
    ...powershell, structuredContent: { exit_code: 1, timedOut: true, output: diagnostic },
  }), "infra_fault");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 124, output: `${diagnostic}\nCommand timed out after 5 seconds` },
  }), "infra_fault");
});

test("classifies rate limiting without confusing it with diagnostic numbers", () => {
  assert.equal(classifyFault({
    ...powershell, structuredContent: { error: { statusCode: 429, message: "Request limited" } },
  }), "infra_fault");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 1, output: "HTTP/1.1 429 Too Many Requests" },
  }), "infra_fault");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 1, output: "src/widget.ts:429:1: validation failed" },
  }), "capability_gap");
});

test("classifies an unavailable command or missing environment as infrastructure", () => {
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 127, output: `${diagnostic}\nbash: tsc: command not found` },
  }), "infra_fault");
  assert.equal(classifyFault({
    ...powershell, structuredContent: { exit_code: 1, output: "The term 'tsc' is not recognized as the name of a cmdlet" },
  }), "infra_fault");
  assert.equal(classifyFault({
    ...powershell, structuredContent: { exit_code: 1, error: { code: "ENOENT" } },
  }), "infra_fault");
});

test("treats missing, unsupported or unlocated validation output as unknown", () => {
  assert.equal(classifyFault(powershell), "unknown");
  assert.equal(classifyFault({ ...powershell, structuredContent: "Command error" }), "unknown");
  assert.equal(classifyFault({
    ...powershell, structuredContent: { exit_code: 1, output: "one check failed" },
  }), "unknown");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: "1", output: diagnostic },
  }), "unknown");
  assert.equal(classifyFault({
    ...bash, structuredContent: { exit_code: 0, output: diagnostic },
  }), "unknown");
  assert.equal(classifyFault({
    ...powershell, toolName: "read", structuredContent: { exit_code: 1, output: diagnostic },
  }), "unknown");
});
