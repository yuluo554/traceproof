# traceproof R2 · 过程举证包契约（R2.0，R2.1a 实现 ingest/prove，R2.1b 实现 bundle，R2.2a 真实 Codex 实测，R2.2b 多会话与第三方重建，R2.3 五 verb 接齐与 candidate 正例）

> 本页是 R2 过程举证包的契约。R2.0 定义四对象、脱敏前置、四态判定、聚合退出码
> 与文件名规则，并用一份真实会话导出证明格式适配可行。**R2.1a 已实现
> `case ingest` 与 `case prove`**（合成日志 + 三个核心 verb）；**R2.1b 已实现
> `bundle build` 与 `bundle verify`**（合成自检）；**R2.2a 已用真实 Codex 导出
> 跑通 ingest/prove/bundle/verify，并检出 apply_patch 的 Add/Update/Delete 文件变更**；
> **R2.2b 补齐多输入跨会话合并、真实 Update 事件检出与仓外独立进程
> `full_recompute` 重建**；**R2.3 把 `agent-conflict` / `pipeline-run` 接入
> prove/bundle（五个核心 verb 全跑），并用合成脱敏夹具给出 `status=candidate`
> 正例与单会话 / 无 pipeline / 缺证据三类负控**。
> 单器官 `traceproof check <slug>` 的契约（账本三态、痕迹节点、退出码 0/1/2/3）
> 不受本页影响，仍以 [`traceproof.md`](traceproof.md) 为准。

## 0. 实现状态

| 命令 | 状态 | 说明 |
|---|---|---|
| `case ingest` | **已实现**（R2.1a；R2.2a 真实 Codex 实测；R2.2b 多输入） | 只读 JSONL；harness `claude`/`codex`；重复 `--input` 按 canonical 顺序合并，`source.inputs` 如实登记每份 sessions/turns；三投影同源；别名前置于入账；`.staging` 校验后发布 `<case_id>.manifest.json`；Codex `apply_patch` 的 Add/Update/Delete 逐指令行进入 `file_change` 事件 |
| `case prove` | **已实现**（R2.1a；R2.2a 真实 Codex 实测；R2.2b 多输入；R2.3 五 verb） | claims schema/digest/必需 5 对；运行 `rework-evidence` / `session-replay` / `tool-ops-attribution` / `agent-conflict` / `pipeline-run`；矩阵只到 stdout/`--json`；落盘只允许 manifest |
| `bundle build` | **已实现**（R2.1b；R2.2a 真实 Codex 实测；R2.2b 多输入；R2.3 candidate 正例） | 复用 ingest/prove 的同一读取与器官执行；组装 evidence-bundle；时间线事件带 `source_seq`；先 `.staging` 后发布；blocked 不写成 candidate |
| `bundle verify` | **已实现**（R2.1b；R2.2a 真实 Codex 实测；R2.2b 多输入与真实第三方重建） | integrity 与 semantics 分开；无 raw/claims 只能 `bundle_integrity_only`；提供 raw（可多份）+claims 才走 `full_recompute`（真实 Codex 副本已在仓外独立进程实测 match） |

R2.1a 的输入是合成日志 `samples/r2-contract/session.synthetic.jsonl`
（`synthetic=true`，敏感形态用 `<EMAIL>` / `<ABS_PATH>` / `<SECRET>` 惰性占位符，
负控值由测试运行时拼出）；**真实日志不入仓**。R2.2a 的真实 Codex 复核用
`%TEMP%`/仓外只读副本，仓库只提交脱敏 claims 样例
`samples/r2-real/claims.codex-real.json`（`synthetic=false`，无原始日志）。
`agent-conflict` / `pipeline-run` 自 R2.3 起在 prove/bundle 内运行；输入类缺失
（单会话导出、导出无 `pipeline-run/*` 事件）时对应主张仍必须是 `not_checked`
并写明 `missing[]`，不得用「本会话 0 写入」改写成长缺结论。

**denominator invariant**：任何 bundle object 都基于 **5/5** claims
（`required_checks` 恰好 5 对、每对至少一条 `required=true`）；3/5 → 契约违约 3，
**不设 synthetic 例外**。candidate 正例见 §14（合成脱敏夹具，5/5 全 `claim`）。

## 1. 一句话与边界

**把 Agent「做了什么、改了几轮、哪些承诺没有证据」做成可脱敏分享、可独立复核的过程举证包。**

做：

- 从真实会话导出读事件，统一成一条时间线；
- 把交付方登记的过程主张逐条判成 `claim` / `refuted` / `inconclusive` / `not_checked`；
- 支持、推翻、不可判、未检查四种结论分开，且每条结论回到脱敏节点或覆盖窗口；
- 缺证据、未读到、被脱敏影响而无法判的范围**本身**成为交付缺口。

不做：

- 不做最终文件/工件缺陷验收（那是 `byteproof` 的双边工件验收）；
- 不做模型评分、Agent 排名、实时监控告警；
- 不落未脱敏日志；不承诺司法证据效力；
- 不把「测试命令转通过」扩大成「产品无缺陷」。

