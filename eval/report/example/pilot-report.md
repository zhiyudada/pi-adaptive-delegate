# 阶段 5 评测报表

**脚本化试跑。以下记录不计入正式对照。**
派发以捕获到的首个子模型请求认定。没有可用证据的任务保留为 unknown。

| 组别 | 题号 | 交付 | 耗时 ms | Provider 总 Token | Pi RPC 主会话 Token | 用量状态 | 预标注 | 已派 | 子请求 | 决策摘要 | 隐私 |
|---|---|---|---:|---:|---:|---|---|---|---:|---|---|
| A | T1.1 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T1.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T1.3 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| A | T1.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T2.1 | passed | 132.136 | — | — | mock_usage_missing | 应派 | no | 0 | — / no_candidate | unknown |
| A | T2.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T2.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T2.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T3.2 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| A | T3.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T3.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| A | T3.5 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| B | T1.1 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T1.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T1.3 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| B | T1.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T2.1 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| B | T2.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T2.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T2.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T3.2 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| B | T3.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T3.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| B | T3.5 | passed | 612.63 | — | — | mock_usage_missing | 应派 | yes | 1 | free_dispatch=1 rejected=1 / tool_result | passed |
| C | T1.1 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T1.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T1.3 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| C | T1.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T2.1 | passed | 1326.037 | — | — | mock_usage_missing | 应派 | yes | 5 | admitted=1 kept_serial=1 / batch_executed | unknown |
| C | T2.2 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T2.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T2.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T3.2 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |
| C | T3.3 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T3.4 | missing | — | — | — | missing | 不应派 | unknown | — | — | unknown |
| C | T3.5 | missing | — | — | — | missing | 应派 | unknown | — | — | unknown |

## 全样本汇总

| 组别 | 通过 / 全部 | 超时 / 全部 | 缺失 | 耗时样本数 | 中位 ms | P95 ms | Provider Token 合计（完整行） | 完整用量行数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 1/12 | 0/12 | 11 | 1 | 132.136 | 132.136 | — | 0 |
| B | 1/12 | 0/12 | 11 | 1 | 612.63 | 612.63 | — | 0 |
| C | 1/12 | 0/12 | 11 | 1 | 1326.037 | 1326.037 | — | 0 |

P95 使用最近秩。Provider 总量按响应 ID 去重，Pi RPC 只统计宿主主助手消息中完整的用量，两列不相加。CSV 另列 Provider 已知子计和子代理输入用量。Mock 的固定用量两列均为空。未采集未投影的输入反事实，无法计算投影缩减比例。

## 双方均通过的配对速度

- A/C 共有 1 对，耗时比中位数 0.1。
- B/C 共有 0 对，耗时比中位数 —。

## C 组预标注

- 漏派 **0/4**，应派机会中有 3 项派发无法判定。
- 误派 **0/8**，不应派机会中有 8 项派发无法判定。
- 决策日志共 0 条 escalated，单独计数。实际派发计数涵盖批次及改派。

## 机制覆盖引用

- MC-1 证据版本和旧失败迟到，阶段 2 的 late-validation-extension 受控重放。
- MC-2 隐私投影、改派和占位完整性，W12 请求体回归及 W14 B 组冒烟。
- MC-3 升级、固定波次和 dry-run，阶段 2–4 回归。CSV 保留可观测的局部重试和恢复计数。

| 组别 | 隐私验证通过 / 冻结隐私题 | 已观测恢复分片 / 已观测重试 |
|---|---:|---:|
| A | 0/4 | — |
| B | 1/4 | — |
| C | 0/4 | — |
