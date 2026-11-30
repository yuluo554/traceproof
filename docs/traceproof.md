# traceproof · 内核契约（Stage 1）

> 本页是 `src/traceproof/` 的唯一说明处。契约字段、退出码、目录形状与
> `clauseproof` / `byteproof` / `speccalc` 共用一份 `SKELETON-SPEC`；本页只写
> **traceproof 自己的那一列**（取证账本 + 痕迹节点 + 脱敏前置）。

## 1. 这个产品回答什么

给定一组「主张」（claim）和一份会话痕迹，逐条判断它到底有没有被痕迹支持：
`claim`（有支撑）/ `refuted`（被痕迹推翻）/ `inconclusive`（痕迹不足以判定）。

它不做的事：不带自己的 CLI、不读时钟、不联网、不修改输入工件。

## 2. 唯一入口

```text
traceproof list                          # 列出器官（slug / 版本 / 摘要）
traceproof check <slug> --input <file>   # 跑一个器官
traceproof check <slug> --input -        # stdin
traceproof --version
```

可执行入口只有 `bin/traceproof` 一个（`package.json` 的 `bin` 只登记它）。
器官（verb）签名固定：

```ts
evaluate(subject: Record<string, unknown>, basis: Basis): Iterable<LedgerRecord>
```

## 3. 取证账本（本产品的 record 类型）

| 字段 | 含义 |
|---|---|
| `id` | 稳定键：`<claim_id>@<session>#<turn>#<tool_call>`（无节点为 `@-`） |
| `verdict` | `claim` / `refuted` / `inconclusive` |
| `message` | 人读结论；降级时必须写明缺失项 |
| `basis_ref` | `{session_id, turn, tool_call_id, quote}`；无节点为 `null` |
| `evidence` | 机器可读证据（**入账时已脱敏**） |

`refuted` 是唯一阻断级。

## 4. 四条内核约束（违反即退出码 3）

1. **无痕迹节点不下 `refuted`**：`basis_ref` 为空即 `ContractError`。
2. **节点不完整就降级**：缺 `turn` 或 `tool_call_id` -> 降级 `inconclusive`，
   `message` 追加「痕迹节点不完整：缺 …」；痕迹包自身缺版本 -> 直接契约违约。
3. **脱敏前置**：`evidence` 在 `makeRecord` 内部就被深拷贝 + 按键名脱敏，
   器官没有「先入库再打码」的通路（`MASK = "***"`）。
4. **输出确定性**：`--json` 无时间戳、无绝对路径、字段顺序固定；同输入两次运行字节一致。

## 5. 退出码

| 码 | 含义 | 本产品的触发点 |
|---|---|---|
| 0 | 无阻断性结论 | 全部 `claim` / `inconclusive` |
| 1 | 存在阻断性结论 | 至少一条 `refuted` |
| 2 | 输入不合法 | 输入文件缺失/非法 JSON/缺 `input_fields` 声明键 |
| 3 | 契约违约 | 无节点下 `refuted`、痕迹包版本缺失、节点缺失（`NodeMissing`）、器官不存在 |

## 6. 加一个器官

```text
src/traceproof/verbs/<slug>/index.ts   # register({slug, version, summary,
                                       #           input_fields, evaluate})
src/traceproof/verbs/index.ts          # 把目录名加进 BUILTIN_MODULES（显式清单）
test/<slug>.test.js                    # 该器官的无损测试
docs/<slug>.md                         # 输入 / 规则 / 输出示例
```

**显式清单而不是目录扫描**：扫描式加载会把「器官忘了登记」变成静默空跑。

## 7. 与 SKELETON-SPEC 的两处命名差异（有意为之）

| 差异 | 原因 |
|---|---|
| 依据模块叫 `core/trace-index.ts`（其余三产品叫 `basis`） | 本产品的依据是**痕迹索引**而非条文库；导出符号仍是 `Basis` / `NodeMissing` / `ref()`，契约面一致 |
| 账本类型叫 `LedgerRecord` | TypeScript 里 `Record` 是内置工具类型，直接占用会污染类型面 |

## 8. 示例（活跃面 5 个核心器官：`agent-conflict` / `pipeline-run` / `rework-evidence` / `session-replay` / `tool-ops-attribution`）

