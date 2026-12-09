import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ValidationObservation } from "../src/config/extension-options.js";
import { validateModelVisibleResult, validateTaskEnvelope } from "../src/config/types.js";
import { createAdaptiveDelegate } from "../src/index.js";
import type { DecisionMetric } from "../src/runtime/metrics-store.js";
import { PiRpcProcess, type PiRpcEvent } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace, writeMockModel } from "./fixtures/rpc-workspace.js";
import { MOCK_MODEL, startOpenAIMock, type MockCompletionStep } from "./mock/openai-mock.js";

const e2e = { skip: process.env.PI_RPC_E2E !== "1" && "set PI_RPC_E2E=1 to run Pi RPC", timeout: 75_000 };
const extensionPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const replayExtensionPath = fileURLToPath(new URL("./fixtures/late-validation-extension.ts", import.meta.url));
const specialistReply = "Change the fixture to its expected value.";
const provider = "w05-main";
const subProvider = "w05-specialist";
const shell = process.platform === "win32" ? "powershell" : "bash";
const failure = "src/sample.ts:1:1: expected numeric fixture";
const fixedSample = "export const sample = 1;\n";
const command = shell === "powershell"
  ? `if ((Get-Content -Raw './src/sample.ts').Trim() -eq 'export const sample = 1;') { Write-Output 'validation passed'; exit 0 }; Write-Output '${failure}'; exit 1`
  : `if grep -qx 'export const sample = 1;' src/sample.ts; then printf '%s\\n' 'validation passed'; exit 0; fi; printf '%s\\n' '${failure}'; exit 1`;

async function writeBrokenSample(dir: string) {
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src", "sample.ts"), 'export const sample = "bad";\n', "utf8");
}

