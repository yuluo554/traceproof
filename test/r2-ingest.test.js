/**
 * R2.1a · case ingest 测试。
 *
 * 锁：真实 JSONL 容器解析、三投影同源、事件/工具配对/覆盖/指纹、manifest
 * schema+digest、只读前后 sha、脱敏负控与别名隔离、未知 harness/坏行/缺戳/
 * 无工具事件的缺口语义、输出目录白名单与 staging 发布。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { canonicalJSON, contentDigest, omitKey, prettyJSON, sha256Hex } from '../lib/traceproof/r2/canon.js'
import { Aliaser, isValidCaseId, scanLeaks } from '../lib/traceproof/r2/ids.js'
import { ingestBytes, ingestFile, readInputStable, scanManifest } from '../lib/traceproof/r2/ingest.js'
import { validateManifest } from '../lib/traceproof/r2/manifest.js'
import { validateNamed } from '../lib/traceproof/r2/schema.js'
import {
  ALIAS_KEY,
  SAMPLE_CASE_ID,
  SAMPLE_JSONL,
  captureMain,
  claudeBase,
  claudeToolResult,
  claudeToolUse,
  claudeUser,
  lines,
  runtimeSensitiveSampleText,
  sampleBytes,
  sensitiveValues,
  tempDir,
  writeJson,
  writeText,
} from '../test-support/r2-helpers.mjs'

function fresh(prefix = 'r2-ingest-') {
  return tempDir(prefix)
}

test('ingest: 合成 JSONL 容器生成 schema/digest 均合法的 manifest', () => {
  const result = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.deepEqual(validateNamed('trace-manifest', result.manifest), [])
  const checked = validateManifest(result.manifest)
  assert.deepEqual(checked.issues, [])
  assert.equal(result.manifest.integrity.digest, contentDigest(omitKey(result.manifest, 'integrity')))
  assert.equal(result.manifest.synthetic, true)
  assert.equal(result.manifest.source.read_only, true)
  assert.equal(result.manifest.source.unchanged_after_read, true)
})

test('ingest: 事件计数与工具配对账闭合', () => {
  const { manifest } = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.equal(manifest.events.lines_total, 14)
  assert.equal(manifest.events.lines_parsed, 14)
  assert.equal(manifest.events.lines_blank, 0)
  assert.equal(manifest.events.lines_bad, 0)
  assert.equal(manifest.events.tool_use_blocks, 6)
  assert.equal(manifest.events.tool_result_blocks, 6)
  assert.equal(manifest.events.tool_pairs, 6)
  assert.equal(manifest.events.tool_unpaired, 0)
  assert.equal(manifest.events.sessions, 1)
  assert.equal(manifest.events.turns, 1)
  assert.deepEqual(manifest.events.time_range, {
    start: '2026-11-29T00:00:01.000Z',
    end: '2026-11-29T00:00:14.000Z',
  })
})

test('ingest: by_type / content_block_types 计数与顺序确定', () => {
  const { manifest } = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.deepEqual(manifest.events.by_type, { assistant: 7, user: 7 })
  assert.deepEqual(manifest.events.content_block_types, { text: 3, 'tool-result': 6, 'tool-use': 6 })
  assert.deepEqual(Object.keys(manifest.events.by_type), ['assistant', 'user'])
})

test('ingest: 格式指纹只含结构名且与别名 key 无关', () => {
  const first = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser('key-a'))
  const second = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser('key-b'))
  assert.match(first.manifest.format_fingerprint.value, /^sha256:[0-9a-f]{64}$/)
  assert.equal(first.manifest.format_fingerprint.value, second.manifest.format_fingerprint.value)
  const facts = {
    harness: 'claude',
    event_types: ['assistant', 'user'],
    content_block_types: ['text', 'tool-result', 'tool-use'],
    top_level_keys: [
      'cwd',
      'isSidechain',
      'message',
      'parentUuid',
      'sessionId',
      'timestamp',
      'toolUseResult',
      'type',
      'uuid',
      'version',
    ],
    versions: ['2.1.280'],
    message_envelope: [
      'message.content:array',
      'message.content:string',
      'message.content[]:text',
      'message.content[]:tool-result',
      'message.content[]:tool-use',
      'message.model:string',
      'message.role:string',
      'message.usage:object',
      'toolUseResult:object',
    ],
  }
  assert.equal(first.manifest.format_fingerprint.value, contentDigest(facts))
  assert.equal(canonicalJSON(JSON.parse(canonicalJSON(facts))), canonicalJSON(facts))
})

test('ingest: 六域覆盖完整度如实（pipeline/multi-agent 不可用）', () => {
  const { manifest } = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.equal(manifest.coverage.status, 'partial')
  const domains = Object.fromEntries(manifest.coverage.domains.map((domain) => [domain.id, domain]))
  assert.deepEqual(Object.keys(domains), [
    'conversation',
    'tool-events',
    'file-changes',
    'test-runs',
    'pipeline-runs',
    'multi-agent',
  ])
  assert.equal(domains.conversation.status, 'complete')
  assert.equal(domains['tool-events'].status, 'complete')
  assert.equal(domains['file-changes'].status, 'complete')
  assert.equal(domains['test-runs'].status, 'complete')
  assert.equal(domains['pipeline-runs'].status, 'not_applicable')
  assert.equal(domains['multi-agent'].status, 'not_applicable')
  assert.equal(domains['multi-agent'].observed, 1)
})

test('ingest: 三投影来自同一份读取（timeline/records/opslens 对账）', () => {
  const result = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  const calls = result.timeline.filter((event) => event.kind === 'tool_call')
  const results = result.timeline.filter((event) => event.kind === 'tool_result')
  assert.equal(calls.length, 6)
  assert.equal(results.length, 6)
  assert.equal(result.records.length, 14)
  assert.equal(result.opslens.schema, 'opslens.events/1')
  assert.equal(result.opslens.count, 6)
  assert.deepEqual(
    result.opslens.events.map((event) => event.status),
    ['ok', 'ok', 'error', 'ok', 'ok', 'ok'],
  )
  assert.deepEqual(
    calls.map((event) => event.__seq),
    [2, 4, 6, 8, 10, 12],
  )
  assert.ok(calls.every((event) => event.node.tool !== null))
  assert.ok(calls.every((event) => event.event_id.startsWith('ev-')))
})

test('ingest: 输入只读，读取前后 sha/字节不变', () => {
  const before = readFileSync(SAMPLE_JSONL)
  const beforeSha = sha256Hex(before)
  const stable = readInputStable(SAMPLE_JSONL)
  const after = readFileSync(SAMPLE_JSONL)
  assert.equal(stable.bytes.length, before.length)
  assert.equal(stable.sha256, beforeSha)
  assert.equal(sha256Hex(after), beforeSha)
  assert.equal(statSync(SAMPLE_JSONL).size, before.length)
})

test('ingest: 运行时拼出的 email / 绝对路径 / 密钥原值在 manifest 与 timeline 中零出现', () => {
  const { email, absPath, posixPath, secret } = sensitiveValues()
  const content = lines(
    claudeBase({
      cwd: absPath,
      message: {
        role: 'user',
        content: `bug: contact ${email}; file ${absPath}; unix ${posixPath}; token ${secret}`,
      },
    }),
    claudeToolUse('Read', 'toolu_runtime_read', { file_path: `${absPath}/src/calc.ts` }, {
      uuid: '22222222-3333-4444-8555-666666666666',
    }),
    claudeToolResult('toolu_runtime_read', 'file content', false, {
      timestamp: '2026-11-29T00:00:03.000Z',
      uuid: '33333333-4444-4555-8666-777777777777',
    }),
  )
  const result = ingestBytes(Buffer.from(content), 'c-runtime-sensitive', true, new Aliaser(ALIAS_KEY))
  const output = `${JSON.stringify(result.manifest)}\n${JSON.stringify(result.timeline)}`
  for (const raw of [email, absPath, posixPath, secret]) {
    assert.equal(output.includes(raw), false, `原始值泄漏：${raw}`)
  }
  assert.deepEqual(scanManifest(result.manifest, result.raw_values).findings, 0)
  assert.deepEqual(scanLeaks(output, result.raw_values).findings, 0)
  const recordsText = JSON.stringify(result.records)
  for (const raw of [email, absPath, posixPath, secret]) {
    assert.equal(recordsText.includes(raw), false, `records 原始值泄漏：${raw}`)
  }
  assert.ok(recordsText.includes('em-'))
  assert.ok(recordsText.includes('fi-'))
  assert.ok(recordsText.includes('sc-'))
})

test('ingest: 同一 key 别名可对账；不同 key 跨包不可关联且 manifest 一致', () => {
  const bytes = sampleBytes()
  const first = ingestBytes(bytes, SAMPLE_CASE_ID, true, new Aliaser('shared-key'))
  const second = ingestBytes(bytes, SAMPLE_CASE_ID, true, new Aliaser('shared-key'))
  const third = ingestBytes(bytes, SAMPLE_CASE_ID, true, new Aliaser('other-key'))
  assert.deepEqual(
    first.timeline.map((event) => event.event_id),
    second.timeline.map((event) => event.event_id),
  )
  assert.notDeepEqual(
    first.timeline.map((event) => event.event_id),
    third.timeline.map((event) => event.event_id),
  )
  assert.notEqual(first.timeline[2].node.tool, third.timeline[2].node.tool)
  assert.deepEqual(first.manifest, third.manifest)
  assert.equal(JSON.stringify(first.manifest).includes('shared-key'), false)
  assert.equal(JSON.stringify(first.manifest).includes('other-key'), false)
})

test('ingest: CLI 走 staging 后发布，不残留暂存件', async () => {
  const dir = fresh()
  const out = join(dir, 'out')
  const { code, stdout } = await captureMain([
    'case',
    'ingest',
    '--input',
    SAMPLE_JSONL,
    '--case-id',
    SAMPLE_CASE_ID,
    '--out',
    out,
    '--synthetic',
    '--alias-key',
    ALIAS_KEY,
  ])
  assert.equal(code, 0)
  assert.match(stdout, /case ingest/)
  const files = readdirSync(out).sort()
  assert.deepEqual(files, ['.staging', `${SAMPLE_CASE_ID}.manifest.json`])
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
  const manifest = JSON.parse(readFileSync(join(out, `${SAMPLE_CASE_ID}.manifest.json`), 'utf8'))
  assert.deepEqual(validateManifest(manifest).issues, [])
})

test('ingest: 未知 harness -> 2，不落 manifest', async () => {
  const dir = fresh()
  const input = join(dir, 'unknown.jsonl')
  writeText(input, '{"foo":"bar"}\n')
  const out = join(dir, 'out')
  const { code, stderr } = await captureMain([
    'case',
    'ingest',
    '--input',
    input,
    '--case-id',
    'c-1',
    '--out',
    out,
    '--synthetic',
  ])
  assert.equal(code, 2)
  assert.match(stderr, /无法识别 harness/)
  assert.equal(readdirSync(dir).includes('out'), false)
})

test('ingest: 坏行/空行 -> bad_line 缺口与 conversation=partial', () => {
  const content = `${lines(
    claudeUser('hello'),
    claudeBase({
      type: 'assistant',
      uuid: '22222222-3333-4444-8555-666666666666',
      message: { role: 'assistant', content: 'hi' },
    }),
  )}not json\n\n`
  const result = ingestBytes(Buffer.from(content), 'c-bad', true, new Aliaser(ALIAS_KEY))
  assert.equal(result.manifest.events.lines_total, 4)
  assert.equal(result.manifest.events.lines_parsed, 2)
  assert.equal(result.manifest.events.lines_blank, 1)
  assert.equal(result.manifest.events.lines_bad, 1)
  const gapCodes = result.manifest.gaps.map((gap) => gap.code)
  assert.ok(gapCodes.includes('bad_line'))
  assert.ok(gapCodes.includes('no_tool_events'))
  const conversation = result.manifest.coverage.domains.find((domain) => domain.id === 'conversation')
  assert.equal(conversation.status, 'partial')
})

test('ingest: 缺 timestamp -> missing_timestamp 缺口，时间范围只覆盖有戳事件', () => {
  const content = lines(
    claudeUser('hello'),
    claudeBase({
      type: 'assistant',
      uuid: '22222222-3333-4444-8555-666666666666',
      timestamp: undefined,
      message: { role: 'assistant', content: 'hi' },
    }),
    claudeUser('again', { timestamp: '2026-11-29T00:00:03.000Z' }),
  )
  const result = ingestBytes(Buffer.from(content), 'c-ts', true, new Aliaser(ALIAS_KEY))
  assert.ok(result.manifest.gaps.some((gap) => gap.code === 'missing_timestamp'))
  assert.deepEqual(result.manifest.events.time_range, {
    start: '2026-11-29T00:00:01.000Z',
    end: '2026-11-29T00:00:03.000Z',
  })
})

test('ingest: 无工具事件 -> no_tool_events 且工具三域 not_applicable', () => {
  const result = ingestBytes(
    Buffer.from(
      lines(
        claudeUser('hello'),
        claudeBase({
          type: 'assistant',
          uuid: '22222222-3333-4444-8555-666666666666',
          message: { role: 'assistant', content: 'hi' },
        }),
      ),
    ),
    'c-empty',
    true,
    new Aliaser(ALIAS_KEY),
  )
  const codes = result.manifest.gaps.map((gap) => gap.code)
  assert.ok(codes.includes('no_tool_events'))
  const domains = Object.fromEntries(result.manifest.coverage.domains.map((domain) => [domain.id, domain.status]))
  assert.equal(domains['tool-events'], 'not_applicable')
  assert.equal(domains['file-changes'], 'not_applicable')
  assert.equal(domains['test-runs'], 'not_applicable')
  assert.equal(result.manifest.coverage.status, 'partial')
})

test('ingest: 未配对工具调用与孤立结果分别计入 gaps', () => {
  const content = lines(
    claudeUser('hello'),
    claudeToolUse('Bash', 'toolu_use_only', { command: 'echo hi' }),
    claudeToolResult('toolu_orphan', 'orphan', false),
  )
  const result = ingestBytes(Buffer.from(content), 'c-pair', true, new Aliaser(ALIAS_KEY))
  assert.equal(result.manifest.events.tool_use_blocks, 1)
  assert.equal(result.manifest.events.tool_result_blocks, 1)
  assert.equal(result.manifest.events.tool_pairs, 0)
  assert.equal(result.manifest.events.tool_unpaired, 1)
  const codes = result.manifest.gaps.map((gap) => gap.code)
  assert.ok(codes.includes('unpaired_tool_use'))
  assert.ok(codes.includes('orphan_tool_result'))
  const orphan = result.timeline.find((event) => event.kind === 'tool_result')
  assert.equal(orphan.node.tool, null)
  const toolEvents = result.manifest.coverage.domains.find((domain) => domain.id === 'tool-events')
  assert.equal(toolEvents.status, 'partial')
})

test('ingest: Codex JSONL 容器可识别并完成工具配对', () => {
  const content = lines(
    {
      type: 'session_meta',
      timestamp: '2026-11-29T00:00:01.000Z',
      payload: {
        id: 'sess-codex-1',
        cli_version: '0.50.0',
        timestamp: '2026-11-29T00:00:01.000Z',
        cwd: 'workspace/demo',
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:02.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:03.000Z',
      payload: { type: 'function_call', name: 'shell', call_id: 'call-1', arguments: '{"command":"npm test"}' },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:04.000Z',
      payload: { type: 'function_call_output', call_id: 'call-1', output: 'ok\nExit code: 0' },
    },
  )
  const result = ingestBytes(Buffer.from(content), 'c-codex', true, new Aliaser(ALIAS_KEY))
  assert.equal(result.harness, 'codex')
  assert.equal(result.manifest.source.harness, 'codex')
  assert.equal(result.manifest.reader.id, 'codex-jsonl')
  assert.equal(result.manifest.events.tool_use_blocks, 1)
  assert.equal(result.manifest.events.tool_pairs, 1)
  assert.equal(result.manifest.events.tool_unpaired, 0)
  assert.equal(result.opslens.events[0].status, 'ok')
  assert.equal(result.manifest.coverage.domains.find((domain) => domain.id === 'test-runs').observed, 1)
})

test('ingest: Codex apply_patch 检出 Add/Update/Delete 文件变更并别名化路径', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: workspace/demo/src/alpha.ts',
    '*** Delete File: workspace/demo/src/beta.ts',
    '*** Add File: workspace/demo/src/gamma.ts',
    '*** End Patch',
  ].join('\n')
  const content = lines(
    {
      type: 'session_meta',
      timestamp: '2026-11-29T00:00:01.000Z',
      payload: {
        id: 'sess-codex-patch',
        cli_version: '0.50.0',
        timestamp: '2026-11-29T00:00:01.000Z',
        cwd: 'workspace/demo',
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:02.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch demo' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:03.000Z',
      payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call-patch-1', input: patch },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:04.000Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call-patch-1', output: 'Success' },
    },
  )
  const aliaser = new Aliaser(ALIAS_KEY)
  const result = ingestBytes(Buffer.from(content), 'c-codex-patch', true, aliaser)
  const changes = result.timeline.filter((event) => event.kind === 'file_change')
  assert.deepEqual(
    changes.map((event) => event.action),
    ['update', 'delete', 'add'],
  )
  assert.deepEqual(
    changes.map((event) => event.__seq),
    [3, 3, 3],
  )
  const aliases = ['workspace/demo/src/alpha.ts', 'workspace/demo/src/beta.ts', 'workspace/demo/src/gamma.ts'].map(
    (path) => aliaser.file(path),
  )
  assert.deepEqual(
    changes.map((event) => event.file_alias),
    aliases,
  )
  assert.equal(result.stats.file_changes, 3)
  assert.equal(
    result.manifest.coverage.domains.find((domain) => domain.id === 'file-changes').observed,
    3,
  )
  const serialized = JSON.stringify({ timeline: result.timeline, manifest: result.manifest })
  for (const path of ['alpha.ts', 'beta.ts', 'gamma.ts']) {
    assert.equal(serialized.includes(path), false, `路径原值不应进入时间线/manifest：${path}`)
  }
  const patchRecord = result.records.find(
    (record) => record.payload?.type === 'custom_tool_call' && record.payload?.name === 'apply_patch',
  )
  assert.ok(patchRecord, 'records 投影应保留工具调用')
  const recordText = JSON.stringify(patchRecord)
  for (const path of ['alpha.ts', 'beta.ts', 'gamma.ts']) {
    assert.equal(recordText.includes(path), false, `records 投影里的路径应已别名化：${path}`)
  }
})

test('ingest: case_id 语法与 Windows 保留名（任意大小写/扩展名）', () => {
  for (const valid of ['CONTRACT-001', 'COM10', 'NULL_POINT', 'tp-r2-synthetic-0001']) {
    assert.equal(isValidCaseId(valid), true, valid)
  }
  for (const invalid of ['CON', 'con', 'PrN', 'aUx', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'CON.txt', 'LPT9.x']) {
    assert.equal(isValidCaseId(invalid), false, invalid)
  }
})

test('ingest: 输出目录含契约外后缀 -> 3 且不写 manifest', async () => {
  const dir = fresh()
  const out = join(dir, 'out')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'evil.txt'), 'x', 'utf8')
  const { code, stderr } = await captureMain([
    'case',
    'ingest',
    '--input',
    SAMPLE_JSONL,
    '--case-id',
    'c-out',
    '--out',
    out,
    '--synthetic',
  ])
  assert.equal(code, 3)
  assert.match(stderr, /契约外条目/)
  assert.deepEqual(readdirSync(out), ['evil.txt'])
})

test('ingest: manifest 序列化确定，同一输入两次字节一致', () => {
  const first = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser('same'))
  const second = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser('same'))
  assert.equal(prettyJSON(first.manifest), prettyJSON(second.manifest))
})

test('ingest: 暂存文件与最终文件同名（四类后缀规则）', async () => {
  const dir = fresh()
  const out = join(dir, 'out')
  const { code } = await captureMain([
    'case',
    'ingest',
    '--input',
    SAMPLE_JSONL,
    '--case-id',
    'c-stage',
    '--out',
    out,
    '--synthetic',
    '--alias-key',
    'k',
  ])
  assert.equal(code, 0)
  assert.ok(statSync(join(out, 'c-stage.manifest.json')).isFile())
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
  const manifest = JSON.parse(readFileSync(join(out, 'c-stage.manifest.json'), 'utf8'))
  assert.equal(manifest.integrity.digest, contentDigest(omitKey(manifest, 'integrity')))
})

test('ingest: 账号/邮箱字段按键名别名化，原值不进 records', () => {
  const { email, account } = sensitiveValues()
  const content = lines(
    claudeBase({
      account,
      email,
      message: { role: 'user', content: 'hello' },
    }),
  )
  const result = ingestBytes(Buffer.from(content), 'c-account', true, new Aliaser(ALIAS_KEY))
  const record = result.records[0]
  assert.match(String(record.account), /^ac-[0-9a-f]{12}$/)
  assert.match(String(record.email), /^em-[0-9a-f]{12}$/)
  assert.equal(JSON.stringify(record).includes(account), false)
  assert.equal(JSON.stringify(record).includes(email), false)
})

test('ingest: 泄漏扫描器对 email / 绝对路径 / sk- 形态有正检能力', () => {
  const { email, absPath, posixPath, secret } = sensitiveValues()
  const report = scanLeaks(`mail ${email} path ${absPath} unix ${posixPath} hidden ${secret}`)
  assert.ok(report.findings >= 4)
  assert.equal(report.categories.email, 1)
  assert.ok((report.categories.abs_path_win ?? 0) >= 1)
  assert.ok((report.categories.abs_path_posix ?? 0) >= 1)
  assert.equal(report.categories.secret_sk, 1)
  assert.equal(JSON.stringify(report).includes(email), false)
})

test('ingest: 入仓样例的运行时负控值不借由 records 进入任何输出对象', () => {
  const { email, absPath, secret } = sensitiveValues()
  const result = ingestBytes(
    Buffer.from(runtimeSensitiveSampleText()),
    SAMPLE_CASE_ID,
    true,
    new Aliaser(ALIAS_KEY),
  )
  const recordsText = JSON.stringify(result.records)
  for (const raw of [email, absPath, secret]) {
    assert.equal(recordsText.includes(raw), false, `records 原始值泄漏：${raw}`)
  }
  assert.ok(recordsText.includes('em-'))
  assert.ok(recordsText.includes('fi-'))
  assert.ok(recordsText.includes('sc-'))
})

test('ingest: --json 输出 manifest 本身且不含绝对路径', async () => {
  const dir = fresh()
  const out = join(dir, 'out')
  const { code, stdout } = await captureMain([
    'case',
    'ingest',
    '--input',
    SAMPLE_JSONL,
    '--case-id',
    SAMPLE_CASE_ID,
    '--out',
    out,
    '--synthetic',
    '--alias-key',
    'k',
    '--json',
  ])
  assert.equal(code, 0)
  const manifest = JSON.parse(stdout)
  assert.equal(manifest.schema, 'traceproof.r2.manifest/1')
  assert.equal(stdout.includes(dir), false)
  assert.equal(stdout.includes('C:\\Users'), false)
})