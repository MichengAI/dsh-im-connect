import { randomUUID } from 'node:crypto'
import type { ChannelAdapter, ChoiceReceipt, ImMessage } from './types.js'
import { isEnglishReplyLocale, replyText } from './command-locale.js'
import { ChoiceSendError } from './choice-delivery.js'

export const DEFAULT_CHOICE_TTL_MINUTES = 15
export const MIN_CHOICE_TTL_MINUTES = 1
export const MAX_CHOICE_TTL_MINUTES = 1440
export const DEFAULT_CHOICE_TTL_MS = DEFAULT_CHOICE_TTL_MINUTES * 60_000

/** 归一化菜单卡片、列表序号及钉钉卡片按钮的有效期（分钟）；缺失、非整数或越界时回落默认值 15。 */
export function normalizeChoiceTtlMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_CHOICE_TTL_MINUTES
  return value >= MIN_CHOICE_TTL_MINUTES && value <= MAX_CHOICE_TTL_MINUTES ? value : DEFAULT_CHOICE_TTL_MINUTES
}

export function choiceTtlMs(minutes?: unknown): number {
  return normalizeChoiceTtlMinutes(minutes) * 60_000
}

/** 按实际毫秒数与当前回复语言格式化提示时长（不回落 15 分钟，避免文案与实际过期时间错配）。 */
function formatChoiceTtlMs(ttlMs: number): string {
  const english = isEnglishReplyLocale()
  if (ttlMs < 60_000) {
    const seconds = Math.max(1, Math.floor(ttlMs / 1000))
    return english ? `${seconds} ${seconds === 1 ? 'second' : 'seconds'}` : `${seconds} 秒`
  }
  if (ttlMs % 3_600_000 === 0) {
    const hours = ttlMs / 3_600_000
    return english ? `${hours} ${hours === 1 ? 'hour' : 'hours'}` : `${hours} 小时`
  }
  const minutes = Math.floor(ttlMs / 60_000)
  return english ? `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : `${minutes} 分钟`
}

/** 按当前回复语言格式化时长：整小时显示为「X 小时 / X hour(s)」，其余显示分钟。 */
export function choiceTtlText(minutes?: unknown): string {
  return formatChoiceTtlMs(choiceTtlMs(minutes))
}

/** displayValue 仅用于文字提示；执行始终读取服务端保存的 value。 */
export interface Choice {
  label: string
  value: string
  displayValue?: string
  /** 编号和说明已由调用方写入正文；仍保留按钮及服务端动作。 */
  textIncluded?: boolean
}
type Entry = { key: string; session?: string; expires: number; choices: Choice[]; valid: () => boolean; allowNumber: boolean; receipt?: ChoiceReceipt; closedText?: string; expiredText: string; selectedTexts: string[] }
/** 所有按钮只携带随机索引；服务端保留动作，并绑定账号、聊天、操作者和会话。 */
export class ChoiceStore {
  private entries = new Map<string, Entry>()
  private scopes = new Map<string, string>()
  private readonly defaultTtlMs: number
  constructor(private readonly log: (line: string) => void = () => {}, defaultTtlMinutes?: number) {
    this.defaultTtlMs = choiceTtlMs(defaultTtlMinutes)
  }
  private close(entry: Entry, text: string): void {
    if (entry.closedText) return
    entry.closedText = text
    if (entry.receipt) void Promise.resolve().then(() => entry.receipt!.close(text)).catch(() => this.log('[choices] 原卡片更新失败；操作不会重试，请查看后续回复'))
  }
  private retire(token: string, text?: string): void {
    const entry = this.entries.get(token)
    if (!entry) return
    this.entries.delete(token)
    if (this.scopes.get(entry.key) === token) this.scopes.delete(entry.key)
    this.close(entry, text ?? entry.expiredText)
  }
  private key(channel: string, msg: ImMessage): string { return JSON.stringify([channel, msg.kind ?? 'dm', msg.chatId, msg.userId ?? '']) }
  private matchesKey(entryKey: string, key: string): boolean {
    if (entryKey === key) return true
    try {
      const [eChan, eKind, eChat, eUser] = JSON.parse(entryKey)
      const [kChan, kKind, kChat, kUser] = JSON.parse(key)
      return eChan === kChan && eKind === kKind && eChat === kChat && (!eUser || eUser === kUser)
    } catch {
      return false
    }
  }
  clear(channel?: string): void {
    for (const [token, entry] of this.entries) if (!channel || JSON.parse(entry.key)[0] === channel) this.retire(token)
  }
  async show(channel: ChannelAdapter, msg: ImMessage, text: string, choices: Choice[], session?: string, valid: () => boolean = () => true, hint?: string, allowNumber = true, ttlMs?: number): Promise<string> {
    const effectiveTtlMs = typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : this.defaultTtlMs
    const effectiveDuration = formatChoiceTtlMs(effectiveTtlMs)
    const resolvedHint = hint ?? replyText('点击选项或回复序号；{0}内有效，普通文字退出菜单。', effectiveDuration)
    const key = this.key(channel.id, msg)
    const previous = this.scopes.get(key)
    if (previous) this.retire(previous)
    for (const [token, entry] of this.entries) if (entry.expires <= Date.now()) this.retire(token)
    if (this.entries.size >= 512) this.retire(this.entries.keys().next().value!)
    const token = randomUUID()
    // 回调与停用可能发生在语言作用域外，收口文案沿用发送时的卡片语言。
    const entry: Entry = { key, session, expires: Date.now() + effectiveTtlMs, choices, valid, allowNumber,
      expiredText: replyText('此卡片已失效，请打开新的 /menu。'),
      selectedTexts: choices.map(choice => replyText('已选择：{0}。此卡片已结束，请查看后续操作结果。', choice.label)),
    }
    this.entries.set(token, entry)
    this.scopes.set(key, token)
    const textHint = allowNumber ? replyText('回复序号或发送对应命令；{0}内有效，普通文字退出菜单。', effectiveDuration) : replyText('发送对应命令即可操作，普通文字继续聊天。')
    // 只省略调用方已写入正文的选项；新增的多选提交项仍沿用原按钮编号。
    const textChoices = choices.map((choice, index) => ({ choice, index })).filter(({ choice }) => !choice.textIncluded)
    const body = [text, textChoices.map(({ choice, index }) => `${allowNumber ? `${index + 1}. ` : ''}${choice.label}${choice.value.startsWith('/') ? ` — ${choice.displayValue ?? choice.value}` : ''}`).join('\n'), textHint].filter(Boolean).join('\n\n')
    const cardBody = allowNumber ? [text, textChoices.map(({ choice, index }) => `${index + 1}. ${choice.label}`).join('\n'), resolvedHint].filter(Boolean).join('\n\n') : text + '\n\n' + replyText('点击下方按钮选择操作；{0}内有效，普通文字继续聊天。', effectiveDuration)
    if (channel.sendChoices && (!channel.choiceLimits || (choices.length <= channel.choiceLimits.maxButtons && cardBody.length <= channel.choiceLimits.maxTextLength))) {
      try {
        const receipt = await channel.sendChoices(msg, cardBody, choices.map((choice, i) => ({ label: choice.label, token: `${token}:${i}` })), { numberedChoicesIncluded: allowNumber })
        entry.receipt = receipt && typeof receipt.close === 'function' ? receipt : undefined
        // 点击可能早于发送回执到达；补齐原卡片的失效状态。
        if (entry.closedText && entry.receipt) void Promise.resolve().then(() => entry.receipt!.close(entry.closedText!)).catch(() => this.log('[choices] 原卡片更新失败；操作不会重试，请查看后续回复'))
        return ''
      }
      catch (error) {
        const reason = error instanceof ChoiceSendError ? error.reason : 'send-failed'
        this.log(`[choices] channel=${channel.id} reason=${reason} buttons=${choices.length} chars=${cardBody.length}`)
        if (reason === 'delivery-unknown') return replyText('卡片发送状态暂时无法确认。若已收到，请直接使用；未收到可发送 /menu 重试。')
      }
    } else {
      this.log(`[choices] channel=${channel.id} reason=${!channel.sendChoices ? 'native-unavailable' : choices.length > channel.choiceLimits!.maxButtons ? 'button-limit' : 'text-limit'} buttons=${choices.length} chars=${cardBody.length}`)
    }
    return body
  }
  resolve(channel: string, msg: ImMessage, session?: string, allowNumber = true): string | undefined {
    const key = this.key(channel, msg)
    const explicit = msg.actionToken
    const token = explicit?.split(':')[0] ?? this.scopes.get(key) ?? this.scopes.get(this.key(channel, { ...msg, userId: undefined }))
    if (!token) return explicit ? '' : undefined
    const entry = this.entries.get(token)
    const text = msg.text?.trim() ?? ''
    const numeric = allowNumber && entry?.allowNumber && /^\d+$/.test(text)
    if (!explicit && !numeric) {
      if (!msg.text?.startsWith('/')) this.retire(token)
      return undefined
    }
    if (!entry || !this.matchesKey(entry.key, key) || entry.session !== session) return ''
    if (entry.expires <= Date.now() || !entry.valid()) { this.retire(token); return '' }
    const index = explicit ? Number(explicit.split(':')[1]) : Number(text) - 1
    if (!Number.isSafeInteger(index) || index < 0 || !entry.choices[index]) return ''
    this.retire(token, entry.selectedTexts[index])
    return entry.choices[index]!.value
  }
}
