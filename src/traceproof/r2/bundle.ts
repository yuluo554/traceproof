/**
 * R2 `case bundle build`：把同一次读取 + 同一张主张矩阵封成 evidence-bundle。
 *
 * 本模块**不重跑规则**：输入是 `proveCase()` 返回的 report / manifest / ingest，
 * 只做组装、校验、脱敏复核与发布。四态、evidence_ref、覆盖缺口全部沿用 prove。
 *
 * 严格校验（发布前）与 verify 的容错读取分开：
 *  - `validateBundle()` 是发布门：schema + integrity + semantics 任一不过都拒绝；
 *  - `validateBundleIntegrity()` / `validateBundleSemantics()` 供 verify 分别报
 *    `integrity` / `semantics`，不把「包被改过」误判成「命令用错」。
 */

import type { ClaimsObject } from './claims.js'
import { DOMAIN_OF_PAIR, REQUIRED_CHECKS } from './claims.js'
import { contentDigest, omitKey } from './canon.js'
import { R2ContractError } from './errors.js'
import { isValidCaseId, scanLeaks } from './ids.js'
import { prettyJSON } from './canon.js'
import type { IngestStats, Manifest, TimelineEvent } from './ingest.js'
import { sourceSeqOf } from './ingest.js'
import type { EvidenceRef, MatrixRow, ProveResult } from './prove.js'
import { validateNamed } from './schema.js'

export type BundleStatus = 'draft' | 'candidate' | 'blocked'
export type Verdict = 'claim' | 'refuted' | 'inconclusive' | 'not_checked'

export interface BundleRow {
  readonly claim_id: string
  readonly verb: string
  readonly required: boolean
  readonly status: Verdict
  readonly summary: string
  readonly evidence_ref?: EvidenceRef
  readonly missing?: readonly string[]
}

export interface BundleDomain {
  readonly id: string
  readonly status: 'complete' | 'partial' | 'not_applicable'
  readonly observed: number
}

export interface BundleGap {
  readonly code: string
  readonly count: number
}

export interface Bundle {
  readonly schema: 'traceproof.r2.bundle/1'
  readonly case_id: string
  readonly synthetic: boolean
  readonly status: BundleStatus
  readonly raw_included: false
  readonly producer: { readonly tool: string; readonly version: string }
  readonly redaction: {
    readonly policy_id: string
    readonly applied_before_ledger: true
    readonly alias_scope: 'bundle'
    readonly alias_algorithm: 'hmac-sha256-12'
    readonly leak_check: { readonly passed: true; readonly findings: number; readonly scanner: string }
  }
  readonly timeline: { readonly event_count: number; readonly events: readonly TimelineEvent[] }
  readonly claims_matrix: readonly BundleRow[]
  readonly coverage: {
    readonly status: 'complete' | 'partial'
    readonly domains: readonly BundleDomain[]
    readonly gaps: readonly BundleGap[]
  }
  readonly evidence_summary: {
    readonly events: number
    readonly tool_calls: number
    readonly file_changes: number
    readonly test_runs: number
    readonly pipeline_runs: number
    readonly verdict_counts: {
      readonly claim: number
      readonly refuted: number
      readonly inconclusive: number
      readonly not_checked: number
    }
  }
  readonly limits: readonly string[]
  readonly exit_code: number
  readonly digest: string
}

export interface BundleValidationIssue {
  readonly path: string
  readonly message: string
}

export interface BundleValidationContext {
  readonly claims?: ClaimsObject
  readonly manifest?: Manifest
  readonly stats?: IngestStats
  readonly timeline?: readonly TimelineEvent[]
  readonly raw_values?: readonly string[]
}

export interface BundleValidation {
  readonly issues: readonly BundleValidationIssue[]
  readonly bundle: Bundle | null
}

const DOMAIN_OF_VERB: Readonly<Record<string, string>> = Object.freeze({
  'agent-conflict': 'multi-agent',
  'rework-evidence': 'file-changes',
  'session-replay': 'test-runs',
  'tool-ops-attribution': 'tool-events',
  'pipeline-run': 'pipeline-runs',
})

