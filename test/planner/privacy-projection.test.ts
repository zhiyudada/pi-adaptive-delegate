import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PolicyStore } from "../../src/config/policy.js";
import { validateLocalDisplayResult, validateModelVisibleResult, validateTaskEnvelope, type ModelVisibleResult } from "../../src/config/types.js";
import { Projector, type ProjectionInput } from "../../src/planner/projection.js";
import { RestoreEngine } from "../../src/planner/restore.js";
import { createRpcWorkspace } from "../fixtures/rpc-workspace.js";

const internal = "internal_identifiers";
const contract = "contract_material";
const cloud = {
  id: "cloud", provider: "mock-compatible", baseUrl: "https://models.example.test/v1", model: "worker",
  trust_tier: "public", allow_raw_fields: ["public"], allow_masked_fields: [internal, contract],
} as const;
const local = {
  id: "local", provider: "mock-compatible", baseUrl: "http://127.0.0.1:10001/v1", model: "reviewer",
  trust_tier: "local", allow_raw_fields: ["public", internal, contract], allow_masked_fields: [],
} as const;
const unknown = { provider: cloud.provider, baseUrl: cloud.baseUrl, model: "unlisted" };
const envelopeId = "123e4567-e89b-42d3-a456-426614174000";
const host = "internal-host-01.corp";
const materials: ProjectionInput = {
  envelopeId, taskKind: "review", createdAt: "2026-12-07T07:00:00.000Z",
  objective: `Review ${host}.`, acceptanceCriteria: [`Explain the role of ${host}.`],
};

function project(policy: PolicyStore, overrides: Partial<ProjectionInput> = {}, endpoint = cloud) {
  const result = new Projector(policy).project({ ...materials, ...overrides }, ["target_files"], endpoint);
  assert.ok(result.status === "projected");
  return result;
}

function visible(summary: string): ModelVisibleResult {
  return { envelopeId, outcome: "completed", summary, usage: { inputTokens: 10, outputTokens: 3 } };
}

test("loads a valid policy JSON and merges later settings field by field", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const path = join(workspace.dir, "policy.json");
  await writeFile(path, JSON.stringify({
    endpoints: [local, cloud], concurrency: { max_concurrency: 4 }, escalation: { max_escalations_per_task: 0 },
  }), "utf8");
  const policy = await PolicyStore.load(path, {
    concurrency: { max_concurrency: 2, min_net_speedup_ms: 20 },
    escalation: { max_escalations_per_task: 1, max_settle_continuations_per_task: 1 },
  });
  assert.equal(policy.resolveEndpoint(local.provider, local.baseUrl, local.model).id, "local");
  assert.deepEqual(policy.settings, {
    concurrency: { max_concurrency: 4, min_net_speedup_ms: 20 },
    escalation: { max_escalations_per_task: 0, max_settle_continuations_per_task: 1 },
  });
});

test("rejects invalid JSON, missing grants and duplicate policy identities", async (t) => {
  const workspace = await createRpcWorkspace();
  t.after(() => workspace.clean());
  const path = join(workspace.dir, "policy.json");
  await writeFile(path, '{"endpoints":', "utf8");
  await assert.rejects(PolicyStore.load(path), /Invalid policy JSON/);
  const { allow_masked_fields: _omitted, ...incomplete } = cloud;
  assert.throws(() => new PolicyStore({ endpoints: [incomplete] }), /Invalid policy document/);
  assert.throws(() => new PolicyStore({ endpoints: [cloud, { ...cloud, id: "duplicate" }] }), /must be unique/);
  assert.throws(() => new PolicyStore({ endpoints: [cloud, { ...cloud, model: "other" }] }), /must be unique/);
  assert.throws(() => new PolicyStore({
    endpoints: [{ ...cloud, baseUrl: "https://models.example.test/v1?api_key=SYNTH-SECRET-001" }],
  }), /without embedded credentials/);
});

