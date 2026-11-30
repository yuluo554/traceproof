/**
 * R2 `case prove`：同一份读取 → 三投影 → 五个核心 verb → 主张矩阵。
 *
 * 四态不混用：
 *  - `claim` / `refuted` 必须有 evidence_ref（真实节点或完整覆盖窗口）；
 *  - `inconclusive` 是「跑了，但覆盖不完整/节点不足」，必须写 missing；
 *  - `not_checked` 是「本 case 没跑这个 verb」（输入类缺失：单会话缺多 agent
 *    导出、导出没有 pipeline 事件），同样必须写 missing。
 *
 * R2.3 起五个核心 verb 全部接入：`agent-conflict` 吃跨会话写入集合（`multi-agent`
 * 域），`pipeline-run` 吃流水线事件（`pipeline-runs` 域）。缺席型主张只在对应域
 * `complete` 时成立；`not_checked` 绝不写成 `claim`。
 *
 * 输出只到 stdout / `--json`；落盘只允许 manifest 这一份契约件。
 */

import { existsSync, readFileSync } from 'node:fs'

import type { LedgerRecord } from '../core/ledger.js'
import { get } from '../core/registry.js'
import { Basis } from '../core/trace-index.js'
import { prettyJSON } from './canon.js'
import type { ClaimsObject, R2Claim } from './claims.js'
import { R2ContractError } from './errors.js'
import { scanLeaks, type Aliaser } from './ids.js'
import {
  ingestInputs,
  readInputsStable,
  scanManifest,
  type IngestResult,
  type Manifest,
  type OpslensEvent,
  type PipelineRunRecord,
  type TimelineEvent,
} from './ingest.js'
import { requireManifest, validateManifest } from './manifest.js'
import {
  assertOutputDir,
  discardStaged,
  finalPath,
  objectName,
  publishStaged,
  writeStaged,
} from './store.js'

export type RowStatus = 'claim' | 'refuted' | 'inconclusive' | 'not_checked'

export type EvidenceRef =
  | { readonly kind: 'node'; readonly event_id: string }
  | {
      readonly kind: 'scope'
      readonly session: string
      readonly turn_from: number
      readonly turn_to: number
    }

export interface MatrixRow {
  readonly claim_id: string
  readonly verb: string
  readonly required: boolean
  readonly status: RowStatus
  readonly summary: string
  readonly evidence_ref?: EvidenceRef
  readonly missing?: readonly string[]
}

export interface ProveReport {
  readonly case_id: string
  readonly synthetic: boolean
  readonly verbs_run: readonly string[]
  readonly claims_matrix: readonly MatrixRow[]
  readonly verdict_counts: {
    readonly claim: number
    readonly refuted: number
    readonly inconclusive: number
    readonly not_checked: number
  }
  readonly exit_code: number
}

export interface ProveResult {
  readonly report: ProveReport
  readonly manifest: Manifest
  readonly ingest: IngestResult
}

interface Outcome {
  readonly status: RowStatus
  readonly summary: string
  readonly evidence_ref?: EvidenceRef
  readonly missing?: readonly string[]
}

interface CoverageDomain {
  readonly id: string
  readonly status: 'complete' | 'partial' | 'not_applicable'
  readonly observed: number
}

interface TimelineIndex {
  readonly byId: Map<string, TimelineEvent>
  readonly toolCallsBySeq: Map<number, TimelineEvent[]>
  readonly toolResultsBySeq: Map<number, TimelineEvent[]>
  readonly toolCallsByTool: Map<string, TimelineEvent>
  readonly fileChangesByAction: Map<string, TimelineEvent[]>
  readonly sessions: Set<string>
  readonly turns: Readonly<Record<string, number>>
  readonly primary: string
}

interface Totals {
  readonly calls_total: number
  readonly calls_ok: number
  readonly calls_error: number
  readonly failure_rate: number | null
}

interface ProbeState {
  readonly rework: Record<string, unknown>
  readonly session: Record<string, unknown>
  readonly totals: Totals
  readonly opslens: readonly OpslensEvent[]
  readonly domains: readonly CoverageDomain[]
  /** `agent-conflict` 的冲突判定结果（按路径索引；空对象 = 无跨工作区同改）。 */
  readonly conflicts: ConflictProbe
  /** `pipeline-run` 的运行折叠结果；无 pipeline 事件时为 `null`。 */
  readonly pipeline: PipelineProbe | null
}

/** 一条跨工作区同改冲突（只保留别名与行号，不含原文）。 */
interface ConflictHit {
  readonly level: string
  readonly workspace_a: string
  readonly workspace_b: string
  readonly file_alias: string
  readonly symbols: readonly string[]
  readonly sessions: readonly string[]
  readonly degraded: boolean
}

interface ConflictProbe {
  /** 是否跑了冲突判定（多会话 + 写入集合可解析）。 */
  readonly evaluated: boolean
  /** 判定被拒的原因（写进 missing）。 */
  readonly blocked_by: readonly string[]
  /** 冲突命中（按文件别名 + 工作区对排序）。 */
  readonly hits: readonly ConflictHit[]
  /** 参与判定的工作区数（用于覆盖窗口说明）。 */
  readonly workspaces: number
  /** 参与判定的会话数。 */
  readonly sessions: number
}

