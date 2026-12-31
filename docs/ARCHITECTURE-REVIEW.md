# 架构评估：为什么 traceproof 保持 TS/JS，不改用 Rust

- 评估日期：2026-12-31
- 评估对象：`yuluo554/traceproof`（`main` @ `5db9107`，npm 包 `dsh-prompt-polisher` 0.2.0）
- 评估范围：语言/运行时选择与架构最优性（不改任何功能代码，不引入 Rust 代码）
- 结论：**保持 TS/JS（Node 宿主插件 + 零依赖 JS CLI）是当前架构下的最优决策，不是"还没来得及重写"。**

---

## 1. 结论摘要

1. **插件侧必须留在 TS/JS。** 插件的宿主是 dsh（Cordis 插件体系 + React 浏览器 bundle），对外契约是 JS 类型与服务注入（`workflowEngine` / `subagents` / `sessionController` / `connection` / `slots` / `locale` / `configForms`）。改 Rust/WASM 只能把 Rust 挂在 JS 外面（wasm-bindgen 或 napi-rs），壳层与 React 客户端一行都省不掉，反而多一条构建链、一份跨平台二进制/wasm 产物和更大的包体；而插件本地没有重计算，主要等待是 LLM 秒级请求，**收益 < 1×**。
2. **CLI 侧改 Rust 的收益真实但不足以抵消代价。** 冷启动 120–158 ms 里 80–95 ms 是 Node 进程启动地板（`node -e 0` 实测 min 80.0 / 中位 95.4 ms），Rust 最小二进制自身也有 10–19 ms 的进程创建地板（基线探针 139.5 KB：min 9.6 / 中位 18.1 ms），所以冷启动上限约 **8–12×**，永远到不了 100×；进程内单次 `check` 已是 **0.23–1.99 ms**（基线 0.30–2.23 ms），Rust 化约 10–30×，但用户感知被 LLM 秒级等待完全掩盖。收益是"省几十毫秒 × 低频调用"，代价是双语言、双分发、1,405 条测试 + 64 份 sha256 冻结数据 + 字节级 JSON/哈希契约的移植与长期维护。
3. **100× 在当前工作负载下不可达，且不是实现问题。** 逐项原因见 §4：CLI 冷启动被 Windows 进程创建地板封顶；进程内计算已进入亚毫秒–毫秒级；插件端到端被 LLM 推理支配；唯一有 100× 潜力的是"超大会话日志（>100 MB jsonl）批量解析/归因"，这是**尚未出现**的工作负载（当前最大样本 136,794 B）。
4. **若未来出现该重负载，有明确的最小可行边界**（独立 Rust core，由现有 JS CLI 以可选模块/子进程调用；插件壳不动），见 §6。**本轮不实施。**

---

## 2. 现状盘点（基于仓库真实代码与依赖）

### 2.1 一个 npm 包，两个产品面

`package.json`：`name=dsh-prompt-polisher`、`version=0.2.0`、`type=module`、`engines.node>=22`、`license=MIT`、`bin.traceproof=./bin/traceproof`；发布文件为 `bin`、`lib`、`cordis.patch.yml`、`data`、`docs/schemas`、`CHANGELOG.md`。

| 产品面 | 入口 | 语言/构建 | 运行时 |
|---|---|---|---|
| ① dsh 提示词润色插件 | `src/index.ts`（host 半）、`client/index.tsx`（client 半）、`cordis.patch.yml` | TypeScript + React TSX；`tsc` + `scripts/build-client.mjs`（esbuild）→ `lib/` | Node（宿主）+ 浏览器（client bundle） |
| ② 取证账本 CLI | `bin/traceproof` → `src/cli.js` | 纯 ESM JavaScript，**无需编译** | Node ≥22，**零运行时第三方依赖** |

`package.json` 的 `scripts`：`build = tsc -p tsconfig.json && node scripts/build-client.mjs`；`lint = tsc -p tsconfig.json --noEmit && tsc -p tsconfig.client.json`；`test = pnpm run build && node --test`。

