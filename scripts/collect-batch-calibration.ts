import { LatencyProfiler } from "../src/runtime/profiler.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PiRpcProcess } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace, writeMockModel } from "../test/fixtures/rpc-workspace.js";
import { MOCK_MODEL, MOCK_REPLY, startOpenAIMock } from "../test/mock/openai-mock.js";
import type { LatencySample } from "../src/runtime/profiler.js";

if (process.env.PI_RPC_E2E !== "1") throw new Error("Set PI_RPC_E2E=1 to run batch calibration.");

const tasks = [
  "Review the fixture's public name declaration.",
  "Review the fixture's input contract.",
  "Review the fixture's output type.",
  "Review the fixture's example signature.",
  "Review the fixture's argument names.",
];
const provider = "serial-calibration";
const workspace = await createRpcWorkspace();
const samples: LatencySample[] = [];
const shell = process.platform === "win32" ? "powershell" : "bash";
try {
  const script = tasks.flatMap((_, index) => {
    const fixture = `./fixture-${index + 1}.ts`;
    const command = shell === "powershell" ? `Get-Content -LiteralPath '${fixture}'` : `cat '${fixture}'`;
    return [
      { toolCalls: [{ id: `call_calibration_${index + 1}`, name: shell, arguments: { command } }] },
      { text: MOCK_REPLY },
    ];
  });
  const mock = await startOpenAIMock(0, { script });
  const validations: unknown[] = [];
  const rpc = new PiRpcProcess({
    agentDir: workspace.agentDir, provider, model: MOCK_MODEL, tools: [shell], shutdownGraceMs: 5_000,
    onEvent(event) {
      if (event.type === "tool_execution_end" && event.toolName === shell) {
        validations.push((event.result as { structuredContent?: { exit_code?: unknown } }).structuredContent?.exit_code);
      }
    },
  });
  try {
    await writeMockModel(workspace.agentDir, provider, mock.baseUrl);
    await Promise.all(tasks.map((_, index) => writeFile(
      join(workspace.agentDir, `fixture-${index + 1}.ts`),
      `export function sample${index + 1}(value: number): number { return value; }\n`, "utf8",
    )));
    await rpc.start({ readyTimeoutMs: 25_000 });
    if (rpc.tBootMs !== undefined) samples.push({
      kind: "t_boot", source: "calibration", timestamp: new Date().toISOString(),
      valueMs: rpc.tBootMs, note: "isolated calibration process",
    });
    for (const [index, task] of tasks.entries()) {
      const result = await rpc.runPrompt(`${task}\nRead fixture-${index + 1}.ts for this calibration shard.`, {
        settleTimeoutMs: 25_000,
      });
      if (!result.settled || result.outcome !== "completed" || result.assistantText !== MOCK_REPLY) {
        throw new Error(`Calibration shard ${index + 1} did not complete`);
      }
      samples.push({
        timestamp: new Date().toISOString(), source: "calibration", kind: "t_item_main",
        valueMs: result.timings.settleMs, shardId: `serial-${index + 1}`,
      });
      console.log(`sample ${index + 1}/${tasks.length} t_item_main=${result.timings.settleMs.toFixed(2)} ms`);
    }
    const exit = await rpc.dispose();
    if (exit.exitCode !== 0 || exit.forced || mock.requests.length !== script.length ||
      validations.length !== tasks.length || validations.some((code) => code !== 0)) {
      throw new Error(`Calibration exit=${exit.exitCode} requests=${mock.requests.length}/${script.length} ${rpc.stderr.trim()}`);
    }
  } finally {
    try {
      await rpc.dispose();
    } finally {
      await mock.close();
    }
  }
} finally {
  await workspace.clean();
}

const profiler = new LatencyProfiler();
for (const sample of samples) await profiler.record(sample);
const summary = await profiler.summary("t_item_main", "calibration");
if (!summary) throw new Error("The calibration profile contains no serial observations");
console.log(`samples=${summary.count} min=${summary.min.toFixed(2)} ms median=${summary.median.toFixed(2)} ms p90=${summary.p90.toFixed(2)} ms max=${summary.max.toFixed(2)} ms`);
console.log(`profile=${profiler.path}`);
