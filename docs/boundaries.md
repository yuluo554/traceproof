# 边界与不宣称

## 活跃面（恒 5）

`agent-conflict` · `pipeline-run` · `rework-evidence` · `session-replay` · `tool-ops-attribution`

器官数量是边界，不因重写增减。新增能力一律注册为 verb，经 `src/verbs/registry.js` 显式登记。

## 已退场面（不重启）

R2.3d 退场的 5 个器官：`anonymity-collapse`、`archive-extraction`、`email-evidence`、
`hazard-triage`、`pattern-evidence`。它们的核心对象不是「Agent 的工作过程」（判据见
`docs/r2-organ-boundaries.md`），目录、样例、文档与测试已同批移除，本轮不恢复。

## 数据资产

64 个文件逐文件 sha256 冻结：`data/**`（52）、`src/traceproof/verbs/*/data/*.json`（7）、
`samples/r2-contract/**`（5）。`test/data-integrity.test.js` 把基线清单内建到 CI，漂移即红。
本轮只改代码组织与文档，不改规则包 / 参数包 / 合约样例内容。

## 证据口径

- 合成会话必须标 `synthetic=true`；不得拿合成证据冒充真实导出。
- 真实导出仍 `blocked`；无 5 域齐全包，无原始日志不得声明 `full_recompute`。
- 不替代专家论证，不宣称规范原文已核对；结论只对本工具声明的判据口径负责。

## 安全

未宣称安全审计通过。依赖面维持现状，不新增运行依赖；`lib/` 为 gitignored 构建产物，
不入库、不缓存。`plan/` 等过程文件已归档到 ops `_workspace/r3-archive/traceproof/`，
产品仓根目录只保留交付面。
