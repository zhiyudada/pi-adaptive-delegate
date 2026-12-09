# Pi Adaptive Delegate

Pi 按需委派扩展，要求 Node.js 22.19.0 或更新版本。以下章节按开发阶段 1–5 顺序组织：RPC 执行闭环、证据驱动局部升级、固定波次批量委派、分域投影与按权限还原、对照评测与交付。

## 安装与验收

在工程目录打开 PowerShell。

```powershell
npm.cmd install --registry=https://registry.npmjs.org/ --ignore-scripts --no-audit --no-fund
npm.cmd run build
npm.cmd run typecheck
npm.cmd test
```

默认跳过真实 Pi 用例。打开门控后运行正常完成、HTTP 500 失败、慢首字节、运行中取消及证据升级回归。真实 Pi 使用隔离配置和回环 Mock。Windows 单测还验证两级后代回收。

```powershell
$env:PI_RPC_E2E = "1"
npm.cmd test
npm.cmd run baseline
```

## 阶段 1 RPC 执行闭环与冷启动基线

### 手动冒烟

```powershell
pi -e .\src\index.ts --offline --no-session --no-extensions --no-skills --no-context-files --no-mcp --no-tools
```

启动后检查底部状态行显示 `Auto｜待命`，按 Ctrl+D 退出。

`src/config/` 提供数据边界和角色加载，按 `.pi/agents/` 的 frontmatter 名称查找。 `src/runtime/` 提供 RPC 执行器，`test/` 提供回归与 Mock，`dist/` 存放编译结果。

### 冷启动基线

采集命令连续启动并关闭 5 个全新 Pi 进程，每次关闭后清理临时配置。计时从创建进程到 `get_state` 核验通过。整批成功后写入 `eval/metrics-boot.jsonl`，一行对应一次启动。

```text
samples=5 min=333.61 ms median=356.33 ms max=410.11 ms
```

## 阶段 2 证据驱动局部升级

### 场景验收

1. 简单任务直接完成。子模型、收尾续跑与额外主模型轮次均为零。
2. 验证证据绑定执行前的版本。编辑使旧失败和旧通过过期，同范围在当前版本复验通过后清除待验收状态。迟到的旧版本失败会被丢弃。
3. 持续失败触发一次子代理升级和一次收尾续跑。只有同范围复验返回 exit 0 才记录 `revalidation_passed`。

故障隔离用例让回环 Mock 返回一次 HTTP 429，由主 Pi 重试。在打开门控后可用 `node --import tsx --test test/delegate.e2e.test.ts` 单跑阶段 2。冷启动采集见阶段 1 的 `npm.cmd run baseline`。

决策日志默认追加到 `eval/metrics-decisions.jsonl`，可用 `PI_ADAPTIVE_METRICS_PATH` 覆盖。每行保存时间、任务代际、决策、缺口 ID、预算快照与处置结果。缺口 ID 用固定哈希表示。用例各自写入独立日志。误派和漏派计算由预标注评测集提供分母。

### 委派配置

- `PI_ADAPTIVE_SUB_PROVIDER` 和 `PI_ADAPTIVE_SUB_MODEL` 选择子 Pi 的提供方和模型。
- `PI_ADAPTIVE_AGENT_DIR_ROOT` 指定隔离目录根。配置 `PI_ADAPTIVE_MOCK_BASE_URL` 后，每次派发会为 HTTP 回环 Mock 生成独立模型配置。也可在根目录提供子进程使用的 `models.json` 模板。
- 阶段 4 的投影派发统一使用无工具子会话。
- `PI_ADAPTIVE_MAX_ESCALATIONS` 和 `PI_ADAPTIVE_MAX_SETTLE_CONTINUATIONS` 控制每次用户运行的额度，默认各为 1。

工具结果按执行前的工作区版本记录。默认代际追踪观察 `edit` 和 `write` 的结果。收尾用 Pi 1.8.0 的 `agent_before_settle` 与边界提案格式追加 `custom_message`，请求 `continue: true`。子进程结果返回时复查任务、证据及宿主提供的取消信号。

## 阶段 3 批量委派

`delegate` 接受 `mode="batch"`，每个候选含 `item_id`、`objective`、`target_paths`、`acceptance_criteria` 和 `depends_on`。候选按只读任务处理，可用 `read_only: false` 声明不适用。每片只传入工作区内所选文件的快照，子 Pi 使用独立配置和无工具会话。准入拒绝会返回原因与 `authorized_main_serial`。

首跑按固定波次执行，等待该波全部进程退出后推进。失败分片可使用预留会话，在首跑结束后单独重试一次。结果按候选顺序返回，计时与预算集中在 `execution`。交互面板显示波次、分片和 Token，缺少真实回报的项按固定开销标记为估算。

阶段 3 回归覆盖以下场景。

