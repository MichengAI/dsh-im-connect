import type { Context } from '@deepseek-ai/cordis'
import type { ChannelInstanceId, ChatKind, SessionRecord } from './session-id.js'
import { createImSessionId, isImSessionId, parseImSessionId, sessionKeyOf } from './session-id.js'
import { SessionMapStore } from './session-store.js'
import { readHostDefaultModel, resolveImAgentOptions } from './agent-options.js'
import type { EngineConfig, SendMode } from './types.js'
import { KeyedSerialQueue } from './keyed-queue.js'
import { resolveWorkspaceDirectory, sameWorkspacePath, type WorkspaceEnvironmentRegistry } from './workspace-path.js'
import { replyText } from './command-locale.js'
import { readSessionTitle } from './session-title.js'
import { readLiveSessionHistory, readSessionHistory } from './session-history.js'

const DEFAULT_DISPOSE_TIMEOUT_MS = 10_000

type StoredHeader = { id: string; createdAt?: number; cwd?: string }
type SessionPersistenceList = { list?: () => Promise<readonly unknown[]> }

function storedHeader(item: unknown): StoredHeader {
  const value = item as { header?: unknown } | null
  const header = (value?.header ?? item) as StoredHeader | null
  // 新版返回 stat.header，旧版直接返回 header；未知结构不能充当日志已删除的证据。
  if (!header || typeof header.id !== 'string' || !header.id) throw new Error(replyText('无法识别宿主持久化会话条目'))
  return header
}

type SetupAgent = { session?: { id?: string; events?: readonly { type: string }[] } }

export interface ChatBinding {
  key: string
  channelId: ChannelInstanceId
  kind: ChatKind
  chatId: string
  sessionId: string
  handle?: { agent?: unknown; dispose(): Promise<void> }
}

type WorkspaceMemberList = { id?: unknown; path?: string; defaultEnvironmentId?: unknown; sessionIds?: readonly string[]; attachSession(sessionId: string): Promise<void>; detachSession?(sessionId: string): Promise<void> }
type WorkspaceLookup = WorkspaceEnvironmentRegistry & {
  list(): WorkspaceMemberList[]
  archivedSessionIds?: readonly string[]
}

type PermissionPresetHost = {
  set(session: unknown, name: string): void
}

type AgentHost = Context & {
  sessions?: { list(): readonly { readonly id: string }[] }
  agents?: {
    create(opts: Record<string, unknown>): Promise<{ agent?: { followup(message: unknown): void; session?: { id?: string } }; dispose(): Promise<void> }>
    get?(id: string): { followup(message: unknown): void; session?: { id?: string } } | undefined
    resume?(opts: Record<string, unknown>): Promise<{ agent?: { followup(message: unknown): void }; dispose(): Promise<void> }>
    withoutInitiator?<T>(operation: () => T): T
  }
  get?(name: string): WorkspaceLookup | { list?: () => Promise<readonly { readonly id: string }[]> } | undefined
  agentPresets?: { mount(agentCtx: unknown, presetId: string): Promise<void> }
  agentDefaultModel?: { currentSelection(): { provider?: string; model?: string } }
  permissionPresets?: PermissionPresetHost
}

export class SessionRouter {
  private readonly live = new Map<string, ChatBinding>()
  private readonly historical = new Map<string, ChatBinding>()
  private readonly reloadDisposed = new Set<string>()
  private readonly channelOperations = new KeyedSerialQueue()
  private readonly disposeTimeoutMs: number
  private readonly onDeliveryStopped?: (binding: ChatBinding) => void

  constructor(
    private readonly ctx: AgentHost,
    private readonly store: SessionMapStore,
    config: EngineConfig,
    private readonly log: (line: string) => void,
    private readonly resolveConfig: (channelId: string) => EngineConfig = () => config,
    options: { disposeTimeoutMs?: number; onDeliveryStopped?: (binding: ChatBinding) => void } = {},
  ) {
    this.disposeTimeoutMs = Math.max(1, options.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS)
    this.onDeliveryStopped = options.onDeliveryStopped
  }

  get(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): ChatBinding | undefined {
    return this.live.get(sessionKeyOf(channelId, kind, chatId))
  }

  lookup(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): ChatBinding | undefined {
    const live = this.get(channelId, kind, chatId)
    if (live) return live
    const rec = this.store.get(sessionKeyOf(channelId, kind, chatId))
    if (!rec || rec.detached) return undefined
    return {
      key: sessionKeyOf(channelId, kind, chatId),
      channelId,
      kind,
      chatId,
      sessionId: rec.sessionId,
    }
  }