### 2.2 插件侧：宿主是 dsh，接口是 JS/React 服务

- **host 半**（`src/index.ts`）：导出 `name` / `inject=[]` / `apply(ctx, config)` 与 schemastery `Config`；在 `apply` 里装配四件事：
  - **路由**（`src/router.ts`）：逐次读取 volatile 配置，先试独立 OpenAI 兼容 API（`src/api-dispatch.ts`，Node 全局 `fetch` 调 `/chat/completions`），否则走工作流引擎（`src/dispatch.ts` / `src/engine-half.ts`，依赖 `workflowEngine`、`subagents`、`sessionController`）；
  - **优化管线**（`src/optimize.ts`）：校验草稿（`EMPTY_DRAFT` / `TOO_LONG` / `BAD_STYLE`）→ 模板渲染（`src/templates.ts`，草稿只作为数据进入固定脚本 `POLISH_SCRIPT`）→ 模型调用 → 输出清洗（`src/scrub.ts`）；
  - **Web 半边**（`src/web.ts`）：向 `connection.fetch` 注册 3 条 RPC 路由（`/api/prompt-polisher/optimize`、`/debug`、`/test-api`），以 Cordis 子插件 + `ctx.effect` 管理生命周期；
  - **配置**（`src/config.ts`）：schemastery `Volatile` 字段，密钥字段带 `role('secret')`，只在宿主侧解析，绝不下发浏览器。
- **client 半**（`client/*.tsx|ts`，1,365 行）：React 组件 `PolishButton`（343 行）/ `PolishBar`（98 行）/ `ApiTestPanel`（353 行）/ `ErrorBoundary` / `store` / `i18n` / `style-pref`；通过 `inject = ['slots', 'locale', 'configForms']` 注入三个席位（`conversation.input.right`、`conversation.input.dock`、`plugins.bundle.config`）。
- **构建契约**（`scripts/build-client.mjs`）：esbuild 打 `client/index.tsx` → `lib/client.js`（**38.1 KB**），产物形如 `window.__ModuleLoader__.load({ id, factory: (require) => … })`，`require` 仅允许平台 seed 表（`react`、`react/jsx-runtime`、`@deepseek-ai/dsh-client-locale`），构建期扫描到任何非白名单 `require` 直接失败。
- **依赖面**：运行期只有 `@deepseek-ai/schemastery@3.18.4`（配置 schema）；peer 依赖 `@deepseek-ai/cordis ^4.0.4` 与 5 个 `@deepseek-ai/dsh-*` `^0.2.0-rc.1`，全部由 dsh 宿主提供。devDependencies 为 typescript / esbuild / react / react-dom 与 dsh 测试用包。

**含义**：插件的能力 = JS 服务编排 + React 界面 + 一次网络/引擎调用。没有可被 Rust 替换的本地计算热点。

### 2.3 取证账本 CLI：5 器官 + case 命令族

- **入口**：`bin/traceproof` 只做 `import { main } from '../src/cli.js'; process.exit(await main(process.argv.slice(2)))`。`src/cli.js` 157 行，只做参数解析与调度（`list` / `check` / `case ingest|prove|bundle build|verify` / `--version` / `--help`）。
- **依赖方向**（`docs/architecture.md` 且与代码一致）：`bin → cli → verbs → core → data`，`io` 只被 cli/case 用于读文件；`core/` 不 import 任何器官，器官之间互不 import。
- **内核**（`src/core/`）：
  - `ledger.js`（178 行）：`makeNode` / `makeRecord` / `Report`，三条结构性约束——无痕迹节点不得 `refuted`（抛 `ContractError` → 退出码 3）、节点不完整降级 `inconclusive` 并写明缺失项、证据在 `makeRecord` 内**入账即脱敏**（`redactDeep` 深拷贝 + 按键名掩码，16 个键名条目、归一化后 15 个；`Report` 固定字段顺序并确定性排序（`claim_id` → `verdict`）。
  - `trace-index.js`（82 行）：`Basis` 痕迹索引，`ref(session, turn, toolCallId)` 是器官取节点的唯一入口，取不到即 `NodeMissing`（退出码 3）。
  - `registry.js`（52 行）：`Map` 注册表 + slug 校验 `^[a-z][a-z0-9-]*$`，`allVerbs()` 按 slug 排序。
  - `redact.js`（53 行）。
