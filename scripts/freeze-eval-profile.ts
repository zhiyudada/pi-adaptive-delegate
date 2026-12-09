import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PiRpcProcess } from "../src/runtime/rpc-runner.js";
import type { LatencySample } from "../src/runtime/profiler.js";
import { createRpcWorkspace, writeMockModel } from "../test/fixtures/rpc-workspace.js";
import { MOCK_MODEL, startOpenAIMock } from "../test/mock/openai-mock.js";
import { evalRoot, profile } from "./eval-integrity.mjs";

// Build-time only. The existing serial and boot observations remain byte-for-byte equivalent.
const source = await readFile(join(evalRoot, "metrics-latency.jsonl"), "utf8");
const samples: LatencySample[] = source.trim().split(/\r?\n/).map((line) => JSON.parse(line)).filter((row) => row.source === "calibration");
const mock = await startOpenAIMock(0);
try {
  for (let wave = 1; wave <= 3; wave++) {
    const shards = await Promise.allSettled([1, 2].map(async (shard) => {
      const work = await createRpcWorkspace();
      const rpc = new PiRpcProcess({ agentDir: work.agentDir, provider: "wave-calibration", model: MOCK_MODEL, tools: "none" });
      try {
        await writeMockModel(work.agentDir, "wave-calibration", mock.baseUrl);
        await rpc.start({ readyTimeoutMs: 20_000 });
        const result = await rpc.runPrompt("Independent synthetic calibration: briefly review a read-only numeric interface.");
        if (!result.settled || result.outcome !== "completed") throw new Error("Calibration did not settle");
        return { shard, valueMs: result.timings.settleMs };
      } finally {
        try { await rpc.dispose(); } finally { await work.clean(); }
      }
    }));
    const rows = shards.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const slowest = rows.reduce((a, b) => a.valueMs >= b.valueMs ? a : b);
    samples.push({
      kind: "t_wave_sub", source: "calibration", timestamp: new Date().toISOString(),
      valueMs: slowest.valueMs, shardId: `wave-${wave}-shard-${slowest.shard}`,
      note: "Independent local Mock wave of two no-tools Pi sessions, max settle time excluding boot",
    });
  }
} finally {
  await mock.close();
}
await mkdir(join(evalRoot, "profile-frozen"), { recursive: true });
await writeFile(profile, samples.map((row) => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
console.log(JSON.stringify(samples.filter(({ kind }) => kind === "t_wave_sub")));
