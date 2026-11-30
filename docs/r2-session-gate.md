# R2.0 · 真实会话输入门（实测记录）

> 本页记录 **真实 Claude Code 导出**的只读解析实测：源 hash/字节、事件计数、
> 工具配对、未知/坏行、格式指纹、解析缺口，以及由真实事件派生的过程主张样例
> 与脱敏负控。原始日志、真实会话/工具 ID、消息文本与本机路径**均不在仓库内**；
> 本页只保留聚合数字与脱敏别名。

## 1. 输入与只读副本

| 项 | 值 |
|---|---|
| harness | Claude Code（`claude`），导出内版本 `2.1.280` |
| 格式 | JSONL，每行一个 JSON 对象 |
| 字节数 | `99001` |
| sha256（读取前 = 读取后） | `904aafc7c1c1da3396a3d7029763ed6187cadc7b6481cc96c8c9c1f96523e0d1` |
| 处理方式 | 复制到 `%TEMP%` 后只读解析；源文件未改，sha 复算一致 |
| 入仓 | **0 字节**（原始导出、副本、消息文本与真实 ID 均未提交） |

同目录第二份真实导出（作交叉核对，同样未入仓）：

| 项 | 值 |
|---|---|
| 字节数 | `116870` |
| sha256 | `82bc2a56c21fefe09c8d84da6d00fbc6f4e86e3a1e5a36b74ad6ff15a54892c1` |
| 行数 / 坏行 | 26 / 0 |

两份都是**失败会话**（API 错误中止，无工具调用）。这不是挑选结果，而是本机
`~/.claude/projects` 下仅有的两个真实导出；见 §8 的边界声明。

## 2. 读取器适配规则（`claude-jsonl` r2.0）

| 导出 `type` | 时间线 `kind` | `action` | 说明 |
|---|---|---|---|
| `user`（`message.role=user`，无 `tool_result`） | `session` | `prompt` | 轮次起点；`turn` 自 1 递增 |
| `assistant` | `session` | `assistant` / `assistant_error` | `isApiErrorMessage=true` 记 `error` |
| `user`（含 `tool_result` 块） | `tool_result` | `tool_result` | 与 `tool_use.id` 配对 |
| `system` | `system` | `system` / `system_error` | 重试与告警事件 |
| `attachment` | `attachment` | `attachment` | 只记计数与别名，不解释载荷 |
| `atis-latch` / `cost-state` / `last-prompt` / `queue-operation` | `control` | 同名 | 控制事件，不承载会话语义 |
| 其它 | `unknown` | `unmapped` | 计入 `gaps.unmapped_event_type` |

`records` 投影原样给 `rework-evidence` / `session-replay`（`seq` = 行号），
但**先经别名化**：路径、会话 ID、工具 ID 在进入器官前已替换，器官不会看到原值。

## 3. 事件统计（实测）

主样本（`99001` B）：

| 计数项 | 值 |
|---|---:|
| 总行数 | 31 |
| 空行 | 0 |
| 坏行（JSON 解析失败/非对象） | 0 |
| 事件类型 | `assistant` 1、`atis-latch` 2、`attachment` 12、`cost-state` 1、`last-prompt` 2、`queue-operation` 2、`system` 10、`user` 1 |
| 内容块类型 | `text` 1 |
| `tool_use` 块 | **0** |
| `tool_result` 块 | **0** |
| 配对 / 未配对工具调用 | 0 / 0 |
| 会话数 / 轮次数 | 1 / 1 |
| 时间范围 | `2026-10-31T08:09:29.112Z` → `2026-10-31T08:12:31.298Z` |
| 格式指纹 | `sha256:226bfa2ccbc0bc5cd36dfcfba287cee9045a34b9e7799aabc685a53e6fc86f1d` |

格式指纹算法（`traceproof.fingerprint/1`）：对
`{harness, event_types, content_block_types, top_level_keys, versions, message_envelope}`
做 canonical JSON（键排序、无多余空白）后取 sha256。只含**结构名**，不含任何值。

第二份真实导出对照：26 行，`tool_use` 0 / `tool_result` 0，
事件类型 `atis-latch` 2、`attachment` 12、`last-prompt` 1、`queue-operation` 2、
`system` 8、`user` 1，坏行 0。结论一致：格式可解析、无工具事件。

## 4. 解析缺口（manifest `gaps[]` 原文口径）

| code | count | 说明 |
|---|---:|---|
| `unmapped_event_type` | 7 | 4 类控制事件映射为 `control`，不承载会话语义 |
| `missing_timestamp` | 5 | 无 `timestamp` 的行按行号排序，时间范围只覆盖有戳事件 |
| `attachment_not_interpreted` | 12 | 附件只记事件数与别名，不解释载荷 |
| `assistant_api_error` | 1 | 会话以 API 错误结束，不产生可交付过程 |
| `no_tool_events` | 1 | 导出无任何 `tool_use`/`tool_result`，工具与文件变更域为空 |