async function setup(
  t: TestContext, script: readonly MockCompletionStep[], tools: readonly string[],
  scenario: { replayOldEvidence?: boolean; maxRetries?: number; projectedSubReply?: string; rawAccess?: "reroute" | "denied" } = {},
) {
  const workspace = await createRpcWorkspace();
  let main: Awaited<ReturnType<typeof startOpenAIMock>> | undefined;
  let sub: typeof main;
  let local: typeof main;
  let rpc: PiRpcProcess | undefined;
  const events: PiRpcEvent[] = [];
  const saved = new Map<string, string | undefined>();
  t.after(async () => {
    try {
      await rpc?.dispose();
    } finally {
      if (rpc?.stderr) t.diagnostic(rpc.stderr);
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      try {
        await Promise.all([main?.close(), sub?.close(), local?.close()]);
      } finally {
        await workspace.clean();
      }
    }
  });
  main = await startOpenAIMock(0, { script });
  sub = await startOpenAIMock(0, { script: [{ text: scenario.projectedSubReply ?? specialistReply }] });
  const children = join(workspace.dir, "children");
  const metricsPath = join(workspace.dir, "decisions.jsonl");
  const evidencePath = join(workspace.dir, "evidence.jsonl");
  const env: Record<string, string> = {
    PI_ADAPTIVE_MOCK_BASE_URL: sub.baseUrl,
    PI_ADAPTIVE_SUB_PROVIDER: subProvider,
    PI_ADAPTIVE_SUB_MODEL: MOCK_MODEL,
    PI_ADAPTIVE_AGENT_DIR_ROOT: children,
    PI_ADAPTIVE_SUB_TOOLS: "none",
    PI_ADAPTIVE_MAX_ESCALATIONS: "1",
    PI_ADAPTIVE_MAX_SETTLE_CONTINUATIONS: "1",
    PI_ADAPTIVE_METRICS_PATH: metricsPath,
  };
  if (scenario.replayOldEvidence) env.PI_W06_EVIDENCE_TRACE = evidencePath;
  if (scenario.projectedSubReply || scenario.rawAccess) {
    const policyPath = join(workspace.dir, "policy.json");
    const agentsDir = join(workspace.dir, "audit-roles");
    const endpoints = [{
      id: "masked-specialist", provider: subProvider, baseUrl: sub.baseUrl, model: MOCK_MODEL,
      trust_tier: "public", allow_raw_fields: ["public"], allow_masked_fields: ["internal_identifiers"],
    }, {
      id: "masked-main", provider, baseUrl: main.baseUrl, model: MOCK_MODEL,
      trust_tier: "public", allow_raw_fields: ["public"], allow_masked_fields: ["internal_identifiers"],
    }];
    if (scenario.rawAccess === "reroute") {
      local = await startOpenAIMock(0, { script: [{ text: `Use the expected value for ${privateHost}.` }] });
      endpoints.push({
        id: "authorized-local", provider: "w12-local", baseUrl: local.baseUrl, model: MOCK_MODEL,
        trust_tier: "local", allow_raw_fields: ["public", "internal_identifiers"], allow_masked_fields: [],
      });
    }
    await writeFile(policyPath, JSON.stringify({ endpoints }), "utf8");
    await mkdir(agentsDir);
    await writeFile(join(agentsDir, "masked-reviewer.md"), [
      "---", "name: masked-reviewer", "description: Review the selected synthetic fixture",
      "capabilities: [review]", "tools: none", "context_scope: [target_files]",
      "preferred_model_tier: balanced", "---", excludedRoleMarker, "",
    ].join("\n"), "utf8");
    env.PI_ADAPTIVE_POLICY_PATH = policyPath;
    env.PI_ADAPTIVE_AGENTS_DIR = agentsDir;
    env.PI_ADAPTIVE_ROLE = "masked-reviewer";
  }
  if (scenario.rawAccess) env.PI_ADAPTIVE_REQUIRES_RAW_FIELDS = "internal_identifiers";
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  await writeMockModel(workspace.agentDir, provider, main.baseUrl);
  if (scenario.maxRetries !== undefined) {
    await writeFile(join(workspace.agentDir, "settings.json"), JSON.stringify({
      retry: { enabled: true, maxRetries: scenario.maxRetries, baseDelayMs: 100, provider: { maxRetries: 0 } },
    }), "utf8");
  }
  rpc = new PiRpcProcess({
    agentDir: workspace.agentDir, cwd: workspace.dir, provider, model: MOCK_MODEL,
    extensionPaths: [scenario.replayOldEvidence ? replayExtensionPath : extensionPath],
    envAllowlist: Object.keys(env), tools, requestTimeoutMs: 20_000, shutdownGraceMs: 5_000,
    onEvent: (event) => events.push(event),
  });
  return { main, sub, local, rpc, workspace, children, events, metricsPath, evidencePath };
}

function completionBodies(mock: Awaited<ReturnType<typeof startOpenAIMock>>) {
  return mock.requests.filter(({ method, url }) => method === "POST" && url === "/v1/chat/completions")
    .map(({ body }) => JSON.parse(body));
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  assert.ok(Array.isArray(content));
  return content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

async function readJsonLines<T>(path: string): Promise<T[]> {
  const raw = await readFile(path, "utf8");
  assert.ok(raw.endsWith("\n"));
  return raw.trimEnd().split("\n").map((line) => JSON.parse(line));
}

async function readDecisions(path: string): Promise<DecisionMetric[]> {
  const rows = await readJsonLines<DecisionMetric>(path);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ["budgetSnapshot", "decision", "disposition", "gapIds", "taskGeneration", "timestamp"]);
    assert.equal(new Date(row.timestamp).toISOString(), row.timestamp);
    assert.equal(row.taskGeneration, 1);
    assert.ok(row.gapIds.every((id) => /^[0-9a-f]{64}$/.test(id)));
  }
  return rows;
}

function shellResults(events: PiRpcEvent[]) {
  return events.filter((event) => event.type === "tool_execution_end" && event.toolName === shell);
}

function exitCodes(events: PiRpcEvent[]) {
  return shellResults(events).map(({ result }) =>
    (result as { structuredContent?: { exit_code: number } }).structuredContent?.exit_code);
}

