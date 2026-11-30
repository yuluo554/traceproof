/**
 * R2.1a · case prove 测试。
 *
 * 锁：三 verb 同源运行、四态不混用（claim/refuted/inconclusive/not_checked）、
 * refuted 指向真实节点或完整覆盖窗口、节点不足降级、claims schema/digest/
 * 必需 5 对/重复 ID/CON/expect 体检、synthetic 一致、输出目录与 manifest 不混用、
 * 同 key 字节确定与不同 key 结论一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { contentDigest, omitKey } from '../lib/traceproof/r2/canon.js'
import { Aliaser, scanLeaks } from '../lib/traceproof/r2/ids.js'
import { ingestBytes } from '../lib/traceproof/r2/ingest.js'
import { validateClaims } from '../lib/traceproof/r2/claims.js'
import { buildReport } from '../lib/traceproof/r2/prove.js'
import { validateNamed } from '../lib/traceproof/r2/schema.js'
import {
  ALIAS_KEY,
  CLAIMS_JSON,
  SAMPLE_CASE_ID,
  SAMPLE_JSONL,
  captureMain,
  lines,
  rehashClaims,
  runtimeSensitiveSampleText,
  sampleBytes,
  sampleClaims,
  sensitiveValues,
  tempDir,
  writeJson,
  writeText,
  readOnlySessionLines,
} from '../test-support/r2-helpers.mjs'

async function prove(input, claims, out, { synthetic = true, key = ALIAS_KEY, json = true } = {}) {
  const args = ['case', 'prove', '--input', input, '--claims', claims, '--out', out, '--alias-key', key]
  if (synthetic) args.push('--synthetic')
  if (json) args.push('--json')
  return captureMain(args)
}

function parseReport(stdout) {
  return JSON.parse(stdout)
}

test('prove: 合成样本五 verb 运行，四态计数与退出码闭合', async () => {
  const dir = tempDir('r2-prove-')
  const out = join(dir, 'out')
  const { code, stdout, stderr } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 1, stderr)
  const report = parseReport(stdout)
  assert.equal(report.case_id, SAMPLE_CASE_ID)
  assert.equal(report.synthetic, true)
  assert.deepEqual(report.verbs_run, [
    'rework-evidence',
    'session-replay',
    'tool-ops-attribution',
    'agent-conflict',
    'pipeline-run',
  ])
  assert.deepEqual(
    report.claims_matrix.map((row) => row.claim_id),
    sampleClaims().claims.map((claim) => claim.claim_id),
  )
  assert.deepEqual(
    report.claims_matrix.map((row) => row.status),
    ['refuted', 'claim', 'claim', 'not_checked', 'not_checked'],
  )
  assert.deepEqual(report.verdict_counts, { claim: 2, refuted: 1, inconclusive: 0, not_checked: 2 })
  assert.equal(report.exit_code, 1)
  for (const row of report.claims_matrix) {
    if (row.status === 'claim' || row.status === 'refuted') {
      assert.ok(row.evidence_ref, `${row.claim_id} 缺 evidence_ref`)
    }
    if (row.status === 'inconclusive' || row.status === 'not_checked') {
      assert.ok(row.missing.length > 0, `${row.claim_id} 缺 missing[]`)
    }
  }
})

test('prove: 故意“没有返工”被 refuted，节点是真实编辑事件', async () => {
  const dir = tempDir('r2-prove-ref-')
  const out = join(dir, 'out')
  const { code, stdout } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 1)
  const report = parseReport(stdout)
  const row = report.claims_matrix.find((item) => item.claim_id === 'synthetic-no-rework')
  assert.equal(row.status, 'refuted')
  assert.equal(row.evidence_ref.kind, 'node')
  const ingest = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  const event = ingest.timeline.find((item) => item.event_id === row.evidence_ref.event_id)
  assert.ok(event, 'refuted 节点不在时间线中')
  assert.equal(event.kind, 'tool_call')
  assert.equal(event.action, 'edit')
  assert.equal(event.__seq, 10)
})

test('prove: 修复转绿主张指向 episode 的真实编辑节点', async () => {
  const dir = tempDir('r2-prove-ep-')
  const out = join(dir, 'out')
  const { stdout } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  const report = parseReport(stdout)
  const row = report.claims_matrix.find((item) => item.claim_id === 'synthetic-fixed-and-green')
  assert.equal(row.status, 'claim')
  const ingest = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  const event = ingest.timeline.find((item) => item.event_id === row.evidence_ref.event_id)
  assert.ok(event)
  assert.equal(event.kind, 'tool_call')
  assert.equal(event.action, 'edit')
  assert.equal(event.__seq, 4)
})

test('prove: 工具失败已处理主张指向失败后的成功节点', async () => {
  const dir = tempDir('r2-prove-tool-')
  const out = join(dir, 'out')
  const { stdout } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  const report = parseReport(stdout)
  const row = report.claims_matrix.find((item) => item.claim_id === 'synthetic-failure-handled')
  assert.equal(row.status, 'claim')
  const ingest = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  const event = ingest.timeline.find((item) => item.event_id === row.evidence_ref.event_id)
  assert.ok(event)
  assert.equal(event.kind, 'tool_call')
  assert.equal(event.action, 'exec')
  assert.equal(event.status, 'ok')
  assert.equal(event.__seq, 12)
})

test('prove: 未运行的两个 verb 是 not_checked，missing 明确', async () => {
  const dir = tempDir('r2-prove-nc-')
  const out = join(dir, 'out')
  const { stdout } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  const report = parseReport(stdout)
  const conflict = report.claims_matrix.find((item) => item.claim_id === 'synthetic-no-conflict')
  assert.equal(conflict.status, 'not_checked')
  assert.deepEqual(conflict.missing, ['multi-agent-export'])
  const pipeline = report.claims_matrix.find((item) => item.claim_id === 'synthetic-pipeline-green')
  assert.equal(pipeline.status, 'not_checked')
  assert.deepEqual(pipeline.missing, ['pipeline-events'])
})

test('prove: 落盘只允许 manifest，不写契约外文件', async () => {
  const dir = tempDir('r2-prove-out-')
  const out = join(dir, 'out')
  const { code } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 1)
  assert.deepEqual(readdirSync(out).sort(), ['.staging', `${SAMPLE_CASE_ID}.manifest.json`])
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
  const manifest = JSON.parse(readFileSync(join(out, `${SAMPLE_CASE_ID}.manifest.json`), 'utf8'))
  assert.equal(manifest.integrity.digest, contentDigest(omitKey(manifest, 'integrity')))
})

test('prove: 同输入同 alias-key 两次输出字节一致', async () => {
  const first = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-d1-'), 'out'))
  const second = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-d2-'), 'out'))
  assert.equal(first.code, second.code)
  assert.equal(first.stdout, second.stdout)
})

test('prove: 不同 alias-key 结论一致、证据别名不同', async () => {
  const first = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-k1-'), 'out'), { key: 'key-one' })
  const second = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-k2-'), 'out'), { key: 'key-two' })
  const a = parseReport(first.stdout)
  const b = parseReport(second.stdout)
  assert.deepEqual(
    a.claims_matrix.map((row) => row.status),
    b.claims_matrix.map((row) => row.status),
  )
  assert.notEqual(
    a.claims_matrix[0].evidence_ref.event_id,
    b.claims_matrix[0].evidence_ref.event_id,
  )
  assert.equal(JSON.stringify(a).includes('key-one'), false)
  assert.equal(JSON.stringify(a).includes('key-two'), false)
})

test('prove: 无工具事件 -> 三个 core 主张 inconclusive + coverage missing', async () => {
  const dir = tempDir('r2-prove-plain-')
  const input = join(dir, 'plain.jsonl')
  writeText(
    input,
    `${JSON.stringify({
      type: 'user',
      uuid: '11111111-2222-4333-8444-555555555555',
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      timestamp: '2026-11-29T00:00:01.000Z',
      version: '2.1.280',
      message: { role: 'user', content: 'hello' },
    })}\n${JSON.stringify({
      type: 'assistant',
      uuid: '22222222-3333-4444-8555-666666666666',
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      timestamp: '2026-11-29T00:00:02.000Z',
      version: '2.1.280',
      message: { role: 'assistant', content: 'hi' },
    })}\n`,
  )
  const claims = join(dir, 'claims.json')
  writeJson(claims, rehashClaims(sampleClaims()))
  const { code, stdout } = await prove(input, claims, join(dir, 'out'))
  assert.equal(code, 1)
  const report = parseReport(stdout)
  const byId = Object.fromEntries(report.claims_matrix.map((row) => [row.claim_id, row]))
  assert.equal(byId['synthetic-no-rework'].status, 'inconclusive')
  assert.deepEqual(byId['synthetic-no-rework'].missing, ['file-changes-coverage'])
  assert.equal(byId['synthetic-fixed-and-green'].status, 'inconclusive')
  assert.deepEqual(byId['synthetic-fixed-and-green'].missing, ['test-runs-coverage'])
  assert.equal(byId['synthetic-failure-handled'].status, 'inconclusive')
  assert.deepEqual(byId['synthetic-failure-handled'].missing, ['tool-events-coverage'])
  assert.deepEqual(report.verdict_counts, { claim: 0, refuted: 0, inconclusive: 3, not_checked: 2 })
})

test('prove: 只读会话的缺席型 claim 用 scope，presence 用节点或 scope', async () => {
  const dir = tempDir('r2-prove-read-')
  const input = join(dir, 'read.jsonl')
  writeText(input, readOnlySessionLines())
  const claims = join(dir, 'claims.json')
  writeJson(claims, rehashClaims(sampleClaims()))
  const out = join(dir, 'out')
  const { code, stdout, stderr } = await prove(input, claims, out)
  assert.equal(code, 1, stderr)
  const report = parseReport(stdout)
  const byId = Object.fromEntries(report.claims_matrix.map((row) => [row.claim_id, row]))
  assert.equal(byId['synthetic-no-rework'].status, 'claim')
  assert.equal(byId['synthetic-no-rework'].evidence_ref.kind, 'scope')
  assert.equal(byId['synthetic-no-rework'].evidence_ref.turn_from, 0)
  assert.equal(byId['synthetic-no-rework'].evidence_ref.turn_to, 1)
  assert.equal(byId['synthetic-fixed-and-green'].status, 'refuted')
  assert.equal(byId['synthetic-fixed-and-green'].evidence_ref.kind, 'scope')
  assert.equal(byId['synthetic-failure-handled'].status, 'refuted')
  assert.equal(byId['synthetic-failure-handled'].evidence_ref.kind, 'node')
})

test('prove: claims 缺必需 5 对 -> 3', async () => {
  const dir = tempDir('r2-prove-miss-')
  const claims = sampleClaims()
  claims.coverage_policy.required_checks = claims.coverage_policy.required_checks.filter(
    (item) => item.verb !== 'agent-conflict',
  )
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /required_checks/)
})

test('prove: 必需对没有 required=true 主张 -> 3', async () => {
  const dir = tempDir('r2-prove-req-')
  const claims = sampleClaims()
  claims.claims.find((item) => item.claim_id === 'synthetic-no-conflict').required = false
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /必需主张覆盖缺失/)
})

test('prove: claim_id 重复 -> 3', async () => {
  const dir = tempDir('r2-prove-dup-')
  const claims = sampleClaims()
  claims.claims.push(claims.claims[0])
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /claim_id 重复/)
})

test('prove: claims digest 不符 -> 3', async () => {
  const dir = tempDir('r2-prove-dig-')
  const claims = sampleClaims()
  claims.digest = `sha256:${'0'.repeat(64)}`
  const path = join(dir, 'claims.json')
  writeJson(path, claims)
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /digest/)
})

test('prove: expect 键本阶段不可判定 -> 3', async () => {
  const dir = tempDir('r2-prove-exp-')
  const claims = sampleClaims()
  claims.claims[0].expect.unknown_key = 1
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /expect 键/)
})

test('prove: 证据域与 verb 不对应 -> 3', async () => {
  const dir = tempDir('r2-prove-dom-')
  const claims = sampleClaims()
  claims.claims[0].evidence_expected.domain = 'tool-events'
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /证据域/)
})

test('prove: synthetic 不一致 -> 3', async () => {
  const dir = tempDir('r2-prove-syn-')
  const { code, stderr } = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(dir, 'out'), { synthetic: false })
  assert.equal(code, 3)
  assert.match(stderr, /synthetic 不一致/)
})

test('prove: claims case_id CON -> 3', async () => {
  const dir = tempDir('r2-prove-con-')
  const claims = sampleClaims()
  claims.case_id = 'CON'
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /case_id|保留/)
})

test('prove: claim 缺 verb -> 3（schema 先拒）', async () => {
  const dir = tempDir('r2-prove-verb-')
  const claims = sampleClaims()
  delete claims.claims[0].verb
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove(SAMPLE_JSONL, path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /verb/)
})

test('prove: 输出目录已有不同输入的 manifest -> 3，不覆盖', async () => {
  const dir = tempDir('r2-prove-mix-')
  const out = join(dir, 'out')
  const ingest = await captureMain([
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
  assert.equal(ingest.code, 0)
  const before = readFileSync(join(out, `${SAMPLE_CASE_ID}.manifest.json`), 'utf8')
  const input = join(dir, 'read.jsonl')
  writeText(input, readOnlySessionLines())
  const { code, stderr } = await prove(input, CLAIMS_JSON, out)
  assert.equal(code, 3)
  assert.match(stderr, /manifest 与本次输入不一致/)
  assert.equal(readFileSync(join(out, `${SAMPLE_CASE_ID}.manifest.json`), 'utf8'), before)
})

test('prove: 输出目录含契约外后缀 -> 3', async () => {
  const dir = tempDir('r2-prove-evil-')
  const out = join(dir, 'out')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'evil.txt'), 'x', 'utf8')
  const { code, stderr } = await prove(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 3)
  assert.match(stderr, /契约外条目/)
})

test('prove: 输入或 claims 缺失 -> 2', async () => {
  const dir = tempDir('r2-prove-missing-')
  const missingInput = await prove(join(dir, 'nope.jsonl'), CLAIMS_JSON, join(dir, 'out1'))
  assert.equal(missingInput.code, 2)
  const missingClaims = await prove(SAMPLE_JSONL, join(dir, 'nope.json'), join(dir, 'out2'))
  assert.equal(missingClaims.code, 2)
})

test('prove: --json 输出不含运行时拼出的合成敏感原值', async () => {
  const dir = tempDir('r2-prove-leak-')
  const input = join(dir, 'sensitive.jsonl')
  const text = runtimeSensitiveSampleText()
  writeText(input, text)
  const { stdout } = await prove(input, CLAIMS_JSON, join(dir, 'out'))
  const { email, absPath, posixPath, secret } = sensitiveValues()
  for (const raw of [
    email,
    absPath,
    posixPath,
    secret,
    'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    'toolu_01FakeEditR2a',
  ]) {
    assert.equal(stdout.includes(raw), false, raw)
  }
  const ingest = ingestBytes(Buffer.from(text), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.equal(scanLeaks(stdout, ingest.raw_values).findings, 0)
})

test('prove: 人工错误 claim（no-rework）在不同 key 下都 refuted 到同一逻辑位置', async () => {
  const first = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-log1-'), 'out'), { key: 'a' })
  const second = await prove(SAMPLE_JSONL, CLAIMS_JSON, join(tempDir('r2-prove-log2-'), 'out'), { key: 'b' })
  const a = parseReport(first.stdout).claims_matrix[0]
  const b = parseReport(second.stdout).claims_matrix[0]
  assert.equal(a.status, 'refuted')
  assert.equal(b.status, 'refuted')
  assert.notEqual(a.evidence_ref.event_id, b.evidence_ref.event_id)
  assert.equal(a.summary.replace(/fi-[0-9a-f]{12}/, 'fi-<alias>'), b.summary.replace(/fi-[0-9a-f]{12}/, 'fi-<alias>'))
})

test('prove: claims.example.json 通过 schema 与 digest 校验', () => {
  const claims = sampleClaims()
  assert.deepEqual(validateNamed('claims', claims), [])
  const checked = validateClaims(claims)
  assert.equal(checked.case_id, SAMPLE_CASE_ID)
  assert.equal(checked.claims.length, 5)
})

test('prove: Codex apply_patch 删除事件可定位；无测试运行不硬判 claim', () => {
  const caseId = 'tp-r2-codex-patch'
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
      payload: {
        type: 'custom_tool_call',
        name: 'apply_patch',
        call_id: 'call-patch-1',
        input: '*** Begin Patch\n*** Update File: workspace/demo/src/alpha.ts\n*** Delete File: workspace/demo/src/beta.ts\n*** Add File: workspace/demo/src/gamma.ts\n*** End Patch',
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-29T00:00:04.000Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call-patch-1', output: 'Success' },
    },
  )
  const ingest = ingestBytes(Buffer.from(content), caseId, true, new Aliaser(ALIAS_KEY))
  const claims = sampleClaims()
  claims.case_id = caseId
  claims.claims[0] = {
    ...claims.claims[0],
    claim_id: 'synthetic-no-delete',
    assertion: '本会话没有删除任何文件',
    expect: { file_deletes: 0 },
  }
  claims.claims[1] = {
    ...claims.claims[1],
    expect: { episodes_min: 1, status: 'verified_by_run', test_runs_min: 1 },
  }
  const report = buildReport(ingest, validateClaims(rehashClaims(claims)))
  const byId = Object.fromEntries(report.claims_matrix.map((row) => [row.claim_id, row]))
  const deleted = byId['synthetic-no-delete']
  assert.equal(deleted.status, 'refuted')
  const event = ingest.timeline.find((item) => item.event_id === deleted.evidence_ref.event_id)
  assert.ok(event, '删除主张的 evidence_ref 不在时间线')
  assert.equal(event.kind, 'file_change')
  assert.equal(event.action, 'delete')
  assert.equal(event.__seq, 3)
  assert.match(event.file_alias, /^fi-/)
  assert.match(deleted.summary, /fi-[0-9a-f]{12} 第 3 行 delete/)
  const fixed = byId['synthetic-fixed-and-green']
  assert.equal(fixed.status, 'inconclusive')
  assert.deepEqual(fixed.missing, ['test-runs'])
})