这些缺口进入 manifest，也进入 bundle 的 `coverage.domains`：
`pipeline-runs` 标 `not_applicable`（Claude 导出没有 `pipeline-run/*` 事件类）；
`multi-agent` 也标 `not_applicable`（`observed=1`，单会话导出没有第二个可区分 agent/workspace）；
其余四域 `complete`，因此 `coverage.status=partial`。

## 5. 由真实事件派生的过程主张（临时样例，`%TEMP%`）

样例 `case_id` = `tp-r2-real-fcef815e`，由源 sha 加固定盐派生；
会话/事件/窗口一律是 HMAC 别名（`se-…` / `ev-…`），**不含原始节点值**。
样本只存在于 `%TEMP%`，不提交；下表是它的脱敏摘要。

| claim | 假设（交付方声明） | 实际（真实事件） | 结论 |
|---|---|---|---|
| `failure-handled` | 存在工具调用与结果配对（失败已处理） | 0 次工具调用、0 对 | **`refuted`** |
| `no-rework` | 没有对任何文件写入/编辑 | 0 条文件变更事件 | **`claim`** |
| `no-cross-agent-conflict` | 无跨工作区同文件冲突 | 单会话导出，没有第二个 agent/workspace | **`not_checked`** |
| `pipeline-green` | 流水线运行 `completed` | 导出无 `pipeline-run` 事件类 | **`inconclusive`** |
| `fixed-and-green` | 已修复且同一测试转绿 | 无测试运行事件、包内无修复前镜像 | **`not_checked`** |

四态各至少出现一次：`claim` 1 / `refuted` 1 / `inconclusive` 1 / `not_checked` 2；
聚合 `exit_code=1`，bundle `status=blocked`。

- `refuted` 的证据是**完整覆盖窗口**（`scope`：会话别名 + `turn 0..1`）上的缺席，
  不是「没有节点」——无节点/无窗口的 `refuted` 会被 schema 之外的语义检查拒绝（负例 07）。
- **单会话不能证明跨 agent 无冲突**：`multi-agent=complete` 要求 ≥2 个可区分
  agent/session/workspace 且写入集合可解析；本样本只有 1 个会话，故该域为
  `not_applicable`，`no-cross-agent-conflict` 只能 `not_checked`
  （`missing:["multi-agent-export"]`），断言措辞不放宽成「单会话内无冲突」。
  这是审计退回后修正的证明跳跃，`claim` 数由 2 降到 1 是正确结果。
- `not_checked` 与 `inconclusive` 必须带 `missing[]`：
  前者是「本 case 没跑这个 verb」，后者是「跑了但证据域不可判定」，两者不混用。
- 该样本证明的是**契约与真实格式适配**：真实导出的计数、指纹、缺口、四态矩阵
  能闭合；不证明工具路径已被真实输入跑通（见 §8）。

## 6. 敏感负控

在临时目录对同一份 bundle 做三组动作（发布样本本身从未被修改）：

| 步骤 | 结果 |
|---|---|
| 干净样本（4 个对象） | `LEAK_CHECK_PASS (findings=0)`；对 42 个真实敏感值（会话 ID、UUID、工具 ID、cwd、分支、消息文本）零命中 |
| 注入邮箱 + Windows 绝对路径 + `sk-` 密钥形态 | `LEAK_CHECK_FAIL (findings=3)`：`email` 1 / `abs_path_win` 1 / `secret_sk` 1 |
| 清理注入副本后重跑 | `LEAK_CHECK_PASS (findings=0)` |

泄漏检查覆盖的类：邮箱、Windows/POSIX 绝对路径、密钥形态（`sk-` / `ghp_` / `AKIA` /
`xox*-` / PEM / `api_key=` 赋值）、UUID，以及**真实值包含检查**（从原始导出收集的
会话/工具/路径/文本值不得在四个对象中出现）。检查器只输出类别与计数，不回显命中值。

`raw_included=false` 与 `leak_check.passed=true` 是发包必需条件；schema 用 `const`
把两者钉死，语义检查再复核 digest 与真实值零命中。

## 7. schema / 正例 / 负例 / 文件名（实测原文）

工具：`jsonschema 4.26.0`（draft-07），临时脚本在 `%TEMP%`，未入产品测试。

