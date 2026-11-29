/**
 * R2 落盘边界：目录白名单 + `.staging` 先写、校验后发布。
 *
 * 输出目录只允许四类最终件：`<id>.manifest.json` / `.claims.json` /
 * `.bundle.json` / `.verify.json`，以及同名文件的 `.staging/` 暂存目录。
 * 其它后缀一律视为夹带（原始日志、截图、临时文件）。
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { R2ContractError } from './errors.js'

export const SUFFIXES = ['manifest', 'claims', 'bundle', 'verify'] as const
export type ObjectSuffix = (typeof SUFFIXES)[number]

const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:manifest|claims|bundle|verify)\.json$/

function assertEntry(name: string, kind: 'file' | 'dir'): void {
  if (name === '.staging' && kind === 'dir') return
  if (kind === 'file' && FILE_PATTERN.test(name)) return
  throw new R2ContractError(`输出目录含契约外条目：${name}`)
}

/** 目录不存在则放行（发布时创建）；存在则只允许四类后缀与 `.staging/`。 */
export function assertOutputDir(out: string): void {
  if (!existsSync(out)) return
  const stat = lstatSync(out)
  if (!stat.isDirectory()) throw new R2ContractError('--out 必须是目录')
  for (const entry of readdirSync(out, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      assertEntry(entry.name, 'dir')
      const staging = join(out, entry.name)
      for (const nested of readdirSync(staging, { withFileTypes: true })) {
        if (nested.isDirectory()) throw new R2ContractError(`暂存目录不允许子目录：${nested.name}`)
        assertEntry(nested.name, 'file')
      }
      continue
    }
    if (!entry.isFile()) throw new R2ContractError(`输出目录含非文件条目：${entry.name}`)
    assertEntry(entry.name, 'file')
  }
}

export function objectName(caseId: string, suffix: ObjectSuffix): string {
  return `${caseId}.${suffix}.json`
}

export function stagingPath(out: string, caseId: string, suffix: ObjectSuffix): string {
  return join(out, '.staging', objectName(caseId, suffix))
}

export function finalPath(out: string, caseId: string, suffix: ObjectSuffix): string {
  return join(out, objectName(caseId, suffix))
}

/** 只写暂存件；返回暂存路径。调用方负责校验后再 `publishStaged`。 */
export function writeStaged(out: string, caseId: string, suffix: ObjectSuffix, text: string): string {
  const stagingDir = join(out, '.staging')
  mkdirSync(stagingDir, { recursive: true })
  const path = stagingPath(out, caseId, suffix)
  writeFileSync(path, text, 'utf8')
  return path
}

/** 校验通过后原样改名；已存在的最终件先移除（Windows rename 不覆盖）。 */
export function publishStaged(out: string, caseId: string, suffix: ObjectSuffix): string {
  const source = stagingPath(out, caseId, suffix)
  const target = finalPath(out, caseId, suffix)
  if (existsSync(target)) rmSync(target, { force: true })
  renameSync(source, target)
  return target
}

export function discardStaged(out: string, caseId: string, suffix: ObjectSuffix): void {
  rmSync(stagingPath(out, caseId, suffix), { force: true })
}