import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PiRpcModelError, PiRpcProcess, type PiRpcEvent } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace, writeMockModel } from "./fixtures/rpc-workspace.js";
import { MOCK_MODEL, MOCK_REPLY, startOpenAIMock, type OpenAIMockOptions } from "./mock/openai-mock.js";

const e2e = {
  skip: process.env.PI_RPC_E2E !== "1" && "set PI_RPC_E2E=1 to run the installed Pi CLI",
  timeout: 65_000,
};
const readiness = { readyTimeoutMs: 25_000 };
const promptDeadline = { settleTimeoutMs: 25_000 };
const provider = "phase1-mock";
const prompt = `Reply with exactly ${MOCK_REPLY} and nothing else.`;
const gracefulExit = { exitCode: 0, signal: null, forced: false };

async function setup(t: TestContext, mockOptions: OpenAIMockOptions = {}) {
  const workspace = await createRpcWorkspace();
  const mock = await startOpenAIMock(0, mockOptions).catch(async (error) => {
    await workspace.clean();
    throw error;
  });
  const events: PiRpcEvent[] = [];
  const rpc = new PiRpcProcess({
    agentDir: workspace.agentDir,
    provider,
    model: MOCK_MODEL,
    requestTimeoutMs: 20_000,
    abortTimeoutMs: 10_000,
    shutdownGraceMs: 5_000,
    onEvent: (event) => events.push(event),
  });
  t.after(async () => {
    try {
      await rpc.dispose();
    } finally {
      try {
        await mock.close();
      } finally {
        await workspace.clean();
      }
    }
  });
  await writeMockModel(workspace.agentDir, provider, mock.baseUrl);
  const requests = () => mock.requests.filter(({ method, url }) =>
    method === "POST" && url === "/v1/chat/completions",
  );
  const settlements = () => events.filter(({ type }) => type === "agent_settled").map(({ aborted }) => aborted);
  return { rpc, mock, events, workspace, requests, settlements };
}

test("path 1: real Pi reaches readiness, settles a prompt, returns text and exits on EOF", e2e, async (t) => {
  const { rpc, requests, settlements } = await setup(t);
  await rpc.start(readiness);
  assert.ok(rpc.tBootMs !== undefined && rpc.tBootMs > 0);
  const result = await rpc.runPrompt(prompt, promptDeadline);
  assert.equal(result.disposition, "started");
  assert.ok(result.settled);
  assert.equal(result.outcome, "completed");
  assert.equal(result.aborted, false);
  assert.equal(result.assistantText, MOCK_REPLY);
  assert.ok(result.timings.settleMs >= 0);
  assert.deepEqual(settlements(), [false]);

  const completions = requests();
  assert.equal(completions.length, 1);
  const body = JSON.parse(completions[0].body);
  assert.equal(body.model, MOCK_MODEL);
  assert.equal(body.tools, undefined);
  assert.ok(body.messages.some((message: { role?: string; content?: unknown }) =>
    message.role === "user" && JSON.stringify(message.content).includes(prompt),
  ));

  const exit = await rpc.dispose();
  assert.deepEqual(exit, gracefulExit);
  t.diagnostic(JSON.stringify({
    tBootMs: Number(rpc.tBootMs.toFixed(2)),
    disposition: result.disposition,
    settled: result.settled,
    assistantText: result.assistantText,
    settleMs: Number(result.timings.settleMs.toFixed(2)),
    exitCode: exit.exitCode,
  }));
});

