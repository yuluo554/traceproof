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

## 许可

MIT
