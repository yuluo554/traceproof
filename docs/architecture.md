# 架构

## 目录

```
bin/traceproof          # 进程边界：把 argv 交给 src/cli.js，透传退出码
src/
  cli.js                # 参数解析 + 调度（≤400 行，不写业务）
  core/                 # 账本模型、退出码、校验、注册表机制（不 import verb）
  verbs/                # 一 verb 一目录；registry.js 是唯一显式注册表
    case/               # case ingest / prove / bundle build / verify 编排
  io/                   # 文件读入边界（core 不碰路径）
  data/                 # 冻结数据资产索引（原路径原字节）
  traceproof/verbs/*/data/*.json   # G7 冻结的 7 个内置规则 JSON
test/                   # 镜像 src；每 verb ≥1 端到端
docs/                   # 架构 / 契约 / 边界 / 迁移 + schemas
```

## 依赖方向

```
bin → cli → verbs → core → data
          ↘ io
```

- `core/` 只认识模型与规则机制，不认识任何器官。
- 器官之间不互相 import；共享逻辑上移到 `core/`。
- `verbs/registry.js` 集中声明 5 个动词对象 + case 命令族；
  `loadBuiltin()` 是唯一注册入口，删除了旧版的动态 `import()` 扫描。
- CLI 的 case 业务编排在 `verbs/case/commands.js`，CLI 只做参数解析与命令分发。

## 构建与测试

- `pnpm build`：`tsc -p tsconfig.json` 编译 legacy 插件 TS，`scripts/build-client.mjs` 打浏览器包。
- `pnpm test`：`pnpm run build && node --test`，22 个测试文件、1405 passed。
- `pnpm lint`：双 tsconfig 类型检查（host + client）。
- `src/**/*.js` 是traceproof 产品源码，无需编译即可被 `bin/traceproof` 与 node:test 直接加载。

## 能力登记

5 个活跃 verb：`agent-conflict`、`pipeline-run`、`rework-evidence`、
`session-replay`、`tool-ops-attribution`。另有 `list` / `check` / `case ingest` /
`case prove` / `case bundle build` / `case bundle verify` 六条命令面，全部登记在
`src/verbs/registry.js` 与 README 命令表；R2.3d 退场的 5 个不重启。
