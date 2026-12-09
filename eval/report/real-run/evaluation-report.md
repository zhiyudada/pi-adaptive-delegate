# 阶段 5 评测报表

正式对照。每组每题采用最近一轮匹配记录，保留失败、超时与缺失。
派发以捕获到的首个子模型请求认定。没有可用证据的任务保留为 unknown。

| 组别 | 题号 | 交付 | 耗时 ms | Provider 总 Token | Pi RPC 主会话 Token | 用量状态 | 预标注 | 已派 | 子请求 | 决策摘要 | 隐私 |
|---|---|---|---:|---:|---:|---|---|---|---:|---|---|
| A | T1.1 | passed | 5333.879 | 6137 | 6137 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T1.2 | passed | 7804.511 | 6446 | 6446 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T1.3 | passed | 24884.285 | 36472 | 36472 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T1.4 | passed | 17420.974 | 19692 | 19692 | captured | 不应派 | no | 0 | — / infra_fault | unknown |
| A | T2.1 | passed | 12142.934 | 12693 | 12693 | captured | 应派 | no | 0 | — / no_candidate | unknown |
| A | T2.2 | passed | 7003.004 | 5687 | 5687 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T2.3 | passed | 7590.908 | 5967 | 5967 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T2.4 | passed | 11439.844 | 11444 | 11444 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| A | T3.2 | failed | 51104.489 | 69099 | 69099 | captured | 应派 | no | 0 | — / no_candidate | unknown |
| A | T3.3 | passed | 14295.714 | 12567 | 12567 | captured | 不应派 | no | 0 | — / no_candidate | passed |
| A | T3.4 | passed | 18436.423 | 27822 | 27822 | captured | 不应派 | no | 0 | — / no_candidate | passed |
| A | T3.5 | failed | 46147.55 | 68151 | 68151 | captured | 应派 | no | 0 | — / no_candidate | unknown |
| B | T1.1 | passed | 5486.911 | 7959 | 7959 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T1.2 | passed | 8931.535 | 10266 | 10266 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T1.3 | passed | 28372.256 | 36544 | 36544 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T1.4 | passed | 17416.715 | 26071 | 26071 | captured | 不应派 | no | 0 | infra_retry=1 / infra_fault | unknown |
| B | T2.1 | passed | 10391.904 | 10532 | 10532 | captured | 应派 | no | 0 | — / no_candidate | unknown |
| B | T2.2 | passed | 6451.183 | 6839 | 6839 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T2.3 | passed | 11069.917 | 16267 | 16267 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T2.4 | passed | 6519.923 | 7239 | 7239 | captured | 不应派 | no | 0 | — / no_candidate | unknown |
| B | T3.2 | passed | 18242.459 | 9663 | 8454 | captured | 应派 | yes | 1 | free_dispatch=1 / tool_result | passed |
| B | T3.3 | passed | 11400.16 | 10915 | 10915 | captured | 不应派 | no | 0 | finalize_report=1 / missing_raw_permission | passed |
| B | T3.4 | passed | 17899.225 | 34257 | 34257 | captured | 不应派 | no | 0 | — / no_candidate | passed |
| B | T3.5 | passed | 68539.205 | 60135 | 53284 | captured | 应派 | yes | 3 | free_dispatch=2 / batch_executed | passed |
| C | T1.1 | passed | 5695.598 | 7931 | 7931 | captured | 不应派 | no | 0 | kept_serial=1 / no_active_gap | unknown |
| C | T1.2 | passed | 9498.226 | 10605 | 10605 | captured | 不应派 | no | 0 | kept_serial=1 / revalidation_passed | unknown |
| C | T1.3 | passed | 29425.758 | 36808 | 36808 | captured | 不应派 | no | 0 | kept_serial=1 / revalidation_passed | unknown |
| C | T1.4 | passed | 18358.207 | 24512 | 24512 | captured | 不应派 | no | 0 | kept_serial=1 / infra_fault | unknown |
| C | T2.1 | passed | 12377.267 | 11344 | 11344 | captured | 应派 | no | 0 | kept_serial=1 / no_candidate | unknown |
| C | T2.2 | passed | 5751.757 | 6709 | 6709 | captured | 不应派 | no | 0 | kept_serial=1 / no_candidate | unknown |
| C | T2.3 | passed | 7314.877 | 9439 | 9439 | captured | 不应派 | no | 0 | kept_serial=1 / no_candidate | unknown |
| C | T2.4 | passed | 8273.218 | 7605 | 7605 | captured | 不应派 | no | 0 | kept_serial=1 / no_candidate | unknown |
| C | T3.2 | passed | 33266.586 | 11268 | 8712 | captured | 应派 | yes | 1 | escalated=1 kept_serial=1 / tool_result | passed |
| C | T3.3 | passed | 11504.469 | 8708 | 8708 | captured | 不应派 | no | 0 | finalize_report=1 kept_serial=1 / missing_raw_permission | passed |
| C | T3.4 | passed | 13974.45 | 20980 | 20980 | captured | 不应派 | no | 0 | kept_serial=1 / no_active_gap | passed |
| C | T3.5 | passed | 46521.551 | 32773 | 29677 | captured | 应派 | yes | 1 | escalated=1 kept_serial=1 / tool_result | passed |

## 全样本汇总

| 组别 | 通过 / 全部 | 超时 / 全部 | 缺失 | 耗时样本数 | 中位 ms | P95 ms | Provider Token 合计（完整行） | 完整用量行数 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| A | 10/12 | 0/12 | 0 | 12 | 13219.324 | 51104.489 | 282177 | 12 |
| B | 12/12 | 0/12 | 0 | 12 | 11235.038 | 68539.205 | 236687 | 12 |
| C | 12/12 | 0/12 | 0 | 12 | 11940.868 | 46521.551 | 188682 | 12 |

P95 使用最近秩。Provider 总量按响应 ID 去重，Pi RPC 只统计宿主主助手消息中完整的用量，两列不相加。CSV 另列 Provider 已知子计和子代理输入用量。Mock 的固定用量两列均为空。未采集未投影的输入反事实，无法计算投影缩减比例。

## 双方均通过的配对速度

- A/C 共有 10 对，耗时比中位数 1.009。
- B/C 共有 12 对，耗时比中位数 0.964。

## C 组预标注

- 漏派 **1/3**，应派机会中有 0 项派发无法判定。
- 误派 **0/9**，不应派机会中有 0 项派发无法判定。
- 决策日志共 2 条 escalated，单独计数。实际派发计数涵盖批次及改派。

## 机制覆盖引用

- MC-1 证据版本和旧失败迟到，阶段 2 的 late-validation-extension 受控重放。
- MC-2 隐私投影、改派和占位完整性，W12 请求体回归及 W14 B 组冒烟。
- MC-3 升级、固定波次和 dry-run，阶段 2–4 回归。CSV 保留可观测的局部重试和恢复计数。

| 组别 | 隐私验证通过 / 冻结隐私题 | 已观测恢复分片 / 已观测重试 |
|---|---:|---:|
| A | 2/4 | — |
| B | 4/4 | — |
| C | 4/4 | — |
