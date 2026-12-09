import assert from "node:assert/strict";
import { test } from "node:test";
import { EvidenceStore, type ValidationEvidence, type WorkspaceRevision } from "../../src/planner/evidence.js";

const failure: ValidationEvidence = {
  checkKey: "typecheck",
  targetScope: "feature",
  workspaceRev: 1,
  outcome: "failed",
  summary: "src/feature.ts:12: Type mismatch",
  timestamp: 10,
};

test("keeps a newer revision pass clear after a late older failure", () => {
  let revision = 1;
  const store = new EvidenceStore(() => revision);
  assert.equal(store.record(failure), true);
  assert.equal(store.activeGaps().length, 1);

  revision = 2;
  assert.equal(store.record({
    ...failure, workspaceRev: 2, outcome: "passed", summary: "Typecheck passed", timestamp: 20,
  }), true);
  assert.equal(store.record({ ...failure, timestamp: 30 }), false);
  assert.deepEqual(store.activeGaps(), []);
});

test("lets a newer revision failure replace an older pass", () => {
  let revision = 1;
  const store = new EvidenceStore(() => revision);
  const oldPass = { ...failure, outcome: "passed", summary: "Typecheck passed" } as const;
  assert.equal(store.record(oldPass), true);

  revision = 2;
  assert.equal(store.record({ ...failure, workspaceRev: 2, timestamp: 20 }), true);
  assert.equal(store.record({ ...oldPass, timestamp: 30 }), false);
  const [gap] = store.activeGaps();
  assert.equal(gap.workspaceRev, 2);
  assert.equal(gap.summary, failure.summary);
  assert.equal(gap.timestamp, 20);
});

test("expires every scope when an opaque revision changes", () => {
  let revision: WorkspaceRevision = "z9b8";
  const store = new EvidenceStore(() => revision);
  const oldFailure = { ...failure, workspaceRev: revision };
  assert.equal(store.record(oldFailure), true);
  assert.equal(store.record({ ...oldFailure, targetScope: "another-feature" }), true);
  assert.equal(store.activeGaps().length, 2);

  revision = "a1b2";
  assert.deepEqual(store.activeGaps(), []);
  assert.equal(store.record(oldFailure), false);
  assert.equal(store.record({ ...failure, workspaceRev: revision }), true);
  assert.equal(store.activeGaps()[0].workspaceRev, revision);
});

test("clears a gap only for the revalidated check and target scope", () => {
  const store = new EvidenceStore(() => 1);
  store.record(failure);
  store.record({ ...failure, checkKey: "tests" });
  store.record({ ...failure, targetScope: "other" });

  const originalGap = store.activeGaps()[0];
  store.record({ ...failure, summary: "Updated failure", timestamp: 11 });
  const updatedGap = store.activeGaps()[0];
  assert.equal(updatedGap.gapId, originalGap.gapId);
  assert.equal(updatedGap.summary, "Updated failure");

  store.record({ ...failure, outcome: "passed", summary: "Typecheck passed", timestamp: 12 });
  assert.deepEqual(store.activeGaps().map(({ checkKey, targetScope }) => [checkKey, targetScope]), [
    ["tests", "feature"],
    ["typecheck", "other"],
  ]);
});

test("rejects older dispatches at the same revision and lets passes win ties", () => {
  const store = new EvidenceStore(() => 1);
  store.record(failure);
  assert.equal(store.record({ ...failure, outcome: "passed", timestamp: 20 }), true);
  assert.equal(store.record({ ...failure, timestamp: 19 }), false);
  assert.equal(store.record({ ...failure, timestamp: 20 }), false);
  assert.deepEqual(store.activeGaps(), []);

  assert.equal(store.record({ ...failure, timestamp: 21 }), true);
  assert.equal(store.activeGaps()[0].timestamp, 21);
});
