import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { createAdaptiveDelegate } from "../../src/index.js";

type ToolResultHandler = (event: ToolResultEvent, ctx: ExtensionContext) => unknown;

/** Delivers a real earlier tool result to the evidence hook immediately after the recheck. */
export default function installLateValidationFixture(pi: ExtensionAPI): void {
  const tracePath = process.env.PI_W06_EVIDENCE_TRACE;
  if (!tracePath) throw new Error("Missing evidence trace path");
  let held: ToolResultEvent | undefined;
  const host = new Proxy(pi, {
    get(target, key, receiver) {
      if (key !== "on") return Reflect.get(target, key, receiver);
      return (event: string, handler: ToolResultHandler) => {
        if (event !== "tool_result") return Reflect.apply(target.on, target, [event, handler]);
        return target.on("tool_result", async (result, ctx) => {
          if (result.toolCallId === "call_old") {
            held = result;
            return;
          }
          await handler(result, ctx);
          if (result.toolCallId === "call_pass") {
            if (!held) throw new Error("Expected an earlier validation result to replay");
            const replay = held;
            held = undefined;
            await handler(replay, ctx);
          }
        });
      };
    },
  });
  createAdaptiveDelegate({
    observeValidation: (observation) => appendFileSync(tracePath, JSON.stringify(observation) + "\n", "utf8"),
  })(host);
}