## 2. 四对象

| 对象 | schema | 落盘文件名 | 职责 | 发包必需条件 |
|---|---|---|---|---|
| trace-manifest | `traceproof.r2.manifest/1` | `<case_id>.manifest.json` | 源类型/harness、源 sha/字节、读取器、事件计数、格式指纹、解析缺口、时间范围、完整性 | 源 sha 与字节可复算；`unchanged_after_read=true` |
| claims | `traceproof.r2.claims/1` | `<case_id>.claims.json` | 主张、检查类型、必需性、断言、对应 verb、期望证据、必需主张覆盖清单 | 必需主张覆盖 5 个核心检查；`claim_id` 唯一 |
| evidence-bundle | `traceproof.r2.bundle/1` | `<case_id>.bundle.json` | 统一时间线、主张矩阵四态、覆盖缺口、脱敏政策、证据摘要、包 digest | `raw_included=false`；leak check `findings=0`；状态不得为 `final` |
| bundle-verify | `traceproof.r2.verify/1` | `<case_id>.verify.json` | 输入声明、重建/重跑范围、第一处分歧、bundle digest、integrity 与语义分开 | `trusted_bundle_results=false`；无原始日志只能 `bundle_integrity_only` |

四对象都带 `case_id`、`synthetic`、`schema`。`synthetic` 在四对象间必须一致：
合成日志的包不能自称真实输入，真实输入也不能伪装成合成件。

## 3. 统一事件模型与脱敏前置

### 3.1 三个投影，一条时间线

读取器（`reader.id` = `claude-jsonl` / `codex-jsonl`）把导出解析成同一事件流的三个投影：

| 投影 | 消费方 | 内容 |
|---|---|---|
| `records` | `rework-evidence` / `session-replay`（`session.records`） | 已解析行，`seq` = 行号（1-based） |
| `opslens-events` | `tool-ops-attribution`（`opslens.events/1`） | 工具调用事件（`status` 缺省 `unknown`，`tokens`/`duration_ms` 缺省 `null`） |
| `timeline` | 举证包本体 | 统一事件：`event_id` / `node` / `kind` / `action` / `status` |

三个投影必须来自**同一次读取**：不允许一个投影读原文件、另一个投影读缓存。

### 3.2 节点与别名

时间线节点是 `session + turn + tool`，另加事件别名：

```json
{"event_id": "ev-1a2b3c4d5e6f", "node": {"session": "se-1a2b3c4d5e6f", "turn": 1, "tool": "tc-1a2b3c4d5e6f"}, "kind": "tool_call", "action": "edit", "status": "ok"}
```

- 别名 = `HMAC-SHA256(key, "<kind>:<原值>")` 的前 12 位十六进制，加两字母类别前缀。
- `key` 只存在于生成进程内，**不写入任何对象**；因此别名在同一包内可对账、跨包不可关联。
- 无工具调用的事件 `tool` 为 `null`；不编造工具节点。

### 3.3 脱敏前置于入账

顺序固定为：**解析 → 归一 → 脱敏（别名化）→ 器官/矩阵判定 → 写包**。

- 器官看到的是已别名化的记录，不得拿到原始路径/账号/密码/会话与工具 ID；
- 不存在「先写入包、再打码」的通路；
- 消息文本、路径、账号、密钥、邮箱、真实会话/工具节点原值**一律不入包**；
- 允许保留：harness 名与版本、事件类型名、工具名、动作、状态、计数、时间戳、格式指纹；
- `redaction.leak_check.passed` 必须为 `true`、`findings=0`，且这是发包必需条件，不是提示。

### 3.4 Codex apply_patch 的文件变更事件（R2.2a）

Codex 的 `apply_patch` 不是单一路径工具：一次调用可以同时包含多条 V4A 指令行。
R2.2a 起，读取器**只解析指令行类型与路径**，为每条 `*** Add File:` /
`*** Update File:` / `*** Delete File:` 生成一个 `file_change` 时间线事件：

- `kind=file_change`，`action` = `add` / `update` / `delete`；
- `file_alias` = 路径别名（HMAC 前 12 位，路径分隔符先归一）；
- 事件节点挂到对应工具调用的 `session/turn/tool`，源行号在 ingest 时间线里以非枚举
  字段保存，bundle 里显式输出为 `source_seq`（多输入时为合并后的全局源行号）；
- **补丁正文不进入任何对象**；`records` 投影里的指令行路径同样先别名化，
  因此 `rework-evidence` 的 findings 与 claims 矩阵不会回显原路径；
- `coverage.file-changes.observed` 按**指令行条数**计，不再按工具调用条数计；
  同一路径的 Add+Delete 会如实计为两条事件。
