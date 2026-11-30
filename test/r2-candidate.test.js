/**
 * R2.3c · 五 verb 接齐 + candidate 正例 / 负控。
 *
 * 锁：
 *  - 合成夹具（`synthetic=true`）5/5 必需主张全 `claim`、六域全 `complete`、
 *    `bundle build` 出 `status=candidate` 且 exit 0；
 *  - 负控一：单会话（无第二个工作区）→ `agent-conflict` 必须 `not_checked`
 *    （`multi-agent-export`），不得因「本会话无写入」判 claim；
 *  - 负控二：无 pipeline 事件 → `pipeline-run` 必须 `not_checked`
 *    （`pipeline-events`），普通工具调用不得冒充流水线事件；
 *  - 负控三：缺证据（无写入/无测试运行）→ 对应主张 `inconclusive`/`refuted`，
 *    包保持 `blocked`，不得 candidate；
 *  - 负控四：真实样本的单会话 / 无 pipeline 两态如实（A/B/C claims 不硬凑 claim）；
 *  - 脱敏：夹具与产物都不含真实原值，`leak_check.findings=0`。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { contentDigest, omitKey } from '../lib/traceproof/r2/canon.js'
import { Aliaser, scanLeaks } from '../lib/traceproof/r2/ids.js'
import { ingestInputs } from '../lib/traceproof/r2/ingest.js'
import { validateClaims } from '../lib/traceproof/r2/claims.js'
import { buildReport } from '../lib/traceproof/r2/prove.js'
import { buildBundle, validateBundle } from '../lib/traceproof/r2/bundle.js'
import { loadBuiltin } from '../lib/traceproof/verbs/index.js'
import {
  ROOT,
  captureMain,
  lines,
  readJson,
  rehashClaims,
  tempDir,
  writeJson,
} from '../test-support/r2-helpers.mjs'

const CASE_ID = 'tp-r2-candidate-0001'
const ALIAS_KEY = 'r2-candidate-alias-key'
const SESSION_A = join(ROOT, 'samples', 'r2-contract', 'session.candidate-a.jsonl')
const SESSION_B = join(ROOT, 'samples', 'r2-contract', 'session.candidate-b.jsonl')
const CLAIMS = join(ROOT, 'samples', 'r2-contract', 'claims.candidate.json')

await loadBuiltin()

function candidateClaims() {
  return readJson(CLAIMS)
}

function readSessions() {
  return [readFileSync(SESSION_A), readFileSync(SESSION_B)]
}

function buildFor(inputs, claims) {
  const ingest = ingestInputs(inputs, claims.case_id, claims.synthetic, new Aliaser(ALIAS_KEY))
  const report = buildReport(ingest, claims)
  return { ingest, report, bundle: buildBundle({ report, manifest: ingest.manifest, ingest }, claims) }
}

async function prove(inputs, claimsPath, out) {
  const args = ['case', 'prove', '--claims', claimsPath, '--out', out, '--synthetic', '--alias-key', ALIAS_KEY, '--json']
  for (const input of inputs) args.push('--input', input)
  return captureMain(args)
}

async function bundleBuild(inputs, claimsPath, out) {
  const args = ['case', 'bundle', 'build', '--claims', claimsPath, '--out', out, '--synthetic', '--alias-key', ALIAS_KEY, '--json']
  for (const input of inputs) args.push('--input', input)
  return captureMain(args)
}

test('candidate 正例: 合成夹具 5/5 必需主张全 claim，六域 complete', async () => {
  const dir = tempDir('r2-cand-prove-')
  const { code, stdout, stderr } = await prove([SESSION_A, SESSION_B], CLAIMS, join(dir, 'out'))
  assert.equal(code, 0, stderr)
  const report = JSON.parse(stdout)
  assert.equal(report.synthetic, true)
  assert.equal(report.exit_code, 0)
  assert.deepEqual(report.verbs_run, [
    'rework-evidence',
    'session-replay',
    'tool-ops-attribution',
    'agent-conflict',
    'pipeline-run',
  ])
  assert.deepEqual(report.verdict_counts, { claim: 5, refuted: 0, inconclusive: 0, not_checked: 0 })
  for (const row of report.claims_matrix) {
    assert.equal(row.status, 'claim', `${row.claim_id} 应为 claim：${row.summary}`)
    assert.equal(row.required, true, row.claim_id)
    assert.ok(row.evidence_ref, `${row.claim_id} 缺 evidence_ref`)
    assert.equal(row.missing, undefined, `${row.claim_id} 不应带 missing`)
  }
  const { ingest } = buildFor(readSessions(), validateClaims(candidateClaims()))
  assert.deepEqual(
    ingest.manifest.coverage.domains.map((domain) => `${domain.id}=${domain.status}`),
    [
      'conversation=complete',
      'tool-events=complete',
      'file-changes=complete',
      'test-runs=complete',
      'pipeline-runs=complete',
      'multi-agent=complete',
    ],
  )
  assert.equal(ingest.manifest.coverage.status, 'complete')
})

test('candidate 正例: bundle build 出 status=candidate / exit 0，且通过发布门', async () => {
  const dir = tempDir('r2-cand-bundle-')
  const out = join(dir, 'out')
  const { code, stdout, stderr } = await bundleBuild([SESSION_A, SESSION_B], CLAIMS, out)
  assert.equal(code, 0, stderr)
  const bundle = JSON.parse(stdout)
  assert.equal(bundle.status, 'candidate')
  assert.equal(bundle.exit_code, 0)
  assert.equal(bundle.raw_included, false)
  assert.equal(bundle.synthetic, true)
  assert.equal(bundle.producer.version, 'r2.3')
  assert.equal(bundle.digest, contentDigest(omitKey(bundle, 'digest')))
  assert.deepEqual(bundle.evidence_summary.verdict_counts, { claim: 5, refuted: 0, inconclusive: 0, not_checked: 0 })
  assert.equal(bundle.redaction.leak_check.passed, true)
  assert.equal(bundle.redaction.leak_check.findings, 0)
  assert.ok(bundle.limits.some((line) => line.includes('五个核心 verb')))
  assert.ok(bundle.limits.some((line) => line.includes('pipeline-run/*')))

  const { ingest, report } = buildFor(readSessions(), validateClaims(candidateClaims()))
  const checked = validateBundle(bundle, {
    claims: validateClaims(candidateClaims()),
    manifest: ingest.manifest,
    stats: ingest.stats,
    timeline: ingest.timeline,
    raw_values: ingest.raw_values,
  })
  assert.deepEqual(checked.issues, [])
  assert.equal(report.exit_code, 0)
})

test('candidate 正例: 夹具与产物都不含真实原值，leak findings=0', () => {
  const claims = validateClaims(candidateClaims())
  assert.equal(claims.synthetic, true)
  assert.equal(scanLeaks(JSON.stringify(claims)).findings, 0)
  for (const path of [SESSION_A, SESSION_B]) {
    assert.equal(scanLeaks(readFileSync(path, 'utf8')).findings, 0, path)
  }
  const { bundle, ingest } = buildFor(readSessions(), claims)
  assert.equal(scanLeaks(JSON.stringify(bundle), ingest.raw_values).findings, 0)
  // 真实路径/会话原值不得出现在包里。
  for (const raw of ['workspace/alpha', 'workspace/beta', 'sess-cand-a', 'sess-cand-b', 'call-cand-a-patch']) {
    assert.equal(JSON.stringify(bundle).includes(raw), false, raw)
  }
})

test('负控 1: 单会话（无第二个工作区）→ agent-conflict 必须 not_checked', async () => {
  const dir = tempDir('r2-cand-single-')
  const claims = candidateClaims()
  const { report } = buildFor([readFileSync(SESSION_A)], validateClaims(claims))
  const row = report.claims_matrix.find((item) => item.claim_id === 'cand-no-conflict')
  assert.equal(row.status, 'not_checked')
  assert.deepEqual(row.missing, ['multi-agent-export'])
  assert.equal(row.evidence_ref, undefined)
  // 单会话下同一份 claims 的 bundle 必须 blocked，不能 candidate。
  const single = { ...claims, claims: claims.claims }
  const out = join(dir, 'out')
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(single))
  const { code, stdout } = await bundleBuild([SESSION_A], path, out)
  assert.equal(code, 1)
  assert.equal(JSON.parse(stdout).status, 'blocked')
})

test('负控 2: 无 pipeline 事件 → pipeline-run 必须 not_checked，普通工具调用不冒充', async () => {
  const noPipeline = Buffer.from(
    lines(
      {
        type: 'session_meta',
        timestamp: '2026-04-01T00:00:00.000Z',
        payload: { id: 'sess-nopipe-a', cli_version: '0.142.5', timestamp: '2026-04-01T00:00:00.000Z', cwd: 'workspace/gamma' },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:01:00.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the pipeline script' }] },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:02:00.000Z',
        payload: { type: 'function_call', name: 'pipeline', call_id: 'call-nopipe-1', arguments: '{"command":"npm test"}' },
      },
      {
        type: 'response_item',
        timestamp: '2026-04-01T00:03:00.000Z',
        payload: { type: 'function_call_output', call_id: 'call-nopipe-1', output: 'PASS\nExit code: 0' },
      },
    ),
  )
  const claims = validateClaims(candidateClaims())
  const { ingest, report } = buildFor([noPipeline], claims)
  assert.equal(ingest.stats.pipeline_runs, 0, '普通工具调用不得计入流水线事件')
  const pipelineDomain = ingest.manifest.coverage.domains.find((domain) => domain.id === 'pipeline-runs')
  assert.equal(pipelineDomain.status, 'not_applicable')
  const row = report.claims_matrix.find((item) => item.claim_id === 'cand-pipeline-green')
  assert.equal(row.status, 'not_checked')
  assert.deepEqual(row.missing, ['pipeline-events'])
})

test('负控 3: 缺证据（无写入 / 无测试运行）不得 candidate', () => {
  const thin = Buffer.from(
    lines(
      {
        type: 'session_meta',
        timestamp: '2026-05-01T00:00:00.000Z',
        payload: { id: 'sess-thin-a', cli_version: '0.142.5', timestamp: '2026-05-01T00:00:00.000Z', cwd: 'workspace/delta' },
      },
      {
        type: 'session_meta',
        timestamp: '2026-05-02T00:00:00.000Z',
        payload: { id: 'sess-thin-b', cli_version: '0.142.5', timestamp: '2026-05-02T00:00:00.000Z', cwd: 'workspace/epsilon' },
      },
      {
        type: 'response_item',
        timestamp: '2026-05-02T00:01:00.000Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'just chatting' }] },
      },
    ),
  )
  const claims = validateClaims(candidateClaims())
  const { bundle, report } = buildFor([thin], claims)
  assert.equal(bundle.status, 'blocked')
  assert.equal(bundle.exit_code, 1)
  assert.ok(bundle.evidence_summary.verdict_counts.claim < 5)
  const byId = Object.fromEntries(report.claims_matrix.map((row) => [row.claim_id, row]))
  assert.equal(byId['cand-fixed-and-green'].status, 'inconclusive')
  assert.equal(byId['cand-pipeline-green'].status, 'not_checked')
  assert.equal(byId['cand-bounded-rework'].status, 'inconclusive')
})

test('负控 4: 真实 A/B/C claims 仍 5/5 required，单会话/无 pipeline 不硬凑 claim', () => {
  const real = readJson(join(ROOT, 'samples', 'r2-real', 'claims.codex-real.json'))
  const claims = validateClaims(real)
  assert.equal(claims.synthetic, false)
  assert.equal(claims.coverage_policy.required_checks.length, 5)
  const requiredPairs = new Set(claims.claims.filter((claim) => claim.required).map((claim) => `${claim.verb}/${claim.check}`))
  for (const pair of claims.coverage_policy.required_checks) {
    assert.ok(requiredPairs.has(`${pair.verb}/${pair.check}`), `缺少 required=true：${pair.verb}/${pair.check}`)
  }
  const conflict = claims.claims.find((claim) => claim.verb === 'agent-conflict')
  const pipeline = claims.claims.find((claim) => claim.verb === 'pipeline-run')
  // 真实样本是单会话、无 pipeline 事件；claims 里的断言不被改写。
  assert.equal(conflict.assertion_kind, 'absence')
  assert.equal(pipeline.assertion_kind, 'state')
  assert.deepEqual(pipeline.expect, { run: 'completed' })
})

test('负控 6: 多会话但同一工作区 → agent-conflict not_checked(multi-agent-workspace)', () => {
  const sameWorkspace = Buffer.from(
    lines(
      {
        type: 'session_meta',
        timestamp: '2026-06-01T00:00:00.000Z',
        payload: { id: 'sess-same-a', cli_version: '0.142.5', timestamp: '2026-06-01T00:00:00.000Z', cwd: 'workspace/shared' },
      },
      {
        type: 'session_meta',
        timestamp: '2026-06-02T00:00:00.000Z',
        payload: { id: 'sess-same-b', cli_version: '0.142.5', timestamp: '2026-06-02T00:00:00.000Z', cwd: 'workspace/shared' },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-02T00:01:00.000Z',
        payload: { type: 'function_call', name: 'exec_command', call_id: 'call-same-1', arguments: '{"command":"echo ok"}' },
      },
      {
        type: 'response_item',
        timestamp: '2026-06-02T00:02:00.000Z',
        payload: { type: 'function_call_output', call_id: 'call-same-1', output: 'ok\nExit code: 0' },
      },
    ),
  )
  const { ingest, report } = buildFor([sameWorkspace], validateClaims(candidateClaims()))
  assert.equal(ingest.stats.sessions, 2)
  // 域门槛是「≥2 可区分会话 + 工作区可解析」，同一工作区仍可 complete；
  // 但冲突判定必须有 ≥2 个可区分工作区，故主张必须 not_checked。
  const multi = ingest.manifest.coverage.domains.find((domain) => domain.id === 'multi-agent')
  assert.equal(multi.status, 'complete')
  const row = report.claims_matrix.find((item) => item.claim_id === 'cand-no-conflict')
  assert.equal(row.status, 'not_checked')
  assert.deepEqual(row.missing, ['multi-agent-workspace'])
})

test('负控 7: 真实 A 样本重跑——单会话 agent-conflict / 无 pipeline 两态如实不变', async () => {
  // 真实日志只在仓外（%TEMP% / review 目录）；缺失时跳过，不伪造样本。
  const realA = join('D:', 'ProgramData', 'zcode', 'traceproof-review', 'r2-2a', 'session-a.jsonl')
  let bytes
  try {
    bytes = readFileSync(realA)
  } catch {
    return
  }
  const realClaims = readJson(join(ROOT, 'samples', 'r2-real', 'claims.codex-real.json'))
  const claims = validateClaims(realClaims)
  const { report } = buildFor([bytes], claims)
  const byId = Object.fromEntries(report.claims_matrix.map((row) => [row.claim_id, row]))
  assert.equal(byId['codex-real-single-agent'].status, 'not_checked')
  assert.deepEqual(byId['codex-real-single-agent'].missing, ['multi-agent-export'])
  assert.equal(byId['codex-real-pipeline-completed'].status, 'not_checked')
  assert.deepEqual(byId['codex-real-pipeline-completed'].missing, ['pipeline-events'])
  // 既有 claims 的判定语义不变。
  assert.equal(byId['codex-real-no-delete'].status, 'refuted')
  assert.equal(byId['codex-real-tool-totals'].status, 'claim')
  assert.equal(byId['codex-real-fix-verified'].status, 'inconclusive')
})

test('负控 5: 5/5 分母不变——candidate 夹具去掉一对必需检查 → 契约违约 3', async () => {
  const dir = tempDir('r2-cand-3of5-')
  const claims = candidateClaims()
  claims.coverage_policy.required_checks = claims.coverage_policy.required_checks.filter(
    (item) => item.verb !== 'pipeline-run',
  )
  claims.claims = claims.claims.filter((item) => item.verb !== 'pipeline-run')
  const path = join(dir, 'claims.json')
  writeJson(path, rehashClaims(claims))
  const { code, stderr } = await prove([SESSION_A, SESSION_B], path, join(dir, 'out'))
  assert.equal(code, 3)
  assert.match(stderr, /required_checks|五对/)
})