interface PipelineProbe {
  /** 折叠出的运行状态（`completed` / `failed` / `cancelled` / `interrupted` / `running`）。 */
  readonly status: string
  readonly stop_reason: string | null
  readonly run_id: string
  /** 该运行的首个 `run-start` 事件（evidence 落点）。 */
  readonly start_event: TimelineEvent | null
  /** 不可完整折叠的运行数（缺 run-start / run-end）。 */
  readonly incomplete_runs: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clipSummary(text: string): string {
  return text.length <= 400 ? text : `${text.slice(0, 397)}...`
}

function buildIndex(ingest: IngestResult): TimelineIndex {
  const byId = new Map<string, TimelineEvent>()
  const toolCallsBySeq = new Map<number, TimelineEvent[]>()
  const toolResultsBySeq = new Map<number, TimelineEvent[]>()
  const toolCallsByTool = new Map<string, TimelineEvent>()
  const fileChangesByAction = new Map<string, TimelineEvent[]>()
  const sessions = new Set<string>()
  const counts = new Map<string, number>()
  for (const event of ingest.timeline) {
    byId.set(event.event_id, event)
    sessions.add(event.node.session)
    counts.set(event.node.session, (counts.get(event.node.session) ?? 0) + 1)
    if (event.kind === 'tool_call') {
      const seq = eventSeq(event)
      if (seq !== null) {
        const bucket = toolCallsBySeq.get(seq)
        if (bucket === undefined) toolCallsBySeq.set(seq, [event])
        else bucket.push(event)
      }
      if (event.node.tool) toolCallsByTool.set(event.node.tool, event)
    } else if (event.kind === 'tool_result') {
      const seq = eventSeq(event)
      if (seq !== null) {
        const bucket = toolResultsBySeq.get(seq)
        if (bucket === undefined) toolResultsBySeq.set(seq, [event])
        else bucket.push(event)
      }
    } else if (event.kind === 'file_change') {
      const bucket = fileChangesByAction.get(event.action)
      if (bucket === undefined) fileChangesByAction.set(event.action, [event])
      else bucket.push(event)
    }
  }
  const primary =
    [...counts.entries()].sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))[0]?.[0] ??
    ingest.timeline[0]?.node.session ??
    Object.keys(ingest.stats.turns_by_session).sort()[0] ??
    ''
  return {
    byId,
    toolCallsBySeq,
    toolResultsBySeq,
    toolCallsByTool,
    fileChangesByAction,
    sessions,
    turns: ingest.stats.turns_by_session,
    primary,
  }
}

function eventSeq(event: TimelineEvent): number | null {
  const found = (event as unknown as { __seq?: number }).__seq
  return typeof found === 'number' ? found : null
}

function nodeOf(event: TimelineEvent): EvidenceRef {
  return { kind: 'node', event_id: event.event_id }
}

function scopeOf(index: TimelineIndex, session: string): EvidenceRef | null {
  if (!index.sessions.has(session)) return null
  const turnTo = Math.max(0, index.turns[session] ?? 0)
  return { kind: 'scope', session, turn_from: 0, turn_to: turnTo }
}

function absenceClaim(index: TimelineIndex, summary: string): Outcome {
  if (index.sessions.size > 1) {
    return {
      status: 'inconclusive',
      summary: `${summary}；多会话缺席需要逐会话覆盖窗口，本产品只给单会话 scope`,
      missing: ['multi-session-scope'],
    }
  }
  const scope = scopeOf(index, index.primary)
  if (scope === null) return { status: 'inconclusive', summary, missing: ['coverage-window'] }
  return { status: 'claim', summary, evidence_ref: scope }
}

function finalize(claim: R2Claim, outcome: Outcome): MatrixRow {
  let status = outcome.status
  let evidenceRef = outcome.evidence_ref
  let missing = outcome.missing === undefined ? undefined : [...outcome.missing]
  let summary = outcome.summary
  if ((status === 'claim' || status === 'refuted') && evidenceRef === undefined) {
    status = 'inconclusive'
    missing = ['evidence-node']
    summary = `${summary}；无法落点（证据节点不足）`
  }
  if ((status === 'inconclusive' || status === 'not_checked') && (missing === undefined || missing.length === 0)) {
    missing = ['evidence-missing']
  }
  if ((status === 'claim' || status === 'refuted') && missing !== undefined) {
    missing = undefined
  }
  const row: MatrixRow = {
    claim_id: claim.claim_id,
    verb: claim.verb,
    required: claim.required,
    status,
    summary: clipSummary(summary),
  }
  if (evidenceRef !== undefined) (row as { evidence_ref?: EvidenceRef }).evidence_ref = evidenceRef
  if (missing !== undefined) (row as { missing?: string[] }).missing = missing
  return row
}

function runVerb(slug: string, subject: Record<string, unknown>): LedgerRecord[] {
  const verb = get(slug)
  const records = [...verb.evaluate(subject, Basis.empty('r2.1'))]
  return records
}

function evidenceOf(records: readonly LedgerRecord[]): Record<string, unknown> {
  if (records.length === 0) throw new R2ContractError('器官未返回任何账本行')
  return records[0].evidence
}

