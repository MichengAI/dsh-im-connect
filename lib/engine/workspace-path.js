/** 按运行平台比较工作区路径，避免在大小写敏感文件系统上错误复用会话。 */
export function sameWorkspacePath(left, right, platform = process.platform) {
    const normalize = (value) => {
        const separators = platform === 'win32' ? /[\\/]+/g : /\/+/g;
        const normalized = value.replace(separators, '/').replace(/\/+$/, '');
        return platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    return normalize(left) === normalize(right);
}
/**
 * 兼容 DSH 0.4.0+（environments.mainDirectory）与 0.2.x/0.3.x（workspace.path）读取工作区主目录。
 */
export function resolveWorkspaceDirectory(registry, workspace, onError) {
    if (!workspace)
        return undefined;
    const envId = workspace.defaultEnvironmentId;
    if (typeof envId === 'string' && envId.trim() !== '' && typeof registry?.environments?.mainDirectory === 'function') {
        try {
            const dir = registry.environments.mainDirectory(envId);
            if (typeof dir === 'string') {
                const trimmed = dir.trim();
                if (trimmed)
                    return trimmed;
            }
        }
        catch (error) {
            // 单个环境记录异常时记录诊断并回退旧字段 path，避免中断整个工作区列表解析。
            onError?.(error, envId);
        }
    }
    if (typeof workspace.path !== 'string')
        return undefined;
    const trimmedPath = workspace.path.trim();
    return trimmedPath ? trimmedPath : undefined;
}
//# sourceMappingURL=workspace-path.js.map