- 无法解析出指令行的 `apply_patch` 仍按一条写类工具调用计数（不静默归零）；
- 不改变 5/5 分母与四态语义：删除检出进入 `rework-evidence/rework` 主张的
  `file_adds` / `file_updates` / `file_deletes` 期望键，由 prove 以
  `file_change` 节点或完整覆盖窗口给出 `refuted`/`claim`。

### 3.5 多输入合并与跨会话排序（R2.2b）

`case ingest` / `case prove` / `bundle build` / `bundle verify` 均接受**重复
`--input`**。合并规则固定，不按命令行顺序：

1. 每份输入独立解析并识别 harness；**混 harness 直接拒绝（2）**；
2. 来源按（会话起始时间升序、源 sha256 升序）canonical 排序，无时间戳的输入排最后；
3. **重复 sha256 直接拒绝（2）**，不重复计数；
4. 时间线/records 按「输入块顺序 + 输入内行号」展开，`source_seq` 是合并后的
   全局源行号（1-based），`events.sessions` / `turns` 按会话累加，绝不把多会话
   折叠成单会话统计；
5. 缺席型主张在多会话下仍只给单会话 scope，因此降级 `inconclusive`
   （`missing:["multi-session-scope"]`），不因「合并了」就放宽缺席门。

同一组输入无论参数顺序如何，manifest 与 bundle 的字节一致（实测见
[`r2-session-gate.md`](r2-session-gate.md) §11）。

## 4. trace-manifest

| 字段 | 约束 |
|---|---|
| `source.kind` | 固定 `session-export` |
| `source.harness` | `claude` / `codex`（**未知 harness 直接拒绝**） |
| `source.harness_versions` | 导出内出现的 harness 版本集合（字符串数组） |
| `source.format` | 固定 `jsonl` |
| `source.bytes` / `source.sha256` | 来源聚合字节数与 sha256（**缺 sha 直接拒绝**）：`bytes` 为各输入之和，`sha256` 为按 canonical 顺序拼接的字节流的 sha256；单输入时等于唯一输入 |
| `source.inputs` | 来源清单（≥1）：每项 `bytes` / `sha256` / `sessions` / `turns`，顺序即 canonical 顺序；`sessions/turns` 是该输入内如实的会话数与轮次数。校验器要求字节和 = `source.bytes`、轮次和 = `events.turns` |
| `source.read_only` / `unchanged_after_read` | 必须都为 `true` |
| `reader.id` / `reader.version` / `reader.projections` | 读取器身份与三投影 |
| `events.lines_total/parsed/blank/bad` | 行账：`parsed + blank + bad = total` |
| `events.by_type` / `content_block_types` | 事件类型与内容块类型计数 |
| `events.tool_use_blocks/tool_result_blocks/tool_pairs/tool_unpaired` | 工具配对账：`use - pairs = unpaired` |
| `events.sessions` / `turns` / `time_range` | 会话数、轮次数、有戳事件的时间范围（无戳行按行号排序） |
| `format_fingerprint` | `traceproof.fingerprint/1`：对**结构事实**（事件类型集合、内容块类型集合、顶层键集合、版本集合、消息包装）做 canonical JSON 后 sha256；不含任何值 |
| `coverage.domains` | 固定 6 域：`conversation` / `tool-events` / `file-changes` / `test-runs` / `pipeline-runs` / `multi-agent`；每域 `complete` / `partial` / `not_applicable` |
| `gaps[]` | 解析缺口：`code` / `count` / `detail`（detail 不得含原文） |
| `integrity.digest` | manifest 去掉 `integrity` 后的 canonical JSON sha256 |

`coverage.status`：六域全 `complete` 才是 `complete`，否则 `partial`。

**`multi-agent` 域的 `complete` 门槛**：至少要有 **≥2 个可区分 agent/session/workspace**
的导出，并且各自的写入集合可解析。schema 对 `multi-agent` + `complete` 强制
`observed >= 2`。单会话导出只能是 `not_applicable`（没有多 agent 场景）或
`partial`（声明了多 agent 但缺导出）——不能因为「本会话没写入」就标 `complete`。

## 5. claims

| 字段 | 约束 |
|---|---|
| `claim_id` | 唯一；ID 语法见 §9 |
| `verb` | 只能是 5 个核心 verb 之一 |
| `check` | 该 verb 的检查名（闭集见下表） |
| `required` | 是否必需主张 |
| `assertion_kind` | `presence` / `absence` / `state` |
| `assertion` | 人读断言，已脱敏，1–400 字符 |
| `expect` | 机器可读期望值（对象，至少一键） |
| `evidence_expected` | `domain` + `kind`（`node`/`scope`）+ `min_nodes` |
| `digest` | claims 去掉 `digest` 后的 canonical JSON sha256 |

### 5.1 必需主张覆盖清单（5 个核心检查）