async function assertSerial(
  { main, sub, rpc }: Awaited<ReturnType<typeof setup>>, expectedRequests: number, rows: readonly DecisionMetric[],
) {
  assert.equal(completionBodies(main).length, expectedRequests);
  assert.equal(completionBodies(sub).length, 0);
  const entries = await rpc.getEntries() as Array<{ type: string }>;
  assert.equal(entries.some(({ type }) => type === "custom_message"), false);
  for (const row of rows) {
    assert.equal(row.budgetSnapshot.escalation.used, 0);
    assert.equal(row.budgetSnapshot.settle_continuation.used, 0);
    assert.deepEqual(row.gapIds, []);
  }
  assert.equal((await rpc.dispose()).exitCode, 0);
}

test("stage 2 scene 1: a simple task finishes without delegation or extra model rounds", e2e, async (t) => {
  const script = [{ text: "Simple task completed directly." }];
  const host = await setup(t, script, [shell, "delegate"]);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Answer the simple synthetic task.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, script[0].text);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [["kept_serial", "no_active_gap"]]);
  await assertSerial(host, script.length, rows);
  t.diagnostic(JSON.stringify({ scenario: "simple", decisions: rows }));
});

test("stage 2 scene 2: an edit expires evidence, passing recheck clears it and late failure is discarded", e2e, async (t) => {
  const finalText = "The edited sample passed validation.";
  const script = [
    { toolCalls: [{ id: "call_fail", name: shell, arguments: { command } }] },
    { toolCalls: [{ id: "call_old", name: shell, arguments: { command } }] },
    { toolCalls: [{ id: "call_edit", name: "write", arguments: { path: "src/sample.ts", content: fixedSample } }] },
    { toolCalls: [{ id: "call_pass", name: shell, arguments: { command } }] },
    { text: finalText },
  ];
  const host = await setup(t, script, [shell, "write", "delegate"], { replayOldEvidence: true });
  await writeBrokenSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Validate and repair the editable synthetic sample.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, finalText);
  assert.deepEqual(exitCodes(host.events), [1, 1, 0]);
  const trace = await readJsonLines<ValidationObservation>(host.evidencePath);
  assert.equal(trace[0].activeGapIds.length, 1);
  assert.deepEqual(trace.map(({ toolCallId, kind, workspaceRev, evidenceRev, accepted, activeGapIds }) =>
    [toolCallId, kind, workspaceRev, evidenceRev, accepted, activeGapIds.length]), [
    ["call_fail", "failed", 0, 0, true, 1],
    ["call_edit", "revision", 1, undefined, undefined, 0],
    ["call_pass", "passed", 1, 1, true, 0],
    ["call_old", "failed", 1, 0, false, 0],
  ]);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [
    ["discard_late", "stale_evidence"], ["kept_serial", "revalidation_passed"],
  ]);
  await assertSerial(host, script.length, rows);
  t.diagnostic(JSON.stringify({ scenario: "revision", decisions: rows }));
});

