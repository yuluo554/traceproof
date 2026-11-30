/**
 * R2 `case ingest` 的读取与投影层。
 *
 * 一次读取同时产出三个投影（text/records/timeline/opslens）与 trace-manifest：
 * 解析 → 归一 → 脱敏（别名化）→ 计数/指纹/覆盖 → 写 manifest。
 * 原始日志只在内存中出现，不落盘；records 里的路径/会话/工具节点在进入器官前
 * 已替换为别名。
 */

import { readFileSync, statSync } from 'node:fs'

import { canonicalJSON, contentDigest, sha256Hex } from './canon.js'
import { R2ContractError, R2InputError } from './errors.js'
import { Aliaser, isValidCaseId, normalizeToken, scanLeaks, scrubText, type LeakScan } from './ids.js'

export type Harness = 'claude' | 'codex'

export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly cache_read: number
  readonly cache_creation: number
}

export interface TimelineNode {
  readonly session: string
  readonly turn: number
  readonly tool: string | null
}

export interface TimelineEvent {
  readonly event_id: string
  readonly node: TimelineNode
  readonly kind: string
  readonly action: string
  status: 'ok' | 'error' | 'unknown'
  at?: string
  tool_name?: string
  file_alias?: string
  refs?: string[]
  /** 多输入合并后的全局源行号（1-based）；bundle 里显式输出，单输入时序即源行号。 */
  source_seq?: number
}

export interface OpslensEvent {
  readonly source: 'claude_code' | 'codex'
  readonly source_version: string
  readonly session_id: string
  readonly seq: number
  readonly timestamp: string
  readonly server: string
  readonly tool: string
  readonly call_id: string
  readonly status: 'ok' | 'error' | 'unknown'
  readonly error_text: string
  readonly tokens: TokenUsage | null
  readonly duration_ms: number | null
  readonly turn_tokens_attributed: boolean
  readonly notes: readonly string[]
}

export interface OpslensPayload {
  readonly schema: 'opslens.events/1'
  readonly count: number
  readonly events: readonly OpslensEvent[]
}

export interface Manifest {
  readonly schema: 'traceproof.r2.manifest/1'
  readonly case_id: string
  readonly synthetic: boolean
  readonly source: {
    readonly kind: 'session-export'
    readonly harness: Harness
    readonly harness_versions: readonly string[]
    readonly format: 'jsonl'
    readonly bytes: number
    readonly sha256: string
    readonly read_only: true
    readonly unchanged_after_read: true
    /**
     * 多输入合并的来源清单，按 canonical 顺序（会话起始时间、源 sha256）。
     * `bytes`/`sha256` 是清单的聚合值：字节求和、sha256 取按序拼接字节流的摘要。
     * 单输入时聚合值与唯一输入相同，`inputs` 仍如实登记一条。
     */
    readonly inputs: ReadonlyArray<{
      readonly bytes: number
      readonly sha256: string
      readonly sessions: number
      readonly turns: number
    }>
  }
  readonly reader: {
    readonly id: 'claude-jsonl' | 'codex-jsonl'
    readonly version: string
    readonly projections: readonly string[]
  }
  readonly events: {
    readonly lines_total: number
    readonly lines_parsed: number
    readonly lines_blank: number
    readonly lines_bad: number
    readonly by_type: Readonly<Record<string, number>>
    readonly content_block_types: Readonly<Record<string, number>>
    readonly tool_use_blocks: number
    readonly tool_result_blocks: number
    readonly tool_pairs: number
    readonly tool_unpaired: number
    readonly sessions: number
    readonly turns: number
    readonly time_range: { readonly start: string; readonly end: string } | null
  }
  readonly format_fingerprint: {
    readonly algorithm: 'traceproof.fingerprint/1'
    readonly value: string
  }
  readonly coverage: {
    readonly status: 'complete' | 'partial'
    readonly domains: ReadonlyArray<{
      readonly id: string
      readonly status: 'complete' | 'partial' | 'not_applicable'
      readonly observed: number
    }>
  }
  readonly gaps: ReadonlyArray<{ readonly code: string; readonly count: number; readonly detail: string }>
  readonly integrity: { readonly digest: string }
}

export interface IngestStats {
  readonly sessions: number
  readonly turns: number
  readonly turns_by_session: Readonly<Record<string, number>>
  readonly tool_uses: number
  readonly tool_results: number
  readonly tool_pairs: number
  readonly tool_unpaired: number
  readonly file_changes: number
  readonly test_runs: number
  readonly pipeline_runs: number
  readonly parsed: number
  readonly blank: number
  readonly bad: number
}

export interface IngestResult {
  readonly harness: Harness
  readonly manifest: Manifest
  readonly records: readonly Record<string, unknown>[]
  readonly timeline: readonly TimelineEvent[]
  readonly opslens: OpslensPayload
  /** 流水线事件投影（`pipeline-runs` 域取证输入）；普通工具调用不进入。 */
  readonly pipeline: readonly PipelineRunRecord[]
  /** 每会话写入集合（`multi-agent` 域取证输入）；路径已别名化，区间可为 null。 */
  readonly write_sets: readonly SessionWriteSet[]
  readonly raw_values: readonly string[]
  readonly stats: IngestStats
}

interface ParsedLine {
  readonly seq: number
  readonly status: 'parsed' | 'blank' | 'bad'
  readonly record: Record<string, unknown> | null
}

interface ToolUseFact {
  readonly seq: number
  readonly blockIndex: number
  readonly idRaw: string
  readonly idAlias: string
  readonly name: string
  readonly action: string
  readonly input: Record<string, unknown>
  readonly fileRaw: string | null
  readonly fileAlias: string | null
  readonly command: string | null
  readonly timestamp: string | null
  readonly tokens: TokenUsage | null
  readonly version: string | null
  readonly sessionRaw: string
  readonly eventId: string
  result: ToolResultFact | null
}

interface ToolResultFact {
  readonly seq: number
  readonly blockIndex: number
  readonly idRaw: string
  readonly idAlias: string
  readonly isError: boolean | null
  readonly exitCode: number | null
  readonly text: string
  readonly timestamp: string | null
  toolName: string | null
  readonly eventId: string
  use: ToolUseFact | null
}

interface SessionState {
  raw: string
  alias: string
  turn: number
  /** 会话工作区（Claude `cwd` / Codex `payload.cwd` 的别名）；缺省 `null` = 不可区分。 */
  workspace: string | null
}

/** 一次写入事实：路径已别名化；`ranges` 为 `null` 表示源记录没有行号（不猜）。 */
export interface SessionWrite {
  readonly session: string
  readonly workspace: string | null
  readonly file_alias: string
  readonly kind: 'add' | 'update' | 'delete' | 'edit' | 'write'
  readonly ranges: readonly (readonly [number, number])[] | null
}

/** `multi-agent` 域的取证输入：跨会话写入集合。 */
export interface SessionWriteSet {
  readonly session: string
  readonly workspace: string | null
  readonly writes: readonly SessionWrite[]
}

/**
 * 流水线事件：只保留已核对字段，`data` 原样透传（器官自己校验形状）。
 * 事件类型闭集由 `pipeline-run` 器官定义（`pipeline-run/run-start` /
 * `agent-start` / `agent-end` / `run-end`）；其它 `pipeline-run/*` 记解析缺口。
 */
export interface PipelineRunRecord {
  readonly session: string
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
  readonly source_seq: number
  /** 对应时间线事件 ID（`kind=pipeline_run`），供主张落点。 */
  readonly event_id: string
}

const ISO_UTC = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/
const TEST_COMMAND = /(?:pytest|unittest|npm\s+test|go\s+test|cargo\s+test|make\s+test|vitest|jest|node\s+--test)/i

/**
 * 流水线事件类型闭集（由 `pipeline-run` 器官定义）。
 *
 * 判定只看**记录类型**，不看工具名或命令文本：普通工具调用（含名字里带
 * `pipeline` 的）一律不算流水线事件，避免「普通工具调用冒充 pipeline 事件」。
 */
const PIPELINE_EVENT_TYPES = new Set([
  'pipeline-run/run-start',
  'pipeline-run/agent-start',
  'pipeline-run/agent-end',
  'pipeline-run/run-end',
])

const CLAUDE_CONTROL = new Set([
  'atis-latch',
  'cost-state',
  'last-prompt',
  'queue-operation',
  'file-history-snapshot',
  'summary',
  'progress',
])
const KNOWN_BLOCK_TYPES = new Set([
  'text',
  'tool_use',
  'tool_result',
  'thinking',
  'redacted_thinking',
  'input_text',
  'output_text',
  'reasoning_text',
  'summary_text',
  'image',
  'document',
])

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') return item
        if (isObject(item) && typeof item.text === 'string') return item.text
        return ''
      })
      .join('\n')
  }
  return ''
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

function validTimestamp(value: unknown): string | null {
  return typeof value === 'string' && ISO_UTC.test(value) ? value : null
}

function splitLogicalLines(text: string): string[] {
  if (!text) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

export function parseLines(bytes: Uint8Array): ParsedLine[] {
  let text = Buffer.from(bytes).toString('utf8')
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  const lines = splitLogicalLines(text)
  return lines.map((line, index) => {
    const seq = index + 1
    if (!line.trim()) return { seq, status: 'blank', record: null }
    try {
      const parsed = JSON.parse(line) as unknown
      if (!isObject(parsed)) return { seq, status: 'bad', record: null }
      return { seq, status: 'parsed', record: parsed }
    } catch {
      return { seq, status: 'bad', record: null }
    }
  })
}

interface GapBook {
  bump(code: string, detail: string, count?: number): void
  finish(): Array<{ code: string; count: number; detail: string }>
}

function gapBook(): GapBook {
  const items = new Map<string, { code: string; count: number; detail: string }>()
  return {
    bump(code, detail, count = 1) {
      const current = items.get(code)
      if (current === undefined) items.set(code, { code, count, detail })
      else current.count += count
    },
    finish() {
      return [...items.values()].sort((a, b) => a.code.localeCompare(b.code))
    },
  }
}

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1
}

