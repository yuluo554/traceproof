# 契约

## 判定与退出码

- 账本记录 verdict 闭集：`claim` / `refuted` / `inconclusive`。
- 无痕迹节点**不下** `refuted`；节点不完整降级 `inconclusive`，并写明缺失项。
- case 报告四态：`claim` / `refuted` / `inconclusive` / `not_checked`，互不混用。
- 退出码：`0` 无阻断 / `1` 有阻断或必需主张不可判 / `2` 输入不合法 / `3` 契约违约。
- 必需 5 项主张缺一即 rc3，分母不缩小、不按合成与否放宽。

## 产物

| 产物 | 关键字段 | 口径 |
|---|---|---|
| `*.manifest.json` | `source.sha256`、`events`、`coverage`、`gaps`、`synthetic` | 入账快照，先脱敏后落盘 |
| `*.bundle.json` | `status`、`timeline`、`claims_matrix`、`raw_included` | blocked 如实 blocked，不伪装通过 |
| `*.verify.json` | `scope`、`recompute`、`integrity`、`semantics`、`result` | `full_recompute` 必须真实重算 |

`full_recompute` 只有在原始日志在场时才允许；否则只能 `bundle_integrity_only`。
同一输入 + 同一 `--alias-key` 两次 build / verify 字节一致；别名 key 不写入任何对象。

## 脱敏红线

- `raw_included=false`
- 泄漏检查 `findings=0`
- `trusted_bundle_results=false`
- 合成证据 `synthetic=true`
- 原始值在入账那一刻就别名化，不存在「先入库再打码」

## Schema

四份 draft-07 schema 唯一存放于 `docs/schemas/`，由 `src/verbs/case/schema.js`
读取，不复制、不改写：`trace-manifest` / `claims` / `evidence-bundle` / `bundle-verify`。

## 黄金对撞（G2）

固定 `--alias-key r3-golden-key` 时：

- `check session-replay`：3 条全 claim，证据节点 `s-s2r-1#2#call-s2r-2`，rc0。
- `case ingest`：14 lines / 6862 B / `source.sha256=12517fce…`，tools=6 / pairs=6，rc0。
- `case prove`：5 条（claim=2 refuted=1 inconclusive=0 not_checked=2），rc1。
- `case bundle build`：`status=blocked`、20 events / 5 rows，rc1。
- `case bundle verify`：`full_recompute` / `integrity=ok` / `semantics=ok` / `result=match`，rc1，
  bundle sha256 `d45c5b6d3f340ad98c72f2f839b53e4b14fa3d1039f2aa6df16e238d08ea4eeb`。