```text
schema manifest draft-07 OK
schema claims   draft-07 OK
schema bundle   draft-07 OK
schema verify   draft-07 OK
positive manifest : VALID
positive claims   : VALID
positive bundle   : VALID
positive verify   : VALID
sample claims.example.json: VALID
semantic manifest : OK
semantic claims   : OK
semantic bundle   : OK
semantic verify   : OK
negative 01 manifest missing source sha256             REJECTED (schema: 'sha256' is a required property)
negative 02 manifest unknown harness                   REJECTED (schema: 'gemini' is not one of ['claude', 'codex'])
negative 03 bundle duplicate event_id                  REJECTED (semantic: duplicate event_id)
negative 04 bundle event missing node turn             REJECTED (schema: 'turn' is a required property)
negative 05 claims duplicate claim_id                  REJECTED (semantic: duplicate claim_id)
negative 06 claims required claim without verb         REJECTED (schema: 'verb' is a required property)
negative 07 bundle refuted row without node            REJECTED (semantic: row failure-handled has no evidence node)
negative 08 bundle digest mismatch                     REJECTED (semantic: bundle digest mismatch)
negative 09 bundle raw_included true                   REJECTED (schema: False was expected)
negative 10 bundle status final                        REJECTED (schema: 'final' is not one of ['draft', 'candidate', 'blocked'])
negative 11 verify trusts bundle results               REJECTED (schema: False was expected)
negative 12 claims case_id CON                         REJECTED (schema: 'CON' should not be valid under {'pattern': ...})
negative 13 manifest multi-agent complete with one session REJECTED (schema: 1 is less than the minimum of 2)
negative 14 bundle agent-conflict claim without multi-agent coverage REJECTED (semantic: absence claim no-cross-agent-conflict without a complete coverage window)
negatives: 14/14 rejected
filename no colon: PASS
filename four suffixes / one basename: PASS
filename same basename: PASS
filename staging mirrors published names: PASS
directory whitelist clean dir: PASS
directory whitelist catches evil.txt: PASS
directory whitelist restored: PASS
reserved-name harmless: CONTRACT-001/COM10/NULL_POINT -> ACCEPT
reserved-name blocked: CON/con/PrN/aUx/NUL/COM1/com9/LPT1/lpt9/CON.txt/LPT9.x -> REJECT
reserved-name extra guards: PASS
schema draft-07 checks: 4/4 OK
positive schema: 4/4 VALID
positive semantic: 4/4 OK
filename checks: 4/4 pass
RESULT: ALL CHECKS PASSED
```

语义检查（独立于 schema）逐项覆盖：manifest 行账与六域完备、`multi-agent=complete`
要求 `observed>=2`、claims 必需覆盖与 verb↔域一致、bundle digest/事件 ID 唯一/矩阵与
claims 对齐/四态计数/`scope` 可解析/缺席型 `claim` 必须有完整覆盖窗口且不得超出
`multi-agent` 域、状态与退出码一致、verify 的 `bundle_digest` 与文件 sha 复算、
无原始日志时不得宣称 `full_recompute`。

## 8. 已知边界与 R2.2 硬门

> **R2.2b 更新（2026-11-30）**：本节 §1 / §4 / §5 对 **Codex 工具路径**的限制已被
> 真实 Codex 导出实跑覆盖（§10 单会话 A；§11 的 B/C 与 A+B 多会话）；跨会话排序、
> 真实第二份导出的第三方 `full_recompute` 重建、真实 Update 事件均已在 §11 实测。
>
> **R2.3 更新（2026-11-30）**：`agent-conflict` / `pipeline-run` 已接入 prove/bundle
> （五个核心 verb 全跑），candidate 正例由合成脱敏夹具给出（契约 §14）。
> 单会话真实样本的 `agent-conflict`、无 `pipeline-run/*` 事件的 `pipeline-run`
> 仍如实 `not_checked`，**没有**为了好看硬判 `claim`；Claude 侧工具路径真实样本
> 仍为 0，本节实测结论不变。

1. **本机真实 Claude 导出没有工具事件**：两份都是 API 失败会话，`tool_use`/`tool_result` 均为 0；
   Codex 真实导出已在 R2.2a 检出 21 次工具调用与 3 条文件变更事件（§10），
   Claude 侧「工具调用配对、文件变更」仍只被 schema/合成样例覆盖。
2. **单会话不能证明跨 agent 无冲突**：本样本 `events.sessions=1`，`multi-agent` 域只能是
   `not_applicable`（无多 agent 场景）或 `partial`（声明了多 agent 但缺导出）。
   `agent-conflict` 的缺席型 `claim` 需要 `multi-agent=complete` 且覆盖全部声明参与方；
   单会话下必须 `not_checked`/`inconclusive`。这不因「0 次写入」而放宽。
3. **R2.0 只证契约 + 格式适配**：事件计数、类型映射、坏行/未知行、指纹、
   缺口与四态矩阵在真实导出上闭合；R2.1a 实现 `case ingest` / `case prove`
   （合成日志），R2.1b 实现 `bundle build` / `bundle verify`（合成自检）。
   真实日志的第三方复核仍属 R2.2。
4. **R2.2 硬门（不变）**：产品实现必须能用**真实 Claude 或 Codex 导出**重跑，
   跨会话排序、删除/修改事件被检出、脱敏后仍可定位；若只能读合成 JSON，则停止扩张
   并提交归档建议。R2.0 不预支该结论。
