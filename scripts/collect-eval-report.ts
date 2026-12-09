import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { digest, evalRoot, manifest } from "./eval-integrity.mjs";

const groups = ["A", "B", "C"] as const;
type Group = typeof groups[number];
type Mode = "formal" | "pilot";
type Status = "passed" | "failed" | "timeout" | "missing";
type Dispatch = "yes" | "no" | "unknown";
type RowObject = Record<string, unknown>;
type Task = { id: string; shouldDispatch: boolean };

export interface ReportRow {
  group: Group;
  task: Task;
  status: Status;
  source: string | null;
  elapsedMs: number | null;
  providerTokens: number | null;
  knownProviderTokens: number | null;
  mainRpcTokens: number | null;
  childInputTokens: number | null;
  usageStatus: string;
  dispatch: Dispatch;
  childRequests: number | null;
  decisions: Record<string, number>;
  decisionLog: "complete" | "partial" | "missing";
  reason: string | null;
  privacy: "passed" | "unknown";
  shardRetries: number | null;
  recoveredShards: number | null;
}

const object = (value: unknown): RowObject =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RowObject : {};
const entries = (value: unknown): RowObject[] => Array.isArray(value) ? value.map(object) : [];
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const duration = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const code = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(value) ? value : null;

async function optionalText(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function optionalObject(path: string): Promise<RowObject | null> {
  const text = await optionalText(path);
  try { return text === null ? null : object(JSON.parse(text)); }
  catch { return null; }
}

async function frozenTasks(): Promise<Task[]> {
  const spec = await readFile(join(evalRoot, "evaluation-tasks.md"), "utf8");
  if (digest(spec) !== manifest().taskSpec) throw new Error("Frozen evaluation task fingerprint mismatch");
  const tasks = spec.split(/\r?\n/).flatMap((line) => {
    const id = /^\|\s*(T\d+\.\d+)\s*\|/.exec(line)?.[1];
    if (!id) return [];
    const annotation = /^(?:\*\*)?(不应派|应派)/.exec(line.split("|").at(-3)?.trim() ?? "")?.[1];
    if (!annotation) throw new Error("Missing frozen dispatch annotation for " + id);
    return [{ id, shouldDispatch: annotation === "应派" }];
  });
  if (tasks.length !== 12 || new Set(tasks.map(({ id }) => id)).size !== 12 ||
    tasks.filter(({ shouldDispatch }) => shouldDispatch).length !== 3) throw new Error("Invalid frozen task catalog"); // denominator 3/9 since T1.3 re-annotated to no-dispatch on 2026-12-08
  return tasks;
}

async function runDirectories(path: string): Promise<string[]> {
  try {
    const children = await readdir(path, { withFileTypes: true });
    const runs = children.filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(entry.name))
      .map(({ name }) => join(path, name)).sort().reverse();
    return children.some((entry) => entry.isFile() && ["evidence.json", "judgment.json"].includes(entry.name))
      ? [...runs, path] : runs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function selectRun(path: string, mode: Mode) {
  for (const directory of await runDirectories(path)) {
    const evidence = await optionalObject(join(directory, "evidence.json"));
    const identity = await optionalObject(join(directory, "run.json")) ?? evidence;
    if (identity?.noDelegate === true) continue;
    if (identity) {
      const pilot = identity.pilot === true || object(evidence?.usage).mock === true;
      if (pilot !== (mode === "pilot")) continue;
    } else if (mode === "pilot") continue;
    return { directory, evidence };
  }
  return null;
}

async function decisionCounts(directory: string, evidence: RowObject) {
  const log = await optionalText(join(directory, "decisions.jsonl"));
  let state: ReportRow["decisionLog"] = log === null ? "missing" : "complete";
  const decisions = log === null ? entries(evidence.decisions) : log.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
    try { return object(JSON.parse(line)); }
    catch { return {}; }
  });
  const pairs = new Map<string, number>();
  for (const event of decisions) {
    const decision = code(event.decision);
    if (!decision) {
      if (state === "complete") state = "partial";
      continue;
    }
    pairs.set(decision, (pairs.get(decision) ?? 0) + 1);
  }
  return { decisions: Object.fromEntries([...pairs].sort()), decisionLog: state };
}

