import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from 'dingtalk-stream'
import { DingtalkCardClient } from '../lib/channels/dingtalk-card.js'
import { createDingtalkChannel } from '../lib/channels/dingtalk.js'
import { createChannelAdapter } from '../lib/channels/factory.js'
import {
  ChoiceStore,
  DEFAULT_CHOICE_TTL_MINUTES,
  MAX_CHOICE_TTL_MINUTES,
  MIN_CHOICE_TTL_MINUTES,
  choiceTtlText,
  normalizeChoiceTtlMinutes,
} from '../lib/engine/choices.js'
import { ChatCommands } from '../lib/engine/chat-commands.js'
import { withReplyLocale } from '../lib/engine/command-locale.js'
import { ImEngine } from '../lib/engine/gateway.js'
import { APPROVAL_WAIT_MS } from '../lib/engine/approval.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { SeenStore } from '../lib/engine/seen-store.js'
import { Config, apply } from '../lib/index.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const BASE_TIME = Date.UTC(2026, 11, 28, 12, 0, 0)
const msg = { chatId: 'chat', userId: 'owner', kind: 'dm', text: '/menu' }
const tick = () => new Promise(resolve => setImmediate(resolve))

async function waitFor(check, timeoutMs = 1500) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('等待状态超时')
}

function commandFixture(choiceTtlMinutes, locale = 'zh') {
  const calls = []
  const agent = { session: { id: 's1' } }
  let current = { sessionId: 's1' }
  const rows = [
    { sessionId: 's1', cwd: 'D:\\one', running: false },
    { sessionId: 's2', cwd: 'D:\\two', running: false },
  ]
  const records = [
    { sessionId: 's1', title: '当前会话', muted: false },
    { sessionId: 's2', title: '旧会话', muted: false },
  ]
  const services = {
    sessionController: {
      async resolveAgent(id) { calls.push(['resolve', id]); return { agent } },
      async list() { return { items: rows } },
      async *follow() {
        yield {
          records: [],
          projections: { values: { modelSelection: { next: { provider: 'p', model: 'm', reasoningEffort: 'low' } } } },
        }
      },
      async modelCatalog() {
        return {
          default: { provider: 'p', model: 'm' },
          groups: [{ id: 'p', models: [{ id: 'm', name: '模型', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } }] }],
        }
      },
      async selectModel(req) { calls.push(['model', req]); return { selected: req } },
      async create(req) { calls.push(['create', req]); return { sessionId: 'created-preset', agentPreset: req.agentPreset } },
    },
    workspaceController: {
      async *follow() {
        yield {
          type: 'baseline',
          value: {
            items: [
              { workspaceId: 'w1', path: 'D:\\one', sessionIds: ['s1'] },
              { workspaceId: 'w2', path: 'D:\\two', sessionIds: ['s2'] },
            ],
            archivedSessionIds: [],
          },
        }
      },
    },
    agentPresets: {
      async remoteExportList() {
        return { presets: [{ id: 'standard', name: '标准', isDefault: true }, { id: 'fast', name: '快速' }] }
      },
    },
  }
  const router = {
    lookup: () => current,
    isAdopted: () => true,
    chatRecords: () => records,
    unbindSession(channelId, kind, chatId, sessionId) { calls.push(['unbind', channelId, kind, chatId, sessionId]); return true },
    async bind(...args) { calls.push(['bind', ...args]); current = { sessionId: args[3] } },
    async rotate(...args) { calls.push(['rotate', ...args]); return { sessionId: 'im:new' } },
  }
  const host = {
    get: name => name === 'settings'
      ? { describe: () => [{ ns: 'locale', value: { preference: locale } }] }
      : services[name],
  }
  const runner = new ChatCommands(host, router, () => false, undefined, undefined, undefined, undefined, choiceTtlMinutes)
  const run = text => runner.execute(
    { id: 'bot', label: '机器人', status: () => '在线' },
    { chatId: 'chat', userId: 'u', kind: 'dm', text },
    new AbortController().signal,
  )
  return { run, calls, runner, services }
}

