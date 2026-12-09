import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Check, Errors } from "typebox/value";
import { resolvePiPackageManifest } from "./pi-package.js";

// Resolve Pi's locked YAML dependency without evaluating the SDK entry point.
const requireFromPi = createRequire(resolvePiPackageManifest());
const parseYaml: (source: string) => unknown = requireFromPi("yaml").parse;

const NonEmptyString = Type.String({ pattern: "\\S" });
const StringList = Type.Array(NonEmptyString);
const AgentFrontmatterSchema = Type.Object({
  name: NonEmptyString,
  description: NonEmptyString,
  capabilities: StringList,
  tools: Type.Union([Type.Literal("none"), StringList]),
  context_scope: StringList,
  preferred_model_tier: Type.Union([
    Type.Literal("fast-cheap"),
    Type.Literal("balanced"),
    Type.Literal("local"),
  ]),
}, { additionalProperties: false });

export type AgentDefinition = Static<typeof AgentFrontmatterSchema> & {
  systemPrompt: string;
};

async function readAgent(file: string): Promise<AgentDefinition> {
  try {
    const contents = await readFile(file, "utf8");
    const lines = contents.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
    const closingFence = lines.findIndex((line, index) => index > 0 && line.startsWith("---"));
    if (lines[0].trimEnd() !== "---" || closingFence === -1 || lines[closingFence].trimEnd() !== "---") {
      throw new Error("expected opening and closing --- frontmatter delimiters");
    }

    const frontmatter = parseYaml(lines.slice(1, closingFence).join("\n")) ?? {};
    if (!Check(AgentFrontmatterSchema, frontmatter)) {
      const details = Errors(AgentFrontmatterSchema, frontmatter)
        .map((error) => `${error.instancePath || "frontmatter"} ${error.message}`)
        .join(", ");
      throw new Error(details);
    }

    return { ...frontmatter, systemPrompt: lines.slice(closingFence + 1).join("\n").trim() };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Invalid agent file "${file}": ${message}`, { cause });
  }
}

export async function listAgents(dir: string): Promise<AgentDefinition[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const agents = new Map<string, AgentDefinition>();
  for (const file of files) {
    const agent = await readAgent(join(dir, file));
    if (agents.has(agent.name)) {
      throw new Error(`Invalid agent file "${join(dir, file)}": duplicate name "${agent.name}"`);
    }
    agents.set(agent.name, agent);
  }
  return [...agents.values()];
}

export async function loadAgent(dir: string, name: string): Promise<AgentDefinition> {
  const agent = (await listAgents(dir)).find((candidate) => candidate.name === name);
  if (!agent) {
    throw new Error(`Agent "${name}" not found in "${dir}"`);
  }
  return agent;
}
