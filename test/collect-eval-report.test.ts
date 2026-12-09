import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { collectEvalReport, renderEvalReport } from "../scripts/collect-eval-report.js";
import { project } from "../scripts/eval-integrity.mjs";

const main = { endpoint: "main" };
const child = { endpoint: "external", responseId: "same-response", usage: { input: 10 } };
const samples = {
  status: "completed", elapsedMs: 100, requestCaptureComplete: true, exit: { exitCode: 0 },
  requests: [main], usage: { status: "captured", total: 30, knownTotal: 30 },
  events: [{ type: "message_end", message: { role: "assistant", usage: { totalTokens: 20 } } }],
};

async function writeRun(root: string, group: string, taskId: string, date: number, fields: object, passed = true, log = "") {
  const directory = join(root, group, taskId, `2026-12-${date}T12-00-00-000Z-sample`);
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(join(directory, "evidence.json"), JSON.stringify({ ...samples, group, taskId, ...fields })),
    writeFile(join(directory, "judgment.json"), JSON.stringify({ taskId, passed, details: {} })),
    writeFile(join(directory, "decisions.jsonl"), log),
  ]);
}

test("report keeps frozen denominators, latest formal verdicts, unknown observations and independent usage", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  await Promise.all([
    writeRun(runs, "A", "T2.1", 18, { elapsedMs: 200 }),
    writeRun(runs, "C", "T2.1", 18, {
      requests: [main, child, child],
      audit: { reason: "batch_executed", batch: { execution: { retryCount: 1, shards: [{ attempts: [{ kind: "retry" }] }] },
        results: [{ outcome: "completed" }] } },
    }, true, '{"decision":"admitted"}\n'),
    writeRun(runs, "C", "T2.1", 19, { pilot: true, elapsedMs: 1 }),
    writeRun(runs, "C", "T1.3", 18, { status: "timeout", elapsedMs: 600_000 }),
    writeRun(runs, "C", "T1.1", 17, {}),
    writeRun(runs, "C", "T1.1", 18, { requests: [main, child] }, false, '{"decision":"escalated"}\n'),
    writeRun(runs, "C", "T1.2", 18, { requestCaptureComplete: false }, true, '{"decision":"escalated"}\nbroken\n'),
    writeRun(runs, "B", "T2.1", 18, { pilot: true, requests: [main, child] }, true, '{"decision":"free_dispatch"}\n'),
    writeRun(runs, "C", "T3.5", 18, { noDelegate: true }),
  ]);
  const formal = await collectEvalReport(runs);
  assert.equal(formal.rows.length, 36);
  assert.deepEqual(formal.numerator, { missed: 0, should: 3, unwanted: 1, shouldNot: 9, unknownShould: 2, unknownShouldNot: 7, escalated: 2 });
  const lookup = (group: string, task: string) => formal.rows.find((row) => row.group === group && row.task.id === task)!;
  assert.equal(lookup("C", "T1.3").status, "timeout");
  assert.equal(lookup("C", "T1.1").status, "failed");
  assert.equal(lookup("C", "T1.2").decisionLog, "partial");
  assert.equal(lookup("C", "T1.2").dispatch, "unknown");
  assert.equal(lookup("C", "T3.5").status, "missing");
  assert.equal(lookup("B", "T2.1").status, "missing");
  assert.equal(lookup("C", "T2.1").providerTokens, 30);
  assert.equal(lookup("C", "T2.1").mainRpcTokens, 20);
  assert.equal(lookup("C", "T2.1").childInputTokens, 10);
  assert.equal(lookup("C", "T2.1").recoveredShards, 1);
  const pilot = await collectEvalReport(runs, "pilot");
  const pilotB = pilot.rows.find((row) => row.group === "B" && row.task.id === "T2.1")!;
  assert.equal(pilotB.status, "passed");
  assert.equal(pilotB.providerTokens, null);
  assert.equal(pilotB.mainRpcTokens, null);
  assert.equal(pilotB.usageStatus, "mock_usage_missing");
  assert.equal(pilotB.decisions.free_dispatch, 1);
  assert.match(renderEvalReport(pilot).markdown, /不计入正式对照/);

  const output = join(root, "report");
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/collect-eval-report.ts", "--runs", runs, "--output", output,
  ], { cwd: project });
  assert.match(stdout, /5\/36/);
  const md = await readFile(join(output, "evaluation-report.md"), "utf8");
  const csv = await readFile(join(output, "evaluation-report.csv"), "utf8");
  assert.match(md, /A\/C 共有 1 对，耗时比中位数 2/);
  assert.match(md, /漏派 \*\*0\/3\*\*/);
  assert.match(md, /误派 \*\*1\/9\*\*/);
  assert.match(md, /MC-1.+\n.+MC-2.+\n.+MC-3/);
  assert.match(csv, /^C,T2\.1,passed,100,30,30,20,10,captured,true,yes,2,admitted=1,complete,batch_executed,unknown,1,1,/m);
  assert.equal(csv.trimEnd().split("\r\n").length, 37);
});
