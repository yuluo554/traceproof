/**
 * R2 claims 的读取与运行期校验。
 *
 * 除了 schema 与 digest，本模块钉死三件事：
 *  1. `coverage_policy.required_checks` **恰好**是五个核心检查，且每对至少一条
 *     `required=true` 的主张（不通过「少登记一条」缩小分母）；
 *  2. `claim_id` 唯一、`verb/check` 属于五个核心对、证据域与 `assertion_kind` 对得上；
 *  3. `expect` 只允许本阶段实现能判定的键，断言文本必须已脱敏。
 */

import { readFileSync } from 'node:fs'

import { contentDigest, omitKey } from './canon.js'
import { R2ContractError, R2InputError } from './errors.js'
import { isValidCaseId, scanLeaks } from './ids.js'
import { validateNamed } from './schema.js'

export const REQUIRED_CHECKS = [
  { verb: 'rework-evidence', check: 'rework' },
  { verb: 'session-replay', check: 'episode' },
  { verb: 'tool-ops-attribution', check: 'totals' },
  { verb: 'agent-conflict', check: 'conflict' },
  { verb: 'pipeline-run', check: 'run' },
] as const

const DOMAIN_OF_PAIR_INTERNAL: Readonly<Record<string, string>> = Object.freeze({
  'rework-evidence/rework': 'file-changes',
  'session-replay/episode': 'test-runs',
  'tool-ops-attribution/totals': 'tool-events',
  'agent-conflict/conflict': 'multi-agent',
  'pipeline-run/run': 'pipeline-runs',
})

export const DOMAIN_OF_PAIR = DOMAIN_OF_PAIR_INTERNAL

const EXPECT_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'rework-evidence/rework': ['edits', 'edits_min', 'rework'],
  'session-replay/episode': ['episodes', 'episodes_min', 'status'],
  'tool-ops-attribution/totals': [
    'tool_calls',
    'tool_calls_min',
    'calls_error',
    'failures_min',
    'failure_rate',
    'recovered',
  ],
  'agent-conflict/conflict': ['conflict'],
  'pipeline-run/run': ['run'],
})

export interface ClaimsValidationOptions {
  /**
   * 合成自检样本允许只声明 5 个必需检查的子集（第二 claims 样本用于
   * 打通 candidate 路径）；非合成交付件仍必须恰好 5 对，prove 始终从严。
   */
  readonly allowPartialRequiredChecks?: boolean
}

export type AssertionKind = 'presence' | 'absence' | 'state'

export interface R2Claim {
  readonly claim_id: string
  readonly verb: string
  readonly check: string
  readonly required: boolean
  readonly assertion_kind: AssertionKind
  readonly assertion: string
  readonly expect: Readonly<Record<string, string | number | boolean | unknown[]>>
  readonly evidence_expected: {
    readonly domain: string
    readonly kind: 'node' | 'scope'
    readonly min_nodes: number
  }
}