- **器官**（`src/verbs/`，唯一显式注册表 `src/verbs/registry.js`，禁止目录扫描/动态发现）：`agent-conflict` / `pipeline-run` / `rework-evidence` / `session-replay` / `tool-ops-attribution`，各自 `evaluate(subject, basis)` 返回 `LedgerRecord` 可迭代对象。
- **case 命令族**（`src/verbs/case/`）：`ingest`（`ingest.js` 1,780 行，最重单文件）、`prove`（903 行）、`bundle build/verify`（`bundle.js` 461 行 + `verify.js` 515 行），以及 `canon` / `claims` / `ids` / `manifest` / `schema` / `store` / `commands`。写入走 staging + 原子发布；`ingest` 对每个输入文件**连续读两次并比对 sha256/size/mtime**（`readInputStable`），整文件 `readFileSync` 进内存解析（`parseLines` 按 `\n` 切行、逐行 `JSON.parse`）。
- **运行时依赖核验**：`src/**/*.js` 的全部 import 只有三类——Node 内置模块（`node:fs` / `node:path` / `node:util` / `node:crypto` / `node:url`）、仓内相对路径、以及 7 个自带 JSON（`import … with { type: 'json' }` 或 `docs/schemas` 读取）。**没有任何第三方包**。
- **数据资产**：`data/` 52 文件 22.7 KB、`src/traceproof/verbs/*/data/*.json` 7 文件 9.1 KB、`samples/r2-contract/` 5 文件，共 **64 个文件逐文件 sha256 冻结**（`test/data-integrity.test.js` 内建清单守门）；`docs/schemas/` 4 份 draft-07 schema（manifest / claims / bundle / verify）。
- **测试与规模**：24 个 `*.test.js`（文档 `docs/architecture.md` 里写的"22 个测试文件"略有漂移，实际 1,405 条断言、`node --test` 全绿）；按基线盘点：`src` 14,252 行、`test` 14,180 行、`client` 1,365 行、`scripts` 964 行；本仓 `src/**/*.{js,ts}` 60 文件 597.4 KB。
- **现有小口径差异（事实登记，不在本轮修）**：`package.json` 版本 0.2.0，而 CLI `--version` 输出 `traceproof 0.1.0.dev0`（`src/core/index.js` 的 `VERSION`）。

---

## 3. 语言无关的架构评估

### 3.1 插件侧：宿主是 dsh 的 TS/Node 插件 ⇒ 保持 TS/JS 是最优

| 维度 | 保持 TS/JS（现状） | 改 Rust（napi-rs 原生模块或 wasm-bindgen/WASM） |
|---|---|---|
| 宿主接口 | Cordis 插件 `apply(ctx, config)`、服务注入、`ctx.effect`、3 条 `connection.fetch` 路由、React 席位 | 宿主只认 JS 模块与 React 组件：JS/TS 壳与 React 客户端**不可省**，Rust 只能包在壳里 |
| 本地计算量 | 草稿校验、模板渲染、输出清洗、路由判定——微秒级 | 同样这些微秒级逻辑换成跨语言调用，收益 < 1 ms；相对 LLM 秒级请求是 0 |
| 包体与构建 | 一个 npm 包 51.2 kB（解包 166.2 kB / 87 文件，`lib/` 105.2 KB 含类型声明）；`tsc` + esbuild 共 2.3 s | 多一条 Rust 工具链与 wasm/native 产物（wasm 数百 KB–MB；native 需 win/mac/linux 三平台矩阵 + dsh 用户机器上的预编译分发） |
| 契约稳定 | 已有 71 条插件测试 + 20 用例 golden 字节对撞 + RPC 错误码闭集 | 全部要重做；跨语言 ABI 还要随 Node/dsh 升版维护 |
| 实际收益 | — | **< 1×（负收益）**：端到端时长 = `max(模型响应, 本地外壳)`，模型是秒级，外壳 < 1 ms |