function probeAll(ingest: IngestResult): ProbeState {
  const reworkSubject = {
    session: { harness: ingest.harness, records: [...ingest.records] },
    claims: [{ claim_id: 'probe-rework', check: 'read-edit-ratio', asserted: 'defined' }],
  }
  const sessionSubject = {
    session: { harness: ingest.harness, records: [...ingest.records] },
    repo: { files: {} },
    claims: [{ claim_id: 'probe-session', check: 'episode', asserted: 'present', index: 0 }],
  }
  const toolClaims = [
    { claim_id: 'probe-total', check: 'totals', field: 'calls_total', asserted: 0 },
    { claim_id: 'probe-ok', check: 'totals', field: 'calls_ok', asserted: 0 },
    { claim_id: 'probe-error', check: 'totals', field: 'calls_error', asserted: 0 },
    { claim_id: 'probe-rate', check: 'totals', field: 'failure_rate', asserted: 0 },
  ]
  const toolopsSubject = { events: ingest.opslens, claims: toolClaims }

  const rework = evidenceOf(runVerb('rework-evidence', reworkSubject))
  const session = evidenceOf(runVerb('session-replay', sessionSubject))
  const toolopsRecords = runVerb('tool-ops-attribution', toolopsSubject)
  const actuals = new Map<string, unknown>()
  for (const record of toolopsRecords) {
    const field = record.evidence.field
    if (typeof field === 'string') actuals.set(field, record.evidence.actual)
  }
  const numberOr = (field: string): number => {
    const value = actuals.get(field)
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
  }
  const rate = actuals.get('failure_rate')
  return {
    rework,
    session,
    totals: {
      calls_total: numberOr('calls_total'),
      calls_ok: numberOr('calls_ok'),
      calls_error: numberOr('calls_error'),
      failure_rate: typeof rate === 'number' && Number.isFinite(rate) ? rate : null,
    },
    opslens: ingest.opslens.events,
    domains: ingest.manifest.coverage.domains,
    conflicts: probeConflicts(ingest),
    pipeline: probePipeline(ingest),
  }
}

/**
 * `agent-conflict` 判定：把跨会话写入集合交给器官（`sessions[]` + `repo`），
 * 只取冲突命中；器官自己判三级粒度。**不给 merge_trees**（traceproof 不跑 git），
 * 因此区块级一律 `degraded`，这与器官纪律一致（缺证据不猜）。
 *
 * 只有「≥2 个可区分工作区且写入集合可解析」才真正判定；否则记 `blocked_by`，
 * 由调用方降级为 `not_checked` / `inconclusive`。
 */
function probeConflicts(ingest: IngestResult): ConflictProbe {
  const sets = ingest.write_sets
  const sessions = sets.length
  const workspaces = new Set(
    sets.map((set) => set.workspace).filter((workspace): workspace is string => workspace !== null),
  )
  const blocked: string[] = []
  // 首因优先：单会话就只报 multi-agent-export，不叠报工作区类缺口。
  if (sessions < 2) blocked.push('multi-agent-export')
  else {
    if (workspaces.size < 2) blocked.push('multi-agent-workspace')
    if (sets.some((set) => set.workspace === null)) blocked.push('multi-agent-workspace-unresolved')
  }
  if (blocked.length > 0) {
    return { evaluated: false, blocked_by: blocked, hits: [], workspaces: workspaces.size, sessions }
  }

  const subject = {
    repo: { files: {} },
    sessions: sets.map((set) => ({
      id: set.session,
      workspace: set.workspace as string,
      derived_from: null,
      writes: set.writes.map((write) => ({
        path: write.file_alias,
        kind: write.kind === 'add' ? 'edit' : write.kind === 'write' ? 'write' : write.kind,
        ranges: write.ranges ?? [],
      })),
    })),
    claims: [
      { claim_id: 'probe-conflict', check: 'conflict', path: '', asserted: 'none' },
    ],
  }
  // 器官要求 claim.path 非空；用第一处写入路径作探针，结果按 hits 汇总。
  const firstPath = sets
    .flatMap((set) => set.writes.map((write) => write.file_alias))
    .sort()[0]
  if (firstPath === undefined) {
    return { evaluated: true, blocked_by: [], hits: [], workspaces: workspaces.size, sessions }
  }
  subject.claims[0].path = firstPath
  let records: LedgerRecord[]
  try {
    records = runVerb('agent-conflict', subject)
  } catch {
    return { evaluated: false, blocked_by: ['multi-agent-writes-unparsed'], hits: [], workspaces: workspaces.size, sessions }
  }
  const evidence = records[0]?.evidence ?? {}
  const raw = Array.isArray(evidence.conflicts) ? evidence.conflicts : []
  const hits: ConflictHit[] = []
  for (const item of raw) {
    if (!isObject(item)) continue
    const path = typeof item.path === 'string' ? item.path : ''
    if (!path) continue
    hits.push({
      level: typeof item.level === 'string' ? item.level : 'file',
      workspace_a: typeof item.workspace_a === 'string' ? item.workspace_a : '',
      workspace_b: typeof item.workspace_b === 'string' ? item.workspace_b : '',
      file_alias: path,
      symbols: Array.isArray(item.symbols) ? item.symbols.filter((symbol): symbol is string => typeof symbol === 'string') : [],
      sessions: Array.isArray(item.sessions) ? item.sessions.filter((session): session is string => typeof session === 'string') : [],
      degraded: item.degraded === true,
    })
  }
  // 探针只查一条路径；为覆盖全部写入路径，按路径逐一判定后合并。
  const paths = [...new Set(sets.flatMap((set) => set.writes.map((write) => write.file_alias)))].sort()
  for (const path of paths) {
    if (path === firstPath) continue
    const probe = { ...subject, claims: [{ claim_id: 'probe-conflict', check: 'conflict', path, asserted: 'none' }] }
    let extra: LedgerRecord[]
    try {
      extra = runVerb('agent-conflict', probe)
    } catch {
      continue
    }
    const list = Array.isArray(extra[0]?.evidence.conflicts) ? (extra[0].evidence.conflicts as unknown[]) : []
    for (const item of list) {
      if (!isObject(item)) continue
      hits.push({
        level: typeof item.level === 'string' ? item.level : 'file',
        workspace_a: typeof item.workspace_a === 'string' ? item.workspace_a : '',
        workspace_b: typeof item.workspace_b === 'string' ? item.workspace_b : '',
        file_alias: path,
        symbols: Array.isArray(item.symbols) ? item.symbols.filter((symbol): symbol is string => typeof symbol === 'string') : [],
        sessions: Array.isArray(item.sessions) ? item.sessions.filter((session): session is string => typeof session === 'string') : [],
        degraded: item.degraded === true,
      })
    }
  }
  hits.sort((a, b) =>
    a.file_alias === b.file_alias
      ? `${a.workspace_a}|${a.workspace_b}`.localeCompare(`${b.workspace_a}|${b.workspace_b}`)
      : a.file_alias.localeCompare(b.file_alias),
  )
  return { evaluated: true, blocked_by: [], hits, workspaces: workspaces.size, sessions }
}

