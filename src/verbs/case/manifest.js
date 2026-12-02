/**
 * trace-manifest 的运行期校验：schema + 语义 + digest。
 *
 * schema 只保证字段形态；这里补四条账本等式与覆盖一致性：
 *  - `parsed + blank + bad = total`；
 *  - `tool_use - pairs = unpaired`；
 *  - 六域恰好各一次，`coverage.status` 与各域一致；
 *  - `multi-agent` 的 observed 等于会话数，且 complete 需要 ≥2。
 */
import { contentDigest, omitKey } from './canon.js';
import { R2ContractError } from './errors.js';
import { validateNamed } from './schema.js';
const DOMAIN_IDS = [
    'conversation',
    'tool-events',
    'file-changes',
    'test-runs',
    'pipeline-runs',
    'multi-agent',
];
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function validateManifest(value) {
    const issues = [];
    for (const issue of validateNamed('trace-manifest', value)) {
        issues.push(`${issue.path}: ${issue.message}`);
    }
    if (issues.length > 0 || !isObject(value))
        return { issues, manifest: null };
    const manifest = value;
    const events = manifest.events;
    const total = Number(events.lines_total);
    const parsed = Number(events.lines_parsed);
    const blank = Number(events.lines_blank);
    const bad = Number(events.lines_bad);
    if (parsed + blank + bad !== total) {
        issues.push('events: parsed + blank + bad 不等于 lines_total');
    }
    const uses = Number(events.tool_use_blocks);
    const results = Number(events.tool_result_blocks);
    const pairs = Number(events.tool_pairs);
    const unpaired = Number(events.tool_unpaired);
    if (uses - pairs !== unpaired)
        issues.push('events: tool_use_blocks - tool_pairs 不等于 tool_unpaired');
    if (pairs > uses || pairs > results)
        issues.push('events: tool_pairs 不能大于 use/result 块数');
    const domains = manifest.coverage.domains;
    const ids = domains.map((domain) => String(domain.id));
    if (ids.length !== 6 || new Set(ids).size !== 6)
        issues.push('coverage: 六域必须各出现一次');
    for (const id of DOMAIN_IDS) {
        if (!ids.includes(id))
            issues.push(`coverage: 缺少域 ${id}`);
    }
    const allComplete = domains.every((domain) => domain.status === 'complete');
    if ((manifest.coverage.status === 'complete') !== allComplete) {
        issues.push('coverage: status 与六域状态不一致');
    }
    const multi = domains.find((domain) => domain.id === 'multi-agent');
    if (multi !== undefined) {
        if (Number(multi.observed) !== Number(manifest.events.sessions)) {
            issues.push('coverage: multi-agent.observed 必须等于 events.sessions');
        }
        if (multi.status === 'complete' && Number(multi.observed) < 2) {
            issues.push('coverage: multi-agent=complete 需要 observed>=2');
        }
    }
    const range = manifest.events.time_range;
    if (range !== null && range.start > range.end)
        issues.push('events: time_range.start 晚于 end');
    const expectedReader = manifest.source.harness === 'claude' ? 'claude-jsonl' : 'codex-jsonl';
    if (manifest.reader.id !== expectedReader)
        issues.push('reader: id 与 source.harness 不一致');
    const inputs = manifest.source.inputs;
    if (!Array.isArray(inputs) || inputs.length === 0) {
        issues.push('source: inputs 不能为空');
    }
    else {
        let bytesSum = 0;
        let turnsSum = 0;
        let sessionsSum = 0;
        const shas = new Set();
        for (const [index, input] of inputs.entries()) {
            const inputBytes = Number(input.bytes);
            const inputTurns = Number(input.turns);
            const inputSessions = Number(input.sessions);
            const sha = String(input.sha256);
            if (!Number.isInteger(inputBytes) || inputBytes < 0)
                issues.push(`source.inputs[${index}]: bytes 非法`);
            if (!Number.isInteger(inputTurns) || inputTurns < 0)
                issues.push(`source.inputs[${index}]: turns 非法`);
            if (!Number.isInteger(inputSessions) || inputSessions < 0)
                issues.push(`source.inputs[${index}]: sessions 非法`);
            if (shas.has(sha))
                issues.push(`source.inputs[${index}]: sha256 重复（同一输入不得重复计数）`);
            shas.add(sha);
            bytesSum += inputBytes;
            turnsSum += inputTurns;
            sessionsSum += inputSessions;
        }
        if (bytesSum !== Number(manifest.source.bytes)) {
            issues.push('source: inputs 字节和必须等于 source.bytes');
        }
        if (turnsSum !== Number(events.turns)) {
            issues.push('source: inputs 轮次和必须等于 events.turns（不得把多会话混成单会话统计）');
        }
        if (sessionsSum < Number(events.sessions)) {
            issues.push('source: inputs 会话数之和不能小于 events.sessions');
        }
        for (const [index, input] of inputs.entries()) {
            if (Number(input.sessions) > Number(events.sessions)) {
                issues.push(`source.inputs[${index}]: 单输入会话数不能大于 events.sessions`);
            }
        }
    }
    const codes = manifest.gaps.map((gap) => gap.code);
    if (new Set(codes).size !== codes.length)
        issues.push('gaps: code 重复（应按 code 合并计数）');
    const digest = contentDigest(omitKey(value, 'integrity'));
    if (manifest.integrity.digest !== digest)
        issues.push('integrity: digest 与 canonical JSON 不符');
    return { issues, manifest: issues.length === 0 ? manifest : null };
}
export function requireManifest(value) {
    const result = validateManifest(value);
    if (result.issues.length > 0 || result.manifest === null) {
        throw new R2ContractError(`manifest 校验失败：${result.issues.slice(0, 3).join('；')}`);
    }
    return result.manifest;
}