结论：插件侧的最优架构就是"TS/JS 瘦宿主 + React 客户端 + dsh 服务注入"，**没有任何 Rust 化理由**。

### 3.2 CLI 侧：改 Rust 有 8–30× 的真实收益，但换来双语言/双分发

- **冷启动分解决定上限**：`node -e 0` 本身 80.0 ms（min）/ 95.4 ms（中位，本次 n=20；基线 71.6 / 81.7）；`import src/cli.js` 39.1 ms（基线 57.0）；真正执行一次 `check` 的进程内成本 0.23–1.99 ms——**CLI 的耗时 > 95% 是启动与模块装载，器官代码可以忽略**。
- **Rust 的地板同样存在**：基线用 139.5 KB 的 Rust release 探针实测 `min 9.6 ms / 中位 18.1 ms`（同机 `cmd /c echo hi` 16.3 / 19.0 ms）——Windows 进程创建 + Defender 扫描的物理下限。即便器官计算变为 0，CLI 冷启动也从 ~120–158 ms 降到 ~15 ms，即 **8–12×**。
- **进程内成本**：0.23–1.99 ms 换算到 Rust 大致 0.02–0.2 ms（10–30×），但收益被两点抹平：① 已是亚毫秒–毫秒，人/脚本不可感知；② 用户实际路径是"在 dsh 里点润色按钮等 LLM"，不是反复冷启动 CLI。
- **代价**：双语言仓库（JS/TS + Rust）、双分发（npm 包 + 各平台二进制或 WASM）、1,405 条行为测试移植、64 份 sha256 冻结数据与 4 份 schema 的字节级对撞、`canonicalJSON` / `sha256` / 会计等价的浮点与 JSON 序列化复刻、R2 黄金哈希（bundle sha256 `d45c5b6d…`）保持——换来的只是几十毫秒 × 低频调用。
- **权衡结论**：不做。**与方案报告 §5.4 / §8 默认值 #2 一致**（traceproof 不改 Rust，只补架构评估文档；可选 Rust 批量 core 推迟）。

### 3.3 为什么这是主动的架构决策，而不是"没做"

现有仓库已经完成了语言无关的架构收敛：显式注册表（`src/verbs/registry.js`，5 个器官 + case 命令）、内核与 IO 分离（`core/` 不碰路径）、零运行时依赖（CLI 只用 Node 内置模块）、确定性账本（字段序固定、无时间戳/绝对路径、两次运行字节一致）、脱敏前置为结构性约束、64 份数据 sha256 守门、黄金对撞（G2）与 20 用例 golden 字节比对、`node --test` 3.4 秒全量回归。**在这个架构里，语言只剩"宿主兼容性 vs 启动几十毫秒"的单一权衡**，而宿主兼容性在插件侧是硬约束，因此选择 TS/JS 是终点，不是中间态。

---

## 4. 实测基准与"100×"可达性

### 4.1 口径与来源

- 机器：Windows x64、Node v24.15.0、pnpm 10.34.5（基线环境同时记录 Rust 1.95.0 用于 spawn floor）。
- **基线**（来自 `baselines/`，2026-12-31 采集）：
  - `traceproof_cold.json`：每次新起 `node bin/traceproof …`，n=10，取 min/median/max 与峰值工作集；
  - `traceproof_inproc.json`：`import` 后循环 `await main(argv)` 40 次，stdout 抑制，`performance.now()`；
  - `traceproof_test.json`：`node --test` 整墙钟；
  - `summary.json`：`npm pack --dry-run`、RSS、行数等汇总；
  - spawn floor（`summary.json.spawn_floors_ms`）：`node -e 0` 71.6 / 81.7 ms、Rust 探针 9.6 / 18.1 ms、`cmd /c echo hi` 16.3 / 19.0 ms。
