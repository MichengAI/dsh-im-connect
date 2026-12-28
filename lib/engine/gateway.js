import { DeferredDelivery, DeliveryRejected, DeliveryUnavailable } from './deferred-delivery.js';
import { readLiveSessionHistory, hasSessionHistoryCapability } from './session-history.js';
import { ChoiceSendError } from './choice-delivery.js';
import { sleepWithSignal } from './abort.js';
import { ThinkingDisplayTracker, normalizeThinkingDisplay } from './thinking-display.js';
import { assistantText, isSilentReplyText } from './assistant-text.js';
import { readDeliveryHistory } from './delivery-history.js';
import { FileInputError, filePromptParts } from './file-input.js';
import { ChoiceStore, DEFAULT_CHOICE_TTL_MS } from './choices.js';
import { extractErrorDetail, MessageProgress, ProgressTracker } from './message-progress.js';
import { notice, replyText, withReplyLocale } from './command-locale.js';
import { FileDelivery } from './file-delivery.js';
import { ChatCommands } from './chat-commands.js';
import { canExecuteCommand, normalizeCommandPermissions } from './command-permissions.js';
import { ImageInputError, imageInputFailure, imagePromptPart } from './image-input.js';
import { APPROVAL_WAIT_MS, ApprovalBroker, buildApprovalPrompt } from './approval.js';
import { SessionMerger } from './merge.js';
import { KeyedSerialQueue } from './keyed-queue.js';
import { SessionRouter } from './router.js';
import { initialSessionTitle, readSessionTitle } from './session-title.js';
import { feishuGroupSenderInstruction, mergeGroupContexts, prependGroupContext } from './group-context.js';
import { readSessionHistory } from './session-history.js';
import { TopicTitleStore, clampTopicName } from './topic-title.js';
import { archiveStateOf } from './session-archive.js';
import { decideAccess } from './access.js';
import { splitText } from './split.js';
import { describeToolCall, formatThinkingChars, formatToolDuration } from './status-line.js';
import { channelSupportsSegmentReply } from '../channels/meta.js';
import { isFeishuThreadChatId } from '../channels/feishu.js';
import { DEFAULT_SEGMENT_DELAY_MAX_SECS, DEFAULT_SEGMENT_DELAY_MIN_SECS, DEFAULT_SEGMENT_MARKER, randomSegmentDelay, segmentInstruction, splitSegments, } from './segments.js';
import { ReplyStreamHub, isAssistantTextDelta } from './reply-stream.js';
import { QuestionBroker, formatUserQuestion, validUserQuestion, } from './question.js';
/** 分片发送的退避表（毫秒）：第一次立即，随后 1s/3s/8s/20s，累计约 32s。 */
const SEND_RETRY_DELAYS_MS = [0, 1_000, 3_000, 8_000, 20_000];
/**
 * 一条回复（含它的所有分片）允许用于等待重试的总时长。
 * 退避是按分片走的，没有这个上限时一条多分片回复能把回合拖到几分钟。
 */
const SEND_RETRY_BUDGET_MS = 30_000;
/** 空闲阈值写进提示语：整小时按小时说，零头按分钟说。 */
function formatIdleLimit(ms) {
    return ms >= 3_600_000 && ms % 3_600_000 === 0
        ? replyText('{0} 小时', String(Math.round(ms / 3_600_000)))
        : replyText('{0} 分钟', String(Math.max(1, Math.round(ms / 60_000))));
}
/**
 * 是否有明确证据证明本次发送未落地。
 *
 * {@link DeliveryUnavailable} 只用于适配器证明连接建立前失败、请求尚未提交。
 * 另一类是渠道显式抛出的 {@link DeliveryRejected}（例如微信
 * `/ilink/bot/sendmessage ret=-2 … prepare failed`、HTTP 429/503）：
 * 这类响应说明请求到达平台但未被受理，重发不会让用户收到两条。
 *
 * 不按「是不是普通 Error」推断：渠道里的普通错误还可能来自本地校验、
 * 上传或媒体处理，也可能是平台已部分处理后的 5xx。超时与网络中断下
 * 请求可能已经落地。这些都保持「送达未知」，只由用户用 `/delivery retry` 决定。
 */