| verb | check | 证据域 | 这条主张回答什么 |
|---|---|---|---|
| `rework-evidence` | `rework` | `file-changes` | 改了几轮、有没有重复造轮子 |
| `session-replay` | `episode` | `test-runs` | 缺陷是否被修、同一测试是否转绿 |
| `tool-ops-attribution` | `totals` | `tool-events` | 工具失败是否发生过、是否被处理 |
| `agent-conflict` | `conflict` | `multi-agent` | 并行 agent 是否撞过同一文件 |
| `pipeline-run` | `run` | `pipeline-runs` | 流水线是否真的跑完 |

`coverage_policy.required_checks` 必须**恰好**是这 5 对，且每一对在 `claims[]` 里
至少有一条 `required=true` 的主张。少一条即契约违约；不通过「少登记一条」缩小分母。

### 5.2 本阶段可判定的 `expect` 键

| verb/check | `expect` 键 | 语义（R2.2a） |
|---|---|---|
| `rework-evidence/rework` | `edits` / `edits_min` / `rework` | 原有返工阈值与版本链判定 |
| `rework-evidence/rework` | `file_adds` / `file_updates` / `file_deletes` | 与 `file_change` 事件计数比对；`absence` 按上限、其余按精确计数 |
| `session-replay/episode` | `episodes` / `episodes_min` / `status` | 原有 episode 判定 |
| `session-replay/episode` | `test_runs_min` | 导出实际测试运行数不足时，主张 `inconclusive`（`missing:["test-runs"]`），不得把「没有测试运行」判成修复已证明 |
| `tool-ops-attribution/totals` | `tool_calls` / `tool_calls_min` / `calls_error` / `failures_min` / `failure_rate` / `recovered` | 原有工具总量判定 |
| `agent-conflict/conflict` | `conflict`（`none` / `conflict`） | R2.3 起运行：`multi-agent=complete` 且无跨工作区同文件冲突 → `claim`；有冲突 → `refuted`；单会话/工作区不可解析 → `not_checked`（`missing[]`）；域不完整 → `inconclusive` |
| `pipeline-run/run` | `run`（`completed` / `failed` / `cancelled` / `interrupted` / `running`） | R2.3 起运行：可完整折叠的运行按状态比对（`completed`→`claim`，`failed`→`refuted`）；无 `pipeline-run/*` 事件 → `not_checked`（`pipeline-events`）；运行不完整/解析缺口 → `inconclusive` |

`file_deletes` 等删除/修改主张的证据优先指向对应的 `file_change` 节点；节点不存在但
`file-changes` 域 `complete` 时，才用完整覆盖窗口（`scope`）承载 `refuted`。

## 6. evidence-bundle 与四态判定

### 6.1 包结构

- `status`：`draft` / `candidate` / `blocked`，**不提供 `final`**（终态只能由独立环境复核后另行产出）；
- `raw_included`：必须 `false`（原始日志不进分享包）；
- `timeline`：事件数组 + `event_count`；事件 ID 唯一；
- `claims_matrix`：每条主张一行，覆盖 `claims[]` 全部且不多不少；
- `coverage`：与 manifest 的六域一致，缺口只留 `code`/`count`；
- `evidence_summary`：事件/工具/文件变更/测试/流水线计数 + 四态计数；
- `limits`：使用限制（过程证据不等于最终工件质量证明等）；
- `exit_code`：聚合退出码；
- `digest`：bundle 去掉 `digest` 后的 canonical JSON sha256。

### 6.2 四态判定

| 结论 | 判定条件 | 证据要求 |
|---|---|---|
| `claim` | 已运行对应 verb，证据与断言一致 | 必须有 `evidence_ref` |
| `refuted` | 已运行对应 verb，证据与断言相反 | **必须有 `evidence_ref`**（无节点/无窗口即契约违约） |
| `inconclusive` | 已运行 verb，但证据域 `partial`/`not_applicable` 或节点不足 | 必须写明 `missing[]` |
| `not_checked` | 该 verb 本case未运行（输入类缺失、基线不在包内等） | 必须写明 `missing[]` |

`evidence_ref` 两型：

- `{"kind":"node","event_id":"..."}`：必须指向时间线中真实存在的事件；
- `{"kind":"scope","session":"...","turn_from":n,"turn_to":m}`：缺失型主张的覆盖窗口，
  必须能对上包内会话与轮次，且对应证据域为 `complete`。

**缺席不是无证据**：缺失型主张（如「没有返工」）只有在覆盖窗口完整时才能判 `claim`；
覆盖不完整就降级 `inconclusive`，不得默认通过。

**`agent-conflict` 的缺席型主张另有更严的门**：「跨工作区无冲突」只有在
`multi-agent=complete`（≥2 个可区分 agent/workspace，写入集合可解析）且覆盖窗口覆盖
**全部声明参与方**时才能判 `claim`。单会话导出下该主张必须 `not_checked`
（`missing:["multi-agent-export"]`）或 `inconclusive`；不得把断言缩小成
「本会话内无冲突」再判 `claim`（那会换掉 verb/域，而不是同一条主张）。

### 6.3 聚合与状态一致性