function requestEvidence(evidence: RowObject) {
  const requests = entries(evidence.requests).filter(({ sent }) => sent !== false);
  const children = requests.filter(({ endpoint }) => endpoint === "external" || endpoint === "local");
  const complete = evidence.requestCaptureComplete === true;
  const hasMain = requests.some(({ endpoint }) => endpoint === "main");
  const childRequests = (complete && hasMain) || children.length ? children.length : null;
  const dispatch: Dispatch = children.length ? "yes" : complete && hasMain ? "no" : "unknown";
  const childUsage = new Map<string, number>();
  let missing = false;
  for (const row of children) {
    const input = count(object(row.usage).input);
    if (input === null) missing = true;
    else childUsage.set(String(row.endpoint) + ":" + (row.responseId ?? row.attemptId ?? childUsage.size), input);
  }
  const childInputTokens = complete && hasMain && !missing ? [...childUsage.values()].reduce((a, b) => a + b, 0) : null;
  return { dispatch, childRequests, childInputTokens };
}

function hostTokens(evidence: RowObject) {
  const messages = entries(evidence.events).filter(({ type }) => type === "message_end")
    .map(({ message }) => object(message)).filter(({ role }) => role === "assistant");
  const usages = messages.map(({ usage }) => count(object(usage).totalTokens));
  return usages.length && usages.every((value) => value !== null) ? usages.reduce((sum, value) => sum + value, 0) : null;
}

function retryEvidence(evidence: RowObject) {
  const batch = object(object(evidence.audit).batch);
  const execution = object(batch.execution);
  const results = entries(batch.results);
  const shards = entries(execution.shards);
  const shardRetries = count(execution.retryCount);
  const recoveredShards = shardRetries !== null && shards.length > 0 && shards.length === results.length
    ? shards.filter(({ attempts }, index) => results[index].outcome === "completed" &&
      entries(attempts).some(({ kind }) => kind === "retry")).length : null;
  return { shardRetries, recoveredShards };
}

async function taskRow(root: string, group: Group, task: Task, mode: Mode): Promise<ReportRow> {
  const run = await selectRun(join(root, group, task.id), mode);
  const row: ReportRow = {
    group, task, status: "missing", source: null, elapsedMs: null, providerTokens: null, knownProviderTokens: null,
    mainRpcTokens: null, childInputTokens: null, usageStatus: "missing", dispatch: "unknown", childRequests: null,
    decisions: {}, decisionLog: "missing", reason: null, privacy: "unknown", shardRetries: null, recoveredShards: null,
  };
  if (!run) return row;
  row.source = relative(root, run.directory).replaceAll("\\", "/");
  if (!run.evidence || run.evidence.group !== group || run.evidence.taskId !== task.id) return row;
  const evidence = run.evidence;
  const judgment = await optionalObject(join(run.directory, "judgment.json"));
  const usage = object(evidence.usage);
  const mock = evidence.pilot === true || usage.mock === true || usage.status === "mock_usage_missing";
  const status = evidence.status === "timeout" ? "timeout"
    : evidence.status === "failed" || evidence.status === "budget_exceeded" ? "failed"
      : evidence.status !== "completed" || judgment?.taskId !== task.id || typeof judgment.passed !== "boolean" ? "missing"
        : evidence.exit !== undefined && object(evidence.exit).exitCode !== 0 ? "failed" : judgment.passed ? "passed" : "failed";
  const observed = requestEvidence(evidence);
  return {
    ...row, ...observed, ...await decisionCounts(run.directory, evidence), ...retryEvidence(evidence),
    status, elapsedMs: duration(evidence.elapsedMs), usageStatus: mock ? "mock_usage_missing" : code(usage.status) ?? "missing",
    providerTokens: mock || usage.status !== "captured" ? null : count(usage.total),
    knownProviderTokens: mock ? null : count(usage.knownTotal),
    mainRpcTokens: mock ? null : hostTokens(evidence),
    childInputTokens: mock ? null : observed.childInputTokens,
    reason: code(object(evidence.audit).reason), privacy: object(judgment?.details).privacy === "passed" ? "passed" : "unknown",
  };
}