test("path 2: HTTP 500 settles as failed, exposes retry evidence and permits graceful exit", e2e, async (t) => {
  const { rpc, mock, events, workspace, requests, settlements } = await setup(t);
  const maxRetries = 2;
  await writeFile(join(workspace.agentDir, "settings.json"), JSON.stringify({
    retry: { enabled: true, maxRetries, baseDelayMs: 100, provider: { maxRetries: 0 } },
  }), "utf8");
  mock.setFailure(true);
  await rpc.start(readiness);
  await assert.rejects(rpc.runPrompt(prompt, promptDeadline), (error) => {
    assert.ok(error instanceof PiRpcModelError);
    assert.equal(error.outcome, "failed");
    assert.equal(error.settled, true);
    assert.deepEqual(settlements(), [false]);
    return true;
  });

  const retries = events.filter(({ type }) => type === "auto_retry_start");
  assert.deepEqual(retries.map(({ attempt }) => attempt), [1, 2]);
  const evidence = events.filter((event) => JSON.stringify(event).includes("mock failure injected"));
  assert.ok(evidence.length > 0);
  assert.equal(requests().length, maxRetries + 1);
  const exit = await rpc.dispose();
  assert.deepEqual(exit, gracefulExit);
  t.diagnostic(JSON.stringify({
    outcome: "failed",
    autoRetryStarts: retries.length,
    errorEvidenceEvents: evidence.length,
    modelRequests: requests().length,
    exitCode: exit.exitCode,
  }));
});

test("path 3: slow model first byte affects settlement timing after get_state readiness", e2e, async (t) => {
  const firstByteDelayMs = 2_100;
  const timerToleranceMs = 25;
  const { rpc, mock, requests, settlements } = await setup(t, { firstByteDelayMs });
  await rpc.start(readiness);
  assert.ok(rpc.tBootMs !== undefined && rpc.tBootMs > 0);
  assert.equal(mock.requests.length, 0);
  const result = await rpc.runPrompt(prompt, promptDeadline);
  assert.ok(result.settled && result.outcome === "completed");
  assert.equal(result.assistantText, MOCK_REPLY);
  assert.equal(requests().length, 1);
  const [timing] = mock.completionTimings;
  assert.ok(timing?.responseStartedAt !== undefined);
  const responseWaitMs = timing.responseStartedAt - timing.receivedAt;
  assert.ok(responseWaitMs + timerToleranceMs >= firstByteDelayMs, `Mock response wait: ${responseWaitMs} ms`);
  assert.ok(
    result.timings.settleMs + timerToleranceMs >= responseWaitMs,
    `settle time ${result.timings.settleMs} ms must cover the ${responseWaitMs} ms Mock wait`,
  );
  assert.deepEqual(settlements(), [false]);
  assert.deepEqual(await rpc.dispose(), gracefulExit);
  t.diagnostic(JSON.stringify({
    firstByteDelayMs,
    responseWaitMs: Number(responseWaitMs.toFixed(2)),
    tBootMs: Number(rpc.tBootMs.toFixed(2)),
    settleMs: Number(result.timings.settleMs.toFixed(2)),
  }));
});

test("path 4: aborting an in-flight real prompt settles as aborted and permits graceful exit", e2e, async (t) => {
  const { rpc, mock, requests, settlements } = await setup(t, { holdCompletions: true });
  await rpc.start(readiness);
  const wait = new AbortController();
  const signal = AbortSignal.any([wait.signal, t.signal, AbortSignal.timeout(12_000)]);
  const abortInFlight = async () => {
    await mock.waitForCompletionRequest(signal);
    assert.equal(requests().length, 1, "the Mock should receive the model request before abort");
    assert.equal(mock.completionTimings[0].responseStartedAt, undefined);
    assert.deepEqual(settlements(), []);
    await rpc.abort();
  };
  try {
    const [result] = await Promise.all([rpc.runPrompt(prompt, promptDeadline), abortInFlight()]);
    assert.ok(result.settled);
    assert.equal(result.outcome, "aborted");
    assert.equal(result.aborted, true);
    assert.equal(result.assistantText, undefined);
    assert.deepEqual(settlements(), [true]);
    const exit = await rpc.dispose();
    assert.deepEqual(exit, gracefulExit);
    t.diagnostic(JSON.stringify({ outcome: result.outcome, settled: result.settled, exitCode: exit.exitCode }));
  } finally {
    wait.abort();
  }
});