test("stage 2 scene 3: persistent failure escalates once, continues once and settles after exit 0", e2e, async (t) => {
  const validation = { command };
  const finalText = "The sample is fixed and validation passed.";
  const { main, sub, rpc, workspace, children, events, metricsPath } = await setup(t, [
    { toolCalls: [{ id: "call_validate_before", name: shell, arguments: validation }] },
    { text: "Initial validation failed." },
    { toolCalls: [{ id: "call_still_fails", name: shell, arguments: validation }] },
    { toolCalls: [{ id: "call_fix", name: "write", arguments: { path: "src/sample.ts", content: fixedSample } }] },
    { toolCalls: [{ id: "call_validate_after", name: shell, arguments: validation }] },
    { text: finalText },
  ], [shell, "write", "delegate"]);
  await writeBrokenSample(workspace.dir);
  await rpc.start({ readyTimeoutMs: 25_000 });
  const result = await rpc.runPrompt("Check the synthetic sample and fix its validation failure.", { settleTimeoutMs: 55_000 });
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, finalText);

  const mainBodies = completionBodies(main);
  const subBodies = completionBodies(sub);
  assert.equal(mainBodies.length, 6);
  assert.ok(mainBodies[0].tools.some((tool: { function: { name: string } }) => tool.function.name === "delegate"));
  assert.equal(subBodies.length, 1);
  assert.equal(subBodies[0].tools, undefined);
  const childUser = subBodies[0].messages.find((message: { role: string }) => message.role === "user");
  const envelope: unknown = JSON.parse(messageText(childUser.content).split("\n").at(-1)!);
  assert.ok(validateTaskEnvelope(envelope));
  assert.ok(envelope.objective.startsWith(failure + "\n\n"));
  assert.ok(envelope.objective.includes('export const sample = \\"bad\\";'));
  assert.deepEqual(envelope.targetPaths, ["src/sample.ts"]);
  assert.match(messageText(mainBodies[1].messages.find((message: { tool_call_id?: string }) =>
    message.tool_call_id === "call_validate_before").content), /expected numeric fixture/);
  assert.equal(mainBodies[2].messages.filter((message: { content?: unknown }) =>
    JSON.stringify(message.content ?? "").includes(specialistReply)).length, 1);
  assert.match(messageText(mainBodies[3].messages.find((message: { tool_call_id?: string }) =>
    message.tool_call_id === "call_still_fails").content), /expected numeric fixture/);
  assert.match(messageText(mainBodies[5].messages.find((message: { tool_call_id?: string }) =>
    message.tool_call_id === "call_validate_after").content), /validation passed/);
  assert.deepEqual(exitCodes(events), [1, 1, 0]);
  const passedIndex = events.indexOf(shellResults(events)[2]);
  const finalTextIndex = events.findIndex((event) => event.type === "message_end" &&
    JSON.stringify(event.message ?? "").includes(finalText));
  const settlements = events.filter((event) => event.type === "agent_settled");
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].aborted, false);
  assert.ok(passedIndex >= 0 && passedIndex < finalTextIndex && finalTextIndex < events.indexOf(settlements[0]));

  const entries = await rpc.getEntries() as Array<{ type: string; customType?: string; details?: unknown }>;
  const continuations = entries.filter((entry) =>
    entry.type === "custom_message" && entry.customType === "adaptive-delegate-result",
  );
  assert.equal(continuations.length, 1);
  assert.deepEqual(continuations[0].details, {
    budget: {
      escalation: { limit: 1, used: 1, pending: 0, remaining: 0 },
      settle_continuation: { limit: 1, used: 1, pending: 0, remaining: 0 },
    },
  });
  const rows = await readDecisions(metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [
    ["escalated", "continued"], ["kept_serial", "revalidation_passed"],
  ]);
  assert.equal(rows[0].gapIds.length, 1);
  assert.deepEqual(rows[1].gapIds, []);
  for (const row of rows) {
    assert.deepEqual(row.budgetSnapshot, (continuations[0].details as { budget: unknown }).budget);
  }
  assert.deepEqual(await readdir(children), []);
  assert.equal((await rpc.dispose()).exitCode, 0);
  t.diagnostic(JSON.stringify({ scenario: "escalation", decisions: rows }));
});

const privateHost = "internal-host-01.corp";
const privateMarker = "{{INTERNAL_HOST_1}}";
const credential = "SYNTH-SECRET-001";
const publicMarker = "PUBLIC-SNAPSHOT-001";
const unselectedMarker = "UNSELECTED-SNAPSHOT-001";
const parentOnlyMarker = "PARENT-HISTORY-ONLY-001";
const excludedRoleMarker = "ROLE-BODY-ONLY-001";
const projectedReply = `Use the expected value for ${privateMarker}.`;

async function writePrivateSample(dir: string) {
  await Promise.all([mkdir(join(dir, "src")), mkdir(join(dir, "private"))]);
  await Promise.all([
    writeFile(join(dir, "src", "sample.ts"),
      `export const sample = "bad";\n// ${publicMarker}\n// ${privateHost}\n// api_key=${credential}\n`, "utf8"),
    writeFile(join(dir, "private", "history.md"), unselectedMarker + "\n", "utf8"),
  ]);
}

type PrivacyHost = Awaited<ReturnType<typeof setup>>;