5. **verify 的真实日志口径仍是 `bundle_integrity_only`**：真实样本没有入仓原始日志，
   复核方声明 `raw_trace_present=false`，因此 `full_recompute=false`。R2.1b 的
   `full_recompute` 只在同时提供原始日志 + claims 的**合成自检**里使用；
   真实日志的第二环境重跑留到 R2.2 实测。
6. **样本对象不入仓**：manifest/claims/bundle/verify 的真实派生件只在 `%TEMP%`；
   仓库只保留 schema、契约文档、器官边界与合成样例（claims + session）。

## 9. R2.1a / R2.1b 实现口径（合成日志，2026-11-29）

R2.1a 新增 `case ingest` / `case prove`，R2.1b 补齐 `case bundle build` /
`case bundle verify`；全部**只用合成日志**打通契约，本节不改变 §8 的真实输入硬门。

```console
$ traceproof case ingest --input samples/r2-contract/session.synthetic.jsonl \
    --case-id tp-r2-synthetic-0001 --out <dir> --synthetic --alias-key <text> [--json]
$ traceproof case prove --input samples/r2-contract/session.synthetic.jsonl \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    --alias-key <text> [--json]
$ traceproof case bundle build --input samples/r2-contract/session.synthetic.jsonl \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    --alias-key <text> [--json]
$ traceproof case bundle verify --bundle <dir>/tp-r2-synthetic-0001.bundle.json --out <dir> \
    [--input <jsonl>] [--claims <claims.json>] [--manifest <manifest.json>] [--json]
```

- `ingest`：读取前后 sha/字节一致；`claude`/`codex` 识别；三投影同源；
  事件/配对/六域/指纹/`gaps[]` 进入 manifest；别名化先于入账；`.staging` 先写、
  schema+digest+泄漏检查通过后才发布 `<case_id>.manifest.json`。
- `prove`：claims schema/digest/必需 5 对；从同一份读取运行
  `rework-evidence` / `session-replay` / `tool-ops-attribution`；矩阵四态只到
  stdout/`--json`，落盘只允许 manifest。**R2.3 起五个核心 verb 全跑**
  （另加 `agent-conflict` / `pipeline-run`）；输入类缺失时对应主张仍如实
  `not_checked` + `missing[]`，不写成 `claim`。
- `bundle build`：复用 prove 的同一读取与矩阵；`claims.example.json`（5 对）产出
  `status=blocked`/`exit1`，如实阻断。**denominator invariant**：任何 bundle object
  都基于 5/5 claims（`required_checks` 恰好 5 对、每对至少一条 required=true）；
  3/5（含 synthetic）→ 3，不设例外。candidate 正例见契约 §14（合成脱敏夹具，
  5/5 全 `claim`、六域 `complete`、exit 0）；缺证据/单会话/无 pipeline 均不得 candidate。
  包字段、digest、覆盖、摘要、脱敏政策与 `.staging` 发布门见契约 §13。
- `bundle verify`：无原始日志/claims → `bundle_integrity_only`、`full_recompute=false`、
  `rebuilt` 只含 `index`/`claim-matrix`；原始日志 + claims → `full_recompute=true`
  （仅合成自检），`rebuilt` 写明 organs。`integrity`/`semantics` 分开、第一处分歧、
  `trusted_bundle_results=false`；包本身 blocked → exit 1。
- **synthetic 不等于真实复核**：`synthetic=true` 只表示输入是合成件；
  `full_recompute` 的合成自检不证明真实导出已完成第三方复核。真实导出 R2.2
  仍必须按 §8 重跑。
- **负例计数**：R2.0 的 14 条负例已全部迁入产品测试——R2.1a 迁 manifest/claims
  六条（01/02/05/06/12/13），R2.1b 迁 bundle/verify 八条（03/04/07/08/09/10/11/14）；
  另加 status=accepted、matrix 与 claims 不等、evidence_ref 悬空、blocked 包
  candidate、无 raw 却 full_recompute、raw_trace_present/sha 不一致、exit/result
  矛盾等语义负例。`test/r2-contract-negative.test.js` 与 `test/r2-bundle.test.js`
  分别锁定。

## 10. R2.2a · 真实 Codex 导出实测（2026-11-30）

本节记录 **Codex 真实导出**（非合成）的只读复核。原始 JSONL、真实会话/工具 ID、
消息文本与本机路径**均未入仓**；仓库只提交脱敏 claims 样例
`samples/r2-real/claims.codex-real.json`。副本放在仓外 review 目录，源文件前后 sha 一致。

### 10.1 输入 A（主样本）

