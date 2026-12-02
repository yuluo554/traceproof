/**
 * G7 硬门：64 个数据资产逐文件 sha256 与开工基线清单相等。
 * 清单来自审计方捕获的 data-manifest.txt，原样作为测试夹具保存。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FROZEN_DATA } from '../src/data/index.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const manifest = readFileSync(join(ROOT, 'test/fixtures/data-assets.sha256.txt'), 'utf8')
  .trim()
  .split('\n')

test('G7: 64 个数据资产 sha256 与基线清单逐项相等', () => {
  assert.equal(manifest.length, 64)
  for (const line of manifest) {
    const [expected, rel] = line.trim().split(/ +\*/)
    const actual = createHash('sha256').update(readFileSync(join(ROOT, rel))).digest('hex')
    assert.equal(actual, expected, `${rel} sha256 漂移`)
  }
})

test('G7: 7 个内置规则 JSON 全部落在冻结索引且可读', () => {
  let count = 0
  for (const [slug, files] of Object.entries(FROZEN_DATA)) {
    for (const file of files) {
      const text = readFileSync(join(ROOT, 'src/traceproof/verbs', slug, 'data', file), 'utf8')
      assert.deepEqual(JSON.parse(text).constructor, Object)
      count++
    }
  }
  assert.equal(count, 7)
})