function sortedObject(source: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of Object.keys(source).sort()) out[key] = source[key]
  return out
}

function detectHarness(lines: readonly ParsedLine[]): Harness {
  let claude = false
  let codex = false
  for (const line of lines) {
    if (line.record === null) continue
    if (isObject(line.record.message)) claude = true
    if (isObject(line.record.payload)) codex = true
  }
  if (claude && codex) throw new R2InputError('输入同时命中 claude 与 codex 形态，拒绝猜测')
  if (claude) return 'claude'
  if (codex) return 'codex'
  throw new R2InputError('无法识别 harness：记录里既无 message 也无 payload')
}

function sessionKeyOf(
  record: Record<string, unknown>,
  harness: Harness,
  currentClaude: string,
  codexMeta: { current: string },
): string {
  if (harness === 'claude') {
    const raw = record.sessionId ?? record.session_id
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
    return currentClaude
  }
  const payload = record.payload
  if (record.type === 'session_meta' && isObject(payload)) {
    const raw = payload.session_id ?? payload.id
    if (typeof raw === 'string' && raw.trim()) {
      codexMeta.current = raw.trim()
      return codexMeta.current
    }
  }
  return codexMeta.current
}

function isClaudePrompt(record: Record<string, unknown>): boolean {
  if (record.type !== 'user') return false
  const message = record.message
  if (!isObject(message) || message.role !== 'user') return false
  const content = message.content
  if (Array.isArray(content)) {
    return !content.some((block) => isObject(block) && block.type === 'tool_result')
  }
  return true
}

function isCodexPrompt(record: Record<string, unknown>): boolean {
  const payload = record.payload
  return record.type === 'response_item' && isObject(payload) && payload.type === 'message' && payload.role === 'user'
}

function claudeAction(name: string): string {
  switch (name) {
    case 'Read':
    case 'Glob':
    case 'Grep':
    case 'LS':
      return 'read'
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'edit'
    case 'Write':
      return 'write'
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return 'exec'
    default:
      return 'other'
  }
}

function codexAction(name: string): string {
  if (name === 'apply_patch' || name === 'file_change') return 'write'
  if (name === 'shell' || name === 'exec' || name === 'bash') return 'exec'
  if (name === 'read') return 'read'
  return 'other'
}

function tokenUsage(usage: unknown): TokenUsage | null {
  if (!isObject(usage)) return null
  const input = intOrNull(usage.input_tokens)
  const output = intOrNull(usage.output_tokens)
  const cacheRead = intOrNull(usage.cache_read_input_tokens)
  const cacheCreation = intOrNull(usage.cache_creation_input_tokens)
  if (input === null || output === null || cacheRead === null || cacheCreation === null) return null
  return { input, output, cache_read: cacheRead, cache_creation: cacheCreation }
}

function extractExitCode(text: string): number | null {
  const processExited = text.match(/Process exited with code\s*(-?\d+)/)
  if (processExited !== null) return Number(processExited[1])
  const line = text.match(/^Exit code:\s*(-?\d+)\s*$/m)
  if (line !== null) return Number(line[1])
  return null
}

function filePathOf(input: Record<string, unknown>): string | null {
  for (const key of ['file_path', 'notebook_path', 'path'] as const) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

const PATCH_OPERATION = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/

interface PatchOperation {
  readonly kind: 'add' | 'update' | 'delete'
  readonly path: string
}

function patchOperationKind(verb: string): 'add' | 'update' | 'delete' {
  if (verb === 'Add') return 'add'
  if (verb === 'Delete') return 'delete'
  return 'update'
}

/** 只解析 apply_patch 的 V4A 指令行：不保留补丁正文，也不猜测路径。 */
function patchOperations(input: unknown): PatchOperation[] {
  if (typeof input !== 'string') return []
  const operations: PatchOperation[] = []
  for (const line of input.split(/\r?\n/)) {
    const match = line.match(PATCH_OPERATION)
    if (match === null) continue
    const path = match[2].trim().replace(/^["']|["']$/g, '')
    if (path) operations.push({ kind: patchOperationKind(match[1]), path })
  }
  return operations
}

/**
 * 从 V4A 补丁里取每个指令行在补丁正文中的 1-based 行号区间（仅行号，不含正文）。
 * 同一指令行的区间 = 该指令行到下一指令行之前；没有 `@@` 段信息时整段算一个区间。
 */
function patchOperationRanges(input: unknown): Array<readonly [number, number]> | null {
  if (typeof input !== 'string') return null
  const lines = input.split(/\r?\n/)
  const starts: number[] = []
  for (const [index, line] of lines.entries()) {
    if (PATCH_OPERATION.test(line)) starts.push(index + 1)
  }
  if (starts.length === 0) return null
  return starts.map((start, index) => [start, starts[index + 1] === undefined ? lines.length : starts[index + 1] - 1] as const)
}

/** 从记录里取会话工作区原文（Claude `cwd` / Codex `payload.cwd`）；无则 `null`。 */
function workspaceOf(record: Record<string, unknown>, harness: Harness): string | null {
  const direct = record.cwd
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  if (harness === 'codex') {
    const payload = record.payload
    if (isObject(payload) && typeof payload.cwd === 'string' && payload.cwd.trim()) return payload.cwd.trim()
  }
  return null
}

/** `@@ -a,b +c,d @@` 形态的 hunk 头（只取目标侧行区间）。 */
const HUNK_HEADER = /^@@\s+-\d+(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/

/**
 * 从 diff 文本的 hunk 头取目标文件行区间；没有 hunk 头 → `null`（不猜）。
 * 只读行号，不保留任何 diff 正文。
 */
function rangesFromDiff(text: unknown): Array<readonly [number, number]> | null {
  if (typeof text !== 'string') return null
  const ranges: Array<readonly [number, number]> = []
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(HUNK_HEADER)
    if (match === null) continue
    const start = Number(match[2])
    const count = match[3] === undefined ? 1 : Number(match[3])
    const end = Math.max(start, start + Math.max(0, count) - 1)
    ranges.push([start, end] as const)
  }
  return ranges.length === 0 ? null : ranges
}

/** Claude 的 `toolUseResult.structuredPatch`：`newStart`/`newLines` → 目标行区间。 */
function rangesFromStructuredPatch(result: unknown): Array<readonly [number, number]> | null {
  if (!isObject(result)) return null
  const patch = result.structuredPatch
  if (!Array.isArray(patch)) return null
  const ranges: Array<readonly [number, number]> = []
  for (const hunk of patch) {
    if (!isObject(hunk)) continue
    const start = intOrNull(hunk.newStart)
    if (start === null || start < 1) continue
    const lines = intOrNull(hunk.newLines) ?? 1
    ranges.push([start, Math.max(start, start + Math.max(0, lines) - 1)] as const)
  }
  return ranges.length === 0 ? null : ranges
}

/** 写入内容的行数区间（新建/整体覆盖）：只数行数，不保留内容。 */
function rangesFromContent(content: unknown): Array<readonly [number, number]> {
  if (typeof content !== 'string') return [[1, 1]]
  const lines = content.split('\n').length
  return [[1, Math.max(1, lines)]]
}

/**
 * 识别流水线事件记录：`type` 命中 `PIPELINE_EVENT_TYPES` 且 `data` 是对象。
 * 返回 `null` = 不是流水线事件；返回 `{ rejected: true }` = 声明是流水线事件但
 * `data` 不可核对（进解析缺口，不冒充证据）。
 */
function pipelineRecordOf(
  record: Record<string, unknown>,
): { readonly type: string; readonly data: Record<string, unknown> } | { readonly rejected: true } | null {
  const type = typeof record.type === 'string' ? record.type.trim() : ''
  if (!PIPELINE_EVENT_TYPES.has(type)) return null
  const data = record.data ?? (isObject(record.payload) ? record.payload : undefined)
  if (!isObject(data)) return { rejected: true }
  return { type, data }
}

/** 把补丁指令行里的路径原位替换为别名；补丁正文仍走 scrubText。 */
function scrubPatchPaths(text: string, aliaser: Aliaser): string {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(/^(\*\*\* (?:Add|Update|Delete) File:\s*)(.+?)(\s*)$/)
      if (match === null) return line
      const path = match[2].replace(/^["']|["']$/g, '')
      return `${match[1]}${aliaser.file(path)}${match[3]}`
    })
    .join('\n')
}

function aliasBackupName(name: string, aliaser: Aliaser): string {
  const match = name.match(/@v(\d+)(?:\.[^@\\/]*)?$/)
  const alias = aliaser.file(name)
  return match === null ? alias : `${alias}@v${match[1]}`
}

function transformInput(input: Record<string, unknown>, aliaser: Aliaser): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'file_path' || key === 'notebook_path' || key === 'path') {
      out[key] = typeof value === 'string' ? aliaser.file(value) : scrubDeep(value, aliaser)
    } else if (key === 'command' || key === 'old_string' || key === 'new_string' || key === 'content') {
      out[key] = typeof value === 'string' ? scrubText(value, aliaser) : scrubDeep(value, aliaser)
    } else {
      out[key] = scrubKeyed(key, value, aliaser)
    }
  }
  return out
}