async function capturePrivacyAudit(scenario: string, host: PrivacyHost) {
  if (process.env.PI_ADAPTIVE_CAPTURE_PRIVACY_AUDIT !== "1") return;
  const evalDir = new URL("../eval/", import.meta.url);
  await mkdir(evalDir, { recursive: true });
  // Capture verbatim synthetic Mock bodies, never transport headers or credentials.
  const row = {
    scenario,
    mainRequests: host.main.requests,
    subRequests: host.sub.requests,
    authorizedLocalRequests: host.local?.requests ?? [],
    decisionLog: await readFile(host.metricsPath, "utf8"),
    localUi: host.events.filter((event) => event.type === "extension_ui_request" &&
      (event.method === "notify" || event.method === "setStatus")),
  };
  await appendFile(new URL("phase4-acceptance.jsonl", evalDir), JSON.stringify(row) + "\n", "utf8");
}

function assertNoRawTraffic(requests: readonly { body: string }[]) {
  for (const { body } of requests) {
    assert.ok(!body.includes(privateHost));
    assert.ok(!body.includes(credential));
  }
}

function assertMaskedChild(mock: Awaited<ReturnType<typeof startOpenAIMock>>) {
  assert.equal(mock.requests.length, 1);
  assertNoRawTraffic(mock.requests);
  const { body } = mock.requests[0];
  for (const excluded of [unselectedMarker, "private/history.md", parentOnlyMarker, excludedRoleMarker]) {
    assert.ok(!body.includes(excluded));
  }
  const request = completionBodies(mock)[0];
  assert.ok(!Object.hasOwn(request, "tools"));
  if (Object.hasOwn(request, "tool_choice")) assert.equal(request.tool_choice, "none");
  assert.deepEqual(request.messages.map(({ role }: { role: string }) => role), ["system", "user"]);
  const envelope: unknown = JSON.parse(messageText(request.messages[1].content).split("\n").at(-1)!);
  assert.ok(validateTaskEnvelope(envelope));
  assert.deepEqual(Object.keys(envelope).sort(),
    ["acceptanceCriteria", "contextScope", "createdAt", "envelopeId", "objective", "targetPaths", "taskKind"]);
  assert.deepEqual(envelope.contextScope, ["target_files"]);
  assert.deepEqual(envelope.targetPaths, ["src/sample.ts"]);
  assert.ok(envelope.objective.startsWith(failure + "\n\n"));
  const [, json, unexpected] = envelope.objective.split("\n\nSelected file snapshots:\n");
  assert.equal(unexpected, undefined);
  const snapshots = JSON.parse(json) as { path: string; content: string }[];
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].path, "src/sample.ts");
  assert.ok(snapshots[0].content.includes(publicMarker));
  assert.ok(snapshots[0].content.includes(privateMarker));
  assert.ok(!snapshots[0].content.includes("api_key"));
  return envelope;
}

function assertMaskedContinuation(host: PrivacyHost) {
  assertNoRawTraffic(host.main.requests);
  const parent = completionBodies(host.main);
  assert.equal(parent.length, 5);
  const continuation = parent[2].messages.find((message: { content?: unknown }) =>
    JSON.stringify(message.content ?? "").includes(projectedReply));
  assert.ok(continuation);
  assert.equal(continuation.role, "user");
  const result: unknown = JSON.parse(messageText(continuation.content).split("\n").at(-1)!);
  assert.ok(validateModelVisibleResult(result));
  assert.equal(result.summary, projectedReply);
  assert.ok(!("restoredFields" in result || "rawText" in result));
}

function assertLocalRestored(host: PrivacyHost) {
  const local = host.events.find((event) => event.type === "extension_ui_request" &&
    event.method === "setStatus" && event.statusKey === "adaptive-delegate-local" && typeof event.statusText === "string");
  assert.equal(local?.statusText, `Use the expected value for ${privateHost}.`);
}

