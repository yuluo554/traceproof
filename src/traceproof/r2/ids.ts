/**
 * R2 的 ID、别名与泄漏检查。
 *
 * - `case_id` 与嵌套引用 ID：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，且拒绝 Windows
 *   保留设备名（任意大小写，含「保留名 + 扩展名」）；
 * - 别名 = `HMAC-SHA256(key, "<kind>:<原值>")` 前 12 位十六进制 + 两字母类别前缀；
 *   key 只存在于生成进程内，不写入任何对象；
 * - 泄漏检查只输出类别与计数，不回显命中值。
 */

import { createHmac, randomBytes } from 'node:crypto'

export const CASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RESERVED_DEVICE =
  /^([Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Mm][1-9]|[Ll][Pp][Tt][1-9])(\..*)?$/

export function isValidCaseId(value: string): boolean {
  return CASE_ID_PATTERN.test(value) && !RESERVED_DEVICE.test(value)
}

export type AliasCategory =
  | 'session'
  | 'tool'
  | 'file'
  | 'event'
  | 'uuid'
  | 'email'
  | 'secret'
  | 'account'

const PREFIX: Readonly<Record<AliasCategory, string>> = Object.freeze({
  session: 'se',
  tool: 'tc',
  file: 'fi',
  event: 'ev',
  uuid: 'uu',
  email: 'em',
  secret: 'sc',
  account: 'ac',
})

export function randomAliasKey(): Buffer {
  return randomBytes(32)
}

/** 路径别名前做分隔符归一：同一文件的正/反斜杠引用对齐到同一别名。 */
function normalizePath(value: string): string {
  return value.replace(/\\/g, '/')
}

export class Aliaser {
  private readonly key: Buffer

  constructor(key: Buffer | string) {
    this.key = typeof key === 'string' ? Buffer.from(key, 'utf8') : key
    if (this.key.length === 0) throw new Error('alias key 不能为空')
  }

  alias(category: AliasCategory, kind: string, value: string): string {
    const digest = createHmac('sha256', this.key)
      .update(`${kind}:${value}`, 'utf8')
      .digest('hex')
      .slice(0, 12)
    return `${PREFIX[category]}-${digest}`
  }

  session(value: string): string {
    return this.alias('session', 'session', value)
  }

  tool(value: string): string {
    return this.alias('tool', 'tool', value)
  }

  file(value: string): string {
    return this.alias('file', 'file', normalizePath(value))
  }

  event(token: string): string {
    return this.alias('event', 'event', token)
  }

  uuid(value: string): string {
    return this.alias('uuid', 'uuid', value.toLowerCase())
  }

  email(value: string): string {
    return this.alias('email', 'email', value.toLowerCase())
  }

  secret(value: string): string {
    return this.alias('secret', 'secret', value)
  }

  account(value: string): string {
    return this.alias('account', 'account', value)
  }
}

const SCRUB_PATTERNS: ReadonlyArray<{
  category: AliasCategory
  leak: string
  source: string
  flags: string
}> = [
  { category: 'secret', leak: 'secret_pem', source: '-----BEGIN [A-Z ]*PRIVATE KEY-----', flags: 'g' },
  { category: 'secret', leak: 'secret_sk', source: '\\bsk-[A-Za-z0-9_-]{8,}', flags: 'g' },
  { category: 'secret', leak: 'secret_ghp', source: '\\bghp_[A-Za-z0-9]{20,}', flags: 'g' },
  { category: 'secret', leak: 'secret_akia', source: '\\bAKIA[0-9A-Z]{16}\\b', flags: 'g' },
  { category: 'secret', leak: 'secret_xox', source: '\\bxox[baprs]-[A-Za-z0-9-]{10,}', flags: 'g' },
  {
    category: 'secret',
    leak: 'secret_api_key',
    source: '\\b(?:api[_-]?key|apikey)\\s*[:=]\\s*["\']?[A-Za-z0-9_\\-]{8,}',
    flags: 'gi',
  },
  { category: 'email', leak: 'email', source: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', flags: 'g' },
  { category: 'file', leak: 'abs_path_win', source: '[A-Za-z]:\\\\[^\\s"\'<>|]+', flags: 'g' },
  {
    category: 'file',
    leak: 'abs_path_posix',
    source: '(^|[\\s"\'=(:,])(\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+)',
    flags: 'g',
  },
  {
    category: 'uuid',
    leak: 'uuid',
    source: '\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b',
    flags: 'gi',
  },
]

/** 把消息文本/命令里的邮箱、绝对路径、密钥形态、UUID 原位替换为别名。 */
export function scrubText(text: string, aliaser: Aliaser): string {
  if (!text) return text
  let output = text
  for (const pattern of SCRUB_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags)
    output = output.replace(regex, (...args: unknown[]) => {
      const match = String(args[0])
      // POSIX 路径规则带一个前缀捕获组：保留前缀，只替换路径本体。
      const prefix = pattern.source.startsWith('(^|') ? String(args[1] ?? '') : ''
      const value = prefix ? String(args[2] ?? '') : match
      return `${prefix}${aliaser.alias(pattern.category, pattern.category, value)}`
    })
  }
  return output
}

export interface LeakScan {
  readonly findings: number
  readonly categories: Readonly<Record<string, number>>
}

/** 对输出文本做类别扫描 + 原始值包含检查；不返回任何命中值。 */
export function scanLeaks(text: string, rawValues: readonly string[] = []): LeakScan {
  const categories: Record<string, number> = {}
  let findings = 0
  for (const pattern of SCRUB_PATTERNS) {
    const regex = new RegExp(pattern.source, pattern.flags)
    const matches = text.match(regex)
    if (matches === null || matches.length === 0) continue
    categories[pattern.leak] = (categories[pattern.leak] ?? 0) + matches.length
    findings += matches.length
  }
  for (const raw of rawValues) {
    if (raw.length < 6) continue
    if (text.includes(raw)) {
      categories.raw_value = (categories.raw_value ?? 0) + 1
      findings += 1
    }
  }
  return { findings, categories: Object.freeze(categories) }
}

/** 事件类型/内容块类型 → schema 允许的小写键（未知形态统一归 `unknown`）。 */
export function normalizeToken(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown'
  const lowered = raw.trim().toLowerCase()
  if (!lowered) return 'unknown'
  const cleaned = lowered.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!cleaned) return 'unknown'
  return /^[a-z]/.test(cleaned) ? cleaned : `t-${cleaned}`
}