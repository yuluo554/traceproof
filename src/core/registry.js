/**
 * 器官注册表：一个器官（verb）= 一份声明，不是一个小框架。
 *
 * 器官只允许声明四件事：slug、版本、摘要、输入字段，外加一个 `evaluate` 函数。
 * slug 全局唯一；重复注册默认报错（防两个器官抢同一入口）。
 */
export const SLUG_PATTERN = /^[a-z][a-z0-9-]*$/;
export class VerbMissing extends Error {
    constructor(message) {
        super(message);
        this.name = 'VerbMissing';
    }
}
const REGISTRY = new Map();
export function register(verb, options = {}) {
    if (!SLUG_PATTERN.test(verb.slug ?? '')) {
        throw new Error(`器官 slug 非法（要求 ^[a-z][a-z0-9-]*$）：${String(verb.slug)}`);
    }
    if (!verb.version || !String(verb.version).trim())
        throw new Error('器官字段为空：version');
    if (!verb.summary || !String(verb.summary).trim())
        throw new Error('器官字段为空：summary');
    if (!verb.input_fields || verb.input_fields.length === 0) {
        throw new Error(`器官 ${verb.slug} 未声明输入字段`);
    }
    if (typeof verb.evaluate !== 'function') {
        throw new Error(`器官 ${verb.slug} 的 evaluate 不可调用`);
    }
    if (REGISTRY.has(verb.slug) && !options.replace) {
        throw new Error(`器官重复注册：${verb.slug}`);
    }
    REGISTRY.set(verb.slug, verb);
    return verb;
}
export function get(slug) {
    const found = REGISTRY.get(slug);
    if (found === undefined)
        throw new VerbMissing(`未注册的器官：${slug}`);
    return found;
}
/** 按 slug 排序返回全部器官（顺序确定，输出可复现）。 */
export function allVerbs() {
    return [...REGISTRY.keys()].sort().map((slug) => REGISTRY.get(slug));
}
export function verbToJSON(verb) {
    return {
        slug: verb.slug,
        version: verb.version,
        summary: verb.summary,
        input_fields: [...verb.input_fields],
    };
}