export function isDefiniteSendFailure(error) {
    return error instanceof DeliveryRejected || error instanceof DeliveryUnavailable;
}
function isAskTimedOutReason(reason) {
    return typeof reason === 'object' && reason !== null && reason.code === 'ASK_TIMED_OUT';
}
const USER_QUESTION_WRAPPER = Symbol('dsh-im-connect.user-question-wrapper');
export class ImEngine {
    ctx;
    store;
    seen;
    config;
    log;
    onUnauthorized;
    resolveConfig;
    resolvePrivateAccess;
    resolveCommandPermissions;
    sendRetryDelaysMs;
    resolveGroupAccess;
    deferred;
    deferredTimer;
    recovering = false;
    recoveryCursor = 0;
    recoveryScope = new AbortController();
    observedTurns = new Map();
    channels = new Map();
    router;
    broker = new ApprovalBroker();
    questions = new QuestionBroker();
    merger;
    extraAllow = new Map();
    sessionActors = new Map();
    chatActors = new Map();
    interactionMessageIds = new Map();
    questionActors = new Map();
    questionDeliveries = new Map();
    questionPromptDelivered = new Set();
    queues = new Map();
    interactionQueues = new Map();
    streams = new ReplyStreamHub();
    thinking = new ThinkingDisplayTracker(error => {
        this.log(`[im-thinking] 思考过程投递失败: ${error instanceof Error ? error.name : 'Error'}`);
    });
    /** 每个聊天当前回合的中间态计数：思考字数、工具步数、正文是否已开流。 */
    streamHints = new Map();
    disposeEvents = [];
    wrappedUserQuestionServices = new WeakSet();
    /** 归档集合读不到时只告警一次，避免每条消息刷日志。 */
    archivedUnknownWarned = false;
    legacyServiceTimer;
    disposed = false;
    questionSelections = new Map();
    choices;
    progress = new ProgressTracker(result => {
        void this.notifyCompletion(result).catch(() => this.log('[im-progress] 完成通知发送失败，不重试任务'));
    }, (sessionId, turn, delivered, rejected) => {
        try {
            this.deferred.complete(sessionId, turn, delivered, rejected);
        }
        catch {
            this.log('[im-delivery] 交付确认落盘失败，保留未知状态');
        }
    });
    mergedMessages = new Map();
    fileDelivery;
    chatCommands;
    commandScopes = new Map();
    inputScopes = new Map();
    /** 显式声明 NO_REPLY 静默协议的回合，收口时不追加任何通知。 */
    silentTurns = new Set();
    recordSilentTurn(sessionId, turn) {
        if (turn === undefined)
            return;
        if (this.silentTurns.size >= 1024) {
            const oldest = this.silentTurns.values().next().value;
            if (oldest)
                this.silentTurns.delete(oldest);
        }
        this.silentTurns.add(`${sessionId}:${turn}`);
    }
    /** 话题名回写状态：默认一个话题只命名一次。 */
    topicTitles;
    topicWrites = new KeyedSerialQueue();
    // Host observers are fire-and-forget: final delivery must finish before turn cleanup.
    replyFinalization = new KeyedSerialQueue();
    /**
     * @param sendRetryDelaysMs 分片发送退避表；测试可传 `[0]` 关闭等待。
     * @param topicTitleFile 话题名状态文件；缺省只在进程内去重。
     */
    constructor(ctx, store, seen, config, log, onUnauthorized, resolveConfig = () => config, resolvePrivateAccess = () => 'approved', resolveCommandPermissions = () => normalizeCommandPermissions(undefined), deliveryFile, sendRetryDelaysMs = SEND_RETRY_DELAYS_MS, topicTitleFile, resolveGroupAccess = () => 'all') {
        this.ctx = ctx;
        this.store = store;
        this.seen = seen;
        this.config = config;
        this.log = log;
        this.onUnauthorized = onUnauthorized;
        this.resolveConfig = resolveConfig;
        this.resolvePrivateAccess = resolvePrivateAccess;
        this.resolveCommandPermissions = resolveCommandPermissions;
        this.sendRetryDelaysMs = sendRetryDelaysMs;
        this.resolveGroupAccess = resolveGroupAccess;
        this.topicTitles = new TopicTitleStore(topicTitleFile);
        this.deferred = new DeferredDelivery(deliveryFile);
        if (deliveryFile) {
            this.deferredTimer = setInterval(() => { void this.recoverDeliveries(); }, 30_000);
            this.deferredTimer.unref();
        }
        this.choices = new ChoiceStore(log, config.choiceTtlMinutes);
        // DSH 的真实 agents 类型比路由器所需的最小会话契约更严格，在此处完成边界适配。
        this.router = new SessionRouter(ctx, store, config, log, resolveConfig, {
            onDeliveryStopped: binding => {
                this.streams.reset(`${binding.channelId}:${binding.chatId}`, binding.sessionId);
                this.thinking.cancelSession(binding.sessionId);
            },
        });
        this.fileDelivery = new FileDelivery(ctx, log);
        this.chatCommands = new ChatCommands(ctx, this.router, id => this.questions.has(id) || this.broker.has(id), (id, msg) => { if (msg.userId)
            this.sessionActors.set(id, msg.userId); }, (channel, msg, text, choices, session, allowNumber = true) => this.choices.show(channel, msg, text, choices, session, undefined, undefined, allowNumber), (sessionId, title) => { void this.renameTopicNow(sessionId, title); }, (channel, msg, action) => this.topicNameCommand(channel, msg, action), config.choiceTtlMinutes);
        this.merger = new SessionMerger((config.mergeTimeoutSecs || 5) * 1000, (key, text) => {
            const sep = key.indexOf(':');
            const channelId = key.slice(0, sep);
            const rest = key.slice(sep + 1);
            const channel = this.channels.get(channelId);
            if (!channel)
                return;
            const fallback = { chatId: rest.split(':').slice(1).join(':') || rest, text, kind: rest.startsWith('group:') ? 'group' : 'dm' };
            const sources = this.takeMergedMessages(key, fallback);
            const merged = this.composeMergedMessage(fallback, sources);
            // 合并窗口回调不在任何请求链路里，必须自兜底，否则 rejection 无人接
            void this.injectMergedSafely(channel, merged, sources);
        });
        const on = this.ctx.on;
        if (typeof on === 'function') {
            for (const kind of ['inserted', 'claimed', 'discarded']) {
                this.disposeEvents.push(on(`agent/inbox/${kind}`, (...args) => {
                    const payload = args[0];
                    if (kind === 'claimed' && Number.isSafeInteger(payload.turn)) {
                        const id = String(payload.agent?.session?.id ?? payload.agent?.id ?? '');
                        this.deferred.claim(id, payload.turn, payload.message?.source?.rpcId ?? payload.message?.id ?? '');
                    }
                    this.progress.inbox(kind, payload);
                }, { global: true }));
            }
            this.disposeEvents.push(on('session/event', (...args) => {
                void this.onSessionEvent(args[0], args[1]);
            }, { global: true }));
            // 新版宿主将增量移出持久化事件；复用同一投递入口的绑定、准入与冷回合检查。
            this.disposeEvents.push(on('agent/assistant-stream', (...args) => {
                const payload = args[0];
                const chunk = payload?.frame?.chunk;
                if (!payload?.agent?.session?.id || payload.frame?.type !== 'chunk'
                    || !(isAssistantTextDelta(chunk) || (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0)))
                    return;
                void this.onSessionEvent(payload.agent.session, { type: 'assistant/chunk', data: { chunk: payload.frame.chunk } });
            }, { global: true }));
            this.disposeEvents.push(on('session/disposed', (...args) => {
                const id = String(args[0]?.id ?? '');
                if (id === '')
                    return;
                this.cancelSessionInteractions(id);
                void this.router.onHostDisposed(id);
            }, { global: true }));
            // 删除流程先卸载再移除日志；完成通知后重新校验，避免留下可见但打不开的索引。
            this.disposeEvents.push(on('api-session/removed', (...args) => {
                const id = args[0];
                if (typeof id !== 'string' || id === '')
                    return;
                return this.cleanupMissingSession(id).catch(error => {
                    this.log(`[im-session] 清理已删除会话索引失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            }, { global: true }));
            this.disposeEvents.push(on('approval/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onApproval(req, next);
            }, { global: true, prepend: true }));
            this.disposeEvents.push(on('user-questions/request', (...args) => {
                const req = args[0];
                const next = args[1];
                return this.onUserQuestions(req, next);
            }, { global: true, prepend: true }));
            this.disposeEvents.push(on('internal/service', (...args) => {
                if (args[0] === 'userQuestions' && this.installLegacyUserQuestionService(args[1])) {
                    if (this.legacyServiceTimer)
                        clearTimeout(this.legacyServiceTimer);
                    this.legacyServiceTimer = undefined;
                }
            }, { global: true }));
        }
        if (!this.installLegacyUserQuestionService())
            this.scheduleLegacyUserQuestionService();
    }
    renameSession(sessionId, title) {
        return this.router.rename(sessionId, title);
    }
    async removeSession(sessionId) {
        return this.router.remove(sessionId);
    }
    async cleanupMissingSession(sessionId) {
        const removed = await this.router.cleanupMissing(sessionId);
        if (removed)
            this.cancelSessionInteractions(sessionId);
        return removed;
    }
    async ensureSession(sessionId) {
        return this.router.ensure(sessionId);
    }
    setModel(provider, model, reasoningEffort) {
        this.config.provider = provider;
        this.config.model = model;
        this.config.reasoningEffort = reasoningEffort;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    setCwd(cwd) {
        this.config.cwd = cwd;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    setPermission(permission) {
        this.config.permissionPreset = permission;
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        void this.router.disposeAll();
    }
    recoverMappedSessions() {
        return this.router.recoverMappedSessions(() => !this.disposed);
    }
    attachMappedSessions(active) {
        return this.router.attachMappedSessions(() => !this.disposed && active());
    }
    register(channel) {
        this.channels.set(channel.id, channel);
        channel.setMessageHandler((msg) => this.enqueue(channel.id, msg));
        channel.setTopicEditHandler?.((chatId, name) => this.observeTopicEdit(channel.id, chatId, name));
    }
    unregister(channelId) {
        this.cancelInputs(channelId);
        this.channels.delete(channelId);
    }
    addAllowed(channelId, userId) {
        const id = userId.trim();
        if (!id)
            return;
        let set = this.extraAllow.get(channelId);
        if (!set) {
            set = new Set();
            this.extraAllow.set(channelId, set);
        }
        set.add(id);
    }
    async reloadChannel(channelId, options = {}) {
        this.cancelInputs(channelId);
        for (const sessionId of this.router.sessionIdsForChannel(channelId)) {
            this.cancelSessionInteractions(sessionId, new Error('账号配置已更新'));
        }
        if (options.resetSessions)
            await this.router.resetChannelSessions(channelId);
        else
            await this.router.disposeChannel(channelId);
    }
    clearAllowed(channelId) {
        this.extraAllow.delete(channelId);
    }
    dispose() {
        this.disposed = true;
        this.thinking.dispose();
        if (this.deferredTimer)
            clearInterval(this.deferredTimer);
        this.recoveryScope.abort();
        this.choices.clear();
        this.progress.cancel();
        this.mergedMessages.clear();
        this.interactionMessageIds.clear();
        this.chatCommands.clear();
        for (const scope of this.commandScopes.values())
            scope.abort();
        this.commandScopes.clear();
        for (const channelId of this.inputScopes.keys())
            this.cancelInputs(channelId);
        if (this.legacyServiceTimer)
            clearTimeout(this.legacyServiceTimer);
        for (const off of this.disposeEvents)
            off();
        this.fileDelivery.dispose();
        this.broker.dispose();
        this.questions.dispose();
        this.merger.dispose();
        void this.router.disposeAll();
    }
    enqueue(channelId, msg) {
        const key = `${channelId}:${msg.chatId}`;
        // 宿主命令可能等待交互；停止和审批回答不能排在该命令后面造成死锁。
        const binding = this.router.lookup(channelId, msg.kind === 'group' ? 'group' : 'dm', msg.chatId);
        if (this.commandScopes.has(key) && (/^\/stop(?:\s|$)/i.test(msg.text.trim()) || (binding && (this.questions.has(binding.sessionId) || this.broker.has(binding.sessionId)) && !msg.text.trim().startsWith('/')))) {
            void this.handleInbound(channelId, msg);
            return;
        }
        const prev = this.queues.get(key) ?? Promise.resolve();
        const current = prev.catch(() => undefined).then(() => this.handleInbound(channelId, msg));
        this.queues.set(key, current);
        void current.finally(() => {
            if (this.queues.get(key) === current)
                this.queues.delete(key);
        });
    }
    userAllowed(channelId, userId) {
        if (!userId)
            return false;
        return this.extraAllow.get(channelId)?.has(userId) === true;
    }
    cancelSessionInteractions(sessionId, reason) {
        this.thinking.cancelSession(sessionId);
        this.progress.cancel(undefined, sessionId);
        this.deferred.release(sessionId);
        this.observedTurns.delete(sessionId);
        this.broker.cancel(sessionId);
        this.questionSelections.delete(sessionId);
        this.questions.cancel(sessionId, reason);
        this.sessionActors.delete(sessionId);
        this.interactionMessageIds.delete(sessionId);
        this.questionActors.delete(sessionId);
        this.questionDeliveries.delete(sessionId);
        this.questionPromptDelivered.delete(sessionId);
    }
    isAuthorized(channelId, channel, msg) {
        if (msg.userId && this.resolvePrivateAccess(channelId) === 'all')
            return true;
        const local = channel.authorizes?.(msg.userId ?? '');
        if (local === false)
            return false;
        if (local === true)
            return true;
        return this.userAllowed(channelId, msg.userId);
    }
    accessDecision(channelId, channel, msg, addressed = msg.addressed) {
        return decideAccess({
            userAllowed: msg.kind === 'group' ? this.userAllowed(channelId, msg.userId) : this.isAuthorized(channelId, channel, msg),
            kind: msg.kind === 'group' ? 'group' : 'dm',
            addressed,
            groupAccess: this.resolveGroupAccess(channelId),
        });
    }
    /** 归档集合来自宿主全局 archive 集；读不到注册表时按“未归档”处理，只告警一次。 */
    isArchivedSession(sessionId) {
        const state = archiveStateOf(this.ctx, sessionId);
        if (state === 'unknown' && !this.archivedUnknownWarned) {
            this.archivedUnknownWarned = true;
            this.log('[im-archive] 暂时读不到 workspaceRegistry.archivedSessionIds，归档判定按未归档放行');
        }
        return state === 'archived';
    }
    isActorAuthorized(channelId, channel, msg) {
        if (channel.authorizes?.(msg.userId ?? '') === false)
            return false;
        if (msg.kind === 'group') {
            const policy = this.resolveGroupAccess(channelId);
            if (policy === 'disabled')
                return false;
            if (policy === 'approved')
                return this.userAllowed(channelId, msg.userId);
            return true;
        }
        return this.isAuthorized(channelId, channel, msg);
    }
    async rejectUnauthorized(channelId, channel, msg) {
        this.log(`[${channelId}] 拒绝未授权用户 ${msg.userId || '(无 userId)'}`);
        const hint = withReplyLocale(this.ctx, () => this.onUnauthorized?.(channelId, msg) ?? replyText('未授权：请管理员在设置 → IM助理 中批准你的访问。'));
        if (msg.kind !== 'group') {
            await channel.send(msg.chatId, hint).catch(() => undefined);
        }
    }
    async handleInbound(channelId, msg) {
        const channel = this.channels.get(channelId);
        if (!channel)
            return;
        try {
            if (msg.messageId && this.seen.has(`${channelId}:${msg.messageId}`))
                return;
            if (msg.messageId)
                this.seen.add(`${channelId}:${msg.messageId}`);
            const decision = this.accessDecision(channelId, channel, msg);
            if (decision === 'ignore')
                return;
            if (decision === 'deny') {
                if (!msg.media?.length && await this.answerApproval(channelId, msg, this.approvalVerdict(msg.text)))
                    return;
                await this.rejectUnauthorized(channelId, channel, msg);
                return;
            }
            if (msg.userId)
                this.chatActors.set(`${channelId}:${msg.kind === 'group' ? 'group' : 'dm'}:${msg.chatId}`, msg.userId);
            if (!/^\/delivery(?:\s|$)/i.test(msg.text.trim()))
                void this.recoverDeliveries(channel, msg);
            let text = msg.text.trim();
            const kind = msg.kind === 'group' ? 'group' : 'dm';
            const binding = this.router.lookup(channelId, kind, msg.chatId);
            const selected = this.choices.resolve(channelId, msg, binding?.sessionId, !binding || (!this.questions.has(binding.sessionId) && !this.broker.has(binding.sessionId)));
            if (selected === '') {
                await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('选项已失效或不属于当前操作，请重新打开 /menu。')));
                return;
            }
            if (selected?.startsWith('#question:') && binding) {
                const current = this.questions.current(binding.sessionId);
                if (!current)
                    return;
                this.interactionMessageIds.set(binding.sessionId, msg.messageId);
                const index = Number(selected.slice('#question:'.length));
                const values = this.questionSelections.get(binding.sessionId) ?? new Set();
                if (values.has(index))
                    values.delete(index);
                else
                    values.add(index);
                this.questionSelections.set(binding.sessionId, values);
                await this.deliverQuestionInteraction(binding.sessionId, channel, msg.chatId, this.formatQuestion(current.question, current.index, current.total, { requiresMention: kind === 'group', selected: values }), this.questions.signal(binding.sessionId));
                return;
            }
            if (selected !== undefined) {
                text = selected;
                msg = { ...msg, text, actionToken: undefined };
            }
            if (text.startsWith('/') && !msg.media?.length) {
                if (!canExecuteCommand(this.resolveCommandPermissions(channelId), kind, msg.userId)) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('当前聊天未开启命令权限，可以继续正常对话。')));
                    return;
                }
                const command = text.split(/\s+/, 1)[0]?.toLowerCase();
                const mergeKey = `${channelId}:${kind}:${msg.chatId}`;
                if (command === '/stop') {
                    this.merger.cancel(mergeKey);
                    this.mergedMessages.delete(mergeKey);
                }
                else if (this.merger.has(mergeKey)) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('上一条消息正在合并，尚未执行本次命令。等待提交后再发 {0}。', command || '/help')));
                    return;
                }
                if ((command === '/new' || command === '/clear')
                    && binding
                    && (this.questions.has(binding.sessionId) || this.broker.has(binding.sessionId))) {
                    await this.deliver(channel, msg.chatId, withReplyLocale(this.ctx, () => replyText('请先完成当前问题或审批，再执行 /{0}。', command.slice(1))));
                    return;
                }
                const reply = await this.handleCommand(channel, msg);
                this.router.touch(channel.id, kind, msg.chatId);
                if (reply)
                    await this.deliver(channel, msg.chatId, reply);
                return;
            }
            if (binding && this.questions.has(binding.sessionId)) {
                const questionActor = this.questionActors.has(binding.sessionId) ? this.questionActors.get(binding.sessionId) : this.sessionActors.get(binding.sessionId);
                let isAuthorizedActor = false;
                if (questionActor) {
                    isAuthorizedActor = (msg.userId === questionActor);
                }
                else {
                    const candidates = new Set();
                    const sessionActor = this.sessionActors.get(binding.sessionId);
                    if (sessionActor)
                        candidates.add(sessionActor);
                    if (kind === 'group') {
                        for (const entry of this.deferred.list(channel.id)) {
                            if (entry.sessionId === binding.sessionId && entry.message.kind === 'group' && entry.message.chatId === msg.chatId && entry.message.userId && !['sent', 'rejected', 'expired'].includes(entry.status)) {
                                candidates.add(entry.message.userId);
                            }
                        }
                    }
                    isAuthorizedActor = candidates.size === 0 || (!!msg.userId && candidates.has(msg.userId));
                }
                if (!isAuthorizedActor) {
                    await this.deliver(channel, msg.chatId, notice(this.ctx, '只有发起当前任务的用户可以回答这个问题。'));
                    return;
                }
                if (!text || (msg.media?.length ?? 0) > 0) {
                    await this.deliver(channel, msg.chatId, notice(this.ctx, '请用文字回答当前问题。'));
                    return;
                }
                if (this.questions.isReady(binding.sessionId))
                    this.interactionMessageIds.set(binding.sessionId, msg.messageId);
                const result = this.questions.answer(binding.sessionId, text);
                if (result.handled) {
                    this.questionSelections.delete(binding.sessionId);
                    if (result.waitingPresentation) {
                        await this.deliver(channel, msg.chatId, notice(this.ctx, '问题详情仍在发送，请稍后再回答。'));
                        return;
                    }
                    if (result.next) {
                        const nextQuestion = result.next;
                        const signal = this.questions.signal(binding.sessionId);
                        const delivery = await this.retryInteraction(channel, () => this.deliverQuestionInteraction(binding.sessionId, channel, msg.chatId, this.formatQuestion(nextQuestion.question, nextQuestion.index, nextQuestion.total, { requiresMention: kind === 'group' }), signal));
                        if (delivery.status === 'aborted') {
                            this.questions.cancel(binding.sessionId, signal?.reason ?? new DOMException('Aborted', 'AbortError'));
                        }
                        else if (delivery.status === 'failed') {
                            this.questions.cancel(binding.sessionId, new Error('下一个交互问题发送失败'));
                        }
                        else
                            this.questions.activate(binding.sessionId);
                    }
                    return;
                }
            }
            if (!msg.media?.length && await this.answerApproval(channelId, msg, this.approvalVerdict(text)))
                return;
            if (binding && this.broker.has(binding.sessionId) && !msg.media?.length) {
                await this.deliver(channel, msg.chatId, notice(this.ctx, '还有未完成的审批，请回复批准或拒绝，或点按钮。'));
                return;
            }
            if (msg.media && msg.media.length > 0) {
                await this.inject(channel, msg);
                return;
            }
            if (!text)
                return;
            if (channel.skipMerge) {
                await this.inject(channel, { ...msg, text });
                return;
            }
            const mergeKey = `${channelId}:${msg.kind === 'group' ? 'group' : 'dm'}:${msg.chatId}`;
            if (msg.kind === 'group' && this.merger.has(mergeKey)) {
                const pendingSources = this.mergedMessages.get(mergeKey);
                const pendingUserId = pendingSources?.[pendingSources.length - 1]?.userId?.trim() || '';
                const currentUserId = msg.userId?.trim() || '';
                if (pendingUserId !== currentUserId) {
                    const flushedText = this.merger.flush(mergeKey);
                    const prevSources = this.takeMergedMessages(mergeKey, { chatId: msg.chatId, kind: 'group', text: flushedText ?? '' });
                    if (flushedText) {
                        const flushedMsg = this.composeMergedMessage({ chatId: msg.chatId, kind: 'group', text: flushedText }, prevSources);
                        await this.injectMergedSafely(channel, flushedMsg, prevSources);
                    }
                }
            }
            this.mergedMessages.set(mergeKey, [...(this.mergedMessages.get(mergeKey) ?? []), msg]);
            const merged = this.merger.ingest(mergeKey, text);
            if (merged.kind === 'flushed' && merged.text) {
                const sources = this.takeMergedMessages(mergeKey, msg);
                const groupContext = mergeGroupContexts(sources);
                await this.inject(channel, { ...msg, text: merged.text, ...(groupContext ? { groupContext } : {}) }, sources);
            }
        }
        catch (error) {
            this.log(`[${channelId}] 处理失败: ${error instanceof Error ? error.message : String(error)}`);
            await channel.send(msg.chatId, error instanceof FileInputError ? error.message : msg.media?.some(media => media.kind === 'file') ? withReplyLocale(this.ctx, () => replyText('文件输入失败，整条消息未提交。请检查文件大小和格式后重新发送，或在网页 Chat 上传。')) : msg.media?.some(media => media.kind === 'image') ? withReplyLocale(this.ctx, () => imageInputFailure(error)) : notice(this.ctx, '消息处理失败，请查看本机日志。')).catch(() => undefined);
        }
    }
    validDelivery(entry) {
        const channel = this.channels.get(entry.channelId);
        if (this.disposed || !channel)
            return false;
        const binding = this.router.lookup(entry.channelId, entry.message.kind ?? 'dm', entry.message.chatId);
        return binding?.sessionId === entry.sessionId && (entry.turn === undefined || !this.progress.hasNewerTurn(entry.sessionId, entry.turn))
            && this.accessDecision(entry.channelId, channel, entry.message, true) === 'allow';
    }
    async recoverDelivery(entry, fresh = false, explicit = false) {
        return this.deferred.recover(entry.id, async (current) => {
            const signal = AbortSignal.any([this.recoveryScope.signal, AbortSignal.timeout(30_000)]);
            const result = await readDeliveryHistory(this.ctx, current.sessionId, current.id, signal, this.channels.get(current.channelId)?.skipInterimText);
            if (!result)
                return undefined;
            return withReplyLocale(this.ctx, () => ({ turn: result.turn, text: [result.text ? replyText('补发此前任务的结果（不会重新执行任务）：') : '', result.text,
                    result.kind === 'completed' ? replyText('此前任务已完成。文件请在原会话查看。') : result.kind === 'error' ? replyText('此前任务失败，已生成的内容保留。') : replyText('此前任务已停止，已生成的内容保留。')].filter(Boolean).join('\n\n') }));
        }, current => this.validDelivery(current), async (current, text) => {
            const channel = this.channels.get(current.channelId);
            if (!channel || (!fresh && !channel.canDeliverDeferred?.()))
                throw new DeliveryUnavailable();
            await channel.send(current.message.chatId, text);
        }, text => splitText(text, Math.max(1, (this.channels.get(entry.channelId)?.maxMessageLength ?? 2000) - 32)), explicit);
    }
    async recoverDeliveries(channel, message) {
        if (this.recovering || this.disposed)
            return;
        this.recovering = true;
        try {
            const pending = this.deferred.list(channel?.id, message).filter(entry => ['waiting', 'ready'].includes(entry.status));
            const start = message ? 0 : this.recoveryCursor % Math.max(1, pending.length);
            const batch = [...pending.slice(start), ...pending.slice(0, start)].slice(0, 20);
            this.recoveryCursor = start + batch.length;
            for (const entry of batch) {
                if (this.disposed)
                    break;
                try {
                    await this.recoverDelivery(entry, !!message);
                }
                catch (error) {
                    this.log(`[im-delivery] 单条记录暂时无法恢复: ${error instanceof Error ? error.name : 'Error'}`);
                }
            }
        }
        catch (error) {
            this.log(`[im-delivery] 补发检查失败: ${error instanceof Error ? error.name : 'Error'}`);
        }
        finally {
            this.recovering = false;
        }
    }
    async deliveryCommand(channel, message) {
        return withReplyLocale(this.ctx, async () => {
            const args = message.text.trim().split(/\s+/).slice(1);
            const entries = this.deferred.list(channel.id, message);
            if (args.length) {
                const entry = entries.find(item => item.id === args[1]);
                if (args.length !== 2 || args[0] !== 'retry' || !entry)
                    return replyText('用法：/delivery；补发指定结果：/delivery retry 记录ID。记录仅属于当前聊天和发起人。');
                if (!this.validDelivery(entry))
                    return replyText('无法补发：请先恢复原会话绑定及访问权限。不会发送到其他会话。');
                const result = await this.recoverDelivery(entry, true, true);
                if (result)
                    return replyText('暂未找到可补发的结果，本次未发送，自动补发状态未改变。可稍后重试，或在网页查看原会话。');
            }
            const current = this.deferred.list(channel.id, message).slice(-10).reverse();
            if (!current.length)
                return replyText('没有近期交付记录。直接发送消息开始任务；查看最近记录：/history。');
            const states = {
                rejected: replyText('未提交任务，不需要补发'), waiting: replyText('等待原任务结果'), ready: replyText('等待渠道可发送'), sending: replyText('正在补发'), sent: replyText('已发送'),
                unknown: replyText('送达未知，自动补发已暂停'), blocked: replyText('绑定或权限已变化，补发已暂停'), expired: replyText('已过期，请在网页查看原会话'),
            };
            return [replyText('最近交付记录（最多 10 条，保留 7 天）：'), ...current.map(entry => `${entry.id} — ${states[entry.status]}`), '',
                replyText('补发：/delivery retry 记录ID。送达未知的结果可能重复；只补发文字，不重新执行任务，文件请在网页查看。')].join('\n');
        });
    }
    async handleCommand(channel, msg) {
        const key = `${channel.id}:${msg.chatId}`;
        if (/^\/stop(?:\s|$)/i.test(msg.text.trim()))
            this.commandScopes.get(key)?.abort();
        const scope = new AbortController();
        this.commandScopes.set(key, scope);
        try {
            if (/^\/delivery(?:\s|$)/i.test(msg.text.trim()))
                return await this.deliveryCommand(channel, msg);
            return await this.chatCommands.execute(channel, msg, scope.signal);
        }
        catch (error) {
            this.log(`[${channel.id}] 命令失败: ${error instanceof Error ? error.message : String(error)}`);
            return withReplyLocale(this.ctx, () => scope.signal.aborted ? replyText('命令已取消。查看当前状态：/status') : replyText('命令执行失败：{0}\n\n查看用法：/help；确认当前会话：/status', error instanceof Error ? error.message : replyText('请查看本机日志。')));
        }
        finally {
            if (this.commandScopes.get(key) === scope)
                this.commandScopes.delete(key);
        }
    }
    takeMergedMessages(key, fallback) {
        const messages = this.mergedMessages.get(key) ?? [fallback];
        this.mergedMessages.delete(key);
        return messages;
    }
    composeMergedMessage(fallback, sources) {
        const latest = sources[sources.length - 1];
        const groupContext = mergeGroupContexts(sources) ?? fallback.groupContext;
        return {
            ...fallback,
            userId: latest?.userId ?? fallback.userId,
            username: latest?.username ?? fallback.username,
            addressed: latest?.addressed ?? fallback.addressed,
            messageId: latest?.messageId ?? fallback.messageId,
            platformMessageId: latest?.platformMessageId ?? fallback.platformMessageId,
            ...(groupContext ? { groupContext } : {}),
        };
    }
    /** 合并投递失败时就地记日志并通知用户，避免拖垮定时器或吞掉后续新发言人消息。 */
    async injectMergedSafely(channel, merged, sources) {
        await this.inject(channel, merged, sources).catch((error) => {
            const detail = error instanceof Error ? error.message : String(error);
            this.log(`[${channel.id}] 合并投递失败: ${detail}`);
            channel.send(merged.chatId, notice(this.ctx, '消息处理失败，请查看本机日志。')).catch(() => undefined);
        });
    }
    /**
     * 距上一条消息超过阈值时换会话：隔了很久回来，通常不是同一件事。
     *
     * 旧会话仍在运行时不换，避免把长任务的补充指令切进新上下文；换完在聊天里说明一次，
     * 旧会话仍可用 `/sessions` 找回。
     */
    async rotateIdleSession(channel, kind, msg, title, limitMs) {
        const previous = this.router.lookup(channel.id, kind, msg.chatId);
        if (!previous || this.router.idleMs(channel.id, kind, msg.chatId) <= limitMs)
            return;
        if (await this.sessionRunning(previous.sessionId))
            return;
        const rotated = await this.router.rotateIfIdle(channel.id, kind, msg.chatId, title, limitMs);
        if (!rotated)
            return;
        this.log(`[${channel.id}] 空闲超过 ${formatIdleLimit(limitMs)}，已开启新会话`);
        await this.deliver(channel, msg.chatId, replyText('距上一条消息已超过 {0}，已开启新会话；旧会话可用 /sessions 找回。', formatIdleLimit(limitMs)));
    }
    /** 会话是否仍在运行；查不到状态时按运行中处理，宁可延续上下文也不切断任务。 */
    async sessionRunning(sessionId) {
        try {
            const controller = this.ctx.get('sessionController');
            const rows = await controller?.list?.({});
            if (!rows?.items)
                return true;
            const row = rows.items.find(item => item.sessionId === sessionId);
            return row ? row.running !== false : false;
        }
        catch (error) {
            this.log(`[router] 无法确认 ${sessionId} 是否在运行，保留原会话: ${error instanceof Error ? error.message : String(error)}`);
            return true;
        }
    }
    async inject(channel, msg, sources = [msg]) {
        if (this.disposed || this.channels.get(channel.id) !== channel)
            return;
        if (sources.some(source => source.kind === 'group' && this.accessDecision(channel.id, channel, source, true) !== 'allow'))
            return;
        let scope = this.inputScopes.get(channel.id);
        if (!scope)
            this.inputScopes.set(channel.id, scope = new AbortController());
        const { signal } = scope;
        // 账号级发送方式：steer 作为补充指令进入下一步边界，不再显示「排队中」。
        const sendMode = this.resolveConfig(channel.id).sendMode === 'steer' ? 'steer' : 'queue';
        const items = sources.map(source => new MessageProgress(channel, source, this.ctx, this.log, sendMode === 'steer' ? 'processing' : 'queued'));
        let accepted = false;
        let submitted = false;
        let requestId;
        let reject = () => { for (const item of items)
            item.finish('error'); };
        try {
            const kind = msg.kind === 'group' ? 'group' : 'dm';
            const initialTitle = initialSessionTitle(msg.text) || initialSessionTitle(msg.media?.find(item => item.name)?.name || '');
            const fallbackTitle = kind === 'dm' ? (msg.username || msg.chatId) : msg.chatId;
            const title = initialTitle || fallbackTitle;
            const idleLimitMs = Math.max(0, (this.resolveConfig(channel.id).sessionIdleMinutes ?? 0) * 60_000);
            if (idleLimitMs > 0 && !signal.aborted)
                await this.rotateIdleSession(channel, kind, msg, title, idleLimitMs);
            // 已归档（含被 rewind 替代）的会话再提交只会换到一个没有正文的 blocked 回合，这里先给出可操作提示。
            const bound = this.router.lookup(channel.id, kind, msg.chatId);
            if (bound && this.isArchivedSession(bound.sessionId)) {
                this.log(`[${channel.id}] 会话 ${bound.sessionId} 已归档，未提交消息`);
                await this.deliver(channel, msg.chatId, notice(this.ctx, '当前会话已归档或被回退替代，消息没有提交。请发送 /sessions 选择其他会话，或发送 /new 开始新会话；也可以在网页恢复该会话后重试。'));
                return;
            }
            const binding = await this.router.getOrCreate(channel.id, kind, msg.chatId, title);
            this.router.touch(channel.id, kind, msg.chatId);
            if (initialTitle)
                this.router.setTitle(binding.sessionId, initialTitle, 'message');
            const content = [];
            const groupContext = kind === 'group' ? (mergeGroupContexts(sources) ?? msg.groupContext) : undefined;
            const promptText = prependGroupContext(msg.text, groupContext, (msg.media?.length ?? 0) > 0);
            if (promptText)
                content.push({ type: 'text', text: promptText });
            for (const media of msg.media ?? []) {
                if (media.kind === 'image')
                    content.push(await imagePromptPart(media));
                else if (media.kind === 'voice-text' && media.text)
                    content.push({ type: 'text', text: `[语音] ${media.text}` });
                else if (media.kind !== 'file' && media.path)
                    content.push({ type: 'text', text: `[附件 ${media.name ?? media.kind}] ${media.path}` });
            }
            const files = msg.media?.filter(media => media.kind === 'file') ?? [];
            if (files.length)
                content.push(...await withReplyLocale(this.ctx, () => filePromptParts(this.ctx, binding.sessionId, files, signal)));
            if (signal.aborted || content.length === 0)
                return;
            if (msg.userId)
                this.sessionActors.set(binding.sessionId, msg.userId);
            this.interactionMessageIds.set(binding.sessionId, msg.messageId);
            this.streams.reset(`${channel.id}:${msg.chatId}`);
            if (signal.aborted)
                return;
            requestId = crypto.randomUUID();
            this.deferred.begin(requestId, binding.sessionId, channel.id, { ...msg, userId: msg.userId ?? sources[0]?.userId });
            reject = this.progress.begin(binding.sessionId, requestId, items);
            if (content.some(part => part.type === 'image' || part.type === 'file')) {
                // Use Chat's public admission entry: session-local model selection, shared
                // model-switch serialization, and durable attachment validation/storage.
                // Optional lookup preserves text-only operation on older Hosts. Keep
                // strict lookup so a pending or unloading provider is never invoked.
                const controller = this.ctx.get('sessionController');
                if (!controller?.prompt)
                    throw new ImageInputError('当前 Host 不支持 Chat 图片输入，请升级 DeepSeek Harness。');
                submitted = true;
                await controller.prompt({ requestId, sessionId: binding.sessionId, mode: sendMode, content }, signal);
            }
            else {
                submitted = true;
                this.router.followup(binding, {
                    id: requestId,
                    role: 'user',
                    content,
                    source: { kind: 'user', rpcId: requestId },
                }, sendMode);
            }
            accepted = true;
            this.log(`[${channel.id}] 已注入 ${binding.sessionId}`);
        }
        catch (error) {
            try {
                if (requestId)
                    this.deferred.reject(requestId, !submitted);
            }
            catch {
                this.log('[im-delivery] 注入失败记录落盘失败，已暂停本进程恢复');
            }
            try {
                reject();
            }
            catch {
                this.log('[im-progress] 注入失败后的进度清理失败');
            }
            throw error;
        }
        finally {
            if (!accepted)
                for (const item of items)
                    item.finish('cancelled');
        }
    }
    cancelInputs(channelId) {
        this.thinking.cancelChannel(channelId);
        if (!this.disposed)
            this.deferred.block(channelId);
        this.choices.clear(channelId);
        this.progress.cancel(channelId);
        for (const key of this.mergedMessages.keys())
            if (key.startsWith(channelId + ':')) {
                this.mergedMessages.delete(key);
                this.merger.cancel(key);
            }
        for (const [key, scope] of this.commandScopes)
            if (key.startsWith(channelId + ':'))
                scope.abort();
        this.inputScopes.get(channelId)?.abort();
        this.inputScopes.delete(channelId);
    }
    approvalVerdict(text) {
        const match = (val) => {
            if (['批准', '同意', 'yes', 'y', 'allow'].includes(val))
                return true;
            if (['拒绝', '不同意', 'no', 'n', 'reject', 'deny'].includes(val))
                return false;
            return undefined;
        };
        const direct = match(text.trim().toLowerCase());
        if (direct !== undefined)
            return direct;
        // 防御性剥离可能的 mention 占位符、@ 前缀及伴随标点（如 "@_user_1 批准"、"@bot 批准"、"<@123> 同意"、"@bot: yes"）
        const stripped = text
            .replace(/<@!?\S+?>/g, '')
            .replace(/@\S+\s+/g, '')
            .replace(/@([a-zA-Z0-9_.-]+|所有人|全体成员|机器人)/gi, '')
            .replace(/^[：:,，\s]+/, '')
            .replace(/[ \t]+/g, ' ')
            .trim()
            .toLowerCase();
        return match(stripped);
    }
    async answerApproval(channelId, msg, allow) {
        if (allow === undefined || msg.media?.length)
            return false;
        const binding = this.router.lookup(channelId, msg.kind === 'group' ? 'group' : 'dm', msg.chatId);
        if (!binding)
            return false;
        if (!this.broker.has(binding.sessionId))
            return false;
        // 群聊里只让发起当前任务的人批准，其他成员即使能发言也不能替其决定。
        if (msg.kind === 'group') {
            const actor = this.sessionActors.get(binding.sessionId);
            if (actor && msg.userId && msg.userId !== actor) {
                await this.channels.get(channelId)?.send(msg.chatId, notice(this.ctx, '只有发起当前任务的用户可以批准或拒绝。')).catch(() => undefined);
                return true;
            }
        }
        if (!this.broker.isReady(binding.sessionId)) {
            await this.channels.get(channelId)?.send(msg.chatId, notice(this.ctx, '审批详情仍在发送，请稍后再回复。')).catch(() => undefined);
            return true;
        }
        this.interactionMessageIds.set(binding.sessionId, msg.messageId);
        const ok = this.broker.answer(binding.sessionId, allow);
        if (ok) {
            if (msg.userId && !this.sessionActors.has(binding.sessionId)) {
                this.sessionActors.set(binding.sessionId, msg.userId);
            }
            await this.channels.get(channelId)?.send(msg.chatId, withReplyLocale(this.ctx, () => allow ? replyText('已批准。') : replyText('已拒绝。')));
        }
        return ok;
    }
    async onApproval(req, next) {
        const id = String(req.agent?.session?.id ?? req.agent?.id ?? req.session?.id ?? '');
        const resume = this.progress.waiting(id, true);
        try {
            return await this.handleApproval(req, next);
        }
        finally {
            resume();
        }
    }
    async handleApproval(req, next) {
        const currentContract = req.agent !== undefined;
        const rawSessionId = req.agent?.session?.id ?? req.agent?.id ?? req.session?.id;
        const sessionId = rawSessionId ? String(rawSessionId) : '';
        if (!sessionId || !this.router.bindingForSession(sessionId))
            return next();
        const refused = currentContract ? 'rejected' : { behavior: 'reject' };
        const cancelled = currentContract ? 'cancelled' : { behavior: 'reject' };
        if (req.signal?.aborted)
            return cancelled;
        return await this.runInteraction(sessionId, async () => {
            if (this.disposed || req.signal?.aborted)
                return cancelled;
            const binding = this.router.bindingForSession(sessionId);
            const channel = binding ? this.channels.get(binding.channelId) : undefined;
            if (!binding || !channel)
                return refused;
            // 只记录真实发言人；不能拿 chatId 冒充用户，否则群聊会把发起者判成外人。
            const recovered = !this.sessionActors.has(sessionId) && req.agent?.session
                ? this.recoverQuestionActor(sessionId, req.agent.session).actor
                : undefined;
            const knownActor = this.sessionActors.get(sessionId)
                ?? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`)
                ?? recovered
                ?? (binding.kind === 'dm' ? binding.chatId : undefined);
            if (knownActor)
                this.sessionActors.set(sessionId, knownActor);
            const prompt = await withReplyLocale(this.ctx, () => this.approvalPrompt(req));
            const wait = this.broker.wait(sessionId, APPROVAL_WAIT_MS, req.signal);
            if (!wait)
                return refused;
            const ticket = this.broker.token(sessionId);
            const delivery = await this.retryInteraction(channel, () => this.deliverInteraction(channel, binding.chatId, prompt, req.signal, {
                sessionId, message: {
                    chatId: binding.chatId,
                    userId: knownActor ?? (binding.kind === 'dm' ? binding.chatId : undefined),
                    kind: binding.kind,
                    text: '',
                    messageId: this.interactionMessageIds.get(sessionId),
                },
                choices: withReplyLocale(this.ctx, () => [{ label: replyText('批准一次'), value: 'allow' }, { label: replyText('拒绝'), value: 'reject' }]),
                valid: () => this.broker.token(sessionId) === ticket && this.broker.isReady(sessionId),
                ttlMs: APPROVAL_WAIT_MS,
            }));
            if (delivery.status === 'aborted' || req.signal?.aborted) {
                this.broker.cancel(sessionId);
                if (delivery.deliveredAny)
                    await this.announceInteractionCancelled(channel, binding.chatId, '审批');
                return cancelled;
            }
            if (delivery.status === 'failed') {
                this.broker.cancel(sessionId);
                return refused;
            }
            this.broker.activate(sessionId);
            const verdict = await wait;
            if (req.signal?.aborted) {
                if (delivery.deliveredAny)
                    await this.announceInteractionCancelled(channel, binding.chatId, '审批');
                return cancelled;
            }
            if (verdict === 'allow')
                return currentContract ? 'allowed-once' : { behavior: 'allow' };
            if (verdict === 'reject')
                return currentContract ? 'rejected' : { behavior: 'reject' };
            if (verdict === 'timeout' && delivery.deliveredAny && !this.disposed) {
                await this.announceApprovalTimedOut(channel, binding.chatId);
            }
            return cancelled;
        }, req.signal, () => cancelled);
    }
    recoverQuestionActor(sessionId, session) {
        if (!hasSessionHistoryCapability(session))
            return { hasHistory: false };
        try {
            const events = readLiveSessionHistory(session);
            if (!events)
                return { hasHistory: true };
            let turn;
            let ids = new Set();
            for (const event of events) {
                if (event.type === 'turn/start') {
                    turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined;
                    ids = new Set();
                }
                else if (event.type === 'turn/end' && event.data?.turn === turn) {
                    turn = undefined;
                    ids.clear();
                }
                else if (turn !== undefined && event.type === 'user/message') {
                    if (typeof event.data?.id === 'string')
                        ids.add(event.data.id);
                    if (typeof event.data?.source?.rpcId === 'string')
                        ids.add(event.data.source.rpcId);
                }
            }
            if (turn === undefined || !ids.size)
                return { hasHistory: true };
            const binding = this.router.bindingForSession(sessionId);
            if (!binding)
                return { hasHistory: true };
            const channel = this.channels.get(binding.channelId);
            if (!channel)
                return { hasHistory: true };
            const actors = new Set(this.deferred.list(binding.channelId).filter(entry => ids.has(entry.id) && entry.sessionId === sessionId && entry.message.kind === binding.kind
                && entry.message.chatId === binding.chatId && !!entry.message.userId
                && (entry.turn === undefined || entry.turn === turn)
                && !['sent', 'rejected', 'expired'].includes(entry.status)
                && this.isActorAuthorized(binding.channelId, channel, entry.message) && this.validDelivery(entry)).map(entry => entry.message.userId));
            return { hasHistory: true, actor: actors.size === 1 ? actors.values().next().value : undefined };
        }
        catch {
            return { hasHistory: true };
        }
    }
    async onUserQuestions(req, next) {
        const rawSessionId = req.agent?.session?.id ?? req.agent?.id;
        const sessionId = rawSessionId ? String(rawSessionId) : '';
        if (!sessionId || !this.router.bindingForSession(sessionId))
            return next();
        const questions = req.questions;
        if (!Array.isArray(questions)
            || questions.length === 0
            || questions.some((question) => !validUserQuestion(question))) {
            throw new Error('无法在当前聊天展示这个问题');
        }
        if (req.signal?.aborted) {
            throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const initialBinding = this.router.bindingForSession(sessionId);
        const recovered = this.recoverQuestionActor(sessionId, req.agent?.session);
        const actor = recovered.hasHistory
            ? (recovered.actor ?? (initialBinding?.kind === 'dm' ? initialBinding.chatId : undefined))
            : this.sessionActors.get(sessionId) ?? (initialBinding ? this.chatActors.get(`${initialBinding.channelId}:${initialBinding.kind}:${initialBinding.chatId}`) : undefined) ?? (initialBinding?.kind === 'dm' ? initialBinding.chatId : undefined);
        if (actor)
            this.sessionActors.set(sessionId, actor);
        const typedQuestions = questions;
        return await this.runInteraction(sessionId, async () => {
            if (this.disposed || req.signal?.aborted) {
                throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const binding = this.router.bindingForSession(sessionId);
            const channel = binding ? this.channels.get(binding.channelId) : undefined;
            if (!binding || !channel)
                throw new Error('当前聊天已断开，无法在原聊天提问');
            const wait = this.questions.begin(sessionId, typedQuestions, req.signal);
            if (!wait)
                throw new Error('当前聊天已有未完成的问题');
            // Abort can reject while the prompt send is still in flight; attach the
            // observer now, then await the same promise after presentation completes.
            void wait.catch(() => undefined);
            this.questionActors.set(sessionId, actor);
            const resume = this.progress.waiting(sessionId, true);
            try {
                const delivery = await this.retryInteraction(channel, () => this.deliverQuestionInteraction(sessionId, channel, binding.chatId, this.formatQuestion(typedQuestions[0], 0, typedQuestions.length, { requiresMention: binding.kind === 'group' }), req.signal));
                if (delivery.status === 'aborted' || req.signal?.aborted) {
                    throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
                }
                if (delivery.status === 'failed') {
                    this.questions.cancel(sessionId, new Error('交互问题未能发送到原聊天'));
                    throw new Error('交互问题未能发送到原聊天');
                }
                this.holdQuestionTimeout(req);
                if (req.signal?.aborted) {
                    throw req.signal.reason ?? new DOMException('Aborted', 'AbortError');
                }
                this.questions.activate(sessionId);
                return await wait;
            }
            catch (error) {
                if (req.signal?.aborted) {
                    await this.questionDeliveries.get(sessionId)?.catch(() => undefined);
                    if (this.questionPromptDelivered.has(sessionId)) {
                        await this.announceInteractionCancelled(channel, binding.chatId, '问题', isAskTimedOutReason(req.signal.reason));
                    }
                }
                throw error;
            }
            finally {
                resume();
                this.questionSelections.delete(sessionId);
                this.questionActors.delete(sessionId);
                this.questionPromptDelivered.delete(sessionId);
            }
        }, req.signal, () => {
            throw req.signal?.reason ?? new DOMException('Aborted', 'AbortError');
        });
    }
    /**
     * DSH 0.1.1-rc.2 exposes a mutable provider behind a stable service.ask.
     * Decorate the service so later provider registrations remain visible through
     * the original service implementation, while non-IM sessions keep its path.
     */
    scheduleLegacyUserQuestionService() {
        let attempt = 0;
        const retry = () => {
            if (this.disposed)
                return;
            const delay = Math.min(25 * 2 ** attempt, 2_000);
            this.legacyServiceTimer = setTimeout(() => {
                this.legacyServiceTimer = undefined;
                if (this.installLegacyUserQuestionService())
                    return;
                attempt += 1;
                if (attempt === 8)
                    this.log('[interaction] 暂未发现 userQuestions service，保留 waterfall 并继续监听');
                retry();
            }, delay);
            this.legacyServiceTimer.unref?.();
        };
        retry();
    }
    installLegacyUserQuestionService(candidate) {
        if (this.disposed)
            return false;
        if (candidate === undefined) {
            try {
                candidate = this.ctx.get?.('userQuestions', false);
            }
            catch {
                return false;
            }
        }
        if (!candidate || typeof candidate !== 'object')
            return false;
        const service = candidate;
        const currentDescriptor = Reflect.getOwnPropertyDescriptor(service, 'ask');
        const currentAsk = currentDescriptor?.value;
        if (this.wrappedUserQuestionServices.has(service) || currentAsk?.[USER_QUESTION_WRAPPER] === this)
            return true;
        if (typeof service.ask !== 'function')
            return false;
        const originalAsk = service.ask;
        const originalDescriptor = currentDescriptor;
        const wrappedAsk = (request) => {
            // 带 timeoutMs 的请求需先由宿主 UserQuestionService 建立 QuestionDeadline 并挂载 timeout 句柄，
            // 再通过 user-questions/request 瀑布流进入 onUserQuestions，投递完成后适时调用 holdTimeout。
            if (request?.timeoutMs !== undefined)
                return originalAsk.call(service, request);
            return this.onUserQuestions(request, () => originalAsk.call(service, request));
        };
        Object.defineProperty(wrappedAsk, USER_QUESTION_WRAPPER, { value: this });
        try {
            service.ask = wrappedAsk;
        }
        catch {
            return false;
        }
        if (Reflect.getOwnPropertyDescriptor(service, 'ask')?.value !== wrappedAsk)
            return false;
        this.wrappedUserQuestionServices.add(service);
        this.log('[interaction] 已接管 userQuestions service 的 IM 会话');
        this.disposeEvents.push(() => {
            if (Reflect.getOwnPropertyDescriptor(service, 'ask')?.value !== wrappedAsk)
                return;
            if (originalDescriptor)
                Reflect.defineProperty(service, 'ask', originalDescriptor);
            else
                Reflect.deleteProperty(service, 'ask');
        });
        return true;
    }
    /**
     * 同一会话的人机交互严格串行。队首只有在用户回复、AbortSignal 或会话销毁时释放；
     * 审批等待有上限。到期由插件按取消答复宿主，不和网页审批抢决定；宿主信号或会话销毁仍优先，且不发超时通知。
     */
    runInteraction(sessionId, task, signal, onAbort) {
        const previous = this.interactionQueues.get(sessionId) ?? Promise.resolve();
        let abortedBeforeStart = false;
        let started = false;
        const scheduled = previous.catch(() => undefined).then(() => {
            started = true;
            if (abortedBeforeStart)
                return undefined;
            return task();
        });
        const tail = scheduled.then(() => undefined, () => undefined);
        this.interactionQueues.set(sessionId, tail);
        void tail.then(() => {
            if (this.interactionQueues.get(sessionId) === tail)
                this.interactionQueues.delete(sessionId);
        });
        if (!signal || !onAbort)
            return scheduled;
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (callback) => {
                if (settled)
                    return;
                settled = true;
                signal.removeEventListener('abort', abort);
                callback();
            };
            const abort = () => {
                if (!started)
                    abortedBeforeStart = true;
                Promise.resolve().then(onAbort).then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
            };
            signal.addEventListener('abort', abort, { once: true });
            scheduled.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)));
            if (signal.aborted)
                abort();
        });
    }
    async approvalPrompt(req) {
        const toolName = req.toolName?.trim() || '工具操作';
        const callId = req.callId?.trim();
        const session = req.agent?.session;
        const events = callId ? await readSessionHistory(this.ctx, session) ?? [] : [];
        const event = callId ? events.findLast((item) => {
            if (item.type === 'tool/call')
                return item.data?.callId === callId;
            if (item.type === 'tool/code-dispatch-start' || item.type === 'tool/ptc-dispatch-start')
                return item.data?.subCallId === callId;
            return false;
        }) : undefined;
        const argumentsAvailable = event !== undefined && (!event?.data?.name || event.data.name === toolName);
        return buildApprovalPrompt({
            toolName,
            reason: req.reason,
            displayReason: req.displayReason,
            arguments: event?.data?.arguments,
            argumentsAvailable,
            waitMinutes: APPROVAL_WAIT_MS / 60_000,
        });
    }
    onSessionEvent(session, event) {
        const id = String(session.id ?? '');
        if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
            if (!this.disposed)
                void this.router.onTurnStarted(id, () => !this.disposed).catch(error => {
                    this.log(`[im-session] 首轮挂载工作区失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            const previous = this.observedTurns.get(id);
            if (previous === undefined || event.data.turn >= previous) {
                if (this.observedTurns.size >= 1024)
                    this.observedTurns.delete(this.observedTurns.keys().next().value);
                this.observedTurns.set(id, event.data.turn);
            }
        }
        if (event.type === 'user/message' && this.observedTurns.has(id))
            this.deferred.claim(id, this.observedTurns.get(id), event.data?.source?.rpcId ?? event.data?.id ?? '');
        const turn = event.data?.turn ?? this.observedTurns.get(id);
        const binding = this.router.bindingForSession(id);
        const channel = binding && this.channels.get(binding.channelId);
        // 中间态按回合清零：冷回合和被准入拦下的回合都走不到 turn/end 里的清理，
        // 上一回合的思考字数会让新回合的首个「思考中」迟迟不出现。
        if (event.type === 'turn/start' && binding)
            this.streamHints.delete(`${binding.channelId}:${binding.chatId}`);
        const statusEvent = !!channel?.beginReply && channel.replyStatus === true && ['tool/call', 'tool/result'].includes(event.type ?? '');
        const deliveryEvent = statusEvent || ['assistant/chunk', 'assistant/message', 'turn/end'].includes(event.type ?? '');
        if (deliveryEvent && this.deferred.coldTurn(id, turn)) {
            this.thinking.cancelTurn(id, turn);
            return Promise.resolve();
        }
        const tracked = this.deferred.turnEntries(id, turn);
        const unavailable = !!channel?.canDeliverDeferred && !channel.canDeliverDeferred();
        const invalid = tracked.some(entry => entry.status === 'blocked' || !this.validDelivery(entry));
        if (invalid)
            for (const entry of tracked)
                if (entry.status !== 'sent')
                    this.deferred.patch(entry.id, { status: 'blocked' });
        const skip = (unavailable || invalid) && deliveryEvent;
        if (skip)
            this.thinking.cancelTurn(id, turn);
        if (!binding || !channel || this.router.isMuted(id))
            this.thinking.cancelSession(id);
        if (skip && statusEvent && binding)
            this.streams.discard(`${binding.channelId}:${binding.chatId}`, id);
        const trackedEnd = event.type === 'turn/end' && this.progress.hasTurn(id, event.data?.turn);
        // Register the optional thinking final before progress closes its delivery list.
        // Otherwise normal settlement makes the still-pending final look like a cold turn.
        if (event.type !== 'turn/end')
            this.progress.event(id, event);
        const outcome = { ok: !skip, content: false };
        const deferEnd = event.type === 'turn/end' && this.replyFinalization.keys().includes(id);
        const process = async () => {
            if (event.type === 'assistant/message' && event.surfaceOp === 'append' && !invalid
                && binding && channel && !this.router.isMuted(id)) {
                const content = event.data?.message?.content;
                // Tool-call narration is not an authoritative final body to replay after a crash.
                const text = Array.isArray(content) && content.some(part => part?.type === 'tool-call')
                    ? undefined : assistantText(content, channel.skipInterimText);
                if (text)
                    this.deferred.preserveText(id, turn, text);
            }
            if (!skip)
                await this.processSessionEvent(session, event, outcome, trackedEnd);
        };
        let work;
        if (event.type === 'assistant/message') {
            // Start now, registering content before a synchronous turn/end; queue only its barrier.
            const delivery = process();
            // Observe rejection immediately, even when a previous finalization is still pending.
            void delivery.catch(() => undefined);
            work = this.replyFinalization.run(id, () => delivery);
        }
        else if (event.type === 'turn/end') {
            work = this.replyFinalization.run(id, () => {
                const currentTurn = this.observedTurns.get(id);
                // A queued old cleanup must not discard a newer turn's stream or thinking display.
                const newerTurn = turn !== undefined && currentTurn !== undefined && currentTurn > turn;
                const ending = newerTurn ? Promise.resolve() : process();
                // process() synchronously registers thinking-final delivery before closing progress.
                this.progress.event(id, event);
                return ending;
            });
        }
        else {
            work = process();
        }
        if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
            this.progress.delivery(id, event.data?.turn, work.then(() => !outcome.ok ? (outcome.definite ? 'rejected' : false) : outcome.content ? true : undefined, () => false));
        }
        const handled = work.catch(error => { this.log(`[im-progress] 会话回复失败: ${error instanceof Error ? error.name : 'Error'}`); });
        // Delivery owns settlement; never hold the event producer behind a slow platform request.
        return deferEnd ? Promise.resolve() : handled;
    }
    /** 取流后因会话失效等原因放弃收口时，清掉只有状态、没有正文的占位。 */
    async discardEmptyTake(taken) {
        if (taken.stream && !taken.text)
            await taken.stream.discard?.().catch(() => undefined);
    }
    async processSessionEvent(session, event, outcome, trackedEnd = false) {
        const sessionId = session.id ? String(session.id) : '';
        if (!this.router.bindingForSession(sessionId))
            return;
        if (event.type === 'session/title') {
            const title = readSessionTitle(event.data);
            if (title) {
                this.router.setTitle(sessionId, title.title, title.source);
                // 首条消息的 fallback 标题就是原文（如「在么」），拿它当话题名太糙；
                // 真正命名留给紧随其后的 provider 标题。
                if (event.data?.source?.kind !== 'fallback') {
                    void this.syncTopicName(sessionId, title.title);
                }
            }
            return;
        }
        // 静音会话：保留登记与标题同步，但不向聊天投递任何输出事件。
        if (this.router.isMuted(sessionId))
            return;
        const binding = this.router.bindingForSession(sessionId);
        const channel = binding ? this.channels.get(binding.channelId) : undefined;
        if (!binding || !channel)
            return;
        const streamKey = `${binding.channelId}:${binding.chatId}`;
        const stillDeliverable = () => {
            const current = this.router.bindingForSession(sessionId);
            return !this.disposed && current?.channelId === binding.channelId && current.chatId === binding.chatId
                && !this.router.isMuted(sessionId) && this.channels.get(binding.channelId) === channel;
        };
        const chunk = event.data?.chunk;
        const markAttempt = () => this.deferred.liveStart(sessionId, event.data?.turn ?? this.observedTurns.get(sessionId));
        // 中间态（思考 / 工具进度）只推给显式声明支持的渠道，其他渠道保持原样。
        const statusStream = channel.beginReply !== undefined && channel.replyStatus === true;
        const startStream = () => channel.beginReply(binding.chatId, this.streams.statusOf(streamKey)).catch(() => undefined);
        const pushStatus = (line) => {
            if (!statusStream)
                return;
            void this.streams.onStatus(streamKey, line, startStream, sessionId).catch((error) => {
                this.log(`[${channel.id}] 状态行更新失败: ${error instanceof Error ? error.message : String(error)}`);
            });
        };
        // 状态行文案和命令回复共用同一套中英对照；语言取宿主当前偏好。
        const hint = () => {
            let current = this.streamHints.get(streamKey);
            if (!current)
                this.streamHints.set(streamKey, current = { reasoning: 0, shown: 0, tools: 0, text: false });
            return current;
        };
        const thinkingTurn = event.data?.turn ?? this.observedTurns.get(sessionId);
        const thinkingTarget = {
            key: JSON.stringify([streamKey, sessionId]), sessionId, channel, chatId: binding.chatId,
            turn: thinkingTurn, config: this.resolveConfig(channel.id).thinkingDisplay,
            isCurrent: () => {
                if (!stillDeliverable() || normalizeThinkingDisplay(this.resolveConfig(channel.id).thinkingDisplay).mode !== 'collapsed'
                    || (channel.canDeliverDeferred && !channel.canDeliverDeferred())
                    || this.deferred.coldTurn(sessionId, thinkingTurn))
                    return false;
                const observed = this.observedTurns.get(sessionId);
                if (thinkingTurn !== undefined && observed !== undefined && thinkingTurn !== observed)
                    return false;
                return !this.deferred.turnEntries(sessionId, thinkingTurn).some(entry => entry.status === 'blocked' || !this.validDelivery(entry));
            },
            label: (final, total) => final
                ? notice(this.ctx, '🧠 思考过程 · {0} 字', formatThinkingChars(total))
                : notice(this.ctx, '🧠 思考中… · {0} 字', formatThinkingChars(total)),
        };
        if (event.type === 'turn/start')
            this.thinking.start(thinkingTarget);
        if (event.type === 'tool/call' && statusStream) {
            const state = hint();
            // 同一步里可能并发多个工具调用：编号优先用宿主给的 step，
            // 结果再按 callId 配对，别让后一个调用把前一个的摘要顶掉。
            const step = Number(event.data?.step);
            const stepNo = step > 0 ? step : state.tools + 1;
            state.tools = Math.max(state.tools, stepNo);
            state.text = false;
            const name = typeof event.data?.name === 'string' && event.data.name.trim() ? event.data.name.trim() : notice(this.ctx, '工具');
            // 光有工具名等于没说：把「跑的什么命令 / 改的哪个文件」一并带上。
            const detail = describeToolCall(name, event.data?.arguments);
            const call = { step: stepNo, name, detail, at: Number(event.time) || Date.now() };
            if (typeof event.data?.callId === 'string') {
                state.calls ??= new Map();
                state.calls.set(event.data.callId, call);
            }
            state.tool = call;
            pushStatus(`🔧 ${notice(this.ctx, '第 {0} 步', stepNo)} · ${name}${detail ? ` — ${detail}` : ''}`);
            return;
        }
        if (event.type === 'tool/result' && statusStream) {
            const state = this.streamHints.get(streamKey);
            if (!state)
                return;
            const callId = event.data?.message?.toolCallId ?? event.data?.toolCallId;
            const call = (typeof callId === 'string' ? state.calls?.get(callId) : undefined)
                ?? (state.calls?.size === 1 ? [...state.calls.values()][0] : undefined)
                ?? state.tool;
            if (!call)
                return;
            // 一次调用只回写一次结果；之后模型继续思考，状态行会被下一步覆盖。
            if (typeof callId === 'string')
                state.calls?.delete(callId);
            if (state.tool === call)
                state.tool = undefined;
            // 正文事件已进入队列后，迟到的工具结果不能重新盖在正文上。
            if (state.text || call.bodyStarted)
                return;
            const failed = event.data?.message?.isError === true || event.data?.error !== undefined;
            const elapsed = formatToolDuration((Number(event.time) || Date.now()) - call.at);
            const head = `${failed ? '❌' : '✅'} ${notice(this.ctx, '第 {0} 步', call.step)} · ${call.name}${elapsed ? ` · ${elapsed}` : ''}`;
            pushStatus(call.detail ? `${head} — ${call.detail}` : head);
            return;
        }
        if (event.type === 'assistant/chunk') {
            if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
                const state = hint();
                state.reasoning += chunk.text.length;
                this.thinking.append(thinkingTarget, chunk.text);
                if (!statusStream)
                    return;
                // 先立刻亮出「思考中」，之后每 200 字刷一次体量，
                // 别把 Telegram 的编辑配额花在个位数变化上。
                if (state.shown === 0) {
                    state.shown = state.reasoning;
                    pushStatus(notice(this.ctx, '🧠 思考中…'));
                }
                else if (state.reasoning - state.shown >= 200) {
                    state.shown = state.reasoning;
                    pushStatus(notice(this.ctx, '🧠 思考中… {0} 字', formatThinkingChars(state.reasoning)));
                }
                return;
            }
            if (isAssistantTextDelta(chunk) && channel.beginReply) {
                const state = hint();
                // 正文一到就撤掉状态行，聊天里只剩正在生长的答案。
                // 只有状态消息已经存在时才需要撤，否则会为一次空状态多开一条消息。
                if (statusStream) {
                    state.text = true;
                    // 已开始正文时记录每个未完成工具，后续新工具不能恢复旧结果的展示资格。
                    for (const call of state.calls?.values() ?? [])
                        call.bodyStarted = true;
                    if (state.tool)
                        state.tool.bodyStarted = true;
                    if (this.streams.statusOf(streamKey))
                        pushStatus('');
                }
                markAttempt();
                // 事件回调不在请求链路里，流式更新失败必须自兜底，避免 unhandled rejection
                void this.streams.onTextDelta(streamKey, chunk.text, startStream, sessionId)
                    .catch((error) => {
                    this.log(`[${channel.id}] 流式更新失败: ${error instanceof Error ? error.message : String(error)}`);
                });
            }
            return;
        }
        if (event.type === 'turn/end') {
            // 先把最后一段思考写进折叠消息，再释放本回合的中间态。
            const thinkingFinal = this.thinking.finish(thinkingTarget);
            this.progress.delivery(sessionId, thinkingTurn, thinkingFinal.then(() => undefined));
            this.streamHints.delete(streamKey);
            const reason = event.data?.reason;
            this.log(`[${channel.id}] 回合结束 ${sessionId}: ${reason?.kind ?? 'ok'}`);
            if (reason?.kind === 'error' && !trackedEnd) {
                const errorDetail = extractErrorDetail(reason.error);
                const detail = errorDetail || '模型调用失败';
                this.log(`[${channel.id}] 回合失败 ${sessionId}: ${detail}`);
                const failed = [
                    notice(this.ctx, '助手没有生成回复，请查看本机日志。'),
                    errorDetail ? notice(this.ctx, '原因：{0}', errorDetail) : '',
                ].filter(Boolean).join('\n\n');
                const taken = await this.streams.take(streamKey, sessionId);
                if (taken.invalidated || !stillDeliverable()) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                let failureDelivered;
                if (taken.stream) {
                    failureDelivered = await taken.stream.finish([taken.text, failed].filter(Boolean).join('\n\n')).then(() => true).catch(() => this.deliver(channel, binding.chatId, failed));
                }
                else {
                    failureDelivered = await this.deliver(channel, binding.chatId, failed);
                }
                // 仅在确已送达时标记，失败后同回合残留的 assistant/message 还有机会补发
                if (failureDelivered)
                    this.streams.markDelivered(streamKey, sessionId);
            }
            else {
                // 正常收口：只有状态行、没有正文的占位直接删掉，别把「第 N 步」留在聊天里。
                this.streams.discard(streamKey, sessionId);
            }
            return;
        }
        if (event.type === 'assistant/message') {
            let stopped = false;
            try {
                if (isSilentReplyText(event.data?.message?.content)) {
                    const turn = event.data?.turn ?? this.observedTurns.get(sessionId);
                    this.recordSilentTurn(sessionId, turn);
                }
                const text = assistantText(event.data?.message?.content, channel.skipInterimText);
                if (text === undefined) {
                    this.log(`[${channel.id}] 跳过含工具调用的中间叙述 ${sessionId}`);
                    return;
                }
                // 这一步只有工具调用、还没有任何正文：把状态占位原地留着，
                // 连 take 都不要做（取走再放回在并发事件下会丢流，聊天里就会一条条刷屏）。
                if (!text) {
                    const live = this.streams.peek(streamKey, sessionId);
                    if (live && !live.text)
                        return;
                }
                const taken = await this.streams.take(streamKey, sessionId);
                stopped = !!taken.invalidated || !stillDeliverable();
                if (stopped) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                if (taken.stream) {
                    const finalText = text || taken.text;
                    // 这一步只有工具调用、没有正文：状态消息留着，下一步继续改同一条，
                    // 否则每个工具调用都会另开一条半截消息。
                    if (!finalText) {
                        this.streams.restore(streamKey, taken.stream, taken.text, sessionId);
                        return;
                    }
                    if (finalText) {
                        outcome.content = true;
                        markAttempt();
                        // 分段回复：第一条沿用既有流式收口（QQ 等渠道的 finish 就是发一条），
                        // 其余按间隔逐条补发；第一条也等一个随机间隔，免得刚说完就弹出来。
                        // 中途失败按「已送出过」处理，避免整条重发。
                        const bubbles = this.segmentBubbles(channel, finalText);
                        let delivered = true;
                        if (bubbles.length > 1 && !await this.pauseBeforeSegment(channel.id))
                            return;
                        try {
                            await taken.stream.finish(bubbles[0] ?? finalText);
                        }
                        catch (error) {
                            // 请求可能已经到达渠道，不能自动补一份重复回复。
                            this.log(`[${channel.id}] 流式收口结果未知，请通过 /delivery 查询: ${error instanceof Error ? error.message : String(error)}`);
                            delivered = false;
                            outcome.ok = false;
                            this.streams.markDelivered(streamKey, sessionId);
                        }
                        if (delivered && bubbles.length > 1) {
                            if (!await this.deliverSegments(channel, binding.chatId, bubbles.slice(1), outcome)) {
                                delivered = false;
                                this.streams.markDelivered(streamKey, sessionId);
                            }
                        }
                        outcome.ok = outcome.ok && delivered;
                        if (delivered)
                            this.streams.markDelivered(streamKey, sessionId);
                    }
                    return;
                }
                if (this.streams.consumeDelivered(streamKey, sessionId)) {
                    this.log(`[${channel.id}] 忽略重复助手消息 ${sessionId}`);
                    return;
                }
                if (text) {
                    outcome.content = true;
                    markAttempt();
                    const bubbles = this.segmentBubbles(channel, text);
                    this.log(`[${channel.id}] 准备回复 ${sessionId}，长度 ${text.length}${bubbles.length > 1 ? `，分 ${bubbles.length} 条` : ''}`);
                    let delivered = bubbles.length > 1
                        ? await this.pauseBeforeSegment(channel.id)
                            && await this.deliver(channel, binding.chatId, bubbles[0] ?? text, outcome)
                        : await this.deliver(channel, binding.chatId, bubbles[0] ?? text, outcome);
                    if (delivered && bubbles.length > 1)
                        delivered = await this.deliverSegments(channel, binding.chatId, bubbles.slice(1), outcome);
                    outcome.ok = outcome.ok && delivered;
                }
                else {
                    this.log(`[${channel.id}] 助手消息为空 ${sessionId}`);
                }
            }
            finally {
                const filesOk = await this.fileDelivery.deliver(session, event, () => {
                    return !stopped && stillDeliverable() ? { channel, chatId: binding.chatId } : undefined;
                }, () => { outcome.content = true; markAttempt(); });
                outcome.ok = outcome.ok && filesOk;
            }
        }
    }
    /**
     * 把会话标题写成话题名。
     *
     * 默认策略只写一次（`once`）：新话题里第一条非 fallback 标题写进去就固定，
     * 之后的标题变化不再跟随 —— 既避开 editForumTopic 的频控，也避免话题名频繁跳动。
     * `/rename` 走 explicit 参数强制同步一次，这是人工换名的入口。
     */
    async syncTopicName(sessionId, title, explicit = false) {
        const record = this.store.findSession(sessionId);
        if (!record || record.detached)
            return;
        // 同话题排队后重新检查策略，防止两个标题同时越过 once 判断。
        await this.topicWrites.run(`${record.channel}:${record.chatId}`, () => this.writeTopicName(sessionId, title, explicit));
    }
    async writeTopicName(sessionId, title, explicit) {
        const record = this.store.findSession(sessionId);
        if (this.disposed || !record || record.detached)
            return;
        const channel = this.channels.get(record.channel);
        if (!channel?.renameTopic)
            return;
        const key = `${record.channel}:${record.chatId}`;
        const name = clampTopicName(title);
        if (!name)
            return;
        const mode = this.topicMode();
        if (!explicit && !this.topicTitles.canWrite(key, mode))
            return;
        // 名字没变就不必再调一次接口。
        if (this.topicTitles.get(key)?.name === name)
            return;
        const follow = mode === 'follow';
        const before = this.topicTitles.get(key);
        try {
            const renamed = await channel.renameTopic(record.chatId, name);
            // 频控等原因返回 false：不记录状态，下一轮还能再试。
            if (!renamed)
                return;
            // 请求期间的新人工锁定优先，迟到的成功响应不能把它解除。
            const after = this.topicTitles.get(key);
            if (after !== before && after?.frozenAt)
                return;
            this.topicTitles.rememberWritten(key, name, follow);
            this.log(`[${channel.id}] 话题已命名：${name}`);
        }
        catch (error) {
            this.log(`[${channel.id}] 话题命名失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** 查询或切换当前话题的锁定状态；不创建会话，也不立即发起平台改名。 */
    topicNameCommand(channel, msg, action) {
        // 当前提供改名能力的 Telegram 以 chatId:threadId 编码话题，普通聊天不能建立伪锁定。
        if (!channel.renameTopic || !/^-?\d+:[1-9]\d*$/.test(msg.chatId))
            return replyText('当前聊天不支持话题命名。');
        const key = `${channel.id}:${msg.chatId}`;
        const mode = this.topicMode();
        if (action === 'off') {
            this.topicTitles.freeze(key);
            return replyText('当前话题已锁定，不再自动命名。');
        }
        if (action === 'on') {
            this.topicTitles.unfreeze(key, mode);
            return mode === 'off' ? replyText('全局话题自动命名已关闭，解除锁定不会开启自动命名。')
                : replyText('当前话题已解除锁定，后续按 {0} 策略自动命名。', mode);
        }
        const status = this.topicTitles.status(key);
        return replyText('话题命名策略：{0}；已命名：{1}；已锁定：{2}', mode, status.named, status.frozen);
    }
    /** 命名策略；默认 once。 */
    topicMode() {
        const mode = this.config.topicNaming;
        return mode === 'follow' || mode === 'off' ? mode : 'once';
    }
    /** 话题被改名：自己写入的回显忽略，人工改名则锁定。私聊话题不会推送此事件。 */
    observeTopicEdit(channelId, chatId, name) {
        const key = `${channelId}:${chatId}`;
        try {
            const result = this.topicTitles.observeEdit(key, name);
            if (result === 'frozen')
                this.log(`[${channelId}] 话题已被人工改名，后续不再自动同步：${name}`);
        }
        catch (error) {
            this.log(`[${channelId}] 话题改名事件处理失败: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    /** /rename 之后把新标题同步到话题名（显式操作，不受 once 限制）。 */
    async renameTopicNow(sessionId, title) {
        await this.syncTopicName(sessionId, title, true);
    }
    /** 正常交付与空回复回合保持安静；仅异常失败结果追加必要文字提示。 */
    async notifyCompletion(result) {
        const silentKey = `${result.sessionId}:${result.turn}`;
        const isSilent = this.silentTurns.has(silentKey);
        if (isSilent)
            this.silentTurns.delete(silentKey);
        if (result.status === 'completed')
            return;
        const first = result.items[0];
        if (!first)
            return;
        const { channel, message } = first;
        // 显式声明 NO_REPLY 静默协议的回合，收口时不追加任何通知
        if (result.status === 'empty' && isSilent)
            return;
        const status = result.status;
        const valid = () => {
            const current = this.router.lookup(channel.id, message.kind ?? 'dm', message.chatId);
            return !this.disposed && this.channels.get(channel.id) === channel && current?.sessionId === result.sessionId
                && this.accessDecision(channel.id, channel, message, true) === 'allow'
                && (!channel.canDeliverDeferred || channel.canDeliverDeferred())
                && !this.progress.hasNewerTurn(result.sessionId, result.turn)
                && !this.questions.has(result.sessionId) && !this.broker.has(result.sessionId);
        };
        if (!valid())
            return;
        const terminalIds = [];
        const notified = await withReplyLocale(this.ctx, async () => {
            const text = ({
                empty: replyText('本次处理已结束，未返回可投递的结果。可补充要求后继续。'),
                error: [
                    replyText('本次处理失败，已返回的内容保留。请查看会话状态，或补充要求后重试。'),
                    result.errorDetail ? replyText('原因：{0}', result.errorDetail) : '',
                ].filter(Boolean).join('\n\n'),
                cancelled: result.reasonKind === 'max-tokens'
                    ? replyText('本次处理已达到输出长度上限，已返回的内容保留。可发送「继续」接续生成。')
                    : replyText('本次处理已停止，已返回的内容保留。可直接发消息继续。'),
                'delivery-failed': replyText('本次处理已结束，但部分回复或文件未能发送。查看交付记录：/delivery；完整结果和文件请在网页查看，不会自动重复执行任务。'),
            })[status];
            if (!valid())
                return;
            const noticeId = `completion:${result.sessionId}:${result.turn}:${status}`;
            try {
                if (!this.deferred.beginNotice(noticeId, result.sessionId, channel.id, message, text, result.turn))
                    return;
            }
            catch (error) {
                this.log(`[im-delivery] 完成通知记录失败: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            if (result.status === 'error' || result.status === 'cancelled' || result.status === 'empty') {
                for (const entry of this.deferred.list(channel.id, message))
                    if (entry.sessionId === result.sessionId && entry.turn === result.turn && entry.status === 'waiting') {
                        this.deferred.patch(entry.id, { status: 'unknown' });
                        terminalIds.push(entry.id);
                    }
                const taken = await this.streams.take(`${channel.id}:${message.chatId}`, result.sessionId);
                if (!valid()) {
                    await this.discardEmptyTake(taken);
                    return;
                }
                if (taken.stream) {
                    const body = text;
                    // 复用已有回复流发送异常说明；收口结果不明时不重复发送。
                    await taken.stream.finish([taken.text, body].filter(Boolean).join('\n\n'));
                    this.deferred.patch(noticeId, { status: 'sent' });
                    return true;
                }
            }
            const outcome = { ok: true };
            await this.deliver(channel, message.chatId, text, outcome);
            if (outcome.ok)
                this.deferred.patch(noticeId, { status: 'sent' });
            else if (outcome.definite)
                this.deferred.patch(noticeId, { status: 'ready' });
            return outcome.ok;
        });
        if (notified)
            for (const id of terminalIds)
                this.deferred.patch(id, { status: 'sent' });
    }
    /** 逐片发送；返回是否至少送达过一片，供调用方决定是否标记已投递。 */
    async deliver(channel, chatId, text, outcome) {
        let deliveredAny = false;
        let ambiguous = false;
        // 重试预算按整条回复共享：钱花在第一个被拒的分片上，窗口一开后面的分片自然跟上。
        const deadline = Date.now() + SEND_RETRY_BUDGET_MS;
        for (const chunk of splitText(text, channel.maxMessageLength)) {
            const result = await this.sendChunk(channel, chatId, chunk, deadline);
            if (result.ok) {
                deliveredAny = true;
                this.log(`[${channel.id}] 已投递 ${chatId}，长度 ${chunk.length}`);
            }
            else {
                if (outcome)
                    outcome.ok = false;
                if (!isDefiniteSendFailure(result.error))
                    ambiguous = true;
                this.log(`[${channel.id}] 回复失败: ${result.error instanceof Error ? result.error.message : String(result.error)}`);
            }
        }
        // 一片都没送到、且每次失败都是平台明确拒绝：不存在重复投递风险，交给自动补发。
        if (!deliveredAny && !ambiguous && outcome)
            outcome.definite = true;
        return deliveredAny;
    }
    /**
     * 打开分段回复后按标记切消息。
     *
     * 渠道未开放、账号没开启、正文里没有标记、或标记全在围栏代码块里时，
     * 返回原文一条，后续仍走原有投递路径，行为与发布前一致。
     */
    segmentBubbles(channel, text) {
        if (!channelSupportsSegmentReply(channel.id))
            return [text];
        const config = this.resolveConfig(channel.id);
        if (config.segmentReply !== true)
            return [text];
        const marker = config.segmentMarker?.trim() || DEFAULT_SEGMENT_MARKER;
        const bubbles = splitSegments(text, marker);
        return bubbles.length > 0 ? bubbles : [text];
    }
    /** 逐条发送切好的分段消息，条与条之间随机留间隔；中途失败立即停，不整条重发。 */
    async deliverSegments(channel, chatId, segments, outcome) {
        const config = this.resolveConfig(channel.id);
        const minSecs = Math.max(0, config.segmentDelayMinSecs ?? DEFAULT_SEGMENT_DELAY_MIN_SECS);
        const maxSecs = Math.max(minSecs, config.segmentDelayMaxSecs ?? DEFAULT_SEGMENT_DELAY_MAX_SECS);
        for (const segment of segments) {
            if (this.disposed)
                return false;
            // 每条消息的间隔各自从区间里取一次，读起来才像真人一句一句说。
            const delay = randomSegmentDelay(minSecs * 1000, maxSecs * 1000);
            if (delay > 0) {
                // dispose 会中止 recoveryScope，等待随之立即结束，不拖住插件卸载。
                try {
                    await sleepWithSignal(delay, this.recoveryScope.signal);
                }
                catch {
                    return false;
                }
            }
            if (!await this.deliver(channel, chatId, segment, outcome))
                return false;
        }
        return true;
    }
    /** 分段回复的第一条也要等一个随机间隔；等待被 dispose 中止时返回 false。 */
    async pauseBeforeSegment(channelId) {
        const config = this.resolveConfig(channelId);
        const minSecs = Math.max(0, config.segmentDelayMinSecs ?? DEFAULT_SEGMENT_DELAY_MIN_SECS);
        const maxSecs = Math.max(minSecs, config.segmentDelayMaxSecs ?? DEFAULT_SEGMENT_DELAY_MAX_SECS);
        const delay = randomSegmentDelay(minSecs * 1000, maxSecs * 1000);
        if (delay <= 0)
            return !this.disposed;
        try {
            await sleepWithSignal(delay, this.recoveryScope.signal);
            return !this.disposed;
        }
        catch {
            return false;
        }
    }
    /**
     * 给系统提示用的分段说明：只对本插件已绑定、且渠道已开放的会话生效，
     * 未绑定或该账号没开启分段回复时返回空串，提示词与发布前一致。
     */
    segmentInstructionForSession(sessionId) {
        const binding = this.router.bindingForSession(sessionId);
        if (!binding)
            return '';
        if (!channelSupportsSegmentReply(binding.channelId))
            return '';
        const config = this.resolveConfig(binding.channelId);
        if (config.segmentReply !== true)
            return '';
        return segmentInstruction(config.segmentMarker?.trim() || DEFAULT_SEGMENT_MARKER);
    }
    /**
     * 飞书/Lark 群聊发送者元信息与话题交付系统提示：只对已绑定飞书或 Lark 群聊的会话注入。
     */
    groupContextInstructionForSession(sessionId) {
        const binding = this.router.bindingForSession(sessionId);
        if (!binding || binding.kind !== 'group')
            return '';
        const platform = binding.channelId.split('_', 1)[0];
        if (platform !== 'feishu' && platform !== 'lark')
            return '';
        return feishuGroupSenderInstruction({ inThread: isFeishuThreadChatId(binding.chatId) });
    }
    /**
     * 发送一个分片，平台明确拒绝时按 {@link SEND_RETRY_DELAYS_MS} 退避重试。
     * 结果不明的失败（超时、网络中断）立即返回：请求可能已经送达。
     * 等待超过 `deadline` 就放弃，让整条回复的重试开销有上界。
     */
    async sendChunk(channel, chatId, chunk, deadline) {
        let error;
        for (const [attempt, delay] of this.sendRetryDelaysMs.entries()) {
            if (attempt > 0) {
                if (this.disposed || Date.now() + delay > deadline)
                    break;
                this.log(`[${channel.id}] 平台拒收，${delay / 1000}s 后重试（第 ${attempt + 1}/${this.sendRetryDelaysMs.length} 次）`);
                // dispose 会中止 recoveryScope，退避等待随之立即结束，不拖住插件卸载。
                try {
                    await sleepWithSignal(delay, this.recoveryScope.signal);
                }
                catch {
                    break;
                }
                if (this.disposed)
                    break;
            }
            try {
                await channel.send(chatId, chunk);
                return { ok: true };
            }
            catch (caught) {
                error = caught;
                if (!isDefiniteSendFailure(caught))
                    return { ok: false, error };
            }
        }
        return { ok: false, error };
    }
    formatQuestion(...args) { return withReplyLocale(this.ctx, () => formatUserQuestion(...args)); }
    canDeliverGroupInteraction(channelId, channel, chatId, actor) {
        const policy = this.resolveGroupAccess(channelId);
        if (policy === 'disabled')
            return false;
        if (policy === 'all')
            return true;
        if (actor && actor !== chatId) {
            if (channel.authorizes?.(actor) === false)
                return false;
            return this.userAllowed(channelId, actor);
        }
        return (this.extraAllow.get(channelId)?.size ?? 0) > 0;
    }
    deliverQuestionInteraction(sessionId, channel, chatId, text, signal) {
        let tracked;
        const current = this.questions.current(sessionId);
        const binding = this.router.bindingForSession(sessionId);
        const actor = this.questionActors.has(sessionId) ? this.questionActors.get(sessionId) : this.sessionActors.get(sessionId) ?? (binding ? this.chatActors.get(`${binding.channelId}:${binding.kind}:${binding.chatId}`) : undefined) ?? (binding?.kind === 'dm' ? chatId : undefined);
        if (binding?.kind === 'group' && !this.canDeliverGroupInteraction(channel.id, channel, chatId, actor)) {
            return Promise.resolve({ status: 'failed', deliveredAny: false, retrySafe: false });
        }
        const selected = this.questionSelections.get(sessionId) ?? new Set();
        const choices = current?.question.options?.map((option, index) => ({
            label: (current.question.multiSelect && selected.has(index) ? '✓ ' : '') + option.label,
            value: current.question.multiSelect ? `#question:${index}` : String(index + 1),
            textIncluded: true,
        })) ?? [];
        if (current?.question.multiSelect && selected.size)
            choices.push({ label: withReplyLocale(this.ctx, () => replyText('提交所选')), value: [...selected].map(index => index + 1).join(','), textIncluded: true });
        tracked = this.deliverInteraction(channel, chatId, text, signal, current && actor && choices.length ? {
            sessionId, message: { chatId, userId: actor, kind: binding?.kind ?? 'dm', text: '', messageId: this.interactionMessageIds.get(sessionId) }, choices,
            valid: () => this.questions.isReady(sessionId) && this.questions.current(sessionId)?.question === current.question,
            ttlMs: DEFAULT_CHOICE_TTL_MS,
        } : undefined).then((result) => {
            if (result.deliveredAny)
                this.questionPromptDelivered.add(sessionId);
            return result;
        }).finally(() => {
            if (this.questionDeliveries.get(sessionId) === tracked)
                this.questionDeliveries.delete(sessionId);
        });
        this.questionDeliveries.set(sessionId, tracked);
        return tracked;
    }
    holdQuestionTimeout(req) {
        const timeoutId = req.timeout?.id;
        if (!timeoutId || !req.agent)
            return;
        try {
            const service = this.ctx.get?.('userQuestions', false);
            if (typeof service?.holdTimeout !== 'function')
                return;
            const held = service.holdTimeout(req.agent, timeoutId);
            if (held === false) {
                this.log(`[user-questions] holdTimeout 返回 false，宿主未挂起超时 (${timeoutId})`);
            }
        }
        catch (error) {
            // 宿主超时可能已失效或尚未就绪，记录诊断日志后交由 req.signal 自然收口
            this.log(`[user-questions] holdTimeout 调用失败 (${timeoutId}): ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    async announceApprovalTimedOut(channel, chatId) {
        await this.deliver(channel, chatId, notice(this.ctx, '审批已超时，这次未执行。还要的话请重新说明。'));
    }
    async announceInteractionCancelled(channel, chatId, kind, timedOut = false) {
        await this.deliver(channel, chatId, notice(this.ctx, kind === '审批'
            ? '该审批已取消，无需回复。'
            : timedOut
                ? '该问题已超时，无需回复。'
                : '该问题已取消，无需回复。'));
    }
    /** 同一条提示失败后再发一次。微信正文和问题撞车时，第一次会失败，排空后的重试仍可在聊天里回答。 */
    async retryInteraction(channel, deliver) {
        const first = await deliver();
        if (first.status !== 'failed' || first.retrySafe === false || first.retryAfterMs !== undefined)
            return first;
        this.log(`[${channel.id}] 交互提示发送失败，重试一次`);
        return deliver();
    }
    /** 交互提示必须完整送达；任一分片失败或取消就不能继续在 IM 中收集决定。 */
    async deliverInteraction(channel, chatId, text, signal, interactive) {
        let deliveredAny = false;
        const allowed = () => !interactive || interactive.message.kind !== 'group' || this.canDeliverGroupInteraction(channel.id, channel, interactive.message.chatId, interactive.message.userId);
        if (!allowed())
            return { status: 'failed', deliveredAny, retrySafe: false };
        const requiresDefinite = channel.interactionRetryRequiresDefinite === true;
        let cardUnknown = false;
        if (channel.sendChoices && interactive && text.length < channel.maxMessageLength - 512 && !signal?.aborted) {
            const choiceChannel = requiresDefinite ? Object.assign(Object.create(channel), {
                sendChoices: async (...args) => {
                    try {
                        return await channel.sendChoices(...args);
                    }
                    catch (error) {
                        if (error instanceof ChoiceSendError && error.reason === 'delivery-unknown')
                            cardUnknown = true;
                        throw error;
                    }
                },
            }) : channel;
            const result = await withReplyLocale(this.ctx, () => this.choices.show(choiceChannel, interactive.message, text, interactive.choices, interactive.sessionId, () => allowed() && interactive.valid(), replyText('点击按钮或按提示回复文字。'), true, interactive.ttlMs));
            if (!result)
                return { status: signal?.aborted ? 'aborted' : 'delivered', deliveredAny: true };
        }
        for (const chunk of splitText(text, channel.maxMessageLength)) {
            if (!allowed())
                return { status: 'failed', deliveredAny, retrySafe: false };
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
            try {
                await channel.send(chatId, chunk);
                deliveredAny = true;
                this.log(`[${channel.id}] 已投递交互 ${chatId}，长度 ${chunk.length}`);
            }
            catch (error) {
                this.log(`[${channel.id}] 交互提示发送失败: ${error instanceof Error ? error.message : String(error)}`);
                const retryAfterMs = Number(error?.retryAfterMs);
                return {
                    status: 'failed',
                    deliveredAny,
                    retrySafe: !requiresDefinite || (!cardUnknown && !deliveredAny && isDefiniteSendFailure(error)),
                    retryAfterMs: Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : undefined,
                };
            }
            if (signal?.aborted)
                return { status: 'aborted', deliveredAny };
        }
        return { status: 'delivered', deliveredAny };
    }
}
//# sourceMappingURL=gateway.js.map