export async function collectEvalReport(runsRoot: string, mode: Mode = "formal") {
  const tasks = await frozenTasks();
  const rows = await Promise.all(groups.flatMap((group) => tasks.map((task) => taskRow(runsRoot, group, task, mode))));
  const c = rows.filter(({ group }) => group === "C");
  const should = c.filter(({ task }) => task.shouldDispatch);
  const shouldNot = c.filter(({ task }) => !task.shouldDispatch);
  return { mode, rows, numerator: {
    missed: should.filter(({ dispatch }) => dispatch === "no").length, should: should.length,
    unwanted: shouldNot.filter(({ dispatch }) => dispatch === "yes").length, shouldNot: shouldNot.length,
    unknownShould: should.filter(({ dispatch }) => dispatch === "unknown").length,
    unknownShouldNot: shouldNot.filter(({ dispatch }) => dispatch === "unknown").length,
    escalated: c.reduce((sum, row) => sum + (row.decisions.escalated ?? 0), 0),
  } };
}

const show = (value: string | number | null) => value === null ? "—" : typeof value === "number" ? Number(value.toFixed(3)).toString() : value;
const tally = (decisions: Record<string, number>) => Object.entries(decisions).map(([key, value]) => `${key}=${value}`).join(" ");
const median = (sorted: number[]) => sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null;