const LIMITS_BASE = [
  '过程证据只回答会话内过程主张，不等于最终工件质量或字节级验收结论。',
  'bundle 不含原始日志；时间线节点为 HMAC 别名，跨包不可关联，key 不入包。',
  'R2.3 已连接五个核心 verb（rework-evidence / session-replay / tool-ops-attribution / agent-conflict / pipeline-run）；单会话导出或缺少 pipeline 事件时对应主张如实 not_checked。',
  'agent-conflict 只判跨工作区同文件改动（多会话导出）；traceproof 不跑 git，区块级不做试合并，故不声称 block 级无冲突。',
  'pipeline-run 只消费 pipeline-run/* 记录；普通工具调用（含名字含 pipeline 的）不计入流水线事件。',
  'bundle_integrity_only 只核对包内一致性；full_recompute 需提供原始日志 + claims（R2.2b 已在仓外独立进程完成一次真实日志重建）。',
  '不采信包内自述数字作为复核输入；缺席型 claim 仅在对应证据域 complete 时成立。',
  '多会话输入按 canonical 顺序（会话起始时间、源 sha256）合并；source_seq 是合并后的全局源行号，不含原文。',
] as const

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function countVerdicts(rows: readonly BundleRow[]): {
  claim: number
  refuted: number
  inconclusive: number
  not_checked: number
} {
  const counts = { claim: 0, refuted: 0, inconclusive: 0, not_checked: 0 }
  for (const row of rows) counts[row.status] += 1
  return counts
}

function blockingOf(rows: readonly BundleRow[]): boolean {
  return rows.some(
    (row) =>
      row.status === 'refuted' ||
      (row.required && (row.status === 'inconclusive' || row.status === 'not_checked')),
  )
}

/** denominator invariant：任何 bundle 都基于 5/5 claims，不设 synthetic 例外。 */
export function claimsDenominatorIssues(claims: ClaimsObject): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  const requiredKeys = claims.coverage_policy.required_checks.map((item) => `${item.verb}/${item.check}`)
  const canonicalKeys = REQUIRED_CHECKS.map((item) => `${item.verb}/${item.check}`)
  if (
    requiredKeys.length !== canonicalKeys.length ||
    new Set(requiredKeys).size !== canonicalKeys.length ||
    canonicalKeys.some((key) => !requiredKeys.includes(key))
  ) {
    issues.push({
      path: 'claims.coverage_policy.required_checks',
      message: `required_checks 必须恰好 5 对（不设 synthetic 例外；实际 ${requiredKeys.join(' / ') || '空'}）`,
    })
  }
  const requiredPairs = new Set(
    claims.claims.filter((claim) => claim.required).map((claim) => `${claim.verb}/${claim.check}`),
  )
  for (const key of canonicalKeys) {
    if (!requiredPairs.has(key)) {
      issues.push({ path: 'claims.claims', message: `${key} 没有 required=true 的主张` })
    }
  }
  return issues
}

/** 组装 evidence-bundle；不写盘。claims 必须 5/5（denominator invariant）。 */
export function buildBundle(prove: ProveResult, claims: ClaimsObject): Bundle {
  const denominator = claimsDenominatorIssues(claims)
  if (denominator.length > 0) {
    throw new R2ContractError(denominator[0].message)
  }
  const report = prove.report
  const manifest = prove.manifest
  const ingest = prove.ingest
  const status: BundleStatus = report.exit_code === 0 ? 'candidate' : 'blocked'
  // bundle 显式输出 source_seq（多输入合并后的全局源行号），供按 alias+seq+kind 定位；
  // 它只是行号，不含原文。事件 ID 仍是 HMAC 别名。
  const events = ingest.timeline.map((event) => {
    const copy = plain(event) as TimelineEvent
    const seq = sourceSeqOf(event)
    if (seq !== null) copy.source_seq = seq
    return copy
  }) as TimelineEvent[]
  const rows = plain([...report.claims_matrix]) as BundleRow[]
  const domains = plain([...manifest.coverage.domains]) as BundleDomain[]
  const gaps = manifest.gaps.map((gap) => ({ code: gap.code, count: gap.count }))
  const limits = [...LIMITS_BASE]
  const withoutDigest = {
    schema: 'traceproof.r2.bundle/1' as const,
    case_id: claims.case_id,
    synthetic: claims.synthetic,
    status,
    raw_included: false as const,
    producer: { tool: 'traceproof', version: 'r2.3' },
    redaction: {
      policy_id: 'traceproof.redact/1',
      applied_before_ledger: true as const,
      alias_scope: 'bundle' as const,
      alias_algorithm: 'hmac-sha256-12' as const,
      leak_check: { passed: true as const, findings: 0, scanner: 'traceproof.leak/1' },
    },
    timeline: { event_count: events.length, events },
    claims_matrix: rows,
    coverage: { status: manifest.coverage.status, domains, gaps },
    evidence_summary: {
      events: events.length,
      tool_calls: ingest.stats.tool_uses,
      file_changes: ingest.stats.file_changes,
      test_runs: ingest.stats.test_runs,
      pipeline_runs: ingest.stats.pipeline_runs,
      verdict_counts: countVerdicts(rows),
    },
    limits,
    exit_code: report.exit_code,
  }
  return { ...withoutDigest, digest: contentDigest(withoutDigest) }
}