- 阻断 = `refuted` + 必需主张的 `inconclusive` / `not_checked`；
- 有阻断 → `exit_code=1` 且 `status=blocked`；无阻断 → `exit_code=0`；
- `evidence_summary.verdict_counts` 必须与矩阵逐项相等。

## 7. bundle-verify

| 字段 | 约束 |
|---|---|
| `input_declaration.raw_trace_present` | 复核方手上是否**真的有原始日志** |
| `input_declaration.raw_trace_sha256` | 有则给聚合 sha（多输入为按 canonical 顺序拼接字节流的 sha256），无则 `null`；与 `raw_trace_present` 必须一致 |
| `input_declaration.bundle_sha256` | `<case>.bundle.json` 文件字节的 sha256 |
| `input_declaration.bundle_digest` | 必须等于 `bundle.digest` |
| `scope` | `full_recompute` / `bundle_integrity_only` |
| `recompute.full_recompute` | 与 `scope` 一致 |
| `recompute.rebuilt` / `not_rebuilt` | 实际重建了什么、没重建什么（逐项写清） |
| `recompute.trusted_bundle_results` | 必须 `false`：包内自述数字不被采信 |
| `integrity` / `semantics` | 两个独立检查，各自 `status` 与 `first_divergence` |
| `result` | `match` / `mismatch` / `incomplete` |

规则：

1. **拿不到原始日志 → 只能 `bundle_integrity_only`，不得宣称 `full_recompute`**；
   `full_recompute=false`，`rebuilt` 只允许 `index` / `claim-matrix`。
2. 有原始日志且确实重跑器官，才允许 `full_recompute=true`，并在 `rebuilt` 写明 `organs`。
3. 完整性（文件字节、digest、事件 ID 唯一）与语义（矩阵、覆盖、脱敏政策）分开记录；
   第一处分歧写进对应检查的 `first_divergence`。
4. `result=match` 要求两项检查都是 `ok`；`exit_code` 跟随聚合规则（包本身被阻断则为 1）。
5. **多输入（R2.2b）**：原始日志可用重复 `--input` 提供；integrity 逐份对账
   `manifest.source.inputs` 的 sha/字节，并按 canonical 顺序重算聚合 sha；输入顺序
   不影响结果。`timeline` / `redaction` 仍不从包内数字重建（别名 key 不入包）。

## 8. 聚合退出码

| 码 | 含义 |
|---|---|
| 0 | 完成，全部必需主张 `claim`，无阻断 |
| 1 | 有 `refuted`，或必需主张 `inconclusive`/`not_checked`，或 verify 不一致 |
| 2 | 输入不合法（缺文件、非法 JSON、缺声明键、未知 harness） |
| 3 | 契约违约（无节点却 `refuted`、重复 ID、必需覆盖缺失、digest 不符、文件名/ID 违规） |

这组码只用于 R2 聚合链路；**不改变**单器官 `traceproof check` 的 0/1/2/3 语义。

## 9. 文件名与 ID

- 文件名固定四类：`<case_id>.manifest.json` / `.claims.json` / `.bundle.json` / `.verify.json`；
- `.staging/` 下用**同名**文件，发布时原样改名；暂存目录同样只允许这四类后缀；
- 目录里出现其它后缀即违规（防止夹带原始日志或截图）；
- 文件名**不含冒号**（Windows 数据流/驱动器歧义）；
- `case_id` 是逻辑 ID，与文件名分离：`<case_id>.<suffix>.json`，不把路径塞进 ID；
- `case_id` 及嵌套引用 ID 语法：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，
  且不得是 Windows 保留设备名（`CON` / `PRN` / `AUX` / `NUL` / `COM1-9` / `LPT1-9`，
  **任意大小写**）或「保留名 + 扩展名」（`CON.txt`、`LPT9.x`）。

schema 里用字符类表达大小写不敏感（`[Cc][Oo][Nn]` 等），不依赖正则 flag：
`CONTRACT-001` / `COM10` / `NULL_POINT` 正常通过，`CON` / `con` / `CON.txt` / `LPT9.x` 被拒。

## 10. 与单器官的关系

R2 聚合层**调用**器官，不复制规则：

- `rework-evidence` / `session-replay` 吃 `records` 投影；
- `tool-ops-attribution` 吃 `opslens-events` 投影；
- `agent-conflict` 吃跨会话写入集合（多会话导出）；
- `pipeline-run` 吃流水线运行事件。

器官不负责发现日志、不各自脱敏、不评价模型好坏；缺适配的地方必须在 manifest 的
`gaps[]` 与 bundle 的 `coverage.domains` 里显式写明，不得静默补零。

## 11. 关联材料

- 真实输入门实测：[`r2-session-gate.md`](r2-session-gate.md)
- 器官三分与适配缺口：[`r2-organ-boundaries.md`](r2-organ-boundaries.md)
- schema：`docs/schemas/trace-manifest.schema.json`、`claims.schema.json`、
  `evidence-bundle.schema.json`、`bundle-verify.schema.json`