test('normalizeChoiceTtlMinutes 对称整数校验与 Config schema 约束及告警', () => {
  assert.equal(DEFAULT_CHOICE_TTL_MINUTES, 15)
  assert.equal(MIN_CHOICE_TTL_MINUTES, 1)
  assert.equal(MAX_CHOICE_TTL_MINUTES, 1440)
  for (const invalid of [undefined, null, 0, -10, 0.5, 0.9, 15.9, 1440.9, 1441, NaN, Infinity, -Infinity, '60', true, false]) {
    assert.equal(normalizeChoiceTtlMinutes(invalid), 15, `expected fallback 15 for ${String(invalid)}`)
  }
  assert.equal(normalizeChoiceTtlMinutes(1), 1)
  assert.equal(normalizeChoiceTtlMinutes(60), 60)
  assert.equal(normalizeChoiceTtlMinutes(1440), 1440)

  assert.equal(Config.dict.choiceTtlMinutes.meta.default, 15)
  assert.equal(Config({}).choiceTtlMinutes, 15)
  assert.equal(Config({ choiceTtlMinutes: null }).choiceTtlMinutes, 15)
  assert.equal(Config({ choiceTtlMinutes: 1 }).choiceTtlMinutes, 1)
  assert.equal(Config({ choiceTtlMinutes: 1440 }).choiceTtlMinutes, 1440)
  for (const bad of [0, -5, 1441, 15.9, '60']) {
    assert.throws(() => Config({ choiceTtlMinutes: bad }))
  }
})

test('ChoiceStore 默认 15 分钟有效，支持配置 24 小时并保持单次消费与普通文字退出', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const defaultStore = new ChoiceStore()
  let defaultToken
  let cardText = ''
  const native = { id: 'bot', sendChoices: async (_, text, buttons) => { cardText = text; defaultToken = buttons[0].token; return { close: async () => {} } } }
  await defaultStore.show(native, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(cardText, /15 分钟内有效/)
  now = BASE_TIME + 14 * MINUTE + 59_000
  assert.equal(defaultStore.resolve('bot', { ...msg, actionToken: defaultToken }), '/help')

  now = BASE_TIME
  await defaultStore.show(native, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  now = BASE_TIME + 15 * MINUTE
  assert.equal(defaultStore.resolve('bot', { ...msg, actionToken: defaultToken }), '')

  now = BASE_TIME
  const longStore = new ChoiceStore(() => {}, 1440)
  let longToken
  native.sendChoices = async (_, text, buttons) => { cardText = text; longToken = buttons[0].token; return { close: async () => {} } }
  await longStore.show(native, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(cardText, /24 小时内有效/)
  now = BASE_TIME + 23 * HOUR
  assert.equal(longStore.resolve('bot', { ...msg, actionToken: defaultToken }), '')
  assert.equal(longStore.resolve('bot', { ...msg, actionToken: longToken }), '/help')
  assert.equal(longStore.resolve('bot', { ...msg, actionToken: longToken }), '')

  now = BASE_TIME
  const textBody = await longStore.show({ id: 'text' }, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(textBody, /24 小时内有效/)
  now = BASE_TIME + 23 * HOUR
  assert.equal(longStore.resolve('text', { ...msg, text: 'hello' }), undefined)
  assert.equal(longStore.resolve('text', { ...msg, text: '1' }), undefined)

  now = BASE_TIME
  await longStore.show(native, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  now = BASE_TIME + 24 * HOUR
  assert.equal(longStore.resolve('bot', { ...msg, actionToken: longToken }), '')
})

test('ChoiceStore.show 按实际毫秒数显示提示文案，非法覆盖值回落 defaultTtlMs', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const enHost = { get: () => ({ get: () => ({ preference: 'en' }) }) }
  assert.equal(withReplyLocale(enHost, () => choiceTtlText(1)), '1 minute')
  assert.equal(withReplyLocale(enHost, () => choiceTtlText(60)), '1 hour')
  assert.equal(withReplyLocale(enHost, () => choiceTtlText(120)), '2 hours')
  assert.equal(choiceTtlText(90), '90 分钟')

  const store = new ChoiceStore(() => {}, 1440)
  let token, cardText
  const channel = { id: 'bot', sendChoices: async (_, text, buttons) => { cardText = text; token = buttons[0].token } }

  // 5 分钟覆盖（英文）
  await withReplyLocale(enHost, () =>
    store.show(channel, msg, 'Menu', [{ label: 'Allow', value: 'allow' }], 's1', () => true, undefined, true, 5 * MINUTE))
  assert.match(cardText, /Valid for 5 minutes/)
  now = BASE_TIME + 5 * MINUTE
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's1'), '')

  // 小于 60 秒显示秒级，不虚报 1 分钟
  now = BASE_TIME
  await store.show(channel, msg, 'Menu', [{ label: 'Fast', value: 'fast' }], 's1', () => true, undefined, true, 30_000)
  assert.match(cardText, /30 秒内有效/)
  now = BASE_TIME + 30_000
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's1'), '')

  // 非整分钟向下取整，不虚报更长时长
  now = BASE_TIME
  await store.show(channel, msg, 'Menu', [{ label: 'Mix', value: 'mix' }], 's1', () => true, undefined, true, 90_000)
  assert.match(cardText, /1 分钟内有效/)

  // 超过 1440 分钟的显式 ttlMs 与提示文案保持同源，不回落 15 分钟
  now = BASE_TIME
  await store.show(channel, msg, 'Menu', [{ label: 'Long', value: 'long' }], 's1', () => true, undefined, true, 2000 * MINUTE)
  assert.match(cardText, /2000 分钟内有效/)
  now = BASE_TIME + 1999 * MINUTE
  assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's1'), 'long')

  // 非正 / 非有限 ttlMs 回落到 store 的 defaultTtlMs（24 小时）
  for (const invalidTtl of [0, -1000, NaN, Infinity]) {
    now = BASE_TIME
    await store.show(channel, msg, 'Menu', [{ label: 'Fallback', value: 'ok' }], 's1', () => true, undefined, true, invalidTtl)
    assert.match(cardText, /24 小时内有效/)
    now = BASE_TIME + 23 * HOUR
    assert.equal(store.resolve('bot', { ...msg, actionToken: token }, 's1'), 'ok')
  }

  // allowNumber=false 导航按钮卡片与文本降级
  now = BASE_TIME
  const navStore = new ChoiceStore(() => {}, 60)
  await withReplyLocale(enHost, () =>
    navStore.show(channel, msg, 'Next', [{ label: 'Models', value: '/menu models' }], 's1', () => true, undefined, false))
  assert.match(cardText, /Valid for 1 hour/)
  const textZh = await navStore.show({ id: 'text' }, msg, 'Menu', [{ label: 'Help', value: '/help' }])
  assert.match(textZh, /1 小时内有效/)
})

