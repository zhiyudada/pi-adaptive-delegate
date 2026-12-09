import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

/** Default workspace-local JSONL file for latency observations. */
export const defaultLatencyMetricsPath = fileURLToPath(new URL("../../eval/metrics-latency.jsonl", import.meta.url));

/** Resolves an override, or uses the package's eval directory independent of cwd. */
export function resolveLatencyMetricsPath(override?: string): string {
  return resolve(override?.trim() ? override : defaultLatencyMetricsPath);
}

const LatencySampleSchema = Type.Object({
  timestamp: Type.String({ format: "date-time" }),
  source: Type.Union([Type.Literal("calibration"), Type.Literal("dispatch")]),
  kind: Type.Union([
    Type.Literal("t_boot"), Type.Literal("t_item_main"), Type.Literal("t_wave_sub"),
    Type.Literal("t_prep"), Type.Literal("t_merge"), Type.Literal("token_overhead"),
  ]),
  valueMs: Type.Number({ minimum: 0 }),
  shardId: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
}, { additionalProperties: false });

/** One observation. valueMs is milliseconds, or a token count for token_overhead. */
export type LatencySample = Static<typeof LatencySampleSchema>;
/** The measurement category recorded in the JSONL profile. */
export type LatencyKind = LatencySample["kind"];
/** The measurement population. Only calibration can supply a serial baseline. */
export type LatencySource = LatencySample["source"];

/** Nearest-rank high percentile plus fixed P90 and descriptive statistics for one population. */
export interface LatencySummary {
  readonly kind: LatencyKind;
  readonly source: LatencySource;
  readonly min: number;
  readonly median: number;
  readonly p90: number;
  readonly max: number;
  readonly count: number;
  readonly percentile: number;
  readonly highPercentile: number;
}

/** An observed execution time for one shard within a wave. */
export interface WaveShardLatency {
  readonly shardId: string;
  readonly valueMs: number;
}

/** Controls the profile location and configured high quantile (a fraction above 0.5 through 1). */
export interface LatencyProfilerOptions {
  readonly path?: string;
  readonly percentile?: number;
}

function assertSample(sample: unknown): asserts sample is LatencySample {
  if (!Check(LatencySampleSchema, sample) || !Number.isFinite(sample.valueMs) ||
    (sample.kind === "token_overhead" && !Number.isSafeInteger(sample.valueMs))) {
    throw new TypeError("Invalid latency sample");
  }
}

function nearestRank(values: readonly number[], percentile: number): number {
  const lowerRank = Math.floor(percentile * values.length);
  const rank = lowerRank + (lowerRank / values.length < percentile ? 1 : 0);
  return values[rank - 1];
}

/** Reads and updates a local latency profile, ordering operations within this instance. */
export class LatencyProfiler {
  /** The absolute file used for reads and persistent appends. */
  readonly path: string;
  private readonly percentile: number;
  private pending: Promise<void> = Promise.resolve();

  /** Uses P90 and the project's default profile path unless overridden. */
  constructor({ path = process.env.PI_ADAPTIVE_LATENCY_PATH, percentile = 0.9 }: LatencyProfilerOptions = {}) {
    if (!Number.isFinite(percentile) || percentile <= 0.5 || percentile > 1) {
      throw new RangeError("Profile percentile must be greater than 0.5 and at most 1");
    }
    this.path = resolveLatencyMetricsPath(path);
    this.percentile = percentile;
  }

  /** Appends one sample. A t_wave_sub sample supplied here must already be a per-wave maximum. */
  async record(sample: LatencySample): Promise<void> {
    assertSample(sample);
    const line = JSON.stringify(sample) + "\n";
    return this.enqueue(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, line, "utf8");
    });
  }

  /** Records exactly one wave sample, choosing the slowest shard and preserving its ID. */
  async recordWave(
    context: Omit<LatencySample, "kind" | "valueMs" | "shardId">,
    shards: readonly WaveShardLatency[],
  ): Promise<void> {
    let slowest: WaveShardLatency | undefined;
    for (const shard of shards) {
      if (!Number.isFinite(shard.valueMs) || shard.valueMs < 0) throw new TypeError("Invalid shard latency");
      if (!slowest || shard.valueMs > slowest.valueMs) slowest = shard;
    }
    if (!slowest) throw new RangeError("A wave must contain at least one observed shard");
    return this.record({ ...context, kind: "t_wave_sub", shardId: slowest.shardId, valueMs: slowest.valueMs });
  }

  /**
   * Summarizes one kind and source. Missing measurements return undefined.
   * A dispatch row can be retained for inspection but never supplies t_item_main.
   * Malformed persisted rows are reported with their line number.
   */
  summary(kind: LatencyKind, source: LatencySource): Promise<LatencySummary | undefined> {
    return this.enqueue(async () => {
      if (kind === "t_item_main" && source !== "calibration") return undefined;
      const values = await this.readValues(kind, source);
      if (!values.length) return undefined;
      values.sort((a, b) => a - b);
      const lower = values[Math.floor((values.length - 1) / 2)];
      const upper = values[Math.floor(values.length / 2)];
      return {
        kind, source,
        min: values[0],
        median: lower + (upper - lower) / 2,
        p90: nearestRank(values, 0.9),
        max: values[values.length - 1],
        count: values.length,
        percentile: this.percentile,
        highPercentile: nearestRank(values, this.percentile),
      };
    });
  }

  /** Clears the profile file after previously submitted operations complete. */
  reset(): Promise<void> {
    return this.enqueue(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.path, "", "utf8");
    });
  }

  /** Removes calibration rows while preserving dispatch observations. */
  resetCalibration(): Promise<void> {
    return this.enqueue(async () => {
      let existing: string;
      try {
        existing = await readFile(this.path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const preserved = existing.split(/\r?\n/).filter((line) => {
        if (!line.trim()) return false;
        const sample: unknown = JSON.parse(line);
        assertSample(sample);
        return sample.source === "dispatch";
      });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, preserved.length ? preserved.join("\n") + "\n" : "", { encoding: "utf8", flag: "wx" });
        await rename(temporary, this.path);
      } finally {
        await rm(temporary, { force: true });
      }
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const running = this.pending.then(operation);
    this.pending = running.then(() => {}, () => {});
    return running;
  }

  private async readValues(kind: LatencyKind, source: LatencySource): Promise<number[]> {
    let contents: string;
    try {
      contents = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const values: number[] = [];
    for (const [index, line] of contents.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      try {
        const sample: unknown = JSON.parse(line);
        assertSample(sample);
        if (sample.kind === kind && sample.source === source) values.push(sample.valueMs);
      } catch (cause) {
        throw new Error(`Invalid latency JSONL at ${this.path} line ${index + 1}`, { cause });
      }
    }
    return values;
  }
}
