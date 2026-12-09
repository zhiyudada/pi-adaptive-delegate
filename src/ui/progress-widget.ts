import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BatchProgress } from "../runtime/batch-queue.js";

const widgetId = "adaptive-delegate-panel";
const statusId = "adaptive-delegate";
const refreshMs = 500;

/** Coalesces updates to one render per 500ms and clears on cancellation. */
export class ProgressWidget {
  private pending?: BatchProgress;
  private timer?: NodeJS.Timeout;
  private lastDrawn?: number;
  private closed = false;

  constructor(
    private readonly ctx: Pick<ExtensionContext, "mode" | "ui">,
    private readonly signal: AbortSignal,
    private readonly label = "Auto",
  ) {
    if (signal.aborted) this.clear();
    else signal.addEventListener("abort", this.clear, { once: true });
  }

  /** Renders immediately when possible, otherwise keeps the newest update. */
  update(progress: BatchProgress): void {
    if (this.closed) return;
    this.pending = progress;
    const delay = this.lastDrawn === undefined ? 0 : refreshMs - (Date.now() - this.lastDrawn);
    if (delay <= 0) {
      clearTimeout(this.timer);
      this.draw();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.draw(), delay);
    }
  }

  /** Removes the panel or status without permitting any scheduled redraw. */
  readonly clear = (): void => {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.pending = undefined;
    this.signal.removeEventListener("abort", this.clear);
    if (this.lastDrawn === undefined) return;
    if (this.ctx.mode === "tui") this.ctx.ui.setWidget(widgetId, undefined);
    else this.ctx.ui.setStatus(statusId, undefined);
  };

  private draw(): void {
    this.timer = undefined;
    const progress = this.pending;
    if (this.closed || !progress) return;
    this.pending = undefined;
    this.lastDrawn = Date.now();
    const wave = progress.retry ? `重试波 ${progress.wave - progress.initialWaves}` : `波次 ${progress.wave}/${progress.initialWaves}`;
    const shards = `分片 ${progress.finished}/${progress.total}，运行中 ${progress.active}`;
    const tokens = `Token ${progress.tokens}${progress.estimated ? "（估算，缺失项按固定开销）" : ""}`;
    if (this.ctx.mode === "tui") this.ctx.ui.setWidget(widgetId, [wave, shards, tokens], { placement: "aboveEditor" });
    else this.ctx.ui.setStatus(statusId, `${this.label}｜${wave} · ${shards} · ${tokens}`);
  }
}