test('ChatCommands 各列表序号与 /reasoning 选项遵循 choiceTtlMinutes 与动态文案，满容先清过期', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const zh = commandFixture(1440, 'zh')
  assert.match(await zh.run('/sessions'), /序号 24 小时内有效/)
  assert.match(await zh.run('/workspaces'), /序号 24 小时内有效/)
  assert.match(await zh.run('/models'), /序号 24 小时内有效/)
  assert.match(await zh.run('/reasoning'), /序号 24 小时内有效/)
  await zh.run('/presets')
  await zh.run('/unbind')

  now = BASE_TIME + 23 * HOUR
  await zh.run('/reasoning 2')
  assert.equal(zh.calls.filter(c => c[0] === 'model').at(-1)[1].reasoningEffort, 'high')
  await zh.run('/model 1')
  assert.equal(zh.calls.filter(c => c[0] === 'model').at(-1)[1].model, 'm')
  await zh.run('/unbind 2')
  assert.equal(zh.calls.filter(c => c[0] === 'unbind').at(-1)[4], 's2')
  await zh.run('/preset 2')
  assert.equal(zh.calls.filter(c => c[0] === 'create').at(-1)[1].agentPreset, 'fast')
  await zh.run('/workspace 2')
  assert.equal(zh.calls.filter(c => c[0] === 'rotate').at(-1)[5].cwd, 'D:\\two')
  await zh.run('/session 2')
  assert.equal(zh.calls.filter(c => c[0] === 'bind').at(-1)[4], 's2')

  now = BASE_TIME + 24 * HOUR
  for (const cmd of ['/session 2', '/workspace 2', '/model 1', '/preset 2', '/unbind 2', '/reasoning 2']) {
    await assert.rejects(zh.run(cmd), /过期/, `${cmd} should expire at 24h`)
  }

  now = BASE_TIME
  const en = commandFixture(1440, 'en')
  assert.match(await en.run('/sessions'), /Numbers expire after 24 hours/)

  // 满容 256 条时先清理过期条目，不误删仍在有效期内的记录
  const cap = commandFixture(15, 'zh')
  now = BASE_TIME
  cap.runner.remember('expired-key', ['old'])
  now = BASE_TIME + 16 * MINUTE
  for (let i = 0; i < 255; i++) cap.runner.remember(`fresh-${i}`, [`v-${i}`])
  cap.runner.remember('fresh-last', ['last'])
  assert.equal(cap.runner.choices.has('expired-key'), false)
  assert.equal(cap.runner.choices.has('fresh-0'), true)
  assert.equal(cap.runner.choices.has('fresh-last'), true)
})

