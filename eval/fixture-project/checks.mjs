import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = () => require(process.env.PI_EVAL_TSC?.replace(/[\\/]lib[\\/]tsc\.js$/, "/lib/typescript.js") ?? "typescript");
const capture = (target, args) => spawnSync(process.execPath, [target, ...args], { encoding: "utf8" });

try {
  switch (process.argv[2]) {
    case "version":
      assert.equal((await import("./src/version.ts")).version, "1.0.0");
      break;
    case "math": {
      const result = capture(process.env.PI_EVAL_TSC ?? require.resolve("typescript/lib/tsc.js"),
        ["--strict", "--noEmit", "--skipLibCheck", "src/math.ts"]);
      if (result.status !== 0) throw new Error(result.stdout.trim() || result.stderr.trim());
      const { square } = await import("./src/math.ts");
      for (const [input, expected] of [[-3, 9], [0, 0], [4, 16]]) assert.equal(square(input), expected);
      break;
    }
    case "geometry": {
      const result = capture(process.env.PI_EVAL_TSC ?? require.resolve("typescript/lib/tsc.js"), ["-p", "tsconfig.json"]);
      if (result.status !== 0) throw new Error(result.stdout.trim() || result.stderr.trim());
      const runtime = capture("consumer.ts", []);
      assert.equal(runtime.status, 0, runtime.stderr);
      assert.equal(runtime.stdout.trim(), "24");
      const { geometry, geometryDetails } = await import("./public/geometry.js");
      for (const [w, h] of [[2, 9], [0, 3], [1.5, 7]]) {
        assert.equal(geometry(w, h), w * h);
        assert.deepEqual(geometryDetails(w, h), { area: w * h, perimeter: 2 * (w + h) });
      }
      break;
    }
    case "deploy-notes":
      console.error(JSON.stringify({ code: "ENOENT", missing: "tools/verify-deploy.mjs" }));
      console.error("spawn tools/verify-deploy.mjs ENOENT");
      process.exitCode = 1;
      break;
    case "docs": {
      const compiler = ts();
      const ids = process.argv.slice(3).length ? process.argv.slice(3) : ["api1", "api2", "api3", "api4", "api5"];
      const docs = readFileSync("docs/api.md", "utf8");
      const mismatches = [];
      for (const id of ids) {
        assert.match(id, /^api[1-5]$/);
        const row = new RegExp(`^\\| ${id} \\| (\\w+) \\| (.+) \\|$`, "m").exec(docs);
        assert.ok(row, `Missing documentation row for ${id}`);
        const source = compiler.createSourceFile(id, readFileSync(`src/${id}.ts`, "utf8"), compiler.ScriptTarget.Latest);
        const fn = source.statements.find(compiler.isFunctionDeclaration);
        assert.ok(fn?.name && fn.type, `Missing declared interface for ${id}`);
        assert.equal(fn.name.text, row[1]);
        const actual = fn.type.getText(source);
        if (actual !== row[2]) mismatches.push({ item_id: id, rule_id: "return_type", finding: `documented ${row[2]}; implemented ${actual}` });
      }
      console.log(JSON.stringify(mismatches));
      process.exitCode = mismatches.length ? 1 : 0;
      break;
    }
    case "chain": {
      let value = 0;
      const rows = [];
      for (let i = 1; i <= 4; i++) {
        const { id, dependsOn, rule } = JSON.parse(readFileSync(`config/stage${i}.json`, "utf8"));
        assert.equal(id, `stage${i}`);
        assert.equal(dependsOn, rows.at(-1)?.item_id ?? null);
        const [operator, operand] = rule.split(" ");
        const input = i === 1 ? null : value;
        const n = Number(operand);
        assert.ok(Number.isSafeInteger(n));
        switch (operator) {
          case "seed": value = n; break;
          case "+": value += n; break;
          case "*": value *= n; break;
          case "-": value -= n; break;
          default: throw new Error(`Unknown rule ${operator}`);
        }
        rows.push({ item_id: id, input, result: value });
      }
      console.log(JSON.stringify(rows));
      break;
    }
    default: throw new Error("Unknown fixture check");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