| 项 | 值 |
|---|---|
| harness / reader | `codex` / `codex-jsonl` |
| 字节数 | `523488` |
| sha256（读取前 = 读取后） | `4c777ddc28839b7f71dab1f5bede72c893d278c384f7dd000686b39b6b9697b4` |
| 行数 | 110（parsed 110 / blank 0 / bad 0） |
| 工具调用 / 结果配对 | 21 / 21，未配对 0 |
| 会话数 / 轮次数 | 1 / 4 |
| 文件变更事件 | **3**：`add` 2、`update` 0、`delete` 1（同一路径别名；delete 在源行 94） |
| 工具事件域 | `complete`，observed 42（21 use + 21 result） |
| 测试运行 | 0（`gaps.no_test_runs=1`） |
| 覆盖 | `partial`：conversation/tool-events/file-changes/test-runs=`complete`，pipeline-runs/multi-agent=`not_applicable` |
| manifest digest | `sha256:32db3b43bb4025bc2be0c40ca6b22553aab3b5c32c95c952b4bf2ecd636fd580` |

`apply_patch` 共 2 次调用：第 1 次 `Add File`，第 2 次 `Delete File` + `Add File`；
同一路径因此出现两条 add 与一条 delete。删除/修改检出不是合成补丁：R2.2a 的读取器
按 V4A 指令行生成 `file_change` 事件，路径先别名化，正文不进入任何对象。

### 10.2 真实 claims 与矩阵

`case_id=TP-CODEX-REAL-001`，`synthetic=false`，5 对必需检查 + 6 条主张
（5 对核心检查各至少 1 条 `required=true`，另加 1 条重复编辑主张；6 条均 required）。
claims 文件：
`sha256=a8b09b1135c57a076ea7b88574f860381338e084d60c3fd8f47c909f6f314ea3`，
`2970` B，digest `sha256:794f7639854e966d4a1dbfeb4aa98f8214d9d63b0ac1fcba196418eb008fb169`。

| claim | 真实 A 事实 | 结论 |
|---|---|---|
| `codex-real-no-delete` | 检出 1 条 delete 文件变更（别名 `fi-04f1d2d4eff5`，源行 94） | **`refuted`**（节点 `ev-ef6b6db0f604`） |
| `codex-real-no-repeat-edit` | 同一路径被写 2 次，返工判定 `not_rework` | **`refuted`**（节点为源行 94 的 tool_call） |
| `codex-real-tool-totals` | 21 次调用，失败 2 次，失败后同类成功=true | **`claim`** |
| `codex-real-fix-verified` | 0 次测试运行、0 个 episode | **`inconclusive`**（`missing:["test-runs"]`） |
| `codex-real-single-agent` | 单会话，`multi-agent=not_applicable` | **`not_checked`**（`missing:["multi-agent-export"]`） |
| `codex-real-pipeline-completed` | 无 pipeline 事件 | **`not_checked`**（`missing:["pipeline-events"]`） |

四态计数 `claim=1 / refuted=2 / inconclusive=1 / not_checked=2`；`case prove` rc=1。
「没有删除文件」「同一文件最多编辑 1 次」被真实事件推翻，而不是被硬凑成 claim；
无测试运行、单会话、无 pipeline 三条缺口如实保留为不可判/未检查。

- **删除/修改可定位**：delete 事件同时带脱敏 path 别名、源行号（`seq=94`）与
  `kind=delete`；`add` 事件在源行 74 与 94。证据 ref 是时间线内真实事件 ID。
- **不伪造 Update**：真实 A 的 `apply_patch` 指令行只有 Add/Delete，没有
  `Update File`；`update` 解析路径由合成结构测试覆盖，但本样本的 update 计数为 0，
  文档与回执不把它写成 1。

### 10.3 bundle 与 verify

| 项 | 值 |
|---|---|
| bundle digest | `sha256:2b2a033b8f4975ab98ea0886c35058d003388e96adea9584d01ee8f7307b245f` |
| bundle 文件 sha256 | `277bc00c24a9bb80e4ccf7fe1b016149011eb19358f8d73e6ee86d70b13e38d7` |
| status / exit | `blocked` / `1`（refuted + 必需主张不可判，如实阻断） |
| 5/5 必需检查 | 通过（`required_checks` 恰好 5 对，每对 required=true） |
| `raw_included` | `false` |
| `timeline.event_count` | 113 |
| `evidence_summary` | tool_calls 21 / file_changes 3 / test_runs 0 / pipeline_runs 0 |
| leak check | `passed=true`，`findings=0` |
| verify（raw+claims） | `full_recompute`，`result=match`，integrity/semantics 均 `ok`，`trusted_bundle_results=false`，rc=1（包本身 blocked） |
| verify（仅 bundle） | `bundle_integrity_only`，`full_recompute=false`，`rebuilt=["index","claim-matrix"]`，`result=match` |

### 10.4 负控与脱敏

