import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const piSdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const sdkGuard = registerHooks({
  load(url, context, nextLoad) {
    assert.notEqual(url, piSdkEntry, "role loading must not evaluate the Pi SDK");
    return nextLoad(url, context);
  },
});
const { listAgents, loadAgent } = await import("../src/config/agents.js")
  .finally(() => sdkGuard.deregister());

const testDir = fileURLToPath(new URL(".", import.meta.url));
const role = [
  "---",
  "name: doc-reviewer",
  'description: "Review docs: check the public API"',
  "capabilities: [docs-review, api-check]",
  "tools: none",
  "context_scope: [target_files, public_interfaces]",
  "preferred_model_tier: fast-cheap",
  "---",
  "",
  "核对公开接口。",
].join("\n");

async function createRoles(t: TestContext, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(testDir, ".agents-"));
  t.after(async () => {
    await Promise.all(Object.keys(files).map((name) => rm(join(dir, name), { force: true })));
    await rmdir(dir);
  });
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(join(dir, name), contents, "utf8");
  }
  return dir;
}

test("lists Markdown roles and loads one by its frontmatter name", async (t) => {
  const second = role.replace("name: doc-reviewer", "name: local-reviewer")
    .replace('description: "Review docs: check the public API"', "description: >-\n  Review local docs\n  and API surfaces")
    .replace("tools: none", "tools:\n  - read\n  - grep")
    .replace("fast-cheap", "local");
  const dir = await createRoles(t, {
    "02-local.md": "\uFEFF" + second,
    "01-doc.md": role.replaceAll("\n", "\r\n"),
    "ignored.txt": "not frontmatter",
  });
  const agents = await listAgents(dir);
  assert.deepEqual(agents.map((agent) => agent.name), ["doc-reviewer", "local-reviewer"]);
  assert.deepEqual(agents[0], {
    name: "doc-reviewer",
    description: "Review docs: check the public API",
    capabilities: ["docs-review", "api-check"],
    tools: "none",
    context_scope: ["target_files", "public_interfaces"],
    preferred_model_tier: "fast-cheap",
    systemPrompt: "核对公开接口。",
  });
  const local = await loadAgent(dir, "local-reviewer");
  assert.deepEqual(local.tools, ["read", "grep"]);
  assert.equal(local.description, "Review local docs and API surfaces");
});

test("reports the filename and missing field", async (t) => {
  const dir = await createRoles(t, { "missing.md": role.replace("tools: none\n", "") });
  await assert.rejects(listAgents(dir), /missing\.md.*tools/);
});

test("reports the filename and invalid field value", async (t) => {
  const dir = await createRoles(t, { "bad-tier.md": role.replace("fast-cheap", "unlisted") });
  await assert.rejects(loadAgent(dir, "doc-reviewer"), /bad-tier\.md.*preferred_model_tier/);
});

test("reports the filename for malformed YAML", async (t) => {
  const dir = await createRoles(t, { "bad-yaml.md": role.replace("[docs-review, api-check]", "[oops") });
  await assert.rejects(listAgents(dir), /bad-yaml\.md/);
});

test("reports the filename for missing delimiters", async (t) => {
  const dir = await createRoles(t, { "no-fence.md": role.replace("\n---\n", "\n----\n") });
  await assert.rejects(listAgents(dir), /no-fence\.md.*delimiters/);
});

test("reports the second filename when two files declare the same role", async (t) => {
  const dir = await createRoles(t, { "a.md": role, "b.md": role });
  await assert.rejects(listAgents(dir), /b\.md.*duplicate name "doc-reviewer"/);
});

test("reports a requested role that is missing", async (t) => {
  const dir = await createRoles(t, {});
  assert.deepEqual(await listAgents(dir), []);
  await assert.rejects(loadAgent(dir, "missing-role"), /missing-role.*not found/);
});
