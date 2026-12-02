/**
 * 唯一显式注册表：集中声明全部活跃能力与 CLI 命令映射。
 * 禁止目录扫描 / 动态发现；新增能力必须在此登记一行。
 */
import { register } from '../core/registry.js'
import { agentConflictVerb } from './agent-conflict/index.js'
import { pipelineRunVerb } from './pipeline-run/index.js'
import { reworkEvidenceVerb } from './rework-evidence/index.js'
import { sessionReplayVerb } from './session-replay/index.js'
import { toolOpsAttributionVerb } from './tool-ops-attribution/index.js'
import * as caseCommands from './case/commands.js'

export const BUILTIN_VERBS = [
  agentConflictVerb,
  pipelineRunVerb,
  reworkEvidenceVerb,
  sessionReplayVerb,
  toolOpsAttributionVerb,
]
export const BUILTIN_MODULES = BUILTIN_VERBS.map((verb) => verb.slug)
export const CASE_COMMANDS = caseCommands

let loaded = false
export function loadBuiltin() {
  if (loaded) return BUILTIN_VERBS
  loaded = true
  for (const verb of BUILTIN_VERBS) register(verb)
  return BUILTIN_VERBS
}