/** 发布门：schema + integrity + semantics 全过才返回 bundle。 */
export function validateBundle(value: unknown, context: BundleValidationContext = {}): BundleValidation {
  const issues: BundleValidationIssue[] = []
  for (const issue of validateNamed('evidence-bundle', value)) {
    issues.push({ path: issue.path, message: issue.message })
  }
  if (issues.length > 0 || !isObject(value)) return { issues, bundle: null }
  issues.push(...validateBundleIntegrity(value, context))
  issues.push(...validateBundleSemantics(value, context))
  return { issues, bundle: issues.length === 0 ? (value as unknown as Bundle) : null }
}

export function requireBundle(value: unknown, context: BundleValidationContext = {}): Bundle {
  const checked = validateBundle(value, context)
  if (checked.issues.length > 0 || checked.bundle === null) {
    throw new R2ContractError(`bundle 校验失败：${checked.issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join('；')}`)
  }
  return checked.bundle
}

function eventCount(bundle: Record<string, unknown>): number {
  const timeline = bundle.timeline
  if (!isObject(timeline) || !Array.isArray(timeline.events)) return -1
  return timeline.events.length
}

/** 完整性：digest、事件数量/ID 唯一、输入声明与原始字节。 */
export function validateBundleIntegrity(
  value: Record<string, unknown>,
  context: BundleValidationContext = {},
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  const bundle = value as unknown as Bundle
  const digest = contentDigest(omitKey(value, 'digest'))
  if (bundle.digest !== digest) {
    issues.push({ path: 'digest', message: `digest 与 canonical JSON 不符（应为 ${digest}）` })
  }
  if (bundle.timeline.event_count !== eventCount(value)) {
    issues.push({
      path: 'timeline.event_count',
      message: `event_count=${String(bundle.timeline.event_count)} 与 events 长度 ${String(eventCount(value))} 不等`,
    })
  }
  const seen = new Set<string>()
  for (const [index, event] of bundle.timeline.events.entries()) {
    if (seen.has(event.event_id)) {
      issues.push({ path: `timeline.events[${index}].event_id`, message: `event_id 重复：${event.event_id}` })
      break
    }
    seen.add(event.event_id)
  }
  const verdictSum =
    bundle.evidence_summary.verdict_counts.claim +
    bundle.evidence_summary.verdict_counts.refuted +
    bundle.evidence_summary.verdict_counts.inconclusive +
    bundle.evidence_summary.verdict_counts.not_checked
  if (verdictSum !== bundle.claims_matrix.length) {
    issues.push({
      path: 'evidence_summary.verdict_counts',
      message: `四态计数和 ${verdictSum} 与矩阵行数 ${bundle.claims_matrix.length} 不等`,
    })
  }
  if (context.timeline !== undefined && bundle.timeline.events.length !== context.timeline.length) {
    issues.push({
      path: 'timeline.events',
      message: `时间线长度 ${bundle.timeline.events.length} 与同一读取 ${context.timeline.length} 不等`,
    })
  }
  return issues
}

