import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MOCK_MODEL } from "../mock/openai-mock.js";

export async function createRpcWorkspace() {
  const testDir = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  const dir = await mkdtemp(join(testDir, ".rpc-"));
  return {
    dir,
    agentDir: join(dir, "agent"),
    async clean(): Promise<void> {
      const target = await realpath(dir);
      if (target !== dir || dirname(target) !== testDir) {
        throw new Error(`Unexpected RPC test workspace: ${target}`);
      }
      await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    },
  };
}

export async function writeMockModel(agentDir: string, provider: string, baseUrl: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      [provider]: {
        baseUrl,
        api: "openai-completions",
        apiKey: "mock-key",
        models: [{
          id: MOCK_MODEL,
          name: "Phase 1 Mock",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8_192,
        }],
      },
    },
  }), "utf8");
}