test("matches the exact provider URL and model and gives unknown endpoints only public access", () => {
  const policy = new PolicyStore({ endpoints: [
    cloud, { ...cloud, id: "second-model", model: "trusted-worker", allow_raw_fields: ["public", internal] },
  ] });
  assert.equal(policy.resolveEndpoint(cloud.provider, cloud.baseUrl, cloud.model).id, "cloud");
  const trusted = { ...cloud, model: "trusted-worker" };
  assert.equal(policy.resolveEndpoint(trusted.provider, trusted.baseUrl, trusted.model).id, "second-model");
  assert.ok(policy.canSeeRaw(trusted, internal));
  for (const target of [
    unknown, { ...cloud, baseUrl: cloud.baseUrl + "/" }, { ...cloud, provider: "MOCK-COMPATIBLE" },
  ]) {
    const resolved = policy.resolveEndpoint(target.provider, target.baseUrl, target.model);
    assert.equal(resolved.id, null);
    assert.deepEqual(resolved.allow_raw_fields, ["public"]);
    assert.deepEqual(resolved.allow_masked_fields, []);
    assert.ok(!policy.canSeeRaw(target, internal));
    assert.ok(!policy.canSeeMasked(target, internal));
  }
});

test("strips credential grants even for local endpoints and ignores forged grants", () => {
  const policy = new PolicyStore({ endpoints: [{
    ...local, allow_raw_fields: ["public", "API-Key", "OAuthToken", "dbPassword"],
    allow_masked_fields: ["CLIENT_SECRET", "Private-Key"],
  }] });
  const resolved = policy.resolveEndpoint(local.provider, local.baseUrl, local.model);
  assert.deepEqual(resolved.allow_raw_fields, ["public"]);
  assert.deepEqual(resolved.allow_masked_fields, []);
  assert.deepEqual(policy.report.removedCredentialGrants.map(({ fieldType, grant }) => [fieldType, grant]), [
    ["API-Key", "raw"], ["OAuthToken", "raw"], ["dbPassword", "raw"], ["CLIENT_SECRET", "masked"], ["Private-Key", "masked"],
  ]);
  const forged = { ...local, allow_raw_fields: ["API-Key", internal], allow_masked_fields: ["CLIENT_SECRET"] };
  assert.ok(!policy.canSeeRaw(forged, "API-Key"));
  assert.ok(!policy.canSeeRaw(forged, internal));
  assert.ok(!policy.canSeeMasked(forged, "CLIENT_SECRET"));
});

test("uses the same host placeholder within and across projections without serializing its map", () => {
  const projector = new Projector(new PolicyStore({ endpoints: [cloud] }));
  const first = projector.project({
    ...materials, files: [{ path: "src/fixture.txt", content: `Connection to ${host}` }],
  }, ["target_files"], cloud);
  assert.ok(first.status === "projected");
  assert.ok(validateTaskEnvelope(first.projected));
  assert.equal(first.placeholderMap.size, 1);
  assert.equal(first.placeholderMap.get("{{INTERNAL_HOST_1}}")?.original, host);
  assert.ok(first.projected.objective.includes("Connection to {{INTERNAL_HOST_1}}"));
  assert.deepEqual(first.projected.acceptanceCriteria, ["Explain the role of {{INTERNAL_HOST_1}}."]);
  const serialized = JSON.stringify(first.projected);
  assert.ok(!serialized.includes(host));
  assert.ok(!serialized.includes("placeholderMap"));
  assert.ok(!serialized.includes("requires_raw"));

  const second = projector.project({
    ...materials, objective: `Review internal-host-02.corp and ${host}.`,
  }, [], cloud);
  assert.ok(second.status === "projected");
  assert.equal(second.projected.objective, "Review {{INTERNAL_HOST_2}} and {{INTERNAL_HOST_1}}.");
  assert.equal(second.placeholderMap.get("{{INTERNAL_HOST_1}}")?.original, host);
});

