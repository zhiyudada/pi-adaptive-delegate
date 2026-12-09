import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { promisify } from "node:util";
import { resolvePiPackageManifest } from "../config/pi-package.js";

const DEFAULT_ENV_KEYS = [
  "PATH", "SystemRoot", "SystemDrive", "COMSPEC", "PATHEXT", "TEMP", "TMP",
  "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HOME", "LANG", "LC_ALL",
];
const execFileAsync = promisify(execFile);

export interface PiRpcProcessOptions {
  agentDir: string;
  provider: string;
  model: string;
  expectedBaseUrl?: string;
  cliPath?: string;
  extensionPaths?: readonly string[];
  cwd?: string;
  tools?: "none" | readonly string[];
  noSession?: boolean;
  noExtensions?: boolean;
  noSkills?: boolean;
  noContextFiles?: boolean;
  noMcp?: boolean;
  envAllowlist?: readonly string[];
  offline?: boolean;
  onEvent?: (event: PiRpcEvent) => void;
  windowsTreeCleanup?: "taskkill" | "node-job";
  requestTimeoutMs?: number;
  abortTimeoutMs?: number;
  shutdownGraceMs?: number;
  forceShutdownMs?: number;
}

export type PiRpcPromptResult =
  | { disposition: "handled"; settled: false; timings: { settleMs: null } }
  | ({
    disposition: "started" | "queued";
    settled: true;
    timings: { settleMs: number };
  } & (
    | { outcome: "completed"; aborted: false; assistantText: string; usage?: { inputTokens: number; outputTokens: number } }
    | { outcome: "aborted"; aborted: true; assistantText?: undefined }
  ));

export type PiRpcEvent = Readonly<Record<string, unknown>> & { readonly type: string };

interface ExitStatus {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

type CleanupMethod = "taskkill" | "node-job" | "process-group";

export type PiRpcExit = ExitStatus & (
  | { forced: false }
  | { forced: true; cleanupMethod: CleanupMethod }
);

export type PiRpcErrorCode =
  | "startup_failed" | "ready_timeout" | "request_timeout" | "settle_timeout"
  | "abort_timeout" | "command_failed" | "protocol_error" | "process_exit"
  | "model_error" | "invalid_result" | "not_ready" | "busy" | "disposed"
  | "cleanup_failed" | "observer_error";

export class PiRpcError extends Error {
  constructor(readonly code: PiRpcErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PiRpcError";
  }
}

export class PiRpcModelError extends PiRpcError {
  readonly outcome = "failed";
  readonly settled = true;

  constructor(message: string, readonly timings: { settleMs: number }) {
    super("model_error", message);
    this.name = "PiRpcModelError";
  }
}

type RpcRecord = Record<string, unknown>;
type RpcCommand = { type: "get_state" | "get_entries" | "abort" } | { type: "prompt"; message: string };

interface PendingRequest {
  command: RpcCommand["type"];
  timer: NodeJS.Timeout;
  resolve: (data: unknown) => void;
  reject: (error: PiRpcError) => void;
}

interface Settlement {
  aborted: boolean;
  settleMs: number;
  assistant?: RpcRecord;
}

interface ActivePrompt {
  sentAt: number;
  assistant?: RpcRecord;
  settlement?: Settlement;
  complete: (result: Settlement | PiRpcError) => void;
}

function isRecord(value: unknown): value is RpcRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcEvent(value: unknown): value is PiRpcEvent {
  return isRecord(value) && typeof value.type === "string";
}

function timeoutMs(value: number, option: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(`${option} must be a positive integer in milliseconds`);
  }
  return value;
}