/**
 * `pipeline-run` 判定：把已采集的流水线事件按 `runId` 折叠成运行状态。
 * 只消费 `pipeline-run/*` 记录；普通工具调用不进入（ingest 已隔离）。
 */
function probePipeline(ingest: IngestResult): PipelineProbe | null {
  if (ingest.pipeline.length === 0) return null
  const byRun = new Map<string, typeof ingest.pipeline>()
  for (const record of ingest.pipeline) {
    const runId = typeof record.data.runId === 'string' ? record.data.runId : ''
    if (!runId) continue
    const bucket = byRun.get(runId)
    if (bucket === undefined) byRun.set(runId, [record])
    else (bucket as PipelineRunRecord[]).push(record)
  }
  let chosen: { runId: string; records: typeof ingest.pipeline } | null = null
  let incomplete = 0
  for (const [runId, records] of [...byRun.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const hasStart = records.some((record) => record.type === 'pipeline-run/run-start')
    const hasEnd = records.some((record) => record.type === 'pipeline-run/run-end')
    if (!hasStart || !hasEnd) {
      incomplete += 1
      continue
    }
    if (chosen === null) chosen = { runId, records }
  }
  if (chosen === null) {
    return {
      status: 'running',
      stop_reason: null,
      run_id: '',
      start_event: null,
      incomplete_runs: incomplete,
    }
  }
  const subject = {
    pipeline: {
      run: {
        events: chosen.records
          .slice()
          .sort((a, b) => a.source_seq - b.source_seq)
          .map((record) => ({ type: record.type, data: record.data })),
      },
    },
    claims: [{ claim_id: 'probe-run', check: 'run', asserted: 'completed' }],
  }
  let records: LedgerRecord[]
  try {
    records = runVerb('pipeline-run', subject)
  } catch {
    return { status: 'running', stop_reason: null, run_id: chosen.runId, start_event: null, incomplete_runs: incomplete }
  }
  const evidence = records[0]?.evidence ?? {}
  const status = typeof evidence.verdict_value === 'string' ? evidence.verdict_value : 'running'
  const stopReason = typeof evidence.stop_reason === 'string' ? evidence.stop_reason : null
  const startRecord = chosen.records.find((record) => record.type === 'pipeline-run/run-start') ?? null
  const startEvent =
    startRecord === null ? null : (ingest.timeline.find((event) => event.event_id === startRecord.event_id) ?? null)
  return { status, stop_reason: stopReason, run_id: chosen.runId, start_event: startEvent, incomplete_runs: incomplete }
}

function nodeForSeq(index: TimelineIndex, seq: unknown, fileAlias?: string | null): TimelineEvent | null {
  const numeric = typeof seq === 'number' && Number.isInteger(seq) ? seq : null
  if (numeric === null) return null
  const candidates = index.toolCallsBySeq.get(numeric) ?? []
  if (fileAlias) {
    const matched = candidates.find((event) => event.file_alias === fileAlias)
    if (matched !== undefined) return matched
  }
  return candidates[0] ?? null
}

function nodeForEpisode(episode: Record<string, unknown>, index: TimelineIndex): TimelineEvent | null {
  const edits = Array.isArray(episode.edits) ? episode.edits : []
  for (const edit of edits) {
    if (!isObject(edit)) continue
    const found = nodeForSeq(index, edit.seq, typeof edit.path === 'string' ? edit.path : null)
    if (found !== null) return found
  }
  const failures = Array.isArray(episode.failure_evidence) ? episode.failure_evidence : []
  for (const failure of failures) {
    if (!isObject(failure)) continue
    const seq = typeof failure.seq === 'number' ? failure.seq : null
    const event = seq === null ? null : (index.toolResultsBySeq.get(seq)?.[0] ?? null)
    if (event !== null) return event
  }
  const start = typeof episode.start_seq === 'number' ? episode.start_seq : null
  if (start !== null) {
    const event = nodeForSeq(index, start)
    if (event !== null) return event
  }
  const end = typeof episode.end_seq === 'number' ? episode.end_seq : null
  if (start !== null && end !== null) {
    const candidates = [...index.toolCallsBySeq.entries()]
      .filter(([seq]) => seq >= start && seq <= end)
      .sort((a, b) => a[0] - b[0])
    if (candidates.length > 0) return candidates[0][1][0]
  }
  return null
}

function recovered(events: readonly OpslensEvent[]): boolean {
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].status !== 'error') continue
    for (let j = i + 1; j < events.length; j += 1) {
      if (events[j].status === 'ok' && events[j].tool === events[i].tool) return true
    }
  }
  return false
}

function firstErrorNode(events: readonly OpslensEvent[], index: TimelineIndex): TimelineEvent | null {
  for (const event of events) {
    if (event.status !== 'error') continue
    const found = index.toolCallsByTool.get(event.call_id)
    if (found !== undefined) return found
  }
  return null
}

