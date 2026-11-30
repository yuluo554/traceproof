/**
 * 器官目录：每个器官一个子目录 `<slug>/index.ts`，导入时向注册表登记自己的 `Verb`。
 *
 * **显式清单，不做目录扫描**：扫描式加载会把「某个器官忘了登记」变成静默空跑，
 * 而显式清单在导入失败时立刻红。活跃面只剩 5 个核心器官：`agent-conflict` /
 * `pipeline-run` / `rework-evidence` / `session-replay` / `tool-ops-attribution`。
 *
 * R2.3d 起，`anonymity-collapse` / `archive-extraction` / `email-evidence` /
 * `hazard-triage` / `pattern-evidence` 已退出活跃面（它们的核心对象不是「Agent 的
 * 工作过程」，判据见 `docs/r2-organ-boundaries.md`）；器官目录、样例、文档与测试同批移除。
 *
 * 新增器官三步（SKELETON-SPEC §1/§2）：
 *  1. 在 `src/traceproof/verbs/<slug>/index.ts` 里 `register({...})`；
 *  2. 把目录名加进下面的 `BUILTIN_MODULES`；
 *  3. 补 `test/<slug>.test.js` 与 `docs/<slug>.md`（输入 / 规则 / 输出示例）。
 */

/** 活跃内置器官目录名（相对 `traceproof/verbs`）。按 slug 字典序维护。 */
export const BUILTIN_MODULES: readonly string[] = [
  'agent-conflict',
  'pipeline-run',
  'rework-evidence',
  'session-replay',
  'tool-ops-attribution',
]

export async function loadBuiltin(): Promise<void> {
  for (const name of BUILTIN_MODULES) {
    await import(`./${name}/index.js`)
  }
}
