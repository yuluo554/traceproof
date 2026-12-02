/**
 * pipeline-run · 运行事件词表 + 折叠（迁自旧仓 `src/run-events.ts`）。
 *
 * 一次运行在父会话持久日志里留下四类事件：
 * `pipeline-run/run-start` -> `agent-start` / `agent-end` 对 -> `run-end`。
 * 本模块是**纯函数**：给定已解析的事件，折叠出运行/节点状态、耗时与 token 汇总。
 * 记录器（`run-recorder.ts`）依赖宿主时钟与 session.append，属于产品级接线，**未迁**。
 *
 * 输出确定性：折叠只依赖事件顺序；同一输入两次运行结果一致。
 */
export function foldStart(data) {
    return { name: data.name, nodes: data.nodes, members: [] };
}
/**
 * 应用一条 start 之后的事件。未知类型（例如重放的 run-start）返回同一个
 * state 引用—— Conversation 引擎依赖这个「引用不变」契约跳过重算。
 */
export function foldUpdate(state, event) {
    if (event.type === 'pipeline-run/agent-start') {
        const data = event.data;
        const member = {
            seq: data.seq,
            label: data.label,
            childId: data.childId,
            startedAt: data.startedAt,
            ...(data.phase !== undefined ? { phase: data.phase } : {}),
            ...(data.provider !== undefined ? { provider: data.provider } : {}),
            ...(data.model !== undefined ? { model: data.model } : {}),
        };
        return { ...state, members: [...state.members, member] };
    }
    if (event.type === 'pipeline-run/agent-end') {
        const data = event.data;
        return {
            ...state,
            members: state.members.map((member) => member.seq === data.seq
                ? {
                    ...member,
                    outcome: data.outcome,
                    durationMs: data.durationMs,
                    ...(data.usage !== undefined ? { usage: data.usage } : {}),
                }
                : member),
        };
    }
    if (event.type === 'pipeline-run/run-end') {
        const data = event.data;
        return {
            ...state,
            stopReason: data.stopReason,
            durationMs: data.durationMs,
            ...(data.error !== undefined ? { error: data.error } : {}),
        };
    }
    return state;
}
function memberStatus(member, interrupted) {
    if (member.outcome === undefined)
        return interrupted ? 'interrupted' : 'running';
    if (member.outcome === 'completed')
        return 'completed';
    return member.outcome;
}
/**
 * 节点状态由成员决定：运行中优先；中断后未完成成员记 interrupted；
 * 否则**最后一条 seq 的成员**说了算——重试恢复则 completed，最后一次失败
 * （abort / skip / retry 耗尽）则 failed。
 */
