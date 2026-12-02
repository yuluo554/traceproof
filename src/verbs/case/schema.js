/**
 * R2 schema 校验：draft-07 的必要子集，零第三方运行时依赖。
 *
 * 只实现四份 schema 实际用到的关键字：type / const / enum / pattern /
 * minLength / maxLength / minimum / maximum / required / properties /
 * additionalProperties / propertyNames / minProperties / items / minItems /
 * maxItems / uniqueItems / oneOf / allOf / if-then-else / not / $ref。
 *
 * schema 文件只在 `docs/schemas/` 有一份；本模块读取它，不复制、不改写。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { canonicalJSON } from './canon.js';
const SCHEMA_DIR = new URL('../../../docs/schemas/', import.meta.url);
const CACHE = new Map();
export function loadSchema(name) {
    const cached = CACHE.get(name);
    if (cached !== undefined)
        return cached;
    const path = fileURLToPath(new URL(`${name}.schema.json`, SCHEMA_DIR));
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    CACHE.set(name, parsed);
    return parsed;
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function typeOf(value) {
    if (value === null)
        return 'null';
    if (Array.isArray(value))
        return 'array';
    return typeof value;
}
function deepEqual(a, b) {
    return canonicalJSON(a) === canonicalJSON(b);
}
function show(value) {
    if (typeof value === 'string')
        return JSON.stringify(value);
    try {
        const encoded = JSON.stringify(value);
        return encoded === undefined ? String(value) : encoded;
    }
    catch {
        return String(value);
    }
}
function resolveRef(ref, root) {
    if (!ref.startsWith('#/'))
        throw new Error(`unsupported $ref: ${ref}`);
    let current = root;
    for (const raw of ref.slice(2).split('/')) {
        const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!isObject(current) || !(key in current))
            throw new Error(`unresolved $ref: ${ref}`);
        current = current[key];
    }
    return current;
}
function checkType(value, expected) {
    switch (expected) {
        case 'null':
            return value === null;
        case 'array':
            return Array.isArray(value);
        case 'object':
            return isObject(value);
        case 'integer':
            return typeof value === 'number' && Number.isInteger(value);
        case 'number':
            return typeof value === 'number' && Number.isFinite(value);
        case 'string':
            return typeof value === 'string';
        case 'boolean':
            return typeof value === 'boolean';
        default:
            return false;
    }
}
export function validateAgainst(value, schema, root = schema, path = '$') {
    if (schema === true)
        return [];
    if (schema === false)
        return [{ path, message: '不允许任何值（schema 为 false）' }];
    if (!isObject(schema))
        return [];
    const issues = [];
    const ref = schema.$ref;
    if (typeof ref === 'string') {
        issues.push(...validateAgainst(value, resolveRef(ref, root), root, path));
    }
    const allOf = schema.allOf;
    if (Array.isArray(allOf)) {
        for (const piece of allOf)
            issues.push(...validateAgainst(value, piece, root, path));
    }
    const oneOf = schema.oneOf;
    if (Array.isArray(oneOf)) {
        const results = oneOf.map((piece) => validateAgainst(value, piece, root, path));
        const valid = results.filter((result) => result.length === 0).length;
        if (valid === 0)
            issues.push({ path, message: `${show(value)} 不满足 oneOf 的任一分支` });
        if (valid > 1)
            issues.push({ path, message: `${show(value)} 同时满足 oneOf 的多个分支` });
    }
    const ifSchema = schema.if;
    if (ifSchema !== undefined) {
        const condition = validateAgainst(value, ifSchema, root, path);
        if (condition.length === 0 && schema.then !== undefined) {
            issues.push(...validateAgainst(value, schema.then, root, path));
        }
        if (condition.length > 0 && schema.else !== undefined) {
            issues.push(...validateAgainst(value, schema.else, root, path));
        }
    }
    if (schema.not !== undefined && validateAgainst(value, schema.not, root, path).length === 0) {
        issues.push({ path, message: `${show(value)} 命中 not 分支` });
    }
    const types = schema.type;
    if (typeof types === 'string') {
        if (!checkType(value, types))
            issues.push({ path, message: `${show(value)} 不是 ${types}` });
    }
    else if (Array.isArray(types)) {
        if (!types.some((item) => typeof item === 'string' && checkType(value, item))) {
            issues.push({ path, message: `${show(value)} 不满足类型 ${types.join(' / ')}` });
        }
    }
    if (schema.const !== undefined && !deepEqual(value, schema.const)) {
        issues.push({ path, message: `${show(value)} 应为常量 ${show(schema.const)}` });
    }
    const enumValues = schema.enum;
    if (Array.isArray(enumValues) && !enumValues.some((item) => deepEqual(value, item))) {
        issues.push({
            path,
            message: `${show(value)} 不在枚举 ${enumValues.map(show).join(' / ')} 中`,
        });
    }
    if (typeof value === 'string') {
        if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
            issues.push({ path, message: `${show(value)} 不匹配 pattern ${schema.pattern}` });
        }
        if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
            issues.push({ path, message: `${show(value)} 长度小于 ${schema.minLength}` });
        }
        if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
            issues.push({ path, message: `${show(value)} 长度大于 ${schema.maxLength}` });
        }
    }
    if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
            issues.push({ path, message: `${value} 小于最小值 ${schema.minimum}` });
        }
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
            issues.push({ path, message: `${value} 大于最大值 ${schema.maximum}` });
        }
    }
    if (Array.isArray(value)) {
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
            issues.push({ path, message: `${value.length} 项少于 minItems ${schema.minItems}` });
        }
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
            issues.push({ path, message: `${value.length} 项多于 maxItems ${schema.maxItems}` });
        }
        if (schema.uniqueItems === true) {
            const seen = new Set();
            value.forEach((item, index) => {
                const key = canonicalJSON(item);
                if (seen.has(key))
                    issues.push({ path: `${path}[${index}]`, message: '数组项重复' });
                seen.add(key);
            });
        }
        const items = schema.items;
        if (isObject(items) || items === true || items === false) {
            value.forEach((item, index) => {
                issues.push(...validateAgainst(item, items, root, `${path}[${index}]`));
            });
        }
        else if (Array.isArray(items)) {
            value.forEach((item, index) => {
                if (index < items.length)
                    issues.push(...validateAgainst(item, items[index], root, `${path}[${index}]`));
            });
        }
    }
    if (isObject(value)) {
        const properties = isObject(schema.properties) ? schema.properties : {};
        const required = schema.required;
        if (Array.isArray(required)) {
            for (const name of required) {
                if (typeof name === 'string' && !(name in value)) {
                    issues.push({ path, message: `缺少必需属性 '${name}'` });
                }
            }
        }
        for (const [key, child] of Object.entries(properties)) {
            if (key in value)
                issues.push(...validateAgainst(value[key], child, root, `${path}.${key}`));
        }
        const additional = schema.additionalProperties;
        if (additional === false) {
            for (const key of Object.keys(value)) {
                if (!(key in properties)) {
                    issues.push({ path: `${path}.${key}`, message: `不允许额外属性 '${key}'` });
                }
            }
        }
        else if (isObject(additional) || additional === true || additional === false) {
            for (const [key, child] of Object.entries(value)) {
                if (!(key in properties)) {
                    issues.push(...validateAgainst(child, additional, root, `${path}.${key}`));
                }
            }
        }
        if (schema.propertyNames !== undefined) {
            for (const key of Object.keys(value)) {
                issues.push(...validateAgainst(key, schema.propertyNames, root, `${path}.<key:${key}>`));
            }
        }
        if (typeof schema.minProperties === 'number' && Object.keys(value).length < schema.minProperties) {
            issues.push({ path, message: `属性数少于 minProperties ${schema.minProperties}` });
        }
    }
    return issues;
}
export function validateNamed(name, value) {
    return validateAgainst(value, loadSchema(name), loadSchema(name));
}
