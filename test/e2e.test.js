/**
 * R3.4 端到端门：5 个活跃 verb + list/check/case/bundle/verify 全链路。
 *
 * 每条用例都是「真实输入 → 账本/包 → 断言」，不是空壳测试。
 * 固定 alias-key 使 bundle digest 跨 run 可复现，供 G2 逐字节对撞。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '../src/cli.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const KEY = 'r3-golden-key'
const VERBS = [
  'agent-conflict',
  'pipeline-run',
  'rework-evidence',
  'session-replay',
  'tool-ops-attribution',
]

async function run(args) {
  const stdout = []
  const stderr = []
  const originalLog = console.log
  const originalWrite = process.stderr.write
  console.log = (...items) => stdout.push(items.map((item) => String(item)).join(' '))
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk))
    return true
  }
  try {
    const code = await main(args)
    return { status: code, stdout: stdout.join('\n'), stderr: stderr.join('') }
  } finally {
    console.log = originalLog
    process.stderr.write = originalWrite
  }
}

const sample = (name) => join(ROOT, 'samples', name)
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

test('e2e: list 覆盖 5 个活跃 verb 且不多不少', async () => {
  const result = await run(['list'])
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.equal(lines.length, 5)
  for (const slug of VERBS) assert.ok(lines.some((line) => line.startsWith(slug)), `list 缺 ${slug}`)
})

for (const slug of VERBS) {
  test(`e2e: ${slug} check 输入 → 账本 → 断言`, async () => {
    const result = await run([
      'check', slug,
      '--input', sample(`${slug}.json`),
      '--basis', sample(`${slug}-traces.json`),
      '--json',
    ])
    assert.equal(result.status, 0, `${slug}: ${result.stderr}`)
    const report = JSON.parse(result.stdout)
    assert.equal(report.verb, slug)
    assert.ok(report.records.length > 0, `${slug} 账本必须有记录`)
    assert.ok(report.summary, `${slug} 账本必须有汇总`)
    for (const record of report.records) {
      assert.ok(record.claim_id, `${slug} 记录必须有 claim_id`)
      assert.ok(['claim', 'refuted', 'inconclusive'].includes(record.verdict), `${slug} verdict 必须在闭集内`)
    }
    assert.ok(
      report.records.some((record) => record.basis_ref?.tool_call_id),
      `${slug} 至少一条证据节点必须可定位`,
    )
  })
}

test('e2e: case ingest → prove → bundle build → verify 全链路', async () => {
  const out = mkdtempSync(join(tmpdir(), 'tp-r34-e2e-'))
  const input = sample('r2-contract/session.synthetic.jsonl')
  const claims = sample('r2-contract/claims.example.json')
  const caseId = 'tp-r2-synthetic-0001'

  const ingest = await run(['case', 'ingest', '--input', input, '--case-id', caseId, '--out', out, '--synthetic', '--alias-key', KEY])
  assert.equal(ingest.status, 0, ingest.stderr)
  assert.match(ingest.stdout, /14 lines \/ 6862 B/)
  assert.match(ingest.stdout, /sha256 12517fce6245654e0290622924cd31ae6cf53d0d28cae5aa2a8a89850fc8c010/)

  const prove = await run(['case', 'prove', '--input', input, '--claims', claims, '--out', out, '--synthetic', '--alias-key', KEY])
  assert.equal(prove.status, 1, prove.stderr)
  assert.match(prove.stdout, /claim=2 refuted=1 inconclusive=0 not_checked=2/)

  const build = await run(['case', 'bundle', 'build', '--input', input, '--claims', claims, '--out', out, '--synthetic', '--alias-key', KEY])
  assert.equal(build.status, 1, build.stderr)
  assert.match(build.stdout, /status  blocked \/ exit 1/)
  assert.match(build.stdout, /20 events \/ matrix 5 rows/)

  const bundlePath = join(out, `${caseId}.bundle.json`)
  const verify = await run([
    'case', 'bundle', 'verify', '--bundle', bundlePath, '--out', out,
    '--input', input, '--claims', claims,
  ])
  assert.equal(verify.status, 1, verify.stderr)
  assert.match(verify.stdout, /scope   full_recompute \/ full_recompute true/)
  assert.match(verify.stdout, /integrity=ok semantics=ok result=match exit=1/)
  assert.equal(sha256(bundlePath), 'd45c5b6d3f340ad98c72f2f839b53e4b14fa3d1039f2aa6df16e238d08ea4eeb')
})

test('e2e: 脱敏红线——raw_included=false / findings=0 / trusted_bundle_results=false', async () => {
  const out = mkdtempSync(join(tmpdir(), 'tp-r34-redact-'))
  const input = sample('r2-contract/session.synthetic.jsonl')
  const claims = sample('r2-contract/claims.example.json')
  await run(['case', 'bundle', 'build', '--input', input, '--claims', claims, '--out', out, '--synthetic', '--alias-key', KEY])
  await run([
    'case', 'bundle', 'verify', '--bundle', join(out, 'tp-r2-synthetic-0001.bundle.json'),
    '--out', out, '--input', input, '--claims', claims,
  ])
  const bundle = JSON.parse(readFileSync(join(out, 'tp-r2-synthetic-0001.bundle.json'), 'utf8'))
  const verify = JSON.parse(readFileSync(join(out, 'tp-r2-synthetic-0001.verify.json'), 'utf8'))
  assert.equal(bundle.synthetic, true)
  assert.equal(bundle.raw_included, false)
  assert.equal(bundle.redaction.leak_check.findings, 0)
  assert.equal(verify.recompute.trusted_bundle_results, false)
  assert.equal(verify.result, 'match')
})