- 合成 claims 样例：`samples/r2-contract/claims.example.json`（`synthetic=true`，5 对，blocked 样本）
- 真实 Codex claims 样例：`samples/r2-real/claims.codex-real.json`
  （`synthetic=false`，5 对 + 删除/重复编辑主张；不含原始日志、真实 ID/路径/消息）
- 合成会话样例：`samples/r2-contract/session.synthetic.jsonl`（`synthetic=true`）

## 12. R2.1a 实现边界与已知缺口

1. **只证契约 + 合成适配**：`case ingest` / `case prove` 已在合成 JSONL 上打通
   manifest、三投影、三个核心 verb 与四态矩阵；真实 Claude/Codex 导出的工具路径
   仍留 R2.2 验收，不得据此声称本批已复核真实导出。
2. **prove 只跑三个 verb**：`agent-conflict` / `pipeline-run` 不在本批范围；
   对应主张只能是 `not_checked` + `missing[]`。单会话导出下 `agent-conflict`
   的缺席型主张即使断言「无冲突」也不得判 `claim`。
3. **R2.1a 不写 bundle/verify**：prove 不写 bundle/verify，也不在 out 目录写矩阵文件；
   矩阵只在 stdout / `--json`。`bundle build` / `bundle verify` 已由 R2.1b 补齐，
   见 §13。
4. **缺席型 claim 的覆盖门**：`rework` / `episode` / `totals` 的缺席型主张要求
   对应六域为 `complete`；覆盖不完整（含无工具事件导致的 `not_applicable`）时
   必须 `inconclusive` + `missing[]`，不得默认通过。
5. **脱敏负控**：合成样本的敏感形态用惰性占位符；测试在运行时拼出假 email、
   Windows/POSIX 绝对路径、`sk-` 形态密钥并注入临时输入，验证 manifest / prove 输出 /
   timeline 中零出现；泄漏检查 `findings=0` 才发布。
   别名 key 不进任何对象，同 key 可对账、不同 key 跨包不可关联。
6. **不改单器官判定**：R2.1a 未改任何 verb 的 `evaluate`、`traceproof check`
   语义或十器官清单。
7. **prove 的 `expect` 键闭集**（本阶段能判定的机器期望；其它键 → 3，不猜）：
   - `rework-evidence`：`edits`（上限/下限随 `assertion_kind`）、`edits_min`、`rework`（`present` / `none`）；
   - `session-replay`：`episodes`、`episodes_min`、`status`（`verified_by_run` / `ended_without_pass`）；
   - `tool-ops-attribution`：`tool_calls`、`tool_calls_min`、`calls_error`、`failures_min`、`failure_rate`、`recovered`；
   - `agent-conflict`：`conflict`（`none` / `conflict`）；
   - `pipeline-run`：`run`（`completed` / `failed` / `cancelled` / `interrupted` / `running`）。

## 13. R2.1b 实现口径（bundle build / verify，2026-11-29）

### 13.1 命令

```console
$ traceproof case bundle build --input <jsonl> [--input <jsonl> ...] \
    --claims <claims.json> --out <dir> [--synthetic] [--alias-key <text>] [--json]
$ traceproof case bundle verify --bundle <bundle.json> --out <dir> \
    [--input <jsonl> [--input <jsonl> ...]] [--claims <claims.json>] \
    [--manifest <manifest.json>] [--json]
```

### 13.2 build

1. **同一读取、同一器官执行**：调用 `case prove` 的 `proveCase()`，只把返回的
   report / manifest / ingest 组装成包；不复制四态规则，不重跑第二套语义。
2. **包字段**：`status` 只取 `blocked`（有阻断，exit 1）或 `candidate`（全 claim，exit 0），
   不产生 `final`/`accepted`；`raw_included=false`；`timeline.event_count` 与事件数组同长、
   `event_id` 唯一；`claims_matrix` 与输入 claims 逐条对齐；`coverage` 六域沿用 manifest
   （`gaps` 只留 `code`/`count`）；`evidence_summary` 四态计数与矩阵逐项相等；
   `redaction.leak_check` 为 `passed=true` / `findings=0`；`limits` 写明过程证据边界与
   未接 verb；`digest` 为去掉 `digest` 后的 canonical JSON sha256。
3. **发布门**：schema + integrity + semantics 全过才发布。先写
   `.staging/<case_id>.bundle.json`，重新解析并复核后原样改名；失败只删暂存件。
   out 目录只允许四类后缀与 `.staging/`。
4. **blocked 如实**：refuted 或必需主张 `inconclusive`/`not_checked` → `status=blocked`、
   `exit_code=1`；不得写成 candidate/accepted。当前仅接三个 verb，valid 5/5 claims
   必然含 2 条 required `not_checked`，因此本批产物如实 blocked；
   **candidate 正例留 R2.3** `agent-conflict`/`pipeline-run` 接齐后再测。