/** 语义：矩阵四态/证据落点、覆盖、摘要、脱敏政策、状态与退出码。 */
export function validateBundleSemantics(
  value: Record<string, unknown>,
  context: BundleValidationContext = {},
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  const bundle = value as unknown as Bundle
  if (!isValidCaseId(bundle.case_id)) issues.push({ path: 'case_id', message: 'case_id 非法或为 Windows 保留名' })
  if (!['draft', 'candidate', 'blocked'].includes(bundle.status)) {
    issues.push({ path: 'status', message: `status 不在 draft/candidate/blocked：${String(bundle.status)}` })
  }
  if (![0, 1, 2, 3].includes(bundle.exit_code)) {
    issues.push({ path: 'exit_code', message: `exit_code 不在 0/1/2/3：${String(bundle.exit_code)}` })
  }
  const blocking = blockingOf(bundle.claims_matrix)
  if (bundle.status === 'blocked') {
    if (bundle.exit_code !== 1 || !blocking) {
      issues.push({ path: 'status', message: 'blocked 包必须 exit_code=1 且存在阻断主张' })
    }
  } else if (bundle.status === 'candidate') {
    if (bundle.exit_code !== 0 || blocking) {
      issues.push({ path: 'status', message: 'candidate 包必须 exit_code=0 且无阻断主张' })
    }
  } else if (bundle.exit_code !== (blocking ? 1 : 0)) {
    issues.push({ path: 'status', message: 'draft 包的 exit_code 与阻断状态不一致' })
  }
  if (bundle.exit_code === 2 || bundle.exit_code === 3) {
    issues.push({ path: 'exit_code', message: '已发布的 bundle 不得用输入/契约错误码 2/3' })
  }

  const claimById = new Map<string, ClaimsObject['claims'][number]>()
  if (context.claims !== undefined) {
    issues.push(...claimsDenominatorIssues(context.claims))
    if (context.claims.case_id !== bundle.case_id) {
      issues.push({ path: 'case_id', message: 'bundle.case_id 与 claims.case_id 不一致' })
    }
    if (context.claims.synthetic !== bundle.synthetic) {
      issues.push({ path: 'synthetic', message: 'bundle.synthetic 与 claims.synthetic 不一致' })
    }
    for (const claim of context.claims.claims) claimById.set(claim.claim_id, claim)
    if (bundle.claims_matrix.length !== context.claims.claims.length) {
      issues.push({
        path: 'claims_matrix',
        message: `矩阵 ${bundle.claims_matrix.length} 行与 claims ${context.claims.claims.length} 条不等`,
      })
    }
    for (const [index, claim] of context.claims.claims.entries()) {
      const row = bundle.claims_matrix[index]
      if (row === undefined) {
        issues.push({ path: `claims_matrix[${index}]`, message: `缺少 claim ${claim.claim_id} 的矩阵行` })
        continue
      }
      if (row.claim_id !== claim.claim_id) {
        issues.push({
          path: `claims_matrix[${index}].claim_id`,
          message: `矩阵 claim_id=${row.claim_id} 与 claims ${claim.claim_id} 不等`,
        })
      }
      if (row.verb !== claim.verb) {
        issues.push({
          path: `claims_matrix[${index}].verb`,
          message: `矩阵 verb=${row.verb} 与 claims ${claim.verb} 不等`,
        })
      }
      if (row.required !== claim.required) {
        issues.push({
          path: `claims_matrix[${index}].required`,
          message: `矩阵 required=${String(row.required)} 与 claims ${String(claim.required)} 不等`,
        })
      }
    }
  }

  const seenClaims = new Set<string>()
  for (const [index, row] of bundle.claims_matrix.entries()) {
    if (seenClaims.has(row.claim_id)) {
      issues.push({ path: `claims_matrix[${index}].claim_id`, message: `claim_id 重复：${row.claim_id}` })
    }
    seenClaims.add(row.claim_id)
    if (!isValidCaseId(row.claim_id)) {
      issues.push({ path: `claims_matrix[${index}].claim_id`, message: 'claim_id 非法或为 Windows 保留名' })
    }
    if (!['claim', 'refuted', 'inconclusive', 'not_checked'].includes(row.status)) {
      issues.push({ path: `claims_matrix[${index}].status`, message: `未知结论：${String(row.status)}` })
    }
    if ((row.status === 'claim' || row.status === 'refuted') && row.evidence_ref === undefined) {
      issues.push({
        path: `claims_matrix[${index}].evidence_ref`,
        message: `${row.status} 行必须带 evidence_ref（节点或完整覆盖窗口）`,
      })
    }
    if (row.status === 'inconclusive' || row.status === 'not_checked') {
      if (row.missing === undefined || row.missing.length === 0) {
        issues.push({
          path: `claims_matrix[${index}].missing`,
          message: `${row.status} 行必须写明 missing[]`,
        })
      }
    } else if (row.missing !== undefined) {
      issues.push({
        path: `claims_matrix[${index}].missing`,
        message: `${row.status} 行不应同时带 missing[]`,
      })
    }
    const ref = row.evidence_ref
    if (ref === undefined) continue
    if (ref.kind === 'node') {
      const found = bundle.timeline.events.find((event) => event.event_id === ref.event_id)
      if (found === undefined) {
        issues.push({
          path: `claims_matrix[${index}].evidence_ref.event_id`,
          message: `evidence_ref 指向不存在的时间线节点：${ref.event_id}`,
        })
      }
      continue
    }
    if (ref.kind === 'scope') {
      const scopeIssues = validateScope(bundle, index, ref, claimById)
      issues.push(...scopeIssues)
    }
  }

  const domains = bundle.coverage.domains
  if (domains.length !== 6) {
    issues.push({ path: 'coverage.domains', message: `六域必须恰好 6 个（实际 ${domains.length}）` })
  }
  const domainIds = new Set<string>()
  for (const [index, domain] of domains.entries()) {
    if (domainIds.has(domain.id)) {
      issues.push({ path: `coverage.domains[${index}].id`, message: `域重复：${domain.id}` })
    }
    domainIds.add(domain.id)
    if (domain.id === 'multi-agent' && domain.status === 'complete' && domain.observed < 2) {
      issues.push({
        path: `coverage.domains[${index}].observed`,
        message: 'multi-agent=complete 需要 observed>=2',
      })
    }
  }
  const allComplete = domains.every((domain) => domain.status === 'complete')
  if ((bundle.coverage.status === 'complete') !== allComplete) {
    issues.push({ path: 'coverage.status', message: 'coverage.status 与六域状态不一致' })
  }
  const gapCodes = new Set<string>()
  for (const [index, gap] of bundle.coverage.gaps.entries()) {
    if (gapCodes.has(gap.code)) {
      issues.push({ path: `coverage.gaps[${index}].code`, message: `gap code 重复：${gap.code}` })
    }
    gapCodes.add(gap.code)
  }
  if (context.manifest !== undefined) {
    const expectedDomains = context.manifest.coverage.domains
    for (const [index, domain] of expectedDomains.entries()) {
      const actual = domains[index]
      if (
        actual === undefined ||
        actual.id !== domain.id ||
        actual.status !== domain.status ||
        actual.observed !== domain.observed
      ) {
        issues.push({
          path: `coverage.domains[${index}]`,
          message: `与 manifest 六域不一致（期望 ${domain.id}=${domain.status}/${domain.observed}）`,
        })
      }
    }
    if (bundle.coverage.status !== context.manifest.coverage.status) {
      issues.push({ path: 'coverage.status', message: 'coverage.status 与 manifest 不一致' })
    }
    const expectedGaps = context.manifest.gaps.map((gap) => `${gap.code}:${gap.count}`)
    const actualGaps = bundle.coverage.gaps.map((gap) => `${gap.code}:${gap.count}`)
    if (expectedGaps.join('|') !== actualGaps.join('|')) {
      issues.push({ path: 'coverage.gaps', message: 'coverage.gaps 与 manifest gaps 不一致' })
    }
  }

  const counts = countVerdicts(bundle.claims_matrix)
  for (const key of ['claim', 'refuted', 'inconclusive', 'not_checked'] as const) {
    if (bundle.evidence_summary.verdict_counts[key] !== counts[key]) {
      issues.push({
        path: `evidence_summary.verdict_counts.${key}`,
        message: `计数 ${bundle.evidence_summary.verdict_counts[key]} 与矩阵 ${counts[key]} 不等`,
      })
    }
  }
  if (bundle.evidence_summary.events !== bundle.timeline.event_count) {
    issues.push({
      path: 'evidence_summary.events',
      message: `events=${bundle.evidence_summary.events} 与 event_count=${bundle.timeline.event_count} 不等`,
    })
  }
  if (context.stats !== undefined) {
    const stats = context.stats
    if (bundle.evidence_summary.tool_calls !== stats.tool_uses) {
      issues.push({ path: 'evidence_summary.tool_calls', message: `与同一读取 ${stats.tool_uses} 不等` })
    }
    if (bundle.evidence_summary.file_changes !== stats.file_changes) {
      issues.push({ path: 'evidence_summary.file_changes', message: `与同一读取 ${stats.file_changes} 不等` })
    }
    if (bundle.evidence_summary.test_runs !== stats.test_runs) {
      issues.push({ path: 'evidence_summary.test_runs', message: `与同一读取 ${stats.test_runs} 不等` })
    }
    if (bundle.evidence_summary.pipeline_runs !== stats.pipeline_runs) {
      issues.push({ path: 'evidence_summary.pipeline_runs', message: `与同一读取 ${stats.pipeline_runs} 不等` })
    }
  }

  const redaction = bundle.redaction
  if (redaction.policy_id !== 'traceproof.redact/1') {
    issues.push({ path: 'redaction.policy_id', message: `脱敏政策必须是 traceproof.redact/1` })
  }
  if (redaction.leak_check.scanner !== 'traceproof.leak/1') {
    issues.push({ path: 'redaction.leak_check.scanner', message: '泄漏扫描器必须是 traceproof.leak/1' })
  }
  if (redaction.leak_check.passed !== true || redaction.leak_check.findings !== 0) {
    issues.push({ path: 'redaction.leak_check', message: 'leak_check 必须 passed=true / findings=0' })
  }
  if (bundle.raw_included !== false) {
    issues.push({ path: 'raw_included', message: 'raw_included 必须为 false' })
  }
  const leak = scanLeaks(JSON.stringify(value), context.raw_values ?? [])
  if (leak.findings > 0) {
    issues.push({
      path: 'redaction.leak_check.findings',
      message: `输出仍有敏感类别：${Object.keys(leak.categories).join(' / ')}`,
    })
  }
  if (bundle.limits.length === 0) {
    issues.push({ path: 'limits', message: 'limits 至少一条' })
  }
  return issues
}

