/**
 * 宿主全局归档集合的只读查询。
 *
 * 网页归档的会话与被「回退」（rewind）替代的源会话都会进入宿主的
 * `workspaceRegistry.archivedSessionIds`；宿主的 `archived-session-gate`
 * 会直接拒绝这类会话的 `agent/pre-step`，因此提交只会得到一个没有正文的
 * blocked 回合。IM 在提交前统一走这里判定。
 */
/**
 * 查询会话是否已被归档（含被回退替代）。
 *
 * 非严格读取 `workspaceRegistry`：该服务在本插件 `apply` 里已 inject，
 * 但命令通道与部分旧宿主可能还没有实例；读不到时返回 `unknown`，由调用方
 * 按“未归档”放行，不能让注册表异常拦住正常消息。
 * @param host - 提供 `get(name, strict?)` 的宿主上下文。
 * @param sessionId - 待判定的会话 id。
 * @returns 归档结论。
 */
export function archiveStateOf(host, sessionId) {
    try {
        const registry = host?.get?.('workspaceRegistry', false);
        const ids = registry?.archivedSessionIds;
        if (!Array.isArray(ids))
            return 'unknown';
        return ids.some((id) => String(id) === sessionId) ? 'archived' : 'active';
    }
    catch {
        return 'unknown';
    }
}
/**
 * 会话是否已归档（含被回退替代）。
 * @param host - 提供 `get(name, strict?)` 的宿主上下文。
 * @param sessionId - 待判定的会话 id。
 * @returns 命中归档集合时为 true；读失败按 false 处理。
 */
export function isArchivedSession(host, sessionId) {
    return archiveStateOf(host, sessionId) === 'archived';
}
//# sourceMappingURL=session-archive.js.map