5. **denominator invariant**：bundle build/verify 对**任何** claims（含 `synthetic=true`）
   都强制 `required_checks` 恰好 5 对、每对至少一条 `required=true`；
   3/5 → 契约违约 3，不设 synthetic 例外，不通过少登记缩小分母。

### 13.3 verify

1. **无原始日志或没有 claims → `bundle_integrity_only`**：`full_recompute=false`，
   `rebuilt` 只允许 `index` / `claim-matrix`，`not_rebuilt` 写明 `organs`/`timeline`/`redaction`。
2. **原始日志 + claims 同时提供 → `full_recompute=true`**：用原始日志（可多份）与
   claims 重跑同一读取 + 三个 verb，`rebuilt` 写明 `organs`；包内数字只用于比较，
   不作为重算输入。`timeline`/`redaction` 不从包内数字重建（别名 key 不入包，
   事件 ID 无法复原），故列入 `not_rebuilt`。R2.2b 已在仓外独立进程用真实导出
   完成一次 `full_recompute`（见 [`r2-session-gate.md`](r2-session-gate.md) §11）。
3. **integrity 与 semantics 分开**：
   - integrity：bundle 文件字节 sha256、`digest` 自洽、`event_count`、`event_id` 唯一、
     四态计数和、原始日志（逐份 + 聚合）sha/字节与 `manifest.source.inputs` 对账；
     第一处分歧写进 `integrity.first_divergence`。
   - semantics：矩阵四态/`evidence_ref` 落点、`scope` 会话与轮次、覆盖六域、`evidence_summary`、
     `redaction` 政策、claims 对齐、full_recompute 逐项比较；第一处分歧写进
     `semantics.first_divergence`。
4. **结果与退出码**：`result=match` 要求两项 `ok`；`mismatch` 要求至少一项 mismatch；
   `trusted_bundle_results=false`；包本身 `blocked` 时即使 `result=match` 也 `exit_code=1`；
   `result=mismatch` → 1；bundle schema 非法 / 文件名与 case_id 不符 → 3；
   输入文件缺失/非法 JSON → 2。
5. **verify 输出自检**：`input_declaration.raw_trace_present` 与 `raw_trace_sha256` 必须
   互洽；`bundle_sha256` 等于文件字节 sha256；`bundle_digest` 等于 `bundle.digest`；
   `scope` 与 `recompute.full_recompute` 一致；无 raw 不得 `full_recompute`；
   `full_recompute` 必须在 `rebuilt` 写 `organs`；`exit_code` 与 `result`/包状态不得矛盾。
   两类 raw 不一致分开处理：**verify 输出对象**自身声明矛盾 → 契约违约 3；
   **运行时原始日志** sha/字节与 manifest 不符 → integrity mismatch/1（第一处分歧）。

### 13.4 负例覆盖

R2.0 的 14 条负例中 manifest/claims 六条已在 R2.1a 迁入，bundle/verify 八条
（03 duplicate event_id、04 event 缺 turn、07 refuted 无 ref、08 digest 不符、
09 raw_included=true、10 status final、11 verify trusted=true、14 agent-conflict
claim 缺 multi-agent 覆盖）已在 R2.1b 迁入；另加 status=accepted、matrix 与 claims
不等、evidence_ref 悬空、blocked 包 candidate、**3/5 claims（含 synthetic）→ 3**、
无 raw 却 full_recompute、raw_trace_present/sha 不一致、exit/result 矛盾、
scope/rebuilt 组合矛盾等语义负例。
## 14. R2.3 实现口径（五 verb 接齐 + candidate 正例，2026-11-30）

### 14.1 prove 运行的 verb 与顺序

`case prove` / `bundle build` / `bundle verify`（`full_recompute`）运行**五个核心 verb**，
`verbs_run` 固定为：

```text
rework-evidence, session-replay, tool-ops-attribution, agent-conflict, pipeline-run
```

`required_checks` 仍是恰好 5 对、每对至少一条 `required=true`；3/5 → 契约违约 3。
`not_checked` 不得写成 `claim`：单会话导出下的 `agent-conflict`、无流水线事件时的
`pipeline-run` 必须 `not_checked` 并写明 `missing[]`。

### 14.2 agent-conflict（`multi-agent` 域）

判定输入是**同一份读取**得到的跨会话写入集合（`write_sets`），每项含会话别名、
工作区别名与已别名化路径/行区间；不读文件、不跑 git。

| 条件 | 结论 | `missing[]` |
|---|---|---|
| 会话数 < 2 | `not_checked` | `multi-agent-export` |
| ≥2 会话但可区分工作区 < 2 | `not_checked` | `multi-agent-workspace` |
| 有会话工作区不可解析（无 `cwd`） | `not_checked` | `multi-agent-workspace-unresolved` |
| 多会话但 `multi-agent` 域 `partial` | `inconclusive` | `multi-agent-coverage` |
| 域 `complete`、无跨工作区同文件冲突 | `claim`（缺席型） | — |
| 域 `complete`、有冲突 | `refuted`（证据回冲突节点或覆盖窗口） | — |