function validateScope(
  bundle: Bundle,
  index: number,
  ref: { readonly kind: 'scope'; readonly session: string; readonly turn_from: number; readonly turn_to: number },
  claimById: ReadonlyMap<string, ClaimsObject['claims'][number]>,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  if (ref.turn_from > ref.turn_to) {
    issues.push({
      path: `claims_matrix[${index}].evidence_ref`,
      message: `scope turn_from=${ref.turn_from} 晚于 turn_to=${ref.turn_to}`,
    })
  }
  const sessionTurns = new Map<string, number>()
  for (const event of bundle.timeline.events) {
    sessionTurns.set(event.node.session, Math.max(sessionTurns.get(event.node.session) ?? 0, event.node.turn))
  }
  if (!sessionTurns.has(ref.session)) {
    issues.push({
      path: `claims_matrix[${index}].evidence_ref.session`,
      message: `scope 指向不存在的会话：${ref.session}`,
    })
    return issues
  }
  const maxTurn = sessionTurns.get(ref.session) ?? 0
  if (ref.turn_to > maxTurn) {
    issues.push({
      path: `claims_matrix[${index}].evidence_ref.turn_to`,
      message: `scope turn_to=${ref.turn_to} 超出会话最大轮次 ${maxTurn}`,
    })
  }
  const claim = claimById.get(bundle.claims_matrix[index].claim_id)
  const domain =
    claim === undefined
      ? DOMAIN_OF_VERB[bundle.claims_matrix[index].verb]
      : DOMAIN_OF_PAIR[`${claim.verb}/${claim.check}`] ?? DOMAIN_OF_VERB[claim.verb]
  const domainStatus = bundle.coverage.domains.find((item) => item.id === domain)?.status
  if (domainStatus !== 'complete') {
    issues.push({
      path: `claims_matrix[${index}].evidence_ref`,
      message: `scope 证据要求 ${String(domain)} 域 complete（实际 ${String(domainStatus)}）`,
    })
  }
  return issues
}

/** 发布：先写 `.staging/`，复核后原样改名。 */
export function serializeBundle(bundle: Bundle): string {
  return prettyJSON(bundle)
}