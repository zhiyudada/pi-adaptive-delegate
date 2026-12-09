import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { PiRpcProcess } from "../src/runtime/rpc-runner.js";
import { createRpcWorkspace, writeMockModel } from "../test/fixtures/rpc-workspace.js";
import { MOCK_MODEL, startOpenAIMock } from "../test/mock/openai-mock.js";

const sampleCount = 5;
const provider = "phase1-mock";
const model = MOCK_MODEL;

interface BootSample {
  timestamp: string;
  tBootMs: number;
  cliPath: string;
  agentDir: string;
  provider: string;
  model: string;
  exitCode: number;
}

if (process.env.PI_RPC_E2E !== "1") {
  throw new Error("Set PI_RPC_E2E=1 to collect the boot baseline.");
}

const mock = await startOpenAIMock();
const samples: BootSample[] = [];
try {
  for (let index = 0; index < sampleCount; index++) {
    const workspace = await createRpcWorkspace();
    const { agentDir } = workspace;
    const rpc = new PiRpcProcess({ agentDir, provider, model });
    try {
      await writeMockModel(agentDir, provider, mock.baseUrl);
      const timestamp = new Date().toISOString();
      await rpc.start();
      const { tBootMs, cliPath } = rpc;
      const exit = await rpc.dispose();
      if (tBootMs === undefined || !cliPath || exit.exitCode !== 0 || exit.forced) {
        throw new Error(`Boot sample ${index + 1} did not reach readiness and exit gracefully`);
      }
      samples.push({ timestamp, tBootMs, cliPath, agentDir, provider, model, exitCode: exit.exitCode });
      console.log(`sample ${index + 1}/${sampleCount} tBootMs=${tBootMs.toFixed(2)}`);
    } finally {
      try {
        await rpc.dispose();
      } finally {
        await workspace.clean();
      }
    }
  }
  if (mock.requests.length !== 0) throw new Error("A boot sample sent an unexpected model request");
} finally {
  await mock.close();
}

const evalDir = new URL("../eval/", import.meta.url);
const target = new URL("metrics-boot.jsonl", evalDir);
const temporary = new URL(`.metrics-boot-${randomUUID()}.tmp`, evalDir);
await mkdir(evalDir, { recursive: true });
try {
  const jsonl = samples.map((sample) => JSON.stringify(sample)).join("\n") + "\n";
  await writeFile(temporary, jsonl, { encoding: "utf8", flag: "wx" });
  await rename(temporary, target);
} finally {
  await rm(temporary, { force: true });
}

const timings = samples.map(({ tBootMs }) => tBootMs).sort((a, b) => a - b);
const minimum = timings[0].toFixed(2);
const median = timings[Math.floor(timings.length / 2)].toFixed(2);
const maximum = timings[timings.length - 1].toFixed(2);
console.log(`samples=${samples.length} min=${minimum} ms median=${median} ms max=${maximum} ms`);
