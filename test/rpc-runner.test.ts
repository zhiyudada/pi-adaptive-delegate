import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { stat } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { PiRpcProcess, type PiRpcProcessOptions } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace } from "./fixtures/rpc-workspace.js";

const fixture = fileURLToPath(new URL("./fixtures/rpc-child.mjs", import.meta.url));

async function setup(t: TestContext, options: Partial<PiRpcProcessOptions> = {}) {
  const workspace = await createRpcWorkspace();
  const rpc = new PiRpcProcess({
    agentDir: workspace.agentDir,
    cliPath: fixture,
    provider: "test-provider",
    model: "test-model",
    shutdownGraceMs: 5_000,
    ...options,
  });
  t.after(async () => {
    try {
      await rpc.dispose();
    } finally {
      await workspace.clean();
    }
  });
  return { rpc, workspace };
}

test("processes split UTF-8 and CRLF, retry events, and settlement before the prompt response", async (t) => {
  const { rpc } = await setup(t);
  await rpc.start();
  const result = await rpc.runPrompt("split");
  assert.equal(result.disposition, "started");
  assert.ok(result.settled);
  assert.equal(result.aborted, false);
  assert.equal(result.assistantText, "分帧\u2028完成");
  assert.ok(result.timings.settleMs >= 0);
  assert.deepEqual(await rpc.dispose(), { exitCode: 0, signal: null, forced: false });
});

test("returns handled without waiting for settlement and allows a following prompt", async (t) => {
  const { rpc } = await setup(t);
  await rpc.start();
  assert.deepEqual(await rpc.runPrompt("handled", { settleTimeoutMs: 1_000 }), {
    disposition: "handled", settled: false, timings: { settleMs: null },
  });
  const result = await rpc.runPrompt("following reply");
  assert.ok(result.settled);
  assert.equal(result.assistantText, "following reply");
});

test("a prompt deadline requires abort before reuse, and the process exits on EOF", async (t) => {
  const { rpc } = await setup(t);
  await rpc.start();
  await assert.rejects(rpc.runPrompt("deadline", { settleTimeoutMs: 750 }), {
    code: "settle_timeout",
    message: /agent_settled deadline exceeded/,
  });
  await assert.rejects(rpc.runPrompt("cannot start yet"), { code: "busy" });
  await rpc.abort();
  const result = await rpc.runPrompt("ready again");
  assert.ok(result.settled);
  assert.equal(result.assistantText, "ready again");
  assert.deepEqual(await rpc.dispose(), { exitCode: 0, signal: null, forced: false });
});

test("correlates out-of-order abort and prompt responses and rejects concurrent prompts", async (t) => {
  const { rpc } = await setup(t);
  await rpc.start();
  const cancel = async () => {
    await assert.rejects(rpc.runPrompt("overlap"), { code: "busy" });
    await rpc.abort();
  };
  const [result] = await Promise.all([rpc.runPrompt("abort-before-prompt-response"), cancel()]);
  assert.ok(result.settled);
  assert.equal(result.aborted, true);
  assert.equal(result.assistantText, undefined);
});

test("bounds an unacknowledged abort and still closes the process", async (t) => {
  const events = new EventEmitter();
  const { rpc } = await setup(t, {
    abortTimeoutMs: 250,
    onEvent: ({ type }) => { events.emit(type); },
  });
  await rpc.start();
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]);
  const cancel = async () => {
    await once(events, "agent_end", { signal });
    await Promise.all([
      once(events, "fixture_abort_received", { signal }),
      assert.rejects(rpc.abort(), { code: "abort_timeout" }),
    ]);
    assert.deepEqual(await rpc.dispose(), { exitCode: 0, signal: null, forced: false });
  };
  await Promise.all([
    cancel(),
    assert.rejects(rpc.runPrompt("ignore-abort"), { code: "disposed" }),
  ]);
});

test("rejects model errors and missing text from the current run", async (t) => {
  const { rpc } = await setup(t);
  await rpc.start();
  await rpc.runPrompt("previous successful reply");
  await assert.rejects(rpc.runPrompt("model-error"), { code: "model_error", message: "fixture model failure" });
  await assert.rejects(rpc.runPrompt("empty"), { code: "invalid_result" });
});

test("rejects non-protocol stdout and buffers stderr without forwarding it", async (t) => {
  const write = t.mock.method(process.stderr, "write");
  const { rpc } = await setup(t);
  await rpc.start();
  await assert.rejects(rpc.runPrompt("invalid-stdout"), { code: "protocol_error" });
  assert.equal((await rpc.dispose()).exitCode, 0);
  assert.match(rpc.stderr, /rpc fixture diagnostics/);
  assert.ok(!write.mock.calls.some(({ arguments: [chunk] }) => String(chunk).includes("rpc fixture diagnostics")));
});