async function within<T>(promise: Promise<T>, milliseconds: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolvePiCli(): Promise<string> {
  const manifest = resolvePiPackageManifest();
  const { bin } = JSON.parse(await readFile(manifest, "utf8")) as { bin?: unknown };
  const entry = typeof bin === "string" ? bin : isRecord(bin) ? bin.pi : undefined;
  if (typeof entry !== "string" || !entry) {
    throw new Error(`Missing pi executable in ${manifest}`);
  }
  // The installed Windows host can return a device-prefixed manifest path.
  // Node's CLI entry-point loader requires the ordinary filesystem path.
  return realpath(resolve(dirname(manifest), entry));
}

function createChildEnvironment(allowlist: readonly string[], offline: boolean): NodeJS.ProcessEnv {
  const normalize = (key: string) => process.platform === "win32" ? key.toUpperCase() : key;
  const allowed = new Set([...DEFAULT_ENV_KEYS, ...allowlist].map(normalize));
  allowed.delete(normalize("PI_OFFLINE"));

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(normalize(key))));
  if (offline) env.PI_OFFLINE = "1";
  return env;
}

/**
 * Owns one Pi RPC session. An unresolved prompt deadline requires abort or dispose
 * before this instance can send another prompt.
 */
export class PiRpcProcess {
  private readonly agentDir: string;
  private readonly requestTimeoutMs: number;
  private readonly abortTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly forceShutdownMs: number;
  private child?: ChildProcessWithoutNullStreams;
  private startPromise?: Promise<void>;
  private abortPromise?: Promise<void>;
  private disposePromise?: Promise<PiRpcExit>;
  private closed?: Promise<ExitStatus>;
  private failure?: PiRpcError;
  private bootMs?: number;
  private cliEntry?: string;
  private stdoutRemainder: Buffer = Buffer.alloc(0);
  private readonly stderrChunks: Buffer[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private nextId = 0;
  private activePrompt?: ActivePrompt;
  private awaitingIdle = false;

  constructor(private readonly options: PiRpcProcessOptions) {
    this.agentDir = resolve(options.agentDir);
    this.requestTimeoutMs = timeoutMs(options.requestTimeoutMs ?? 10_000, "requestTimeoutMs");
    this.abortTimeoutMs = timeoutMs(options.abortTimeoutMs ?? 5_000, "abortTimeoutMs");
    this.shutdownGraceMs = timeoutMs(options.shutdownGraceMs ?? 2_000, "shutdownGraceMs");
    this.forceShutdownMs = timeoutMs(options.forceShutdownMs ?? 5_000, "forceShutdownMs");
  }

  get tBootMs(): number | undefined {
    return this.bootMs;
  }

  get cliPath(): string | undefined {
    return this.cliEntry;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get stderr(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  start({ readyTimeoutMs = 15_000 }: { readyTimeoutMs?: number } = {}): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    return this.startPromise ??= this.startChild(timeoutMs(readyTimeoutMs, "readyTimeoutMs"));
  }

  async runPrompt(
    message: string,
    { settleTimeoutMs = 60_000 }: { settleTimeoutMs?: number } = {},
  ): Promise<PiRpcPromptResult> {
    this.requireReady();
    if (this.activePrompt || this.awaitingIdle || this.abortPromise) {
      throw new PiRpcError("busy", "Pi RPC is busy. Abort an unresolved prompt before starting another.");
    }

    const budget = timeoutMs(settleTimeoutMs, "settleTimeoutMs");
    const sentAt = performance.now();
    const completion = new Promise<Settlement | PiRpcError>((complete) => {
      this.activePrompt = { sentAt, complete };
    });
    this.awaitingIdle = true;

    try {
      const reply = await this.request(
        { type: "prompt", message },
        Math.min(budget, this.requestTimeoutMs),
        budget <= this.requestTimeoutMs ? "settle_timeout" : "request_timeout",
      );
      const disposition = isRecord(reply) ? reply.disposition : undefined;
      if (disposition === "handled") {
        this.awaitingIdle = false;
        return { disposition, settled: false, timings: { settleMs: null } };
      }
      if (disposition !== "started" && disposition !== "queued") {
        throw new PiRpcError("protocol_error", "Pi RPC prompt returned an invalid disposition");
      }

      const result = await within(completion, Math.max(0, budget - (performance.now() - sentAt)));
      if (result instanceof PiRpcError) throw result;
      if (!result || result.settleMs > budget) {
        throw new PiRpcError("settle_timeout", `Pi RPC agent_settled deadline exceeded (${budget} ms)`);
      }

      const timings = { settleMs: result.settleMs };
      if (result.aborted) return { disposition, settled: true, outcome: "aborted", aborted: true, timings };
      if (result.assistant?.stopReason === "error") {
        const errorMessage = result.assistant.errorMessage;
        throw new PiRpcModelError(
          typeof errorMessage === "string" ? errorMessage : "Pi RPC assistant turn failed",
          timings,
        );
      }
      const assistantText = this.readAssistantText(result.assistant);
      const usage = result.assistant?.usage;
      const input = isRecord(usage) ? usage.input : undefined;
      const output = isRecord(usage) ? usage.output : undefined;
      const reported = typeof input === "number" && typeof output === "number" &&
        Number.isSafeInteger(input) && Number.isSafeInteger(output) && input >= 0 && output >= 0 && (input > 0 || output > 0);
      return {
        disposition, settled: true, outcome: "completed", aborted: false, assistantText, timings,
        ...(reported ? { usage: { inputTokens: input, outputTokens: output } } : {}),
      };
    } catch (error) {
      if (error instanceof PiRpcError && error.code === "command_failed") this.awaitingIdle = false;
      throw error;
    } finally {
      this.activePrompt = undefined;
    }
  }

  async abort(): Promise<void> {
    this.requireReady();
    return this.abortPromise ??= this.request({ type: "abort" }, this.abortTimeoutMs, "abort_timeout")
      .then(() => { this.awaitingIdle = false; })
      .finally(() => { this.abortPromise = undefined; });
  }

  /** Reads the current session branch entries after the process reaches readiness. */
  async getEntries(): Promise<unknown[]> {
    this.requireReady();
    const response = await this.request({ type: "get_entries" }, this.requestTimeoutMs, "request_timeout");
    if (!isRecord(response) || !Array.isArray(response.entries)) {
      throw new PiRpcError("protocol_error", "Pi RPC get_entries returned invalid entries");
    }
    return response.entries;
  }

  dispose(): Promise<PiRpcExit> {
    return this.disposePromise ??= this.disposeChild();
  }

  private requireReady(): void {
    if (this.failure) throw this.failure;
    if (this.bootMs === undefined) throw new PiRpcError("not_ready", "Pi RPC has not reached get_state readiness");
  }

  private async startChild(readyTimeoutMs: number): Promise<void> {
    try {
      const cliPath = this.options.cliPath === undefined ? await resolvePiCli() : resolve(this.options.cliPath);
      await mkdir(this.agentDir, { recursive: true });
      if (this.failure) throw this.failure;

      this.cliEntry = cliPath;
      const startedAt = performance.now();
      const child = spawn(process.execPath, this.cliArguments(cliPath), {
        cwd: this.options.cwd ?? this.agentDir,
        env: createChildEnvironment(this.options.envAllowlist ?? [], this.options.offline ?? true),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        // POSIX needs a separate process group for the forced-shutdown path.
        detached: process.platform !== "win32",
      });
      this.child = child;
      this.closed = new Promise((done) => {
        child.once("close", (exitCode, signal) => {
          this.fail(new PiRpcError("process_exit", `Pi RPC closed (exit code ${exitCode}, signal ${signal})`));
          done({ exitCode, signal });
        });
      });
      const streamError = (cause: Error) => {
        this.fail(new PiRpcError("process_exit", `Pi RPC process I/O failed: ${cause.message}`, { cause }));
      };
      child.once("error", streamError);
      child.stdin.on("error", streamError);
      child.stdout.on("error", streamError);
      child.stderr.on("error", streamError);
      child.stderr.on("data", (chunk: Buffer) => this.stderrChunks.push(chunk));
      child.stdout.on("data", (chunk: Buffer) => this.readStdout(chunk));
      child.stdout.on("end", () => {
        if (this.stdoutRemainder.length > 0) {
          this.fail(new PiRpcError("protocol_error", "Pi RPC stdout ended before the final LF"));
        }
      });

      const state = await this.request({ type: "get_state" }, readyTimeoutMs, "ready_timeout");
      if (this.failure) throw this.failure;
      if (!isRecord(state) || !isRecord(state.model)
        || state.model.id !== this.options.model || state.model.provider !== this.options.provider
        || (this.options.expectedBaseUrl !== undefined && state.model.baseUrl !== this.options.expectedBaseUrl)) {
        throw new PiRpcError("startup_failed", "Pi RPC get_state did not report the requested endpoint");
      }
      this.bootMs = performance.now() - startedAt;
    } catch (cause) {
      const error = cause instanceof PiRpcError && ["ready_timeout", "disposed", "startup_failed"].includes(cause.code)
        ? cause
        : new PiRpcError("startup_failed", `Pi RPC startup failed: ${String(cause)}`, { cause });
      try {
        await this.dispose();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], error.message);
      }
      throw error;
    }
  }