function successAfterErrorNode(events: readonly OpslensEvent[], index: TimelineIndex): TimelineEvent | null {
  for (let i = 0; i < events.length; i += 1) {
    if (events[i].status !== 'error') continue
    for (let j = i + 1; j < events.length; j += 1) {
      if (events[j].status !== 'ok' || events[j].tool !== events[i].tool) continue
      const found = index.toolCallsByTool.get(events[j].call_id)
      if (found !== undefined) return found
    }
  }
  return null
}

function firstCallNode(events: readonly OpslensEvent[], index: TimelineIndex): TimelineEvent | null {
  for (const event of events) {
    const found = index.toolCallsByTool.get(event.call_id)
    if (found !== undefined) return found
  }
  return null
}

function evaluateRework(claim: R2Claim, state: ProbeState, index: TimelineIndex): Outcome {
  const evidence = state.rework
  if (evidence.session === null || evidence.session === undefined) {
    return { status: 'inconclusive', summary: '会话不可归一，返工主张未判定', missing: ['session-unparsed'] }
  }
  const expect = claim.expect
  const changeExpects: ReadonlyArray<readonly [string, 'add' | 'update' | 'delete', string]> = [
    ['file_adds', 'add', '新增'],
    ['file_updates', 'update', '更新'],
    ['file_deletes', 'delete', '删除'],
  ]
  for (const [key, action, label] of changeExpects) {
    if (!(key in expect)) continue
    const expected = Number(expect[key])
    const events = index.fileChangesByAction.get(action) ?? []
    const actual = events.length
    const violated = claim.assertion_kind === 'absence' ? actual > expected : actual !== expected
    if (!violated) continue
    const first = events[0] ?? null
    const seq = first === null ? null : eventSeq(first)
    const alias = first?.file_alias ?? 'fi-unknown'
    const summary =
      `${label}文件变更 ${actual} 次（主张${claim.assertion_kind === 'absence' ? '上限' : '计数'} ${expected}）` +
      (first === null ? '' : `；首处 ${alias} 第 ${seq ?? '?'} 行 ${action}`)
    if (first !== null) return { status: 'refuted', summary, evidence_ref: nodeOf(first) }
    const scope = scopeOf(index, index.primary)
    if (coverageComplete(claim, state) && scope !== null) {
      return { status: 'refuted', summary, evidence_ref: scope }
    }
    return { status: 'inconclusive', summary, missing: ['file-changes-coverage'] }
  }
  const findingsRaw = evidence.findings
  const findings = Array.isArray(findingsRaw)
    ? findingsRaw.filter((item): item is Record<string, unknown> => isObject(item))
    : []
  const maxEdits = findings.reduce((max, finding) => {
    const count = typeof finding.edit_count === 'number' ? finding.edit_count : 0
    return Math.max(max, count)
  }, 0)
  const maxFinding = findings.reduce<Record<string, unknown> | null>((worst, finding) => {
    const count = typeof finding.edit_count === 'number' ? finding.edit_count : 0
    const worstCount = worst !== null && typeof worst.edit_count === 'number' ? worst.edit_count : -1
    return count > worstCount ? finding : worst
  }, null)
  const anyRework = findings.some((finding) => finding.verdict === 'rework')
  const anyInsufficient = findings.some((finding) => finding.verdict === 'insufficient_data')
  let pass = true
  let violated: Record<string, unknown> | null = null
  let absentBecauseInsufficient = false

  if ('rework' in expect) {
    const desired = String(expect.rework)
    const actual = anyRework ? 'present' : anyInsufficient ? 'insufficient' : 'none'
    if (actual === 'insufficient') {
      absentBecauseInsufficient = true
      pass = false
    } else if (actual !== desired) {
      pass = false
      violated =
        actual === 'present'
          ? (findings.find((finding) => finding.verdict === 'rework') ?? null)
          : null
    }
  }
  if ('edits' in expect) {
    const limit = Number(expect.edits)
    if (claim.assertion_kind === 'absence') {
      if (maxEdits > limit) {
        pass = false
        violated = maxFinding
      }
    } else if (maxEdits < limit) {
      pass = false
      violated = maxFinding
    }
  }
  if ('edits_min' in expect) {
    const minimum = Number(expect.edits_min)
    if (maxEdits < minimum) {
      pass = false
      violated = findings[0] ?? null
    }
  }

  const violationNode = violated === null ? null : nodeForSeq(index, violated.last_edit_seq, typeof violated.file_path === 'string' ? violated.file_path : null)
  const positiveFinding =
    findings.find((finding) => finding.verdict === 'rework') ?? maxFinding ?? findings[0] ?? null
  const positiveNode =
    violationNode ??
    (positiveFinding === null
      ? null
      : nodeForSeq(
          index,
          positiveFinding.last_edit_seq,
          typeof positiveFinding.file_path === 'string' ? positiveFinding.file_path : null,
        ))
  const scope = scopeOf(index, index.primary)

  if (absentBecauseInsufficient) {
    return {
      status: 'inconclusive',
      summary: '返工判定为 insufficient_data（版本链缺失），不能下缺席结论',
      missing: ['version-chain'],
    }
  }
  if (!pass) {
    const file = violated !== null && typeof violated.file_path === 'string' ? violated.file_path : 'fi-unknown'
    const edits = violated !== null && typeof violated.edit_count === 'number' ? violated.edit_count : maxEdits
    const summary = `文件 ${file} 编辑 ${edits} 次，返工判定 ${violated?.verdict ?? 'rework'}；主张未满足`
    if (violationNode !== null) return { status: 'refuted', summary, evidence_ref: nodeOf(violationNode) }
    if (coverageComplete(claim, state) && scope !== null) {
      return { status: 'refuted', summary, evidence_ref: scope }
    }
    return { status: 'inconclusive', summary, missing: ['file-changes-coverage'] }
  }
  if (!coverageComplete(claim, state)) {
    return {
      status: 'inconclusive',
      summary: `返工主张与重算一致（最大单文件编辑 ${maxEdits} 次），但 file-changes 覆盖不完整`,
      missing: ['file-changes-coverage'],
    }
  }
  if (claim.assertion_kind === 'absence' || String(expect.rework ?? '') === 'none') {
    return absenceClaim(
      index,
      `未发现返工：最大单文件编辑 ${maxEdits} 次（主张上限 ${String(expect.edits ?? '—')}）`,
    )
  }
  const summary = `返工判定成立：最大单文件编辑 ${maxEdits} 次${findings.length > 0 ? `（文件 ${String(findings[0].file_path)}）` : ''}`
  if (positiveNode !== null) return { status: 'claim', summary, evidence_ref: nodeOf(positiveNode) }
  if (scope !== null) return { status: 'claim', summary, evidence_ref: scope }
  return { status: 'inconclusive', summary, missing: ['evidence-node'] }
}