test("uses the default isolation flags, creates agentDir, and inherits only allowed environment variables", async (t) => {
  const previousPublic = process.env.PI_W02_PUBLIC_MARKER;
  const previousPrivate = process.env.PI_W02_PRIVATE_MARKER;
  process.env.PI_W02_PUBLIC_MARKER = "allowlisted";
  process.env.PI_W02_PRIVATE_MARKER = "exclude-me";
  t.after(() => {
    if (previousPublic === undefined) delete process.env.PI_W02_PUBLIC_MARKER;
    else process.env.PI_W02_PUBLIC_MARKER = previousPublic;
    if (previousPrivate === undefined) delete process.env.PI_W02_PRIVATE_MARKER;
    else process.env.PI_W02_PRIVATE_MARKER = previousPrivate;
  });

  const { rpc, workspace } = await setup(t, { envAllowlist: ["PI_W02_PUBLIC_MARKER"] });
  await rpc.start();
  const result = await rpc.runPrompt("inspect");
  assert.ok(result.settled && result.assistantText);
  const info = JSON.parse(result.assistantText);
  assert.deepEqual(info.args, [
    "--mode", "rpc", "--no-session", "--no-extensions", "--no-skills",
    "--no-context-files", "--no-mcp", "--no-tools", "--agent-dir", workspace.agentDir,
    "--provider", "test-provider", "--model", "test-model",
  ]);
  assert.equal(info.cwd, workspace.agentDir);
  assert.equal(info.offline, "1");
  assert.equal(info.hasPath, true);
  assert.equal(info.publicMarker, "allowlisted");
  assert.equal(info.privateMarkerPresent, false);
  assert.ok((await stat(workspace.agentDir)).isDirectory());
});

test("supports explicit CLI overrides for tools, flags and offline mode", async (t) => {
  const { rpc } = await setup(t, {
    tools: ["read", "grep"],
    noSession: false,
    noExtensions: false,
    noSkills: false,
    noContextFiles: false,
    noMcp: false,
    offline: false,
  });
  await rpc.start();
  const result = await rpc.runPrompt("inspect");
  assert.ok(result.settled && result.assistantText);
  const info = JSON.parse(result.assistantText);
  assert.equal(info.offline, null);
  assert.deepEqual(info.args.slice(0, 4), ["--mode", "rpc", "--tools", "read,grep"]);
  assert.ok(!info.args.some((arg: string) => arg.startsWith("--no-")));
});

test("rejects a missing startup response within the ready deadline and closes the child", async (t) => {
  const { rpc } = await setup(t, { provider: "no-ready" });
  await assert.rejects(rpc.start({ readyTimeoutMs: 100 }), { code: "ready_timeout" });
  assert.equal(rpc.tBootMs, undefined);
  assert.deepEqual(await rpc.dispose(), { exitCode: 0, signal: null, forced: false });
});

test("reports a missing CLI as startup failure without reporting readiness", async (t) => {
  const cliPath = fileURLToPath(new URL("./fixtures/missing-pi-entry.mjs", import.meta.url));
  const { rpc } = await setup(t, { cliPath });
  await assert.rejects(rpc.start(), { code: "startup_failed" });
  assert.equal(rpc.tBootMs, undefined);
  assert.match(rpc.stderr, /MODULE_NOT_FOUND/);
  assert.deepEqual(await rpc.dispose(), { exitCode: 1, signal: null, forced: false });
});

test("refuses readiness when the child does not report the authorized base URL", async (t) => {
  const { rpc } = await setup(t, { expectedBaseUrl: "http://127.0.0.1:8089/v1" });
  await assert.rejects(rpc.start(), { code: "startup_failed" });
  assert.equal(rpc.tBootMs, undefined);
  await assert.rejects(rpc.runPrompt("Private material must not be written"), { code: "disposed" });
  assert.equal((await rpc.dispose()).exitCode, 0);
});

test("dispose force-terminates a child and its Windows descendant after the EOF deadline", { timeout: 20_000 }, async (t) => {
  const { rpc } = await setup(t, { shutdownGraceMs: 100, forceShutdownMs: 5_000 });
  await rpc.start();
  const result = await rpc.runPrompt("stubborn");
  assert.ok(result.settled && result.assistantText);
  const descendant = Number(result.assistantText);
  assert.ok(Number.isInteger(descendant) && descendant > 0);
  assert.ok(rpc.pid);
  assert.ok(isRunning(descendant));
  const disposal = rpc.dispose();
  assert.equal(rpc.dispose(), disposal);
  const exit = await disposal;
  assert.ok(exit.forced);
  await assertProcessesExited(process.platform === "win32" ? [rpc.pid, descendant] : [rpc.pid]);
  t.diagnostic(`forced cleanup via ${exit.cleanupMethod}`);
});

test("Windows Job Object cleanup leaves no process at either descendant level", {
  skip: process.platform !== "win32" && "Windows Job Object test",
  timeout: 20_000,
}, async (t) => {
  const { rpc } = await setup(t, {
    windowsTreeCleanup: "node-job",
    shutdownGraceMs: 100,
    forceShutdownMs: 5_000,
  });
  await rpc.start();
  const result = await rpc.runPrompt("stubborn-tree");
  assert.ok(result.settled && result.outcome === "completed");
  const descendants: number[] = JSON.parse(result.assistantText);
  assert.equal(descendants.length, 2);
  assert.ok(rpc.pid);
  const pids = [rpc.pid, ...descendants];
  assert.equal(new Set(pids).size, 3);
  for (const pid of pids) {
    assert.ok(Number.isInteger(pid) && pid > 0 && isRunning(pid));
  }

  const exit = await rpc.dispose();
  assert.ok(exit.forced);
  assert.equal(exit.cleanupMethod, "node-job");
  await assertProcessesExited(pids);
});

async function assertProcessesExited(pids: number[]): Promise<void> {
  const deadline = performance.now() + 6_000;
  let live = pids.filter(isRunning);
  while (live.length && performance.now() < deadline) {
    await delay(25);
    live = pids.filter(isRunning);
  }
  assert.deepEqual(live, [], "owned processes still running after the exit deadline");
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw cause;
  }
}