test("projected escalation sends only placeholders and restores the real host only in local UI", e2e, async (t) => {
  const validation = { command };
  const finalText = "The sanitized task is fixed and validation passed.";
  const host = await setup(t, [
    { toolCalls: [{ id: "call_private_fail", name: shell, arguments: validation }] },
    { text: "Initial check failed." },
    { toolCalls: [{ id: "call_private_fix", name: "write", arguments: { path: "src/sample.ts", content: fixedSample } }] },
    { toolCalls: [{ id: "call_private_pass", name: shell, arguments: validation }] },
    { text: finalText },
  ], [shell, "write", "delegate"], { projectedSubReply: projectedReply });
  await writePrivateSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const final = await host.rpc.runPrompt(`Validate and fix the synthetic sample. ${parentOnlyMarker}`);
  assert.ok(final.settled && final.outcome === "completed");
  assert.equal(final.assistantText, finalText);
  assert.deepEqual(exitCodes(host.events), [1, 0]);
  assertMaskedChild(host.sub);
  assert.ok(host.main.requests[0].body.includes(parentOnlyMarker));
  assertMaskedContinuation(host);
  assertLocalRestored(host);
  const log = await readFile(host.metricsPath, "utf8");
  assert.ok(!log.includes(privateHost) && !log.includes(credential));
  assert.deepEqual(await readdir(host.children), []);
  assert.equal((await host.rpc.dispose()).exitCode, 0);
  await capturePrivacyAudit("masked-escalation", host);
});

test("real slash command dry-run previews escalation without opening a child session", e2e, async (t) => {
  const finalText = "Recorded the failed check without dispatching.";
  const host = await setup(t, [
    { toolCalls: [{ id: "call_preview_fail", name: shell, arguments: { command } }] },
    { text: finalText },
    { toolCalls: [{ id: "call_preview_local_fix", name: "write", arguments: { path: "src/sample.ts", content: fixedSample } }] },
    { toolCalls: [{ id: "call_preview_local_check", name: shell, arguments: { command } }] },
    { text: "Main Pi verified its local correction." },
  ], [shell, "write", "delegate"], { projectedSubReply: projectedReply });
  await writePrivateSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const change = await host.rpc.runPrompt("/delegate mode dry-run");
  assert.equal(change.disposition, "handled");
  const final = await host.rpc.runPrompt("Check the synthetic sample.");
  assert.ok(final.settled && final.outcome === "completed");
  assert.equal(final.assistantText, finalText);
  assert.deepEqual(exitCodes(host.events), [1]);
  const notices = host.events.filter((event) => event.type === "extension_ui_request" &&
    event.method === "notify" && typeof event.message === "string").map(({ message }) => String(message));
  const preview = notices.find((message) => message.includes('"decision":"dry_run"'));
  assert.ok(preview);
  assert.ok(preview.includes(privateMarker));
  assert.ok(!preview.includes(privateHost) && !preview.includes(credential));
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition, budgetSnapshot }) => [
    decision, disposition, budgetSnapshot.escalation.used, budgetSnapshot.settle_continuation.used,
  ]), [["dry_run", "projection_preview", 0, 0]]);
  await assert.rejects(stat(host.children), { code: "ENOENT" });
  const entries = await host.rpc.getEntries() as Array<{ type: string }>;
  assert.ok(entries.every(({ type }) => type !== "custom_message"));
  assert.equal(host.sub.requests.length, 0);
  assert.equal(host.main.requests.length, 2);
  const local = await host.rpc.runPrompt("Fix and recheck the sample on the main Pi.");
  assert.ok(local.settled && local.outcome === "completed");
  assert.equal(local.assistantText, "Main Pi verified its local correction.");
  assert.deepEqual(exitCodes(host.events), [1, 0]);
  assert.equal(host.sub.requests.length, 0);
  await assert.rejects(stat(host.children), { code: "ENOENT" });
  assert.equal((await host.rpc.dispose()).exitCode, 0);
  assertNoRawTraffic(host.main.requests);
  await capturePrivacyAudit("dry-run", host);
});

const localRepairText = "Main Pi completed the local correction.";
const localRepairSteps: readonly MockCompletionStep[] = [
  { toolCalls: [{ id: "call_followup_fix", name: "write", arguments: { path: "src/sample.ts", content: fixedSample } }] },
  { toolCalls: [{ id: "call_followup_check", name: shell, arguments: { command } }] },
  { text: localRepairText },
];

