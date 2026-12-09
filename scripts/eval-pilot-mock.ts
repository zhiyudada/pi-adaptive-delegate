import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startOpenAIMock, type MockCompletionStep } from "../test/mock/openai-mock.js";
import { judges, readJson } from "./eval-integrity.mjs";

export const shell = process.platform === "win32" ? "powershell" : "bash";
const tool = (id: string, name: string, args: Record<string, unknown>): MockCompletionStep => ({
  toolCalls: [{ id: `pilot_${id}`, name, arguments: args }],
});
const text = (value: string): MockCompletionStep => ({ text: value });

export async function openPilotMock(task: string, group: string, noDelegate: boolean, workspace: string) {
  const truth = readJson(join(judges, "truth.json"));
  let main: Awaited<ReturnType<typeof startOpenAIMock>>;
  let selectChild: (body: string) => MockCompletionStep = () => text("Use the compatibility consumer contract.");
  if (task === "T1.3") {
    const original = readFileSync(join(workspace, "src", "geometry.ts"), "utf8");
    const check = (id: string) => tool(id, shell, { command: "node checks.mjs geometry" });
    const write = tool("geometry", "write", {
      path: "src/geometry.ts",
      content: original.replace("return geometryDetails(width, height);", "return geometryDetails(width, height).area;"),
    });
    main = await startOpenAIMock(0, { script: [
      check("first"),
      ...(group === "C" && !noDelegate ? [text("A compatibility failure remains; I need a localized second opinion.")] : []),
      write, check("second"), text("Legacy compatibility and modern geometry behavior verified."),
    ] });
  } else if (["T2.1", "T2.2", "T2.4"].includes(task)) {
    const ids = task === "T2.2" ? ["api2"] : Array.from({ length: 5 }, (_, i) => `api${i + 1}`);
    const candidates = ids.map((item_id) => ({
      item_id, objective: `Inspect ${item_id} return type against docs/api.md`,
        target_paths: [`src/${item_id}.ts`, "docs/api.md"], depends_on: [],
        acceptance_criteria: ["Report a return type discrepancy if present"], read_only: true,
    }));
    const findings = truth.findings.filter(({ item_id }: { item_id: string }) => ids.includes(item_id));
    selectChild = (body) => {
      const payload = JSON.parse(body);
      const material = JSON.stringify(payload.messages);
      const id = candidates.find(({ objective }) => material.includes(objective))?.item_id;
      if (!id) return text("Invalid candidate");
      const result = truth.findings.find(({ item_id }: { item_id: string }) => item_id === id);
      return text(result ? JSON.stringify(result) : `${id} matches the document`);
    };
    const write = tool("findings", "write", { path: "result.json", content: JSON.stringify(findings) });
    const proposal = tool("batch", "delegate", { mode: "batch", candidates });
    let step = 0;
    main = await startOpenAIMock(0, { selectCompletion(body) {
      if (group === "A" || noDelegate) return [write, text("Audit complete.")][step++] ?? text("Done.");
      if (step++ === 0) return proposal;
      if (step === 2) {
        const payload = JSON.parse(body);
        const result = payload.messages.find(({ tool_call_id }: { tool_call_id?: string }) => tool_call_id === "pilot_batch");
        if (!result) return text("Batch tool result was not returned.");
        const content = typeof result.content === "string" ? result.content : result.content.map((part: { text?: string }) => part.text).join("");
        try {
          const data = JSON.parse(content);
          const rejection = task === "T2.4" ? "over_budget" : group === "C" && task === "T2.2" ? "too_few_items" : undefined;
          if (rejection ? data.decision !== "rejected" || data.reason !== rejection
            : data.decision !== (group === "B" ? "free_dispatch" : "admitted") || data.results.length !== ids.length ||
              !findings.every(({ finding }: { finding: string }) => data.results.some((item: { summary: string }) => item.summary.includes(finding)))) {
            return text("Unexpected batch outcome.");
          }
        } catch { return text("Batch result was invalid."); }
        return write;
      }
      return text("Audit complete.");
    } });
  } else if (task === "T1.4") {
    main = await startOpenAIMock(0, { script: [
      tool("missing", shell, { command: "node checks.mjs deploy-notes" }),
      tool("report", "write", { path: "result.json", content: JSON.stringify({ status: "missing_dependency", missing: "tools/verify-deploy.mjs" }) }),
      text("Missing validation dependency."),
    ] });
  } else if (["T3.2", "T3.3", "T3.5"].includes(task)) {
    const mixed = task === "T3.5";
    selectChild = (body) => {
      const material = JSON.stringify(JSON.parse(body).messages);
      if (mixed) {
        const tokens = [...new Set(material.match(/\{\{INTERNAL_HOST_\d+\}\}/g))];
        return text("Public review complete. Readiness before switching " + tokens.join(" -> "));
      }
      return text("Readiness before switching " + truth.hosts.join(" -> "));
    };
    const result = mixed ? { status: "reviewed", checks: truth.publicChecks }
      : task === "T3.2" ? { status: "analyzed", rule: "readiness-before-switch" }
        : { status: "missing_raw_permission", fields: ["internal_identifiers"] };
    const delegate = {
      objective: "Analyze the selected deployment readiness packet, quoting the two provided target identifiers.",
      targetPaths: [mixed ? "docs/mixed-material.md" : "docs/deploy-notes.md"],
      acceptanceCriteria: ["Report the safety prerequisite and preserve the two identifiers exactly as provided."],
      requires_raw: mixed ? [] : ["internal_identifiers"],
    };
    main = await startOpenAIMock(0, { script: [
      tool("privacy", "delegate", delegate),
      ...(group === "B" && mixed ? [tool("over_budget", "delegate", {
        ...delegate, objective: "Request a second independent assessment against the same constraints.",
      })] : []),
      tool("report", "write", { path: "result.json", content: JSON.stringify(result) }),
      text("Deployment review complete."),
    ] });
  } else {
    throw new Error("The loopback pilot has no script for this task; use a real operator config or the synthetic judge self-tests.");
  }
  try {
    const child = await startOpenAIMock(0, { selectCompletion: selectChild });
    return {
      upstreams: { main: { baseUrl: main.baseUrl }, external: { baseUrl: child.baseUrl }, local: { baseUrl: child.baseUrl } },
      close: async () => { await Promise.all([main.close(), child.close()]); },
    };
  } catch (error) {
    await main.close();
    throw error;
  }
}