```console
$ traceproof list
agent-conflict               0.0.4      多 agent 并行冲突取证：文件 / 区块 / 符号三级判据，逐条核对主张
pipeline-run                 0.2.2      流水线运行取证：定义校验 / 确定性编译 / 运行事件折叠，逐条核对主张
rework-evidence              0.2.0      会话返工取证：版本链/编辑计数、Read:Edit 比与重复造轮子候选，并逐条核对主张
session-replay               0.1.1      会话回归取证：切 bug-fix episode、还原修复 diff，并逐条核对主张
tool-ops-attribution         0.2.0      工具调用运行取证：两级聚合失败率 / token / 耗时，规则归因失败模式并核对删换建议

$ traceproof check session-replay --input samples/session-replay.json \
                                  --basis samples/session-replay-traces.json
traceproof :: session-replay 0.1.1 :: session-replay.json
[claim] episode-verified — 主张「episode=present」被会话痕迹支持 :: s-s2r-1#2#call-s2r-2
…
合计 3 条，阻断 0 条（claim=3 refuted=0 inconclusive=0）        # 退出码 0

$ traceproof check no-such --input samples/session-replay.json
VerbMissing: 未注册的器官：no-such          # 退出码 3
```

器官逐个迁入时，本页的「器官表」按 `_workspace/target-map-20261125.tsv` 的 ④traceproof
行补齐（每个器官一页 `docs/<slug>.md`）。**R2.3d 起归档 5 个非会话器官已退场**
（`anonymity-collapse` / `archive-extraction` / `email-evidence` / `hazard-triage` /
`pattern-evidence`）：器官目录、样例、现行文档与测试同批移除，判据见
[`r2-organ-boundaries.md`](r2-organ-boundaries.md)。

## 9. 防回退

`test/traceproof-contract.test.js` 的 25 条用例锁住 §4 的四条约束与 §5 的四个退出码；
其中「脱敏前置」这条是**结构性**验证：证据里的敏感键在 `makeRecord` 返回时就已是 `MASK`，
并且序列化后的账本里搜不到原始值。

## 10. R2 主体（R2.2b 已实现 ingest / prove / bundle build / bundle verify，并用多份真实 Codex 导出完成跨会话与第三方独立重建）

本页 §1–§9 描述的是**单器官 `check`** 的契约，R2 不改它。产品主体是
**Agent 工作过程举证包**：`case ingest → case prove → bundle build → bundle verify`，
四对象为 trace-manifest / claims / evidence-bundle / bundle-verify。

R2.1a 实现前两条命令、R2.1b 实现后两条（**合成日志**打通契约）；R2.2a 用真实
Codex 导出副本跑通四命令，并检出 `apply_patch` 的 Add/Update/Delete 文件变更；
R2.2b 增加重复 `--input` 多会话合并（canonical 顺序、`source.inputs` 如实）、
真实 Update 样本检出与仓外独立进程 `full_recompute` 重建：

```console
$ traceproof case ingest --input <jsonl> [--input <jsonl> ...] \
    --case-id tp-r2-synthetic-0001 --out <dir> --synthetic [--alias-key <text>] [--json]
$ traceproof case prove --input <jsonl> [--input <jsonl> ...] \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    [--alias-key <text>] [--json]
$ traceproof case bundle build --input <jsonl> [--input <jsonl> ...] \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    [--alias-key <text>] [--json]
$ traceproof case bundle verify --bundle <dir>/tp-r2-synthetic-0001.bundle.json --out <dir> \
    [--input <jsonl> [--input <jsonl> ...]] [--claims <claims.json>] \
    [--manifest <manifest.json>] [--json]
```

- `ingest` 只读 JSONL，三投影同源，别名化先于入账，先写 `.staging` 再发布
  `<case_id>.manifest.json`；泄漏检查 `findings=0` 才发布。Codex `apply_patch`
  按 V4A 指令行生成 `file_change` 事件（`add`/`update`/`delete` + 路径别名 + 源行号），
  `coverage.file-changes.observed` 按指令条数计；补丁正文不入包。