function coverageComplete(claim: R2Claim, state: ProbeState): boolean {
  const domain = claim.evidence_expected.domain
  return state.domains.find((item) => item.id === domain)?.status === 'complete'
}

function evaluateEpisode(claim: R2Claim, state: ProbeState, index: TimelineIndex): Outcome {
  const evidence = state.session
  if (typeof evidence.event_count !== 'number') {
    return { status: 'inconclusive', summary: '会话不可归一，episode 主张未判定', missing: ['session-unparsed'] }
  }
  const episodesRaw = evidence.episodes
  const episodes = Array.isArray(episodesRaw)
    ? episodesRaw.filter((item): item is Record<string, unknown> => isObject(item))
    : []
  const expect = claim.expect
  let pass = true
  if ('episodes' in expect && episodes.length !== Number(expect.episodes)) pass = false
  if ('episodes_min' in expect && episodes.length < Number(expect.episodes_min)) pass = false
  const desiredStatus = 'status' in expect ? String(expect.status) : null
  const matching = desiredStatus === null ? episodes : episodes.filter((episode) => episode.status === desiredStatus)
  if (desiredStatus !== null && matching.length === 0) pass = false

  const candidate = matching[0] ?? episodes[0] ?? null
  const node = candidate === null ? null : nodeForEpisode(candidate, index)
  const scope = scopeOf(index, index.primary)
  const detail =
    `episode ${episodes.length} 个` +
    (desiredStatus === null ? '' : `，状态 ${desiredStatus} 命中 ${matching.length} 个`)
  const testRuns = state.domains.find((domain) => domain.id === 'test-runs')?.observed ?? 0
  if ('test_runs_min' in expect && testRuns < Number(expect.test_runs_min)) {
    return {
      status: 'inconclusive',
      summary: `${detail}；导出测试运行 ${testRuns} 次，未达到主张要求 ${Number(expect.test_runs_min)}`,
      missing: ['test-runs'],
    }
  }

  if (!pass) {
    if (node !== null) return { status: 'refuted', summary: `${detail}；主张未满足`, evidence_ref: nodeOf(node) }
    if (coverageComplete(claim, state) && scope !== null) {
      return { status: 'refuted', summary: `${detail}；覆盖窗口内没有可保留 episode`, evidence_ref: scope }
    }
    return { status: 'inconclusive', summary: detail, missing: ['test-runs-coverage'] }
  }
  if (!coverageComplete(claim, state)) {
    return { status: 'inconclusive', summary: `${detail}；test-runs 覆盖不完整`, missing: ['test-runs-coverage'] }
  }
  if (claim.assertion_kind === 'absence') {
    return absenceClaim(index, `${detail}；覆盖窗口内无 episode`)
  }
  if (node !== null) return { status: 'claim', summary: detail, evidence_ref: nodeOf(node) }
  if (scope !== null) return { status: 'claim', summary: `${detail}；以覆盖窗口为证`, evidence_ref: scope }
  return { status: 'inconclusive', summary: detail, missing: ['evidence-node'] }
}

function evaluateTotals(claim: R2Claim, state: ProbeState, index: TimelineIndex): Outcome {
  const expect = claim.expect
  const totals = state.totals
  const failed = recovered(state.opslens)
  let pass = true
  if ('tool_calls' in expect && totals.calls_total !== Number(expect.tool_calls)) pass = false
  if ('tool_calls_min' in expect && totals.calls_total < Number(expect.tool_calls_min)) pass = false
  if ('calls_error' in expect && totals.calls_error !== Number(expect.calls_error)) pass = false
  if ('failures_min' in expect && totals.calls_error < Number(expect.failures_min)) pass = false
  if ('failure_rate' in expect) {
    const expected = Number(expect.failure_rate)
    if (totals.failure_rate === null || Math.abs(totals.failure_rate - expected) > 1e-12) pass = false
  }
  if ('recovered' in expect && failed !== Boolean(expect.recovered)) pass = false

  const detail = `工具调用 ${totals.calls_total} 次，失败 ${totals.calls_error} 次，失败后成功=${String(failed)}`
  let node: TimelineEvent | null = null
  if (failed) node = successAfterErrorNode(state.opslens, index)
  if (node === null && ('failures_min' in expect || 'calls_error' in expect)) node = firstErrorNode(state.opslens, index)
  if (node === null) node = firstCallNode(state.opslens, index)
  const scope = scopeOf(index, index.primary)

  if (!pass) {
    if (node !== null) return { status: 'refuted', summary: `${detail}；主张未满足`, evidence_ref: nodeOf(node) }
    if (coverageComplete(claim, state) && scope !== null) {
      return { status: 'refuted', summary: `${detail}；覆盖窗口内没有满足主张的工具事件`, evidence_ref: scope }
    }
    return { status: 'inconclusive', summary: detail, missing: ['tool-events-coverage'] }
  }
  if (!coverageComplete(claim, state)) {
    return { status: 'inconclusive', summary: `${detail}；tool-events 覆盖不完整`, missing: ['tool-events-coverage'] }
  }
  if (claim.assertion_kind === 'absence') {
    return absenceClaim(index, `${detail}；覆盖窗口内无工具事件`)
  }
  if (node !== null) return { status: 'claim', summary: detail, evidence_ref: nodeOf(node) }
  if (scope !== null) return { status: 'claim', summary: `${detail}；以覆盖窗口为证`, evidence_ref: scope }
  return { status: 'inconclusive', summary: detail, missing: ['evidence-node'] }
}