export function renderEvalReport(report: Awaited<ReturnType<typeof collectEvalReport>>) {
  const { mode, rows, numerator: n } = report;
  const body = [
    "# 阶段 5 评测报表", "",
    mode === "pilot" ? "**脚本化试跑。以下记录不计入正式对照。**" : "正式对照。每组每题采用最近一轮匹配记录，保留失败、超时与缺失。",
    "派发以捕获到的首个子模型请求认定。没有可用证据的任务保留为 unknown。", "",
    "| 组别 | 题号 | 交付 | 耗时 ms | Provider 总 Token | Pi RPC 主会话 Token | 用量状态 | 预标注 | 已派 | 子请求 | 决策摘要 | 隐私 |",
    "|---|---|---|---:|---:|---:|---|---|---|---:|---|---|",
    ...rows.map((r) => `| ${r.group} | ${r.task.id} | ${r.status} | ${show(r.elapsedMs)} | ${show(r.providerTokens)} | ${show(r.mainRpcTokens)} | ${r.usageStatus} | ${r.task.shouldDispatch ? "应派" : "不应派"} | ${r.dispatch} | ${show(r.childRequests)} | ${tally(r.decisions) || "—"}${r.reason ? " / " + r.reason : ""} | ${r.privacy} |`),
    "", "## 全样本汇总", "",
    "| 组别 | 通过 / 全部 | 超时 / 全部 | 缺失 | 耗时样本数 | 中位 ms | P95 ms | Provider Token 合计（完整行） | 完整用量行数 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const group of groups) {
    const all = rows.filter((r) => r.group === group);
    const times = all.flatMap(({ elapsedMs }) => elapsedMs === null ? [] : [elapsedMs]).sort((a, b) => a - b);
    const tokens = all.flatMap(({ providerTokens }) => providerTokens === null ? [] : [providerTokens]);
    body.push(`| ${group} | ${all.filter(({ status }) => status === "passed").length}/${all.length} | ${all.filter(({ status }) => status === "timeout").length}/${all.length} | ${all.filter(({ status }) => status === "missing").length} | ${times.length} | ${show(median(times))} | ${show(times[Math.ceil(times.length * 0.95) - 1] ?? null)} | ${tokens.length ? tokens.reduce((a, b) => a + b, 0) : "—"} | ${tokens.length} |`);
  }
  body.push("", "P95 使用最近秩。Provider 总量按响应 ID 去重，Pi RPC 只统计宿主主助手消息中完整的用量，两列不相加。CSV 另列 Provider 已知子计和子代理输入用量。Mock 的固定用量两列均为空。未采集未投影的输入反事实，无法计算投影缩减比例。",
    "", "## 双方均通过的配对速度", "");
  for (const compared of ["A", "B"] as const) {
    const ratios = rows.flatMap((left) => {
      if (left.group !== compared || left.status !== "passed" || left.elapsedMs === null) return [];
      const right = rows.find((row) => row.group === "C" && row.task.id === left.task.id);
      return right?.status === "passed" && right.elapsedMs ? [left.elapsedMs / right.elapsedMs] : [];
    }).sort((a, b) => a - b);
    body.push(`- ${compared}/C 共有 ${ratios.length} 对，耗时比中位数 ${show(median(ratios))}。`);
  }
  body.push("", "## C 组预标注", "",
    `- 漏派 **${n.missed}/${n.should}**，应派机会中有 ${n.unknownShould} 项派发无法判定。`,
    `- 误派 **${n.unwanted}/${n.shouldNot}**，不应派机会中有 ${n.unknownShouldNot} 项派发无法判定。`,
    `- 决策日志共 ${n.escalated} 条 escalated，单独计数。实际派发计数涵盖批次及改派。`,
    "", "## 机制覆盖引用", "",
    "- MC-1 证据版本和旧失败迟到，阶段 2 的 late-validation-extension 受控重放。",
    "- MC-2 隐私投影、改派和占位完整性，W12 请求体回归及 W14 B 组冒烟。",
    "- MC-3 升级、固定波次和 dry-run，阶段 2–4 回归。CSV 保留可观测的局部重试和恢复计数。",
    "", "| 组别 | 隐私验证通过 / 冻结隐私题 | 已观测恢复分片 / 已观测重试 |",
    "|---|---:|---:|",
    ...groups.map((group) => {
      const all = rows.filter((row) => row.group === group);
      const privacy = all.filter(({ task }) => task.id.startsWith("T3."));
      const recovery = all.filter(({ recoveredShards }) => recoveredShards !== null);
      const retries = recovery.reduce((sum, row) => sum + (row.shardRetries ?? 0), 0);
      return `| ${group} | ${privacy.filter(({ privacy }) => privacy === "passed").length}/${privacy.length} | ${retries ? recovery.reduce((sum, row) => sum + (row.recoveredShards ?? 0), 0) + "/" + retries : "—"} |`;
    }),
    "");
  const header = ["group", "task", "status", "elapsed_ms", "provider_tokens", "known_provider_tokens", "main_rpc_tokens",
    "child_input_tokens", "usage_status", "should_dispatch", "dispatch", "child_requests", "decisions", "decision_log",
    "reason", "privacy", "shard_retries", "recovered_shards", "source"];
  function cell(value: string | number | boolean | null) {
    const text = value === null ? "" : String(value);
    const safe = /^[=+\-@\t\r\n]/.test(text) ? "'" + text : text;
    return /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
  }
  const csvRows = rows.map((r) => [
    r.group, r.task.id, r.status, r.elapsedMs, r.providerTokens, r.knownProviderTokens, r.mainRpcTokens, r.childInputTokens,
    r.usageStatus, r.task.shouldDispatch, r.dispatch, r.childRequests, tally(r.decisions), r.decisionLog,
    r.reason, r.privacy, r.shardRetries, r.recoveredShards, r.source,
  ].map(cell).join(","));
  return { markdown: body.join("\n"), csv: [header.join(","), ...csvRows, ""].join("\r\n") };
}

async function main() {
  const { values } = parseArgs({ options: { runs: { type: "string" }, output: { type: "string" }, pilot: { type: "boolean" } } });
  const mode = values.pilot ? "pilot" : "formal";
  const report = await collectEvalReport(resolve(values.runs ?? join(evalRoot, "runs")), mode);
  const output = resolve(values.output ?? join(evalRoot, "report"));
  const stem = mode === "pilot" ? "pilot-report" : "evaluation-report";
  const { markdown, csv } = renderEvalReport(report);
  await mkdir(output, { recursive: true });
  await Promise.all([writeFile(join(output, stem + ".md"), markdown), writeFile(join(output, stem + ".csv"), csv)]);
  console.log(`${stem}: ${report.rows.filter(({ source }) => source).length}/${report.rows.length} rows with run artifacts`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
