/**
 * R2.1b · bundle build / bundle verify 测试。
 *
 * 锁：
 *  - build 复用 prove 的同一读取/矩阵，只组装 + 校验 + staging 发布；
 *  - blocked 包如实 blocked/exit1，candidate 包 exit0（合成自检 3/5 claims）；
 *  - verify 的 integrity 与 semantics 分开、第一处分歧、无 raw 只能
 *    `bundle_integrity_only`、full_recompute 必须写明 organs；
 *  - 篡改（digest/timeline/matrix/claims/raw sha）→ mismatch/exit1；
 *  - verify 输出对象负控（trusted / 无 raw full_recompute / raw sha 不一致 /
 *    exit-result 矛盾）→ 校验拒绝；
 *  - R2.0 的 bundle/verify 负例（03/04/07/08/09/10/11/14）全部迁入。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { contentDigest, omitKey } from '../lib/traceproof/r2/canon.js'
import { Aliaser, scanLeaks } from '../lib/traceproof/r2/ids.js'
import { ingestBytes } from '../lib/traceproof/r2/ingest.js'
import { validateClaims } from '../lib/traceproof/r2/claims.js'
import {
  buildBundle,
  validateBundle,
  validateBundleIntegrity,
  validateBundleSemantics,
} from '../lib/traceproof/r2/bundle.js'
import { validateVerify } from '../lib/traceproof/r2/verify.js'
import { validateNamed } from '../lib/traceproof/r2/schema.js'
import { objectName } from '../lib/traceproof/r2/store.js'
import {
  ALIAS_KEY,
  CLAIMS_JSON,
  CONNECTED_CLAIMS_JSON,
  SAMPLE_CASE_ID,
  SAMPLE_JSONL,
  captureMain,
  connectedClaims,
  readJson,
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

function bundleBuild(input, claims, out, { synthetic = true, key = ALIAS_KEY, json = true } = {}) {
  const args = ['case', 'bundle', 'build', '--input', input, '--claims', claims, '--out', out, '--alias-key', key]
  if (synthetic) args.push('--synthetic')
  if (json) args.push('--json')
  return captureMain(args)
}

function bundleVerify(bundle, out, { input, claims, manifest, json = true } = {}) {
  const args = ['case', 'bundle', 'verify', '--bundle', bundle, '--out', out]
  if (input !== undefined) args.push('--input', input)
  if (claims !== undefined) args.push('--claims', claims)
  if (manifest !== undefined) args.push('--manifest', manifest)
  if (json) args.push('--json')
  return captureMain(args)
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function resign(bundle) {
  delete bundle.digest
  bundle.digest = contentDigest(bundle)
  return bundle
}

function bundlePath(out) {
  return join(out, objectName(SAMPLE_CASE_ID, 'bundle'))
}

function manifestPath(out) {
  return join(out, objectName(SAMPLE_CASE_ID, 'manifest'))
}

function verifyPath(out) {
  return join(out, objectName(SAMPLE_CASE_ID, 'verify'))
}

function contextFor(claims, inputText) {
  const ingest = ingestBytes(Buffer.from(inputText ?? readFileSync(SAMPLE_JSONL)), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  return {
    claims,
    manifest: ingest.manifest,
    stats: ingest.stats,
    timeline: ingest.timeline,
    raw_values: ingest.raw_values,
  }
}

async function buildBlocked() {
  const dir = tempDir('r2-bundle-blocked-')
  const out = join(dir, 'out')
  const { code, stderr } = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 1, stderr)
  return { dir, out, bundle: readJson(bundlePath(out)) }
}

async function buildCandidate() {
  const dir = tempDir('r2-bundle-candidate-')
  const out = join(dir, 'out')
  const { code, stderr } = await bundleBuild(SAMPLE_JSONL, CONNECTED_CLAIMS_JSON, out)
  assert.equal(code, 0, stderr)
  return { dir, out, bundle: readJson(bundlePath(out)) }
}

test('bundle build: 合成样本 5 对 claims → blocked/exit1，schema/digest/矩阵/时间线/覆盖/摘要闭合', async () => {
  const { out, bundle } = await buildBlocked()
  assert.deepEqual(validateNamed('evidence-bundle', bundle), [])
  assert.equal(bundle.status, 'blocked')
  assert.equal(bundle.exit_code, 1)
  assert.equal(bundle.raw_included, false)
  assert.equal(bundle.digest, contentDigest(omitKey(bundle, 'digest')))
  assert.equal(bundle.timeline.event_count, bundle.timeline.events.length)
  assert.equal(new Set(bundle.timeline.events.map((event) => event.event_id)).size, bundle.timeline.event_count)
  assert.deepEqual(
    bundle.claims_matrix.map((row) => row.claim_id),
    sampleClaims().claims.map((claim) => claim.claim_id),
  )
  assert.deepEqual(bundle.evidence_summary.verdict_counts, { claim: 2, refuted: 1, inconclusive: 0, not_checked: 2 })
  assert.equal(bundle.coverage.domains.length, 6)
  assert.equal(bundle.coverage.status, 'partial')
  const manifest = readJson(manifestPath(out))
  assert.deepEqual(bundle.coverage.domains, manifest.coverage.domains)
  assert.deepEqual(
    bundle.coverage.gaps,
    manifest.gaps.map((gap) => ({ code: gap.code, count: gap.count })),
  )
  assert.equal(bundle.evidence_summary.events, bundle.timeline.event_count)
  assert.equal(bundle.evidence_summary.tool_calls, 6)
  assert.equal(bundle.redaction.leak_check.passed, true)
  assert.equal(bundle.redaction.leak_check.findings, 0)
  assert.ok(bundle.limits.length >= 5)
  const context = contextFor(sampleClaims())
  const checked = validateBundle(bundle, context)
  assert.deepEqual(checked.issues, [])
  assert.deepEqual(validateBundleIntegrity(bundle, context), [])
  assert.deepEqual(validateBundleSemantics(bundle, context), [])
})

test('bundle build: connected claims（3/5 合成自检）→ candidate/exit0，矩阵全 claim', async () => {
  const { out, bundle } = await buildCandidate()
  assert.equal(bundle.status, 'candidate')
  assert.equal(bundle.exit_code, 0)
  assert.deepEqual(
    bundle.claims_matrix.map((row) => row.status),
    ['claim', 'claim', 'claim'],
  )
  assert.deepEqual(bundle.evidence_summary.verdict_counts, { claim: 3, refuted: 0, inconclusive: 0, not_checked: 0 })
  assert.ok(bundle.limits.some((line) => line.includes('3/5')))
  assert.equal(bundle.digest, contentDigest(omitKey(bundle, 'digest')))
  assert.deepEqual(validateNamed('evidence-bundle', bundle), [])
  const checked = validateBundle(bundle, contextFor(connectedClaims()))
  assert.deepEqual(checked.issues, [])
  assert.equal(readFileSync(bundlePath(out), 'utf8').includes('"status": "candidate"'), true)
})

test('bundle build: 同输入同 alias-key 两次字节一致', async () => {
  const first = await buildBlocked()
  const second = await buildBlocked()
  assert.equal(readFileSync(bundlePath(first.out), 'utf8'), readFileSync(bundlePath(second.out), 'utf8'))
})

test('bundle build: 不同 alias-key 结论一致、event_id 不同、key 不出现', async () => {
  const dir = tempDir('r2-bundle-keys-')
  const first = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, join(dir, 'out1'), { key: 'key-one' })
  const second = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, join(dir, 'out2'), { key: 'key-two' })
  const a = JSON.parse(first.stdout)
  const b = JSON.parse(second.stdout)
  assert.deepEqual(
    a.claims_matrix.map((row) => row.status),
    b.claims_matrix.map((row) => row.status),
  )
  assert.notEqual(a.timeline.events[0].event_id, b.timeline.events[0].event_id)
  assert.equal(JSON.stringify(a).includes('key-one'), false)
  assert.equal(JSON.stringify(b).includes('key-two'), false)
})

test('bundle build: 输出目录只允许四类后缀，staging 发布后为空', async () => {
  const { out } = await buildBlocked()
  assert.deepEqual(readdirSync(out).sort(), [
    '.staging',
    `${SAMPLE_CASE_ID}.bundle.json`,
    `${SAMPLE_CASE_ID}.manifest.json`,
  ])
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
})

test('bundle build: 运行时敏感输入 → bundle/输出零原值，leak findings=0', async () => {
  const dir = tempDir('r2-bundle-leak-')
  const input = join(dir, 'sensitive.jsonl')
  const text = runtimeSensitiveSampleText()
  writeText(input, text)
  const out = join(dir, 'out')
  const { code, stdout, stderr } = await bundleBuild(input, CLAIMS_JSON, out)
  assert.equal(code, 1, stderr)
  const { email, absPath, posixPath, secret } = sensitiveValues()
  for (const raw of [email, absPath, posixPath, secret, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'toolu_01FakeEditR2a']) {
    assert.equal(stdout.includes(raw), false, raw)
    assert.equal(readFileSync(bundlePath(out), 'utf8').includes(raw), false, raw)
  }
  const ingest = ingestBytes(Buffer.from(text), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.equal(scanLeaks(stdout, ingest.raw_values).findings, 0)
  assert.equal(scanLeaks(readFileSync(bundlePath(out), 'utf8'), ingest.raw_values).findings, 0)
  const bundle = readJson(bundlePath(out))
  assert.equal(bundle.redaction.leak_check.passed, true)
  assert.equal(bundle.redaction.leak_check.findings, 0)
})

test('bundle build: refuted 行指向真实编辑事件，bundle 内可解析', async () => {
  const { bundle } = await buildBlocked()
  const row = bundle.claims_matrix.find((item) => item.status === 'refuted')
  assert.equal(row.evidence_ref.kind, 'node')
  const event = bundle.timeline.events.find((item) => item.event_id === row.evidence_ref.event_id)
  assert.ok(event)
  assert.equal(event.kind, 'tool_call')
  assert.equal(event.action, 'edit')
})

test('bundle build: 只读会话的缺席型 claim 用 scope，bundle 校验通过', async () => {
  const dir = tempDir('r2-bundle-read-')
  const input = join(dir, 'read.jsonl')
  writeText(input, readOnlySessionLines())
  const out = join(dir, 'out')
  const { code, stderr } = await bundleBuild(input, CLAIMS_JSON, out)
  assert.equal(code, 1, stderr)
  const bundle = readJson(bundlePath(out))
  const byId = Object.fromEntries(bundle.claims_matrix.map((row) => [row.claim_id, row]))
  assert.equal(byId['synthetic-no-rework'].status, 'claim')
  assert.equal(byId['synthetic-no-rework'].evidence_ref.kind, 'scope')
  assert.equal(byId['synthetic-fixed-and-green'].status, 'refuted')
  assert.equal(byId['synthetic-fixed-and-green'].evidence_ref.kind, 'scope')
  assert.equal(byId['synthetic-failure-handled'].status, 'refuted')
  const context = contextFor(sampleClaims(), readOnlySessionLines())
  assert.deepEqual(validateBundle(bundle, context).issues, [])
})

test('bundle build: 部分 claims 未带 --synthetic → 3（严格 5 对）', async () => {
  const dir = tempDir('r2-bundle-partial-')
  const { code, stderr } = await bundleBuild(SAMPLE_JSONL, CONNECTED_CLAIMS_JSON, join(dir, 'out'), { synthetic: false })
  assert.equal(code, 3)
  assert.match(stderr, /required_checks/)
})

test('bundle build: --synthetic 与 claims.synthetic 不一致 → 3', async () => {
  const dir = tempDir('r2-bundle-syn-')
  const { code, stderr } = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, join(dir, 'out'), { synthetic: false })
  assert.equal(code, 3)
  assert.match(stderr, /synthetic 不一致/)
})

test('bundle build: 输入/claims 缺失 → 2', async () => {
  const dir = tempDir('r2-bundle-missing-')
  const missingInput = await bundleBuild(join(dir, 'nope.jsonl'), CLAIMS_JSON, join(dir, 'out1'))
  assert.equal(missingInput.code, 2)
  const missingClaims = await bundleBuild(SAMPLE_JSONL, join(dir, 'nope.json'), join(dir, 'out2'))
  assert.equal(missingClaims.code, 2)
})

test('bundle build: 输出目录含契约外后缀 → 3', async () => {
  const dir = tempDir('r2-bundle-evil-')
  const out = join(dir, 'out')
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'evil.txt'), 'x', 'utf8')
  const { code, stderr } = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(code, 3)
  assert.match(stderr, /契约外条目/)
})

test('bundle build: 输出目录已有不同输入的 manifest → 3，不覆盖', async () => {
  const dir = tempDir('r2-bundle-mix-')
  const out = join(dir, 'out')
  const first = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(first.code, 1)
  const before = readFileSync(manifestPath(out), 'utf8')
  const input = join(dir, 'read.jsonl')
  writeText(input, readOnlySessionLines())
  const second = await bundleBuild(input, CLAIMS_JSON, out)
  assert.equal(second.code, 3)
  assert.match(second.stderr, /manifest 与本次输入不一致/)
  assert.equal(readFileSync(manifestPath(out), 'utf8'), before)
})

test('bundle build: 同 case 重跑覆盖 bundle，最终件字节一致', async () => {
  const dir = tempDir('r2-bundle-rerun-')
  const out = join(dir, 'out')
  const first = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(first.code, 1)
  const before = readFileSync(bundlePath(out), 'utf8')
  const second = await bundleBuild(SAMPLE_JSONL, CLAIMS_JSON, out)
  assert.equal(second.code, 1)
  assert.equal(readFileSync(bundlePath(out), 'utf8'), before)
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
})

test('bundle verify: 无原始日志/claims → bundle_integrity_only，blocked 包 match/exit1', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'verify')
  const { code, stdout, stderr } = await bundleVerify(bundlePath(out), verifyOut)
  assert.equal(code, 1, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.scope, 'bundle_integrity_only')
  assert.equal(report.recompute.full_recompute, false)
  assert.deepEqual(report.recompute.rebuilt, ['index', 'claim-matrix'])
  assert.deepEqual(report.recompute.not_rebuilt, ['organs', 'timeline', 'redaction'])
  assert.equal(report.recompute.trusted_bundle_results, false)
  assert.equal(report.input_declaration.raw_trace_present, false)
  assert.equal(report.input_declaration.raw_trace_sha256, null)
  assert.equal(report.integrity.status, 'ok')
  assert.equal(report.semantics.status, 'ok')
  assert.equal(report.result, 'match')
  assert.equal(report.exit_code, 1)
  assert.deepEqual(validateNamed('bundle-verify', report), [])
  const bundle = readJson(bundlePath(out))
  assert.deepEqual(validateVerify(report, { bundle, actualBundleSha256: report.input_declaration.bundle_sha256 }), [])
  assert.deepEqual(readdirSync(verifyOut).sort(), ['.staging', `${SAMPLE_CASE_ID}.verify.json`])
  assert.deepEqual(readdirSync(join(verifyOut, '.staging')), [])
})

test('bundle verify: candidate 包无原始日志 → match/exit0', async () => {
  const { out } = await buildCandidate()
  const verifyOut = join(out, 'verify')
  const { code, stdout, stderr } = await bundleVerify(bundlePath(out), verifyOut)
  assert.equal(code, 0, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.scope, 'bundle_integrity_only')
  assert.equal(report.result, 'match')
  assert.equal(report.exit_code, 0)
})

test('bundle verify: input+claims+manifest → full_recompute，blocked 包 match/exit1', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'verify')
  const { code, stdout, stderr } = await bundleVerify(bundlePath(out), verifyOut, {
    input: SAMPLE_JSONL,
    claims: CLAIMS_JSON,
    manifest: manifestPath(out),
  })
  assert.equal(code, 1, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.scope, 'full_recompute')
  assert.equal(report.recompute.full_recompute, true)
  assert.ok(report.recompute.rebuilt.includes('organs'))
  assert.ok(report.recompute.not_rebuilt.includes('timeline'))
  assert.equal(report.recompute.trusted_bundle_results, false)
  assert.equal(report.input_declaration.raw_trace_present, true)
  assert.match(report.input_declaration.raw_trace_sha256, /^[0-9a-f]{64}$/)
  assert.equal(report.integrity.status, 'ok')
  assert.equal(report.semantics.status, 'ok')
  assert.equal(report.result, 'match')
  assert.equal(report.exit_code, 1)
  const bundle = readJson(bundlePath(out))
  assert.deepEqual(validateVerify(report, { bundle, actualBundleSha256: report.input_declaration.bundle_sha256 }), [])
})

test('bundle verify: input+部分 claims → full_recompute candidate/exit0', async () => {
  const { out } = await buildCandidate()
  const verifyOut = join(out, 'verify')
  const { code, stdout, stderr } = await bundleVerify(bundlePath(out), verifyOut, {
    input: SAMPLE_JSONL,
    claims: CONNECTED_CLAIMS_JSON,
  })
  assert.equal(code, 0, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.scope, 'full_recompute')
  assert.equal(report.result, 'match')
  assert.equal(report.exit_code, 0)
})

test('bundle verify: 与 bundle/manifest 同目录发布 verify，目录白名单通过', async () => {
  const { out } = await buildBlocked()
  const { code, stderr } = await bundleVerify(bundlePath(out), out)
  assert.equal(code, 1, stderr)
  assert.deepEqual(readdirSync(out).sort(), [
    '.staging',
    `${SAMPLE_CASE_ID}.bundle.json`,
    `${SAMPLE_CASE_ID}.manifest.json`,
    `${SAMPLE_CASE_ID}.verify.json`,
  ])
  assert.deepEqual(readdirSync(join(out, '.staging')), [])
})

test('bundle verify: 输出目录含契约外后缀 → 3', async () => {
  const { out } = await buildBlocked()
  const evil = join(out, 'evil')
  mkdirSync(evil, { recursive: true })
  writeFileSync(join(evil, 'evil.txt'), 'x', 'utf8')
  const { code, stderr } = await bundleVerify(bundlePath(out), evil)
  assert.equal(code, 3)
  assert.match(stderr, /契约外条目/)
})

test('bundle verify: 同输入两次输出字节一致', async () => {
  const { out } = await buildBlocked()
  const first = await bundleVerify(bundlePath(out), join(out, 'v1'))
  const second = await bundleVerify(bundlePath(out), join(out, 'v2'))
  assert.equal(first.code, second.code)
  assert.equal(first.stdout, second.stdout)
  assert.equal(
    readFileSync(join(out, 'v1', `${SAMPLE_CASE_ID}.verify.json`), 'utf8'),
    readFileSync(join(out, 'v2', `${SAMPLE_CASE_ID}.verify.json`), 'utf8'),
  )
})

test('bundle verify: full_recompute 同输入两次输出字节一致', async () => {
  const { out } = await buildBlocked()
  const options = { input: SAMPLE_JSONL, claims: CLAIMS_JSON, manifest: manifestPath(out) }
  const first = await bundleVerify(bundlePath(out), join(out, 'f1'), options)
  const second = await bundleVerify(bundlePath(out), join(out, 'f2'), options)
  assert.equal(first.code, second.code)
  assert.equal(first.stdout, second.stdout)
  assert.equal(
    readFileSync(join(out, 'f1', `${SAMPLE_CASE_ID}.verify.json`), 'utf8'),
    readFileSync(join(out, 'f2', `${SAMPLE_CASE_ID}.verify.json`), 'utf8'),
  )
})

test('bundle verify: 运行时敏感输入 → verify 输出零原值', async () => {
  const dir = tempDir('r2-bundle-vleak-')
  const input = join(dir, 'sensitive.jsonl')
  const text = runtimeSensitiveSampleText()
  writeText(input, text)
  const out = join(dir, 'out')
  const build = await bundleBuild(input, CLAIMS_JSON, out)
  assert.equal(build.code, 1)
  const verifyOut = join(dir, 'verify')
  const { code, stdout } = await bundleVerify(bundlePath(out), verifyOut, {
    input,
    claims: CLAIMS_JSON,
    manifest: manifestPath(out),
  })
  assert.equal(code, 1)
  const { email, absPath, posixPath, secret } = sensitiveValues()
  for (const raw of [email, absPath, posixPath, secret]) {
    assert.equal(stdout.includes(raw), false, raw)
  }
  const ingest = ingestBytes(Buffer.from(text), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  assert.equal(scanLeaks(stdout, ingest.raw_values).findings, 0)
})

test('bundle verify: bundle digest 被改 → integrity mismatch/首分歧 digest', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  bundle.digest = `sha256:${'0'.repeat(64)}`
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'))
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.result, 'mismatch')
  assert.equal(report.integrity.status, 'mismatch')
  assert.equal(report.integrity.first_divergence.path, 'digest')
  assert.equal(report.semantics.status, 'ok')
})

test('bundle verify: 删 timeline 事件（重封 digest/count）→ integrity 首分歧 timeline.events', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  bundle.timeline.events.pop()
  bundle.timeline.event_count = bundle.timeline.events.length
  bundle.evidence_summary.events = bundle.timeline.events.length
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), {
    input: SAMPLE_JSONL,
    claims: CLAIMS_JSON,
  })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.integrity.status, 'mismatch')
  assert.equal(report.integrity.first_divergence.path, 'timeline.events')
})

test('bundle verify: 改被引用 event_id（重封）→ semantics 首分歧 evidence_ref', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  const row = bundle.claims_matrix.find((item) => item.status === 'refuted')
  const event = bundle.timeline.events.find((item) => item.event_id === row.evidence_ref.event_id)
  event.event_id = 'ev-000000000000'
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'))
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.integrity.status, 'ok')
  assert.equal(report.semantics.status, 'mismatch')
  assert.match(report.semantics.first_divergence.path, /evidence_ref\.event_id$/)
})

test('bundle verify: 重封矩阵 status + 全量重算 → semantics 首分歧 claims_matrix[i].status', async () => {
  const { out } = await buildCandidate()
  const bundle = readJson(bundlePath(out))
  const row = bundle.claims_matrix.find((item) => item.claim_id === 'synthetic-rework-present')
  row.status = 'refuted'
  bundle.evidence_summary.verdict_counts = { claim: 2, refuted: 1, inconclusive: 0, not_checked: 0 }
  bundle.status = 'blocked'
  bundle.exit_code = 1
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), {
    input: SAMPLE_JSONL,
    claims: CONNECTED_CLAIMS_JSON,
  })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.integrity.status, 'ok')
  assert.equal(report.semantics.status, 'mismatch')
  assert.equal(report.semantics.first_divergence.path, 'claims_matrix[0].status')
})

test('bundle verify: 改 verdict_counts（重封）→ semantics 计数不一致', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  bundle.evidence_summary.verdict_counts.claim += 1
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'))
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.semantics.status, 'mismatch')
  assert.match(report.semantics.first_divergence.path, /verdict_counts/)
})

test('bundle verify: 改 coverage 域（重封）→ semantics coverage 不一致', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  bundle.coverage.domains[0].status = 'partial'
  bundle.coverage.status = 'partial'
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), { manifest: manifestPath(out) })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.semantics.status, 'mismatch')
  assert.match(report.semantics.first_divergence.path, /coverage\./)
})

test('bundle verify: 改 redaction.policy_id（重封）→ semantics 脱敏政策不一致', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  bundle.redaction.policy_id = 'traceproof.redact/9'
  resign(bundle)
  writeJson(bundlePath(out), bundle)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'))
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.semantics.status, 'mismatch')
  assert.equal(report.semantics.first_divergence.path, 'redaction.policy_id')
})

test('bundle verify: 提供不同 claims → semantics 矩阵与 claims 不等', async () => {
  const { out } = await buildBlocked()
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), { claims: CONNECTED_CLAIMS_JSON })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.integrity.status, 'ok')
  assert.equal(report.semantics.status, 'mismatch')
  assert.equal(report.semantics.first_divergence.path, 'claims_matrix')
})

test('bundle verify: 不同原始日志 + manifest → integrity 首分歧 raw_trace_sha256', async () => {
  const dir = tempDir('r2-bundle-raw-')
  const input = join(dir, 'other.jsonl')
  writeText(
    input,
    `${JSON.stringify({
      type: 'user',
      uuid: '11111111-2222-4333-8444-555555555555',
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      timestamp: '2026-11-29T00:00:01.000Z',
      version: '2.1.280',
      message: { role: 'user', content: 'hello' },
    })}\n`,
  )
  const { out } = await buildBlocked()
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), {
    input,
    claims: CLAIMS_JSON,
    manifest: manifestPath(out),
  })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.integrity.status, 'mismatch')
  assert.equal(report.integrity.first_divergence.path, 'input_declaration.raw_trace_sha256')
})

test('bundle verify: 篡改 manifest（重封其自身 digest）→ semantics manifest.integrity.digest', async () => {
  const { out } = await buildBlocked()
  const manifest = readJson(manifestPath(out))
  manifest.format_fingerprint.value = `sha256:${'0'.repeat(64)}`
  manifest.integrity = { digest: contentDigest(omitKey(manifest, 'integrity')) }
  writeJson(manifestPath(out), manifest)
  const { code, stdout } = await bundleVerify(bundlePath(out), join(out, 'v'), {
    input: SAMPLE_JSONL,
    claims: CLAIMS_JSON,
    manifest: manifestPath(out),
  })
  assert.equal(code, 1)
  const report = JSON.parse(stdout)
  assert.equal(report.semantics.status, 'mismatch')
  assert.equal(report.semantics.first_divergence.path, 'manifest.integrity.digest')
})

test('bundle verify: bundle schema 非法（status final/accepted、raw_included true、缺 turn）→ 3', async () => {
  const { out } = await buildBlocked()
  for (const [name, mutate] of [
    ['final', (bundle) => { bundle.status = 'final' }],
    ['accepted', (bundle) => { bundle.status = 'accepted' }],
    ['raw', (bundle) => { bundle.raw_included = true }],
    ['turn', (bundle) => { delete bundle.timeline.events[0].node.turn }],
  ]) {
    const dir = tempDir(`r2-bundle-schema-${name}-`)
    const file = join(dir, objectName(SAMPLE_CASE_ID, 'bundle'))
    const bundle = clone(readJson(bundlePath(out)))
    mutate(bundle)
    writeJson(file, bundle)
    const { code } = await bundleVerify(file, join(dir, 'v'))
    assert.equal(code, 3, name)
  }
})

test('bundle verify: bundle 缺失/非法 JSON → 2，文件名不符 → 3', async () => {
  const dir = tempDir('r2-bundle-input-')
  assert.equal((await bundleVerify(join(dir, 'nope.bundle.json'), join(dir, 'v1'))).code, 2)
  const bad = join(dir, objectName(SAMPLE_CASE_ID, 'bundle'))
  writeText(bad, '{not json')
  assert.equal((await bundleVerify(bad, join(dir, 'v2'))).code, 2)
  const { out } = await buildBlocked()
  const wrong = join(dir, 'wrong-name.bundle.json')
  writeText(wrong, readFileSync(bundlePath(out)))
  assert.equal((await bundleVerify(wrong, join(dir, 'v3'))).code, 3)
})

test('negative 03: bundle duplicate event_id 被语义检查拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  mutated.timeline.events.push(clone(mutated.timeline.events[0]))
  mutated.timeline.event_count += 1
  mutated.evidence_summary.events += 1
  resign(mutated)
  const issues = validateBundle(mutated, contextFor(sampleClaims()))
  assert.ok(issues.issues.some((issue) => /event_id 重复/.test(issue.message)))
})

test('negative 04: bundle event 缺 node.turn 被 schema 拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  delete mutated.timeline.events[0].node.turn
  const schemaIssues = validateNamed('evidence-bundle', mutated)
  assert.ok(schemaIssues.some((issue) => issue.path.includes('turn') || issue.message.includes('turn')))
  assert.ok(validateBundle(mutated, contextFor(sampleClaims())).issues.length > 0)
})

test('negative 07: bundle refuted 行无 evidence_ref 被语义检查拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  const row = mutated.claims_matrix.find((item) => item.status === 'refuted')
  delete row.evidence_ref
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => /refuted 行必须带 evidence_ref/.test(issue.message)))
})

test('negative 08: bundle digest 不符被语义检查拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  mutated.digest = `sha256:${'f'.repeat(64)}`
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => issue.path === 'digest'))
})

test('negative 09: bundle raw_included=true 被 schema 拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  mutated.raw_included = true
  assert.ok(validateNamed('evidence-bundle', mutated).length > 0)
})

test('negative 10: bundle status final / accepted 被 schema 拒绝', async () => {
  const { bundle } = await buildBlocked()
  for (const status of ['final', 'accepted']) {
    const mutated = clone(bundle)
    mutated.status = status
    assert.ok(validateNamed('evidence-bundle', mutated).length > 0, status)
  }
})

test('negative 11: verify trusted_bundle_results=true 被 schema 拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const report = readJson(verifyPath(verifyOut))
  report.recompute.trusted_bundle_results = true
  const bundle = readJson(bundlePath(out))
  const issues = validateVerify(report, {
    bundle,
    actualBundleSha256: report.input_declaration.bundle_sha256,
  })
  assert.ok(issues.length > 0)
  assert.ok(issues.some((issue) => issue.message.includes('false')))
})

test('negative 14: agent-conflict claim 缺 multi-agent complete 覆盖被语义拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  const row = mutated.claims_matrix.find((item) => item.verb === 'agent-conflict')
  const session = mutated.timeline.events[0].node.session
  row.status = 'claim'
  delete row.missing
  row.evidence_ref = { kind: 'scope', session, turn_from: 0, turn_to: 1 }
  resign(mutated)
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => /multi-agent 域 complete/.test(issue.message)), JSON.stringify(issues))
})

test('negative extra: bundle matrix 与 claims 不等被语义拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  mutated.claims_matrix.pop()
  resign(mutated)
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => issue.path === 'claims_matrix' && /不等/.test(issue.message)))
})

test('negative extra: evidence_ref 指向不存在节点被语义拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  const row = mutated.claims_matrix.find((item) => item.status === 'refuted')
  row.evidence_ref.event_id = 'ev-000000000000'
  resign(mutated)
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => /指向不存在的时间线节点/.test(issue.message)))
})

test('negative extra: blocked 包写成 candidate/exit0 被语义拒绝', async () => {
  const { bundle } = await buildBlocked()
  const mutated = clone(bundle)
  mutated.status = 'candidate'
  mutated.exit_code = 0
  resign(mutated)
  const issues = validateBundle(mutated, contextFor(sampleClaims())).issues
  assert.ok(issues.some((issue) => /candidate 包必须 exit_code=0 且无阻断主张/.test(issue.message)))
})

test('negative extra: verify 无 raw 却 full_recompute → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const report = readJson(verifyPath(verifyOut))
  report.scope = 'full_recompute'
  report.recompute.full_recompute = true
  report.recompute.rebuilt = ['index', 'claim-matrix', 'organs']
  const bundle = readJson(bundlePath(out))
  const issues = validateVerify(report, {
    bundle,
    actualBundleSha256: report.input_declaration.bundle_sha256,
  })
  assert.ok(issues.some((issue) => /没有原始日志不得声明 full_recompute/.test(issue.message)))
})

test('negative extra: verify raw_trace_present 与 sha 不一致 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const absentWithSha = clone(base)
  absentWithSha.input_declaration.raw_trace_sha256 = 'a'.repeat(64)
  assert.ok(validateVerify(absentWithSha, ctx).length > 0)
  const presentWithoutSha = clone(base)
  presentWithoutSha.input_declaration.raw_trace_present = true
  assert.ok(validateVerify(presentWithoutSha, ctx).length > 0)
})

test('negative extra: verify exit/result 矛盾 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const matchExitZero = clone(base)
  matchExitZero.exit_code = 0
  assert.ok(validateVerify(matchExitZero, ctx).some((issue) => issue.path === 'exit_code'))
  const mismatchExitZero = clone(base)
  mismatchExitZero.result = 'mismatch'
  mismatchExitZero.integrity = { status: 'mismatch', first_divergence: { path: 'digest', expected: 'x', actual: 'y' } }
  mismatchExitZero.exit_code = 0
  assert.ok(validateVerify(mismatchExitZero, ctx).some((issue) => issue.path === 'exit_code'))
})

test('negative extra: verify result=match 但检查 mismatch / 首分歧非空 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const bad = clone(base)
  bad.integrity = { status: 'mismatch', first_divergence: { path: 'digest', expected: 'x', actual: 'y' } }
  bad.result = 'match'
  assert.ok(validateVerify(bad, ctx).some((issue) => issue.path === 'result'))
  const noDivergence = clone(base)
  noDivergence.integrity = { status: 'mismatch', first_divergence: null }
  noDivergence.result = 'mismatch'
  assert.ok(validateVerify(noDivergence, ctx).some((issue) => issue.path === 'integrity.first_divergence'))
})

test('negative extra: verify bundle_sha256 / bundle_digest 不符 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const badSha = clone(base)
  badSha.input_declaration.bundle_sha256 = '0'.repeat(64)
  assert.ok(validateVerify(badSha, ctx).some((issue) => issue.path === 'input_declaration.bundle_sha256'))
  const badDigest = clone(base)
  badDigest.input_declaration.bundle_digest = `sha256:${'1'.repeat(64)}`
  assert.ok(validateVerify(badDigest, ctx).some((issue) => issue.path === 'input_declaration.bundle_digest'))
})

test('negative extra: verify case_id CON / exit_code 5 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const con = clone(base)
  con.case_id = 'CON'
  assert.ok(validateVerify(con, ctx).length > 0)
  const badExit = clone(base)
  badExit.exit_code = 5
  assert.ok(validateVerify(badExit, ctx).length > 0)
})

test('negative extra: verify scope/rebuilt 组合矛盾 → 校验拒绝', async () => {
  const { out } = await buildBlocked()
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const base = readJson(verifyPath(verifyOut))
  const bundle = readJson(bundlePath(out))
  const ctx = { bundle, actualBundleSha256: base.input_declaration.bundle_sha256 }
  const fullFalse = clone(base)
  fullFalse.scope = 'full_recompute'
  assert.ok(validateVerify(fullFalse, ctx).length > 0)
  const integrityWithFull = clone(base)
  integrityWithFull.recompute.full_recompute = true
  integrityWithFull.recompute.rebuilt = ['index', 'claim-matrix', 'organs']
  assert.ok(validateVerify(integrityWithFull, ctx).length > 0)
  const integrityWithOrgans = clone(base)
  integrityWithOrgans.recompute.rebuilt = ['index', 'claim-matrix', 'organs']
  assert.ok(validateVerify(integrityWithOrgans, ctx).length > 0)
})

test('schema: build 产物与 verify 产物均通过 draft-07 子集', async () => {
  const { out } = await buildBlocked()
  const bundle = readJson(bundlePath(out))
  assert.deepEqual(validateNamed('evidence-bundle', bundle), [])
  const verifyOut = join(out, 'v')
  await bundleVerify(bundlePath(out), verifyOut)
  const report = readJson(verifyPath(verifyOut))
  assert.deepEqual(validateNamed('bundle-verify', report), [])
})

test('claims: connected 样例通过 schema/digest 与部分覆盖校验', () => {
  const claims = connectedClaims()
  assert.deepEqual(validateNamed('claims', claims), [])
  const checked = validateClaims(claims, { allowPartialRequiredChecks: true })
  assert.equal(checked.claims.length, 3)
  assert.throws(() => validateClaims(claims), /required_checks|五对/)
})

test('bundle: 直接 buildBundle 与 CLI 产物 digest 一致（同一读取）', async () => {
  const { out, bundle } = await buildBlocked()
  const ingest = ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY))
  const report = JSON.parse((await captureMain(['case', 'prove', '--input', SAMPLE_JSONL, '--claims', CLAIMS_JSON, '--out', join(tempDir('r2-bundle-prove-'), 'out'), '--synthetic', '--alias-key', ALIAS_KEY, '--json'])).stdout)
  const direct = buildBundle({ report, manifest: ingest.manifest, ingest }, sampleClaims())
  assert.equal(direct.digest, bundle.digest)
  assert.deepEqual(direct.claims_matrix, bundle.claims_matrix)
  assert.deepEqual(direct.timeline, bundle.timeline)
})