/**
 * `agent-conflict/conflict` 判定。
 *
 * 四态纪律：
 *  - 单会话 / 无第二个工作区 / 工作区不可解析 → `not_checked`（`missing` 写清缺什么），
 *    绝不把「本会话没写入」写成无冲突；
 *  - 多会话但覆盖不完整（域 `partial`）→ `inconclusive`；
 *  - 域 `complete` 且无跨工作区同文件冲突 → `claim`（缺席型）；
 *  - 有冲突 → `refuted`，证据回到冲突节点/覆盖窗口，不凭空。
 */
function evaluateConflict(claim: R2Claim, state: ProbeState, index: TimelineIndex): Outcome {
  const probe = state.conflicts
  if (!probe.evaluated) {
    return {
      status: 'not_checked',
      summary:
        probe.sessions < 2
          ? `R2.3 已运行 agent-conflict，但导出只有 ${probe.sessions} 个会话：没有跨工作区可判`
          : `agent-conflict 未判定：写入集合不满足多工作区条件（工作区 ${probe.workspaces} 个）`,
      missing: [...probe.blocked_by],
    }
  }
  const desired = String(claim.expect.conflict ?? 'none')
  const conflictPresent = probe.hits.length > 0
  const domainComplete = coverageComplete(claim, state)
  const detail =
    `参与判定 ${probe.sessions} 个会话 / ${probe.workspaces} 个工作区，` +
    `跨工作区同文件冲突 ${probe.hits.length} 处`

  if (conflictPresent) {
    const first = probe.hits[0]
    const node =
      index.fileChangesByAction
        .get(first.level === 'block' ? 'update' : 'update')
        ?.find((event) => event.file_alias === first.file_alias) ?? null
    const summary = `${detail}；首处 ${first.file_alias}（${first.workspace_a} × ${first.workspace_b}，粒度 ${first.level}）`
    if (desired === 'conflict') {
      if (node !== null) return { status: 'claim', summary, evidence_ref: nodeOf(node) }
      const scope = scopeOf(index, index.primary)
      if (domainComplete && scope !== null) return { status: 'claim', summary, evidence_ref: scope }
      return { status: 'inconclusive', summary, missing: ['conflict-node'] }
    }
    if (node !== null) return { status: 'refuted', summary, evidence_ref: nodeOf(node) }
    const scope = scopeOf(index, index.primary)
    if (domainComplete && scope !== null) return { status: 'refuted', summary, evidence_ref: scope }
    return { status: 'inconclusive', summary, missing: ['multi-agent-coverage'] }
  }

  if (desired === 'conflict') {
    // 主张有冲突但判据没有：缺席型反向主张，必须域完整才能下 refuted。
    const scope = scopeOf(index, index.primary)
    if (domainComplete && scope !== null) {
      return { status: 'refuted', summary: `${detail}；主张冲突但判据无跨工作区同改`, evidence_ref: scope }
    }
    return { status: 'inconclusive', summary: detail, missing: ['multi-agent-coverage'] }
  }
  if (!domainComplete) {
    return { status: 'inconclusive', summary: `${detail}；multi-agent 覆盖不完整`, missing: ['multi-agent-coverage'] }
  }
  // 缺席型成立的门：multi-agent=complete（≥2 个可区分工作区、写入集合可解析），
  // 且判定确实跑过（probe.evaluated）。覆盖窗口是逐会话写入集合的并集；
  // scope 只作为落点标出主会话，参与判定的会话数写进 summary。
  const scope = scopeOf(index, index.primary)
  if (scope === null) return { status: 'inconclusive', summary: detail, missing: ['coverage-window'] }
  return { status: 'claim', summary: detail, evidence_ref: scope }
}

/**
 * `pipeline-run/run` 判定。
 *
 * 无流水线事件 → `not_checked`（`pipeline-events`），不把普通工具调用当流水线；
 * 有可折叠运行 → 状态比对（completed→claim，failed→refuted，其它如实）；
 * 运行不完整/解析缺口 → `inconclusive`。
 */
