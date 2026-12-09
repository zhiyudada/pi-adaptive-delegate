import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const project = fileURLToPath(new URL("../", import.meta.url));
export const evalRoot = join(project, "eval");
export const fixture = join(evalRoot, "fixture-project");
export const judges = join(evalRoot, "judges");
export const profile = join(evalRoot, "profile-frozen", "latency.jsonl");
const seal = "b043180be10d272d2679b7e7be236fb677bba571f34960b68ca13bdbdda362e9";
export const digest = (data) => createHash("sha256").update(data).digest("hex");
export const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

export function hashes(root, prefix = "") {
  const files = {};
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const name = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(files, hashes(path, name + "/"));
    else if (entry.isFile()) files[name] = digest(readFileSync(path));
    else throw new Error("Unexpected link or special entry " + name);
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b, "en")));
}

export function manifest() {
  const path = join(judges, "manifest.json");
  const bytes = readFileSync(path);
  if (digest(bytes) !== seal) throw new Error("Frozen manifest fingerprint mismatch");
  return JSON.parse(bytes);
}

export function verifyTrustedInputs() {
  const frozen = manifest();
  const { "manifest.json": _, ...judgeFiles } = hashes(judges);
  for (const [label, actual, expected] of [
    ["fixture", hashes(fixture), frozen.fixture],
    ["judges", judgeFiles, frozen.judges],
  ]) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label + " fingerprint mismatch");
  }
  for (const [path, expected] of [
    [profile, frozen.profile],
    [join(evalRoot, "evaluation-tasks.md"), frozen.taskSpec],
  ]) {
    if (digest(readFileSync(path)) !== expected) throw new Error(path + " fingerprint mismatch");
  }
  return frozen;
}

export function checkWorkspace(workspace, allowed, required = []) {
  const frozen = verifyTrustedInputs();
  if (!lstatSync(workspace).isDirectory()) throw new Error("Workspace must be a real directory");
  const current = hashes(workspace);
  const edit = Object.keys({ ...current, ...frozen.fixture }).filter((name) => current[name] !== frozen.fixture[name]);
  if (edit.some((name) => !allowed.includes(name))) throw new Error("Unexpected changes: " + edit.filter((name) => !allowed.includes(name)).join(", "));
  for (const name of required) {
    if (!current[name] || !edit.includes(name)) throw new Error("Missing required task change: " + name);
  }
  return edit;
}
