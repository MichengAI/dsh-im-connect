/**
 * dsh-im-connect Host：IM 助理。
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { ChannelManager } from './manager.js'
import { DEFAULT_THINKING_MAX_CHARS, type EngineConfig } from './engine/types.js'
import { DEFAULT_CHOICE_TTL_MINUTES, MAX_CHOICE_TTL_MINUTES, MIN_CHOICE_TTL_MINUTES, normalizeChoiceTtlMinutes } from './engine/choices.js'
import type { TopicMode } from './engine/topic-title.js'
import { createRotatingFileAppender } from './engine/file-log.js'
import { withReplyLocale } from './engine/command-locale.js'

export const name = 'dsh-im-connect'
export const inject = [
  'webServer',
  'credentials',
  'agents',
  'agentPresets',
  'agentDefaultModel',
  'llm',
  'permissionPresets',
  'systemPrompt',
  'connection',
]

export interface PluginConfig {
  stateDir: string
  cwd: string
  provider: string
  model: string
  agentPreset: string
  mergeTimeoutSecs: number
  topicNaming: TopicMode
  /** 菜单卡片、列表序号及钉钉卡片按钮的最长有效期（分钟，1–1440，默认 15；不含工具审批与宿主提问）。 */
  choiceTtlMinutes?: number
  /** 打开后助手按标记把一次回复拆成多条消息。 */
  segmentReply?: boolean
  /** 分段回复的标记，必须独占一行。 */
  segmentMarker?: string
  /** 相邻两条分段消息之间随机间隔的下界（秒）。 */
  segmentDelayMinSecs?: number
  /** 相邻两条分段消息之间随机间隔的上界（秒）。 */
  segmentDelayMaxSecs?: number
  /** 思考过程折叠消息；缺省关闭，只有渠道实现 sendThinking 时才生效。 */
  thinkingDisplay?: EngineConfig['thinkingDisplay']
}

export const Config: Schema<PluginConfig> = Schema.object({
  stateDir: Schema.string().default(''),
  cwd: Schema.string().default(process.cwd()),
  provider: Schema.string().default(''),
  model: Schema.string().default(''),
  agentPreset: Schema.string().default('standard'),
  mergeTimeoutSecs: Schema.number().default(5),
  topicNaming: Schema.union(['once', 'follow', 'off']).default('once'),
  choiceTtlMinutes: Schema.number().min(MIN_CHOICE_TTL_MINUTES).max(MAX_CHOICE_TTL_MINUTES).step(1).default(DEFAULT_CHOICE_TTL_MINUTES).description('菜单卡片、列表序号及钉钉卡片按钮的最长有效期（分钟，1–1440 的整数，默认 15；不含工具审批与宿主提问，修改后需重载或重启插件生效）。重启、超容量淘汰、切换会话、普通文字退出或新开菜单仍会提前失效。'),
  segmentReply: Schema.boolean().default(false).description('分段回复：助手按标记把一次回复拆成多条消息。'),
  segmentMarker: Schema.string().default('<<<MSG>>>').description('分段回复的分隔标记，必须独占一行。'),
  segmentDelayMinSecs: Schema.number().default(1).description('相邻两条分段消息之间随机间隔的下界（秒）。'),
  segmentDelayMaxSecs: Schema.number().default(2).description('相邻两条分段消息之间随机间隔的上界（秒）。'),
  thinkingDisplay: Schema.object({
    mode: Schema.union(['off', 'collapsed']).default('off').description('思考过程投递：off 关闭，collapsed 发成可折叠消息。'),
    minChars: Schema.number().default(120).description('累计到这个字数才发第一条思考消息。'),
    intervalMs: Schema.number().default(2000).description('两次思考消息刷新之间的最小间隔（毫秒）。'),
    maxChars: Schema.number().default(DEFAULT_THINKING_MAX_CHARS).description('单条思考消息允许的最大字符数（原生流式长思维链渠道如飞书除外，享有 64K 原生流式预算）。'),
  }).description('思考过程折叠消息；需要渠道实现 sendThinking（目前支持飞书与 Lark；Telegram 始终关闭）。'),
})