- **本次复测**（同机当次，脚本 `bench-recheck.mjs`，原始输出 `bench-recheck.json` 存任务目录，不入仓）：冷启动 n=10、`node -e 0` n=20、进程内 n=40、`npm pack --dry-run`、`pnpm install/build/lint/test`。

### 4.2 冷启动（新进程，ms）

| 命令 | 基线 min / 中位 / max | 复测 min / 中位 / max |
|---|---|---|
| `list` | 107.1 / 117.6 / 127.7 | 136.4 / 158.2 / 204.9 |
| `check agent-conflict` | 119.5 / 128.0 / 131.3 | 128.0 / 141.2 / 166.7 |
| `check pipeline-run` | 120.8 / 125.9 / 137.7 | 116.5 / 131.5 / 136.9 |
| `check rework-evidence` | 119.2 / 123.6 / 148.8 | 113.8 / 121.5 / 132.3 |
| `check session-replay` | 117.8 / 132.3 / 149.9 | 113.9 / 120.2 / 168.2 |
| `check tool-ops-attribution` | 134.6 / 158.4 / 192.3 | 137.6 / 149.5 / 163.4 |

> 复测与基线同量级；中位偏高 10–25%（Windows 后台负载/Defender 抖动），最小值基本重合（113.8–137.6 vs 107.1–134.6）。所有命令 rc=0。

### 4.3 启动地板与 import（ms）

| 项 | 基线 | 复测 |
|---|---|---|
| `node -e 0`（min / 中位） | 71.6 / 81.7 | 80.0 / 95.4（max 112.2，n=20） |
| `await import(src/cli.js)` | 57.0 | 39.1 |
| Rust 极小 release 二进制 139.5 KB（min / 中位） | 9.6 / 18.1 | 未重测（引用基线） |
| `cmd /c echo hi`（min / 中位） | 16.3 / 19.0 | 未重测（引用基线） |
| `python -c pass`（min / 中位） | 27.5 / 33.4 | 未重测（引用基线） |

### 4.4 进程内单次 `check`（ms，40 次中位）

| 器官 | 输入样本 | 基线 中位 / p90 | 复测 中位（min–max） |
|---|---|---|---|
| `agent-conflict` | 1,894 B | 0.304 / 0.439 | 0.229（0.179–0.529） |
| `pipeline-run` | 5,489 B | 0.657 / 1.424 | 0.526（0.414–1.250） |
| `rework-evidence` | 8,482 B | 0.412 / 1.071 | 0.313（0.258–0.464） |
| `session-replay` | 6,817 B | 0.315 / 0.454 | 0.301（0.244–0.530） |
| `tool-ops-attribution` | 136,794 B | 2.233 / 3.253 | 1.989（1.606–3.405） |

> 复测整体比基线低 15–30%（缓存热 + 机器状态），量级一致：**0.23–1.99 ms**。最重的 `tool-ops-attribution` 与最大样本（136 KB）一致，1.99 ms 里主要是 `JSON.parse` 与聚合，不是算法复杂度。

### 4.5 包体、内存、测试

| 项 | 基线 | 复测 |
|---|---|---|
| npm 包 `npm pack --dry-run` | 51.2 kB（解包 166.2 kB / 87 文件） | 51.2 kB（解包 166.2 kB / 87 文件） |
| `lib/` | 107.7 KB（`client.js` 39.0 KB） | 105.2 KB（25 文件含 .d.ts；`client.js` 38.1 KB） |
| 内存 | 进程内 RSS 58.9 MB；冷启动峰值 WS 48.1–51.6 MB | 进程内 RSS 65.2 MB |
| `node --test` | **1,405 pass / 0 fail / 3.18 s** | **1,405 pass / 0 fail / 3.37 s**（`duration_ms` 3366.5） |
| `pnpm run build` | ~2 s | 2.3 s |
| `pnpm lint`（双 tsconfig） | — | 0 错（~2.9 s） |
| `pnpm install --frozen-lockfile` | 8.8 s | 1.6 s（热 pnpm store；node_modules 62.9 MB） |