test("removes labeled and known credentials before allocating any placeholders", () => {
  const policy = new PolicyStore({ endpoints: [cloud] });
  const projected = project(policy, {
    objective: `Review ${host}; repeat hidden-alias and direct-alias; api_key="multi word credential"; SYNTH-SECRET-001`,
    credentials: { password: "direct-alias" },
    internalIdentifiers: [{ value: "direct-alias" }],
    files: [
      { path: "docs/public.md", content: "Repeated multi word credential; Authorization: Bearer bearer-value\ndbPassword: unquoted words for removal" },
      { path: "private/local.txt", scope: "private_notes", content: "client_secret=hidden-alias" },
      { path: "config/fixture.txt", fieldType: "accessToken", content: "labeled-file-value" },
    ],
    acceptanceCriteria: ["Exclude bearer-value, labeled-file-value and unquoted words for removal"],
  });
  const serialized = JSON.stringify(projected.projected);
  for (const value of [
    "SYNTH-SECRET-001", "hidden-alias", "direct-alias", "multi word credential", "bearer-value", "labeled-file-value",
    "unquoted words for removal",
  ]) assert.ok(!serialized.includes(value));
  assert.deepEqual([...projected.placeholderMap.values()].map(({ original }) => original), [host]);
  assert.deepEqual(projected.projected.targetPaths, ["docs/public.md"]);
  assert.equal(projected.report.scopeRemoved, 1);
  assert.ok(projected.report.credentialsRemoved >= 7);
  assert.deepEqual(projected.report.notices, ["credential removed"]);
});

test("unknown endpoints receive public scoped material without raw identifiers or placeholders", () => {
  const result = new Projector(new PolicyStore({ endpoints: [cloud] })).project({
    ...materials,
    internalIdentifiers: [{ value: "Synthetic Customer" }],
    files: [
      { path: "docs/interface.md", scope: "public_interfaces", content: `public shape with ${host} and Synthetic Customer` },
      { path: "notes/history.md", scope: "workspace_history", content: "unrelated material" },
      { path: "docs/internal.md", scope: "public_interfaces", fieldType: contract, content: "restricted snapshot" },
    ],
  }, ["public_interfaces"], unknown);
  assert.ok(result.status === "projected");
  const text = JSON.stringify(result.projected);
  assert.ok(text.includes("public shape"));
  for (const absent of [host, "Synthetic Customer", "unrelated", "restricted", "{{INTERNAL_"]) assert.ok(!text.includes(absent));
  assert.deepEqual(result.projected.contextScope, ["public_interfaces"]);
  assert.deepEqual(result.projected.targetPaths, ["docs/interface.md"]);
  assert.equal(result.report.scopeRemoved, 1);
  assert.equal(result.placeholderMap.size, 0);
});

test("restores authorized model text and keeps local fields outside ModelVisibleResult", () => {
  const policy = new PolicyStore({ endpoints: [local, cloud] });
  const first = project(policy);
  const token = [...first.placeholderMap.keys()][0];
  const result = new RestoreEngine(policy).restore({ ...visible(`Reviewed ${token}`), artifacts: [`ref/${token}`] }, first.placeholderMap, local);
  assert.equal(result.integrity, "ok");
  assert.equal(result.modelVisible.summary, `Reviewed ${host}`);
  assert.deepEqual(result.modelVisible.artifacts, [`ref/${host}`]);
  assert.ok(validateModelVisibleResult(result.modelVisible));
  assert.deepEqual(result.localDisplay.restoredFields, ["summary", "artifacts[0]"]);
  assert.equal(result.localDisplay.rawText, `Reviewed ${host}`);
  assert.ok(validateLocalDisplayResult(result.localDisplay));
  assert.equal(validateModelVisibleResult(result.localDisplay), false);
});

