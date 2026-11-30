/**
 * R2 `case bundle verify`：第三方复核入口。
 *
 * 关键口径（契约 §7）：
 *  - `integrity` 与 `semantics` 分开记录，第一处分歧写进对应检查；
 *  - 拿不到原始日志（或没有 claims）只能 `bundle_integrity_only`，
 *    `full_recompute=false`，`rebuilt` 只允许 `index` / `claim-matrix`；
 *  - 有原始日志且提供 claims 时才允许 `full_recompute=true`（仅合成自检），
 *    `rebuilt` 写明 organs，且不把包内数字当输入；
 *  - `trusted_bundle_results` 恒 `false`；
 *  - 包本身 `blocked` 时即使 `result=match` 也 `exit_code=1`。
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

import { contentDigest, omitKey, prettyJSON, sha256Hex } from './canon.js'
import type { Bundle, BundleValidationIssue } from './bundle.js'
import {
  validateBundleIntegrity,
  validateBundleSemantics,
} from './bundle.js'
import { readClaimsFile, type ClaimsObject } from './claims.js'
import { R2ContractError, R2InputError } from './errors.js'
import { Aliaser, isValidCaseId, randomAliasKey, scanLeaks } from './ids.js'
import {
  aggregateSource,
  ingestInputs,
  orderInputs,
  readInputStable,
  scanManifest,
  type IngestResult,
  type Manifest,
  type TimelineEvent,
} from './ingest.js'
import { requireManifest, validateManifest } from './manifest.js'
import { buildReport, type ProveReport } from './prove.js'
import { validateNamed } from './schema.js'
import {
  assertOutputDir,
  discardStaged,
  objectName,
  publishStaged,
  writeStaged,
} from './store.js'

export type VerifyCheckStatus = 'ok' | 'mismatch' | 'not_checked'
export type RebuiltPart = 'index' | 'claim-matrix' | 'organs' | 'timeline' | 'redaction'
export type VerifyResultName = 'match' | 'mismatch' | 'incomplete'

export interface VerifyDivergence {
  readonly path: string
  readonly expected: string
  readonly actual: string
}

export interface VerifyCheck {
  readonly status: VerifyCheckStatus
  readonly first_divergence: VerifyDivergence | null
}

export interface VerifyReport {
  readonly schema: 'traceproof.r2.verify/1'
  readonly case_id: string
  readonly synthetic: boolean
  readonly input_declaration: {
    readonly raw_trace_present: boolean
    readonly raw_trace_sha256: string | null
    readonly bundle_sha256: string
    readonly bundle_digest: string
  }
  readonly scope: 'full_recompute' | 'bundle_integrity_only'
  readonly recompute: {
    readonly full_recompute: boolean
    readonly rebuilt: readonly RebuiltPart[]
    readonly not_rebuilt: readonly RebuiltPart[]
    readonly trusted_bundle_results: false
  }
  readonly integrity: VerifyCheck
  readonly semantics: VerifyCheck
  readonly result: VerifyResultName
  readonly exit_code: number
  readonly notes: readonly string[]
}

export interface VerifyOptions {
  readonly inputPaths?: readonly string[]
  readonly claimsPath?: string
  readonly manifestPath?: string
}

export interface VerifyResult {
  readonly report: VerifyReport
  readonly bundle: Bundle
  readonly bundleSha256: string
}

export interface VerifyValidationContext {
  readonly bundle: Bundle
  readonly actualBundleSha256: string
}

const NOTE_INTEGRITY_ONLY =
  'bundle_integrity_only：未同时提供原始日志与 claims，未重跑器官；结果只覆盖包内一致性。'
const NOTE_FULL =
  'full_recompute：已用原始日志与 claims 重跑三个 verb；不采信包内自述数字。'
const NOTE_ALIAS =
  'timeline/redaction 未重建：别名 key 不入包，无法复原事件 ID；时间线只做包内结构核对。'
const NOTE_MANIFEST =
  'manifest 与原始日志的 sha/字节按输入声明对账；不一致写入 integrity 第一处分歧。'

function clip200(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 197)}...`
}

function issueDivergence(issue: BundleValidationIssue): VerifyDivergence {
  return { path: issue.path, expected: 'valid', actual: clip200(issue.message) }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readJsonFile(path: string, label: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    throw new R2InputError(`无法读取${label}（路径不回显）`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new R2InputError(`${label}不是合法 JSON`)
  }
}

function checkResult(issues: readonly BundleValidationIssue[]): VerifyCheck {
  if (issues.length === 0) return { status: 'ok', first_divergence: null }
  return { status: 'mismatch', first_divergence: issueDivergence(issues[0]) }
}

interface RawInput {
  readonly sha256: string
  readonly bytes: number
  readonly inputs: ReadonlyArray<{ readonly sha256: string; readonly bytes: number }>
}

function checkIntegrity(
  bundle: Bundle,
  context: { readonly timeline?: readonly TimelineEvent[] },
  raw: RawInput | null,
  manifest: Manifest | null,
): VerifyCheck {
  const issues = [...validateBundleIntegrity(bundle as unknown as Record<string, unknown>, {})]
  if (raw !== null && manifest !== null) {
    if (manifest.source.sha256 !== raw.sha256) {
      issues.push({
        path: 'input_declaration.raw_trace_sha256',
        message: `原始日志 sha256=${raw.sha256} 与 manifest ${manifest.source.sha256} 不等`,
      })
    }
    if (manifest.source.bytes !== raw.bytes) {
      issues.push({
        path: 'input_declaration.raw_trace_bytes',
        message: `原始日志字节 ${raw.bytes} 与 manifest ${manifest.source.bytes} 不等`,
      })
    }
    const expectedInputs = manifest.source.inputs
    if (expectedInputs.length !== raw.inputs.length) {
      issues.push({
        path: 'source.inputs',
        message: `manifest 来源 ${expectedInputs.length} 份与输入声明 ${raw.inputs.length} 份不等`,
      })
    } else {
      for (const [index, input] of expectedInputs.entries()) {
        if (input.sha256 !== raw.inputs[index].sha256 || input.bytes !== raw.inputs[index].bytes) {
          issues.push({
            path: `source.inputs[${index}]`,
            message: `第 ${index + 1} 份输入的 sha/字节与 manifest 不等`,
          })
          break
        }
      }
    }
  }
  if (context.timeline !== undefined && bundle.timeline.events.length !== context.timeline.length) {
    issues.push({
      path: 'timeline.events',
      message: `时间线长度 ${bundle.timeline.events.length} 与同一读取 ${context.timeline.length} 不等`,
    })
  }
  return checkResult(issues)
}

interface RecomputeResult {
  readonly ingest: IngestResult
  readonly report: ProveReport
}

function compareRows(
  bundle: Bundle,
  recomputed: ProveReport,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  if (bundle.claims_matrix.length !== recomputed.claims_matrix.length) {
    issues.push({
      path: 'claims_matrix',
      message: `矩阵 ${bundle.claims_matrix.length} 行与重算 ${recomputed.claims_matrix.length} 行不等`,
    })
    return issues
  }
  for (const [index, row] of bundle.claims_matrix.entries()) {
    const expected = recomputed.claims_matrix[index]
    if (row.claim_id !== expected.claim_id) {
      issues.push({
        path: `claims_matrix[${index}].claim_id`,
        message: `claim_id=${row.claim_id} 与重算 ${expected.claim_id} 不等`,
      })
    } else if (row.verb !== expected.verb) {
      issues.push({
        path: `claims_matrix[${index}].verb`,
        message: `verb=${row.verb} 与重算 ${expected.verb} 不等`,
      })
    } else if (row.required !== expected.required) {
      issues.push({
        path: `claims_matrix[${index}].required`,
        message: `required=${String(row.required)} 与重算 ${String(expected.required)} 不等`,
      })
    } else if (row.status !== expected.status) {
      issues.push({
        path: `claims_matrix[${index}].status`,
        message: `status=${row.status} 与重算 ${expected.status} 不等`,
      })
    } else {
      const actualMissing = row.missing === undefined ? [] : [...row.missing]
      const expectedMissing = expected.missing === undefined ? [] : [...expected.missing]
      if (actualMissing.join('|') !== expectedMissing.join('|')) {
        issues.push({
          path: `claims_matrix[${index}].missing`,
          message: `missing=${actualMissing.join(',')} 与重算 ${expectedMissing.join(',')} 不等`,
        })
      }
    }
  }
  return issues
}

function compareCounts(
  bundle: Bundle,
  recomputed: ProveReport,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  for (const key of ['claim', 'refuted', 'inconclusive', 'not_checked'] as const) {
    if (bundle.evidence_summary.verdict_counts[key] !== recomputed.verdict_counts[key]) {
      issues.push({
        path: `evidence_summary.verdict_counts.${key}`,
        message: `${bundle.evidence_summary.verdict_counts[key]} 与重算 ${recomputed.verdict_counts[key]} 不等`,
      })
    }
  }
  return issues
}

function compareCoverage(
  bundle: Bundle,
  ingest: IngestResult,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  const manifest = ingest.manifest
  for (const [index, domain] of manifest.coverage.domains.entries()) {
    const actual = bundle.coverage.domains[index]
    if (
      actual === undefined ||
      actual.id !== domain.id ||
      actual.status !== domain.status ||
      actual.observed !== domain.observed
    ) {
      issues.push({
        path: `coverage.domains[${index}]`,
        message: `与重算 ${domain.id}=${domain.status}/${domain.observed} 不等`,
      })
    }
  }
  if (bundle.coverage.status !== manifest.coverage.status) {
    issues.push({
      path: 'coverage.status',
      message: `${bundle.coverage.status} 与重算 ${manifest.coverage.status} 不等`,
    })
  }
  const expectedGaps = manifest.gaps.map((gap) => `${gap.code}:${gap.count}`)
  const actualGaps = bundle.coverage.gaps.map((gap) => `${gap.code}:${gap.count}`)
  if (expectedGaps.join('|') !== actualGaps.join('|')) {
    issues.push({ path: 'coverage.gaps', message: 'gaps 与重算不一致' })
  }
  return issues
}

function compareSummaryCounts(
  bundle: Bundle,
  ingest: IngestResult,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  if (bundle.evidence_summary.events !== ingest.timeline.length) {
    issues.push({
      path: 'evidence_summary.events',
      message: `${bundle.evidence_summary.events} 与重算 ${ingest.timeline.length} 不等`,
    })
  }
  if (bundle.evidence_summary.tool_calls !== ingest.stats.tool_uses) {
    issues.push({
      path: 'evidence_summary.tool_calls',
      message: `${bundle.evidence_summary.tool_calls} 与重算 ${ingest.stats.tool_uses} 不等`,
    })
  }
  if (bundle.evidence_summary.file_changes !== ingest.stats.file_changes) {
    issues.push({
      path: 'evidence_summary.file_changes',
      message: `${bundle.evidence_summary.file_changes} 与重算 ${ingest.stats.file_changes} 不等`,
    })
  }
  if (bundle.evidence_summary.test_runs !== ingest.stats.test_runs) {
    issues.push({
      path: 'evidence_summary.test_runs',
      message: `${bundle.evidence_summary.test_runs} 与重算 ${ingest.stats.test_runs} 不等`,
    })
  }
  if (bundle.evidence_summary.pipeline_runs !== ingest.stats.pipeline_runs) {
    issues.push({
      path: 'evidence_summary.pipeline_runs',
      message: `${bundle.evidence_summary.pipeline_runs} 与重算 ${ingest.stats.pipeline_runs} 不等`,
    })
  }
  if (bundle.timeline.event_count !== ingest.timeline.length) {
    issues.push({
      path: 'timeline.event_count',
      message: `${bundle.timeline.event_count} 与重算 ${ingest.timeline.length} 不等`,
    })
  }
  return issues
}

function checkSemantics(
  bundle: Bundle,
  context: {
    readonly claims?: ClaimsObject
    readonly manifest?: Manifest
    readonly stats?: IngestResult['stats']
    readonly timeline?: IngestResult['timeline']
    readonly raw_values?: readonly string[]
  },
  recomputed: RecomputeResult | null,
  providedManifest: Manifest | null,
): VerifyCheck {
  const issues = [...validateBundleSemantics(bundle as unknown as Record<string, unknown>, context)]
  if (recomputed !== null) {
    issues.push(...compareRows(bundle, recomputed.report))
    issues.push(...compareCounts(bundle, recomputed.report))
    issues.push(...compareCoverage(bundle, recomputed.ingest))
    issues.push(...compareSummaryCounts(bundle, recomputed.ingest))
    if (providedManifest !== null) {
      if (providedManifest.integrity.digest !== recomputed.ingest.manifest.integrity.digest) {
        issues.push({
          path: 'manifest.integrity.digest',
          message: 'manifest 与重算 manifest 的 digest 不等',
        })
      }
    }
  }
  return checkResult(issues)
}

/** 严格校验 verify 输出对象（schema + 语义闭包）。 */
export function validateVerify(value: unknown, context: VerifyValidationContext): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = []
  for (const issue of validateNamed('bundle-verify', value)) {
    issues.push({ path: issue.path, message: issue.message })
  }
  if (issues.length > 0 || !isObject(value)) return issues
  const report = value as unknown as VerifyReport
  const bundle = context.bundle
  if (!isValidCaseId(report.case_id)) issues.push({ path: 'case_id', message: 'case_id 非法或为 Windows 保留名' })
  if (report.case_id !== bundle.case_id) {
    issues.push({ path: 'case_id', message: 'case_id 与 bundle 不一致' })
  }
  if (report.synthetic !== bundle.synthetic) {
    issues.push({ path: 'synthetic', message: 'synthetic 与 bundle 不一致' })
  }
  const declaration = report.input_declaration
  if (declaration.raw_trace_present) {
    if (declaration.raw_trace_sha256 === null) {
      issues.push({
        path: 'input_declaration.raw_trace_sha256',
        message: 'raw_trace_present=true 时 raw_trace_sha256 不能为 null',
      })
    }
  } else if (declaration.raw_trace_sha256 !== null) {
    issues.push({
      path: 'input_declaration.raw_trace_sha256',
      message: 'raw_trace_present=false 时 raw_trace_sha256 必须为 null',
    })
  }
  if (declaration.bundle_sha256 !== context.actualBundleSha256) {
    issues.push({
      path: 'input_declaration.bundle_sha256',
      message: 'bundle_sha256 与 bundle 文件字节 sha256 不一致',
    })
  }
  if (declaration.bundle_digest !== bundle.digest) {
    issues.push({
      path: 'input_declaration.bundle_digest',
      message: 'bundle_digest 与 bundle.digest 不一致',
    })
  }
  const recompute = report.recompute
  if (recompute.trusted_bundle_results !== false) {
    issues.push({
      path: 'recompute.trusted_bundle_results',
      message: 'trusted_bundle_results 必须为 false',
    })
  }
  if (report.scope === 'full_recompute') {
    if (!recompute.full_recompute) {
      issues.push({ path: 'scope', message: 'scope=full_recompute 时 recompute.full_recompute 必须为 true' })
    }
    if (!declaration.raw_trace_present) {
      issues.push({ path: 'scope', message: '没有原始日志不得声明 full_recompute' })
    }
    if (!recompute.rebuilt.includes('organs')) {
      issues.push({ path: 'recompute.rebuilt', message: 'full_recompute 必须在 rebuilt 写明 organs' })
    }
  } else {
    if (recompute.full_recompute) {
      issues.push({ path: 'recompute.full_recompute', message: 'bundle_integrity_only 时 full_recompute 必须为 false' })
    }
    for (const part of recompute.rebuilt) {
      if (part !== 'index' && part !== 'claim-matrix') {
        issues.push({
          path: 'recompute.rebuilt',
          message: `bundle_integrity_only 的 rebuilt 只允许 index / claim-matrix（实际含 ${part}）`,
        })
      }
    }
  }
  for (const part of recompute.rebuilt) {
    if (recompute.not_rebuilt.includes(part)) {
      issues.push({ path: 'recompute.not_rebuilt', message: `${part} 同时出现在 rebuilt 与 not_rebuilt` })
    }
  }
  for (const [label, check] of [
    ['integrity', report.integrity],
    ['semantics', report.semantics],
  ] as const) {
    if (check.status === 'ok' && check.first_divergence !== null) {
      issues.push({ path: `${label}.first_divergence`, message: 'status=ok 时 first_divergence 必须为 null' })
    }
    if (check.status === 'mismatch' && check.first_divergence === null) {
      issues.push({ path: `${label}.first_divergence`, message: 'status=mismatch 时必须写第一处分歧' })
    }
    if (check.status === 'not_checked' && check.first_divergence !== null) {
      issues.push({ path: `${label}.first_divergence`, message: 'status=not_checked 时 first_divergence 必须为 null' })
    }
  }
  const bothOk = report.integrity.status === 'ok' && report.semantics.status === 'ok'
  const anyMismatch = report.integrity.status === 'mismatch' || report.semantics.status === 'mismatch'
  const anyNotChecked =
    report.integrity.status === 'not_checked' || report.semantics.status === 'not_checked'
  if (report.result === 'match' && !bothOk) {
    issues.push({ path: 'result', message: 'result=match 要求 integrity 与 semantics 都为 ok' })
  }
  if (report.result === 'mismatch' && !anyMismatch) {
    issues.push({ path: 'result', message: 'result=mismatch 要求至少一项检查 mismatch' })
  }
  if (report.result === 'incomplete' && (anyMismatch || !anyNotChecked)) {
    issues.push({ path: 'result', message: 'result=incomplete 要求无 mismatch 且至少一项 not_checked' })
  }
  if (report.result === 'match') {
    const expectedExit = bundle.status === 'blocked' ? 1 : 0
    if (report.exit_code !== expectedExit) {
      issues.push({
        path: 'exit_code',
        message: `result=match 且 bundle.status=${bundle.status} 时 exit_code 应为 ${expectedExit}`,
      })
    }
  } else if (report.exit_code !== 1) {
    issues.push({ path: 'exit_code', message: 'result=mismatch/incomplete 时 exit_code 必须为 1' })
  }
  if (report.exit_code === 2 || report.exit_code === 3) {
    issues.push({ path: 'exit_code', message: '已发布的 verify 不得用输入/契约错误码 2/3' })
  }
  if (report.notes.length === 0) {
    issues.push({ path: 'notes', message: 'notes 至少一条' })
  }
  return issues
}

