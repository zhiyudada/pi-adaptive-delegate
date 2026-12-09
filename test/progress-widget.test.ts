import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BatchProgress } from "../src/runtime/batch-queue.js";
import { ProgressWidget } from "../src/ui/progress-widget.js";

const progress: BatchProgress = {
  wave: 1, initialWaves: 2, retry: false, finished: 0, total: 3, active: 2, tokens: 0, estimated: false,
};

function host(mode: ExtensionContext["mode"]) {
  const widgets: (string[] | undefined)[] = [];
  const statuses: (string | undefined)[] = [];
  const ctx = {
    mode, ui: {
      setWidget(key: string, value: string[] | undefined) {
        assert.equal(key, "adaptive-delegate-panel");
        widgets.push(value);
      },
      setStatus(_key: string, value: string | undefined) { statuses.push(value); },
    },
  } as unknown as Pick<ExtensionContext, "mode" | "ui">;
  return { ctx, widgets, statuses };
}

test("TUI coalesces progress to 500ms and clears pending redraws on cancellation", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { ctx, widgets, statuses } = host("tui");
  const lifetime = new AbortController();
  const widget = new ProgressWidget(ctx, lifetime.signal);
  widget.update(progress);
  widget.update({ ...progress, finished: 1 });
  widget.update({ ...progress, finished: 2, tokens: 120, estimated: true });
  t.mock.timers.tick(499);
  assert.equal(widgets.length, 1);
  t.mock.timers.tick(1);
  assert.equal(widgets.length, 2);
  assert.match(widgets[1]!.join("\n"), /分片 2\/3/);
  assert.match(widgets[1]!.join("\n"), /估算/);
  widget.update({ ...progress, wave: 2 });
  lifetime.abort();
  t.mock.timers.tick(1000);
  assert.deepEqual(widgets.slice(2), [undefined]);
  assert.deepEqual(statuses, []);
});

test("non-TUI uses a single status and a session clear prevents further rendering", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { ctx, widgets, statuses } = host("rpc");
  const session = new AbortController();
  const widget = new ProgressWidget(ctx, session.signal);
  widget.update({ ...progress, tokens: 42, estimated: true });
  widget.update({ ...progress, finished: 1 });
  widget.clear();
  widget.update({ ...progress, finished: 3 });
  t.mock.timers.tick(1000);
  assert.equal(widgets.length, 0);
  assert.match(statuses[0]!, /估算/);
  assert.deepEqual(statuses.slice(1), [undefined]);
});
