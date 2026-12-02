/**
 * IO 边界：CLI 只通过本模块读文件，内核（core/）不碰路径。
 */
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'

export function readJSON(source) {
  const text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8')
  return JSON.parse(text)
}

export function subjectLabel(source) {
  return source === '-' ? '<stdin>' : basename(source)
}