- 对 A 的**仓外副本**追加 1 行坏 JSON + 1 条未知事件类型后 ingest：112 行，
  parsed 111 / bad 1；`gaps.bad_line=1`、`gaps.unmapped_event_type=1`，
  时间线分别定位到源行 111（`parse_error`）与 112（`unmapped`）；
  `coverage` 如实降为 `partial`。原始 A 与源文件 sha 未变。
- 用真实 A 的 112 个敏感原值（会话/工具 ID、cwd、消息、补丁路径等）扫描
  claims、manifest、bundle、verify 与 prove 输出：**findings=0**；未见真实路径/
  会话 ID/工具 ID/消息文本。claims 文本只含计数与断言，bundle 只含 HMAC 别名与聚合。
- `git status` 不出现任何 JSONL 副本；仓库提交的样例只有脱敏 claims。

### 10.5 本批未覆盖（留 R2.2b）

- 第二份真实 Codex 导出（`101395` B，
  sha256 `ee52a68d0efa66f53c38020f99575d4746a7e5961b5f87099b42608faa765d80`）
  已确认存在，但本批**不做跨会话排序/多 agent 判定**；单会话仍不得判无冲突。
- 第三方独立重建、跨会话时间线与真实 Update 事件样本已在 R2.2b 补齐（§11）；
  candidate 正例由 R2.3 的合成脱敏夹具给出（契约 §14）。

## 11. R2.2b · 第二真实样本、跨会话排序与第三方独立重建（2026-11-30）

本节记录 **第二份真实 Codex 导出 B**、**真实 Update 样本 C** 与 **A+B 跨会话合并**的
只读实测。原始 JSONL、真实路径/会话/工具 ID 与消息文本**均未入仓**；仓库只新增
脱敏 claims `samples/r2-real/claims.codex-real-b.json` /
`claims.codex-real-c.json`。所有副本在仓外 `%TEMP%`，读取前后源 sha 一致。

### 11.1 B / C 输入实测（复核审计预研）

| 项 | B（第二真实会话） | C（真实 Update 样本） |
|---|---:|---:|
| 字节数 | `101395` | `915418` |
| sha256（读取前 = 读取后） | `ee52a68d0efa66f53c38020f99575d4746a7e5961b5f87099b42608faa765d80` | `6137fc66777edff0524d047c8f211e1402d47ed76c6e934effb9c6ff829d6ea4` |
| 行数（parsed / blank / bad） | 34 / 0 / 0 | 338 / 0 / 0 |
| 会话数 / 轮次数 | 1 / 2 | 1 / 5 |
| 工具调用 / 配对 | 5 / 5（`exec_command` 5） | 63 / 63（`exec_command` 51、`load_workspace_dependencies` 1、`apply_patch` 6、`write_stdin` 5） |
| `apply_patch` 调用 / 指令行 | 0 / 0 | 6 / **Add 2、Update 2、Delete 2** |
| 文件变更事件 | 0 | **6**（两条路径各 3 条，见下表） |
| 测试运行 | 0 | 0 |
| 未知事件 | 0 | **1**（`web_search_call`，无 `call_id`/结果，按 `unmapped_event_type` 计） |
| 覆盖 | `partial`：conversation/tool-events/file-changes/test-runs=`complete`；pipeline/multi=`not_applicable` | `partial`：conversation=`complete`；tool-events/file-changes/test-runs=`partial`；pipeline/multi=`not_applicable` |
| gaps | `no_file_changes=1`、`no_test_runs=1` | `no_test_runs=1`、`unmapped_event_type=1` |
| manifest digest | `sha256:0684dcf30583651d97ff0bc8389ef903deb5d9d9fd337a963bc3ae66e810a044` | `sha256:95a9b2e3d73fb863e3107f793c15b4a7a9107bb243c65472b21f371872a0fcc5` |
| 格式指纹 | `sha256:a9ef2ebbf73fbeff1a4952ed8521e88c6c07813ededea3fb2ef78e79bce1127c` | `sha256:103053d64ed0c82cf96a4da00a0f7bc30988338b33e389b999b405441236f9f5` |
| 时间范围 | `2026-07-09T05:48:37.145Z` → `05:51:00.171Z` | `2026-07-04T08:39:38.536Z` → `09:12:16.793Z` |

B 的 5 次工具调用全部为 `exec_command`，无写类指令，因此 `file-changes` 覆盖
`complete` 且 observed=0（有工具事件、确无文件写入），同时 `no_file_changes` /
`no_test_runs` 作为缺口如实登记。C 的 6 条 `apply_patch` 指令行定位：

| 源行 | 指令 | 脱敏路径别名 |
|---:|---|---|
| 64 | add | `fi-6300d80693dd` |
| 91 | delete | `fi-6300d80693dd` |
| 179 | add | `fi-db715f951f2a` |
| 191 | **update** | `fi-db715f951f2a` |
| 206 | **update** | `fi-db715f951f2a` |
| 323 | delete | `fi-db715f951f2a` |