function transformBlock(block: Record<string, unknown>, aliaser: Aliaser): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(block)) {
    if (key === 'type' || key === 'name' || key === 'is_error') out[key] = value
    else if (key === 'id' || key === 'tool_use_id') {
      out[key] = typeof value === 'string' && value.trim() ? aliaser.tool(value) : value
    } else if (key === 'text' || key === 'thinking') {
      out[key] = typeof value === 'string' ? scrubText(value, aliaser) : scrubDeep(value, aliaser)
    } else if (key === 'input' && isObject(value)) out[key] = transformInput(value, aliaser)
    else out[key] = scrubKeyed(key, value, aliaser)
  }
  return out
}

function transformMessage(message: Record<string, unknown>, aliaser: Aliaser): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(message)) {
    if (key === 'id') out[key] = typeof value === 'string' && value.trim() ? aliaser.uuid(value) : value
    else if (key === 'role' || key === 'model' || key === 'stop_reason' || key === 'stop_sequence') out[key] = value
    else if (key === 'usage') out[key] = scrubKeyed(key, value, aliaser)
    else if (key === 'content') {
      if (typeof value === 'string') out[key] = scrubText(value, aliaser)
      else if (Array.isArray(value)) {
        out[key] = value.map((item) => (isObject(item) ? transformBlock(item, aliaser) : scrubDeep(item, aliaser)))
      } else out[key] = scrubKeyed(key, value, aliaser)
    } else out[key] = scrubKeyed(key, value, aliaser)
  }
  return out
}

function transformToolUseResult(value: unknown, aliaser: Aliaser): unknown {
  if (!isObject(value)) return scrubDeep(value, aliaser)
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'filePath') out[key] = typeof item === 'string' ? aliaser.file(item) : scrubDeep(item, aliaser)
    else if (key === 'originalFile' || key === 'content' || key === 'text') {
      out[key] = typeof item === 'string' ? scrubText(item, aliaser) : scrubDeep(item, aliaser)
    } else if (key === 'tool_use_id' || key === 'id') {
      out[key] = typeof item === 'string' && item.trim() ? aliaser.tool(item) : item
    } else out[key] = scrubKeyed(key, item, aliaser)
  }
  return out
}

function transformSnapshot(value: unknown, aliaser: Aliaser): unknown {
  if (!isObject(value)) return scrubDeep(value, aliaser)
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'trackedFileBackups' && isObject(item)) {
      const tracked: Record<string, unknown> = {}
      for (const [path, entry] of Object.entries(item)) {
        const alias = aliaser.file(path)
        if (isObject(entry)) {
          const next: Record<string, unknown> = {}
          for (const [field, fieldValue] of Object.entries(entry)) {
            if (field === 'backupFileName' && typeof fieldValue === 'string') {
              next[field] = aliasBackupName(fieldValue, aliaser)
            } else if (field === 'realParentDir' && typeof fieldValue === 'string') {
              next[field] = aliaser.file(fieldValue)
            } else next[field] = scrubDeep(fieldValue, aliaser)
          }
          tracked[alias] = next
        } else tracked[alias] = scrubDeep(entry, aliaser)
      }
      out[key] = tracked
    } else out[key] = scrubKeyed(key, item, aliaser)
  }
  return out
}

function transformPayload(payload: Record<string, unknown>, aliaser: Aliaser): Record<string, unknown> {
  const type = typeof payload.type === 'string' ? payload.type : ''
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'type' || key === 'role' || key === 'name' || key === 'cli_version' || key === 'timestamp') {
      out[key] = value
    } else if (key === 'id' || key === 'session_id') {
      out[key] = typeof value === 'string' && value.trim() ? aliaser.session(value) : value
    } else if (key === 'call_id') {
      out[key] = typeof value === 'string' && value.trim() ? aliaser.tool(value) : value
    } else if (key === 'cwd') {
      out[key] = typeof value === 'string' ? aliaser.file(value) : value
    } else if (key === 'content' || key === 'output' || key === 'input' || key === 'text') {
      if (typeof value === 'string') out[key] = key === 'input' ? scrubText(scrubPatchPaths(value, aliaser), aliaser) : scrubText(value, aliaser)
      else if (Array.isArray(value) && (key === 'content')) {
        out[key] = value.map((item) => (isObject(item) ? transformBlock(item, aliaser) : scrubDeep(item, aliaser)))
      } else out[key] = scrubKeyed(key, value, aliaser)
    } else if (key === 'arguments') {
      if (typeof value === 'string') out[key] = scrubText(scrubPatchPaths(value, aliaser), aliaser)
      else if (isObject(value)) out[key] = transformInput(value, aliaser)
      else out[key] = scrubKeyed(key, value, aliaser)
    } else if (key === 'changes' && isObject(value)) {
      const changes: Record<string, unknown> = {}
      for (const [path, detail] of Object.entries(value)) changes[aliaser.file(path)] = scrubDeep(detail, aliaser)
      out[key] = changes
    } else if (key === 'item' && isObject(value)) {
      out[key] = transformPayload(value, aliaser)
    } else out[key] = scrubKeyed(key, value, aliaser)
  }
  if (type === 'message' && Array.isArray(payload.content)) {
    // content 已在上面走 transformBlock；保留分支只为可读性。
  }
  return out
}

const ACCOUNT_KEYS = new Set(['account', 'accountname', 'username', 'user', 'login', 'loginname'])

function scrubDeep(value: unknown, aliaser: Aliaser): unknown {
  if (typeof value === 'string') return scrubText(value, aliaser)
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, aliaser))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubKeyed(key, item, aliaser)
    }
    return out
  }
  return value
}

function scrubKeyed(key: string, value: unknown, aliaser: Aliaser): unknown {
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  if (typeof value === 'string' && value.trim()) {
    if (normalized === 'email') return aliaser.email(value)
    if (ACCOUNT_KEYS.has(normalized)) return aliaser.account(value)
  }
  return scrubDeep(value, aliaser)
}

function transformRecord(record: Record<string, unknown>, aliaser: Aliaser, harness: Harness): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'sessionId' || key === 'session_id') {
      out[key] = typeof value === 'string' && value.trim() ? aliaser.session(value) : value
    } else if (key === 'uuid' || key === 'parentUuid' || key === 'leafUuid') {
      out[key] = typeof value === 'string' && value.trim() ? aliaser.uuid(value) : value
    } else if (key === 'cwd') {
      out[key] = typeof value === 'string' ? aliaser.file(value) : value
    } else if (key === 'message' && isObject(value)) {
      out[key] = transformMessage(value, aliaser)
    } else if (key === 'toolUseResult') {
      out[key] = transformToolUseResult(value, aliaser)
    } else if (key === 'snapshot') {
      out[key] = transformSnapshot(value, aliaser)
    } else if (key === 'payload' && isObject(value) && harness === 'codex') {
      out[key] = transformPayload(value, aliaser)
    } else if (key === 'type' || key === 'timestamp' || key === 'version' || key === 'isApiErrorMessage') {
      out[key] = value
    } else {
      out[key] = scrubKeyed(key, value, aliaser)
    }
  }
  return out
}

function collectRawValues(lines: readonly ParsedLine[], harness: Harness): string[] {
  const values = new Set<string>()
  // 标识/路径类：>=6 字符即可；消息/命令文本：>=20 字符，避免与结构化词表
  // （synthetic / complete / missing_timestamp 等）发生包含式误报。
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length >= 6) values.add(value)
  }
  const addText = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length >= 20) values.add(value)
  }
  const walkKeys = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walkKeys(item)
      return
    }
    if (!isObject(value)) return
    for (const [key, item] of Object.entries(value)) {
      const normalized = key.toLowerCase().replace(/[_-]/g, '')
      if (typeof item === 'string' && (normalized === 'email' || ACCOUNT_KEYS.has(normalized))) add(item)
      else walkKeys(item)
    }
  }
  for (const line of lines) {
    if (line.record === null) continue
    const record = line.record
    add(record.sessionId)
    add(record.session_id)
    add(record.cwd)
    add(record.uuid)
    if (isObject(record.message)) {
      add(record.message.id)
      const content = record.message.content
      if (typeof content === 'string') addText(content)
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObject(block)) continue
          add(block.id)
          add(block.tool_use_id)
          if (typeof block.text === 'string') addText(block.text)
          if (isObject(block.input)) {
            add(block.input.file_path)
            add(block.input.notebook_path)
            add(block.input.path)
            addText(block.input.command)
          }
        }
      }
    }
    if (isObject(record.toolUseResult)) {
      add(record.toolUseResult.filePath)
      addText(record.toolUseResult.originalFile)
    }
    if (isObject(record.snapshot) && isObject(record.snapshot.trackedFileBackups)) {
      for (const path of Object.keys(record.snapshot.trackedFileBackups)) add(path)
    }
    if (harness === 'codex' && isObject(record.payload)) {
      add(record.payload.id)
      add(record.payload.session_id)
      add(record.payload.call_id)
      add(record.payload.cwd)
      addText(record.payload.output)
      if (typeof record.payload.input === 'string') addText(record.payload.input)
      if (isObject(record.payload.arguments)) {
        addText(record.payload.arguments.command)
        addText(record.payload.arguments.cmd)
      }
      if (isObject(record.payload.changes)) {
        for (const path of Object.keys(record.payload.changes)) add(path)
      }
    }
    walkKeys(record)
  }
  return [...values].sort()
}