function evaluatePipelineRun(claim: R2Claim, state: ProbeState, index: TimelineIndex): Outcome {
  const probe = state.pipeline
  if (probe === null) {
    return {
      status: 'not_checked',
      summary: 'R2.3 已运行 pipeline-run，但导出没有 pipeline-run/* 事件类（普通工具调用不算）',
      missing: ['pipeline-events'],
    }
  }
  const desired = String(claim.expect.run ?? 'completed')
  if (probe.start_event === null) {
    return {
      status: 'inconclusive',
      summary: `pipeline 事件 ${probe.incomplete_runs} 个运行不可完整折叠（缺 run-start/run-end）`,
      missing: ['pipeline-run-start'],
    }
  }
  const summary = `流水线运行 ${probe.run_id || '(未命名)'} 结算为 ${probe.status}${
    probe.stop_reason === null ? '' : `（stopReason=${probe.stop_reason}）`
  }`
  if (probe.status === desired) {
    return { status: 'claim', summary, evidence_ref: nodeOf(probe.start_event) }
  }
  if (probe.incomplete_runs > 0) {
    return {
      status: 'inconclusive',
      summary: `${summary}；另有 ${probe.incomplete_runs} 个运行不完整`,
      missing: ['pipeline-run-end'],
    }
  }
  const domainComplete = coverageComplete(claim, state)
  if (desired === 'completed' || desired === 'failed' || desired === 'cancelled' || desired === 'interrupted') {
    return { status: 'refuted', summary: `${summary}；主张 ${desired}`, evidence_ref: nodeOf(probe.start_event) }
  }
  if (!domainComplete) {
    return { status: 'inconclusive', summary, missing: ['pipeline-runs-coverage'] }
  }
  return { status: 'inconclusive', summary, missing: ['pipeline-state'] }
}

export function buildReport(ingest: IngestResult, claims: ClaimsObject): ProveReport {
  const index = buildIndex(ingest)
  const state = probeAll(ingest)
  const rows: MatrixRow[] = []
  for (const claim of claims.claims) {
    let outcome: Outcome
    if (claim.verb === 'rework-evidence') outcome = evaluateRework(claim, state, index)
    else if (claim.verb === 'session-replay') outcome = evaluateEpisode(claim, state, index)
    else if (claim.verb === 'tool-ops-attribution') outcome = evaluateTotals(claim, state, index)
    else if (claim.verb === 'agent-conflict') outcome = evaluateConflict(claim, state, index)
    else outcome = evaluatePipelineRun(claim, state, index)
    rows.push(finalize(claim, outcome))
  }
  const verdict_counts = { claim: 0, refuted: 0, inconclusive: 0, not_checked: 0 }
  let blocking = false
  for (const row of rows) {
    verdict_counts[row.status] += 1
    if (row.status === 'refuted') blocking = true
    if (row.required && (row.status === 'inconclusive' || row.status === 'not_checked')) blocking = true
  }
  return {
    case_id: claims.case_id,
    synthetic: claims.synthetic,
    verbs_run: [
      'rework-evidence',
      'session-replay',
      'tool-ops-attribution',
      'agent-conflict',
      'pipeline-run',
    ],
    claims_matrix: rows,
    verdict_counts,
    exit_code: blocking ? 1 : 0,
  }
}

function publishManifest(out: string, manifest: Manifest): void {
  const target = finalPath(out, manifest.case_id, 'manifest')
  if (existsSync(target)) {
    let existing: unknown
    try {
      existing = JSON.parse(readFileSync(target, 'utf8')) as unknown
    } catch {
      throw new R2ContractError(`输出目录中的 ${objectName(manifest.case_id, 'manifest')} 不是合法 JSON`)
    }
    const checked = requireManifest(existing)
    const inputsMatch =
      checked.source.inputs.length === manifest.source.inputs.length &&
      checked.source.inputs.every(
        (input, index) =>
          input.sha256 === manifest.source.inputs[index].sha256 &&
          input.bytes === manifest.source.inputs[index].bytes,
      )
    if (
      checked.case_id !== manifest.case_id ||
      checked.synthetic !== manifest.synthetic ||
      checked.source.sha256 !== manifest.source.sha256 ||
      checked.source.bytes !== manifest.source.bytes ||
      checked.source.harness !== manifest.source.harness ||
      !inputsMatch ||
      checked.integrity.digest !== manifest.integrity.digest
    ) {
      throw new R2ContractError('输出目录中的 manifest 与本次输入不一致（拒绝混用）')
    }
    return
  }
  const stagedPath = writeStaged(out, manifest.case_id, 'manifest', prettyJSON(manifest))
  try {
    const staged = JSON.parse(readFileSync(stagedPath, 'utf8')) as unknown
    requireManifest(staged)
    publishStaged(out, manifest.case_id, 'manifest')
  } catch (error) {
    discardStaged(out, manifest.case_id, 'manifest')
    throw error
  }
}

export function proveCase(
  inputPaths: readonly string[],
  claims: ClaimsObject,
  out: string,
  synthetic: boolean,
  aliaser: Aliaser,
): ProveResult {
  if (claims.synthetic !== synthetic) {
    throw new R2ContractError(
      `synthetic 不一致：claims.synthetic=${String(claims.synthetic)}，命令参数=${String(synthetic)}`,
    )
  }
  assertOutputDir(out)
  const ingest = ingestInputs(readInputsStable(inputPaths), claims.case_id, synthetic, aliaser)
  const manifest = ingest.manifest
  const manifestCheck = validateManifest(manifest)
  if (manifestCheck.issues.length > 0 || manifestCheck.manifest === null) {
    throw new R2ContractError(`manifest 自检失败：${manifestCheck.issues.slice(0, 3).join('；')}`)
  }
  const manifestLeak = scanManifest(manifest, ingest.raw_values)
  if (manifestLeak.findings > 0) {
    throw new R2ContractError(`manifest 泄漏检查未通过（类别：${Object.keys(manifestLeak.categories).join(' / ')}）`)
  }

  const report = buildReport(ingest, claims)
  const reportLeak = scanLeaks(JSON.stringify(report), ingest.raw_values)
  if (reportLeak.findings > 0) {
    throw new R2ContractError(`prove 输出泄漏检查未通过（类别：${Object.keys(reportLeak.categories).join(' / ')}）`)
  }

  publishManifest(out, manifest)
  return { report, manifest, ingest }
}