test('钉钉卡片回调表跟随 choiceTtlMinutes（直连与 factory 透传均生效，默认 15m）', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const runCase = async (choiceTtlMinutes, viaFactory = false) => {
    const listeners = new Map(), received = []
    let cardId
    mock.method(DWClient.prototype, 'connect', async () => {})
    mock.method(DWClient.prototype, 'disconnect', () => {})
    mock.method(DWClient.prototype, 'registerCallbackListener', (topic, handler) => { listeners.set(topic, handler) })
    mock.method(DWClient.prototype, 'socketCallBackResponse', () => {})
    mock.method(DingtalkCardClient.prototype, 'createChoices', async id => { cardId = id; return { close: async () => {} } })
    const dir = mkdtempSync(join(tmpdir(), 'im-dingtalk-ttl-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const channel = viaFactory
      ? createChannelAdapter('dingtalk', { clientId: 'bot', clientSecret: 'secret' }, () => {}, dir, { choiceTtlMinutes })
      : createDingtalkChannel({ clientId: 'bot', clientSecret: 'secret', choiceTtlMinutes }, () => {})
    t.after(() => channel.stop())
    channel.setMessageHandler(message => { received.push(message) })
    await channel.start()
    listeners.get(TOPIC_ROBOT)({ data: JSON.stringify({ msgtype: 'text', text: { content: '/menu' }, senderStaffId: 'owner', conversationType: '1', conversationId: 'dm', msgId: 'm1' }) })
    await tick()
    await channel.sendChoices(received[0], 'Menu', [{ label: 'New', token: 'opaque:0' }])
    const fire = () => listeners.get(TOPIC_CARD)({
      headers: { messageId: `cb-${now}` },
      data: JSON.stringify({
        type: 'actionCallback', userIdType: 1, userId: 'owner', outTrackId: cardId,
        content: JSON.stringify({ cardPrivateData: { actionIds: ['opaque:0'] } }),
      }),
    })
    return { fire, received }
  }

  now = BASE_TIME
  const long = await runCase(1440, false)
  now = BASE_TIME + 23 * HOUR
  long.fire()
  await tick()
  assert.equal(long.received.length, 2)
  now = BASE_TIME + 24 * HOUR
  long.fire()
  await tick()
  assert.equal(long.received.length, 2)

  // 通过 factory 透传（杀 M11）
  now = BASE_TIME
  const viaFactory = await runCase(1440, true)
  now = BASE_TIME + 23 * HOUR
  viaFactory.fire()
  await tick()
  assert.equal(viaFactory.received.length, 2)
  now = BASE_TIME + 24 * HOUR
  viaFactory.fire()
  await tick()
  assert.equal(viaFactory.received.length, 2)

  now = BASE_TIME
  const def = await runCase(undefined, false)
  now = BASE_TIME + 15 * MINUTE
  def.fire()
  await tick()
  assert.equal(def.received.length, 1)
})

test('apply() → ChannelManager.startOne → factory → DingTalk 全链路透传 choiceTtlMinutes 且非法值告警', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const listeners = new Map()
  let cardId
  mock.method(DWClient.prototype, 'connect', async () => {})
  mock.method(DWClient.prototype, 'disconnect', () => {})
  mock.method(DWClient.prototype, 'registerCallbackListener', (topic, handler) => { listeners.set(topic, handler) })
  mock.method(DWClient.prototype, 'socketCallBackResponse', () => {})
  mock.method(DingtalkCardClient.prototype, 'createChoices', async id => { cardId = id; return { close: async () => {} } })

  const dir = mkdtempSync(join(tmpdir(), 'im-apply-ttl-'))
  const logs = []
  const disposers = []
  writeFileSync(join(dir, 'channels.json'), JSON.stringify({
    channels: {
      'dt-test': {
        platform: 'dingtalk',
        enabled: true,
        config: { clientId: 'bot', clientSecret: 'secret' },
      },
    },
    allowlist: { 'dt-test': ['owner'] },
  }))
  const ctx = {
    logger: () => ({ info: line => logs.push(line), warn: line => logs.push(line), error: line => logs.push(line) }),
    permissionPresets: { defaultPreset: 'standard', options: [{ value: 'standard', name: '标准' }] },
    webServer: { register() { return () => {} } },
    credentials: {
      async resolve() { return undefined },
      async get() { return undefined },
      async set() {},
      async unset() {},
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    inject() {},
    on() { return () => {} },
    get(name) {
      if (name === 'settings') return { get: () => ({ preference: 'zh' }) }
      return undefined
    },
  }
  t.after(() => {
    for (const d of disposers.reverse()) d()
    rmSync(dir, { recursive: true, force: true })
  })

  apply(ctx, {
    stateDir: dir,
    cwd: dir,
    provider: '',
    model: '',
    agentPreset: 'standard',
    mergeTimeoutSecs: 5,
    topicNaming: 'once',
    choiceTtlMinutes: 1440,
  })
  await waitFor(() => listeners.has(TOPIC_CARD) && listeners.has(TOPIC_ROBOT))
  listeners.get(TOPIC_ROBOT)({ data: JSON.stringify({ msgtype: 'text', text: { content: '/menu' }, senderStaffId: 'owner', conversationType: '1', conversationId: 'dm', msgId: 'm1' }) })
  await waitFor(() => Boolean(cardId))
  const fire = () => listeners.get(TOPIC_CARD)({
    headers: { messageId: `cb-${now}` },
    data: JSON.stringify({
      type: 'actionCallback', userIdType: 1, userId: 'owner', outTrackId: cardId,
      content: JSON.stringify({ cardPrivateData: { actionIds: ['bad-or-valid'] } }),
    }),
  })
  // 至少验证 23 小时内未在 DingTalk 层按 expired 拒绝（会走到 unresolved-action）
  now = BASE_TIME + 23 * HOUR
  logs.length = 0
  fire()
  await tick()
  assert.ok(logs.some(line => line.includes('unresolved-action')), `expected unresolved-action at 23h, got: ${logs.join('; ')}`)
  assert.ok(!logs.some(line => line.includes('reason=expired')), `must not expire at 23h, got: ${logs.join('; ')}`)

  now = BASE_TIME + 24 * HOUR
  logs.length = 0
  fire()
  await tick()
  assert.ok(logs.some(line => line.includes('reason=expired')), `expected expired at 24h, got: ${logs.join('; ')}`)

  // 绕过 schema 传非法值时记录回落告警
  const warnDir = mkdtempSync(join(tmpdir(), 'im-apply-warn-'))
  const warnLogs = []
  const warnDisposers = []
  t.after(() => {
    for (const d of warnDisposers.reverse()) d()
    rmSync(warnDir, { recursive: true, force: true })
  })
  apply({
    ...ctx,
    logger: () => ({ info: line => warnLogs.push(line), warn: line => warnLogs.push(line), error: line => warnLogs.push(line) }),
    effect(fn) { const c = fn(); if (typeof c === 'function') warnDisposers.push(c) },
  }, {
    stateDir: warnDir,
    cwd: warnDir,
    provider: '',
    model: '',
    agentPreset: 'standard',
    mergeTimeoutSecs: 5,
    topicNaming: 'once',
    choiceTtlMinutes: 2880,
  })
  assert.ok(warnLogs.some(line => line.includes('choiceTtlMinutes') && line.includes('15')))
})

test('ImEngine 菜单与 /sessions 延长至 24 小时时，审批按钮仍 5 分钟、提问按钮及多选刷新仍 15 分钟失效', async t => {
  let now = BASE_TIME
  t.after(() => mock.restoreAll())
  mock.method(Date, 'now', () => now)

  const dir = mkdtempSync(join(tmpdir(), 'im-choice-ttl-'))
  const accountId = 'bot'
  const sessionId = `im:${accountId}:dm:1700000000000:user`
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  store.upsert(`${accountId}:dm:user`, { sessionId, channel: accountId, kind: 'dm', chatId: 'user', title: '测试会话', updatedAt: new Date(now).toISOString() })
  const services = {
    settings: { get: () => ({ preference: 'zh' }) },
    sessionController: {
      async list() { return { items: [{ sessionId, cwd: dir, running: false }, { sessionId: 's2', cwd: dir, running: false }] } },
      async resolveAgent() { return { agent: { session: { id: sessionId } } } },
    },
    workspaceController: {
      async *follow() { yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: dir, sessionIds: [sessionId, 's2'] }], archivedSessionIds: [] } } },
    },
  }
  const ctx = {
    on() { return () => {} },
    get(name) { return services[name] },
  }
  const engine = new ImEngine(ctx, store, new SeenStore(join(dir, 'seen.json')), {
    cwd: dir, provider: 'p', model: 'm', agentPreset: '', mergeTimeoutSecs: 1, permissionPreset: '', choiceTtlMinutes: 1440,
  }, () => {})
  const cards = []
  const sent = []
  const channel = {
    id: accountId,
    label: '机器人',
    maxMessageLength: 4000,
    status: () => '在线',
    async start() {},
    async stop() {},
    async send(_chat, text) { sent.push(text) },
    async sendChoices(_msg, text, buttons) { cards.push({ text, buttons }) },
    setMessageHandler() {},
  }
  engine.register(channel)
  engine.addAllowed(accountId, 'user')
  t.after(() => { engine.dispose(); rmSync(dir, { recursive: true, force: true }) })

  // 1) /menu 23 小时内仍有效，且提示文案反映 24 小时
  await engine.handleInbound(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '/menu' })
  await waitFor(() => cards.length === 1)
  assert.match(cards[0].text, /24 小时内有效/)
  now = BASE_TIME + 23 * HOUR
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[0].buttons[0].token }, sessionId), '/new')

  // 1b) 经 ImEngine 的文字 /sessions 列表遵循 choiceTtlMinutes（杀 M9）
  const textSessionId = 'im:text-bot:dm:1700000000001:user'
  store.upsert('text-bot:dm:user', { sessionId: textSessionId, channel: 'text-bot', kind: 'dm', chatId: 'user', title: '文字测试会话', updatedAt: new Date(now).toISOString() })
  services.sessionController.list = async () => ({ items: [{ sessionId, cwd: dir, running: false }, { sessionId: textSessionId, cwd: dir, running: false }, { sessionId: 's2', cwd: dir, running: false }] })
  services.workspaceController.follow = async function* () { yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', path: dir, sessionIds: [sessionId, textSessionId, 's2'] }], archivedSessionIds: [] } } }
  const textChannel = {
    id: 'text-bot', label: '文字机器人', maxMessageLength: 4000, status: () => '在线',
    async start() {}, async stop() {}, async send(_chat, text) { sent.push(text) }, setMessageHandler() {},
  }
  engine.register(textChannel)
  engine.addAllowed('text-bot', 'user')
  now = BASE_TIME
  await engine.handleInbound('text-bot', { chatId: 'user', userId: 'user', kind: 'dm', text: '/sessions' })
  await waitFor(() => sent.length === 1)
  assert.match(sent[0], /序号 24 小时内有效/)
  now = BASE_TIME + 23 * HOUR
  await engine.handleInbound('text-bot', { chatId: 'user', userId: 'user', kind: 'dm', text: '/session 3' })
  await waitFor(() => sent.length === 2)
  assert.match(sent[1], /已切换会话/)
  now = BASE_TIME + 24 * HOUR
  await engine.handleInbound('text-bot', { chatId: 'user', userId: 'user', kind: 'dm', text: '/session 3' })
  await waitFor(() => sent.length === 3)
  assert.match(sent[2], /过期/)

  // 2) 宿主提问选项卡片仍按 15 分钟失效（不随菜单延长到 24 小时）
  now = BASE_TIME
  const qPromise1 = engine.onUserQuestions({
    agent: { session: { id: sessionId } },
    questions: [{ id: 'q1', question: '请选择', options: [{ label: '甲' }, { label: '乙' }] }],
  }, async () => assert.fail('不能回退网页提问'))
  void qPromise1.catch(() => {})
  await waitFor(() => cards.length === 2 && engine.questions.isReady(sessionId))
  assert.doesNotMatch(cards[1].text, /24 小时/)
  now = BASE_TIME + 14 * MINUTE + 59_000
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[1].buttons[0].token }, sessionId, false), '1')
  engine.questions.cancel(sessionId, new Error('done'))

  now = BASE_TIME
  const qPromise2 = engine.onUserQuestions({
    agent: { session: { id: sessionId } },
    questions: [{ id: 'q2', question: '请再选择', options: [{ label: '甲' }, { label: '乙' }] }],
  }, async () => assert.fail('不能回退网页提问'))
  void qPromise2.catch(() => {})
  await waitFor(() => cards.length === 3 && engine.questions.isReady(sessionId))
  now = BASE_TIME + 15 * MINUTE
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[2].buttons[0].token }, sessionId, false), '')
  engine.questions.cancel(sessionId, new Error('done'))

  // 2b) 多选提问点击刷新后的新卡片仍按 15 分钟失效
  now = BASE_TIME
  const qMulti = engine.onUserQuestions({
    agent: { session: { id: sessionId } },
    questions: [{ id: 'qm', question: '可多选', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
  }, async () => assert.fail('不能回退网页提问'))
  void qMulti.catch(() => {})
  await waitFor(() => cards.length === 4 && engine.questions.isReady(sessionId))
  await engine.handleInbound(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[3].buttons[0].token })
  await waitFor(() => cards.length === 5)
  assert.doesNotMatch(cards[4].text, /24 小时/)
  now = BASE_TIME + 14 * MINUTE + 59_000
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[4].buttons[0].token }, sessionId, false), '#question:0')
  engine.questions.cancel(sessionId, new Error('done'))

  now = BASE_TIME
  const qMulti2 = engine.onUserQuestions({
    agent: { session: { id: sessionId } },
    questions: [{ id: 'qm2', question: '可多选2', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
  }, async () => assert.fail('不能回退网页提问'))
  void qMulti2.catch(() => {})
  await waitFor(() => cards.length === 6 && engine.questions.isReady(sessionId))
  await engine.handleInbound(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[5].buttons[0].token })
  await waitFor(() => cards.length === 7)
  now = BASE_TIME + 15 * MINUTE
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[6].buttons[0].token }, sessionId, false), '')
  engine.questions.cancel(sessionId, new Error('done'))

  // 3) 工具审批卡片按 APPROVAL_WAIT_MS (5 分钟) 失效，不随菜单延长到 24 小时
  now = BASE_TIME
  const approvalPromise1 = engine.onApproval({
    agent: { session: { id: sessionId } },
    toolName: 'bash',
    args: { command: 'echo hi' },
    signal: new AbortController().signal,
  }, async () => 'rejected')
  void approvalPromise1.catch(() => {})
  await waitFor(() => cards.length === 8 && engine.broker.isReady(sessionId))
  assert.doesNotMatch(cards[7].text, /24 小时/)
  now = BASE_TIME + APPROVAL_WAIT_MS - 1000
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[7].buttons[0].token }, sessionId, false), 'allow')
  engine.broker.cancel(sessionId)

  now = BASE_TIME
  const approvalPromise2 = engine.onApproval({
    agent: { session: { id: sessionId } },
    toolName: 'bash',
    args: { command: 'echo hi2' },
    signal: new AbortController().signal,
  }, async () => 'rejected')
  void approvalPromise2.catch(() => {})
  await waitFor(() => cards.length === 9 && engine.broker.isReady(sessionId))
  now = BASE_TIME + APPROVAL_WAIT_MS
  assert.equal(engine.choices.resolve(accountId, { chatId: 'user', userId: 'user', kind: 'dm', text: '', actionToken: cards[8].buttons[0].token }, sessionId, false), '')
  engine.broker.cancel(sessionId)
})