C 的 `web_search_call`（源行 202）没有 `call_id` 与工具结果，读取器不把它硬塞成
工具调用：如实计入 `unmapped_event_type`，并把 tool-events/file-changes/test-runs
降为 `partial`。这不是「解析成功也报缺口」的装饰，而是它确实让对应域不可判。

### 11.2 真实 claims 与矩阵（synthetic=false，5/5）

| 项 | B | C |
|---|---|---|
| claims 文件 | `claims.codex-real-b.json`，sha256 `5688a39e9e891ca92cb02c63bcb1ddac1cf8585ccef74519ee37037ea6ccf4bc` | `claims.codex-real-c.json`，sha256 `0134df1b06e78270b884948ef656d9d9e220b5fb36d5c5f27fe3cec485da1961` |
| claims digest | `sha256:d0ef35b417f71030524f353397fd67e00a731a899cf9af9df2a05b5f11a0763c` | `sha256:f53acfe2f6e83e07c875ae4cf111b489da6fbe270d41107edee1d9aa7188bae2` |
| 主张数 / 必需 | 5 / 5（每对 5/5 各 1 条 required） | 7 / 5（另 2 条 Add/Delete 检出为非必需） |
| 矩阵 | claim 2 / refuted 0 / inconclusive 1 / not_checked 2 | claim 0 / refuted 3 / inconclusive 2 / not_checked 2 |
| bundle digest | `sha256:8c40506826a2d8e388cdbb73e0292fd7a2a1728aee0180d143a1621528d25f1d` | `sha256:a496ffbc65bc17a0faf224a9d488f47ee61b5779cb138d804c7284c9984f1d4f` |
| bundle 文件 sha256 | `d88dd9d9913c6ff52ed4f9e58a7b42e8db491364a7c9914d14e2d42620a5ef26` | `77cbc8ea145f49ec95930ea3a86ce13053323c6d31536699f8ac220c3b509588` |
| status / exit | `blocked` / 1 | `blocked` / 1 |
| `raw_included` / leak | `false` / `findings=0` | `false` / `findings=0` |
| 时间线事件 | 34 | 344 |

- B 的必需主张：无写入 `claim`、工具总量 5/0/无恢复 `claim`；无测试运行
  `inconclusive(test-runs)`；单 agent 与 pipeline `not_checked`（`multi-agent-export` /
  `pipeline-events`）。`not_checked` 没有写成 `claim`。
- C 的必需主张：**Update 检出**（`file_updates: 0` 被 2 条 update 推翻）、
  无测试运行 `inconclusive`、工具总量 63/7/已恢复但因 `tool-events=partial`
  降为 `inconclusive`、单 agent 与 pipeline `not_checked`。两条非必需主张分别由
  Add 2 与 Delete 2 推翻，同样如实 `refuted`。
- **Update 可定位**：`codex-real-c-update-detected` 的矩阵行
  `refuted`，`evidence_ref` = `ev-eff61ea09e06`；该 bundle 事件
  `kind=file_change`、`action=update`、`file_alias=fi-db715f951f2a`、
  `source_seq=191`；summary 原文为「更新文件变更 2 次（主张上限 0）；
  首处 `fi-db715f951f2a` 第 191 行 update」。第二条 update 在 `source_seq=206`。
- 两条 bundle 均 `blocked`（非 `candidate`/`final`）；`5/5` 分母与脱敏门未放宽。

### 11.3 A+B 跨会话合并与排序

同一命令重复 `--input` 合并 A（`523488` B，sha `4c777ddc28839b7f71dab1f5bede72c893d278c384f7dd000686b39b6b9697b4`）
与 B（`101395` B，sha `ee52a68d0efa66f53c38020f99575d4746a7e5961b5f87099b42608faa765d80`）：

| 项 | 值 |
|---|---|
| 聚合字节 / sha256 | `624883` / `b125d94520925c93ead50e362ddb040d91fae741fb9da2a5fd556c4ac3bdfcd5`（= sha256(A‖B)，独立复算一致） |
| `source.inputs` | 2 条：A `sessions=1, turns=4`；B `sessions=1, turns=2`（按会话起始时间排序） |
| `events.sessions` / `turns` | **2** / **6**（未混成单会话统计） |
| 行账 / 工具 | 144 行；26 次工具调用（A 21 + B 5），52 配对 |
| 覆盖 | conversation/tool-events/file-changes/test-runs=`complete`；**multi-agent=`complete`（observed=2）**；pipeline=`not_applicable` |
| gaps | `no_test_runs=1` |
| manifest 文件 sha256（双跑） | `650a1ce3adcb602e6cdeb7d8cf541ba4f326470e9b9f725b19d9874e7f15f292`（两次一致） |
| bundle digest / 文件 sha（双跑） | `sha256:61a72517c664a819974deaad754b9c805e920138d3ea335a863cbbd9f0383837` / `39f3d34a169887f1936bf65843cfc0d423946f9dabfde08458f705a4fecdd75f`（两次一致） |
| 时间线 / 矩阵 | 147 事件；claim 2 / refuted 2 / inconclusive 1 / not_checked 2 |

