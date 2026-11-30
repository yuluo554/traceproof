# R2 器官三分与时间线适配（traceproof）

> 口径与总计划 §B.4 一致：**10 = 核心 5 / 可选 0 / 归档 5**。
> R2.0 **不退场**任何器官：`traceproof list` 仍是 10 条，`check` 行为不变。
> 退场只在 R2.3 单批审计后执行，且不改 Stage 2 台账、历史审计、已裁决行与 waiver。
> **R2.3d 已执行归档 5 的退场**：`traceproof list` 现为 **5** 条，归档 5 的器官目录、
> 样例、现行文档与测试同批移除；本页 §1 的名单作为历史口径保留。

## 1. 三分名单

| 分类 | 数量 | 名单 |
|---|---:|---|
| 主体核心 | 5 | `agent-conflict`、`rework-evidence`、`session-replay`、`tool-ops-attribution`、`pipeline-run` |
| 可选扩展 | 0 | —（首期不留「勉强相关」的扩展位） |
| 归档出活跃面 | 5（R2.3d 已退场） | `anonymity-collapse`、`archive-extraction`、`email-evidence`、`hazard-triage`、`pattern-evidence` |

归档理由（一句话）：它们的核心对象不是「Agent 的工作过程」——
`anonymity-collapse` 判数据集 k-匿名，`archive-extraction` 判归档安全事实，
`email-evidence` 判 DNS/邮件认证，`hazard-triage` 判施工隐患，
`pattern-evidence` 判界面模式。共性账本不足以让它们留在过程举证主体里。

## 2. 五个核心器官各自回答哪条过程主张

| verb | 消费 `check` | 证据域 | 主张形态 | 时间线投影 |
|---|---|---|---|---|
| `agent-conflict` | `conflict` / `block` / `symbol-relation` | `multi-agent` | 缺席型（没有撞车） | 多会话 `sessions[]` + 写入区间 |
| `rework-evidence` | `rework` / `duplicate-candidate` / `read-edit-ratio` / `parse-note` | `file-changes` | 缺席型（没有返工） | `records` |
| `session-replay` | `episode` / `reconstruction` / `failure-signal` | `test-runs` | 存在型（已修复并转绿） | `records` + 修复前镜像 |
| `tool-ops-attribution` | `totals` / `metric` / `category` / `effective` / `suggestion` / `insufficient` 等 | `tool-events` | 存在型（失败已处理） | `opslens-events` |
| `pipeline-run` | `run` / `node` / `definition` / `compile` / `preflight` / `form` | `pipeline-runs` | 状态型（跑完了） | 流水线定义 + `pipeline-run/*` 事件 |

一个 verb 只回答一种过程问题；它不自行发现日志、不各自定义脱敏、不评价模型好坏。

## 3. R2.0 适配状态（按真实样本实测）

真实导出（Claude Code `2.1.280`，两份）只有会话/系统/附件事件，**没有任何工具调用**；
因此下表的「真实输入」列必须按事实写，不得用合成样例冒充。

| verb | 适配器 | 真实输入已覆盖 | 缺口（R2.1/R2.2 要补） |
|---|---|---|---|
| `rework-evidence` | `records` 投影（行号有序，先别名化） | 是：0 次编辑 → `no-rework` 判 `claim` | 版本链/`project_files` 需基线镜像；包内不含代码 |
| `session-replay` | `records` + `repo.files` 基线 | 否：`repo.files` 不在分享包内 → `not_checked` | 修复前镜像的来源与最小化（不能整仓入包） |
| `tool-ops-attribution` | `opslens.events/1` 投影 | 否：0 个工具事件 | `status`/`tokens`/`duration_ms` 的缺省与 `call_id` 配对 |
| `agent-conflict` | 多会话写入集合 | 否：单会话、0 写入 → `multi-agent` 域 `not_applicable`，`no-cross-agent-conflict` 判 `not_checked` | 多会话导出的会话分组与工作区别名；≥2 个可区分 agent/workspace 才能让该域 `complete` |
| `pipeline-run` | 流水线事件 | 否：Claude 导出无 `pipeline-run/*` 事件类 | 事件类来源与映射（不得凭空补零） |

「否」不是缺陷掩饰：manifest 的 `gaps[]`、bundle 的 `coverage.domains`
（`not_applicable` / `partial`）与矩阵的 `not_checked` / `inconclusive`
必须逐条写出，这就是本产品的交付缺口语义。

**R2.1a 的 prove 只调用三个 verb**：`rework-evidence` / `session-replay` /
`tool-ops-attribution` 已由 `case prove` 消费同一份读取；`agent-conflict` /
`pipeline-run` 尚未进入 prove，对应主张必须是 `not_checked` + `missing[]`
（`multi-agent-export` / `pipeline-events`），不得因为「本会话 0 写入」判 `claim`。

**多 agent 的门不能靠单会话凑**：`multi-agent=complete` 要求 ≥2 个可区分
agent/session/workspace 且写入集合可解析；单会话只能是 `not_applicable` 或 `partial`。
因此 `agent-conflict` 的缺席型主张（“跨工作区无冲突”）在单会话导出下必须是
`not_checked`/`inconclusive`，**不能**因为“本会话 0 次写入”就判 `claim`。
把断言改写成“本会话内无并发改动”等于换掉 verb/域，不属于同一条主张。

## 4. 边界纪律

1. **不为保留而保留**：可选扩展为 0；新增能力必须消费同一条时间线并能验证一条过程主张。
2. **异域账本不塞进举证包**：邮件认证、归档安全、界面模式、隐患研判即使共用
   `claim/refuted/inconclusive` 账本，也不进入过程举证包。
3. **退场即归档**：R2.3d 起归档 5 个已不在 `list` 中（器官目录 / 样例 / 现行文档 / 测试
   同批移除）；R2.0 阶段未改任何 verb 的实现与测试，历史记录保持原样。
4. **waiver 不动**：traceproof 的 `agent-conflict` / `session-replay` 两条存量 waiver
   仍按字面记录，不因本阶段分类而消失或重写。
5. **最终工件验收不进来**：文件字节级验收属于 `byteproof`；traceproof 只回答过程主张。

## 5. 退场顺序（R2.3）

1. 五个核心 verb 各自至少对应一条交付主张并跑通真实输入（R2.2 之后）；
2. 形成 5 个非会话器官的退场批，单独提交、单独 CI、单独审计 —— **R2.3d 已执行**：
   `list` 10 → 5，全量测试 3196 → 1395（减少的 1801 条全部来自退场器官的测试文件）；
3. 旧插件（host/client 半）按 D23 的 legacy 隔离方案退出活跃入口 —— **R2.3d 只做文档
   legacy 标注**（README 明示旧插件与提示词优化界面为 legacy，不代表 traceproof 主体），
   npm 旧发行名 `dsh-prompt-polisher` 保留不改名，major 迁移单独立项，不静默破坏已安装用户；
4. 历史记录（Stage 2 台账、审计、已裁决行、waiver）保持原样。