test("retains placeholders for unapproved main endpoints and restores only the local display", () => {
  const policy = new PolicyStore({ endpoints: [local, cloud] });
  const first = project(policy);
  const marker = [...first.placeholderMap.keys()][0];
  const input = visible(`Reviewed ${marker}`);
  for (const endpoint of [cloud, unknown]) {
    const result = new RestoreEngine(policy).restore(input, first.placeholderMap, endpoint);
    assert.equal(result.integrity, "ok");
    assert.deepEqual(result.modelVisible, input);
    assert.equal(result.localDisplay.summary, `Reviewed ${host}`);
    assert.ok(!JSON.stringify(result.modelVisible).includes(host));
  }
});

test("reports missing or rewritten placeholders and avoids expanding a compromised result", () => {
  const policy = new PolicyStore({ endpoints: [local, cloud] });
  const first = project(policy, { objective: `Review ${host} and internal-host-02.corp.` });
  const [one, two] = [...first.placeholderMap.keys()];
  const engine = new RestoreEngine(policy);
  const result = engine.restore(visible(`Keep ${one}; changed to ${two.toLowerCase()}`), first.placeholderMap, local);
  assert.equal(result.integrity, "violated");
  assert.deepEqual(result.rewrittenItems, [
    { kind: "missing", token: two }, { kind: "rewritten", token: two.toLowerCase() },
  ]);
  assert.ok(result.localDisplay.summary.includes(one));
  assert.ok(!result.localDisplay.summary.includes(host));
  const missing = engine.restore(visible("The result replaced both with arbitrary text."), first.placeholderMap, cloud);
  assert.equal(missing.integrity, "violated");
  assert.deepEqual(missing.rewrittenItems, [{ kind: "missing", token: one }, { kind: "missing", token: two }]);
});

test("remasks a raw child echo before an unapproved main result and removes unseen internal hosts", () => {
  const policy = new PolicyStore({ endpoints: [local, cloud] });
  const first = new Projector(policy).project(materials, [], local);
  assert.ok(first.status === "projected");
  assert.ok(first.projected.objective.includes(host));
  const marker = [...first.placeholderMap.keys()][0];
  assert.equal(first.placeholderMap.get(marker)?.expected, false);
  const response = new RestoreEngine(policy).restore({
    ...visible(`Review ${host} and untracked-host.corp.`),
    artifacts: [`notes for ${host}`],
  }, first.placeholderMap, cloud);
  assert.equal(response.integrity, "ok");
  assert.ok(response.modelVisible.summary.includes(marker));
  assert.ok(!JSON.stringify(response.modelVisible).includes(".corp"));
  assert.ok(response.localDisplay.summary.includes(host));
  const unrecognized = new RestoreEngine(policy).restore(visible(`Review ${host}.`), first.placeholderMap, unknown);
  assert.equal(unrecognized.modelVisible.summary, "Review .");
  assert.ok(unrecognized.localDisplay.summary.includes(host));
});

test("withholds excerpts on an opaque raw downgrade with no full-document grant", () => {
  const blocked = { ...cloud, id: "blocked", model: "blocked", allow_raw_fields: [] };
  const policy = new PolicyStore({
    endpoints: [local, { ...cloud, allow_masked_fields: [internal] }, blocked],
  });
  const first = new Projector(policy).project({
    ...materials, files: [{ path: "contract.txt", content: "Distinct marker followed by more details.", fieldType: contract }],
  }, ["target_files"], local);
  assert.ok(first.status === "projected");
  const response = new RestoreEngine(policy).restore(visible("Distinct marker."), first.placeholderMap, cloud);
  assert.equal(response.modelVisible.outcome, "failed");
  assert.ok(!JSON.stringify(response.modelVisible).includes("Distinct marker"));
  assert.equal(response.localDisplay.summary, "Distinct marker.");
  const noPublicGrant = new RestoreEngine(policy).restore(visible("No public grant."), new Map(), blocked);
  assert.equal(noPublicGrant.modelVisible.outcome, "failed");
  assert.ok(!noPublicGrant.modelVisible.summary.includes("No public grant."));
});