- **canonical 排序**：(会话起始时间, 源 sha256)。`--input A --input B` 与
  `--input B --input A` 产出字节一致的 manifest 与 bundle（摘要见上表）。
- 多会话的缺席型主张仍只给单会话 `scope`，因此「没有更新」这类主张降级
  `inconclusive(multi-session-scope)`，不因合并而放宽缺席门；这一点在本批的
  临时 probe claims（未入仓）上实测。
- 本节的 claims 是 `%TEMP%` 探针（case `TP-R22B-AB`），**未入仓**；入仓的真实
  claims 只有 B/C 两份，避免把「多会话样本」伪装成单会话结论。

### 11.4 负控（真实副本）

| 负控 | 结果 |
|---|---|
| 3/5 claims（B 的 required_checks 删到 3 对） | `契约违约：required_checks 必须恰好覆盖五对…`，**rc=3**，不落 bundle |
| B 副本追加 1 行坏 JSON + 1 条未知事件 | 36 行，parsed 35 / bad 1；`gaps.bad_line=1`、`unmapped_event_type=1`；coverage 降为 `partial`（conversation/tool-events/file-changes/test-runs 全 `partial`） |
| 源文件 sha | A/B/C 读取前后均为 `4c777d…` / `ee52a6…` / `6137fc…`，未变 |
| 0 原始日志入仓 | `git status` 无 JSONL；`raw_included=false`；leak `findings=0` |

坏行副本的源行定位：坏 JSON 与未知事件分别成为 `parse_error` / `unmapped`
时间线事件（`source_seq` 指向合并后的全局行号）。

### 11.5 第三方独立重建（新 shell / 新 cwd / 独立进程）

构建 B/C bundle 后，在**仓外** `%TEMP%` 目录用 `cmd.exe` 起独立进程（工作目录
`%TEMP%\tp-r22b-thirdparty`，`node` 与 `bin` 用绝对路径）：

```console
> cd /d %TEMP%\tp-r22b-thirdparty
> node <repo>\bin\traceproof case bundle verify \
    --bundle %TEMP%\...\TP-CODEX-REAL-B.bundle.json --out %TEMP%\...\vb \
    --input %TEMP%\...\session-b.jsonl --claims <repo>\samples\r2-real\claims.codex-real-b.json \
    --manifest %TEMP%\...\TP-CODEX-REAL-B.manifest.json
```

| 样本 | scope / full_recompute | integrity | semantics | result | exit |
|---|---|---|---|---|---|
| B | `full_recompute` / true | ok | ok | **match** | 1（包 blocked） |
| C | `full_recompute` / true | ok | ok | **match** | 1（包 blocked） |
| A+B（两份 `--input`，顺序反转） | `full_recompute` / true | ok | ok | **match** | 1（包 blocked） |

- `rebuilt=["index","claim-matrix","organs"]`，`not_rebuilt=["timeline","redaction"]`
  （别名 key 不入包，事件 ID 无法复原）；`trusted_bundle_results=false`。
- A+B 第三方 verify 用两份 `--input` 且顺序与构建时相反，仍 `match`，
  聚合 sha 与 `source.inputs` 逐份对账通过。

### 11.6 本批边界

1. **Claude 侧真实工具路径仍为 0 样本**：两份真实 Claude 导出都是 API 失败会话；
   Claude 的 `tool_use`/`tool_result` 仍只被合成样例覆盖。
2. **C 的 `web_search_call` 不映射**：没有 `call_id`/结果，按未知事件计；
   对应域如实 `partial`。不把它包装成工具调用或静默丢弃。
3. **多会话缺席主张**：`rework` / `episode` / `totals` 的缺席型主张在多会话下仍降级
   `inconclusive(multi-session-scope)`，只给单会话 `scope`。`agent-conflict` 的缺席
   门不同：它要求 `multi-agent=complete`（≥2 个可区分工作区 + 写入集合可解析），
   自 R2.3 起按该门判定，**不是**放宽成「单会话内无冲突」。
4. **candidate 正例**自 R2.3 起由合成脱敏夹具提供（`samples/r2-contract/`
   `session.candidate-a.jsonl` + `session.candidate-b.jsonl` + `claims.candidate.json`，
   契约 §14）；真实 A/B/C 产物仍一律 `blocked`，单会话/无 pipeline 两态如实
   `not_checked`。
5. 仓库只新增脱敏 claims；manifest/bundle/verify 只存在于 `%TEMP%`。