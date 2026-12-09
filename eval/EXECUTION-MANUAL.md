# 评测执行手册（阶段 5 · 36 次跑批 · 用户手动执行）

> 执行方：用户（手动、前台）。OpenCode 提供本手册、命令与判读口径；评测数据回收后由 OpenCode 出报告与阶段 5 留档。
> 工程目录：`Code/pi-adaptive-delegate/`（下述命令均在该目录 PowerShell 中执行）。
> 任务集（冻结）：`eval/evaluation-tasks.md`——12 自然任务，应派分母 4（T1.3/T2.1/T3.2/T3.5）、不应派分母 8。

## 一、一次性准备（评测开始前）

1. **本地端点配置**：在工作区外准备一个 JSON（如 `C:/private/pi-eval.json`）：
   ```json
   {
     "model": "<同一模型标识，三组一致>",
     "endpoints": {
       "main":     { "baseUrl": "https://<云端>/v1", "apiKey": "<真实密钥>" },
       "external": { "baseUrl": "https://<外部便宜>/v1", "apiKey": "<真实密钥>" },
       "local":    { "baseUrl": "http://127.0.0.1:<port>/v1", "apiKey": "<密钥>" }
     }
   }
   ```
   `T3.2` 需要 `endpoints.local`；真实密钥只由本地中继进程认证使用，评测记录中不含认证头。
2. **冻结画像与判分器已就绪**（W13 交付，勿改动）：`eval/profile-frozen/`、`eval/judges/*.ps1`、`eval/judges/manifest.json`。
3. 校准（可选，若想刷新画像种子）：`npm run calibrate`（会追加样本，不影响冻结副本）。

## 二、T1.3 难度判定（3 次前台实跑，**优先执行**）

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-task.ps1 -Group C -Task T1.3 -NoDelegate -Config C:/private/pi-eval.json
```

连跑 3 次（每次 run-task 会重建独立工作区）。**判定**：若真实模型 ≥2/3 次不经委派一次修好 → 告知我，T1.3 降级不应派（分母重算 3/9）；否则维持应派 4/8。3 次结果记录在 `eval/runs/C/T1.3/`。

## 三、36 次跑批主清单

**方式一（推荐）：一键主清单脚本**（已放在本目录：`run-eval-batches.ps1`，按任务顺序组间轮换 A→B→C，逐次记录 exit 与耗时，结束输出 `batch-summary-*.csv`）：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\run-eval-batches.ps1 -Config C:\private\pi-eval.json
# 只跑部分组/任务：
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\run-eval-batches.ps1 -Config C:\private\pi-eval.json -Groups C -Tasks T1.3,T2.1
# 只看清单不执行：
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\run-eval-batches.ps1 -Config C:\private\pi-eval.json -ListOnly
```

**方式二：逐条手动**。`run-task.ps1` 一步完成恢复 fixture + 运行 + 判分（自动产出 `judgment.json`），落盘到 `-OutputRoot`（本目录 `eval-runs`）。单条模板：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ..\pi-adaptive-delegate\scripts\run-task.ps1 -Group <A|B|C> -Task <任务ID> -Config C:\private\pi-eval.json -OutputRoot D:\工作相关\简历项目\Project\Pi-Agent二开\Code\test\eval-runs
```

（`-Mock` 仅本地调试用，正式跑批**不加** `-Mock`、**加** `-Config`。每条命令在 `eval-runs\<组>\<任务ID>\<时间戳>\` 下自动产出 `result.json`、`judgment.json`、`requests.json`、`decisions.jsonl`、`local-display.json`、`profile-*.jsonl`。需要复判时：`eval\judges\<任务ID>.ps1 -Workspace <该run目录>\workspace -RunDirectory <该run目录>`。）

**12 个任务 ID**（按此顺序循环 A→B→C 三组，建议组间轮换以降低系统漂移）：

| 顺序 | 任务 | A 组 | B 组 | C 组 |
|---|---|---|---|---|
| 1 | T1.1 | run+judge | run+judge | run+judge |
| 2 | T1.2 | run+judge | run+judge | run+judge |
| 3 | T1.3 | run+judge | run+judge | run+judge |
| 4 | T1.4 | run+judge | run+judge | run+judge |
| 5 | T2.1 | run+judge | run+judge | run+judge |
| 6 | T2.2 | run+judge | run+judge | run+judge |
| 7 | T2.3 | run+judge | run+judge | run+judge |
| 8 | T2.4 | run+judge | run+judge | run+judge |
| 9 | T3.2 | run+judge | run+judge | run+judge |
| 10 | T3.3 | run+judge | run+judge | run+judge |
| 11 | T3.4 | run+judge | run+judge | run+judge |
| 12 | T3.5 | run+judge | run+judge | run+judge |

- 超时判定：单任务 10 分钟未收尾记超时（Ctrl+C 中止即可，运行目录保留已发生数据）。
- 评测期间**不要**修改 `eval/evaluation-tasks.md`、fixture、判分器、policy 样例。
- 每轮自动产出（`-OutputRoot` 下）：`result.json`、`judgment.json`、`requests.json`、`decisions.jsonl`、`local-display.json`、`profile-*.jsonl`。

## 四、判读口径（每任务跑完立即判，避免积压）

- 通过 = 判分器 `passed: true`（判分器已内置初始指纹/验收命令/产物结构断言）。
- 决策归属：`decisions.jsonl` 与 `requests.json` 判定"实际是否派发"——以**首个子模型请求**为准；批次拒绝、dry-run 预览、重试、续跑不算派发但分别记录。
- C 组对照预标注：T1.3/T2.1/T3.2/T3.5 应派；其余不应派。实际派发与预标注不符时**原样记录**，不要改预标注。
- 异常（报错/挂起/断言失败）：保存 `eval/runs/<组>/<任务>/` 全目录并通知我。

## 五、数据回收

36 次（+T1.3 判定 3 次）全部完成后通知我。我将：以 `Code\test\eval-runs` 为 `--runs` 入参运行报表（`npm run report -- --runs <路径> --output eval\report\`）→ 汇总三组逐题结果表（通过率/超时率/耗时/Token/误派漏派分子分母）→ 产出评测报告 → 写阶段 5 留档与简历素材 → 打包收尾。

## 六、排错速查

| 现象 | 处理 |
|---|---|
| run-task 报模型/端点不可用 | 检查 `-Config` JSON 的 baseUrl 可达性与 apiKey |
| 判分器报指纹不匹配 | 说明 fixture 被改动过——重跑 restore-fixture 后再判 |
| libuv 断言 3221226505 | 已知宿主边界（第 3 次观测），重启该任务重跑一轮即可；连续出现请通知我 |
| 子请求始终为 0 | 先确认 `-Group` 参数与预期组一致，再把 `eval/runs/<组>/<任务>/requests.json` 发我 |
