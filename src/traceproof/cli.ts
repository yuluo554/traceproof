/**
 * traceproof 唯一入口：`traceproof <subcommand> ...`。
 *
 * 子命令只有两个（器官不得自带 CLI / 配置文件 / 输出排版）：
 *
 *   traceproof list [--json]
 *   traceproof check <slug> --input <file|-> [--basis <file>] [--json]
 *
 * 退出码见 `core/ledger.ts`：0 无阻断 / 1 有阻断 / 2 输入不合法 / 3 契约违约。
 *
 * 文件读取只在这里发生：内核（core/*）只接收已解析对象，不碰路径。
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'

import { PRODUCT, VERSION } from './index.js'
import { Basis, NodeMissing } from './core/trace-index.js'
import { ContractError, EXIT_CONTRACT, EXIT_INPUT, EXIT_OK, Report } from './core/ledger.js'
import { allVerbs, get, VerbMissing, verbToJSON } from './core/registry.js'
import { loadBuiltin } from './verbs/index.js'
import { prettyJSON } from './r2/canon.js'
import { buildBundle, requireBundle, serializeBundle } from './r2/bundle.js'
import { readClaimsFile } from './r2/claims.js'
import { R2ContractError, R2InputError } from './r2/errors.js'
import { Aliaser, isValidCaseId, randomAliasKey, scanLeaks } from './r2/ids.js'
import { ingestFiles, scanManifest } from './r2/ingest.js'
import { validateManifest } from './r2/manifest.js'
import { proveCase } from './r2/prove.js'
import { assertOutputDir, discardStaged, publishStaged, writeStaged } from './r2/store.js'
import { verifyBundleFile } from './r2/verify.js'

const HELP = `traceproof —— 取证账本引擎

用法：
  traceproof list [--json]                              列出器官
  traceproof check <slug> --input <file|-> [--basis <f>] [--json]
  traceproof case ingest --input <jsonl> [--input <jsonl> ...] --case-id <id> --out <dir>
                         [--synthetic] [--alias-key <text>] [--json]
  traceproof case prove --input <jsonl> [--input <jsonl> ...] --claims <claims.json> --out <dir>
                        [--synthetic] [--alias-key <text>] [--json]
  traceproof case bundle build --input <jsonl> [--input <jsonl> ...] --claims <claims.json> --out <dir>
                               [--synthetic] [--alias-key <text>] [--json]
  traceproof case bundle verify --bundle <bundle.json> --out <dir>
                                [--input <jsonl> [--input <jsonl> ...]] [--claims <claims.json>]
                                [--manifest <manifest.json>] [--json]
  traceproof --version

退出码：0 无阻断 / 1 有阻断（refuted 或必需主张不可判） / 2 输入不合法 / 3 契约违约`

function readJSON(source: string): unknown {
  const text = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8')
  return JSON.parse(text)
}

function subjectLabel(source: string): string {
  return source === '-' ? '<stdin>' : basename(source)
}

export async function main(argv: readonly string[]): Promise<number> {
  await loadBuiltin()

  if (argv.length === 0) {
    console.log(HELP)
    return EXIT_OK
  }

  const command = argv[0]
  const rest = argv.slice(1)

  if (command === '--version' || command === '-v') {
    console.log(`${PRODUCT} ${VERSION}`)
    return EXIT_OK
  }
  if (command === '--help' || command === '-h') {
    console.log(HELP)
    return EXIT_OK
  }
  if (command === 'list') {
    return cmdList(rest)
  }
  if (command === 'check') {
    return cmdCheck(rest)
  }
  if (command === 'case') {
    return cmdCase(rest)
  }

  process.stderr.write(`未知子命令：${command}\n\n${HELP}\n`)
  return EXIT_INPUT
}

function cmdList(args: readonly string[]): number {
  const asJSON = args.includes('--json')
  const verbs = allVerbs()
  if (asJSON) {
    console.log(JSON.stringify(verbs.map(verbToJSON), null, 2))
    return EXIT_OK
  }
  if (verbs.length === 0) {
    console.log('（未注册任何器官）')
    return EXIT_OK
  }
  for (const verb of verbs) {
    console.log(`${verb.slug.padEnd(28)} ${verb.version.padEnd(10)} ${verb.summary}`)
  }
  return EXIT_OK
}

function cmdCheck(args: readonly string[]): number {
  let slug: string | undefined
  let input: string | undefined
  let basisPath: string | undefined
  let asJSON = false

  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        input: { type: 'string' },
        basis: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    slug = parsed.positionals[0]
    input = parsed.values.input
    basisPath = parsed.values.basis
    asJSON = parsed.values.json === true
  } catch (error) {
    process.stderr.write(`用法错误：${(error as Error).message}\n`)
    return EXIT_INPUT
  }

  if (!slug) {
    process.stderr.write('用法错误：check 需要器官 slug\n')
    return EXIT_INPUT
  }
  if (!input) {
    process.stderr.write('用法错误：check 需要 --input <file|->\n')
    return EXIT_INPUT
  }

  try {
    const verb = get(slug)
    const subject = readJSON(input)
    if (subject === null || typeof subject !== 'object' || Array.isArray(subject)) {
      throw new Error('输入必须是 JSON 对象')
    }
    const record = subject as Record<string, unknown>
    const missing = verb.input_fields.filter((field) => !(field in record))
    if (missing.length > 0) {
      throw new Error(`输入缺少必填字段：${missing.join(', ')}`)
    }
    const basis = basisPath ? Basis.fromObject(readJSON(basisPath)) : Basis.empty()

    const report = new Report({
      product: PRODUCT,
      verb: verb.slug,
      verb_version: verb.version,
      subject: subjectLabel(input),
      records: [...verb.evaluate(record, basis)],
    })

    if (asJSON) {
      console.log(JSON.stringify(report.toJSON(), null, 2))
    } else {
      for (const line of report.lines()) console.log(line)
    }
    return report.exitCode()
  } catch (error) {
    if (
      error instanceof ContractError ||
      error instanceof VerbMissing ||
      error instanceof NodeMissing
    ) {
      process.stderr.write(`${error.name}: ${error.message}\n`)
      return EXIT_CONTRACT
    }
    process.stderr.write(`输入不合法：${(error as Error).message}\n`)
    return EXIT_INPUT
  }
}

function cmdCase(args: readonly string[]): number {
  const sub = args[0]
  if (sub === 'ingest') return cmdIngest(args.slice(1))
  if (sub === 'prove') return cmdProve(args.slice(1))
  if (sub === 'bundle') {
    const action = args[1]
    if (action === 'build') return cmdBundleBuild(args.slice(2))
    if (action === 'verify') return cmdBundleVerify(args.slice(2))
    process.stderr.write('用法错误：case bundle 需要 build / verify\n')
    return EXIT_INPUT
  }
  process.stderr.write('用法错误：case 需要 ingest / prove / bundle\n')
  return EXIT_INPUT
}

function aliasKeyOf(value: string | undefined): Buffer {
  if (value === undefined) return randomAliasKey()
  if (!value.trim()) throw new R2InputError('--alias-key 不能为空')
  return Buffer.from(value, 'utf8')
}

function safeErrorMessage(message: string): string {
  const leak = scanLeaks(message)
  if (leak.findings === 0) return message
  return `（错误信息含敏感类别：${Object.keys(leak.categories).join(' / ')}，已隐去原文）`
}

function reportR2Error(error: unknown): number {
  if (error instanceof R2InputError) {
    process.stderr.write(`输入不合法：${safeErrorMessage(error.message)}\n`)
    return EXIT_INPUT
  }
  if (error instanceof R2ContractError || error instanceof ContractError) {
    process.stderr.write(`契约违约：${safeErrorMessage(error.message)}\n`)
    return EXIT_CONTRACT
  }
  process.stderr.write('输入不合法：未分类错误（细节不回显）\n')
  return EXIT_INPUT
}

function cmdIngest(args: readonly string[]): number {
  let inputs: string[] | undefined
  let caseId: string | undefined
  let out: string | undefined
  let synthetic = false
  let aliasKey: string | undefined
  let asJSON = false
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        input: { type: 'string', multiple: true },
        'case-id': { type: 'string' },
        out: { type: 'string' },
        synthetic: { type: 'boolean', default: false },
        'alias-key': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    inputs = parsed.values.input
    caseId = parsed.values['case-id']
    out = parsed.values.out
    synthetic = parsed.values.synthetic === true
    aliasKey = parsed.values['alias-key']
    asJSON = parsed.values.json === true
  } catch (error) {
    process.stderr.write(`用法错误：${(error as Error).message}\n`)
    return EXIT_INPUT
  }
  if (!inputs || inputs.length === 0 || !caseId || !out) {
    process.stderr.write('用法错误：case ingest 需要 --input / --case-id / --out\n')
    return EXIT_INPUT
  }
  if (!isValidCaseId(caseId)) {
    process.stderr.write('契约违约：case_id 非法或为 Windows 保留名\n')
    return EXIT_CONTRACT
  }
  try {
    assertOutputDir(out)
    const aliaser = new Aliaser(aliasKeyOf(aliasKey))
    const result = ingestFiles(inputs, caseId, synthetic, aliaser)
    const checked = validateManifest(result.manifest)
    if (checked.issues.length > 0 || checked.manifest === null) {
      throw new R2ContractError(`manifest 自检失败：${checked.issues.slice(0, 3).join('；')}`)
    }
    const leak = scanManifest(result.manifest, result.raw_values)
    if (leak.findings > 0) {
      throw new R2ContractError(`泄漏检查未通过（类别：${Object.keys(leak.categories).join(' / ')}）`)
    }
    const staged = writeStaged(out, caseId, 'manifest', prettyJSON(result.manifest))
    try {
      const recheck = validateManifest(JSON.parse(readFileSync(staged, 'utf8')) as unknown)
      if (recheck.issues.length > 0 || recheck.manifest === null) {
        throw new R2ContractError(`暂存件校验失败：${recheck.issues.slice(0, 3).join('；')}`)
      }
      publishStaged(out, caseId, 'manifest')
    } catch (error) {
      discardStaged(out, caseId, 'manifest')
      throw error
    }

    const manifest = result.manifest
    if (asJSON) {
      console.log(JSON.stringify(manifest, null, 2))
    } else {
      console.log(`traceproof case ingest: ${manifest.case_id} (synthetic=${String(manifest.synthetic)})`)
      console.log(
        `source  ${manifest.source.harness} ${manifest.events.lines_total} lines / ${manifest.source.bytes} B / sha256 ${manifest.source.sha256}`,
      )
      console.log(
        `events  parsed=${manifest.events.lines_parsed} blank=${manifest.events.lines_blank} bad=${manifest.events.lines_bad} tools=${manifest.events.tool_use_blocks} pairs=${manifest.events.tool_pairs} unpaired=${manifest.events.tool_unpaired}`,
      )
      console.log(
        `coverage ${manifest.coverage.status} (${manifest.coverage.domains.map((domain) => `${domain.id}=${domain.status}`).join(' ')})`,
      )
      console.log(
        `gaps    ${manifest.gaps.length}${manifest.gaps.length === 0 ? '' : ` (${manifest.gaps.map((gap) => `${gap.code}=${gap.count}`).join(', ')})`}`,
      )
      console.log(`manifest ${manifest.case_id}.manifest.json`)
    }
    return EXIT_OK
  } catch (error) {
    return reportR2Error(error)
  }
}

function cmdProve(args: readonly string[]): number {
  let inputs: string[] | undefined
  let claimsPath: string | undefined
  let out: string | undefined
  let synthetic = false
  let aliasKey: string | undefined
  let asJSON = false
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        input: { type: 'string', multiple: true },
        claims: { type: 'string' },
        out: { type: 'string' },
        synthetic: { type: 'boolean', default: false },
        'alias-key': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    inputs = parsed.values.input
    claimsPath = parsed.values.claims
    out = parsed.values.out
    synthetic = parsed.values.synthetic === true
    aliasKey = parsed.values['alias-key']
    asJSON = parsed.values.json === true
  } catch (error) {
    process.stderr.write(`用法错误：${(error as Error).message}\n`)
    return EXIT_INPUT
  }
  if (!inputs || inputs.length === 0 || !claimsPath || !out) {
    process.stderr.write('用法错误：case prove 需要 --input / --claims / --out\n')
    return EXIT_INPUT
  }
  try {
    const claims = readClaimsFile(claimsPath)
    const aliaser = new Aliaser(aliasKeyOf(aliasKey))
    const result = proveCase(inputs, claims, out, synthetic, aliaser)
    const report = result.report
    if (asJSON) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`traceproof case prove: ${report.case_id} (synthetic=${String(report.synthetic)})`)
      for (const row of report.claims_matrix) {
        const where =
          row.evidence_ref === undefined
            ? `missing=${(row.missing ?? []).join(',')}`
            : row.evidence_ref.kind === 'node'
              ? row.evidence_ref.event_id
              : `${row.evidence_ref.session}#${row.evidence_ref.turn_from}-${row.evidence_ref.turn_to}`
        console.log(`[${row.status}] ${row.claim_id} — ${row.summary} :: ${where}`)
      }
      console.log(`verbs ${report.verbs_run.join(', ')}`)
      console.log(
        `合计 ${report.claims_matrix.length} 条（claim=${report.verdict_counts.claim} refuted=${report.verdict_counts.refuted} inconclusive=${report.verdict_counts.inconclusive} not_checked=${report.verdict_counts.not_checked}）`,
      )
      console.log(`manifest ${report.case_id}.manifest.json`)
    }
    return report.exit_code
  } catch (error) {
    return reportR2Error(error)
  }
}

function cmdBundleBuild(args: readonly string[]): number {
  let inputs: string[] | undefined
  let claimsPath: string | undefined
  let out: string | undefined
  let synthetic = false
  let aliasKey: string | undefined
  let asJSON = false
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        input: { type: 'string', multiple: true },
        claims: { type: 'string' },
        out: { type: 'string' },
        synthetic: { type: 'boolean', default: false },
        'alias-key': { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    inputs = parsed.values.input
    claimsPath = parsed.values.claims
    out = parsed.values.out
    synthetic = parsed.values.synthetic === true
    aliasKey = parsed.values['alias-key']
    asJSON = parsed.values.json === true
  } catch (error) {
    process.stderr.write(`用法错误：${(error as Error).message}\n`)
    return EXIT_INPUT
  }
  if (!inputs || inputs.length === 0 || !claimsPath || !out) {
    process.stderr.write('用法错误：case bundle build 需要 --input / --claims / --out\n')
    return EXIT_INPUT
  }
  try {
    const claims = readClaimsFile(claimsPath)
    const aliaser = new Aliaser(aliasKeyOf(aliasKey))
    const result = proveCase(inputs, claims, out, synthetic, aliaser)
    const bundle = buildBundle(result, claims)
    const context = {
      claims,
      manifest: result.manifest,
      stats: result.ingest.stats,
      timeline: result.ingest.timeline,
      raw_values: result.ingest.raw_values,
    }
    const checked = requireBundle(bundle, context)
    const staged = writeStaged(out, claims.case_id, 'bundle', serializeBundle(checked))
    try {
      const recheck = requireBundle(JSON.parse(readFileSync(staged, 'utf8')) as unknown, context)
      publishStaged(out, claims.case_id, 'bundle')
      void recheck
    } catch (error) {
      discardStaged(out, claims.case_id, 'bundle')
      throw error
    }

    if (asJSON) {
      console.log(JSON.stringify(checked, null, 2))
    } else {
      const counts = checked.evidence_summary.verdict_counts
      console.log(`traceproof case bundle build: ${checked.case_id} (synthetic=${String(checked.synthetic)})`)
      console.log(`status  ${checked.status} / exit ${checked.exit_code}`)
      console.log(
        `timeline ${checked.timeline.event_count} events / matrix ${checked.claims_matrix.length} rows (claim=${counts.claim} refuted=${counts.refuted} inconclusive=${counts.inconclusive} not_checked=${counts.not_checked})`,
      )
      console.log(
        `coverage ${checked.coverage.status} (${checked.coverage.domains.map((domain) => `${domain.id}=${domain.status}`).join(' ')})`,
      )
      console.log(`bundle ${checked.case_id}.bundle.json`)
    }
    return checked.exit_code
  } catch (error) {
    return reportR2Error(error)
  }
}

function cmdBundleVerify(args: readonly string[]): number {
  let bundlePath: string | undefined
  let out: string | undefined
  let inputs: string[] | undefined
  let claimsPath: string | undefined
  let manifestPath: string | undefined
  let asJSON = false
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        bundle: { type: 'string' },
        out: { type: 'string' },
        input: { type: 'string', multiple: true },
        claims: { type: 'string' },
        manifest: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    bundlePath = parsed.values.bundle
    out = parsed.values.out
    inputs = parsed.values.input
    claimsPath = parsed.values.claims
    manifestPath = parsed.values.manifest
    asJSON = parsed.values.json === true
  } catch (error) {
    process.stderr.write(`用法错误：${(error as Error).message}\n`)
    return EXIT_INPUT
  }
  if (!bundlePath || !out) {
    process.stderr.write('用法错误：case bundle verify 需要 --bundle / --out\n')
    return EXIT_INPUT
  }
  try {
    const result = verifyBundleFile(bundlePath, out, {
      ...(inputs === undefined ? {} : { inputPaths: inputs }),
      ...(claimsPath === undefined ? {} : { claimsPath }),
      ...(manifestPath === undefined ? {} : { manifestPath }),
    })
    const report = result.report
    if (asJSON) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`traceproof case bundle verify: ${report.case_id}`)
      console.log(`scope   ${report.scope} / full_recompute ${String(report.recompute.full_recompute)}`)
      console.log(
        `checks  integrity=${report.integrity.status} semantics=${report.semantics.status} result=${report.result} exit=${report.exit_code}`,
      )
      const first = report.integrity.first_divergence ?? report.semantics.first_divergence
      if (first !== null) {
        console.log(`first   ${first.path} (expected=${first.expected} actual=${first.actual})`)
      }
      console.log(`bundle  sha256 ${report.input_declaration.bundle_sha256}`)
      console.log(`verify  ${report.case_id}.verify.json`)
    }
    return report.exit_code
  } catch (error) {
    return reportR2Error(error)
  }
}