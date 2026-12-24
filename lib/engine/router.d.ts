import type { Context } from '@deepseek-ai/cordis';
import type { ChannelInstanceId, ChatKind, SessionRecord } from './session-id.js';
import { SessionMapStore } from './session-store.js';
import type { EngineConfig, SendMode } from './types.js';
import { type WorkspaceEnvironmentRegistry } from './workspace-path.js';
export interface ChatBinding {
    key: string;
    channelId: ChannelInstanceId;
    kind: ChatKind;
    chatId: string;
    sessionId: string;
    handle?: {
        agent?: unknown;
        dispose(): Promise<void>;
    };
}
type WorkspaceMemberList = {
    id?: unknown;
    path?: string;
    defaultEnvironmentId?: unknown;
    sessionIds?: readonly string[];
    attachSession(sessionId: string): Promise<void>;
    detachSession?(sessionId: string): Promise<void>;
};
type WorkspaceLookup = WorkspaceEnvironmentRegistry & {
    list(): WorkspaceMemberList[];
    archivedSessionIds?: readonly string[];
};
type PermissionPresetHost = {
    set(session: unknown, name: string): void;
};
type AgentHost = Context & {
    sessions?: {
        list(): readonly {
            readonly id: string;
        }[];
    };
    agents?: {
        create(opts: Record<string, unknown>): Promise<{
            agent?: {
                followup(message: unknown): void;
                session?: {
                    id?: string;
                };
            };
            dispose(): Promise<void>;
        }>;
        get?(id: string): {
            followup(message: unknown): void;
            session?: {
                id?: string;
            };
        } | undefined;
        resume?(opts: Record<string, unknown>): Promise<{
            agent?: {
                followup(message: unknown): void;
            };
            dispose(): Promise<void>;
        }>;
        withoutInitiator?<T>(operation: () => T): T;
    };
    get?(name: string): WorkspaceLookup | {
        list?: () => Promise<readonly {
            readonly id: string;
        }[]>;
    } | undefined;
    agentPresets?: {
        mount(agentCtx: unknown, presetId: string): Promise<void>;
    };
    agentDefaultModel?: {
        currentSelection(): {
            provider?: string;
            model?: string;
        };
    };
    permissionPresets?: PermissionPresetHost;
};
export declare class SessionRouter {
    private readonly ctx;
    private readonly store;
    private readonly log;
    private readonly resolveConfig;
    private readonly live;
    private readonly historical;
    private readonly reloadDisposed;
    private readonly channelOperations;
    private readonly disposeTimeoutMs;
    private readonly onDeliveryStopped?;
    constructor(ctx: AgentHost, store: SessionMapStore, config: EngineConfig, log: (line: string) => void, resolveConfig?: (channelId: string) => EngineConfig, options?: {
        disposeTimeoutMs?: number;
        onDeliveryStopped?: (binding: ChatBinding) => void;
    });
    get(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): ChatBinding | undefined;
    lookup(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): ChatBinding | undefined;
    /**
     * 记录一次入站用户消息的时间，供空闲换会话判断；只更新时间戳，不改绑定关系。
     *
     * @param at 消息到达时间，测试可显式指定。
     */
    touch(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, at?: number): void;
    /**
     * 距最近一次入站消息的毫秒数。
     *
     * 没有登记时返回 0：未知状态不能当成「很久没说话」，否则会把正在进行的对话换掉。
     * 旧数据没有时间戳时以 `updatedAt` 作为下界。
     */
    idleMs(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, now?: number): number;
    bindingForSession(sessionId: string): ChatBinding | undefined;
    sessionIdsForChannel(channelId: ChannelInstanceId): string[];
    /** 某个聊天登记过的全部会话记录（含当前绑定），按最近更新排序。 */
    chatRecords(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): SessionRecord[];
    /** 持久化解除投递关系，保留历史及句柄，供网页查看与渠道卸载。 */
    unbindSession(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, sessionId: string): boolean;
    /** 切换绑定后清理：解除本聊天对除 keepSessionId 外全部会话的登记。返回被解除的会话 ID。 */
    unbindOthersForChat(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, keepSessionId?: string): string[];
    /** 静音/取消静音：保留登记但不（或恢复）向聊天投递该会话的输出事件。 */
    setMuted(sessionId: string, muted: boolean): boolean;
    isMuted(sessionId: string): boolean;
    getOrCreate(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string): Promise<ChatBinding>;
    private getOrCreateNow;
    rotate(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string, options?: {
        cwd?: string;
        signal?: AbortSignal;
    }): Promise<ChatBinding>;
    /**
     * 仅当聊天空闲超过阈值时才轮换；在渠道串行锁内复检，避免并发消息导致多次轮换。
     * 如果不满足超时条件，返回 undefined。
     */
    rotateIfIdle(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string, limitMs: number, options?: {
        cwd?: string;
        signal?: AbortSignal;
    }): Promise<ChatBinding | undefined>;
    private rotateNow;
    private sessionWorkspace;
    rename(sessionId: string, title: string): boolean;
    isAdopted(sessionId: string): boolean;
    /** 只返回是否占用，不向列表暴露其他聊天身份。 */
    isBoundElsewhere(sessionId: string, channelId: string, kind: ChatKind, chatId: string): boolean;
    /** 显式换绑保留旧历史与运行句柄，不改变 Host 会话的归属或默认配置。 */
    bind(channelId: string, kind: ChatKind, chatId: string, sessionId: string, title: string, agent: unknown, cwd?: string, signal?: AbortSignal): Promise<void>;
    setTitle(sessionId: string, title: string, source: 'message' | 'host' | 'user'): boolean;
    pruneMissingSessions(): Promise<number>;
    private knownSessionIds;
    ensure(sessionId: string): Promise<boolean>;
    disposeAll(): Promise<void>;
    /** 卸载不代表删除日志；只有可靠确认日志不存在才清除索引。 */
    onHostDisposed(sessionId: string): Promise<boolean>;
    /**
     * 投递一条普通用户消息。`steer` 模式在宿主 Agent 提供 next-step 注入时作为补充指令
     * 立即进入运行中的任务；旧宿主没有 `steer` 时保持排队投递，消息不丢失、语义可预期。
     */
    followup(binding: ChatBinding, message: unknown, mode?: SendMode): void;
    disposeChannel(channelId: string): Promise<void>;
    resetChannelSessions(channelId: string): Promise<void>;
    private disposeChannelNow;
    private disposeHandle;
    private removeFromChannel;
    remove(sessionId: string): Promise<boolean>;
    /** 归档失败后，仅在可靠确认日志缺失时清理残留索引。 */
    cleanupMissing(sessionId: string): Promise<boolean>;
    private samePath;
    private create;
    private resume;
    private createHandle;
    /** 首轮之后才与普通工作区关联，避免宿主复用频道空白会话。 */
    /**
     * 首轮消息开始时，若该 IM 会话此前未加入工作区，在此安全挂回匹配的工作区。
     * 频道会话的工作区成员关系由插件按需生命周期维护（空白时不挂入，首轮消息触发时挂入）。
     */
    onTurnStarted(sessionId: string, active: () => boolean): Promise<void>;
    recoverMappedSessions(active: () => boolean): Promise<void>;
    attachMappedSessions(active?: () => boolean): Promise<void>;
    private restoreSessionWorkspace;
    private recoverHistory;
    private isArchived;
    private syncWorkspaceMembership;
    private attachWorkspace;
    private resolveAgentOptions;
    private presetSetup;
}
export {};
//# sourceMappingURL=router.d.ts.map