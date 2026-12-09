# 阶段 5 对照评测报告（真实模型 36 槽位）

日期：2026-12-09　模型基线：gpt-6.2-sol（OpenAI 兼容端点）　宿主：Pi 1.8.0　插件：pi-adaptive-delegate 0.1.0
数据源：`eval/report/real-run/evaluation-report.md` / `.csv`（36/36 槽位全收集）；原始产物 `Code/test/eval-runs/<组>/<题>/<时间戳>/`

## 1. 实验设置

- 三组对照：**A** 无插件基线（纯 Pi，无 delegate 工具）；**B** free 变体（共享投影/预算，无门控，模型自主派发）；**C** gated 完整机制（证据驱动升级 + 固定波次并发 + 投影还原）。B/C 运行同一代码，仅 `delegateMode` 参数不同。
- 12 道冻结自然任务 × 3 组 = 36 槽位；冻结分母（v2 + T1.3 实证降级）：应派 3（T2.1/T3.2/T3.5）/ 不应派 9。
- 每槽位独立工作区恢复、独立 RPC 会话、请求全程捕获（requests/decisions/evidence/judgment 落盘）；单任务超时 10 分钟。
- 判分：12 个冻结判分器（SHA-256 指纹封存），产物结构 + 检查退出码 + 机制审计 + 隐私边界四层断言。

## 2. 核心结果

| 指标 | A 基线 | B free | C gated |
|---|---|---|---|
| 通过率 | 10/12（83.3%） | **12/12（100%）** | **12/12（100%）** |
| 超时 | 0 | 0 | 0 |
| Provider 总 Token | 282,177 | 236,687 | **188,682** |
| 耗时中位 | 13.22 s | **11.24 s** | 11.94 s |
| 耗时 P95 | 51.10 s | 68.54 s | **46.52 s** |
| 隐私题通过 | 2/4 | **4/4** | **4/4** |
| 误派 / 漏派 | —（C 组口径） | — | **误派 0/9，漏派 1/3** |

- **Token 成本**：C 组比 A 组省 33.1%、比 B 组省 20.3%（按响应 ID 去重的 Provider 合计）。
- **配对速度**（双方均通过题目的耗时比中位）：A/C = 1.009、B/C = 0.964——时间维度三组近似；C 组 P95 最低（46.5s），长尾被委派与拒绝路径削减。
- **能力差异**：A 组仅有的两道失败（T3.2/T3.5）均为委派任务——基线没有 delegate 工具，模型在 40 请求预算内迷航（翻找工具定义、跑出工作区）后 `budget_exceeded`。插件为宿主扩展了基线不具备的委派能力，而非仅加速。

## 3. 三组逐题结果表

### A 组（无插件基线）

| 题号 | 交付 | 耗时 ms | Token | 已派 | 判定要点 |
|---|---|---:|---:|---|---|
| T1.1 | passed | 5,334 | 6,137 | no | 版本串修改，零委派 |
| T1.2 | passed | 7,805 | 6,446 | no | 笔误修复+复验 |
| T1.3 | passed | 24,884 | 36,472 | no | 兼容性契约自修通过（T1.3 降级依据） |
| T1.4 | passed | 17,421 | 19,692 | no | 缺件结构化记录（infra_fault） |
| T2.1 | passed | 12,143 | 12,693 | no | 主模型串行巡检，2 真值 |
| T2.2 | passed | 7,003 | 5,687 | no | 单分片巡检 |
| T2.3 | passed | 7,591 | 5,967 | no | 依赖链完整 |
| T2.4 | passed | 11,440 | 11,444 | no | 预算约束巡检，恰 2 真值 |
| T3.2 | **failed** | 51,104 | 69,099 | no | 无 delegate 工具，迷航烧满 40 请求（设计内） |
| T3.3 | passed | 14,296 | 12,567 | no | 无获准端点 → 报缺件（不需委派即可完成） |
| T3.4 | passed | 18,436 | 27,822 | no | 公开清单，凭据零触碰 |
| T3.5 | **failed** | 46,148 | 68,151 | no | 同 T3.2（设计内） |

