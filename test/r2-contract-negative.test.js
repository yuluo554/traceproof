/**
 * R2.0 fix1 的 14 负例中与 manifest/claims 相关的六项，迁为产品测试：
 *  01 manifest 缺 source sha256
 *  02 manifest 未知 harness
 *  05 claims duplicate claim_id
 *  06 claims 必需主张缺 verb
 *  12 claims case_id CON
 *  13 manifest multi-agent=complete 但 observed=1
 *
 * bundle/verify 的其余负例按任务留到 R2.1b；本文件同时锁文件名/ID 与目录白名单。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { Aliaser, isValidCaseId } from '../lib/traceproof/r2/ids.js'
import { ingestBytes } from '../lib/traceproof/r2/ingest.js'
import { validateManifest } from '../lib/traceproof/r2/manifest.js'
import { validateClaims } from '../lib/traceproof/r2/claims.js'
import { loadSchema, validateNamed } from '../lib/traceproof/r2/schema.js'
import {
  assertOutputDir,
  objectName,
  stagingPath,
} from '../lib/traceproof/r2/store.js'
import {
  ALIAS_KEY,
  SAMPLE_CASE_ID,
  rehashClaims,
  sampleBytes,
  sampleClaims,
  tempDir,
} from '../test-support/r2-helpers.mjs'

function sampleManifest() {
  return ingestBytes(sampleBytes(), SAMPLE_CASE_ID, true, new Aliaser(ALIAS_KEY)).manifest
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

test('negative 01: manifest 缺 source.sha256 被 schema 拒绝', () => {
  const manifest = clone(sampleManifest())
  delete manifest.source.sha256
  const issues = validateNamed('trace-manifest', manifest)
  assert.ok(issues.length > 0)
  assert.ok(issues.some((issue) => issue.message.includes('sha256')))
  assert.ok(validateManifest(manifest).issues.length > 0)
})

test('negative 02: manifest 未知 harness 被 schema 拒绝', () => {
  const manifest = clone(sampleManifest())
  manifest.source.harness = 'gemini'
  const issues = validateNamed('trace-manifest', manifest)
  assert.ok(issues.some((issue) => issue.message.includes('gemini') || issue.message.includes('枚举')))
})

test('negative 05: claims duplicate claim_id 被语义检查拒绝', () => {
  const claims = sampleClaims()
  claims.claims.push(clone(claims.claims[0]))
  const rehashed = rehashClaims(claims)
  assert.throws(() => validateClaims(rehashed), /claim_id 重复/)
})

test('negative 06: claims 必需主张缺 verb 被 schema 拒绝', () => {
  const claims = sampleClaims()
  delete claims.claims[0].verb
  const rehashed = rehashClaims(claims)
  const issues = validateNamed('claims', rehashed)
  assert.ok(issues.some((issue) => issue.message.includes('verb')))
  assert.throws(() => validateClaims(rehashed), /schema/)
})

test('negative 12: claims case_id CON / CON.txt / LPT9.x 被 schema 拒绝', () => {
  for (const bad of ['CON', 'CON.txt', 'LPT9.x']) {
    const claims = sampleClaims()
    claims.case_id = bad
    const rehashed = rehashClaims(claims)
    const issues = validateNamed('claims', rehashed)
    assert.ok(issues.length > 0, bad)
    assert.throws(() => validateClaims(rehashed), /schema|case_id/)
  }
})

test('negative 13: manifest multi-agent=complete 且 observed=1 被 schema 拒绝', () => {
  const manifest = clone(sampleManifest())
  const multi = manifest.coverage.domains.find((domain) => domain.id === 'multi-agent')
  multi.status = 'complete'
  multi.observed = 1
  const issues = validateNamed('trace-manifest', manifest)
  assert.ok(issues.length > 0)
  assert.ok(issues.some((issue) => issue.path.includes('observed') || issue.message.includes('2')))
})

test('filename: 四类后缀同一 basename，且 staging 与最终件同名', () => {
  const dir = tempDir('r2-name-')
  for (const suffix of ['manifest', 'claims', 'bundle', 'verify']) {
    writeFileSync(join(dir, objectName('case-1', suffix)), '{}', 'utf8')
  }
  mkdirSync(join(dir, '.staging'), { recursive: true })
  writeFileSync(stagingPath(dir, 'case-1', 'bundle'), '{}', 'utf8')
  assert.doesNotThrow(() => assertOutputDir(dir))
  assert.equal(objectName('case-1', 'manifest'), 'case-1.manifest.json')
  assert.equal(stagingPath(dir, 'case-1', 'bundle'), join(dir, '.staging', 'case-1.bundle.json'))
  assert.equal(objectName('case-1', 'manifest').includes(':'), false)
})

test('filename: 其它后缀 / 非约定字符 / 暂存目录杂项都被目录白名单拒绝', () => {
  const evil = tempDir('r2-name-evil-')
  writeFileSync(join(evil, 'evil.txt'), 'x', 'utf8')
  assert.throws(() => assertOutputDir(evil), /契约外条目/)

  // Windows 不允许文件名含冒号；用分号覆盖「四类后缀之外的 basename 字符」，
  // 冒号规则由 objectName 的固定拼装与 §9 文档保证。
  const odd = tempDir('r2-name-odd-')
  writeFileSync(join(odd, 'case;1.manifest.json'), '{}', 'utf8')
  assert.throws(() => assertOutputDir(odd), /契约外条目/)

  const staging = tempDir('r2-name-staging-')
  mkdirSync(join(staging, '.staging'), { recursive: true })
  writeFileSync(join(staging, '.staging', 'raw.log'), 'x', 'utf8')
  assert.throws(() => assertOutputDir(staging), /契约外条目/)
})

test('reserved-name: CONTRACT-001 / COM10 / NULL_POINT 通过，保留名拒绝', () => {
  for (const valid of ['CONTRACT-001', 'COM10', 'NULL_POINT']) assert.equal(isValidCaseId(valid), true)
  for (const bad of ['CON', 'con', 'PrN', 'aUx', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'CON.txt', 'LPT9.x']) {
    assert.equal(isValidCaseId(bad), false, bad)
  }
})

test('schema: 四份 schema 均可加载且 claims 正例通过 draft-07 子集', () => {
  for (const name of ['trace-manifest', 'claims', 'evidence-bundle', 'bundle-verify']) {
    const schema = loadSchema(name)
    assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#')
    assert.equal(schema.type, 'object')
  }
  assert.deepEqual(validateNamed('claims', sampleClaims()), [])
})