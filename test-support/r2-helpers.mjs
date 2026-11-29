/**
 * R2 测试的共享工具：临时目录、CLI 捕获、claims 重算 digest、样本路径。
 *
 * 不在源码里拼任何形似凭据的字面量；合成样本的假值只存在于
 * `samples/r2-contract/session.synthetic.jsonl`，测试只读不写。
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { main } from '../lib/traceproof/cli.js'
import { contentDigest } from '../lib/traceproof/r2/canon.js'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const SAMPLE_JSONL = join(ROOT, 'samples', 'r2-contract', 'session.synthetic.jsonl')
export const CLAIMS_JSON = join(ROOT, 'samples', 'r2-contract', 'claims.example.json')
export const CONNECTED_CLAIMS_JSON = join(ROOT, 'samples', 'r2-contract', 'claims.connected.json')
export const SAMPLE_CASE_ID = 'tp-r2-synthetic-0001'
export const ALIAS_KEY = 'r2-test-alias-key'

export function sampleBytes() {
  return readFileSync(SAMPLE_JSONL)
}

export function sampleClaims() {
  return JSON.parse(readFileSync(CLAIMS_JSON, 'utf8'))
}

export function connectedClaims() {
  return JSON.parse(readFileSync(CONNECTED_CLAIMS_JSON, 'utf8'))
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function tempDir(prefix = 'r2-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function writeText(path, text) {
  writeFileSync(path, text, 'utf8')
}

export function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export function rehashClaims(claims) {
  const copy = JSON.parse(JSON.stringify(claims))
  delete copy.digest
  copy.digest = contentDigest(copy)
  return copy
}

export async function captureMain(args) {
  const stdout = []
  const stderr = []
  const originalLog = console.log
  const originalWrite = process.stderr.write
  console.log = (...items) => {
    stdout.push(items.map((item) => String(item)).join(' '))
  }
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk))
    return true
  }
  try {
    const code = await main(args)
    return { code, stdout: stdout.join('\n'), stderr: stderr.join('') }
  } finally {
    console.log = originalLog
    process.stderr.write = originalWrite
  }
}

export function lines(...records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

export function claudeBase(overrides = {}) {
  return {
    type: 'user',
    uuid: '11111111-2222-4333-8444-555555555555',
    parentUuid: null,
    sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    timestamp: '2026-11-29T00:00:01.000Z',
    cwd: 'workspace/demo',
    version: '2.1.280',
    ...overrides,
  }
}

export function claudeUser(text, overrides = {}) {
  return claudeBase({
    type: 'user',
    message: { role: 'user', content: text },
    ...overrides,
  })
}

export function claudeToolUse(name, id, input, overrides = {}) {
  return claudeBase({
    type: 'assistant',
    uuid: overrides.uuid ?? '22222222-3333-4444-8555-666666666666',
    parentUuid: '11111111-2222-4333-8444-555555555555',
    message: {
      role: 'assistant',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [{ type: 'tool_use', id, name, input }],
    },
    ...overrides,
  })
}

export function claudeToolResult(id, text, isError, overrides = {}) {
  return claudeBase({
    type: 'user',
    uuid: overrides.uuid ?? '33333333-4444-4555-8666-777777777777',
    parentUuid: '22222222-3333-4444-8555-666666666666',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }],
    },
    ...overrides,
  })
}

export function readOnlySessionLines() {
  return lines(
    claudeUser('bug: please inspect the file'),
    claudeToolUse('Read', 'toolu_01ReadOnly', { file_path: 'workspace/demo/src/calc.ts' }, {
      uuid: '22222222-3333-4444-8555-666666666666',
    }),
    claudeToolResult('toolu_01ReadOnly', 'file content', false, {
      timestamp: '2026-11-29T00:00:03.000Z',
      uuid: '33333333-4444-4555-8666-777777777777',
    }),
  )
}

/**
 * 运行时拼出负控值：仓库文本里不出现完整的 `sk-` / 盘符绝对路径 / `/home/`
 * 形态，避免被 `scripts/desensitize-audit.mjs` 的发布门判为泄漏。
 */
export function sensitiveValues() {
  const email = `${['qa', 'bot'].join('.')}@${['example', 'com'].join('.')}`
  const absPath = ['C', ':', '\\Users', '\\r2-user', '\\workspace', '\\demo'].join('')
  const posixPath = ['', 'home', 'r2', 'demo'].join('/')
  const secret = ['sk', '-', 'fakeR2NegativeControl', '000000000000'].join('')
  const account = ['r2', 'user'].join('-')
  return { email, absPath, posixPath, secret, account }
}

/** 把入仓样例的惰性占位符在运行时替换成完整负控值（按 JSON 字符串转义）。 */
export function runtimeSensitiveSampleText() {
  const { email, absPath, secret } = sensitiveValues()
  const escape = (value) => JSON.stringify(value).slice(1, -1)
  return readFileSync(SAMPLE_JSONL, 'utf8')
    .replaceAll('<EMAIL>', escape(email))
    .replaceAll('<ABS_PATH>', escape(absPath))
    .replaceAll('<SECRET>', escape(secret))
}