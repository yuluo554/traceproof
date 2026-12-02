/**
 * tool-ops-attribution · 规则包装载与门控（迁移自源仓 `config.py`）。
 *
 * 源仓从 `data/rules/` 读三件套（thresholds / params / failure_patterns）；
 * 器官把三份数据随模块导入（`import … with { type: 'json' }`），运行期不读文件。
 *
 * 门控（源仓 K10）：失败模式规则**同时**满足 `status === "verified"` 与
 * `verified_samples` 非空才进计算路径；其余规则落 `other`，并在产出里逐条列出原因。
 * 规则包结构非法 → `RulePackError`（唯一入口映射退出码 2），不静默扫出空结果。
 */
import paramsData from '../../traceproof/verbs/tool-ops-attribution/data/params.json' with { type: 'json' };
import thresholdsData from '../../traceproof/verbs/tool-ops-attribution/data/thresholds.json' with { type: 'json' };
import patternsData from '../../traceproof/verbs/tool-ops-attribution/data/failure-patterns.json' with { type: 'json' };
import { isPlainObject } from './util.js';
export const STATUS_VERIFIED = 'verified';
export class RulePackError extends Error {
    constructor(message) {
        super(message);
        this.name = 'RulePackError';
    }
}
/** 默认规则包（随器官打包；测试与演示可直接使用）。 */
export const DEFAULT_RULES = {
    params: paramsData,
    thresholds: thresholdsData,
    failure_patterns: patternsData,
};
function numberAt(raw, section, key, errors, integer = false) {
    const block = raw[section];
    if (!isPlainObject(block)) {
        errors.push(`${section} 必须是对象`);
        return 0;
    }
    const value = block[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${section}.${key} 缺失或非数值`);
        return 0;
    }
    if (integer && !Number.isInteger(value)) {
        errors.push(`${section}.${key} 必须是整数`);
        return 0;
    }
    return value;
}
function validateParams(raw, errors) {
    if (!isPlainObject(raw)) {
        errors.push('params 必须是对象');
        return DEFAULT_RULES.params;
    }
    if (!isPlainObject(raw.retry)) {
        errors.push('params.retry 必须是对象');
    }
    if (!isPlainObject(raw.error_text)) {
        if (raw.error_text !== undefined)
            errors.push('params.error_text 必须是对象');
    }
    else if (raw.error_text.max_chars !== undefined &&
        (typeof raw.error_text.max_chars !== 'number' || !Number.isInteger(raw.error_text.max_chars))) {
        errors.push('params.error_text.max_chars 必须是整数');
    }
    numberAt(raw, 'retry', 'window_seconds', errors, true);
    // rate_precision 在顶层而非分段：单独校验。
    if (typeof raw.rate_precision !== 'number' || !Number.isInteger(raw.rate_precision)) {
        errors.push('params.rate_precision 缺失或非整数');
    }
    return raw;
}
function validateThresholds(raw, errors) {
    if (!isPlainObject(raw)) {
        errors.push('thresholds 必须是对象');
        return DEFAULT_RULES.thresholds;
    }
    numberAt(raw, 'min_samples', 'calls_total_gte', errors);
    numberAt(raw, 'min_samples', 'token_samples_gte', errors);
    numberAt(raw, 'remove_candidate', 'failure_rate_gte', errors);
    numberAt(raw, 'investigate', 'failure_rate_gte', errors);
    numberAt(raw, 'investigate', 'failure_rate_lt', errors);
    numberAt(raw, 'cost_heavy', 'turn_token_avg_gte', errors);
    return raw;
}
function validatePatterns(raw, errors) {
    const empty = { categories: [], rules: [], effective: [], ineffective: [] };
    if (!isPlainObject(raw)) {
        errors.push('failure_patterns 必须是对象');
        return empty;
    }
    let categories = [];
    if (raw.categories !== undefined) {
        if (!Array.isArray(raw.categories)) {
            errors.push('failure_patterns.categories 必须是字符串数组');
        }
        else {
            categories = raw.categories.map((item, index) => {
                if (typeof item !== 'string' || item.trim().length === 0) {
                    errors.push(`failure_patterns.categories[${index}] 必须是非空字符串`);
                    return '';
                }
                return item;
            });
        }
    }
    let specs = [];
    if (raw.rules !== undefined) {
        if (!Array.isArray(raw.rules)) {
            errors.push('failure_patterns.rules 必须是数组');
        }
        else {
            specs = raw.rules;
        }
    }
    const rules = [];
    const effective = [];
    const ineffective = [];
    specs.forEach((item, index) => {
        const where = `failure_patterns.rules[${index}]`;
        if (!isPlainObject(item)) {
            errors.push(`${where} 必须是对象`);
            return;
        }
        if (typeof item.id !== 'string' || item.id.trim().length === 0) {
            errors.push(`${where}.id 必须是非空字符串`);
            return;
        }
        if (typeof item.status !== 'string' || item.status.trim().length === 0) {
            errors.push(`${where}.status 必须是非空字符串`);
        }
        if (item.category !== undefined && (typeof item.category !== 'string' || item.category.length === 0)) {
            errors.push(`${where}.category 必须是非空字符串`);
        }
        if (item.verified_samples !== undefined && !Array.isArray(item.verified_samples)) {
            errors.push(`${where}.verified_samples 必须是数组`);
        }
        const patterns = [];
        if (item.patterns !== undefined) {
            if (!Array.isArray(item.patterns)) {
                errors.push(`${where}.patterns 必须是字符串数组`);
            }
            else {
                item.patterns.forEach((pattern, patternIndex) => {
                    if (typeof pattern !== 'string' || pattern.length === 0) {
                        errors.push(`${where}.patterns[${patternIndex}] 必须是非空字符串`);
                        return;
                    }
                    try {
                        patterns.push({ pattern, regex: new RegExp(pattern) });
                    }
                    catch (error) {
                        errors.push(`${where}.patterns[${patternIndex}] 不是合法正则：${error.message}`);
                    }
                });
            }
        }
        const samples = Array.isArray(item.verified_samples) ? item.verified_samples : [];
        const status = typeof item.status === 'string' ? item.status : '';
        const rule = {
            ...item,
            id: item.id,
            ...(typeof item.category === 'string' && item.category.length > 0
                ? { category: item.category }
                : {}),
            status,
            patterns,
            verified_samples: samples,
        };
        rules.push(rule);
        const reasons = [];
        if (status !== STATUS_VERIFIED)
            reasons.push(`status=${status}`);
        if (samples.length === 0)
            reasons.push('verified_samples 为空');
        if (reasons.length > 0) {
            ineffective.push({ id: rule.id, reasons });
        }
        else {
            effective.push(rule);
        }
    });
    return { categories, rules, effective, ineffective };
}
/** 装载规则包；`raw === undefined` 用随包默认值。结构非法抛 `RulePackError`。 */
export function loadRulePack(raw) {
    if (raw === undefined) {
        return loadRulePack({
            params: DEFAULT_RULES.params,
            thresholds: DEFAULT_RULES.thresholds,
            failure_patterns: DEFAULT_RULES.failure_patterns,
        });
    }
    if (!isPlainObject(raw))
        throw new RulePackError('rules 必须是对象（params / thresholds / failure_patterns）');
    for (const key of Object.keys(raw)) {
        if (!['params', 'thresholds', 'failure_patterns'].includes(key)) {
            throw new RulePackError(`rules 含未知字段：${key}`);
        }
    }
    if (raw.params === undefined || raw.thresholds === undefined || raw.failure_patterns === undefined) {
        throw new RulePackError('rules 需要 params / thresholds / failure_patterns 三件套');
    }
    const errors = [];
    const params = validateParams(raw.params, errors);
    const thresholds = validateThresholds(raw.thresholds, errors);
    const patterns = validatePatterns(raw.failure_patterns, errors);
    if (errors.length > 0) {
        throw new RulePackError(`规则包校验失败（${errors.length} 项）：\n- ${errors.join('\n- ')}`);
    }
    return {
        params,
        thresholds,
        categories: patterns.categories,
        rules: patterns.rules,
        effective: patterns.effective,
        ineffective: patterns.ineffective,
    };
}
export function aggregateParamsOf(pack) {
    return {
        window_seconds: pack.params.retry.window_seconds,
        rate_precision: pack.params.rate_precision,
    };
}