  /**
   * 记录一次入站用户消息的时间，供空闲换会话判断；只更新时间戳，不改绑定关系。
   *
   * @param at 消息到达时间，测试可显式指定。
   */
  touch(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, at = Date.now()): void {
    const key = sessionKeyOf(channelId, kind, chatId)
    const record = this.store.get(key)
    if (!record || record.detached) return
    this.store.upsert(key, { ...record, lastInboundAt: at })
  }

  /**
   * 距最近一次入站消息的毫秒数。
   *
   * 没有登记时返回 0：未知状态不能当成「很久没说话」，否则会把正在进行的对话换掉。
   * 旧数据没有时间戳时以 `updatedAt` 作为下界。
   */
  idleMs(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, now = Date.now()): number {
    const record = this.store.get(sessionKeyOf(channelId, kind, chatId))
    if (!record) return 0
    const at = record.lastInboundAt ?? Date.parse(record.updatedAt)
    return Number.isFinite(at) ? Math.max(0, now - at) : 0
  }

  bindingForSession(sessionId: string): ChatBinding | undefined {
    for (const item of this.live.values()) {
      if (item.sessionId === sessionId) return item
    }
    const rec = this.store.findSession(sessionId)
    if (!rec || rec.detached) return undefined
    return {
      key: sessionKeyOf(rec.channel, rec.kind, rec.chatId),
      channelId: rec.channel,
      kind: rec.kind,
      chatId: rec.chatId,
      sessionId: rec.sessionId,
    }
  }

  sessionIdsForChannel(channelId: ChannelInstanceId): string[] {
    return [...new Set([
      ...[...this.live.values()].filter((item) => item.channelId === channelId).map((item) => item.sessionId),
      ...this.store.list().filter((item) => item.channel === channelId).map((item) => item.sessionId),
    ])]
  }

  /** 某个聊天登记过的全部会话记录（含当前绑定），按最近更新排序。 */
  chatRecords(channelId: ChannelInstanceId, kind: ChatKind, chatId: string): SessionRecord[] {
    return this.store.list().filter((item) => !item.detached && item.channel === channelId && item.kind === kind && item.chatId === chatId)
  }

  /** 持久化解除投递关系，保留历史及句柄，供网页查看与渠道卸载。 */
  unbindSession(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, sessionId: string): boolean {
    const rec = this.store.findSession(sessionId)
    if (!rec || rec.detached || rec.channel !== channelId || rec.kind !== kind || rec.chatId !== chatId) return false
    const binding = this.bindingForSession(sessionId)
    this.store.updateSession({ ...rec, detached: true })
    // live 键按聊天而非会话组织：仅当 live 绑定指向被解绑的会话时才清除，避免误删新绑定。
    const key = sessionKeyOf(channelId, kind, chatId)
    if (this.store.get(key)?.sessionId === sessionId) this.store.retain(key)
    const live = this.live.get(key)
    if (live?.sessionId === sessionId) {
      this.historical.set(sessionId, live)
      this.live.delete(key)
    }
    if (binding) this.onDeliveryStopped?.(binding)
    return true
  }

  /** 切换绑定后清理：解除本聊天对除 keepSessionId 外全部会话的登记。返回被解除的会话 ID。 */
  unbindOthersForChat(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, keepSessionId?: string): string[] {
    const removed: string[] = []
    for (const item of this.chatRecords(channelId, kind, chatId)) {
      if (item.sessionId === keepSessionId) continue
      if (this.unbindSession(channelId, kind, chatId, item.sessionId)) removed.push(item.sessionId)
    }
    return removed
  }

  /** 静音/取消静音：保留登记但不（或恢复）向聊天投递该会话的输出事件。 */
  setMuted(sessionId: string, muted: boolean): boolean {
    const rec = this.store.findSession(sessionId)
    if (!rec || rec.detached) return false
    this.store.updateSession({ ...rec, muted })
    const binding = this.bindingForSession(sessionId)
    if (muted && binding) this.onDeliveryStopped?.(binding)
    return true
  }

  isMuted(sessionId: string): boolean {
    const record = this.store.findSession(sessionId)
    return !!record && !record.detached && record.muted === true
  }

  async getOrCreate(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string): Promise<ChatBinding> {
    return this.channelOperations.run(channelId, () => this.getOrCreateNow(channelId, kind, chatId, title))
  }