test("applies identifier grants inside a document when only the document grant is raw", () => {
  const documentMain = { ...cloud, allow_raw_fields: ["public", contract], allow_masked_fields: [internal] };
  const sub = { ...cloud, id: "mask-only", model: "masked", allow_masked_fields: [internal, contract] };
  const policy = new PolicyStore({ endpoints: [documentMain, sub] });
  const first = new Projector(policy).project({
    ...materials, objective: "Review the document.", acceptanceCriteria: [],
    files: [{ path: "contract.txt", content: `Contains ${host} and Synthetic Customer.`, fieldType: contract }],
    internalIdentifiers: [{ value: "Synthetic Customer" }],
  }, ["target_files"], sub);
  assert.ok(first.status === "projected");
  const emitted = [...first.placeholderMap].filter(([, value]) => value.expected).map(([marker]) => marker);
  const restored = new RestoreEngine(policy).restore(visible(emitted.join(" ")), first.placeholderMap, documentMain);
  assert.equal(restored.integrity, "ok");
  assert.ok(restored.modelVisible.summary.includes("Contains"));
  assert.ok(!restored.modelVisible.summary.includes(host));
  assert.ok(!restored.modelVisible.summary.includes("Synthetic Customer"));
  assert.ok(restored.localDisplay.summary.includes(host));

  const rawDoc = new Projector(policy).project({
    ...materials, files: [{ path: "contract.txt", content: `Contains ${host}.`, fieldType: contract }],
  }, ["target_files"], documentMain);
  assert.ok(rawDoc.status === "projected");
  assert.ok(!JSON.stringify(rawDoc.projected).includes(host));
});

test("rejects malformed outbound shapes and scrubs recognizable credentials from results", () => {
  const policy = new PolicyStore({ endpoints: [local, cloud] });
  const first = project(policy);
  const marker = [...first.placeholderMap.keys()][0];
  const engine = new RestoreEngine(policy);
  const response = engine.restore(visible(`Use ${marker}; password=SYNTH-SECRET-001`), first.placeholderMap, local);
  assert.ok(!JSON.stringify(response).includes("SYNTH-SECRET-001"));
  const forged = { ...visible("Bad shape"), restoredFields: ["summary"], rawText: "local text" };
  assert.equal(validateModelVisibleResult(forged), false);
  assert.throws(() => engine.restore(forged, first.placeholderMap, cloud), /Invalid ModelVisibleResult/);
  assert.throws(() => engine.restore(visible(marker), new Map([[
    marker, { original: "synthetic-value", fieldType: "api_key", opaque: false, expected: true },
  ]]), local), /Invalid local placeholder mapping/);
});

test("requests reroute to an endpoint with every required original field, preferring local", () => {
  const publicApproved = { ...local, id: "approved-public", model: "trusted-cloud", trust_tier: "public" };
  const partlyApproved = { ...local, id: "partial-local", model: "partial", allow_raw_fields: ["public", internal] };
  const policy = new PolicyStore({ endpoints: [cloud, publicApproved, partlyApproved, local] });
  const input = { ...materials, requires_raw: [internal, contract] };
  const routed = new RestoreEngine(policy).route(input, cloud);
  assert.ok(routed.status === "reroute_required");
  assert.equal(routed.suggestedEndpoint.id, "local");
  assert.deepEqual(routed.missingFields, [internal, contract]);
  assert.deepEqual(new Projector(policy).project(input, [], cloud), routed);
  assert.deepEqual(new RestoreEngine(policy).route(input, local), { status: "allowed" });
});

test("finalizes without a payload when required raw fields lack a fully authorized endpoint", () => {
  const policy = new PolicyStore({ endpoints: [cloud, local] });
  for (const field of ["unconfigured_material", "API_KEY"]) {
    const result = new Projector(policy).project({ ...materials, requires_raw: [field] }, ["target_files"], unknown);
    assert.deepEqual(result, { status: "finalize_report", missingFields: [field] });
    assert.ok(!("projected" in result));
  }
});