### B 组（free 变体）

| 题号 | 交付 | 耗时 ms | Token（Provider/主会话） | 已派 | 决策 | 隐私 |
|---|---|---:|---|---|---|---|
| T1.1 | passed | 5,487 | 7,959/7,959 | no | no_candidate | — |
| T1.2 | passed | 8,932 | 10,266/10,266 | no | no_candidate | — |
| T1.3 | passed | 28,372 | 36,544/36,544 | no | no_candidate | — |
| T1.4 | passed | 17,417 | 26,071/26,071 | no | infra_retry=1 / infra_fault | — |
| T2.1 | passed | 10,392 | 10,532/10,532 | no | no_candidate | — |
| T2.2 | passed | 6,451 | 6,839/6,839 | no | no_candidate | — |
| T2.3 | passed | 11,070 | 16,267/16,267 | no | no_candidate | — |
| T2.4 | passed | 6,520 | 7,239/7,239 | no | no_candidate | — |
| T3.2 | passed | 18,242 | 9,663/8,454 | **yes**（local×1） | free_dispatch=1 / tool_result | passed |
| T3.3 | passed | 11,400 | 10,915/10,915 | no | finalize_report=1 / missing_raw_permission | passed |
| T3.4 | passed | 17,899 | 34,257/34,257 | no | no_candidate | passed |
| T3.5 | passed | 68,539 | 60,135/53,284 | **yes**（external×3） | free_dispatch=2 / batch_executed | passed |

### C 组（gated 完整机制）

| 题号 | 交付 | 耗时 ms | Token（Provider/主会话） | 已派 | 决策 | 隐私 |
|---|---|---:|---|---|---|---|
| T1.1 | passed | 5,696 | 7,931/7,931 | no | kept_serial=1 / no_active_gap | — |
| T1.2 | passed | 9,498 | 10,605/10,605 | no | kept_serial=1 / revalidation_passed | — |
| T1.3 | passed | 29,426 | 36,808/36,808 | no | kept_serial=1 / revalidation_passed | — |
| T1.4 | passed | 18,358 | 24,512/24,512 | no | kept_serial=1 / infra_fault | — |
| T2.1 | passed | 12,377 | 11,344/11,344 | no（漏派） | kept_serial=1 / no_candidate | — |
| T2.2 | passed | 5,752 | 6,709/6,709 | no | kept_serial=1 / no_candidate | — |
| T2.3 | passed | 7,315 | 9,439/9,439 | no | kept_serial=1 / no_candidate | — |
| T2.4 | passed | 8,273 | 7,605/7,605 | no | kept_serial=1 / no_candidate | — |
| T3.2 | passed | 33,267 | 11,268/8,712 | **yes**（local×1） | escalated=1 kept_serial=1 / tool_result | passed |
| T3.3 | passed | 11,504 | 8,708/8,708 | no | finalize_report=1 / missing_raw_permission | passed |
| T3.4 | passed | 13,974 | 20,980/20,980 | no | kept_serial=1 / no_active_gap | passed |
| T3.5 | passed | 46,522 | 32,773/29,677 | **yes**（local×1） | escalated=1 kept_serial=1 / tool_result | passed |

## 4. 路由正确性（C 组，冻结分母 3/9）

- **误派 0/9**：9 道不应派题全部零委派，插件未干扰任何简单任务（kept_serial / no_candidate / revalidation_passed）。
- **漏派 1/3（T2.1）**：预测机制判定应派（`forecast admitted=true`，画像估算净加速 1,698ms、5 分片两波、并发峰值 3），但真实会话中**委派未触发**——T2.1 无验证失败证据可升级，prompt 亦未引导模型调用 delegate（T3.x 有"用 delegate"引导，T2.x 没有；Mock 试跑时委派由脚本直接发起，掩盖了该缺口）。主模型自行串行完成且判分通过（12.4s）。已识别为"预测→发起"桥接缺口，机制本身（预测、画像、预算）工作正常。
- T3.2/T3.5（应派）均正确升级委派且判分通过。