interface BuildState {
  readonly harness: Harness
  readonly aliaser: Aliaser
  readonly gaps: GapBook
  readonly byType: Record<string, number>
  readonly contentTypes: Record<string, number>
  readonly versions: Set<string>
  readonly topKeys: Set<string>
  readonly envelope: Set<string>
  readonly sessionKeys: Set<string>
  readonly turnCounts: Map<string, number>
  readonly timeline: TimelineEvent[]
  readonly timelineById: Map<string, TimelineEvent>
  readonly toolUses: ToolUseFact[]
  toolResults: ToolResultFact[]
  fileChanges: number
  testRuns: number
  /** 流水线事件（只收 `pipeline-run/*` 记录）；其它工具调用不得冒充。 */
  readonly pipelineRuns: PipelineRunRecord[]
  /** `pipeline-run/*` 但形状不可核对的事件数（进 gaps，不进 pipelineRuns）。 */
  pipelineRejected: number
  /** 会话写入集合（路径/区间已别名化或标 null）。 */
  readonly writes: SessionWrite[]
  readonly rawTimestamps: string[]
  missingTimestamps: number
  unknownEventTypes: number
  unknownBlocks: number
  attachments: number
  apiErrors: number
  unknownSessionRecords: number
  missingToolNames: number
}

function envelopeTokens(record: Record<string, unknown>): string[] {
  const tokens: string[] = []
  if (isObject(record.message)) {
    for (const key of Object.keys(record.message).sort()) {
      tokens.push(`message.${key}:${Array.isArray(record.message[key]) ? 'array' : typeof record.message[key]}`)
    }
    const content = record.message.content
    if (typeof content === 'string') tokens.push('message.content:string')
    if (Array.isArray(content)) {
      for (const block of content) {
        if (isObject(block) && typeof block.type === 'string') {
          tokens.push(`message.content[]:${normalizeToken(block.type)}`)
        }
      }
    }
  }
  if (isObject(record.toolUseResult)) tokens.push('toolUseResult:object')
  if (isObject(record.snapshot)) tokens.push('snapshot:object')
  if (isObject(record.payload)) {
    for (const key of Object.keys(record.payload).sort()) {
      tokens.push(`payload.${key}:${Array.isArray(record.payload[key]) ? 'array' : typeof record.payload[key]}`)
    }
    if (typeof record.payload.type === 'string') tokens.push(`payload.type:${normalizeToken(record.payload.type)}`)
  }
  return tokens
}

function pushEvent(state: BuildState, event: TimelineEvent): TimelineEvent {
  state.timeline.push(event)
  state.timelineById.set(event.event_id, event)
  return event
}

function makeEvent(
  state: BuildState,
  sessionAlias: string,
  turn: number,
  tool: string | null,
  kind: string,
  action: string,
  status: 'ok' | 'error' | 'unknown',
  token: string,
  extra: { at?: string; toolName?: string; fileAlias?: string } = {},
): TimelineEvent {
  const event: TimelineEvent = {
    event_id: state.aliaser.event(token),
    node: { session: sessionAlias, turn, tool },
    kind,
    action,
    status,
  }
  // 源行号是 prove 的节点定位依据；用非枚举属性保存，不进入任何序列化对象。
  const seq = eventSeqFromToken(token)
  if (seq !== null) {
    Object.defineProperty(event, '__seq', { value: seq, enumerable: false, writable: false, configurable: false })
  }
  if (extra.at !== undefined) event.at = extra.at
  if (extra.toolName !== undefined) event.tool_name = extra.toolName
  if (extra.fileAlias !== undefined) event.file_alias = extra.fileAlias
  return pushEvent(state, event)
}

function eventSeqFromToken(token: string): number | null {
  const parseError = token.match(/^parse-error:(\d+)$/)
  if (parseError !== null) return Number(parseError[1])
  const normal = token.match(/^[^:]*:(\d+):/)
  return normal === null ? null : Number(normal[1])
}

function bumpGap(state: BuildState, code: string, detail: string, count = 1): void {
  state.gaps.bump(code, detail, count)
}

function recordTimestamp(record: Record<string, unknown>, state: BuildState, seq: number): string | null {
  const raw = record.timestamp
  if (typeof raw === 'string' && raw.trim()) {
    const valid = validTimestamp(raw)
    if (valid !== null) {
      state.rawTimestamps.push(valid)
      return valid
    }
    bumpGap(state, 'non_iso_timestamp', 'timestamp 不是 UTC ISO 形态，未进入时间范围')
    return null
  }
  if (state.harness === 'codex' && record.type === 'session_meta' && isObject(record.payload)) {
    const payloadStamp = validTimestamp(record.payload.timestamp)
    if (payloadStamp !== null) {
      state.rawTimestamps.push(payloadStamp)
      return payloadStamp
    }
  }
  state.missingTimestamps += 1
  bumpGap(state, 'missing_timestamp', '有已解析记录缺少有效 timestamp，按行号排序')
  void seq
  return null
}

function noteContentType(state: BuildState, raw: unknown): void {
  const normalized = normalizeToken(raw)
  increment(state.contentTypes, normalized)
  if (typeof raw === 'string' && (raw === 'image' || raw === 'document')) {
    bumpGap(state, 'uninterpreted_content_block', '附件类内容块只记计数，不解释载荷')
    return
  }
  if (typeof raw !== 'string' || !KNOWN_BLOCK_TYPES.has(raw)) {
    state.unknownBlocks += 1
    bumpGap(state, 'unknown_content_block', '存在未识别的内容块类型，按 unknown 计数')
  }
}

function noteVersion(state: BuildState, value: unknown): void {
  if (value === undefined || value === null) return
  if (typeof value === 'string' && value.trim() && value.length <= 40) state.versions.add(value.trim())
  else bumpGap(state, 'invalid_harness_version', 'harness 版本不是 1..40 字符的字符串，已跳过')
}

