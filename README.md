# traceproof

把「主张」逐条对到可复核的痕迹节点上，产出带脱敏账本的取证结论。

[![CI](https://github.com/yuluo554/traceproof/actions/workflows/ci.yml/badge.svg)](https://github.com/yuluo554/traceproof/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/yuluo554/traceproof/blob/main/LICENSE)

## 30 秒上手

```bash
pnpm install
node bin/traceproof list
node bin/traceproof check session-replay \
  --input samples/session-replay.json \
  --basis samples/session-replay-traces.json
```

## 能力表

| 器官 / 命令 | 用途 | 依据口径 |
|---|---|---|
| `agent-conflict` | 多 agent 并行冲突取证 | 文件 / 区块 / 符号三级判据 |
| `pipeline-run` | 流水线运行取证 | 定义校验 / 确定性编译 / 运行事件折叠 |
| `rework-evidence` | 会话返工取证 | 版本链 / 编辑计数 / Read:Edit 比 |
| `session-replay` | 会话回归取证 | bug-fix episode / 修复 diff 还原 |
| `tool-ops-attribution` | 工具调用运行取证 | 两级聚合 / 规则归因失败模式 |
| `list` | 列出全部器官 | 显式注册表，恒为 5 项 |
| `check <slug>` | 逐条核对主张 | claim / refuted / inconclusive 三态 |
| `case … bundle …` | 入账 → 判定 → 打包 → 复算 | 四态矩阵 + `full_recompute` |

## 命令参考

| 旧命令 | 新命令 | 说明 |
|---|---|---|
| `traceproof list [--json]` | 同 | 5 个器官，磁盘序无关 |
| `traceproof check <slug> --input … [--basis …]` | 同 | 退出码 0/1/2/3 |
| `traceproof case ingest --input … --case-id … --out …` | 同 | 支持 `--synthetic --alias-key` |
| `traceproof case prove --input … --claims … --out …` | 同 | 必需 5 项主张，缺一 rc3 |
| `traceproof case bundle build\|verify …` | 同 | blocked 如实 blocked |
| `traceproof --version / --help` | 同 | 版本 / 帮助 |

CLI 与产物接口**未变**；内部模块从 `src/traceproof/**` 迁到 `src/{core,verbs,io,data}`，
测试导入路径随之迁移。逐一映射见 [docs/migration.md](docs/migration.md)。

## 产物示例

```json
{
  "product": "traceproof",
  "verb": "session-replay",
  "summary": { "blocking": 0, "total": 3, "verdicts": { "claim": 3, "refuted": 0, "inconclusive": 0 } },
  "records": [{
    "claim_id": "episode-verified",
    "verdict": "claim",
    "basis_ref": { "session_id": "s-s2r-1", "turn": 2, "tool_call_id": "call-s2r-2" }
  }]
}
```

## 边界与不宣称

- 不替代专家论证；结论只对本工具声明的判据口径负责。
- 不宣称规范原文已核对；规则包是冻结资产，逐文件 sha256 受 CI 守护。
- 真实导出仍 `blocked`；无原始日志只能 `bundle_integrity_only`，合成证据必须 `synthetic=true`。
- 脱敏前置：`raw_included=false`、泄漏检查 `findings=0`、`trusted_bundle_results=false`。
- 未宣称安全审计通过；R2.3d 已退场的 5 个器官不重启。

细节见 [architecture](docs/architecture.md) · [contracts](docs/contracts.md) · [boundaries](docs/boundaries.md)。

## 架构与性能

**保持 TS/JS 是主动的架构决策，不是未完成的 Rust 迁移。** 本仓一个 npm 包（`dsh-prompt-polisher`）里有两个产品面：

- **dsh 提示词润色插件**（TypeScript + React client，esbuild 打包 `lib/client.js` 38.1 KB，宿主是 Node/dsh 的 Cordis 插件体系）：本地只有微秒级的校验 / 模板渲染 / 输出清洗，端到端耗时由 LLM 秒级请求支配。改 Rust/WASM 只能挂在 JS 壳外，宿主接口、构建链与包体都只会变大，**收益 < 1×**。
- **取证账本 CLI**（`bin/traceproof` + `src/{cli,core,verbs,io}.js`，5 个器官 + `case` 命令族，**零运行时第三方依赖**，纯 ESM 无需编译）：冷启动 117.6 ms（`list`）/ 123.6–158.4 ms（`check`）里约 82 ms 是 Node 进程启动地板（`node -e 0` 实测 71.6–95.4 ms）；Rust 自身冷启动地板也有 10–19 ms，所以冷启动的诚实上限是 **8–12×**，到不了 100×；进程内单次 `check` 已是 **0.30–2.23 ms**（复测 0.23–1.99 ms）。

| 口径 | 实测基线（2026-12-31，Windows） | 复测（同机） | 若改 Rust（诚实估算） | 100× |
|---|---|---|---|---|
| 冷启动 `list` / `check`（新进程） | 107.1–158.4 ms（中位 117.6 / 123.6–158.4） | 113.8–204.9 ms（中位 120.2–158.2） | ~15 ms（8–12×） | ❌ 进程创建地板 10–19 ms |
| 进程内单次 `check`（5 器官） | 0.30–2.23 ms | 0.23–1.99 ms | 0.02–0.2 ms（10–30×） | ❌ 已在亚毫秒–毫秒级 |
| 插件单次润色 | LLM 秒级请求 | — | 本地外壳 < 1 ms，总量 ≈ 1× | ❌ 瓶颈是模型推理 |
| npm 包 / 解包 | 51.2 kB / 166.2 kB（87 文件，`lib/` 105.2 KB） | 51.2 kB / 166.2 kB | wasm/native 产物更大 | ❌ |
| `node --test` | 1,405 条 / 3.18 s | 1,405 条 / 3.37 s | 估计 0.3–1 s | ❌ 非用户效率指标 |

结论：在当前工作负载下，traceproof 的耗时结构是「启动地板 + 亚毫秒计算 + 秒级 LLM」，没有任何一段能通过对换语言获得 100×；保持 TS/JS 是最优架构。仅当出现 >100 MB jsonl 批量归因等新负载时，才值得把 CLI 热路径抽成独立 Rust core（由现有 JS CLI 可选调用，插件壳不动）。

完整评估（代码与依赖证据、语言无关权衡、基准表、100× 不可达原因、未来触发条件与最小边界）见 **[docs/ARCHITECTURE-REVIEW.md](docs/ARCHITECTURE-REVIEW.md)**。

## 许可

MIT