function nodeStatus(members, interrupted) {
    if (members.length === 0)
        return 'pending';
    const statuses = members.map((member) => memberStatus(member, interrupted));
    if (statuses.includes('running'))
        return 'running';
    if (statuses.includes('interrupted'))
        return 'interrupted';
    const last = members.reduce((a, b) => (b.seq >= a.seq ? b : a));
    return memberStatus(last, interrupted);
}
/** 汇总 token 桶；在全部成员都缺省的桶保持缺省。 */
export function sumUsage(usages) {
    if (usages.length === 0)
        return undefined;
    const totals = { inputTokens: 0, outputTokens: 0 };
    let sawTotal = false;
    let sawCacheRead = false;
    let sawCacheWrite = false;
    let sawReasoning = false;
    for (const usage of usages) {
        totals.inputTokens += usage.inputTokens;
        totals.outputTokens += usage.outputTokens;
        if (usage.totalTokens !== undefined) {
            totals.totalTokens = (totals.totalTokens ?? 0) + usage.totalTokens;
            sawTotal = true;
        }
        if (usage.cacheReadTokens !== undefined) {
            totals.cacheReadTokens = (totals.cacheReadTokens ?? 0) + usage.cacheReadTokens;
            sawCacheRead = true;
        }
        if (usage.cacheWriteTokens !== undefined) {
            totals.cacheWriteTokens = (totals.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
            sawCacheWrite = true;
        }
        if (usage.reasoningTokens !== undefined) {
            totals.reasoningTokens = (totals.reasoningTokens ?? 0) + usage.reasoningTokens;
            sawReasoning = true;
        }
    }
    return {
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        ...(sawTotal ? { totalTokens: totals.totalTokens } : {}),
        ...(sawCacheRead ? { cacheReadTokens: totals.cacheReadTokens } : {}),
        ...(sawCacheWrite ? { cacheWriteTokens: totals.cacheWriteTokens } : {}),
        ...(sawReasoning ? { reasoningTokens: totals.reasoningTokens } : {}),
    };
}
/**
 * 把折叠状态投影成运行卡数据。`interrupted` 标记「会话位置已关闭但从未折叠
 * run-end」的运行（断连/重连或宿主死亡）——无 outcome 的成员渲染 interrupted
 * 而不是永远 running。
 */
export function projectPipelineRun(state, options = {}) {
    const interrupted = options.interrupted === true;
    const membersByPhase = new Map();
    for (const member of state.members) {
        const key = member.phase ?? member.label;
        const group = membersByPhase.get(key);
        if (group === undefined)
            membersByPhase.set(key, [member]);
        else
            group.push(member);
    }
    const plannedLabels = new Set(state.nodes.map((node) => node.label));
    const views = [];
    for (const plan of state.nodes) {
        const members = membersByPhase.get(plan.label) ?? [];
        const usage = sumUsage(members.map((member) => member.usage).filter((u) => u !== undefined));
        views.push({
            id: plan.id,
            label: plan.label,
            status: nodeStatus(members, interrupted),
            attempts: members.length,
            durationMs: members.reduce((sum, member) => sum + (member.durationMs ?? 0), 0),
            ...(plan.provider !== undefined ? { provider: plan.provider } : {}),
            ...(plan.model !== undefined ? { model: plan.model } : {}),
            ...(usage !== undefined ? { usage } : {}),
        });
    }
    // phase 匹配不到任何计划节点的成员（防御性：外来或漂移的 phase 标题）
    // 独立成行，不消失。
    for (const [phase, members] of membersByPhase) {
        if (plannedLabels.has(phase))
            continue;
        const usage = sumUsage(members.map((member) => member.usage).filter((u) => u !== undefined));
        views.push({
            id: phase,
            label: phase,
            status: nodeStatus(members, interrupted),
            attempts: members.length,
            durationMs: members.reduce((sum, member) => sum + (member.durationMs ?? 0), 0),
            ...(usage !== undefined ? { usage } : {}),
        });
    }
    // 成本对比：按声明路由（provider|model；null model = 会话默认）分组，
    // 汇总真实开销（含失败尝试）。
    const byRoute = new Map();
    for (const member of state.members) {
        const key = `${member.provider ?? ''}|${member.model ?? ''}`;
        let route = byRoute.get(key);
        if (route === undefined) {
            route = {
                ...(member.provider !== undefined ? { provider: member.provider } : {}),
                model: member.model ?? null,
                members: [],
            };
            byRoute.set(key, route);
        }
        route.members.push(member);
    }
    const models = [...byRoute.values()].map((route) => {
        const usage = sumUsage(route.members.map((member) => member.usage).filter((u) => u !== undefined));
        return {
            model: route.model,
            ...(route.provider !== undefined ? { provider: route.provider } : {}),
            calls: route.members.length,
            durationMs: route.members.reduce((sum, member) => sum + (member.durationMs ?? 0), 0),
            ...(usage !== undefined ? { usage } : {}),
        };
    });
    const runStatus = state.stopReason === undefined
        ? interrupted
            ? 'interrupted'
            : 'running'
        : state.stopReason === 'error'
            ? 'failed'
            : state.stopReason;
    return {
        name: state.name,
        status: runStatus,
        nodes: views,
        models,
        ...(state.stopReason !== undefined ? { stopReason: state.stopReason } : {}),
        ...(state.error !== undefined ? { error: state.error } : {}),
        ...(state.durationMs !== undefined ? { durationMs: state.durationMs } : {}),
    };
}