export interface ClaimsObject {
  readonly schema: 'traceproof.r2.claims/1'
  readonly case_id: string
  readonly synthetic: boolean
  readonly coverage_policy: {
    readonly version: 'r2.0'
    readonly required_checks: ReadonlyArray<{ readonly verb: string; readonly check: string }>
  }
  readonly claims: readonly R2Claim[]
  readonly digest: string
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function pairKey(verb: string, check: string): string {
  return `${verb}/${check}`
}

function expectValueError(key: string, value: unknown): string | null {
  if (key === 'recovered') {
    return typeof value === 'boolean' ? null : 'recovered 必须是布尔值'
  }
  if (key === 'failure_rate') {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
      ? null
      : 'failure_rate 必须是 0..1 的有限数'
  }
  if (key === 'rework') {
    return value === 'present' || value === 'none' ? null : 'rework 必须是 present / none'
  }
  if (key === 'status') {
    return value === 'verified_by_run' || value === 'ended_without_pass'
      ? null
      : 'status 必须是 verified_by_run / ended_without_pass'
  }
  if (key === 'conflict' || key === 'run') {
    return typeof value === 'string' && value.trim() ? null : `${key} 必须是非空字符串`
  }
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? null
    : `${key} 必须是非负整数`
}

export function validateClaims(
  value: unknown,
  options: ClaimsValidationOptions = {},
): ClaimsObject {
  const allowPartial = options.allowPartialRequiredChecks === true
  const schemaIssues = validateNamed('claims', value)
  if (schemaIssues.length > 0) {
    throw new R2ContractError(
      `claims schema 校验失败：${schemaIssues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join('；')}`,
    )
  }
  if (!isObject(value)) throw new R2ContractError('claims 必须是 JSON 对象')

  const digest = contentDigest(omitKey(value, 'digest'))
  if (value.digest !== digest) throw new R2ContractError('claims digest 与 canonical JSON 不符')

  const caseId = String(value.case_id)
  if (!isValidCaseId(caseId)) throw new R2ContractError('case_id 非法或为 Windows 保留名')

  if (allowPartial && value.synthetic !== true) {
    throw new R2ContractError('部分 required_checks 只允许 synthetic=true 的自检样本')
  }

  const policy = value.coverage_policy
  if (!isObject(policy)) throw new R2ContractError('coverage_policy 必须是对象')
  const required = policy.required_checks
  if (!Array.isArray(required)) throw new R2ContractError('coverage_policy.required_checks 必须是数组')
  const requiredKeys = required.map((item) => {
    if (!isObject(item)) throw new R2ContractError('required_checks 项必须是对象')
    return pairKey(String(item.verb), String(item.check))
  })
  const canonicalKeys = REQUIRED_CHECKS.map((item) => pairKey(item.verb, item.check))
  if (allowPartial) {
    if (requiredKeys.length === 0 || requiredKeys.length > canonicalKeys.length) {
      throw new R2ContractError('required_checks 至少 1 对且不超过 5 对')
    }
    if (new Set(requiredKeys).size !== requiredKeys.length) {
      throw new R2ContractError(`required_checks 存在重复对：${requiredKeys.join(' / ')}`)
    }
    const unknown = requiredKeys.filter((key) => !canonicalKeys.includes(key))
    if (unknown.length > 0) {
      throw new R2ContractError(`required_checks 含非核心检查：${unknown.join(' / ')}`)
    }
  } else if (
    requiredKeys.length !== canonicalKeys.length ||
    new Set(requiredKeys).size !== canonicalKeys.length ||
    canonicalKeys.some((key) => !requiredKeys.includes(key))
  ) {
    throw new R2ContractError(
      `required_checks 必须恰好覆盖五对：${canonicalKeys.join(' / ')}（实际 ${requiredKeys.join(' / ') || '空'}）`,
    )
  }

  const rawClaims = value.claims
  if (!Array.isArray(rawClaims)) throw new R2ContractError('claims 必须是数组')
  const seen = new Set<string>()
  const requiredPairs = new Set<string>()
  for (const [index, raw] of rawClaims.entries()) {
    if (!isObject(raw)) throw new R2ContractError(`claims[${index}] 必须是对象`)
    const claimId = String(raw.claim_id)
    if (seen.has(claimId)) throw new R2ContractError(`claim_id 重复：${claimId}`)
    seen.add(claimId)
    const key = pairKey(String(raw.verb), String(raw.check))
    if (!(key in DOMAIN_OF_PAIR)) {
      throw new R2ContractError(`claims[${index}] 的 verb/check 不属于五个核心检查：${key}`)
    }
    if (allowPartial && !requiredKeys.includes(key)) {
      throw new R2ContractError(`claims[${index}] 的 ${key} 未在 required_checks 中声明`)
    }
    const evidence = raw.evidence_expected
    if (!isObject(evidence)) throw new R2ContractError(`claims[${index}].evidence_expected 必须是对象`)
    if (evidence.domain !== DOMAIN_OF_PAIR[key]) {
      throw new R2ContractError(
        `claims[${index}] 的证据域必须是 ${DOMAIN_OF_PAIR[key]}（实际 ${String(evidence.domain)}）`,
      )
    }
    const expectKind = raw.assertion_kind === 'absence' ? 'scope' : 'node'
    if (evidence.kind !== expectKind) {
      throw new R2ContractError(`claims[${index}] 的 evidence_expected.kind 必须是 ${expectKind}`)
    }
    if (raw.assertion_kind === 'absence' && evidence.min_nodes !== 0) {
      throw new R2ContractError(`claims[${index}]：缺席型主张的 min_nodes 必须是 0`)
    }
    if (raw.assertion_kind !== 'absence' && Number(evidence.min_nodes) < 1) {
      throw new R2ContractError(`claims[${index}]：存在/状态型主张的 min_nodes 必须 ≥1`)
    }
    const expect = raw.expect
    if (!isObject(expect) || Object.keys(expect).length === 0) {
      throw new R2ContractError(`claims[${index}].expect 必须是非空对象`)
    }
    for (const [expectKey, expectValue] of Object.entries(expect)) {
      if (!EXPECT_KEYS[key].includes(expectKey)) {
        throw new R2ContractError(
          `claims[${index}] 的 expect 键 ${expectKey} 本阶段不可判定（${EXPECT_KEYS[key].join(' / ')}）`,
        )
      }
      const problem = expectValueError(expectKey, expectValue)
      if (problem !== null) throw new R2ContractError(`claims[${index}]：${problem}`)
    }
    const assertion = String(raw.assertion)
    const leak = scanLeaks(assertion)
    if (leak.findings > 0) {
      throw new R2ContractError(
        `claims[${index}] 的 assertion 未脱敏（类别：${Object.keys(leak.categories).join(' / ')}）`,
      )
    }
    if (raw.required === true) requiredPairs.add(key)
  }
  for (const key of requiredKeys) {
    if (!requiredPairs.has(key)) {
      throw new R2ContractError(`必需主张覆盖缺失：${key} 没有 required=true 的主张`)
    }
  }

  return value as unknown as ClaimsObject
}

export function readClaimsFile(path: string, options: ClaimsValidationOptions = {}): ClaimsObject {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new R2InputError('无法读取 claims 文件（路径不回显）')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new R2InputError('claims 文件不是合法 JSON')
  }
  return validateClaims(parsed, options)
}