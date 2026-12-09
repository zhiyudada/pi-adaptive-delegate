import { cpSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkWorkspace, evalRoot, fixture, judges, profile, readJson, verifyTrustedInputs } from "./eval-integrity.mjs";

export const tasks = readJson(join(judges, "tasks.json"));

export function restore(task, group, outputRoot = join(evalRoot, "runs")) {
  if (!Object.hasOwn(tasks, task)) throw new Error("Unknown task ID " + task);
  if (!["A", "B", "C", "prepared"].includes(group)) throw new Error("Unknown group");
  verifyTrustedInputs();
  const base = resolve(outputRoot, group, task);
  mkdirSync(base, { recursive: true });
  const runDirectory = join(base, new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8));
  mkdirSync(runDirectory);
  const workspace = join(runDirectory, "workspace");
  cpSync(fixture, workspace, { recursive: true, errorOnExist: true });
  checkWorkspace(workspace, []);
  cpSync(profile, join(runDirectory, "profile-seed.jsonl"), { errorOnExist: true });
  // The plugin appends both kinds to a single input file. This is a private writable
  // copy. At collection, only the dispatch records are exported into their own file.
  cpSync(profile, join(runDirectory, "profile-working.jsonl"), { errorOnExist: true });
  return { taskId: task, workspace, runDirectory };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , task, output] = process.argv;
  console.log(JSON.stringify(restore(task, "prepared", output || undefined)));
}