1. 独立只读批次自动准入，按两波执行并合并全部结果。用相同回环模型延迟和文件快照另跑逐片串行对照。并行实测为准备、执行至子进程退出和合并三段之和。预测与实测数据保存在 `eval/batch-acceptance.json`，偏差百分比以预测值为分母。
2. 单分片或固定开销超预算时返回 `too_few_items` 或 `over_budget`。主 Pi 顺序完成候选，子会话数量为零。
3. 一个分片失败后使用新会话重试。其余结果保留，总启动数受会话预留限制。

```powershell
$env:PI_RPC_E2E = "1"
npm.cmd run baseline
npm.cmd run calibrate
node --import tsx --test test/batch.e2e.test.ts test/batch-acceptance.e2e.test.ts
```

校准命令在一个隔离 Pi 中串行验证 5 个只读样例。启动和串行样本默认持久追加到工程内的 `eval/metrics-latency.jsonl`，目录按需创建，已有记录会保留。可选的 `PI_ADAPTIVE_LATENCY_PATH` 用于指定其他位置。首次准入还需已有的实测波次最慢值，可通过画像的 `recordWave` 写入校准波次。派发后会持续追加实测启动、波次、准备和合并耗时。

批量配置通过 `PI_ADAPTIVE_MAX_CONCURRENCY`、`PI_ADAPTIVE_MIN_NET_SPEEDUP_MS`、`PI_ADAPTIVE_RETRY_RESERVE_RATIO`、`PI_ADAPTIVE_COLLAB_OVERHEAD_BUDGET_TOKENS` 和 `PI_ADAPTIVE_TOK_OVERHEAD` 设置。准备和合并的初始估算可用 `PI_ADAPTIVE_T_PREP_MS` 与 `PI_ADAPTIVE_T_MERGE_MS` 设置。

## 阶段 4 投影与会话命令

通过 `PI_ADAPTIVE_POLICY_PATH` 指定可信的本地策略。已受信项目可使用 `.pi/adaptive-delegate/policy.json`。策略按实际 `provider`、`baseUrl` 和 `model` 匹配。可分别用 `PI_ADAPTIVE_AGENTS_DIR` 与 `PI_ADAPTIVE_ROLE` 指定角色目录和角色，其 `context_scope` 约束文件快照。

单任务和批次分片可声明 `requires_raw`。自动升级可用 `PI_ADAPTIVE_REQUIRES_RAW_FIELDS` 提供逗号分隔的要求。缺权时优先尝试可用的获准本地端点。无法满足时先收尾并报告缺权。

单任务、批次和自动升级均以投影材料启动。子 Pi 报告的端点须与投影使用的三元组一致。模型侧结果保留占位，本地状态栏可展示获准还原的内容。占位完整性违例以 `placeholder_integrity_violated` 标记失败。

- `/delegate status` 查看角色、端点档位、当前模式、任务预算与会话决策计数。
- `/delegate mode auto|dry-run|off` 切换会话模式。dry-run 仅给出决策与投影预览，子会话和子模型请求均为零。off 停止派发。
- `/delegate profile` 查看本地画像。`/delegate profile reset` 显式清除校准样本并保留派发观测。

在 PowerShell 中设置 `$env:PI_RPC_E2E = "1"` 后，运行 `node --import tsx --test test/delegate.e2e.test.ts` 可复跑投影闭环和零请求预览。

### 请求体验收

回归从回环 Mock 读取主、子和获准本地端点的完整请求体。已知且只有占位授权的子端点只收到选中文件和占位符。主 Pi 的续跑首个请求仍携带占位符，本地状态栏恢复合成原值。验证工具的调用和结果先占两次 HTTP 请求，因此续跑首个请求是记录中的第 3 次主请求。

用例还覆盖占位符改写后的失败记录、必需原文改派和缺权收尾、dry-run 零派发、禁用工具声明，以及 `status`、`mode`、`profile` 回归。

```powershell
$env:PI_RPC_E2E = "1"
npm.cmd test
$env:PI_ADAPTIVE_CAPTURE_PRIVACY_AUDIT = "1"
node --import tsx --test test/delegate.e2e.test.ts
```

仅开启捕获开关后，五个合成场景会向 `eval/phase4-acceptance.jsonl` 追加可复算证据。每行含场景名、各端点的原样请求体、决策日志及本地 UI 事件。请求头不在证据中。获准本地请求与本地 UI 中的合成原值可用来核对授权边界。

## 阶段 5 评测脚手架

冻结题目、判分器、真值和画像输入以 SHA-256 核验。启动器为每次运行创建独立工作区，保存请求体、判分 JSON、决策日志、RPC 事件和本地展示。三组共用锁定的 Pi 1.8.0 RPC 宿主、基础工具与限额。A 无委派扩展，B 装载 `free` 入口由主模型显式派发，C 装载 `gated` 入口并以 auto 启动。B/C 共用投影、端点改派、凭据处理、隔离执行与硬预算。B 的批次保留依赖顺序和并发槽上限，子代理仅能基于只读快照给出建议。