async function verifyAfterRefusal(host: PrivacyHost) {
  const followup = await host.rpc.runPrompt("Fix and recheck the sample on the main Pi.");
  assert.ok(followup.settled && followup.outcome === "completed");
  assert.equal(followup.assistantText, localRepairText);
  assert.deepEqual(exitCodes(host.events), [1, 0]);
  const entries = await host.rpc.getEntries() as Array<{ type: string }>;
  assert.ok(entries.every(({ type }) => type !== "custom_message"));
  assert.ok(!host.events.some(({ statusKey }) => statusKey === "adaptive-delegate-local"));
  assertNoRawTraffic(host.main.requests);
  assert.equal((await host.rpc.dispose()).exitCode, 0);
}

test("phase 4 marks a rewritten placeholder as failed without continuation or retry", e2e, async (t) => {
  const initial = "Stopped because the check could not use the delegated result.";
  const tampered = "Use the expected value for {{internal_host_1}}.";
  const host = await setup(t, [
    { toolCalls: [{ id: "call_tamper_fail", name: shell, arguments: { command } }] },
    { text: initial },
    ...localRepairSteps,
  ], [shell, "write", "delegate"], { projectedSubReply: tampered });
  await writePrivateSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Check the sample and verify the delegated result.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, initial);
  assertMaskedChild(host.sub);
  assert.equal(host.main.requests.length, 2);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition, budgetSnapshot }) => [
    decision, disposition, budgetSnapshot.escalation.used, budgetSnapshot.settle_continuation.used,
  ]), [["escalated", "placeholder_integrity_violated", 1, 0]]);
  await verifyAfterRefusal(host);
  assert.equal(host.sub.requests.length, 1);
  assert.ok(host.main.requests.every(({ body }) => !body.includes(tampered)));
  assert.deepEqual(await readdir(host.children), []);
  await capturePrivacyAudit("rewritten-placeholder", host);
});

test("phase 4 reroutes required original material to an authorized local Pi and remasks its reply", e2e, async (t) => {
  const finalText = "The locally authorized review passed revalidation.";
  const host = await setup(t, [
    { toolCalls: [{ id: "call_reroute_fail", name: shell, arguments: { command } }] },
    { text: "This validation requires an authorized specialist." },
    ...localRepairSteps.slice(0, 2),
    { text: finalText },
  ], [shell, "write", "delegate"], { rawAccess: "reroute" });
  await writePrivateSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Fix the sample using its required original context.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, finalText);
  assert.deepEqual(exitCodes(host.events), [1, 0]);
  assert.equal(host.sub.requests.length, 0);
  assert.ok(host.local);
  assert.equal(host.local.requests.length, 1);
  assert.ok(host.local.requests[0].body.includes(privateHost));
  assert.ok(!host.local.requests[0].body.includes(credential));
  const approved = completionBodies(host.local)[0];
  assert.ok(!Object.hasOwn(approved, "tools"));
  assertMaskedContinuation(host);
  assertLocalRestored(host);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [
    ["escalated", "continued"], ["kept_serial", "revalidation_passed"],
  ]);
  assert.ok(!(await readFile(host.metricsPath, "utf8")).includes(privateHost));
  assert.deepEqual(await readdir(host.children), []);
  assert.equal((await host.rpc.dispose()).exitCode, 0);
  await capturePrivacyAudit("authorized-reroute", host);
});

test("phase 4 finalizes missing raw permission before any dispatch when no endpoint is authorized", e2e, async (t) => {
  const initial = "Stopped pending authorization for the required original context.";
  const host = await setup(t, [
    { toolCalls: [{ id: "call_denied_fail", name: shell, arguments: { command } }] },
    { text: initial },
    ...localRepairSteps,
  ], [shell, "write", "delegate"], { rawAccess: "denied" });
  await writePrivateSample(host.workspace.dir);
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Check the sample with its required original context.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, initial);
  assert.equal(host.main.requests.length, 2);
  assert.equal(host.sub.requests.length, 0);
  assert.equal(host.local, undefined);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition, budgetSnapshot }) => [
    decision, disposition, budgetSnapshot.escalation.used, budgetSnapshot.settle_continuation.used,
  ]), [["finalize_report", "missing_raw_permission", 0, 0]]);
  assert.ok(host.events.some((event) => event.type === "extension_ui_request" && event.method === "notify" &&
    event.message === "No available authorized endpoint for 1 required original field(s)."));
  await verifyAfterRefusal(host);
  assert.equal(host.sub.requests.length, 0);
  await assert.rejects(stat(host.children), { code: "ENOENT" });
  await capturePrivacyAudit("raw-permission-denied", host);
});