  private cliArguments(cliPath: string): string[] {
    const args = [cliPath, "--mode", "rpc"];
    for (const path of this.options.extensionPaths ?? []) args.push("-e", resolve(path));
    const flags = [
      ["--no-session", this.options.noSession],
      ["--no-extensions", this.options.noExtensions],
      ["--no-skills", this.options.noSkills],
      ["--no-context-files", this.options.noContextFiles],
      ["--no-mcp", this.options.noMcp],
    ] as const;
    for (const [flag, enabled] of flags) {
      if (enabled !== false) args.push(flag);
    }
    const tools = this.options.tools;
    if (!tools || tools === "none" || tools.length === 0) args.push("--no-tools");
    else args.push("--tools", tools.join(","));
    args.push("--agent-dir", this.agentDir, "--provider", this.options.provider, "--model", this.options.model);
    return args;
  }

  private request(command: RpcCommand, milliseconds: number, timeoutCode: PiRpcErrorCode): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const child = this.child;
    if (!child || child.stdin.destroyed || child.stdin.writableEnded) {
      return Promise.reject(new PiRpcError("process_exit", "Pi RPC stdin is closed"));
    }
    const id = String(++this.nextId);
    return new Promise<unknown>((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PiRpcError(timeoutCode, `Pi RPC ${command.type} deadline exceeded (${milliseconds} ms)`));
      }, milliseconds);
      this.pending.set(id, { command: command.type, timer, resolve: resolveRequest, reject });
      child.stdin.write(JSON.stringify({ ...command, id }) + "\n", (cause) => {
        if (cause) this.fail(new PiRpcError("process_exit", "Cannot write Pi RPC command", { cause }));
      });
    });
  }

  private readStdout(chunk: Buffer): void {
    if (this.failure) return;
    const bytes = this.stdoutRemainder.length ? Buffer.concat([this.stdoutRemainder, chunk]) : chunk;
    let offset = 0;
    for (let lf = bytes.indexOf(0x0a, offset); lf !== -1; lf = bytes.indexOf(0x0a, offset)) {
      const end = lf > offset && bytes[lf - 1] === 0x0d ? lf - 1 : lf;
      try {
        const record: unknown = JSON.parse(bytes.toString("utf8", offset, end));
        if (!isRpcEvent(record)) throw new Error("expected a typed record");
        this.onRecord(record);
        if (this.failure) return;
      } catch (cause) {
        this.fail(new PiRpcError("protocol_error", "Invalid JSONL record on Pi RPC stdout", { cause }));
        return;
      }
      offset = lf + 1;
    }
    this.stdoutRemainder = bytes.subarray(offset);
  }

  private onRecord(record: PiRpcEvent): void {
    if (record.type === "response") {
      if (typeof record.id !== "string") throw new Error("response is missing its request ID");
      const pending = this.pending.get(record.id);
      if (!pending) return; // The deadline may already have expired.
      if (record.command !== pending.command || typeof record.success !== "boolean") {
        throw new Error(`response does not match ${pending.command}`);
      }
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.success) pending.resolve(record.data);
      else pending.reject(new PiRpcError("command_failed", `Pi RPC ${pending.command}: ${String(record.error)}`));
      return;
    }

    const receivedAt = performance.now();
    try {
      this.options.onEvent?.(record);
    } catch (cause) {
      this.fail(new PiRpcError("observer_error", "Pi RPC event observer failed", { cause }));
      return;
    }
    const active = this.activePrompt;
    if (active && !active.settlement) {
      if (record.type === "message_end" && isRecord(record.message) && record.message.role === "assistant") {
        active.assistant = record.message;
      }
      if (record.type === "agent_settled") {
        if (typeof record.aborted !== "boolean") throw new Error("agent_settled is missing the aborted flag");
        active.settlement = {
          aborted: record.aborted,
          assistant: active.assistant,
          settleMs: receivedAt - active.sentAt,
        };
        this.awaitingIdle = false;
        active.complete(active.settlement);
      }
    }
  }

  private readAssistantText(message: RpcRecord | undefined): string {
    // The final message_end belongs to this run; a history lookup can return an older reply.
    const text = Array.isArray(message?.content)
      ? message.content.flatMap((block: unknown) =>
        isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
      ).join("")
      : "";
    if (!text.trim() || message?.stopReason === "aborted") {
      throw new PiRpcError("invalid_result", "Pi RPC settled without a usable assistant reply");
    }
    return text;
  }

  private fail(error: PiRpcError): void {
    this.failure ??= error;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.failure);
    }
    this.pending.clear();
    this.activePrompt?.complete(this.failure);
  }

  private async disposeChild(): Promise<PiRpcExit> {
    this.fail(new PiRpcError("disposed", "Pi RPC was disposed"));
    const child = this.child;
    const closed = this.closed;
    if (!child || !closed) return { exitCode: null, signal: null, forced: false };

    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    const graceful = await within(closed, this.shutdownGraceMs);
    if (graceful) return { ...graceful, forced: false };

    let cleanupMethod: CleanupMethod;
    try {
      cleanupMethod = await this.killProcessTree(child);
    } catch (cause) {
      // The child can close between the grace deadline and the tree kill.
      const raced = await within(closed, 0);
      if (raced && child.exitCode === 0) return { ...raced, forced: false };
      child.kill("SIGKILL");
      await within(closed, this.forceShutdownMs);
      throw new PiRpcError("cleanup_failed", "Unable to terminate the Pi RPC process tree", { cause });
    }

    const forced = await within(closed, this.forceShutdownMs);
    if (!forced) throw new PiRpcError("cleanup_failed", "Pi RPC process pipes did not close after tree termination");
    return { ...forced, forced: true, cleanupMethod };
  }

  private async killProcessTree(child: ChildProcessWithoutNullStreams): Promise<CleanupMethod> {
    const pid = child.pid;
    if (pid === undefined) throw new Error("Pi RPC process did not obtain a PID");
    if (process.platform === "win32") {
      if (child.exitCode !== null || child.signalCode !== null) return "node-job";
      let taskkillFailure: unknown;
      if (this.options.windowsTreeCleanup !== "node-job") {
        const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        try {
          await execFileAsync(taskkill, ["/PID", String(pid), "/T", "/F"], {
            timeout: this.forceShutdownMs,
            windowsHide: true,
            env: createChildEnvironment([], true),
          });
          return "taskkill";
        } catch (cause) {
          taskkillFailure = cause;
        }
      }
      // Exiting the Node process closes its libuv job for non-detached children.
      if (child.exitCode === null && child.signalCode === null && !child.kill("SIGKILL")) {
        throw new Error("Unable to terminate the owned Pi RPC job", { cause: taskkillFailure });
      }
      return "node-job";
    }

    try {
      process.kill(-pid, "SIGKILL");
    } catch (cause) {
      if (!isRecord(cause) || cause.code !== "ESRCH") throw cause;
    }
    return "process-group";
  }
}