```powershell
node scripts/verify-eval-fixture.mjs
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/restore-fixture.ps1 -Task T2.1 -OutputRoot test/.eval-work
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-task.ps1 -Group C -Task T2.1 -Mock -OutputRoot test/.eval-work
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-task.ps1 -Group B -Task T3.5 -Mock -OutputRoot test/.eval-work
```

`-Mock` 用于本地测试，固定用量记为缺失。正式跑批由用户前台执行。准备一个工作区外的本地 JSON 配置，字段为 `model` 和 `endpoints`。其中 `endpoints.main`、`endpoints.external` 各含 `baseUrl`（OpenAI Chat Completions 兼容 API 根，例如以 `/v1` 结尾）及可选 `apiKey`，T3.2 另需 `endpoints.local`。所有组使用同一模型标识。真实密钥只由本地中继进程用于认证，记录内无认证请求头。

仓库内提供脱敏模板 `eval/pi-eval.example.json`（与真实配置同构，不含真实凭据）。把模板复制到工作区外（如 `C:/private/pi-eval.json`），填入真实 `model`、`baseUrl` 与 `apiKey` 后按上述命令使用；`main`、`external`、`local` 三个端点可各持不同密钥。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-task.ps1 -Group C -Task T1.3 -NoDelegate -Config C:/private/pi-eval.json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-task.ps1 -Group C -Task T2.1 -Config C:/private/pi-eval.json
```

`-NoDelegate` 仅用于 T1.3 单代理难度试跑。B 由 `-Group B` 固定选择自由委派入口。省略 `-OutputRoot` 时，记录写入 `eval/runs/<group>/<task>/<run-id>/`。`judgment.json` 是任务判分，`evidence.json` 保存运行状态与机制证据。

每轮从冻结画像的副本开始。`profile-seed.jsonl` 留作输入证据，插件写入运行私有的 `profile-working.jsonl`，采集器另导出 `profile-dispatch.jsonl`。评测快照不充当进程级安全沙箱。每轮的 provider 用量按响应 ID 去重，缺失单列。共用限额按已收到的用量守卫，正在流式生成的响应仍可能超额。

### 汇总报表

```powershell
npm run report
npm run report -- --pilot --runs test/.eval-work --output eval/report/example
```

默认从 `eval/runs/` 读取每组每题最近一轮正式记录，写入 `eval/report/evaluation-report.md` 和 `.csv`。脚本化 Mock 由 `--pilot` 单独汇总。正式报表保留 36 个任务位置、失败、超时和缺失。C 的误派与漏派按子模型请求和冻结的 4／8 预标注计算，同时列出无法判定数与 `escalated` 日志条数。Provider 总 Token 与 Pi RPC 主会话 Token 各自展示，Mock 用量记为缺失。

### Windows CI 与本地安装

Windows 工作流使用 `windows-latest`、Node 24 和 npm 缓存。`push` 与 `pull_request` 依次执行 `npm ci`、`npm run typecheck`、`npm run build`、`npm test`。默认回归跳过 `PI_RPC_E2E` 用例。GitHub Actions 从仓库根目录加载 `.github/workflows/`，将本工程作为仓库根目录时可直接使用自带工作流。

本地安装使用 Pi Coding Agent 1.8.0。已有发布包时，从工程目录解包到长期保留的位置，然后运行 `pi install`。Pi 记录该目录的绝对路径，后续从原目录加载。

```powershell
$installRoot = Join-Path $PWD 'release/local-0.1.0'
New-Item -ItemType Directory -Force $installRoot | Out-Null
tar.exe -xf .\release\pi-adaptive-delegate-0.1.0.tgz -C $installRoot
$localPackage = Join-Path $installRoot 'package'
pi install $localPackage
pi list
pi remove $localPackage
```

验证安装时可在各条 `pi` 命令中使用 `pi --agent-dir <独立目录> ...`。启动 Pi 后可执行 `/delegate status` 查看扩展。发布包通过 Pi 的扩展加载器显式装载 `src/index.ts`，宿主提供 `@earendil-works/pi-coding-agent` 和 `typebox`。

从源码重打包时执行以下命令。`prepack` 会先编译检查，归档包含扩展源码和包清单。测试及评测数据留在源码工程中。

```powershell
npm ci
New-Item -ItemType Directory -Force release | Out-Null
npm pack --pack-destination release
```

正式 36 次评测的启动方式和结果汇总见[阶段 5 评测脚手架](#阶段-5-评测脚手架)。本地完整回归可设置 `$env:PI_RPC_E2E='1'` 后运行 `npm test`。

## 本地生成的证据文件

`eval/metrics-boot.jsonl`、`eval/phase4-acceptance.jsonl` 与 `test/`、`eval/runs/` 下的运行产物由命令本地生成，含本机绝对路径，不随仓库分发。冷启动基线用 `npm run baseline` 重新生成；阶段 4 证据在设置 `$env:PI_ADAPTIVE_CAPTURE_PRIVACY_AUDIT = "1"` 后重跑 `test/delegate.e2e.test.ts` 重新生成。

## License

以 [MIT](LICENSE) 协议发布。