function requireVerify(value: unknown, context: VerifyValidationContext): VerifyReport {
  const issues = validateVerify(value, context)
  if (issues.length > 0) {
    throw new R2ContractError(
      `verify 自检失败：${issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join('；')}`,
    )
  }
  return value as unknown as VerifyReport
}

/**
 * 复核一份 bundle：读包 → 完整性/语义分开 → 发布 `<case_id>.verify.json`。
 *
 * 包 schema 不合法 → 契约违约 3（不发布）；包合法但被改过 → mismatch/1；
 * 输入文件缺失/非法 JSON → 2；包本身 blocked → 1。
 */
export function verifyBundleFile(bundlePath: string, out: string, options: VerifyOptions = {}): VerifyResult {
  const bundleStable = readInputStable(bundlePath)
  let parsed: unknown
  try {
    parsed = JSON.parse(bundleStable.bytes.toString('utf8')) as unknown
  } catch {
    throw new R2InputError('bundle 文件不是合法 JSON')
  }
  if (!isObject(parsed)) throw new R2InputError('bundle 必须是 JSON 对象')
  const caseId = String(parsed.case_id)
  if (!isValidCaseId(caseId)) throw new R2ContractError('bundle 的 case_id 非法或为 Windows 保留名')
  if (basename(bundlePath) !== objectName(caseId, 'bundle')) {
    throw new R2ContractError(`bundle 文件名必须是 ${objectName(caseId, 'bundle')}`)
  }
  const schemaIssues = validateNamed('evidence-bundle', parsed)
  if (schemaIssues.length > 0) {
    throw new R2ContractError(
      `bundle schema 校验失败：${schemaIssues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join('；')}`,
    )
  }
  const bundle = parsed as unknown as Bundle
  assertOutputDir(out)

  const claims =
    options.claimsPath === undefined
      ? null
      : readClaimsFile(options.claimsPath)
  if (claims !== null) {
    if (claims.case_id !== bundle.case_id) throw new R2ContractError('claims.case_id 与 bundle 不一致')
    if (claims.synthetic !== bundle.synthetic) throw new R2ContractError('claims.synthetic 与 bundle 不一致')
  }
  const providedManifest =
    options.manifestPath === undefined ? null : requireManifest(readJsonFile(options.manifestPath, 'manifest 文件'))
  if (providedManifest !== null) {
    if (providedManifest.case_id !== bundle.case_id) throw new R2ContractError('manifest.case_id 与 bundle 不一致')
    if (providedManifest.synthetic !== bundle.synthetic) {
      throw new R2ContractError('manifest.synthetic 与 bundle 不一致')
    }
  }
  const rawBytes =
    options.inputPaths === undefined || options.inputPaths.length === 0
      ? null
      : options.inputPaths.map((path) => readInputStable(path).bytes)
  const raw =
    rawBytes === null
      ? null
      : (() => {
          const aggregate = aggregateSource(orderInputs(rawBytes))
          return { sha256: aggregate.sha256, bytes: aggregate.bytes, inputs: aggregate.inputs }
        })()

  let recomputed: RecomputeResult | null = null
  if (rawBytes !== null && claims !== null) {
    const ingest = ingestInputs(rawBytes, claims.case_id, claims.synthetic, new Aliaser(randomAliasKey()))
    const checked = validateManifest(ingest.manifest)
    if (checked.issues.length > 0 || checked.manifest === null) {
      throw new R2ContractError(`重算 manifest 自检失败：${checked.issues.slice(0, 3).join('；')}`)
    }
    const manifestLeak = scanManifest(ingest.manifest, ingest.raw_values)
    if (manifestLeak.findings > 0) {
      throw new R2ContractError(`重算 manifest 泄漏检查未通过（类别：${Object.keys(manifestLeak.categories).join(' / ')}）`)
    }
    recomputed = { ingest, report: buildReport(ingest, claims) }
  }

  const fullRecompute = recomputed !== null
  const semanticContext = {
    ...(claims === null ? {} : { claims }),
    ...(recomputed === null
      ? providedManifest === null
        ? {}
        : { manifest: providedManifest }
      : { manifest: recomputed.ingest.manifest }),
    ...(recomputed === null ? {} : { stats: recomputed.ingest.stats, timeline: recomputed.ingest.timeline }),
    ...(recomputed === null ? {} : { raw_values: recomputed.ingest.raw_values }),
  }
  const integrity = checkIntegrity(
    bundle,
    recomputed === null ? {} : { timeline: recomputed.ingest.timeline },
    raw,
    providedManifest,
  )
  const semantics = checkSemantics(bundle, semanticContext, recomputed, providedManifest)
  const result: VerifyResultName =
    integrity.status === 'mismatch' || semantics.status === 'mismatch'
      ? 'mismatch'
      : integrity.status === 'not_checked' || semantics.status === 'not_checked'
        ? 'incomplete'
        : 'match'
  const exitCode = bundle.status === 'blocked' ? 1 : result === 'match' ? 0 : 1
  const notes = [
    fullRecompute ? NOTE_FULL : NOTE_INTEGRITY_ONLY,
    NOTE_ALIAS,
    NOTE_MANIFEST,
  ]
  const report: VerifyReport = {
    schema: 'traceproof.r2.verify/1',
    case_id: bundle.case_id,
    synthetic: bundle.synthetic,
    input_declaration: {
      raw_trace_present: raw !== null,
      raw_trace_sha256: raw === null ? null : raw.sha256,
      bundle_sha256: bundleStable.sha256,
      bundle_digest: bundle.digest,
    },
    scope: fullRecompute ? 'full_recompute' : 'bundle_integrity_only',
    recompute: {
      full_recompute: fullRecompute,
      rebuilt: fullRecompute ? ['index', 'claim-matrix', 'organs'] : ['index', 'claim-matrix'],
      not_rebuilt: fullRecompute ? ['timeline', 'redaction'] : ['organs', 'timeline', 'redaction'],
      trusted_bundle_results: false,
    },
    integrity,
    semantics,
    result,
    exit_code: exitCode,
    notes,
  }
  requireVerify(report, { bundle, actualBundleSha256: bundleStable.sha256 })
  const staged = writeStaged(out, caseId, 'verify', prettyJSON(report))
  try {
    const stagedReport = JSON.parse(readFileSync(staged, 'utf8')) as unknown
    requireVerify(stagedReport, { bundle, actualBundleSha256: bundleStable.sha256 })
    publishStaged(out, caseId, 'verify')
  } catch (error) {
    discardStaged(out, caseId, 'verify')
    throw error
  }
  return { report, bundle, bundleSha256: bundleStable.sha256 }
}

/** 供 CLI 输出：把 bundle 的 digest 复算一次（不改文件）。 */
export function recomputeBundleDigest(bundle: Record<string, unknown>): string {
  return contentDigest(omitKey(bundle, 'digest'))
}

/** 供测试/诊断：包内自述与文件字节 sha 的对账。 */
export function sha256OfBytes(bytes: Uint8Array): string {
  return sha256Hex(bytes)
}