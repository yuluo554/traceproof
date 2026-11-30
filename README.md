# dsh-prompt-polisher

[![CI](https://github.com/yuluo554/traceproof/actions/workflows/ci.yml/badge.svg)](https://github.com/yuluo554/traceproof/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/dsh-prompt-polisher.svg)](https://www.npmjs.com/package/dsh-prompt-polisher)
[![license](https://img.shields.io/npm/l/dsh-prompt-polisher.svg)](https://github.com/yuluo554/traceproof/blob/main/LICENSE)

DeepSeek Harness (dsh) 桌面端插件：在聊天输入框工具行加一枚「优化提示词」按钮，点击后把输入框里的草稿交给模型改写，优化结果回填输入框，随时可继续编辑、可一键还原。交互形态对标 WorkBuddy 内置的提示词优化，图标自绘、不复用。

![优化提示词按钮与状态条](https://raw.githubusercontent.com/yuluo554/traceproof/main/docs/preview.png)

> **身份（2026-11-25 起，轨AD D；2026-11-30 R2.3d 补 legacy 标注）**
> - 仓库名 / 产品名 / CLI：**`traceproof`**（`bin/traceproof`，`package.json` 的 `bin` 只有这一条）
> - **发行包名保留旧名 `dsh-prompt-polisher`**：它**已发布 npm**（旧名 HTTP 200，`traceproof` 404），
>   改名会让已安装用户的升级路径断掉。口径是「**发行名保留旧名，CLI / 仓库名已改**」，不是两套并行。
> - **旧 dsh 插件（提示词优化按钮 / 状态条 / 设置面板）自 R2.3d 起标注为 legacy**：
>   它保留在包里、不改名、不删除，已安装用户不受影响；但它**不代表 traceproof 主体**
>   （主体是 Agent 工作过程举证包，见下一节）。
> - 旧 dsh 插件**不是 CLI 入口**，所以没有「双入口退役」；`test/entry-surface.test.js` 是**防新增**门
>   （再往 `bin` 加第二个命令即红）
> - 安装与升级命令保持不变：`dsh plugin --profile web add dsh-prompt-polisher`

---

## R2 主体：Agent 工作过程举证包（R2.1b 已实现 ingest / prove / bundle build / bundle verify）

traceproof 的产品主体是**把 Agent「做了什么、改了几轮、哪些承诺没有证据」做成可脱敏分享、
可独立复核的过程举证包**。差异化是对工作过程的主张覆盖与反证，**不是**对最终文件做缺陷验收
（那是 `byteproof` 的双边工件验收）。

R2.1a 已实现 `case ingest` / `case prove`（**合成日志**打通契约）；R2.1b 补齐
`case bundle build` / `case bundle verify`——bundle 的 blocked/candidate、integrity 与
semantics 分开、无原始日志只能 `bundle_integrity_only`。当前仅接三个 verb，
5/5 claims 的产物如实 `blocked`；candidate 正例留 R2.3 接齐五 verb 后再测。
真实 Claude/Codex 导出的工具路径与真实日志第三方复核仍留 R2.2 验收。

```console
$ traceproof case ingest --input samples/r2-contract/session.synthetic.jsonl \
    --case-id tp-r2-synthetic-0001 --out <dir> --synthetic [--alias-key <text>] [--json]
$ traceproof case prove --input samples/r2-contract/session.synthetic.jsonl \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    [--alias-key <text>] [--json]
$ traceproof case bundle build --input samples/r2-contract/session.synthetic.jsonl \
    --claims samples/r2-contract/claims.example.json --out <dir> --synthetic \
    [--alias-key <text>] [--json]
$ traceproof case bundle verify --bundle <dir>/tp-r2-synthetic-0001.bundle.json --out <dir> \
    [--input <jsonl>] [--claims <claims.json>] [--manifest <manifest.json>] [--json]
```

- `claims.example.json` 是 **5 对必需检查**的合成样本：两对未接 verb → `not_checked`，
  bundle `status=blocked` / `exit_code=1`，如实阻断。
- **denominator invariant**：任何 bundle object 都基于 **5/5** claims；
  `required_checks` 少一条即契约违约（3），**不设 synthetic 例外**。candidate 正例
  留 R2.3 把 `agent-conflict` / `pipeline-run` 接齐后再测。
- 无原始日志（或没有 claims）时 verify 只能 `bundle_integrity_only`、`full_recompute=false`，
  `rebuilt` 只含 `index` / `claim-matrix`；同时提供原始日志 + claims 才允许
  `full_recompute=true`（仅合成自检；真实日志 R2.2），且必须写明 `organs`。
- `trusted_bundle_results=false` 恒成立；包内自述数字不作为复核输入。

单器官 `traceproof check` 的契约不受影响（0/1/2/3 语义不变；`list` 在 R2.3d 起为 5 个核心器官）。

| 对象 | schema | 落盘 | 关键约束 |
|---|---|---|---|
| trace-manifest | `traceproof.r2.manifest/1` | `<case_id>.manifest.json` | 源 sha/字节、读取器、事件计数、格式指纹、解析缺口、六域覆盖 |
| claims | `traceproof.r2.claims/1` | `<case_id>.claims.json` | 断言 + 对应 verb + 必需性 + 期望证据；交付 claims 必需覆盖 5 个核心检查 |
| evidence-bundle | `traceproof.r2.bundle/1` | `<case_id>.bundle.json` | 统一时间线（别名节点）、主张矩阵四态、覆盖缺口、脱敏政策、包 digest |
| bundle-verify | `traceproof.r2.verify/1` | `<case_id>.verify.json` | 输入声明、重建范围、第一处分歧、integrity 与语义分开 |

三条红线：

1. **脱敏前置**：别名化发生在入账之前；路径、账号、密钥、邮箱、消息文本、真实会话/工具节点
   原值一律不入包，`raw_included=false`，leak check `findings=0` 是发包必需条件。
2. **四态不混用**：`claim` / `refuted` / `inconclusive` / `not_checked` 分开；下 `refuted` 必须
   带节点或完整覆盖窗口；缺证据本身是交付缺口，不默认通过。
3. **不冒充实测**：无原始日志只能 `bundle_integrity_only`，不得宣称 `full_recompute`；
   合成日志必须 `synthetic=true`；真实导出的工具路径与真实日志复核留到 R2.2。

聚合退出码 `0`（完成）/ `1`（refuted、必需 inconclusive/not_checked、verify 不一致）/
`2`（输入不合法）/ `3`（契约违约），**不改变**单器官 `check` 的 0/1/2/3。

器官边界 **10 = 核心 5 / 可选 0 / 归档 5**；R2.3d 已把归档 5 个非会话器官退出活跃面
（`list` 10 → 5），不删 waiver、不改 Stage 2 台账：
`agent-conflict` / `rework-evidence` / `session-replay` / `tool-ops-attribution` /
`pipeline-run` 为核心，其余 5 个的器官目录、样例、现行文档与测试已同批移除，
判据见 [`docs/r2-organ-boundaries.md`](docs/r2-organ-boundaries.md)。

契约与实测：

- [`docs/r2-traceproof-contract.md`](docs/r2-traceproof-contract.md)（四对象、四态、退出码、文件名/ID）
- [`docs/r2-session-gate.md`](docs/r2-session-gate.md)（真实 Claude 导出只读实测、解析缺口、敏感负控）
- [`docs/r2-organ-boundaries.md`](docs/r2-organ-boundaries.md)（5/0/5 与适配缺口）
- `docs/schemas/*.schema.json`（四份 draft-07）
- `samples/r2-contract/claims.example.json`（`synthetic=true`，不含真实事件）
- `samples/r2-contract/session.synthetic.jsonl`（`synthetic=true`，敏感形态用 `<EMAIL>` / `<ABS_PATH>` / `<SECRET>` 惰性占位符；负控值在测试运行时构造）

---

## traceproof（Stage 1 内核，与 dsh 插件并存）

本仓正在收敛成 **traceproof**：取证账本引擎 —— 给定一组「主张」和一份会话痕迹，
逐条判 `claim` / `refuted` / `inconclusive`；每条结论都必须落到**痕迹节点**
（`session_id + turn + tool_call_id`），并且**证据在入账前就已脱敏**。

内核骨架已就位（`src/traceproof/`），可执行入口只有一个 `bin/traceproof`。
旧插件（host half + client half）在过渡期内原样保留；**R2.3d 起它被明确标注为 legacy**
（见下方「旧插件 / legacy」），不代表 traceproof 主体。活跃面器官为 5 个核心 verb。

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
[claim] failure-signal — 主张「failure-signal=present」被会话痕迹支持 :: s-s2r-1#2#call-s2r-2
[claim] fix-reconstructed — 主张「reconstruction=ok」被会话痕迹支持 :: s-s2r-1#2#call-s2r-2
合计 3 条，阻断 0 条（claim=3 refuted=0 inconclusive=0）
# 退出码 0
```

契约（唯一入口 / 取证账本 / 脱敏前置 / 退出码）见 [`docs/traceproof.md`](docs/traceproof.md)。
与其余三个产品共用 `SKELETON-SPEC`：账本 = **取证账本**
（`claim` / `refuted` / `inconclusive`），`basis_ref` = 痕迹节点
（`session_id` + `turn` + `tool_call_id`），退出码 `0/1/2/3`。

| 器官（verb） | 溯源 | 状态 |
|---|---|---|
| `agent-conflict` | 迁自 target-map ④ 行 | 已迁入 `v0.0.4`；判据见 [`docs/agent-conflict.md`](docs/agent-conflict.md) |
| `pipeline-run` | 迁自 target-map ④ 行 | 已迁入 `v0.2.2`；输入/规则/输出与 §7.3 四项判据见 [`docs/pipeline-run.md`](docs/pipeline-run.md) |
| `rework-evidence` | 迁自 target-map ④ 行 | 已迁入 `v0.2.0`；输入/规则/输出与 §7.3 四项判据见 [`docs/rework-evidence.md`](docs/rework-evidence.md) |
| `session-replay` | 迁自 target-map ④ 行 | 已迁入 `v0.1.1`；判据见 [`docs/session-replay.md`](docs/session-replay.md) |
| `tool-ops-attribution` | 迁自 target-map ④ 行 | 已迁入 `v0.2.0`；输入/规则/输出与 §7.3 四项判据见 [`docs/tool-ops-attribution.md`](docs/tool-ops-attribution.md) |

归档退场（R2.3d，历史记录保留）：`anonymity-collapse` / `archive-extraction` /
`email-evidence` / `hazard-triage` / `pattern-evidence` 已退出活跃面，器官目录、样例、
现行文档与测试同批移除；判据见 [`docs/r2-organ-boundaries.md`](docs/r2-organ-boundaries.md)。

## 旧插件 / legacy（提示词优化界面）

> **Legacy 标注（R2.3d / D23）**：以下「提示词优化」能力是**旧 dsh 插件**，保留在包里、
> 不改发行名 `dsh-prompt-polisher`、不删除，已安装用户继续可用；但它**不代表 traceproof 主体**。
> traceproof 的主体是上一节的 **Agent 工作过程举证包**（`case ingest / prove / bundle`）。
> 旧插件退出活跃入口与 npm major 迁移按 D23 单独立项，不在本批静默破坏。

### 特性

- **一键优化**：`conversation.input.right` 席位按钮，读取当前草稿 → 模型改写 → 回填；原文保存在插件态，状态条（`conversation.input.dock`）提供两个还原入口：**还原上一步**（这次优化前的草稿）与**还原首次**（本会话第一次优化时手打的草稿）。
- **双模型通路**：默认走会话模型（dsh workflow 引擎 `agent()` 单代理，零配置开箱可用）；也可在设置里配置 OpenAI 兼容独立 API（base URL / 模型 / 密钥）直连，**密钥只存宿主侧，绝不下发浏览器**。
- **风格切换**：`concise`（精炼明确）/ `structured`（结构化增强）两预设，按钮旁菜单选择、localStorage 记忆默认风格；支持整段自定义模板覆盖（必须含 `{draft}` 占位符）。
- **竞态保护**：优化期间你继续打字 → 回填前弹出「替换 / 放弃」，绝不静默覆盖；会话切换自动取消在途请求。
- **引用 chips 保护**：草稿含 `@` / `/` 引用时禁用优化（改写会破坏引用记号）。

## 安装（旧插件 / legacy）

> 这一节装的是**旧 dsh 插件**（提示词优化界面），发行名仍是 `dsh-prompt-polisher`。
> 装 traceproof CLI 请用仓库根目录的 `bin/traceproof`（见上一节命令示例）。

```sh
dsh plugin --profile web add dsh-prompt-polisher
```

要求 dsh `^0.2.0-rc.1`（即 0.2.x，含预发布版本）。**真实门槛由 `package.json` 的 `peerDependencies` 表达**，dsh 启动时据此校验；不满足会拒绝加载。已验证版本：`0.2.0-rc.1`、`0.2.1-rc.2`；0.3 不在本版本支持范围。插件会自动把 workflow 引擎（`workflow-ptc`）从 web profile 的默认禁用中翻转启用——这是会话模型优化通路的前提。

## 配置

Web 设置 → 插件 → Prompt Polisher：

| 字段 | 说明 |
|---|---|
| 启用独立 API | 开启后优化优先走独立 API；关闭/未配置走会话模型。API 失败**不静默降级**，错误提示可引导切回 |
| API Base URL | OpenAI 兼容端点，默认 `https://api.deepseek.com`（自动补 `/chat/completions`） |
| API Key | 密码框只写：留空=保持已存值；宿主侧存储，跨 wire 剥除 |
| Key 环境变量名 | 备用凭据来源（默认 `DEEPSEEK_API_KEY`：credentials 服务 → 进程环境） |
| 模型 | 默认 `deepseek-chat` |
| 自定义模板 ×2 | 整段覆盖对应风格的内置提示词，必须含 `{draft}`；无效覆盖自动回退内置 |
| 客户端诊断上报 | 浏览器侧插件故障自动上报到宿主日志（不出本机），默认开启 |

全部字段 volatile：改动**免重启即时生效**（每次优化现读配置）。

## 开发

要求 Node ≥ 22（测试的真实引擎层依赖 `@deepseek-ai/dsh-workflow-ptc`，其内部用到 node 22+ 的 `Promise.withResolvers`；CI 同此版本）。

```sh
pnpm install
pnpm lint   # 双 tsc（host + client）0 错
pnpm test   # 构建 + 全量离线测试（node --test，模型 API 永不进 CI）
```

测试套件内置三道发布守门：

1. **基准**（`test/bench.test.js`）：20 个冻结用例（`data/fixtures/`）走真实优化管线（校验 → 渲染 → 桩模型 → 清洗），响应与 `data/golden/` 做**字节级比对**，外加 EOL 守门（任何冻结文件出现 CR 即失败）。重生成 golden：`node scripts/update-golden.mjs`（仅限已记录的契约变更）。
2. **locale 完整性**（`test/locale.test.js`）：zh/en 键集一致、插值占位符配对、client 源码引用的每个翻译键双语可达。
3. **脱敏审计**（`scripts/desensitize-audit.mjs`，守门于 `test/desensitize.test.js`）：阶段 7 四步的工作树部分（.gitignore 覆盖 / 内容级扫描 / 二进制白名单），全过打印 `DESENSITIZE_AUDIT_OK`。

## 目录

```
src/        host 半（管线、双通路分派、config schema、RPC 路由）+ `traceproof/` 内核与器官
client/     web 半（按钮、状态条、风格菜单、设置面板；构建为单 bundle）
scripts/    构建 / 播种 / golden 重生成 / 脱敏审计
data/       基准 fixtures 与 golden 快照（字节冻结，台账见 data/README.md）
samples/    traceproof 的可跑示例（subject + 痕迹包）
lib/        构建产物（gitignored；npm 包随 lib 发布，安装零构建）
```

设计与决策记录见仓库 `plan/` 目录（[05-里程碑](https://github.com/yuluo554/dsh-prompt-polisher/blob/main/plan/05-里程碑.md)、[06-交付对标与决策记录](https://github.com/yuluo554/dsh-prompt-polisher/blob/main/plan/06-交付对标与决策记录.md)）。

## 限制

- 草稿 trim 后少于 8 字符禁用；含 `@` / `/` 引用记号禁用（改写会丢引用）。
- 风格预设 `concise` / `structured` 两个（错误码封闭集、模板 id 清单为冻结契约）。
- 非环回连接（远程访问本机 GUI）下配置为内存模式，不可持久保存。

## 许可

MIT
