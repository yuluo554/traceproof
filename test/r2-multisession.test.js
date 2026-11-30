/**
 * R2.2b · 多会话输入、跨会话排序与 bundle source_seq 测试。
 *
 * 锁：多份 Codex 导出合并后 sessions/turns 如实、canonical 顺序与参数顺序无关、
 * 聚合 sha/字节可复算、重复/混 harness 被拒、Update 指令在 bundle 里可按
 * alias+seq+kind 定位、多输入 full_recompute verify 一致。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { contentDigest, omitKey, prettyJSON, sha256Hex } from '../lib/traceproof/r2/canon.js'
import { Aliaser, scanLeaks } from '../lib/traceproof/r2/ids.js'
import { validateClaims } from '../lib/traceproof/r2/claims.js'
import { ingestInputs } from '../lib/traceproof/r2/ingest.js'
import { validateManifest } from '../lib/traceproof/r2/manifest.js'
import { buildReport } from '../lib/traceproof/r2/prove.js'
import { buildBundle } from '../lib/traceproof/r2/bundle.js'
import { verifyBundleFile } from '../lib/traceproof/r2/verify.js'
import { loadBuiltin } from '../lib/traceproof/verbs/index.js'
import {
  ALIAS_KEY,
  ROOT,
  captureMain,
  lines,
  readJson,
  rehashClaims,
  tempDir,
  writeJson,
  writeText,
} from '../test-support/r2-helpers.mjs'

const CASE_ID = 'tp-r2-multisession-0001'

await loadBuiltin()

function codexFile(sessionId, startIso, toolCount, promptCount) {
  const records = [
    {
      type: 'session_meta',
      timestamp: startIso,
      payload: { id: sessionId, cli_version: '0.142.5', timestamp: startIso, cwd: 'workspace/demo' },
    },
  ]
  let minute = 1
  const stamp = () => {
    const base = new Date(startIso)
    base.setUTCMinutes(base.getUTCMinutes() + minute)
    minute += 1
    return base.toISOString()
  }
  for (let i = 0; i < promptCount; i += 1) {
    records.push({
      type: 'response_item',
      timestamp: stamp(),
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `prompt ${i + 1}` }] },
    })
  }
  for (let i = 0; i < toolCount; i += 1) {
    records.push({
      type: 'response_item',
      timestamp: stamp(),
      payload: { type: 'function_call', name: 'exec_command', call_id: `${sessionId}-call-${i}`, arguments: '{"command":"echo ok"}' },
    })
    records.push({
      type: 'response_item',
      timestamp: stamp(),
      payload: { type: 'function_call_output', call_id: `${sessionId}-call-${i}`, output: 'ok\nExit code: 0' },
    })
  }
  return Buffer.from(lines(...records))
}

function multiClaims(overrides = {}) {
  const required = [
    { verb: 'rework-evidence', check: 'rework' },
    { verb: 'session-replay', check: 'episode' },
    { verb: 'tool-ops-attribution', check: 'totals' },
    { verb: 'agent-conflict', check: 'conflict' },
    { verb: 'pipeline-run', check: 'run' },
  ]
  const rework =
    overrides.rework ?? {
      claim_id: 'ms-no-add',
      verb: 'rework-evidence',
      check: 'rework',
      required: true,
      assertion_kind: 'absence',
      assertion: '没有新增文件（合成多会话样本）',
      expect: { file_adds: 0 },
      evidence_expected: { domain: 'file-changes', kind: 'scope', min_nodes: 0 },
    }
  return rehashClaims({
    schema: 'traceproof.r2.claims/1',
    case_id: CASE_ID,
    synthetic: true,
    coverage_policy: { version: 'r2.0', required_checks: required },
    claims: [
      rework,
      {
        claim_id: 'ms-episode',
        verb: 'session-replay',
        check: 'episode',
        required: true,
        assertion_kind: 'presence',
        assertion: '合成样本的 episode 计数（不要求测试运行）',
        expect: { episodes_min: 0 },
        evidence_expected: { domain: 'test-runs', kind: 'node', min_nodes: 1 },
      },
      {
        claim_id: 'ms-totals',
        verb: 'tool-ops-attribution',
        check: 'totals',
        required: true,
        assertion_kind: 'presence',
        assertion: '合成样本的工具总量',
        expect: { tool_calls_min: 0 },
        evidence_expected: { domain: 'tool-events', kind: 'node', min_nodes: 1 },
      },
      {
        claim_id: 'ms-conflict',
        verb: 'agent-conflict',
        check: 'conflict',
        required: true,
        assertion_kind: 'absence',
        assertion: '合成多会话样本没有跨工作区冲突主张可判',
        expect: { conflict: 'none' },
        evidence_expected: { domain: 'multi-agent', kind: 'scope', min_nodes: 0 },
      },
      {
        claim_id: 'ms-pipeline',
        verb: 'pipeline-run',
        check: 'run',
        required: true,
        assertion_kind: 'state',
        assertion: '合成样本没有 pipeline 事件',
        expect: { run: 'completed' },
        evidence_expected: { domain: 'pipeline-runs', kind: 'node', min_nodes: 1 },
      },
    ],
  })
}

function buildFor(inputs, claims) {
  const ingest = ingestInputs(inputs, claims.case_id, claims.synthetic, new Aliaser(ALIAS_KEY))
  const report = buildReport(ingest, claims)
  return { ingest, report, bundle: buildBundle({ report, manifest: ingest.manifest, ingest }, claims) }
}

test('multi: 两份 Codex 导出合并后 sessions/turns 与 source.inputs 如实', () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 2, 2)
  const fileB = codexFile('sess-ms-b', '2026-02-01T00:00:00.000Z', 1, 1)
  const ingest = ingestInputs([fileA, fileB], CASE_ID, true, new Aliaser(ALIAS_KEY))
  const manifest = ingest.manifest

  assert.equal(manifest.events.sessions, 2)
  assert.equal(manifest.events.turns, 3)
  assert.equal(manifest.events.tool_use_blocks, 3)
  assert.equal(manifest.source.inputs.length, 2)
  assert.deepEqual(
    manifest.source.inputs.map((input) => [input.sessions, input.turns]),
    [
      [1, 2],
      [1, 1],
    ],
  )
  const order = manifest.source.inputs.map((input) => input.sha256)
  assert.deepEqual(order, [sha256Hex(fileA), sha256Hex(fileB)])
  assert.equal(manifest.source.bytes, fileA.length + fileB.length)
  assert.equal(manifest.source.sha256, sha256Hex(Buffer.concat([fileA, fileB])))

  const multi = manifest.coverage.domains.find((domain) => domain.id === 'multi-agent')
  assert.equal(multi.status, 'complete')
  assert.equal(multi.observed, 2)

  const sessions = new Set(ingest.timeline.map((event) => event.node.session))
  assert.equal(sessions.size, 2)
  assert.deepEqual(validateManifest(manifest).issues, [])
})

test('multi: 输入参数顺序反转，manifest 与 bundle 字节一致', () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 2, 2)
  const fileB = codexFile('sess-ms-b', '2026-02-01T00:00:00.000Z', 1, 1)
  const claims = multiClaims()
  const forward = buildFor([fileA, fileB], claims)
  const backward = buildFor([fileB, fileA], claims)

  assert.equal(prettyJSON(forward.ingest.manifest), prettyJSON(backward.ingest.manifest))
  assert.equal(prettyJSON(forward.bundle), prettyJSON(backward.bundle))
  assert.equal(forward.bundle.digest, backward.bundle.digest)
  assert.equal(forward.ingest.timeline.length, backward.ingest.timeline.length)
})

test('multi: 重复输入与混 harness 被拒绝', () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 1, 1)
  assert.throws(
    () => ingestInputs([fileA, fileA], CASE_ID, true, new Aliaser(ALIAS_KEY)),
    /重复/,
  )
  const claude = Buffer.from(
    lines({ type: 'user', sessionId: 'sess-claude-x', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi' } }),
  )
  assert.throws(
    () => ingestInputs([fileA, claude], CASE_ID, true, new Aliaser(ALIAS_KEY)),
    /harness/,
  )
})

test('multi: bundle 事件带 source_seq，Update 指令可按 alias+seq+kind 定位', () => {
  const patch = ['*** Begin Patch', '*** Update File: workspace/demo/src/alpha.ts', '*** End Patch'].join('\n')
  const content = Buffer.from(
    lines(
      {
        type: 'session_meta',
        timestamp: '2026-03-01T00:00:00.000Z',
        payload: { id: 'sess-ms-patch', cli_version: '0.142.5', timestamp: '2026-03-01T00:00:00.000Z', cwd: 'workspace/demo' },
      },
      {
        type: 'response_item',
        timestamp: '2026-03-01T00:01:00.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch it' }] },
      },
      {
        type: 'response_item',
        timestamp: '2026-03-01T00:02:00.000Z',
        payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call-ms-patch', input: patch },
      },
      {
        type: 'response_item',
        timestamp: '2026-03-01T00:03:00.000Z',
        payload: { type: 'custom_tool_call_output', call_id: 'call-ms-patch', output: 'Success' },
      },
    ),
  )
  const aliaser = new Aliaser(ALIAS_KEY)
  const fileAlias = aliaser.file('workspace/demo/src/alpha.ts')
  const claims = multiClaims({
    rework: {
      claim_id: 'ms-update-detected',
      verb: 'rework-evidence',
      check: 'rework',
      required: true,
      assertion_kind: 'absence',
      assertion: '没有更新文件（应被 Update 指令推翻）',
      expect: { file_updates: 0 },
      evidence_expected: { domain: 'file-changes', kind: 'scope', min_nodes: 0 },
    },
  })
  const { ingest, bundle } = buildFor([content], claims)

  const update = bundle.timeline.events.find((event) => event.kind === 'file_change' && event.action === 'update')
  assert.ok(update, 'bundle 时间线应检出 update 文件变更')
  assert.equal(update.file_alias, fileAlias)
  assert.equal(update.source_seq, 3)
  const seqs = ingest.timeline
    .filter((event) => event.kind === 'file_change')
    .map((event) => event.__seq)
  assert.deepEqual(seqs, [3])

  const row = bundle.claims_matrix.find((item) => item.claim_id === 'ms-update-detected')
  assert.equal(row.status, 'refuted')
  assert.deepEqual(row.evidence_ref, { kind: 'node', event_id: update.event_id })
  assert.ok(row.summary.includes(fileAlias))
  assert.ok(row.summary.includes('第 3 行 update'))
  assert.equal(JSON.stringify(bundle).includes('alpha.ts'), false)
})

test('multi: inputs 轮次和与 events.turns 不符被 manifest 校验拒绝', () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 1, 2)
  const ingest = ingestInputs([fileA], CASE_ID, true, new Aliaser(ALIAS_KEY))
  const tampered = JSON.parse(JSON.stringify(ingest.manifest))
  tampered.source.inputs[0].turns += 1
  tampered.integrity = { digest: contentDigest(omitKey(tampered, 'integrity')) }
  const issues = validateManifest(tampered).issues
  assert.ok(issues.some((issue) => issue.includes('轮次和')))
})

test('multi: 多输入 verify 走 full_recompute 且 result=match', () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 2, 2)
  const fileB = codexFile('sess-ms-b', '2026-02-01T00:00:00.000Z', 1, 1)
  const claims = multiClaims()
  const { ingest, bundle } = buildFor([fileA, fileB], claims)

  const dir = tempDir('r2-multisession-')
  const dataDir = join(dir, 'raw')
  const outDir = join(dir, 'verify')
  const bundleDir = join(dir, 'bundle')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })
  mkdirSync(bundleDir, { recursive: true })
  writeText(join(dataDir, 'a.jsonl'), fileA)
  writeText(join(dataDir, 'b.jsonl'), fileB)
  writeJson(join(bundleDir, `${CASE_ID}.bundle.json`), bundle)
  writeJson(join(dir, `${CASE_ID}.claims.json`), claims)
  writeJson(join(dir, `${CASE_ID}.manifest.json`), ingest.manifest)

  const result = verifyBundleFile(join(bundleDir, `${CASE_ID}.bundle.json`), outDir, {
    inputPaths: [join(dataDir, 'b.jsonl'), join(dataDir, 'a.jsonl')],
    claimsPath: join(dir, `${CASE_ID}.claims.json`),
    manifestPath: join(dir, `${CASE_ID}.manifest.json`),
  })
  assert.equal(result.report.scope, 'full_recompute')
  assert.equal(result.report.recompute.full_recompute, true)
  assert.equal(result.report.integrity.status, 'ok')
  assert.equal(result.report.semantics.status, 'ok')
  assert.equal(result.report.result, 'match')
  assert.equal(result.report.recompute.trusted_bundle_results, false)
  assert.equal(result.report.exit_code, 1)
})

test('multi: CLI 重复 --input 与顺序无关（manifest 字节一致）', async () => {
  const fileA = codexFile('sess-ms-a', '2026-01-01T00:00:00.000Z', 2, 2)
  const fileB = codexFile('sess-ms-b', '2026-02-01T00:00:00.000Z', 1, 1)
  const dir = tempDir('r2-multisession-cli-')
  const a = join(dir, 'a.jsonl')
  const b = join(dir, 'b.jsonl')
  writeText(a, fileA)
  writeText(b, fileB)
  const out1 = join(dir, 'out1')
  const out2 = join(dir, 'out2')
  const base = ['case', 'ingest', '--case-id', CASE_ID, '--synthetic', '--alias-key', ALIAS_KEY]
  const first = await captureMain([...base, '--input', a, '--input', b, '--out', out1])
  const second = await captureMain([...base, '--input', b, '--input', a, '--out', out2])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(second.code, 0, second.stderr)
  const manifest1 = readJson(join(out1, `${CASE_ID}.manifest.json`))
  const manifest2 = readJson(join(out2, `${CASE_ID}.manifest.json`))
  assert.deepEqual(manifest1, manifest2)
  assert.equal(manifest1.source.inputs.length, 2)
  assert.equal(manifest1.events.sessions, 2)
  assert.equal(manifest1.events.turns, 3)
})

test('multi: 入仓的真实 claims（B/C）5/5 必需覆盖且 synthetic=false', () => {
  for (const name of ['claims.codex-real-b.json', 'claims.codex-real-c.json']) {
    const claims = readJson(join(ROOT, 'samples', 'r2-real', name))
    const checked = validateClaims(claims)
    assert.equal(checked.synthetic, false, name)
    assert.equal(checked.coverage_policy.required_checks.length, 5, name)
    const requiredPairs = new Set(checked.claims.filter((claim) => claim.required).map((claim) => `${claim.verb}/${claim.check}`))
    for (const pair of checked.coverage_policy.required_checks) {
      assert.ok(requiredPairs.has(`${pair.verb}/${pair.check}`), `${name} 缺少 required=true：${pair.verb}/${pair.check}`)
    }
    assert.equal(scanLeaks(JSON.stringify(checked)).findings, 0, `${name} 含敏感类别`)
  }
  const c = readJson(join(ROOT, 'samples', 'r2-real', 'claims.codex-real-c.json'))
  const update = c.claims.find((claim) => claim.claim_id === 'codex-real-c-update-detected')
  assert.ok(update, 'C 样例必须登记 Update 检出主张')
  assert.deepEqual(update.expect, { file_updates: 0 })
})