function processClaudeRecord(
  state: BuildState,
  record: Record<string, unknown>,
  seq: number,
  session: SessionState,
  turn: number,
): void {
  const timestamp = recordTimestamp(record, state, seq)
  noteVersion(state, record.version)
  const type = normalizeToken(record.type)
  const message = record.message

  if (isObject(message)) {
    if (message.role === 'assistant') {
      const isApiError = record.isApiErrorMessage === true
      if (isApiError) {
        state.apiErrors += 1
        bumpGap(state, 'assistant_api_error', '会话出现 API 错误消息')
      }
      makeEvent(state, session.alias, turn, null, 'session', isApiError ? 'assistant_error' : 'assistant', isApiError ? 'error' : 'ok', `${session.raw}:${seq}:-1:session`, {
        ...(timestamp === null ? {} : { at: timestamp }),
      })
      const content = message.content
      if (typeof content === 'string') noteContentType(state, 'text')
      if (Array.isArray(content)) {
        content.forEach((block, blockIndex) => {
          if (!isObject(block)) return
          if (typeof block.type === 'string') noteContentType(state, block.type)
          if (block.type === 'tool_use') {
            const idRaw = typeof block.id === 'string' ? block.id : ''
            const name = typeof block.name === 'string' && block.name ? block.name : 'unknown'
            if (typeof block.name !== 'string' || !block.name) {
              state.missingToolNames += 1
              bumpGap(state, 'missing_tool_name', 'tool_use 缺少 name，按 unknown 计并降低工具域覆盖')
            }
            const input = isObject(block.input) ? block.input : {}
            const fileRaw = filePathOf(input)
            const fileAlias = fileRaw === null ? null : state.aliaser.file(fileRaw)
            const idAlias = idRaw ? state.aliaser.tool(idRaw) : ''
            const event = makeEvent(
              state,
              session.alias,
              turn,
              idAlias || null,
              'tool_call',
              claudeAction(name),
              'unknown',
              `${session.raw}:${seq}:${blockIndex}:tool_call`,
              {
                ...(timestamp === null ? {} : { at: timestamp }),
                ...(TOOL_NAME.test(name) ? { toolName: name } : {}),
                ...(fileAlias === null ? {} : { fileAlias }),
              },
            )
            if (!TOOL_NAME.test(name)) bumpGap(state, 'invalid_tool_name', '工具名不符合时间线工具名字符集，时间线未输出该名字')
            if (!idRaw) bumpGap(state, 'missing_tool_id', 'tool_use 缺少 id，无法配对与挂节点')
            const tokens = tokenUsage(message.usage)
            const fact: ToolUseFact = {
              seq,
              blockIndex,
              idRaw,
              idAlias,
              name,
              action: claudeAction(name),
              input,
              fileRaw,
              fileAlias,
              command: typeof input.command === 'string' ? input.command : null,
              timestamp,
              tokens,
              version: typeof record.version === 'string' ? record.version : null,
              sessionRaw: session.raw,
              eventId: event.event_id,
              result: null,
            }
            state.toolUses.push(fact)
            if (fact.action === 'edit' || fact.action === 'write') state.fileChanges += 1
            if (fact.command !== null && TEST_COMMAND.test(fact.command)) state.testRuns += 1
          } else if (block.type === 'tool_result') {
            const idRaw = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
            const idAlias = idRaw ? state.aliaser.tool(idRaw) : ''
            const text = scrubText(asText(block.content), state.aliaser)
            const isError = typeof block.is_error === 'boolean' ? block.is_error : null
            const exitCode = extractExitCode(text)
            const status = isError === true || (exitCode !== null && exitCode !== 0) ? 'error' : isError === false || exitCode === 0 ? 'ok' : 'unknown'
            const event = makeEvent(
              state,
              session.alias,
              turn,
              idAlias || null,
              'tool_result',
              'tool_result',
              status,
              `${session.raw}:${seq}:${blockIndex}:tool_result`,
              { ...(timestamp === null ? {} : { at: timestamp }) },
            )
            const fact: ToolResultFact = {
              seq,
              blockIndex,
              idRaw,
              idAlias,
              isError,
              exitCode,
              text,
              timestamp,
              toolName: null,
              eventId: event.event_id,
              use: null,
            }
            state.toolResults.push(fact)
            if (!idRaw) bumpGap(state, 'missing_tool_id', 'tool_result 缺少 tool_use_id，无法配对')
          }
        })
      }
      return
    }

    if (message.role === 'user') {
      const content = message.content
      const hasResult = Array.isArray(content) && content.some((block) => isObject(block) && block.type === 'tool_result')
      if (!hasResult) {
        makeEvent(state, session.alias, turn, null, 'session', 'prompt', 'ok', `${session.raw}:${seq}:-1:session`, {
          ...(timestamp === null ? {} : { at: timestamp }),
        })
        if (typeof content === 'string') noteContentType(state, 'text')
        if (Array.isArray(content)) {
          for (const block of content) {
            if (isObject(block) && typeof block.type === 'string') noteContentType(state, block.type)
          }
        }
      } else if (Array.isArray(content)) {
        content.forEach((block, blockIndex) => {
          if (!isObject(block)) return
          if (typeof block.type === 'string') noteContentType(state, block.type)
          if (block.type !== 'tool_result') return
          const idRaw = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
          const idAlias = idRaw ? state.aliaser.tool(idRaw) : ''
          const text = scrubText(asText(block.content), state.aliaser)
          const isError = typeof block.is_error === 'boolean' ? block.is_error : null
          const exitCode = extractExitCode(text)
          const status = isError === true || (exitCode !== null && exitCode !== 0) ? 'error' : isError === false || exitCode === 0 ? 'ok' : 'unknown'
          const event = makeEvent(
            state,
            session.alias,
            turn,
            idAlias || null,
            'tool_result',
            'tool_result',
            status,
            `${session.raw}:${seq}:${blockIndex}:tool_result`,
            { ...(timestamp === null ? {} : { at: timestamp }) },
          )
          state.toolResults.push({
            seq,
            blockIndex,
            idRaw,
            idAlias,
            isError,
            exitCode,
            text,
            timestamp,
            toolName: null,
            eventId: event.event_id,
            use: null,
          })
          if (!idRaw) bumpGap(state, 'missing_tool_id', 'tool_result 缺少 tool_use_id，无法配对')
        })
      }
      return
    }
  }

  if (type === 'system') {
    const subtype = typeof record.subtype === 'string' ? record.subtype : ''
    const isError = /error/i.test(subtype) || record.level === 'error'
    makeEvent(state, session.alias, turn, null, 'system', isError ? 'system_error' : 'system', isError ? 'error' : 'ok', `${session.raw}:${seq}:-1:system`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }
  if (type === 'attachment') {
    state.attachments += 1
    bumpGap(state, 'attachment_not_interpreted', '附件只记事件计数，不解释载荷')
    makeEvent(state, session.alias, turn, null, 'attachment', 'attachment', 'ok', `${session.raw}:${seq}:-1:attachment`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }
  if (CLAUDE_CONTROL.has(type)) {
    const action = type === 'file-history-snapshot' ? 'snapshot' : type
    makeEvent(state, session.alias, turn, null, 'control', action, 'ok', `${session.raw}:${seq}:-1:control`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }

  state.unknownEventTypes += 1
  bumpGap(state, 'unmapped_event_type', '存在未映射的事件类型，按 unknown 计数')
  makeEvent(state, session.alias, turn, null, 'unknown', 'unmapped', 'unknown', `${session.raw}:${seq}:-1:unknown`, {
    ...(timestamp === null ? {} : { at: timestamp }),
  })
}

function processCodexRecord(
  state: BuildState,
  record: Record<string, unknown>,
  seq: number,
  session: SessionState,
  turn: number,
): void {
  const timestamp = recordTimestamp(record, state, seq)
  const payload = record.payload
  const lineType = normalizeToken(record.type)
  if (record.type === 'session_meta') {
    if (isObject(payload)) {
      noteVersion(state, payload.cli_version)
      const metaStamp = validTimestamp(payload.timestamp)
      makeEvent(state, session.alias, turn, null, 'session', 'start', 'ok', `${session.raw}:${seq}:-1:session`, {
        ...(timestamp === null && metaStamp === null ? {} : { at: timestamp ?? (metaStamp as string) }),
      })
    } else {
      state.unknownEventTypes += 1
      bumpGap(state, 'unmapped_event_type', 'session_meta 缺少 payload，按 unknown 计数')
      makeEvent(state, session.alias, turn, null, 'unknown', 'unmapped', 'unknown', `${session.raw}:${seq}:-1:unknown`)
    }
    return
  }
  if (record.type === 'turn_context') {
    makeEvent(state, session.alias, turn, null, 'control', 'turn-context', 'ok', `${session.raw}:${seq}:-1:control`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }
  if (!isObject(payload)) {
    state.unknownEventTypes += 1
    bumpGap(state, 'unmapped_event_type', '记录缺少 payload 对象，按 unknown 计数')
    makeEvent(state, session.alias, turn, null, 'unknown', 'unmapped', 'unknown', `${session.raw}:${seq}:-1:unknown`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }

  const payloadType = typeof payload.type === 'string' ? payload.type : ''
  if (record.type === 'event_msg') {
    const action = payloadType === 'token_count' ? 'token-count' : 'event-msg'
    makeEvent(state, session.alias, turn, null, 'control', action, 'ok', `${session.raw}:${seq}:-1:control`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }
  if (payloadType === 'message') {
    const role = payload.role
    const content = payload.content
    if (typeof content === 'string') noteContentType(state, 'text')
    if (Array.isArray(content)) {
      for (const block of content) {
        if (isObject(block) && typeof block.type === 'string') noteContentType(state, block.type)
      }
    }
    const action = role === 'user' ? 'prompt' : role === 'assistant' ? 'assistant' : 'message'
    makeEvent(state, session.alias, turn, null, 'session', action, 'ok', `${session.raw}:${seq}:-1:session`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }
  if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
    const idRaw = typeof payload.call_id === 'string' ? payload.call_id : ''
    const name = typeof payload.name === 'string' && payload.name ? payload.name : 'unknown'
    if (typeof payload.name !== 'string' || !payload.name) {
      state.missingToolNames += 1
      bumpGap(state, 'missing_tool_name', '工具调用缺少 name，按 unknown 计并降低工具域覆盖')
    }
    const idAlias = idRaw ? state.aliaser.tool(idRaw) : ''
    let input: Record<string, unknown> = {}
    if (isObject(payload.arguments)) input = payload.arguments
    else if (typeof payload.arguments === 'string') {
      try {
        const parsed = JSON.parse(payload.arguments) as unknown
        if (isObject(parsed)) input = parsed
      } catch {
        input = {}
      }
    }
    if (payloadType === 'custom_tool_call' && typeof payload.input === 'string') {
      input = { ...input, input: payload.input }
    }
    const patchText =
      typeof payload.input === 'string'
        ? payload.input
        : typeof payload.arguments === 'string'
          ? payload.arguments
          : null
    const operations = name === 'apply_patch' ? patchOperations(patchText) : []
    let fileRaw = filePathOf(input)
    if (fileRaw === null && operations.length > 0) fileRaw = operations[0].path
    const fileAlias = fileRaw === null ? null : state.aliaser.file(fileRaw)
    const action = codexAction(name)
    const event = makeEvent(
      state,
      session.alias,
      turn,
      idAlias || null,
      'tool_call',
      action,
      'unknown',
      `${session.raw}:${seq}:0:tool_call`,
      {
        ...(timestamp === null ? {} : { at: timestamp }),
        ...(TOOL_NAME.test(name) ? { toolName: name } : {}),
        ...(fileAlias === null ? {} : { fileAlias }),
      },
    )
    operations.forEach((operation, index) => {
      makeEvent(
        state,
        session.alias,
        turn,
        idAlias || null,
        'file_change',
        operation.kind,
        'unknown',
        `${session.raw}:${seq}:${index + 1}:file_change`,
        {
          ...(timestamp === null ? {} : { at: timestamp }),
          fileAlias: state.aliaser.file(operation.path),
        },
      )
      state.fileChanges += 1
    })
    if (!TOOL_NAME.test(name)) bumpGap(state, 'invalid_tool_name', '工具名不符合时间线工具名字符集，时间线未输出该名字')
    if (!idRaw) bumpGap(state, 'missing_tool_id', '工具调用缺少 call_id，无法配对与挂节点')
    const command =
      typeof input.command === 'string'
        ? input.command
        : typeof input.cmd === 'string'
          ? input.cmd
          : typeof payload.input === 'string' && name === 'apply_patch'
            ? ''
            : null
    state.toolUses.push({
      seq,
      blockIndex: 0,
      idRaw,
      idAlias,
      name,
      action,
      input,
      fileRaw,
      fileAlias,
      command,
      timestamp,
      tokens: tokenUsage(isObject(payload.usage) ? payload.usage : null),
      version: typeof record.version === 'string' ? record.version : null,
      sessionRaw: session.raw,
      eventId: event.event_id,
      result: null,
    })
    if (operations.length === 0 && (action === 'edit' || action === 'write')) state.fileChanges += 1
    if (command !== null && TEST_COMMAND.test(command)) state.testRuns += 1
    return
  }
  if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
    const idRaw = typeof payload.call_id === 'string' ? payload.call_id : ''
    const idAlias = idRaw ? state.aliaser.tool(idRaw) : ''
    const text = scrubText(
      typeof payload.output === 'string' ? payload.output : payload.output === undefined ? '' : JSON.stringify(payload.output),
      state.aliaser,
    )
    const exitCode = extractExitCode(text)
    const status = exitCode === 0 ? 'ok' : exitCode !== null ? 'error' : 'unknown'
    const event = makeEvent(
      state,
      session.alias,
      turn,
      idAlias || null,
      'tool_result',
      'tool_result',
      status,
      `${session.raw}:${seq}:0:tool_result`,
      { ...(timestamp === null ? {} : { at: timestamp }) },
    )
    state.toolResults.push({
      seq,
      blockIndex: 0,
      idRaw,
      idAlias,
      isError: exitCode === null ? null : exitCode !== 0,
      exitCode,
      text,
      timestamp,
      toolName: null,
      eventId: event.event_id,
      use: null,
    })
    if (!idRaw) bumpGap(state, 'missing_tool_id', '工具结果缺少 call_id，无法配对')
    return
  }
  if (payloadType === 'item_completed' && isObject(payload.item) && payload.item.type === 'FileChange') {
    const changes = isObject(payload.item.changes) ? payload.item.changes : {}
    const paths = Object.keys(changes).sort()
    if (paths.length === 0) {
      bumpGap(state, 'unknown_content_block', 'FileChange 没有可解析的路径')
      return
    }
    paths.forEach((path, index) => {
      const alias = state.aliaser.file(path)
      makeEvent(state, session.alias, turn, null, 'file_change', 'update', 'ok', `${session.raw}:${seq}:${index}:file_change`, {
        ...(timestamp === null ? {} : { at: timestamp }),
        fileAlias: alias,
      })
      state.fileChanges += 1
    })
    return
  }
  if (payloadType === 'reasoning') {
    makeEvent(state, session.alias, turn, null, 'control', 'reasoning', 'ok', `${session.raw}:${seq}:-1:control`, {
      ...(timestamp === null ? {} : { at: timestamp }),
    })
    return
  }

  state.unknownEventTypes += 1
  bumpGap(state, 'unmapped_event_type', '存在未映射的载荷类型，按 unknown 计数')
  makeEvent(state, session.alias, turn, null, 'unknown', 'unmapped', 'unknown', `${session.raw}:${seq}:-1:unknown`, {
    ...(timestamp === null ? {} : { at: timestamp }),
  })
}

/**
 * 可完整折叠的流水线运行数：按 `runId` 分组，必须有 `run-start` 与 `run-end`。
 * 缺任一端的运行不可判定完成状态，因此不计入可判运行数（域降 `partial`）。
 */
function pipelineRunsFoldable(records: readonly PipelineRunRecord[]): number {
  const started = new Set<string>()
  const ended = new Set<string>()
  for (const record of records) {
    const runId = typeof record.data.runId === 'string' ? record.data.runId : ''
    if (!runId) continue
    if (record.type === 'pipeline-run/run-start') started.add(runId)
    if (record.type === 'pipeline-run/run-end') ended.add(runId)
  }
  let count = 0
  for (const runId of started) if (ended.has(runId)) count += 1
  return count
}

/**
 * 采集会话写入集合（`multi-agent` 域取证输入）。
 *
 * 只取**已核对**的写入事实：路径必须能解析；区间取不到就记 `null`，
 * 不编造行号。Claude 侧：`Edit`/`MultiEdit`/`Write` 的 `tool_use` 输入 +
 * `toolUseResult.structuredPatch`；Codex 侧：`apply_patch` 的 V4A 指令行。
 */
function collectWrites(
  state: BuildState,
  record: Record<string, unknown>,
  harness: Harness,
  seq: number,
  session: SessionState,
  turn: number,
): void {
  const push = (fileRaw: string, kind: SessionWrite['kind'], ranges: SessionWrite['ranges']): void => {
    state.writes.push({
      session: session.alias,
      workspace: session.workspace,
      file_alias: state.aliaser.file(fileRaw),
      kind,
      ranges,
    })
  }
  void seq
  void turn

  if (harness === 'claude') {
    const message = record.message
    if (!isObject(message) || message.role !== 'assistant') return
    const content = message.content
    if (!Array.isArray(content)) return
    const resultRanges = rangesFromStructuredPatch(record.toolUseResult)
    for (const block of content) {
      if (!isObject(block) || block.type !== 'tool_use') continue
      const name = typeof block.name === 'string' ? block.name : ''
      if (name !== 'Edit' && name !== 'MultiEdit' && name !== 'Write') continue
      const input = isObject(block.input) ? block.input : {}
      const fileRaw = filePathOf(input)
      if (fileRaw === null) continue
      if (name === 'Write') {
        push(fileRaw, 'write', rangesFromContent(input.content))
        continue
      }
      if (name === 'MultiEdit') {
        const edits = Array.isArray(input.edits) ? input.edits : []
        const ranges: Array<readonly [number, number]> = []
        for (const edit of edits) {
          if (isObject(edit)) ranges.push(...(rangesFromDiff(edit.old_string) ?? []))
        }
        push(fileRaw, 'edit', ranges.length > 0 ? ranges : resultRanges)
        continue
      }
      const fromPatch = resultRanges
      const fallback = rangesFromDiff(typeof input.new_string === 'string' ? input.new_string : null)
      push(fileRaw, 'edit', fromPatch ?? fallback)
    }
    return
  }

  const payload = record.payload
  if (!isObject(payload)) return
  const payloadType = typeof payload.type === 'string' ? payload.type : ''
  if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
    const name = typeof payload.name === 'string' ? payload.name : ''
    if (name !== 'apply_patch') return
    const patchText =
      typeof payload.input === 'string'
        ? payload.input
        : typeof payload.arguments === 'string'
          ? payload.arguments
          : null
    const operations = patchOperations(patchText)
    const ranges = patchOperationRanges(patchText)
    operations.forEach((operation, index) => {
      push(operation.path, operation.kind, ranges === null ? null : [ranges[index]])
    })
    return
  }
  if (payloadType === 'item_completed' && isObject(payload.item) && payload.item.type === 'FileChange') {
    const changes = isObject(payload.item.changes) ? payload.item.changes : {}
    for (const path of Object.keys(changes).sort()) {
      const detail = changes[path]
      const diff = isObject(detail)
        ? (detail.unified_diff ?? detail.unifiedDiff ?? detail.diff)
        : undefined
      push(path, 'update', rangesFromDiff(diff))
    }
  }
}

/**
 * 采集流水线事件。只有记录类型命中 `PIPELINE_EVENT_TYPES` 才收；
 * 声明是流水线事件但 `data` 不可核对 → 记解析缺口，不进证据。
 */
function collectPipeline(
  state: BuildState,
  record: Record<string, unknown>,
  session: SessionState,
  seq: number,
): void {
  const found = pipelineRecordOf(record)
  if (found === null) return
  if ('rejected' in found) {
    state.pipelineRejected += 1
    bumpGap(state, 'pipeline_event_unparsed', '流水线事件缺可核对的 data 对象，未计入证据')
    return
  }
  const action = found.type.slice('pipeline-run/'.length)
  const turn = state.turnCounts.get(session.raw) ?? session.turn
  const event = makeEvent(
    state,
    session.alias,
    turn,
    null,
    'pipeline_run',
    action,
    found.type === 'pipeline-run/run-end'
      ? found.data.stopReason === 'error'
        ? 'error'
        : 'ok'
      : 'ok',
    `${session.raw}:${seq}:-1:pipeline_run`,
  )
  state.pipelineRuns.push({
    session: session.alias,
    type: found.type,
    data: found.data,
    source_seq: seq,
    event_id: event.event_id,
  })
}

function pairTools(state: BuildState): number {
  const pending = new Map<string, ToolUseFact>()
  for (const use of state.toolUses) {
    if (use.idAlias && !pending.has(use.idAlias)) pending.set(use.idAlias, use)
  }
  let pairs = 0
  for (const result of state.toolResults) {
    if (!result.idAlias) continue
    const use = pending.get(result.idAlias)
    if (use === undefined || use.result !== null) continue
    use.result = result
    result.use = use
    pairs += 1
    const callEvent = state.timelineById.get(use.eventId)
    const resultEvent = state.timelineById.get(result.eventId)
    if (callEvent !== undefined && resultEvent !== undefined) {
      callEvent.status = result.isError === true || (result.exitCode !== null && result.exitCode !== 0) ? 'error' : result.isError === false || result.exitCode === 0 ? 'ok' : 'unknown'
      callEvent.refs = [result.eventId]
      resultEvent.refs = [use.eventId]
      resultEvent.tool_name = TOOL_NAME.test(use.name) ? use.name : undefined
    }
  }
  // 孤立结果没有对应 tool_use：节点不给工具名（不编造工具节点）。
  for (const result of state.toolResults) {
    if (result.use !== null || !result.idAlias) continue
    const event = state.timelineById.get(result.eventId)
    if (event !== undefined) (event.node as { tool: string | null }).tool = null
  }
  return pairs
}

function buildOpslens(state: BuildState): OpslensPayload {
  const source: 'claude_code' | 'codex' = state.harness === 'claude' ? 'claude_code' : 'codex'
  const fallbackVersion = [...state.versions].sort()[0] ?? ''
  const events: OpslensEvent[] = []
  for (const use of state.toolUses) {
    if (!use.idAlias) continue
    const result = use.result
    const status: 'ok' | 'error' | 'unknown' =
      result === null
        ? 'unknown'
        : result.isError === true || (result.exitCode !== null && result.exitCode !== 0)
          ? 'error'
          : result.isError === false || result.exitCode === 0
            ? 'ok'
            : 'unknown'
    events.push({
      source,
      source_version: use.version ?? fallbackVersion,
      session_id: state.aliaser.session(use.sessionRaw),
      seq: use.seq,
      timestamp: use.timestamp ?? '',
      server: 'local',
      tool: use.name,
      call_id: use.idAlias,
      status,
      error_text: status === 'error' ? result?.text.slice(0, 500) ?? '' : '',
      tokens: use.tokens,
      duration_ms: null,
      turn_tokens_attributed: use.tokens !== null,
      notes: [],
    })
  }
  return { schema: 'opslens.events/1', count: events.length, events }
}

function buildTimelineParseErrors(state: BuildState, badSeqs: readonly number[]): void {
  const sessionAlias = state.sessionKeys.size === 0 ? state.aliaser.session('__unknown__') : state.aliaser.session([...state.sessionKeys].sort()[0])
  for (const seq of badSeqs) {
    makeEvent(state, sessionAlias, 0, null, 'unknown', 'parse_error', 'error', `parse-error:${seq}`)
  }
}

interface PreparedInput {
  readonly bytes: Uint8Array
  readonly sha256: string
  readonly lines: readonly ParsedLine[]
  readonly harness: Harness
  readonly firstAt: string | null
}

function firstTimestampOf(lines: readonly ParsedLine[]): string | null {
  let first: string | null = null
  for (const line of lines) {
    if (line.record === null) continue
    const direct = validTimestamp(line.record.timestamp)
    const meta =
      line.record.type === 'session_meta' && isObject(line.record.payload)
        ? validTimestamp(line.record.payload.timestamp)
        : null
    const candidate = direct ?? meta
    if (candidate !== null && (first === null || candidate < first)) first = candidate
  }
  return first
}

function prepareInput(bytes: Uint8Array): PreparedInput {
  const lines = parseLines(bytes)
  return {
    bytes,
    sha256: sha256Hex(bytes),
    lines,
    harness: detectHarness(lines),
    firstAt: firstTimestampOf(lines),
  }
}

/**
 * 多输入 canonical 顺序：会话起始时间升序，其次源 sha256 升序；无时间戳的输入排在最后。
 * 同一组输入无论命令行顺序如何，合并结果一致；重复 sha 直接拒绝，避免重复计数。
 */
export function orderInputs(raw: readonly Uint8Array[]): readonly PreparedInput[] {
  if (raw.length === 0) throw new R2InputError('至少需要一个 --input')
  const parsed = raw.map(prepareInput)
  const harness = parsed[0].harness
  if (parsed.some((input) => input.harness !== harness)) {
    throw new R2InputError('多份输入的 harness 不一致，拒绝混读')
  }
  const seen = new Set<string>()
  for (const input of parsed) {
    if (seen.has(input.sha256)) throw new R2InputError('多份输入重复（sha256 相同），拒绝重复计数')
    seen.add(input.sha256)
  }
  return [...parsed].sort((a, b) => {
    const left = a.firstAt ?? '\uffff'
    const right = b.firstAt ?? '\uffff'
    if (left !== right) return left < right ? -1 : 1
    if (a.sha256 !== b.sha256) return a.sha256 < b.sha256 ? -1 : 1
    return 0
  })
}

/** 已排序输入的聚合来源：字节求和，sha256 取按序拼接字节流的摘要。 */
export function aggregateSource(inputs: readonly PreparedInput[]): {
  bytes: number
  sha256: string
  inputs: Array<{ bytes: number; sha256: string }>
} {
  const total = inputs.reduce((sum, input) => sum + input.bytes.length, 0)
  const joined = Buffer.concat(inputs.map((input) => Buffer.from(input.bytes)))
  return {
    bytes: total,
    sha256: sha256Hex(joined),
    inputs: inputs.map((input) => ({ bytes: input.bytes.length, sha256: input.sha256 })),
  }
}

export function sourceSeqOf(event: TimelineEvent): number | null {
  const found = (event as unknown as { __seq?: number }).__seq
  return typeof found === 'number' ? found : null
}

export function ingestInputs(
  raw: readonly Uint8Array[],
  caseId: string,
  synthetic: boolean,
  aliaser: Aliaser,
): IngestResult {
  if (!isValidCaseId(caseId)) {
    throw new R2ContractError('case_id 非法或为 Windows 保留名')
  }
  const inputs = orderInputs(raw)
  const harness = inputs[0].harness
  const gaps = gapBook()
  const state: BuildState = {
    harness,
    aliaser,
    gaps,
    byType: {},
    contentTypes: {},
    versions: new Set<string>(),
    topKeys: new Set<string>(),
    envelope: new Set<string>(),
    sessionKeys: new Set<string>(),
    turnCounts: new Map<string, number>(),
    timeline: [],
    timelineById: new Map<string, TimelineEvent>(),
    toolUses: [],
    toolResults: [],
    fileChanges: 0,
    testRuns: 0,
    pipelineRuns: [],
    pipelineRejected: 0,
    writes: [],
    rawTimestamps: [],
    missingTimestamps: 0,
    unknownEventTypes: 0,
    unknownBlocks: 0,
    attachments: 0,
    apiErrors: 0,
    unknownSessionRecords: 0,
    missingToolNames: 0,
  }

  const sessions = new Map<string, SessionState>()
  const records: Record<string, unknown>[] = []
  const badSeqs: number[] = []
  const inputsMeta: Array<{ bytes: number; sha256: string; sessions: number; turns: number }> = []
  let turns = 0
  let seqOffset = 0

  for (const input of inputs) {
    let currentClaude = '__unknown__'
    const codexMeta = { current: '__unknown__' }
    const fileSessions = new Set<string>()
    let fileTurns = 0
    for (const line of input.lines) {
      const seq = seqOffset + line.seq
      if (line.record === null) {
        records.push({})
        if (line.status === 'bad') {
          badSeqs.push(seq)
          bumpGap(state, 'bad_line', '存在无法解析为 JSON 对象的行；原文不回显')
        }
        continue
      }
      const record = line.record
      const rawSession = sessionKeyOf(record, harness, currentClaude, codexMeta)
      if (rawSession === '__unknown__') state.unknownSessionRecords += 1
      if (harness === 'claude') currentClaude = rawSession
      fileSessions.add(rawSession)
      let session = sessions.get(rawSession)
      if (session === undefined) {
        session = { raw: rawSession, alias: aliaser.session(rawSession), turn: 0, workspace: null }
        sessions.set(rawSession, session)
        state.sessionKeys.add(rawSession)
      }
      // 工作区取首次出现的 cwd 原文；同会话后续行不改（避免同一会话被算成多工作区）。
      if (session.workspace === null) {
        const rawWorkspace = workspaceOf(record, harness)
        if (rawWorkspace !== null) session.workspace = aliaser.file(rawWorkspace)
      }
      const isPrompt = harness === 'claude' ? isClaudePrompt(record) : isCodexPrompt(record)
      if (isPrompt) {
        session.turn += 1
        turns += 1
        fileTurns += 1
        state.turnCounts.set(rawSession, session.turn)
      }
      const turn = session.turn

      for (const key of Object.keys(record)) state.topKeys.add(key)
      for (const token of envelopeTokens(record)) state.envelope.add(token)
      increment(state.byType, normalizeToken(record.type))
      records.push(transformRecord(record, aliaser, harness))

      // 流水线事件走独立投影，不进工具/会话处理分支（否则会被算成未知事件，
      // 把工具域降级，也会让普通工具路径误判为流水线）。
      const pipelineRecord = pipelineRecordOf(record)
      if (pipelineRecord !== null) {
        collectPipeline(state, record, session, seq)
        continue
      }

      if (harness === 'claude') processClaudeRecord(state, record, seq, session, turn)
      else processCodexRecord(state, record, seq, session, turn)
      collectWrites(state, record, harness, seq, session, turn)
    }
    inputsMeta.push({
      bytes: input.bytes.length,
      sha256: input.sha256,
      sessions: fileSessions.size,
      turns: fileTurns,
    })
    seqOffset += input.lines.length
  }

  // 先构造按行号的 tool_result 名称映射（Codex 的结果行可能没有名字，按 call_id 反查）。
  const nameById = new Map<string, string>()
  for (const use of state.toolUses) {
    if (use.idAlias) nameById.set(use.idAlias, use.name)
  }
  for (const result of state.toolResults) {
    if (result.idAlias && nameById.has(result.idAlias)) {
      result.toolName = nameById.get(result.idAlias) ?? null
    }
  }

  const pairs = pairTools(state)
  buildTimelineParseErrors(state, badSeqs)
  const opslens = buildOpslens(state)

  const allLines = inputs.flatMap((input) => input.lines)
  const badCount = allLines.filter((line) => line.status === 'bad').length
  const blankCount = allLines.filter((line) => line.status === 'blank').length
  const parsedCount = allLines.filter((line) => line.status === 'parsed').length
  if (state.unknownEventTypes > 0) {
    // 计数在 process 阶段已按次 bump；这里不再重复。
  }
  if (state.unknownBlocks > 0) {
    // 同上。
  }
  if (state.attachments === 0) {
    // 不放空 gap。
  }
  if (state.toolUses.length === 0 && state.toolResults.length === 0) {
    bumpGap(state, 'no_tool_events', '导出没有任何 tool_use/tool_result；工具相关域不可判')
  } else {
    if (state.fileChanges === 0) bumpGap(state, 'no_file_changes', '有工具事件但没有文件写类调用')
    if (state.testRuns === 0) bumpGap(state, 'no_test_runs', '有工具事件但没有测试命令')
  }
  if (state.versions.size === 0) bumpGap(state, 'no_harness_version', '导出内没有可识别的 harness 版本')
  if (state.unknownSessionRecords > 0) {
    bumpGap(state, 'missing_session_id', '存在没有 session id 的记录，按单一未知会话归类', state.unknownSessionRecords)
  }
  if (state.toolUses.length - pairs > 0) {
    bumpGap(state, 'unpaired_tool_use', '存在未配对的工具调用（use - pair = unpaired）', state.toolUses.length - pairs)
  }
  const orphans = state.toolResults.filter((result) => result.use === null).length
  if (orphans > 0) bumpGap(state, 'orphan_tool_result', '存在没有对应 tool_use 的工具结果', orphans)

  const sessionsCount = state.sessionKeys.size
  const hasTools = state.toolUses.length > 0 || state.toolResults.length > 0
  const badLines = badCount > 0
  const conversationStatus: 'complete' | 'partial' =
    parsedCount > 0 && !badLines && state.unknownSessionRecords === 0 ? 'complete' : 'partial'
  let toolStatus: 'complete' | 'partial' | 'not_applicable'
  if (!hasTools) toolStatus = 'not_applicable'
  else if (
    badLines ||
    state.unknownEventTypes > 0 ||
    state.unknownBlocks > 0 ||
    state.missingToolNames > 0 ||
    state.unknownSessionRecords > 0 ||
    state.toolUses.length - pairs > 0 ||
    orphans > 0
  ) {
    toolStatus = 'partial'
  } else toolStatus = 'complete'
  const fileStatus: 'complete' | 'partial' | 'not_applicable' = hasTools ? toolStatus : 'not_applicable'
  const testStatus: 'complete' | 'partial' | 'not_applicable' = hasTools ? toolStatus : 'not_applicable'
  // pipeline-runs：无任何 pipeline 事件 → not_applicable（导出没有该事件类）；
  // 有事件但缺 run-start/run-end 或存在不可核对事件 → partial；可完整折叠 → complete。
  const pipelineStatus: 'complete' | 'partial' | 'not_applicable' =
    state.pipelineRuns.length === 0 && state.pipelineRejected === 0
      ? 'not_applicable'
      : state.pipelineRejected > 0 || pipelineRunsFoldable(state.pipelineRuns) === 0
        ? 'partial'
        : 'complete'
  // multi-agent：≥2 个可区分 agent/session、工具域 complete、且每个会话都有可解析
  // 工作区才算 complete（R2.0 门槛口径）。注意：域 complete 不等于冲突可判——
  // 两个会话若在同一工作区，`agent-conflict` 仍按「无跨工作区场景」判 not_checked。
  const workspaceResolved = [...sessions.values()].every((session) => session.workspace !== null)
  const multiStatus: 'complete' | 'partial' | 'not_applicable' =
    sessionsCount < 2
      ? 'not_applicable'
      : !hasTools || toolStatus !== 'complete' || !workspaceResolved
        ? 'partial'
        : 'complete'
  const domains = [
    { id: 'conversation', status: conversationStatus, observed: parsedCount },
    { id: 'tool-events', status: toolStatus, observed: state.toolUses.length + state.toolResults.length },
    { id: 'file-changes', status: fileStatus, observed: state.fileChanges },
    { id: 'test-runs', status: testStatus, observed: state.testRuns },
    { id: 'pipeline-runs', status: pipelineStatus, observed: state.pipelineRuns.length },
    { id: 'multi-agent', status: multiStatus, observed: sessionsCount },
  ] as const
  const coverageStatus: 'complete' | 'partial' = domains.every((domain) => domain.status === 'complete') ? 'complete' : 'partial'
  const timeRange =
    state.rawTimestamps.length === 0
      ? null
      : {
          start: [...state.rawTimestamps].sort()[0],
          end: [...state.rawTimestamps].sort().at(-1) as string,
        }

  const harnessVersions = [...state.versions].sort()
  const fingerprintFacts = {
    harness,
    event_types: Object.keys(sortedObject(state.byType)),
    content_block_types: Object.keys(sortedObject(state.contentTypes)),
    top_level_keys: [...state.topKeys].sort(),
    versions: harnessVersions,
    message_envelope: [...state.envelope].sort(),
  }
  const gapsList = gaps.finish()
  const turnsBySession: Record<string, number> = {}
  for (const session of sessions.values()) {
    turnsBySession[session.alias] = state.turnCounts.get(session.raw) ?? 0
  }
  const sortedTurnsBySession: Record<string, number> = {}
  for (const key of Object.keys(turnsBySession).sort()) sortedTurnsBySession[key] = turnsBySession[key]

  const aggregate = aggregateSource(inputs)
  const withoutIntegrity = {
    schema: 'traceproof.r2.manifest/1' as const,
    case_id: caseId,
    synthetic,
    source: {
      kind: 'session-export' as const,
      harness,
      harness_versions: harnessVersions,
      format: 'jsonl' as const,
      bytes: aggregate.bytes,
      sha256: aggregate.sha256,
      read_only: true as const,
      unchanged_after_read: true as const,
      inputs: aggregate.inputs.map((input, index) => ({
        bytes: input.bytes,
        sha256: input.sha256,
        sessions: inputsMeta[index].sessions,
        turns: inputsMeta[index].turns,
      })),
    },
    reader: {
      id: harness === 'claude' ? ('claude-jsonl' as const) : ('codex-jsonl' as const),
      version: 'r2.1',
      projections: ['timeline', 'records', 'opslens-events'] as const,
    },
    events: {
      lines_total: allLines.length,
      lines_parsed: parsedCount,
      lines_blank: blankCount,
      lines_bad: badCount,
      by_type: sortedObject(state.byType),
      content_block_types: sortedObject(state.contentTypes),
      tool_use_blocks: state.toolUses.length,
      tool_result_blocks: state.toolResults.length,
      tool_pairs: pairs,
      tool_unpaired: state.toolUses.length - pairs,
      sessions: sessionsCount,
      turns,
      time_range: timeRange,
    },
    format_fingerprint: {
      algorithm: 'traceproof.fingerprint/1' as const,
      value: `sha256:${sha256Hex(canonicalJSON(fingerprintFacts))}`,
    },
    coverage: { status: coverageStatus, domains },
    gaps: gapsList,
  }
  const manifest: Manifest = {
    ...withoutIntegrity,
    integrity: { digest: contentDigest(withoutIntegrity) },
  }

  let rawValues = collectRawValues(allLines, harness)
  rawValues = [...new Set(rawValues)].sort()

  return {
    harness,
    manifest,
    records,
    timeline: state.timeline,
    opslens,
    pipeline: state.pipelineRuns,
    write_sets: [...sessions.values()]
      .sort((a, b) => a.alias.localeCompare(b.alias))
      .map((session) => ({
        session: session.alias,
        workspace: session.workspace,
        writes: state.writes.filter((write) => write.session === session.alias),
      })),
    raw_values: rawValues,
    stats: {
      sessions: sessionsCount,
      turns,
      turns_by_session: sortedTurnsBySession,
      tool_uses: state.toolUses.length,
      tool_results: state.toolResults.length,
      tool_pairs: pairs,
      tool_unpaired: state.toolUses.length - pairs,
      file_changes: state.fileChanges,
      test_runs: state.testRuns,
      pipeline_runs: state.pipelineRuns.length,
      parsed: parsedCount,
      blank: blankCount,
      bad: badCount,
    },
  }
}

export function ingestBytes(
  bytes: Uint8Array,
  caseId: string,
  synthetic: boolean,
  aliaser: Aliaser,
): IngestResult {
  return ingestInputs([bytes], caseId, synthetic, aliaser)
}

export function readInputStable(path: string): { bytes: Buffer; sha256: string; bytesCount: number } {
  try {
    const before = statSync(path)
    if (!before.isFile()) throw new R2InputError('--input 必须是文件')
    const first = readFileSync(path)
    const second = readFileSync(path)
    const after = statSync(path)
    if (
      first.length !== second.length ||
      sha256Hex(first) !== sha256Hex(second) ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      throw new R2InputError('输入在读取期间发生变化，拒绝入账')
    }
    return { bytes: first, sha256: sha256Hex(first), bytesCount: first.length }
  } catch (error) {
    if (error instanceof R2InputError) throw error
    throw new R2InputError('无法读取输入文件（路径不回显）')
  }
}

export function readInputsStable(paths: readonly string[]): Buffer[] {
  if (paths.length === 0) throw new R2InputError('至少需要一个 --input')
  return paths.map((path) => readInputStable(path).bytes)
}

export function ingestFiles(
  paths: readonly string[],
  caseId: string,
  synthetic: boolean,
  aliaser: Aliaser,
): IngestResult {
  return ingestInputs(readInputsStable(paths), caseId, synthetic, aliaser)
}

export function ingestFile(path: string, caseId: string, synthetic: boolean, aliaser: Aliaser): IngestResult {
  return ingestFiles([path], caseId, synthetic, aliaser)
}

export function scanManifest(manifest: Manifest, rawValues: readonly string[]): LeakScan {
  return scanLeaks(JSON.stringify(manifest), rawValues)
}