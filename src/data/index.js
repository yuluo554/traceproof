/**
 * 冻结数据资产索引：这 7 个内置规则 JSON 按 R3.4 G7 保持原路径与字节不变。
 * 代码只通过相对 URL 引用，不复制、不改写。
 */
export const FROZEN_DATA = Object.freeze({
  'agent-conflict': ['agent-conflict-defaults.json'],
  'pipeline-run': ['pipeline-run-defaults.json'],
  'rework-evidence': ['rework-defaults.json'],
  'session-replay': ['session-replay-defaults.json'],
  'tool-ops-attribution': ['failure-patterns.json', 'params.json', 'thresholds.json'],
})

export function frozenDataURL(slug, file) {
  return new URL(`../../traceproof/verbs/${slug}/data/${file}`, import.meta.url)
}
