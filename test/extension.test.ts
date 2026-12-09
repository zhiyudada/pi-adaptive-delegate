import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import adaptiveDelegate from "../src/index.js";

test("the default extension factory sets one status line on session_start", () => {
  const factory: (pi: ExtensionAPI) => void = adaptiveDelegate;
  assert.equal(typeof factory, "function");
  assert.equal(factory.length, 1);
  const registrations: string[] = [];
  const statuses: [string, string][] = [];
  const ui = {
    setStatus(id: string, text: string) { statuses.push([id, text]); },
  };
  const api = {
    on(event: string, handler: (event: { type: string }, ctx: { ui: typeof ui }) => void) {
      registrations.push(event);
      if (event === "session_start") handler({ type: event }, { ui });
    },
    registerTool(tool: { name: string }) { registrations.push(tool.name); },
    registerCommand(name: string) { registrations.push(`command:${name}`); },
  } as unknown as ExtensionAPI;

  assert.equal(factory(api), undefined);
  assert.ok(registrations.includes("session_start"));
  assert.ok(registrations.includes("delegate"));
  assert.ok(registrations.includes("command:delegate"));
  assert.ok(registrations.includes("tool_result"));
  assert.ok(registrations.includes("agent_before_settle"));
  assert.deepEqual(statuses, [["adaptive-delegate", "Auto｜待命"]]);
});
