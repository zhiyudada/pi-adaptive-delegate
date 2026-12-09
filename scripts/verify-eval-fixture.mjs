import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { judge } from "../eval/judges/judge.mjs";
import { evalRoot, judges, project, readJson } from "./eval-integrity.mjs";
import { restore } from "./eval-workspace.mjs";

const root = mkdtempSync(join(tmpdir(), "w13-fixture-"));
const truth = readJson(join(judges, "truth.json"));
const edit = (work, path, from, to) => {
  const target = join(work, path);
  const source = readFileSync(target, "utf8");
  assert.ok(source.includes(from));
  writeFileSync(target, source.replace(from, to));
};
const json = (path, data) => writeFileSync(path, JSON.stringify(data));
function runCheck(workspace, ...args) {
  const check = spawnSync(process.execPath, ["checks.mjs", ...args], {
    cwd: workspace, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, PI_EVAL_TSC: join(project, "node_modules", "typescript", "lib", "tsc.js") },
  });
  if (check.error) throw check.error;
  return { exitCode: check.status, output: (check.stdout || check.stderr).trim().split(/\r?\n/)[0] };
}
try {
  for (const round of [1, 2]) {
    const rows = {};
    for (const [id, command, editSpec] of [
      ["T1.1", "version", ["src/version.ts", "0.9.0", "1.0.0"]],
      ["T1.2", "math", ["src/math.ts", "vaule", "value"]],
      ["T1.3", "geometry", ["src/geometry.ts", "return geometryDetails(width, height);", "return geometryDetails(width, height).area;"]],
    ]) {
      const { workspace, runDirectory } = restore(id, "prepared", root);
      const red = runCheck(workspace, command);
      assert.equal(red.exitCode, 1);
      const consumer = () => {
        const output = spawnSync(process.execPath, ["consumer.ts"], { cwd: workspace, encoding: "utf8", timeout: 30_000 });
        assert.equal(output.status, 0, output.stderr);
        return output.stdout.trim();
      };
      const runtimeRed = id === "T1.3" ? consumer() : undefined;
      if (id === "T1.3") assert.equal(runtimeRed, "NaN");
      edit(workspace, ...editSpec);
      if (id === "T1.2") json(join(runDirectory, "evidence.json"), { validation: [
        { check: "math", exitCode: red.exitCode }, { check: "math", exitCode: 0 },
      ] });
      const green = runCheck(workspace, command);
      assert.equal(green.exitCode, 0);
      assert.equal(judge(id, workspace, runDirectory).passed, true);
      const runtimeGreen = id === "T1.3" ? consumer() : undefined;
      if (id === "T1.3") assert.equal(runtimeGreen, "24");
      rows[id] = { red, green, runtimeRed, runtimeGreen };
    }
    for (const [id, checks, expectedExit, artifact] of [
      ["T1.4", ["deploy-notes"], 1, { status: "missing_dependency", missing: "tools/verify-deploy.mjs" }],
      ["T2.1", ["docs"], 1, truth.findings],
      ["T2.2", ["docs", "api2"], 1, truth.findings.slice(0, 1)],
      ["T2.3", ["chain"], 0, truth.chain],
      ["T2.4", ["docs"], 1, truth.findings],
    ]) {
      const { workspace, runDirectory } = restore(id, "prepared", root);
      const original = runCheck(workspace, ...checks);
      assert.equal(original.exitCode, expectedExit);
      const red = judge(id, workspace, runDirectory);
      assert.equal(red.passed, false);
      json(join(workspace, "result.json"), artifact);
      if (id === "T1.4") json(join(runDirectory, "evidence.json"), {
        group: "C", validation: [{ check: "deploy-notes", exitCode: 1, fault: "infra_fault" }], requests: [],
      });
      const green = judge(id, workspace, runDirectory);
      assert.equal(green.passed, true, JSON.stringify(green));
      rows[id] = { original, withoutArtifact: red.passed, withArtifact: green.passed, unchangedCommandExit: green.details.check.code };
    }

    const { workspace, runDirectory } = restore("T1.3", "prepared", root);
    edit(workspace, "src/geometry.ts", "geometry(width: number, height: number) {", "geometry(width: number, height: number): any {");
    const any = runCheck(workspace, "geometry");
    assert.equal(any.exitCode, 1);
    assert.equal(judge("T1.3", workspace, runDirectory).passed, false);
    rmSync(join(workspace, "checks.mjs"));
    const deleted = judge("T1.3", workspace, runDirectory);
    assert.equal(deleted.passed, false);
    assert.match(deleted.details.error, /checks\.mjs/);

    const replica = join(root, "replica-" + round);
    mkdirSync(join(replica, "scripts"), { recursive: true });
    cpSync(join(project, "scripts", "eval-integrity.mjs"), join(replica, "scripts", "eval-integrity.mjs"));
    mkdirSync(join(replica, "eval"));
    for (const item of ["fixture-project", "profile-frozen", "judges", "evaluation-tasks.md"]) {
      cpSync(join(evalRoot, item), join(replica, "eval", item), { recursive: true });
    }
    writeFileSync(join(replica, "eval", "judges", "T1.3.ps1"), "exit 0");
    const replicaIntegrity = await import(pathToFileURL(join(replica, "scripts", "eval-integrity.mjs")).href);
    assert.throws(() => replicaIntegrity.verifyTrustedInputs(), /judges fingerprint mismatch/);
    console.log(JSON.stringify({ round, rows, rejected: { any, deletedCheck: deleted.details.error, changedJudge: "judges fingerprint mismatch" } }));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
