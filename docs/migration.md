# 迁移映射（R3.4 原地架构重写）

CLI 命令与产物 JSON 契约**未变**；变化的是代码组织、模块导入路径与测试归属。
本文件是 G1 能力矩阵与 legacy 面去向的唯一登记处。

## 1. CLI 命令（旧 → 新）

| 旧 | 新 | 结论 |
|---|---|---|
| `traceproof list [--json]` | 同 | 不变，恒 5 项 |
| `traceproof check <slug> --input … [--basis …] [--json]` | 同 | 不变 |
| `traceproof case ingest …` | 同 | 不变 |
| `traceproof case prove …` | 同 | 不变 |
| `traceproof case bundle build …` | 同 | 不变 |
| `traceproof case bundle verify …` | 同 | 不变 |
| `traceproof --version / --help` | 同 | 不变 |

退出码语义不变：`0` 无阻断 / `1` 有阻断 / `2` 输入不合法 / `3` 契约违约。

## 2. 模块路径（旧 → 新）

| 旧路径 | 新路径 | 说明 |
|---|---|---|
| `src/traceproof/cli.ts` | `src/cli.js` + `src/verbs/case/commands.js` | CLI 只解析+调度（161 行）；case 业务编排拆出 |
| `src/traceproof/index.ts` | `src/core/index.js` | `PRODUCT` / `VERSION` |
| `src/traceproof/core/*.ts` | `src/core/*.js` | ledger / trace-index / redact / registry |
| `src/traceproof/r2/*.ts` | `src/verbs/case/*.js` | ingest / prove / bundle / verify / canon / claims / ids / manifest / schema / store / errors |
| `src/traceproof/verbs/<slug>/*.ts` | `src/verbs/<slug>/*.js` | 5 个活跃 verb，一 verb 一目录 |
| `src/traceproof/verbs/index.ts` | `src/verbs/registry.js` | **唯一显式注册表**，取消动态 import |
| `bin/traceproof` | 同文件，仅改转发目标 | `../lib/traceproof/cli.js` → `../src/cli.js` |
| `test/*.test.js` | 同文件，改 import 前缀 | `../lib/traceproof/**` → `../src/**` |

数据资产按 G7 **保持原路径原字节**：`data/**`、`src/traceproof/verbs/*/data/*.json`、
`samples/r2-contract/**` 共 64 个文件未改。新代码以相对 URL 引用冻结 JSON。

## 3. 依赖方向（硬规则）

```
bin/traceproof  →  src/cli.js  →  verbs/  →  core/  →  data/
                              ↘  io/（仅文件边界）
```

- `src/verbs/registry.js` 是唯一显式注册表，禁止目录扫描 / 动态发现。
- `core/` 不 import 任何 verb；verb 之间互不 import。
- CLI 不写业务计算：只剩参数解析与调度。
- TypeScript 构建保留：`src/*.ts`（legacy 插件面）与 `client/*.tsx` 仍走 `tsc` / `esbuild`。

## 4. legacy 插件面去向登记（逐项，G1）

CLI 与 legacy 插件面在源码层完全解耦，但当前测试集与构建链仍强依赖后者；
**没有「整体退场且无测试影响」的证据，因此全部保留，不静默删除**，统一收敛到本节登记。

| 面 | 去向 | 证据（测试 / 构建依赖） |
|---|---|---|
| `client/` | 保留 | `test/locale.test.js:19,23,45-56`、`test/client-bundle.test.js:29`、`scripts/build-client.mjs:47-49`、`tsconfig.client.json:21` |
| `lib/`（顶层 9 模块） | 保留（gitignored 构建产物） | `test/api-dispatch.test.js:14-16`、`dispatch.test.js:9`、`scrub.test.js:10-12`、`rpc.test.js:19-22`、`real-engine.test.js:35`、`bench.test.js:25` + `scripts/bench-runner.mjs:15-18` |
| `lib/traceproof/**` | 由 `src/**` 取代 | 旧 TS 源码已删；干净 checkout 的 `pnpm build` 不再产出该子树 |
| `scripts/build-client.mjs` | 保留 | `package.json:53`、`test/client-bundle.test.js:29` |
| `scripts/bench-runner.mjs` | 保留 | `test/bench.test.js:26-34` |
| `scripts/desensitize-audit*.mjs` | 保留 | `test/desensitize.test.js:33,81` |
| `scripts/bench-cases / seed-fixtures / update-golden.mjs` | 保留（冻结数据维护脚本） | 无 test 直接 import；不主张退场，故不删 |
| `cordis.patch.yml` | 保留 | 无测试依赖，但无 R2 退场授权；避免静默删除 |
| `test-support/r2-helpers.mjs` | 保留 | 6 个 r2 测试 import（`r2-prove.test.js:36` 等）；它是 traceproof 测试基建，不是插件代码 |
| 顶层 `src/*.ts`（12 个） | 保留 | legacy 插件 host / 浏览器两半；被上述测试经 `lib/*.js` 间接依赖；CLI 零引用 |

R2.3d 已退场的 5 个器官（`anonymity-collapse` / `archive-extraction` / `email-evidence` /
`hazard-triage` / `pattern-evidence`）**不重启**，判据见 `docs/boundaries.md`。

## 5. 结构变化与等价对撞（G2）

- 判定 / 条数 / 四态 / 退出码 / `source` sha256 / 事件数：与基线逐项一致。
- bundle digest 依赖启动时的随机 alias-key，基线记录的一次性 digest 无法跨 run 复现；
  对撞改用固定 `--alias-key r3-golden-key`，重写前后三个产物（manifest / bundle / verify）
  与三段输出逐字节一致。
- 结构变化仅在模块路径与测试归属；产物 JSON 结构与字段未变。

## 6. 测试与验证

- `pnpm test`：1405 passed（基线 1395 + 新增端到端 10）。
- `node --test --test-name-pattern='负控 7' test/r2-candidate.test.js`：rc0（LI01 单独名模式）。
- `test/e2e.test.js`：5 个 verb 各一条「输入 → 账本 → 断言」，加 case 四命令全链路与脱敏红线。
- `test/data-integrity.test.js`：64 个数据资产 sha256 逐项对撞（G7 内建到 CI）。
