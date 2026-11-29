/**
 * R2 契约层的规范化与摘要。
 *
 * 四对象的 digest 都是「去掉 digest 字段后的 canonical JSON」的 sha256；
 * canonical JSON 的规则只有三条：对象键按 UTF-16 码元排序、数组保持顺序、
 * 标量用 JSON.stringify。空对象/空数组同样参与序列化。
 */

import { createHash } from 'node:crypto'

export function canonicalJSON(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJSON(item)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>
    const keys = Object.keys(source).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJSON(source[key])}`).join(',')}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('canonicalJSON: 不支持的值')
  return encoded
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/** `sha256:<64hex>`，四对象 digest 的共同形态。 */
export function contentDigest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJSON(value))}`
}

/** 去掉顶层某键后再算 digest（manifest 去 integrity / claims 去 digest 等）。 */
export function digestOf(value: Record<string, unknown>, omit: string): string {
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (key !== omit) copy[key] = value[key]
  }
  return contentDigest(copy)
}

export function omitKey(value: Record<string, unknown>, omit: string): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (key !== omit) copy[key] = value[key]
  }
  return copy
}

/** 确定性 JSON 文本：两空格缩进 + 末尾换行；键顺序由对象构造顺序决定。 */
export function prettyJSON(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}