### 4.6 "100×"逐口径核对：哪些不可能、为什么

| 口径 | 现状实测 | 假设改 Rust | 诚实可达 | 100×？ | 不可能的原因 |
|---|---|---|---|---|---|
| 插件：单次润色端到端 | 秒级（LLM 推理 + 回传） | 本地校验/渲染/清洗 < 1 ms | **≈1×（<1×）** | ❌ | 端到端由模型推理支配；换成 Rust 只改 <1 ms 的外壳 |
| 插件：加载/打包 | esbuild 产物 38.1 KB；作为一个 JS 模块加载 | 需 wasm/native 桥 + 胶水 | 负收益 | ❌ | 宿主是 React/Cordis/浏览器 `ModuleLoader`，壳层不可省 |
| CLI 冷启动 `list`/`check` | 基线 117.6 / 123.6–158.4 ms；复测 120.2–158.2 ms（min 113.8–137.6） | 受 Rust 自身 10–19 ms 地板限制 → ~15 ms | **8–12×** | ❌ | 80–95 ms 是 `node` 进程启动地板；Rust 也有 9.6–19 ms 的 Windows 进程创建下限；"150 ms → 1.5 ms"物理上不成立 |
| CLI 进程内单次 `check` | 0.23–1.99 ms（基线 0.30–2.23） | ~0.02–0.2 ms 量级 | **10–30×** | ❌ | 已在亚毫秒–毫秒级；`JSON.parse`/IO 占比高；再快也被 LLM 秒级等待掩盖 |
| `case ingest` 解析 | 当前样本 14 行 / ~6.9 KB，整文件 `readFileSync` 两次 | 流式解析 + 零拷贝 | 当前样本 3–10× | ❌ | 当前输入极小，时间在进程启动；只有 >100 MB jsonl 才形成热点 |
| `node --test` 1,405 条 | 3.37 s | 估计 0.3–1 s | 3–10× | ❌ | 已是秒级，且不是用户侧效率指标 |

**一句话**：traceproof 的耗时结构是"**启动地板 + 亚毫秒计算 + 秒级 LLM**"，三段里没有任何一段能通过对换语言获得 100×：第一段被 OS 地板封顶，第二段基数太小，第三段不在本仓。

---

## 5. 若未来要做 Rust：触发条件与最小可行边界（本轮不实施）

### 5.1 触发条件（任一成立才重新评估）

1. 出现 **>100 MB jsonl 批量分析**需求（例如多会话全量归因、跨项目审计），且 `case ingest` / `tool-ops-attribution` 在真实数据上单次 > 5 s 或内存超 1 GB——注意现状 `readInputStable` 会把整个文件读进内存两次，这是届时第一个瓶颈；
2. 需要**高频无 Node 环境分发**（如 CI/服务端每次提交都跑 `traceproof check`，或分发给没有 Node ≥22 的机器）；
3. 进程内单次 `check` 在真实语料上稳定 > 50 ms（例如样本规模从 136 KB 增到 MB 级）；
4. CLI 被用作库（而非子进程）且调用量达到"每秒多次"的批处理场景。

在以上条件出现前：**不启动 Rust 迁移**。

### 5.2 最小可行边界（若触发）