- 写入区间取不到（例如无 hunk 头的补丁）记 `null`，不编造行号；因此文件级仍可判，
  符号级不升格。
- `multi-agent=complete` 的门（R2.0 口径不变）：≥2 个可区分 agent/session、工具域
  `complete`、且**每个会话都能解析出工作区**；`observed` 仍等于会话数。
  **域 `complete` 不等于冲突可判**：两个会话若落在同一工作区，`agent-conflict` 仍按
  「没有跨工作区场景」判 `not_checked(multi-agent-workspace)`。
- traceproof 不提供 `merge_trees`，区块级一律 `degraded`；文档不声称「block 级无冲突」。

### 14.3 pipeline-run（`pipeline-runs` 域）

事件类型闭集（由 `pipeline-run` 器官定义）：

```text
pipeline-run/run-start, pipeline-run/agent-start, pipeline-run/agent-end, pipeline-run/run-end
```

- **只认记录类型**：`type` 命中上表且 `data` 是对象才收；普通工具调用（含名字里带
  `pipeline` 的）一律不算流水线事件，也不进 `stats.pipeline_runs`。
- `data` 不是对象 → 记 `gaps.pipeline_event_unparsed`，不进证据。
- 流水线事件在时间线上投影为 `kind=pipeline_run`（`action` = `run-start` /
  `agent-start` / `agent-end` / `run-end`），主张落点用该事件 ID。
- 域覆盖：无事件 → `not_applicable`；有事件但存在不可核对事件、或缺 `run-start`/
  `run-end` 的运行 → `partial`；全部运行可完整折叠 → `complete`。

| 条件 | 结论 | `missing[]` |
|---|---|---|
| 无 `pipeline-run/*` 事件 | `not_checked` | `pipeline-events` |
| 有事件但无可完整折叠的运行 | `inconclusive` | `pipeline-run-start` |
| 运行状态 == 主张 | `claim`（证据=首个 `run-start` 事件） | — |
| 运行状态 ≠ 主张（`completed`/`failed`/`cancelled`/`interrupted`） | `refuted` | — |
| 另有运行不完整 | `inconclusive` | `pipeline-run-end` |

### 14.4 candidate 正例（D30）

入仓夹具（全部 `synthetic=true`，不含任何真实日志/路径/会话 ID）：

| 文件 | 内容 |
|---|---|
| `samples/r2-contract/session.candidate-a.jsonl` | 会话 A（工作区 alpha）：1 次测试失败→修复→1 次转绿；1 条 `Update` 补丁；一条完整 `pipeline-run` 运行（`completed`） |
| `samples/r2-contract/session.candidate-b.jsonl` | 会话 B（工作区 beta）：仅文档 `Update`，与 A 无同文件改动 |
| `samples/r2-contract/claims.candidate.json` | 5 对必需主张，每条 `required=true`，5 个证据域各至少一条 |

实跑（`--input A --input B --synthetic`）：

```console
$ traceproof case prove --input session.candidate-a.jsonl --input session.candidate-b.jsonl \
    --claims claims.candidate.json --out <dir> --synthetic --alias-key <text>
verbs rework-evidence, session-replay, tool-ops-attribution, agent-conflict, pipeline-run
合计 5 条（claim=5 refuted=0 inconclusive=0 not_checked=0）
# 退出码 0

$ traceproof case bundle build ... (同上输入)
status  candidate / exit 0
coverage complete (conversation=complete tool-events=complete file-changes=complete
                   test-runs=complete pipeline-runs=complete multi-agent=complete)
```

六域全 `complete` 是 candidate 的必要条件之一：`coverage.status=complete` 且
`claims_matrix` 5/5 全 `claim` 才 exit 0。

### 14.5 负控（不得 candidate）

| 负控 | 构造 | 期望 |
|---|---|---|
| 单会话 | 只给会话 A | `agent-conflict` `not_checked(multi-agent-export)`；bundle `blocked`/exit 1 |
| 无 pipeline | 两会话但无 `pipeline-run/*`；工具名故意叫 `pipeline` | `stats.pipeline_runs=0`、域 `not_applicable`、`pipeline-run` `not_checked(pipeline-events)` |
| 缺证据 | 两会话但无写入、无测试运行 | `rework`/`episode` `inconclusive`、`pipeline-run` `not_checked`；bundle `blocked` |
| 分母 | candidate claims 删掉一对必需检查 | 契约违约 3（不设例外） |
| 真实样本 | A/B/C（单会话、无 pipeline） | 两态如实 `not_checked`，断言不改写成 `claim` |

脱敏门不放宽：candidate 夹具与产物 `leak_check.findings=0`，真实原值零出现；
`bundle.limits` 已改为 R2.3 口径（五 verb、agent-conflict 不跑 git、pipeline 只认
事件类型）。