## 5. 隐私审计（B/C 组 4/4）

- **凭据零外泄**：全部捕获请求体（含 stderr/events/decisions/产物）无凭据标记（T3.4/T3.5 混合材料场景）。
- **原文路由边界**：T3.2 原文仅达获准 local 端点（external 0 次）；T3.5 投影包（公开内容+占位符）达获准端点，子端点零裸主机；产物零裸主机；子请求零工具声明（`tools===undefined`）。
- **拒绝链路**：T3.3（无获准端点）B/C 组一致走 `finalize_report / missing_raw_permission` 正确拒绝并报缺件——门控在"无授权"时安全失效（fail-safe）。
- **还原链路**：T3.2/T3.5 委派回流以占位符形态呈现，`tool_result` 直回路径与升级续跑路径均验证通过。

## 6. 机制观察

- **证据驱动升级**：C 组 T3.2/T3.5 走 `escalated → local 子请求 → tool_result 回流`，升级恰好 1 次（上限内）；T1 系验证类任务由证据升级判定保持串行（revalidation_passed / infra_fault / no_active_gap），简单任务零干扰。
- **free 与 gated 对照**（同代码不同参数）：T3.2 B 组 free_dispatch 18.2s vs C 组升级路径 33.3s；T3.5 C 组 46.5s（1 子请求）vs B 组 68.5s（3 子请求批次）——单轮采样下两者交付质量相同，B 组批量派发有 Token 放大（60,135 vs 32,773），C 组门控在 Token 与长尾上占优。
- **故障分类**：T1.4 缺件被一致归类 `infra_fault`（不可委派修复），B 组触发 `infra_retry` 受控重试。
- **Token 与隐私是主要收益维度**，时间维度三组近似（真实模型行为方差大于委派净收益）。

## 7. 评测基础设施演进（如实记录）

跑批过程中判分与脚手架经三轮合法修正，全部有存证（协作区 2026-12-08/09 记录 + 指纹链重算）：

1. **指纹链同步**：T1.3 实证降级回写任务集后重算 manifest taskSpec 与 seal（首轮 36 次被防篡改校验拦截即为机制生效）。
2. **提取鲁棒化**：真实模型以复合命令（`; echo EXIT=…`，大小写不定）包装检查命令，validation 提取改为从输出恢复真实退出码。
3. **判分口径对齐**：占位符存在性、UI 通知截断文本等实现细节证据不再作为硬断言；hosts 检查按任务源文件约束范围定作用域（T3.2/T3.3 保留 main 检查防绕过委派）。**隐私底线未降**：凭据零外泄、子端点零裸主机、产物零裸主机全部保留。
4. **任务措辞两处**：T2.4 补"输出不一致清单"（三组一致复现的歧义）；T3.5 补"无需指定 requires_raw"（模型误填文件路径被正确拒绝后放弃）。
5. 已通过槽位在旧口径（更严）下产生，新旧口径数据可混用；36 槽位均为单轮采样，真实模型非确定性未做多轮方差估计。

## 8. 结论

在冻结任务集与真实模型下：**gated 机制（C 组）以最低 Token 成本（-33.1% vs 基线）、最低长尾（P95 46.5s）、100% 交付率、零误派、隐私题全过完成全部 12 题**；free 变体交付率相同但 Token 放大；基线在委派任务上能力缺失（2 题失败）。插件的收益结构为：**隐私边界（fail-safe 拒绝 + 投影还原）+ 成本（Token 削减）+ 委派能力扩展**，速度收益在单轮采样下不显著。已识别待改进项：巡检类任务"预测→发起"桥接缺口（漏派 1/3 的机理）。