- **只抽热点，不重写产品**：独立 crate `traceproof-core-rs`，范围限定为"JSONL 解析 → 事件投影/聚合 → 归因"或整个 5 器官的纯计算；**不碰**插件壳、React client、RPC 路由、配置 schema、`docs/schemas`、`cordis.patch.yml`。
- **接口最小**：只接受/输出 JSON 与 JSONL；继续输出既有账本/清单字段顺序（字节级一致），复用 `canonicalJSON` 的哈希口径；不引入独立状态存储。
- **调用方式**：现有 JS CLI 保持唯一入口；Rust 以**可选**形态接入（`napi-rs` 原生模块或独立子进程，feature flag 默认关闭），JS 侧保留纯 JS 回退路径，确保无 Rust 工具链也能安装与测试。
- **验收门槛**：① 原 1,405 条测试语义等价 + 差分（同一批 jsonl：stdout/产物逐字节一致）；② 64 份冻结数据 sha256 不变；③ R2 黄金哈希（如 bundle sha256 `d45c5b6d…`）不变；④ 基准单列（大日志吞吐），不混入插件加载或小样本冷启动；⑤ 三平台（Windows/macOS/Linux）预编译矩阵与回退测试。
- **明确不做**：不替换插件运行时、不把 WASM 塞进 dsh 浏览器 bundle、不改命令面与退出码 0/1/2/3。

---

## 6. 复测方法与复现

```powershell
# 1) 安装、构建、类型检查、全量测试（需要 Node ≥ 22、pnpm 10）
pnpm install --frozen-lockfile
pnpm run build      # tsc + esbuild → lib/（含 lib/client.js）
pnpm lint           # 双 tsconfig：host + client
node --test         # 1,405 条；本机 3.37 s

# 2) 冷启动 / import / 进程内（复测脚本见任务目录 bench-recheck.mjs，不随仓提交）
node bench-recheck.mjs   # 产出 bench-recheck.json：noop / list / 5 器官 check / import / inproc

# 3) 包体
npm pack --dry-run
```

任务目录原始数据：`bench-recheck.json`（复测）、`wave4-traceproof-arch-report.md`（结论摘要）；全量历史基线在 `artifacts/1ce43a91-…/baselines/`（`summary.json`、`traceproof_cold.json`、`traceproof_inproc.json`、`traceproof_test.json`、`traceproof_node_test.txt`）。

---

## 7. 限制与未验证项

1. **操作系统差异**：冷启动数字全部采自 Windows 11（Defender 实时扫描 + NTFS），不能外推到 Linux/macOS；CI 为 Ubuntu + Node 22，冷启动绝对值会不同，但"启动地板主导"的结构不变。
2. **复测波动**：冷启动中位相对基线偏高 10–25%（`list` 158.2 vs 117.6），同机同期 `node -e 0` 也从 81.7 升到 95.4，属环境波动；判断以 min 与量级为准。
3. **进程内计时口径**：包含 `console.log` 被抑制后的字符串拼接与 `JSON.stringify`，不含进程启动与模块装载；与"端到端 CLI"不同口径，不可混算。
4. **插件真实模型时延未测**：本轮离线环境未调用外部 LLM（`src/api-dispatch.ts` 走 `fetch`、`engine-half` 需 dsh 宿主），"秒级"来自调用结构与常规模型时延，不是本机逐次测量的网络数据。
5. **Rust 侧未在本仓实测**：Rust 冷启动地板引用基线探针（`baselines/bench_spawn_floors.py` / `rustprobe`），本轮未重编探针；8–12× 的估算基于该地板，不构成对某个具体 Rust 实现的承诺。
6. **测试计数文档漂移**：`docs/architecture.md` 写"22 个测试文件"，实际为 24 个 `*.test.js`（1,405 条断言不变）；本轮只记录，不顺带修改该文档。
7. **版本显示差异**：`package.json` 0.2.0 与 CLI `--version` 的 `traceproof 0.1.0.dev0` 不一致，属既有状态，未在本轮改动。
8. **CI 未在本机复现**：本机为 Windows + Node 24.15（`pnpm install/build/lint/test` 全绿）；GitHub Actions（Ubuntu + Node 22，`--frozen-lockfile` + `pnpm lint` + `pnpm test`）的实际结果以 PR 检查为准，见任务报告。