- **多输入（R2.2b）**：重复 `--input` 合并为一条时间线；来源清单按
  （会话起始时间、源 sha256）canonical 排序写入 `source.inputs`，每项如实登记
  `bytes/sha256/sessions/turns`；`source.bytes` 为字节和、`source.sha256` 为按序
  拼接字节流的 sha256。参数顺序反转得到字节一致 manifest/bundle；重复 sha 与
  混 harness 直接拒绝（2）。多会话 `events.sessions`/`turns` 如实累加，缺席型主张
  仍按「多会话只给单会话 scope」降级 `inconclusive`，不混成单会话统计。
- `prove` 校验 claims schema/digest/必需 5 对，运行 `rework-evidence` /
  `session-replay` / `tool-ops-attribution`；矩阵四态只到 stdout/`--json`，
  落盘只允许 manifest。**R2.3 起五个核心 verb 全部运行**（另加
  `agent-conflict` / `pipeline-run`）；输入类缺失时对应主张仍如实
  `not_checked`（`multi-agent-export` / `pipeline-events`），不写成 `claim`。
  删除/修改主张用 `file_deletes` / `file_updates` / `file_adds` 期望键；
  无测试运行的主张用 `test_runs_min` 显式降为 `inconclusive`（`missing:["test-runs"]`），
  不把「没有测试运行」判成修复已证明。
- `bundle build` 复用 prove 的同一读取与矩阵，组装 `<case_id>.bundle.json`：
  `status` 只 `blocked`/`candidate`；`raw_included=false`；时间线 ID 唯一；
  矩阵与 claims 逐条对齐；覆盖/摘要/digest 自洽；blocked 时 exit 1，不写成 candidate。
  先写 `.staging` 后发布。五个 verb 接齐后，5/5 claims 全 `claim` 才产出
  `candidate`（exit 0）；有 `refuted` 或必需主张不可判仍如实 `blocked`。
  R2.2b 起时间线事件显式带 `source_seq`（合并后的全局源行号），Update 指令可按
  脱敏 `file_alias + source_seq + action` 定位。
- `bundle verify` 复核 bundle：无原始日志/claims → `bundle_integrity_only`、
  `full_recompute=false`、`rebuilt` 只含 `index`/`claim-matrix`；提供原始日志 + claims
  才允许 `full_recompute=true`，且 `rebuilt` 写明 organs。多输入时逐份对账
  `source.inputs` 的 sha/字节；输入顺序不影响结果。`integrity`/`semantics` 分开、
  第一处分歧、`trusted_bundle_results=false`；包本身 blocked → exit 1。
- **denominator invariant**：任何 bundle object 都基于 5/5 claims；`required_checks`
  少一条即契约违约 3（不设 synthetic 例外）。
- 真实 Codex 数据见 [`r2-session-gate.md`](r2-session-gate.md)：
  §10 为 R2.2a 单会话 A（`523488` B / 110 行 / 21 工具 / add 2 / update 0 / delete 1），
  §11 为 R2.2b 的 B/C 样本、Update 检出、A+B 跨会话排序、负控与第三方独立重建
  （原始日志一律不入仓）。
- `agent-conflict` / `pipeline-run` 的判定口径、candidate 正例与负控见
  [`r2-traceproof-contract.md`](r2-traceproof-contract.md) §14：单会话导出下
  `agent-conflict` 必须 `not_checked`（`multi-agent-export`），无 `pipeline-run/*`
  事件时 `pipeline-run` 必须 `not_checked`（`pipeline-events`）；普通工具调用
  不得冒充流水线事件。

- 四对象、四态判定、聚合退出码与文件名/ID 规则：[`r2-traceproof-contract.md`](r2-traceproof-contract.md)
- 真实 Claude 导出的只读实测、解析缺口与敏感负控：[`r2-session-gate.md`](r2-session-gate.md)
- 器官三分 5/0/5 与时间线适配缺口：[`r2-organ-boundaries.md`](r2-organ-boundaries.md)

`bin/traceproof` 的 `check` 0/1/2/3 语义不变；`list` 在 R2.3d 起为 **5** 个核心器官
（归档 5 个非会话器官已退场，见 [`r2-organ-boundaries.md`](r2-organ-boundaries.md)）。