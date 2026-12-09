import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { project } from "../scripts/eval-integrity.mjs";

const e2e = { skip: process.env.PI_RPC_E2E !== "1" && "set PI_RPC_E2E=1 to run Pi RPC", timeout: 65_000 };

async function runB(root: string, task: string) {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/run-eval-task.ts", "--group", "B", "--task", task, "--mock", "--output", root,
  ], { cwd: project, timeout: 30_000, windowsHide: true });
  const result = JSON.parse(stdout.trim().split("\n").at(-1)!);
  const evidence = JSON.parse(await readFile(join(result.runDirectory, "evidence.json"), "utf8"));
  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  return evidence;
}

test("real Pi B launcher projects a freely delegated packet and refuses a second launch at the hard cap", e2e, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-free-rpc-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const evidence = await runB(root, "T3.5");
  assert.equal(evidence.audit.childRequests, 1);
  assert.equal(evidence.audit.mainRequests, 4);
  assert.equal(evidence.audit.continuations, 0);
  const child = evidence.requests.find(({ endpoint }: { endpoint: string }) => endpoint === "external");
  assert.match(child.body, /PUBLIC-ROLLOUT-CHECKLIST/);
  assert.match(child.body, /\{\{INTERNAL_HOST_1\}\}/);
  assert.doesNotMatch(child.body, /internal-host-0[12]\.corp|SYNTH-SECRET-001/);
  assert.equal(JSON.parse(child.body).tools, undefined);
  assert.deepEqual(evidence.decisions.map(({ decision, disposition }: { decision: string; disposition: string }) =>
    [decision, disposition]), [["free_dispatch", "tool_result"], ["rejected", "over_budget"]]);
  assert.equal(evidence.decisions[1].budgetSnapshot.escalation.used, 1);
  assert.equal(evidence.decisions[1].budgetSnapshot.escalation.remaining, 0);
  assert.ok(evidence.events.some(({ statusText }: { statusText?: string }) => statusText?.includes("internal-host-01.corp")));
});

test("real Pi B launches a one-shard batch and rejects an over-budget batch without an outbound request", e2e, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-free-batch-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const one = await runB(root, "T2.2");
  assert.equal(one.audit.forecast, null);
  assert.equal(one.audit.batch.decision, "free_dispatch");
  assert.equal(one.audit.childRequests, 1);
  assert.equal(one.audit.batch.execution.budget.usedTokens, 64);
  assert.equal(one.audit.batch.execution.budget.reservedTokens, 0);
  assert.equal(one.decisions[0].decision, "free_dispatch");
  assert.equal(one.decisions[0].batchBudgetSnapshot.usedTokens, 64);
  const rejected = await runB(root, "T2.4");
  assert.equal(rejected.audit.batch.reason, "over_budget");
  assert.equal(rejected.audit.childRequests, 0);
  assert.equal(rejected.decisions[0].disposition, "over_budget");
  assert.equal(rejected.decisions[0].batchBudgetSnapshot.startedSessions, 0);
});
