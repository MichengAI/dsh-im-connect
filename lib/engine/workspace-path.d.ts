/** 按运行平台比较工作区路径，避免在大小写敏感文件系统上错误复用会话。 */
export declare function sameWorkspacePath(left: string, right: string, platform?: NodeJS.Platform): boolean;
export interface WorkspacePathEntry {
    path?: unknown;
    defaultEnvironmentId?: unknown;
}
export interface WorkspaceEnvironmentRegistry {
    environments?: {
        mainDirectory?(id: unknown): unknown;
    };
}
/**
 * 兼容 DSH 0.4.0+（environments.mainDirectory）与 0.2.x/0.3.x（workspace.path）读取工作区主目录。
 */
export declare function resolveWorkspaceDirectory(registry: WorkspaceEnvironmentRegistry | undefined, workspace: WorkspacePathEntry | undefined, onError?: (error: unknown, envId: string) => void): string | undefined;
//# sourceMappingURL=workspace-path.d.ts.map