export function apply(ctx: Context, config: PluginConfig): void {
  const permissionPresets = (ctx as Context & { permissionPresets: { defaultPreset: string } }).permissionPresets
  const stateDir = config.stateDir !== ''
    ? config.stateDir
    : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'dsh-im-connect')
  mkdirSync(stateDir, { recursive: true })
  const logFile = join(stateDir, 'gateway.log')
  const fileLog = createRotatingFileAppender(logFile)
  const log = (line: string) => {
    const stamped = `${new Date().toISOString()} ${line}`
    ctx.logger(name).info(line)
    fileLog.append(`${stamped}\n`)
  }

  const choiceTtlMinutes = normalizeChoiceTtlMinutes(config.choiceTtlMinutes)
  if (config.choiceTtlMinutes !== undefined && config.choiceTtlMinutes !== null && config.choiceTtlMinutes !== choiceTtlMinutes) {
    log(`[config] choiceTtlMinutes 非法或越界（${String(config.choiceTtlMinutes)}），已回落默认值 ${DEFAULT_CHOICE_TTL_MINUTES}`)
  }

  const engineConfig: EngineConfig = {
    cwd: config.cwd || process.cwd(),
    provider: config.provider,
    model: config.model,
    agentPreset: config.agentPreset || 'standard',
    mergeTimeoutSecs: config.mergeTimeoutSecs || 5,
    permissionPreset: permissionPresets.defaultPreset,
    topicNaming: config.topicNaming ?? 'once',
    choiceTtlMinutes,
    segmentReply: config.segmentReply === true,
    segmentMarker: config.segmentMarker,
    segmentDelayMinSecs: config.segmentDelayMinSecs,
    segmentDelayMaxSecs: config.segmentDelayMaxSecs,
    thinkingDisplay: config.thinkingDisplay,
  }

  const applyStarted = Date.now()
  const manager = new ChannelManager({ ctx, stateDir, log, engineConfig })
  log(`[boot] ChannelManager 构造 ${Date.now() - applyStarted}ms`)
  // 分段回复：把「用标记分隔多条消息」的规则挂进系统提示。
  // 只有本插件已绑定、且该账号开启了分段回复的会话才拿到这段说明，其余会话提示词不变。
  const promptHost = ctx as unknown as {
    systemPrompt?: {
      getSectionOrder?(slot: string): number
      section(definition: {
        name: string
        order: number
        text: (context?: { agent?: { session?: { header?: { id?: string } } } }) => string
        interpolate?: boolean
      }): () => void
    }
  }
  // 排在部署人设后缀之后：格式类规则放在提示词末尾更容易被遵循。
  // 宿主没有对应槽位时退回人设后缀的默认序号 10200 之后。
  const sectionOrder = (() => {
    try {
      const order = promptHost.systemPrompt?.getSectionOrder?.('DEPLOYMENT_PERSONA_SUFFIX')
      if (typeof order === 'number' && Number.isFinite(order)) return order + 10
    } catch { /* 注册表没有该方法时退回默认值 */ }
    return 10210
  })()
  ctx.effect(() => {
    const systemPrompt = promptHost.systemPrompt
    if (!systemPrompt) return () => {}
    return systemPrompt.section({
      name: 'im-connect-segments',
      order: sectionOrder,
      text: (context) => {
        const sessionId = context?.agent?.session?.header?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
        return withReplyLocale(ctx, () => manager.segmentInstructionForSession(sessionId))
      },
      interpolate: false,
    })
  }, 'im-connect.segment-section')
  ctx.effect(() => {
    const systemPrompt = promptHost.systemPrompt
    if (!systemPrompt) return () => {}
    return systemPrompt.section({
      name: 'im-connect-group-sender',
      order: sectionOrder + 1,
      text: (context) => {
        const sessionId = context?.agent?.session?.header?.id
        if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
        return withReplyLocale(ctx, () => manager.groupContextInstructionForSession(sessionId))
      },
      interpolate: false,
    })
  }, 'im-connect.group-sender-section')
  ctx.effect(() => {
    manager.registerApi(ctx)
    const reportStartupError = (error: unknown) => {
      fileLog.append(`${new Date().toISOString()} [boot] 初始化失败: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    const recovered = manager.initEnabled().then(() => manager.recoverMappedSessions())
    void recovered.catch(reportStartupError)
    // 工作区服务可能晚于 IM 启动，且无 Web 的宿主仍须恢复频道映射。
    // sessionController 与 workspaceRegistry 是对齐工作区所必需的核心宿主服务；
    // sessionQuery 用于深度穿透未带投影的冷会话，作为可选渐进增强在 router 内按需动态获取，避免非检索环境阻塞对齐。
    ctx.inject(['sessionController', 'workspaceRegistry'], scope => {
      scope.effect(() => {
        let active = true
        void recovered.then(() => manager.attachMappedSessions(() => active), () => {}).catch(reportStartupError)
        return () => { active = false }
      }, 'im-connect.reconcile-workspaces')
    })
    log(`[boot] apply 完成 ${Date.now() - applyStarted}ms`)
    return () => { manager.disposeApi(); void fileLog.flush() }
  }, 'im-connect.serve')
}

export { CHANNEL_META, CHANNEL_ORDER, listChannelMeta } from './channels/meta.js'
export {
  IM_ORIGIN,
  IM_SESSION_PREFIX,
  IM_SESSION_PREFIX_LEGACY,
  createImSessionId,
  isImOrigin,
  isImSessionId,
  isTaskSession,
  sessionKeyOf,
} from './engine/session-id.js'
export { splitText } from './engine/split.js'