  private async getOrCreateNow(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string): Promise<ChatBinding> {
    const key = sessionKeyOf(channelId, kind, chatId)
    const live = this.live.get(key)
    if (live?.handle) {
      if (this.isArchived(live.sessionId)) {
        this.log(`[router] 当前会话已归档，轮换 ${live.sessionId}`)
        return this.rotateNow(channelId, kind, chatId, title)
      }
      return live
    }
    const saved = this.store.get(key)
    if (saved) {
      if (this.isArchived(saved.sessionId)) {
        this.log(`[router] 映射会话已归档，轮换 ${saved.sessionId}`)
        return this.rotateNow(channelId, kind, chatId, title)
      }
      const resumed = await this.resume(saved)
      if (resumed) {
        this.live.set(key, resumed)
        return resumed
      }
      const known = await this.knownSessionIds()
      if (known === undefined || known.has(saved.sessionId)) {
        throw new Error(replyText('当前会话暂时无法恢复，已保留原绑定，请稍后重试。'))
      }
      this.log(`[router] 无法恢复会话，轮换 ${saved.sessionId}`)
      return this.rotateNow(channelId, kind, chatId, title)
    }
    return this.create(channelId, kind, chatId, title)
  }

  async rotate(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<ChatBinding> {
    return this.channelOperations.run(channelId, () => this.rotateNow(channelId, kind, chatId, title, options))
  }

  /**
   * 仅当聊天空闲超过阈值时才轮换；在渠道串行锁内复检，避免并发消息导致多次轮换。
   * 如果不满足超时条件，返回 undefined。
   */
  async rotateIfIdle(
    channelId: ChannelInstanceId,
    kind: ChatKind,
    chatId: string,
    title: string,
    limitMs: number,
    options?: { cwd?: string; signal?: AbortSignal },
  ): Promise<ChatBinding | undefined> {
    return this.channelOperations.run(channelId, async () => {
      if (this.idleMs(channelId, kind, chatId) <= limitMs) return undefined
      return this.rotateNow(channelId, kind, chatId, title, options)
    })
  }

  private async rotateNow(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<ChatBinding> {
    const key = sessionKeyOf(channelId, kind, chatId)
    const old = this.live.get(key)
    const record = this.store.get(key)
    const cwd = options?.cwd || (record ? await this.sessionWorkspace(record) : undefined)
    options?.signal?.throwIfAborted()
    // 新会话准备成功后才替换当前映射，失败时旧句柄仍可继续使用。
    const next = await this.create(channelId, kind, chatId, title, cwd, options?.signal)
    // dispose 会触发宿主 api-session/removed，导致未刷新的网页拒绝打开历史。
    // 轮换只转入历史，句柄在渠道停用或插件重载时统一释放。
    if (old) this.historical.set(old.sessionId, old)
    this.unbindOthersForChat(channelId, kind, chatId, next.sessionId)
    return next
  }

  private async sessionWorkspace(record: SessionRecord): Promise<string | undefined> {
    if (record.cwd) return record.cwd
    const registry = this.ctx.get?.('workspaceRegistry') as WorkspaceLookup | undefined
    const workspace = registry?.list?.()?.find(item => item.sessionIds?.includes(record.sessionId))
    const workspaceDir = resolveWorkspaceDirectory(registry, workspace, (error, envId) => {
      this.log(`[router] 无法解析工作区环境 ${envId}: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (workspaceDir) return workspaceDir
    const controller = this.ctx.get?.('sessionController') as unknown as { list(request: object): Promise<{ items?: Array<{ sessionId: string; cwd?: string }> }> } | undefined
    if (controller?.list) {
      const row = (await controller.list({}))?.items?.find(item => item.sessionId === record.sessionId)
      if (row?.cwd) return row.cwd
    }
    if (record.adopted) throw new Error(replyText('无法确定当前会话工作区，请使用 /workspace 重新选择。'))
    return undefined
  }

  rename(sessionId: string, title: string): boolean {
    return this.setTitle(sessionId, title, 'user')
  }

  isAdopted(sessionId: string): boolean { return this.store.list().some(record => record.sessionId === sessionId && record.adopted) }

  /** 只返回是否占用，不向列表暴露其他聊天身份。 */
  isBoundElsewhere(sessionId: string, channelId: string, kind: ChatKind, chatId: string): boolean {
    const key = sessionKeyOf(channelId, kind, chatId)
    return this.store.list().some(item => !item.detached && item.sessionId === sessionId && sessionKeyOf(item.channel, item.kind, item.chatId) !== key)
  }

  /** 显式换绑保留旧历史与运行句柄，不改变 Host 会话的归属或默认配置。 */
  async bind(channelId: string, kind: ChatKind, chatId: string, sessionId: string, title: string, agent: unknown, cwd?: string, signal?: AbortSignal): Promise<void> {
    await this.channelOperations.run(channelId, async () => {
      const key = sessionKeyOf(channelId, kind, chatId)
      signal?.throwIfAborted()
      const other = this.isBoundElsewhere(sessionId, channelId, kind, chatId)
      if (other) throw Object.assign(new Error(replyText('该会话已关联其他聊天，不能重复绑定。')), { code: 'im/session-in-use' })
      const old = this.live.get(key)
      const previous = this.store.list().find(item => item.sessionId === sessionId)
      this.store.upsert(key, { ...previous, channel: channelId, kind, chatId, sessionId, title: previous?.titleSource === 'user' ? previous.title : title, ...(cwd ? { cwd } : {}), adopted: true, detached: false, muted: false, updatedAt: new Date().toISOString() })
      if (old && old.sessionId !== sessionId) this.historical.set(old.sessionId, old)
      const binding = this.historical.get(sessionId) ?? { key, channelId, kind, chatId, sessionId, handle: { agent, dispose: async () => {} } }
      Object.assign(binding, { key, channelId, kind, chatId })
      this.historical.delete(sessionId)
      this.live.set(key, binding)
      this.unbindOthersForChat(channelId, kind, chatId, sessionId)
    })
  }

  setTitle(sessionId: string, title: string, source: 'message' | 'host' | 'user'): boolean {
    const rec = this.store.list().find((item) => item.sessionId === sessionId)
    if (!rec) return false
    const acceptsInitialMessage = rec.titleSource === 'pending' || (!rec.titleSource && !rec.title.trim())
    if (!title.trim()
      || (source === 'message' && !acceptsInitialMessage)
      || (source === 'host' && rec.titleSource === 'user')) return false
    if (rec.title === title && rec.titleSource === source) return true
    this.store.updateSession({
      ...rec,
      title,
      titleSource: source,
      updatedAt: new Date().toISOString(),
    })
    return true
  }

  async pruneMissingSessions(): Promise<number> {
    const known = await this.knownSessionIds()
    if (known === undefined) return 0
    let removed = 0
    for (const rec of this.store.list()) {
      if (known.has(rec.sessionId)) continue
      await this.channelOperations.run(rec.channel, () => this.removeFromChannel(rec.sessionId, false))
      removed += 1
    }
    if (removed > 0) this.log(`[router] 已清理 ${removed} 条宿主已删除的频道映射`)
    return removed
  }

  private async knownSessionIds(): Promise<Set<string> | undefined> {
    try {
      // 未 inject sessions 时不能读 ctx.sessions，否则 Cordis 会直接把 Host 打挂
      const live = this.ctx.get?.('sessions') as { list?: () => readonly { readonly id: string }[] } | undefined
      const persistence = this.ctx.get?.('sessionPersistence') as SessionPersistenceList | undefined
      const canListLive = typeof live?.list === "function"
      const canListStored = typeof persistence?.list === "function"
      // 仅凭活会话列表不能判断已卸载的历史日志是否被删除。
      if (!canListStored) return undefined
      const ids = new Set<string>()
      if (canListLive && live.list) {
        for (const session of live.list()) ids.add(String(session.id))
      }
      if (canListStored && persistence.list) {
        for (const item of await persistence.list()) ids.add(storedHeader(item).id)
      }
      return ids
    } catch {
      return undefined
    }
  }

  async ensure(sessionId: string): Promise<boolean> {
    const rec = this.store.list().find((item) => item.sessionId === sessionId)
    if (!rec) return false
    return this.channelOperations.run(rec.channel, async () => {
      if (this.isArchived(sessionId)) return false
      const key = sessionKeyOf(rec.channel, rec.kind, rec.chatId)
      const current = this.live.get(key)
      if (this.historical.has(sessionId) || (current?.sessionId === sessionId && current.handle)) return true
      const binding = await this.resume(rec)
      if (!binding) return false
      if (this.store.get(key)?.sessionId === sessionId) this.live.set(key, binding)
      else this.historical.set(sessionId, binding)
      return true
    })
  }

  async disposeAll(): Promise<void> {
    const channels = [...new Set([...this.live.values(), ...this.historical.values()].map((item) => item.channelId))]
    await Promise.all(channels.map((channelId) => this.disposeChannel(channelId)))
    this.live.clear()
    this.historical.clear()
  }

  /** 卸载不代表删除日志；只有可靠确认日志不存在才清除索引。 */
  async onHostDisposed(sessionId: string): Promise<boolean> {
    if (this.reloadDisposed.delete(sessionId)) {
      this.historical.delete(sessionId)
      for (const [key, item] of this.live) {
        if (item.sessionId === sessionId) this.live.delete(key)
      }
      return false
    }
    const known = await this.knownSessionIds()
    if (known === undefined || known.has(sessionId)) {
      this.historical.delete(sessionId)
      for (const [key, item] of this.live) {
        if (item.sessionId === sessionId) this.live.delete(key)
      }
      return false
    }
    const record = this.store.list().find(item => item.sessionId === sessionId)
    if (!record) return false
    return this.channelOperations.run(record.channel, () => this.removeFromChannel(sessionId, false))
  }

  /**
   * 投递一条普通用户消息。`steer` 模式在宿主 Agent 提供 next-step 注入时作为补充指令
   * 立即进入运行中的任务；旧宿主没有 `steer` 时保持排队投递，消息不丢失、语义可预期。
   */
  followup(binding: ChatBinding, message: unknown, mode: SendMode = 'queue'): void {
    const raw = binding.handle?.agent ?? this.ctx.agents?.get?.(binding.sessionId)
    const agent = raw as { followup?: (message: unknown) => void; steer?: (message: unknown) => void } | undefined
    if (!agent?.followup) throw new Error(`会话 ${binding.sessionId} 当前没有运行中的 agent`)
    if (mode === 'steer' && typeof agent.steer === 'function') {
      agent.steer(message)
      return
    }
    agent.followup(message)
  }

  async disposeChannel(channelId: string): Promise<void> {
    await this.channelOperations.run(channelId, () => this.disposeChannelNow(channelId))
  }

  async resetChannelSessions(channelId: string): Promise<void> {
    await this.channelOperations.run(channelId, async () => {
      await this.disposeChannelNow(channelId)
      // 工作区属于会话创建参数，不能拿旧 sessionId 在新目录恢复；仅解除映射，保留 Host 中的历史日志。
      for (const record of this.store.list()) {
        if (record.channel !== channelId) continue
        this.store.retain(sessionKeyOf(record.channel, record.kind, record.chatId))
      }
    })
  }

  private async disposeChannelNow(channelId: string): Promise<void> {
    for (const [id, item] of this.historical) {
      if (item.channelId !== channelId) continue
      this.reloadDisposed.add(id)
      await this.disposeHandle(item)
      this.historical.delete(id)
    }
    const entries = [...this.live].filter(([, item]) => item.channelId === channelId)
    for (const [, item] of entries) this.reloadDisposed.add(item.sessionId)
    await Promise.all(entries.map(async ([key, item]) => {
      await this.disposeHandle(item)
      this.live.delete(key)
    }))
  }

  private async disposeHandle(item: ChatBinding): Promise<void> {
    if (!item.handle) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      Promise.resolve().then(() => item.handle!.dispose()).then(
        () => 'disposed' as const,
        (error) => {
          this.log(`[router] 卸载会话失败 ${item.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          return 'failed' as const
        },
      ),
      new Promise<'timed-out'>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), this.disposeTimeoutMs)
      }),
    ])
    if (timer) clearTimeout(timer)
    if (result === 'timed-out') this.log(`[router] 卸载会话超时 ${item.sessionId}，已解除本地引用`)
  }

  private async removeFromChannel(sessionId: string, retainArchived = true): Promise<boolean> {
    const rec = this.store.list().find((item) => item.sessionId === sessionId)
    if (!rec) return false
    const key = sessionKeyOf(rec.channel, rec.kind, rec.chatId)
    const current = this.live.get(key)
    const live = current?.sessionId === sessionId ? current : this.historical.get(sessionId)
    if (live?.handle) {
      this.reloadDisposed.add(sessionId)
      await this.disposeHandle(live)
    }
    if (current?.sessionId === sessionId) this.live.delete(key)
    this.historical.delete(sessionId)
    if (retainArchived && this.isArchived(sessionId)) {
      if (this.store.get(key)?.sessionId === sessionId) this.store.retain(key)
    } else this.store.removeSession(sessionId)
    return true
  }

  async remove(sessionId: string): Promise<boolean> {
    const rec = this.store.list().find((item) => item.sessionId === sessionId)
    if (!rec) return false
    return this.channelOperations.run(rec.channel, () => this.removeFromChannel(sessionId))
  }

  /** 归档失败后，仅在可靠确认日志缺失时清理残留索引。 */
  async cleanupMissing(sessionId: string): Promise<boolean> {
    const rec = this.store.list().find(item => item.sessionId === sessionId)
    if (!rec) return true
    return this.channelOperations.run(rec.channel, async () => {
      const persistence = this.ctx.get?.('sessionPersistence') as SessionPersistenceList | undefined
      if (!persistence?.list) return false
      try {
        if ((await persistence.list()).map(storedHeader).some(header => header.id === sessionId)) return false
      } catch { return false }
      return this.removeFromChannel(sessionId, false)
    })
  }

  private samePath(left: string, right: string): boolean {
    return sameWorkspacePath(left, right)
  }

  private async create(channelId: ChannelInstanceId, kind: ChatKind, chatId: string, title: string, cwd?: string, signal?: AbortSignal): Promise<ChatBinding> {
    const key = sessionKeyOf(channelId, kind, chatId)
    const sessionId = createImSessionId()
    const config = { ...this.resolveConfig(channelId), ...(cwd ? { cwd } : {}) }
    const handle = await this.createHandle(sessionId, channelId, config)
    const record: SessionRecord = {
      sessionId,
      channel: channelId,
      kind,
      chatId,
      title,
      titleSource: 'pending',
      agentPreset: config.agentPreset || 'standard',
      cwd: config.cwd || process.cwd(),
      updatedAt: new Date().toISOString(),
    }
    try {
      signal?.throwIfAborted()
      this.store.upsert(key, record)
    } catch (error) {
      await this.disposeHandle({ key, channelId, kind, chatId, sessionId, handle })
      throw error
    }
    const binding: ChatBinding = { key, channelId, kind, chatId, sessionId, handle }
    this.live.set(key, binding)
    this.log(`[router] 新建 IM 会话 ${sessionId}`)
    return binding
  }

  private async resume(record: SessionRecord): Promise<ChatBinding | undefined> {
    if (record.adopted) {
      const controller = this.ctx.get?.('sessionController') as unknown as { resolveAgent(id: string): Promise<{ agent?: unknown }> } | undefined
      if (!controller?.resolveAgent) return undefined
      const result = await controller.resolveAgent(record.sessionId)
      if (!result.agent) return undefined
      return { key: sessionKeyOf(record.channel, record.kind, record.chatId), channelId: record.channel, kind: record.kind, chatId: record.chatId,
        sessionId: record.sessionId, handle: { agent: result.agent, dispose: async () => {} } }
    }
    const liveAgent = this.ctx.agents?.get?.(record.sessionId)
    if (liveAgent) {
      await this.restoreSessionWorkspace(record, liveAgent)
      const binding: ChatBinding = {
        key: sessionKeyOf(record.channel, record.kind, record.chatId),
        channelId: record.channel,
        kind: record.kind,
        chatId: record.chatId,
        sessionId: record.sessionId,
      }
      return binding
    }
    if (!this.ctx.agents?.resume) return undefined
    try {
      const handle = await this.ctx.agents.resume({
        resumeSessionId: record.sessionId,
        agentOptions: {
          ...this.resolveAgentOptions(record.channel),
          ...(this.resolveConfig(record.channel).reasoningEffort ? { reasoningEffort: this.resolveConfig(record.channel).reasoningEffort } : {}),
        },
        setup: this.presetSetup(record.channel, record.agentPreset, true),
      })
      await this.restoreSessionWorkspace(record, handle.agent)
      return {
        key: sessionKeyOf(record.channel, record.kind, record.chatId),
        channelId: record.channel,
        kind: record.kind,
        chatId: record.chatId,
        sessionId: record.sessionId,
        handle,
      }
    } catch (error) {
      this.log(`[router] 恢复会话失败 ${record.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  private async createHandle(sessionId: string, channelId: string, config: EngineConfig = this.resolveConfig(channelId)) {
    const agents = this.ctx.agents
    if (!agents?.create) throw new Error(replyText('当前 Host 没有 agents 服务，无法创建 IM 会话'))
    // IM 保持普通会话（不设置 subagent origin）；Chat prompt 会拒绝子代理所有权。
    // IM 与任务的区分靠 sessionId 的 im: 前缀。
    // 必须带上当前默认模型，否则 deployment:persona 的 {{model}} 组装会失败。
    const agentOptions = this.resolveAgentOptions(channelId)
    this.log(`[router] ${channelId} 使用模型 ${agentOptions.provider}/${agentOptions.model}${config.reasoningEffort ? ` ${config.reasoningEffort}` : ''}`)
    const create = () => agents.create({
      sessionId,
      meta: {
        cwd: config.cwd || process.cwd(),
        ...(config.agentPreset ? { agentPreset: config.agentPreset } : {}),
      },
      agentOptions: {
        ...agentOptions,
        ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      },
      setup: this.presetSetup(channelId),
    })
    const handle = await (agents.withoutInitiator ? agents.withoutInitiator(create) : create())
    // Chat's selectionFor() restores the durable pending selection, not this
    // router's assembly hook. Seed NEW sessions so an image-first message uses
    // the account model. Never rewrite a resumed session's current selection.
    const session = handle.agent?.session as { append?: (type: string, data: unknown) => void } | undefined
    if (config.provider && config.model && session?.append) {
      try {
        session.append('model/selection', {
          provider: config.provider,
          model: config.model,
          ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
        })
      } catch (error) {
        // Older Hosts may not register this event; preserve legacy text input.
        this.log(`[router] 无法记录初始模型选择: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return handle
  }

  /** 首轮之后才与普通工作区关联，避免宿主复用频道空白会话。 */
  /**
   * 首轮消息开始时，若该 IM 会话此前未加入工作区，在此安全挂回匹配的工作区。
   * 频道会话的工作区成员关系由插件按需生命周期维护（空白时不挂入，首轮消息触发时挂入）。
   */
  async onTurnStarted(sessionId: string, active: () => boolean): Promise<void> {
    if (!isImSessionId(sessionId)) return
    const record = this.store.findSession(sessionId)
    if (!record || record.adopted) return
    await this.channelOperations.run(record.channel, async () => {
      const current = this.store.findSession(sessionId)
      if (current) await this.syncWorkspaceMembership(current, false, active)
    })
  }

  async recoverMappedSessions(active: () => boolean): Promise<void> {
    if (!active()) return
    await this.recoverHistory()
    if (active()) await this.pruneMissingSessions()
  }

  async attachMappedSessions(active: () => boolean = () => true): Promise<void> {
    const started = Date.now()
    const records = this.store.list().filter(record => !record.adopted && isImSessionId(record.sessionId))
    if (!records.length || !active()) return
    const controller = this.ctx.get?.('sessionController') as { list?(request: object): Promise<{ items: readonly { sessionId: string; blank?: boolean }[] }> } | undefined
    if (!controller?.list) {
      this.log('[router] sessionController 未就绪或未提供 list 接口，跳过启动期工作区空白会话核对')
      return
    }
    try {
      const { items } = await controller.list({})
      const blank = new Map(items.map(row => [row.sessionId, row.blank]))
      for (const { channel, sessionId } of records) {
        if (!active()) return
        await this.channelOperations.run(channel, async () => {
          const record = this.store.findSession(sessionId)
          if (!record || !active()) return
          let isBlank = blank.get(sessionId)
          const registry = this.ctx.get?.('workspaceRegistry') as WorkspaceLookup | undefined
          if (isBlank !== true && registry?.list().some(workspace => workspace.sessionIds?.includes(sessionId))) {
            // The host list can report a cold session with no projection as nonblank.
            const query = this.ctx.get?.('sessionQuery') as {
              observeSession?(id: string): Promise<Disposable & { events: readonly { type: string }[] }>
            } | undefined
            if (query?.observeSession) {
              try {
                using observed = await query.observeSession(sessionId)
                isBlank = !observed.events.some(event => event.type === 'turn/start')
              } catch (error) {
                this.log(`[router] 无法读取会话 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
              }
            }
          }
          await this.syncWorkspaceMembership(record, isBlank, active)
        })
      }
    } catch (error) {
      this.log(`[router] 无法核对工作区会话成员: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.log(`[boot] attachMappedSessions ${Date.now() - started}ms`)
  }

  private async restoreSessionWorkspace(record: SessionRecord, agent: unknown): Promise<void> {
    const session = (agent as { session?: { id?: string; events?: readonly { type: string; data?: unknown }[] } } | undefined)?.session
    const events = await readSessionHistory(this.ctx, session)
    const latest = readSessionTitle(events?.findLast(event => event.type === 'session/title')?.data)
    if (latest) this.setTitle(record.sessionId, latest.title, latest.source)
    await this.syncWorkspaceMembership(record, events && !events.some(event => event.type === 'turn/start'))
  }

  private async recoverHistory(): Promise<void> {
    try {
      const persistence = this.ctx.get?.('sessionPersistence') as SessionPersistenceList | undefined
      if (!persistence?.list) return
      for (const item of await persistence.list()) {
        let header: StoredHeader
        try { header = storedHeader(item) } catch (error) {
          this.log(`[router] 跳过无法识别的历史条目: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        const parsed = parseImSessionId(header.id)
        if (!parsed) continue
        this.store.saveHistory({
          sessionId: header.id, ...parsed,
          title: parsed.chatId, ...(header.cwd ? { cwd: header.cwd } : {}),
          updatedAt: new Date(Number.isFinite(header.createdAt) ? header.createdAt! : 0).toISOString(),
        })
      }
    } catch (error) {
      this.log(`[router] 恢复历史索引失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private isArchived(sessionId: string): boolean {
    try {
      const ids = this.ctx.get?.('workspaceRegistry')?.archivedSessionIds
      if (!ids) return false
      return ids.some((id: unknown) => String(id) === sessionId)
    } catch {
      return false
    }
  }

  private async syncWorkspaceMembership(record: SessionRecord, blank: boolean | undefined, active = () => true): Promise<void> {
    const { sessionId, channel, cwd } = record
    if (!active() || record.adopted || !isImSessionId(sessionId) || typeof blank !== 'boolean' || this.isArchived(sessionId)) return
    let registry: WorkspaceLookup | undefined
    let workspaces: WorkspaceMemberList[]
    try {
      registry = this.ctx.get?.('workspaceRegistry') as WorkspaceLookup | undefined
      workspaces = registry?.list() ?? []
    } catch (error) {
      this.log(`[router] 无法读取工作区成员: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const members = workspaces.filter(workspace => workspace.sessionIds?.includes(sessionId))
    // 启动快照之后若已真实开始一轮，不能摘掉已经挂回的会话。
    if (blank && readLiveSessionHistory(this.ctx.agents?.get?.(sessionId)?.session)?.some(event => event.type === 'turn/start')) blank = false
    if (!blank) {
      if (!members.length) await this.attachWorkspace(sessionId, channel, workspaces, cwd, registry)
      return
    }
    for (const workspace of members) {
      if (!active()) return
      try {
        if (typeof workspace.detachSession === 'function') {
          await workspace.detachSession(sessionId)
        } else {
          const label = resolveWorkspaceDirectory(registry, workspace, (error, envId) => {
            this.log(`[router] 无法解析工作区环境 ${envId}: ${error instanceof Error ? error.message : String(error)}`)
          }) ?? String(workspace.id ?? '未知工作区')
          this.log(`[router] 工作区 ${label} 未提供 detachSession 方法，无法摘除 ${sessionId}`)
        }
      } catch (error) {
        this.log(`[router] 无法摘除空白 IM 会话 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private async attachWorkspace(sessionId: string, channelId: string, workspaces: WorkspaceMemberList[], cwd?: string, registry?: WorkspaceLookup): Promise<void> {
    if (!workspaces.length) return
    const preferred = cwd || this.resolveConfig(channelId).cwd || process.cwd()
    const entries = workspaces.map(workspace => ({
      workspace,
      dir: resolveWorkspaceDirectory(registry, workspace, (error, envId) => {
        this.log(`[router] 无法解析工作区环境 ${envId}: ${error instanceof Error ? error.message : String(error)}`)
      }),
    }))
    // 0.4.0+ 的 attachSession 不再比对会话目录，必须显式排除主目录解析失败的异常工作区，避免无 cwd 历史会话被静默误挂。
    const candidates = entries.filter((item): item is { workspace: WorkspaceMemberList; dir: string } =>
      item.dir !== undefined && (!cwd || this.samePath(item.dir, preferred)))
    const ordered = [...candidates].sort((left, right) => {
      const leftHit = this.samePath(left.dir, preferred) ? 0 : 1
      const rightHit = this.samePath(right.dir, preferred) ? 0 : 1
      return leftHit - rightHit
    })
    let lastError = ''
    for (const { workspace, dir } of ordered) {
      try {
        await workspace.attachSession(sessionId)
        this.log(`[router] 已把 ${sessionId} 挂到工作区 ${dir}`)
        return
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    this.log(`[router] 挂载会话失败 ${sessionId}: ${lastError || replyText('目标工作区不可用')}`)
  }

  private resolveAgentOptions(channelId: string): { provider: string; model: string } {
    const config = this.resolveConfig(channelId)
    return resolveImAgentOptions({
      provider: config.provider,
      model: config.model,
      fallback: readHostDefaultModel(this.ctx),
    })
  }

  private presetSetup(channelId: string, savedPreset?: string, restoring = false) {
    const ctx = this.ctx
    const config = this.resolveConfig(channelId)
    const preset = savedPreset || config.agentPreset || 'standard'
    const permission = config.permissionPreset
    return async (agentCtx: unknown, explicitAgent?: SetupAgent) => {
      // 0.1.5 显式传入 Agent；仅旧版单参数契约读取作用域属性。
      const agent = explicitAgent ?? (agentCtx as { agent?: SetupAgent }).agent
      const session = agent?.session
      const events = await readSessionHistory(ctx, session)
      // 在挂载前读取历史；来源不可读取时也不冒险覆盖已有权限。
      const preservePermission = restoring && (!events || events.some(event => ['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type ?? '')))
      if (ctx.agentPresets?.mount) await ctx.agentPresets.mount(agentCtx, preset)
      // Account defaults belong in agentOptions (including on legacy Hosts),
      // not a second installModelSelection middleware. Its outer after-next
      // override would defeat Chat's session selection and image admission.
      // New sessions also persist their initial selection in createHandle().
      if (permission && !preservePermission) {
        try {
          const permissionPresets = ctx.permissionPresets
          if (!permissionPresets) throw new Error(replyText('Host 未提供官方权限预设服务'))
          if (agent?.session) permissionPresets.set(agent.session, permission)
        } catch (error) {
          this.log(`[router] 无法应用权限 ${permission}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  }
}