test("stage 2 fault isolation: a real 429 retries on the main Pi without escalation", e2e, async (t) => {
  const verify = shell === "powershell" ? "Write-Output 'validation passed'; exit 0" : "echo 'validation passed'; exit 0";
  const finalText = "Recovered from the rate limit.";
  const script = [
    { httpError: { status: 429, message: "Synthetic rate limit, retry the request" } },
    { toolCalls: [{ id: "call_recovered_check", name: shell, arguments: { command: verify } }] },
    { text: finalText },
  ];
  const host = await setup(t, script, [shell, "delegate"], { maxRetries: 1 });
  await host.rpc.start({ readyTimeoutMs: 25_000 });
  const result = await host.rpc.runPrompt("Complete the synthetic task after a transient rate limit.");
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, finalText);
  assert.equal(host.events.filter((event) => event.type === "auto_retry_start").length, 1);
  assert.equal(host.events.filter((event) => event.type === "auto_retry_end" && event.success === true).length, 1);
  assert.deepEqual(exitCodes(host.events), [0]);
  const rows = await readDecisions(host.metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [
    ["infra_retry", "provider_rate_limited"], ["kept_serial", "no_active_gap"],
  ]);
  await assertSerial(host, script.length, rows);
  t.diagnostic(JSON.stringify({ scenario: "rate-limit", decisions: rows }));
});

test("the registered delegate tool returns validated JSON and structured content from a real Pi child", e2e, async (t) => {
  const workspace = await createRpcWorkspace();
  const sub = await startOpenAIMock(0, { script: [{ text: specialistReply }] });
  t.after(async () => {
    try {
      await sub.close();
    } finally {
      await workspace.clean();
    }
  });
  const children = join(workspace.dir, "children");
  const metricsPath = join(workspace.dir, "decisions.jsonl");
  const input = { objective: "Check a synthetic interface", targetPaths: [], acceptanceCriteria: ["Offer one suggestion"] };
  const ctx = { cwd: workspace.dir, ui: { setStatus: () => {} } };
  type DelegateTool = {
    name: string;
    execute(id: string, params: typeof input, signal: undefined, update: undefined, context: typeof ctx): Promise<{
      content: Array<{ text: string }>; structuredContent: unknown; isError: boolean;
    }>;
  };
  let tool: DelegateTool | undefined;
  let startTask: (() => void) | undefined;
  let finishTask: (() => Promise<void>) | undefined;
  const api = {
    on(event: string, handler: (event?: unknown, context?: typeof ctx) => void | Promise<void>) {
      if (event === "before_agent_start") startTask = () => { void handler(); };
      if (event === "agent_settled") finishTask = () => Promise.resolve(handler({ aborted: false }, ctx));
    },
    registerTool(definition: DelegateTool) { tool = definition; },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  createAdaptiveDelegate({
    subProvider, subModel: MOCK_MODEL, agentDirRoot: children, mockBaseUrl: sub.baseUrl,
    metricsPath,
    subTools: "none", maxEscalations: 1, maxSettleContinuations: 1,
  })(api);
  assert.ok(startTask && finishTask && tool);
  startTask();
  assert.equal(tool.name, "delegate");
  const result = await tool.execute("call_delegate", input, undefined, undefined, ctx);
  assert.equal(result.isError, false);
  const visible: unknown = JSON.parse(result.content[0].text);
  assert.ok(validateModelVisibleResult(visible));
  assert.deepEqual(visible, result.structuredContent);
  assert.equal(visible.outcome, "completed");
  assert.equal(visible.summary, specialistReply);
  assert.equal(completionBodies(sub).length, 1);
  await finishTask();
  const rows = await readDecisions(metricsPath);
  assert.deepEqual(rows.map(({ decision, disposition }) => [decision, disposition]), [["escalated", "tool_result"]]);
  assert.deepEqual(await readdir(children), []);
});
