import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { ImEngine } from '../lib/engine/gateway.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { SeenStore } from '../lib/engine/seen-store.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

for (const action of ['unbind-all', 'mute-other']) {
  test(`${action} 清理旧登记不会取消当前回复的排队增量和收口`, async t => {
    const f = makeEngine(t)
    const updates = [], finishes = []
    let release, started
    const beginning = new Promise(resolve => { started = resolve })
    f.engine.channels.get('telegram').beginReply = async () => {
      started()
      await new Promise(resolve => { release = resolve })
      return { async update(text) { updates.push(text) }, async finish(text) { finishes.push(text) } }
    }
    const emit = (text, final = false) => f.engine.onSessionEvent({ id: 'current' }, final
      ? { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
      : { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text } } })
    try {
      await f.engine.router.bind('telegram', 'dm', 'user-1', 'current', 'current', {}, '/workspace')
      // 升级保留的历史登记：与当前会话关联同一个聊天。
      f.store.saveHistory({ sessionId: 'legacy-other', channel: 'telegram', kind: 'dm', chatId: 'user-1', title: 'old', updatedAt: new Date().toISOString() })
      await emit('current partial')
      await beginning
      await emit(' queued')
      const finish = emit('current final', true)
      await f.engine.chatCommands.execute(f.engine.channels.get('telegram'), {
        chatId: 'user-1', userId: 'user-1', kind: 'dm', text: action === 'unbind-all' ? '/unbind all' : '/mute legacy-other',
      }, new AbortController().signal)
      release()
      await finish
      assert.deepEqual(updates, ['current partial', 'current partial queued'])
      assert.deepEqual(finishes, ['current final'])
      assert.equal(f.engine.router.bindingForSession('current').sessionId, 'current')
    } finally { release?.(); f.engine.dispose() }
  })
}

test('切换后网页产生的新输出使用新流，不拼入旧卡片', async t => {
  const f = makeEngine(t)
  const updates = [], finishes = []
  let starts = 0
  f.engine.channels.get('telegram').beginReply = async () => {
    const stream = ++starts
    return { async update(text) { updates.push([stream, text]) }, async finish(text) { finishes.push([stream, text]) } }
  }
  const emit = (id, text, final = false) => f.engine.onSessionEvent({ id }, final
    ? { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
    : { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text } } })
  try {
    await f.engine.router.bind('telegram', 'dm', 'user-1', 'old', 'old', {}, '/workspace')
    await emit('old', 'old partial')
    await waitFor(() => updates.length === 1)
    await f.engine.router.bind('telegram', 'dm', 'user-1', 'new', 'new', {}, '/workspace')
    await emit('old', 'late old')
    await emit('new', 'new output')
    await waitFor(() => updates.length === 2)
    await emit('new', 'new final', true)
    assert.deepEqual(updates, [[1, 'old partial'], [2, 'new output']])
    assert.deepEqual(finishes, [[2, 'new final']])
  } finally { f.engine.dispose() }
})

for (const action of ['switch', 'mute']) {
  test(`${action} 丢弃正在开流及排队的旧增量，旧收口不能消耗新流`, async t => {
    const f = makeEngine(t)
    const updates = [], finishes = []
    let release, started, starts = 0
    const beginning = new Promise(resolve => { started = resolve })
    f.engine.channels.get('telegram').beginReply = async () => {
      const stream = ++starts
      if (stream === 1) {
        started()
        await new Promise(resolve => { release = resolve })
      }
      return { async update(text) { updates.push([stream, text]) }, async finish(text) { finishes.push([stream, text]) } }
    }
    const emit = (id, text, final = false) => f.engine.onSessionEvent({ id }, final
      ? { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
      : { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text } } })
    try {
      await f.engine.router.bind('telegram', 'dm', 'user-1', 'old', 'old', {}, '/workspace')
      await emit('old', 'old partial')
      await beginning
      await emit('old', 'queued old')
      const oldFinish = emit('old', 'old final', true)
      const next = action === 'switch' ? 'new' : 'old'
      if (action === 'switch') await f.engine.router.bind('telegram', 'dm', 'user-1', next, 'new', {}, '/workspace')
      else {
        f.engine.router.setMuted('old', true)
        f.engine.router.setMuted('old', false)
      }
      await emit(next, 'new output')
      await waitFor(() => updates.length === 1)
      release()
      await oldFinish
      await emit(next, 'new final', true)
      assert.deepEqual(updates, [[2, 'new output']])
      assert.deepEqual(finishes, [[2, 'new final']])
      assert.ok(!f.sent.some(item => item.text === 'old final'))
    } finally { release?.(); f.engine.dispose() }
  })
}

test('切换后旧会话不回传，静音保留标题同步且解除静音恢复输出', async t => {
  const { engine, sent, handlers, store } = makeEngine(t)
  const old = 'session-before-switch', current = 'session-after-switch'
  const output = id => handlers['session/event']({ id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: id }] } } })
  try {
    await engine.router.bind('telegram', 'dm', 'user-1', old, 'old', {}, '/workspace')
    await engine.router.bind('telegram', 'dm', 'user-1', current, 'current', {}, '/workspace')
    const count = sent.length
    await output(old)
    engine.router.setMuted(current, true)
    await output(current)
    await handlers['session/event']({ id: current }, { type: 'session/title', data: { title: 'muted title', source: { kind: 'provider' } } })
    assert.equal(sent.length, count)
    assert.equal(store.list().find(item => item.sessionId === current).title, 'muted title')
    engine.router.setMuted(current, false)
    await output(current)
    await waitFor(() => sent.some(item => item.text === current))
  } finally { engine.dispose() }
})

test('先卸载后删除日志时，删除完成事件清理频道残留索引', async t => {
  let stored = []
  const f = makeEngine(t, undefined, undefined, { sessionPersistence: { list: async () => stored } })
  stored = [{ header: { id: f.dmSessionId } }]
  try {
    f.handlers['session/disposed']({ id: f.dmSessionId })
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(f.store.list().some(item => item.sessionId === f.dmSessionId))
    assert.equal(typeof f.handlers['api-session/removed'], 'function')
    await f.handlers['api-session/removed'](f.dmSessionId)
    assert.ok(f.store.list().some(item => item.sessionId === f.dmSessionId))
    stored = []
    await f.handlers['api-session/removed'](f.dmSessionId)
    assert.equal(f.store.list().some(item => item.sessionId === f.dmSessionId), false)
  } finally { f.engine.dispose() }
})

test('删除通知后存储查询失败时保留频道索引', async t => {
  const f = makeEngine(t, undefined, undefined, { sessionPersistence: { list: async () => { throw new Error('磁盘不可用') } } })
  try {
    assert.equal(typeof f.handlers['api-session/removed'], 'function')
    await f.handlers['api-session/removed'](f.dmSessionId)
    assert.ok(f.store.list().some(item => item.sessionId === f.dmSessionId))
  } finally { f.engine.dispose() }
})

test('绑定会话已归档或被回退替代时，普通消息回一句可操作提示而不是静默丢弃', async t => {
  const archived = []
  const f = makeEngine(t, undefined, undefined, { workspaceRegistry: { archivedSessionIds: archived } })
  f.engine.addAllowed('telegram', 'user-1')
  let followed = 0
  f.ctx.agents.get = () => ({ followup() { followed += 1 } })
  try {
    archived.push(f.dmSessionId)
    t.after(() => f.engine.dispose())
    f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '继续', messageId: 'archived-1' })
    await waitFor(() => f.sent.length === 1)
    assert.match(f.sent[0].text, /归档|回退/)
    assert.match(f.sent[0].text, /\/sessions/)
    assert.equal(followed, 0, '已归档会话不得再向宿主提交，否则只会得到一个没有回执的 blocked 回合')
  } finally { f.engine.dispose() }
})

test('归档查询失败时不能把普通消息当成已归档', async t => {
  const f = makeEngine(t, undefined, undefined, {
    workspaceRegistry: { get archivedSessionIds() { throw new Error('registry unavailable') } },
  })
  f.engine.addAllowed('telegram', 'user-1')
  let followed = 0
  f.ctx.agents.get = () => ({ followup() { followed += 1 } })
  try {
    t.after(() => f.engine.dispose())
    f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '继续', messageId: 'archived-unknown' })
    await waitFor(() => followed === 1)
    assert.equal(f.sent.length, 0)
  } finally { f.engine.dispose() }
})

test('归档集合读不到时每引擎只告警一次，不逐条刷日志', async t => {
  const logs = []
  const f = makeEngine(t, undefined, undefined, {
    workspaceRegistry: { get archivedSessionIds() { throw new Error('registry unavailable') } },
  }, { log: (line) => logs.push(line) })
  f.engine.addAllowed('telegram', 'user-1')
  // 关闭合并窗口，否则两条消息会被并成一次注入，测不出告警频率。
  f.engine.channels.get('telegram').skipMerge = true
  let followed = 0
  f.ctx.agents.get = () => ({ followup() { followed += 1 } })
  try {
    t.after(() => f.engine.dispose())
    f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '一', messageId: 'warn-once-1' })
    await waitFor(() => followed === 1)
    f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '二', messageId: 'warn-once-2' })
    await waitFor(() => followed === 2)
    assert.equal(logs.filter(line => line.includes('[im-archive]')).length, 1, '同一引擎实例只应告警一次')
  } finally { f.engine.dispose() }
})

test('workspace 接续的普通 Host ID 会话回传回复、标题及审批，未绑定会话不回传', async t => {
  const { engine, sent, handlers, store, inbound } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  const id = 'session-workspace-adopted'
  try {
    await engine.router.bind('telegram', 'dm', 'user-1', id, 'workspace', {})
    await handlers['session/event']({ id }, { type: 'session/title', data: { title: '新工作区', source: { kind: 'provider' } } })
    await handlers['session/event']({ id }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '工作区回复' }] } } })
    await waitFor(() => sent.some(item => item.text === '工作区回复'))
    assert.equal(store.list().find(item => item.sessionId === id).title, '新工作区')
    const count = sent.length
    await handlers['session/event']({ id: 'unbound-web' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '不可回传' }] } } })
    assert.equal(sent.length, count)
    const approval = handlers['approval/request']({ session: { id }, toolName: 'read_file' }, async () => 'fallback')
    await waitFor(() => engine.broker.has(id))
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '批准', messageId: 'adopted-approval' })
    assert.deepEqual(await approval, { behavior: 'allow' })
  } finally { engine.dispose() }
})

test('等待中的 Chat 命令可被 stop 取消，不阻塞后续命令', async t => {
  let started = false, cancelled = false
  const services = {
    sessionController: { resolveAgent: async () => ({ agent: {} }), cancel: async () => { cancelled = true } },
    commands: { execute: async (_agent, _line, _images, signal) => {
      started = true
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }, list: () => [] },
  }
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, services)
  engine.addAllowed('telegram', 'user-1')
  const send = (text, messageId) => inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text, messageId })
  try {
    send('/long-task', 'long')
    await waitFor(() => started)
    send('/stop', 'stop')
    await waitFor(() => cancelled && sent.some(item => item.text.startsWith('命令已取消。') && item.text.includes('/status')))
    send('/help', 'help-after-stop')
    await waitFor(() => sent.some(item => item.text.includes('IM 助理已连接')))
  } finally { engine.dispose() }
})

test('Chat 命令等待审批时，回答可越过命令队列', async t => {
  let setup
  const services = {
    sessionController: { resolveAgent: async () => ({ agent: {} }) },
    commands: { execute: async () => {
      const answer = await setup.handlers['approval/request']({ session: { id: setup.dmSessionId }, toolName: 'read_file', reason: 'test' }, () => Promise.resolve('fallback'))
      assert.deepEqual(answer, { behavior: 'allow' })
      return { result: { kind: 'success', text: '审批命令完成' } }
    } },
  }
  setup = makeEngine(t, undefined, undefined, services)
  setup.engine.addAllowed('telegram', 'user-1')
  try {
    setup.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/approval-task', messageId: 'command-approval' })
    await waitFor(() => setup.engine.broker.has(setup.dmSessionId))
    setup.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '批准', messageId: 'command-answer' })
    await waitFor(() => setup.sent.some(item => item.text === '审批命令完成'))
  } finally { setup.engine.dispose() }
})

async function waitFor(check, timeoutMs = 2000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 超时')
    await sleep(10)
  }
}

function makeEngine(t, onUnauthorized, sendImpl, services = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'im-connect-access-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const dmSessionId = 'im:telegram:dm:1700000000000:user-1'
  const groupSessionId = 'im:telegram:group:1700000000000:chat-9'
  store.upsert('telegram:dm:user-1', {
    sessionId: dmSessionId,
    channel: 'telegram',
    kind: 'dm',
    chatId: 'user-1',
    title: '测试',
    updatedAt: '2026-08-18T00:00:00.000Z',
  })
  store.upsert('telegram:group:chat-9', {
    sessionId: groupSessionId,
    channel: 'telegram',
    kind: 'group',
    chatId: 'chat-9',
    title: '群',
    updatedAt: '2026-08-18T00:00:00.000Z',
  })
  const handlers = {}
  const ctx = {
    get: (name) => services[name],
    agents: { get: () => ({ followup() {} }) },
    on: (name, fn) => {
      handlers[name] = fn
      return () => {}
    },
  }
  const engine = new ImEngine(ctx, store, new SeenStore(join(dir, 'seen.json')), {
    cwd: dir,
    provider: 'p',
    model: 'm',
    agentPreset: 'standard',
    mergeTimeoutSecs: 1,
    permissionPreset: 'danger-full-access',
  }, options.log ?? (() => undefined), onUnauthorized, undefined, options.resolvePrivateAccess, options.resolveCommandPermissions, undefined, [0], undefined, options.resolveGroupAccess)
  const sent = []
  let inbound
  engine.register({
    id: 'telegram',
    label: 'Telegram',
    maxMessageLength: 4000,
    start() {},
    stop() {},
    async send(chatId, text) {
      if (sendImpl) return sendImpl(chatId, text, sent)
      sent.push({ chatId, text })
    },
    setMessageHandler(h) { inbound = h },
    status() { return '轮询中' },
    ...(options.authorizes ? { authorizes: options.authorizes } : {}),
    ...(options.sendChoices ? { sendChoices: options.sendChoices } : {}),
  })
  return { engine, inbound, sent, handlers, dmSessionId, groupSessionId, store, ctx }
}

test('首轮宿主事件挂回 IM 工作区，后续回合不重复挂载且不影响普通会话', async t => {
  const ids = []
  let attempts = 0
  const workspace = { path: 'D:/chosen', sessionIds: ids, async attachSession(id) { attempts++; ids.push(id) } }
  const f = makeEngine(t, undefined, undefined, { workspaceRegistry: { list: () => [workspace] } })
  t.after(() => f.engine.dispose())
  const record = f.store.get('telegram:dm:user-1')
  f.store.upsert('telegram:dm:user-1', { ...record, cwd: workspace.path })
  f.store.saveHistory({ ...record, sessionId: 'ordinary-session', adopted: true, cwd: workspace.path })
  const emit = (id, type, turn) => f.handlers['session/event']({ id }, { type, data: { turn } })
  emit(f.dmSessionId, 'session/title', 0)
  assert.equal(attempts, 0)
  emit(f.dmSessionId, 'turn/start', 1)
  emit(f.dmSessionId, 'turn/start', 2)
  emit('ordinary-session', 'turn/start', 1)
  await waitFor(() => ids.includes(f.dmSessionId))
  assert.deepEqual(ids, [f.dmSessionId])
  assert.equal(attempts, 1)
})

test('宿主标题事件同步到频道索引，手动标题不被自动事件覆盖', async t => {
  const { engine, handlers, dmSessionId, store } = makeEngine(t)
  try {
    const emitTitle = (title, kind) => handlers['session/event']({ id: dmSessionId }, {
      type: 'session/title', data: { title, source: { kind } },
    })
    emitTitle('首条消息摘要', 'fallback')
    assert.equal(store.get('telegram:dm:user-1').title, '首条消息摘要')
    emitTitle('模型生成名称', 'provider')
    assert.equal(store.get('telegram:dm:user-1').title, '模型生成名称')
    emitTitle('手动名称', 'user')
    emitTitle('迟到自动名称', 'provider')
    assert.equal(store.get('telegram:dm:user-1').title, '手动名称')
    emitTitle('再次手动改名', 'user')
    assert.equal(store.get('telegram:dm:user-1').title, '再次手动改名')
  } finally { engine.dispose() }
})

test('无效标题事件及非 IM 会话事件不修改存量名称', async t => {
  const { engine, handlers, dmSessionId, store } = makeEngine(t)
  try {
    for (const data of [{ title: '未知来源' }, { title: '未知来源', source: { kind: 'unexpected' } }, { title: ' ', source: { kind: 'user' } }, { title: 42, source: { kind: 'user' } }]) {
      handlers['session/event']({ id: dmSessionId }, { type: 'session/title', data })
    }
    handlers['session/event']({ id: 'web-session' }, { type: 'session/title', data: { title: '网页标题', source: { kind: 'user' } } })
    assert.equal(store.get('telegram:dm:user-1').title, '测试')
  } finally { engine.dispose() }
})

test('/help 说明新旧会话行为及 /clear 别名', async t => {
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, {}, { resolvePrivateAccess: () => 'all' })
  try {
    await inbound({ chatId: 'user-1', userId: 'user-1', text: '/help', kind: 'dm', messageId: 'help-history' })
    await waitFor(() => sent.length > 0)
    assert.match(sent[0].text, /\/clear/)
    assert.match(sent[0].text, /旧会话保留在频道列表/)
  } finally { engine.dispose() }
})

test('群白名单独立于私聊全开放，拒绝者不改变活跃身份', async t => {
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, {}, { resolvePrivateAccess: () => 'all', resolveGroupAccess: () => 'approved' })
  engine.addAllowed('telegram', 'trusted')
  try {
    inbound({ chatId: 'chat-9', userId: 'trusted', text: '/help', kind: 'group', addressed: true, messageId: 'group-trusted' })
    await waitFor(() => sent.length === 1)
    inbound({ chatId: 'chat-9', userId: 'stranger', text: '/help', kind: 'group', addressed: true, messageId: 'group-stranger' })
    await waitFor(() => engine.seen.has('telegram:group-stranger'))
    assert.equal(sent.length, 1)
    assert.equal(engine.chatActors.get('telegram:group:chat-9'), 'trusted')
  } finally { engine.dispose() }
})

test('群交互提示重试前检查群策略', async t => {
  let policy = 'all'
  const { engine, sent } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => policy })
  const channel = engine.channels.get('telegram')
  const interactive = { sessionId: 'session', message: { chatId: 'chat-9', userId: 'trusted', kind: 'group', text: '' }, choices: [], valid: () => true }
  policy = 'disabled'
  try {
    const result = await engine.deliverInteraction(channel, 'chat-9', 'prompt', undefined, interactive)
    assert.equal(result.status, 'failed')
    assert.equal(sent.length, 0)
  } finally { engine.dispose() }
})

test('合并窗口结束时策略已关闭不创建或触碰会话', async t => {
  const { engine, store } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'disabled' })
  const before = structuredClone(store.get('telegram:group:chat-9'))
  const channel = engine.channels.get('telegram')
  try {
    await engine.inject(channel, { chatId: 'chat-9', kind: 'group', text: 'merged' }, [{ chatId: 'chat-9', userId: 'trusted', kind: 'group', text: 'merged' }])
    assert.deepEqual(store.get('telegram:group:chat-9'), before)
  } finally { engine.dispose() }
})

test('补发时重新检查当前群策略和原发言人', t => {
  let policy = 'all'
  const { engine, groupSessionId } = makeEngine(t, undefined, undefined, {}, { resolvePrivateAccess: () => 'all', resolveGroupAccess: () => policy })
  const entry = { channelId: 'telegram', sessionId: groupSessionId, message: { chatId: 'chat-9', userId: 'stranger', kind: 'group', text: '' } }
  try {
    assert.equal(engine.validDelivery(entry), true)
    policy = 'approved'
    assert.equal(engine.validDelivery(entry), false)
    engine.addAllowed('telegram', 'stranger')
    assert.equal(engine.validDelivery(entry), true)
    policy = 'disabled'
    assert.equal(engine.validDelivery(entry), false)
  } finally { engine.dispose() }
})

test('禁用群聊时已批准用户也不能触发命令', async t => {
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'disabled' })
  engine.addAllowed('telegram', 'trusted')
  try {
    inbound({ chatId: 'chat-9', userId: 'trusted', text: '/help', kind: 'group', addressed: true, messageId: 'group-disabled' })
    await waitFor(() => engine.seen.has('telegram:group-disabled'))
    assert.equal(sent.length, 0)
  } finally { engine.dispose() }
})

test('群聊准入=approved 时，重载导致 actor 内存缓存丢失后，审批请求仍能正常投递而不被静默拒绝', async t => {
  const { engine, handlers, groupSessionId, sent } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'approved' })
  engine.addAllowed('telegram', 'trusted')
  engine.sessionActors.clear()
  engine.chatActors.clear()
  try {
    const req = { agent: { session: { id: groupSessionId } }, toolName: 'bash' }
    const approvalPromise = handlers['approval/request'](req, async () => 'fallback')
    await waitFor(() => engine.broker.isReady(groupSessionId) || sent.length > 0)
    assert.equal(engine.broker.isReady(groupSessionId), true)
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /bash/)
    engine.broker.cancel(groupSessionId)
    await approvalPromise
  } finally { engine.dispose() }
})

test('群聊准入=approved 时，重载后群内审批卡片按钮可被白名单用户正常点击批准', async t => {
  const cards = []
  const { engine, inbound, handlers, groupSessionId, sent } = makeEngine(t, undefined, undefined, {}, {
    resolveGroupAccess: () => 'approved',
    sendChoices: async (msg, text, buttons) => {
      cards.push({ msg, text, buttons })
      return { close: async () => {} }
    },
  })
  engine.addAllowed('telegram', 'trusted')
  engine.sessionActors.clear()
  engine.chatActors.clear()
  try {
    const req = { agent: { session: { id: groupSessionId } }, toolName: 'bash' }
    const approvalPromise = handlers['approval/request'](req, async () => 'fallback')
    await waitFor(() => cards.length > 0)
    assert.equal(cards.length, 1)
    const approveBtn = cards[0].buttons[0]
    assert.match(approveBtn.label, /批准/)
    inbound({ chatId: 'chat-9', userId: 'trusted', text: '', kind: 'group', actionToken: approveBtn.token, messageId: 'click-btn-1' })
    const verdict = await approvalPromise
    assert.equal(verdict, 'allowed-once')
    assert.equal(engine.sessionActors.get(groupSessionId), 'trusted')
  } finally { engine.dispose() }
})

test('群聊准入=approved 时，重载导致 actor 内存缓存丢失后，提问请求仍能正常投递', async t => {
  const { engine, handlers, groupSessionId, sent } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'approved' })
  engine.addAllowed('telegram', 'trusted')
  engine.sessionActors.clear()
  engine.chatActors.clear()
  try {
    const questionsReq = { agent: { id: groupSessionId }, questions: [{ id: 'q1', question: '请选择', options: [{ label: '选项1' }] }] }
    const questionPromise = handlers['user-questions/request'](questionsReq, async () => ({ answers: [] }))
    await waitFor(() => engine.questions.isReady(groupSessionId) || sent.length > 0)
    assert.equal(engine.questions.isReady(groupSessionId), true)
    assert.equal(sent.length, 1)
    assert.match(sent[0].text, /请选择/)
    engine.questions.cancel(groupSessionId, new Error('cancel test'))
    await assert.rejects(questionPromise)
  } finally { engine.dispose() }
})

test('群聊准入=approved 时，若明确记录的发起人不在白名单，交互与提问均被拦截', async t => {
  const { engine, handlers, groupSessionId, sent } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'approved' })
  engine.addAllowed('telegram', 'trusted')
  engine.sessionActors.set(groupSessionId, 'unauthorized-user')
  try {
    const req = { agent: { session: { id: groupSessionId } }, toolName: 'bash' }
    const result = await handlers['approval/request'](req, async () => 'fallback')
    assert.equal(result, 'rejected')
    assert.equal(sent.length, 0)

    const questionsReq = { agent: { id: groupSessionId }, questions: [{ id: 'q1', question: '请选择', options: [{ label: '选项1' }] }] }
    await assert.rejects(
      handlers['user-questions/request'](questionsReq, async () => ({ answers: [] })),
      /交互问题未能发送到原聊天/,
    )
    assert.equal(sent.length, 0)
  } finally { engine.dispose() }
})

test('recoverQuestionActor 在 approved 模式下严格校验白名单，不误认陌生人', t => {
  const { engine, groupSessionId } = makeEngine(t, undefined, undefined, {}, { resolveGroupAccess: () => 'approved' })
  try {
    engine.deferred.list = () => [{
      id: 'msg-1',
      sessionId: groupSessionId,
      status: 'waiting',
      channelId: 'telegram',
      message: { kind: 'group', chatId: 'chat-9', userId: 'stranger', text: '' },
    }]
    const fakeSession = {
      capability: { history: true },
      events: [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { id: 'msg-1', turn: 1 } },
      ],
    }
    const resStranger = engine.recoverQuestionActor(groupSessionId, fakeSession)
    assert.equal(resStranger.actor, undefined)

    engine.addAllowed('telegram', 'stranger')
    const resAllowed = engine.recoverQuestionActor(groupSessionId, fakeSession)
    assert.equal(resAllowed.actor, 'stranger')
  } finally { engine.dispose() }
})



test('账号显式允许所有私聊用户时覆盖渠道本地白名单', async (t) => {
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, {}, {
    resolvePrivateAccess: () => 'all',
    authorizes: () => false,
  })
  try {
    inbound({ chatId: 'user-1', userId: 'stranger', text: '/help', kind: 'dm', messageId: 'private-all' })
    await waitFor(() => sent.some((item) => item.text.includes('IM 助理已连接')))
  } finally {
    engine.dispose()
  }
})

test('允许所有私聊时审批留在原聊天，不再因未写入白名单而交回网页', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t, undefined, undefined, {}, {
    resolvePrivateAccess: () => 'all',
  })
  try {
    inbound({ chatId: 'user-1', userId: 'user-1', text: '/help', kind: 'dm', messageId: 'public-help' })
    await waitFor(() => sent.some((item) => item.text.includes('IM 助理已连接')))

    let settled
    const pending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{
            type: 'tool/call',
            data: { callId: 'public-tool', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) },
          }],
        },
      },
      toolName: 'bash',
      callId: 'public-tool',
    }, async () => assert.fail('IM 会话不应交回网页'))
    pending.then((value) => { settled = value })
    await waitFor(() => sent.some((item) => item.text.includes('操作参数')))
    assert.equal(sent.some((item) => item.text.includes('网页端')), false)
    inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'public-approve' })
    await waitFor(() => settled !== undefined)
    assert.equal(settled, 'allowed-once')
  } finally {
    engine.dispose()
  }
})

test('未授权用户在命令和审批之前就被拒绝', async (t) => {
  const pending = []
  const { engine, inbound, sent } = makeEngine(t, (_channelId, msg) => {
    pending.push(msg.userId)
    return '未授权：请管理员在设置 → IM助理 中批准你的访问。'
  })
  try {
    inbound({ chatId: 'user-1', userId: 'stranger', text: '/help', kind: 'dm', messageId: '1' })
    await waitFor(() => sent.length === 1)
    assert.match(sent[0].text, /未授权/)
    assert.deepEqual(pending, ['stranger'])

    inbound({ chatId: 'user-1', userId: 'stranger', text: '批准', kind: 'dm', messageId: '2' })
    await waitFor(() => sent.length === 2)
    assert.match(sent[1].text, /未授权/)
  } finally {
    engine.dispose()
  }
})

test('缺 userId 或空白名单默认拒绝', async (t) => {
  const { engine, inbound, sent } = makeEngine(t)
  try {
    inbound({ chatId: 'user-1', text: '你好', kind: 'dm', messageId: '3' })
    await waitFor(() => sent.length === 1)
    assert.match(sent[0].text, /未授权/)
  } finally {
    engine.dispose()
  }
})

test('群聊 @ 后无需绑定', async (t) => {
  const pending = []
  const { engine, inbound, sent } = makeEngine(t, (_channelId, msg) => {
    pending.push(msg.userId)
    return '未授权'
  })
  try {
    inbound({ chatId: 'chat-9', userId: 'stranger', text: '/help', kind: 'group', addressed: true, messageId: 'g1' })
    await waitFor(() => sent.some((item) => item.text.includes('IM 助理已连接')))
    assert.deepEqual(pending, [])
  } finally {
    engine.dispose()
  }
})

async function createContractSession(root, sessionId) {
  const dshSession = await import(pathToFileURL(join(root, 'dsh-session/lib/index.js')).href)
  const sid = dshSession.SessionId(sessionId)
  if (typeof dshSession.Session?.create === 'function') return dshSession.Session.create(sid)
  const { Session } = await import(pathToFileURL(join(root, 'dsh-session-store/lib/index.js')).href)
  const { ArraySessionData, SessionDataService } = await import(pathToFileURL(join(root, 'dsh-session-data/lib/index.js')).href)
  let service
  if (typeof SessionDataService === 'function') {
    const req = createRequire(join(root, 'dsh-session-data/package.json'))
    const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href)
    service = new class extends SessionDataService {
      createData() { throw new Error('not implemented') }
      open() { throw new Error('not implemented') }
    }(new Context())
  }
  const log = dshSession.checkSessionLog(sid, dshSession.buildSessionHeader(sid), undefined, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log, service), { mode: 'create' })
}

for (const eventType of ['tool/call', 'tool/code-dispatch-start', 'tool/ptc-dispatch-start']) {
  test(`真实 Session 审批读取快照并完成 IM 回执：${eventType}`, { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async t => {
    const root = dirname(process.env.DSH_CHAT_CONTRACT_ROOT)
    const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
    engine.addAllowed('telegram', 'user-1')
    const session = await createContractSession(root, dmSessionId)
    const key = eventType === 'tool/call' ? 'callId' : 'subCallId'
    session.append(eventType, { [key]: 'real-call', rootCallId: 'root', parentCallId: 'root', name: 'bash', arguments: { command: 'npm test' } })
    session.append(eventType, { [key]: 'other-call', rootCallId: 'root', parentCallId: 'root', name: 'bash', arguments: { command: 'wrong-command' } })
    const before = session.snapshotEvents()
    try {
      const pending = handlers['approval/request']({ agent: { id: dmSessionId, session }, toolName: 'bash', callId: 'real-call' }, async () => 'browser-owned')
      await waitFor(() => sent.length > 0)
      assert.equal(sent.some(item => item.text.includes('npm test')), true)
      assert.equal(sent.some(item => item.text.includes('wrong-command')), false)
      inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'real-session-approval' })
      assert.equal(await pending, 'allowed-once')
      assert.deepEqual(session.snapshotEvents(), before)
    } finally { engine.dispose() }
  })
}

for (const eventType of ['tool/code-dispatch-start', 'tool/ptc-dispatch-start']) {
  test(`嵌套工具审批展示对应参数：${eventType}`, async t => {
    const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
    engine.addAllowed('telegram', 'user-1')
    try {
      const pending = handlers['approval/request']({
        agent: { id: dmSessionId, session: { id: dmSessionId, events: [
          { type: eventType, data: { subCallId: 'nested', name: 'bash', arguments: { command: 'npm test' } } },
          { type: eventType, data: { subCallId: 'other', name: 'bash', arguments: { command: 'wrong-command' } } },
        ] } },
        toolName: 'bash', callId: 'nested',
      }, async () => 'browser-owned')
      await waitFor(() => sent.some(item => item.text.includes('npm test')))
      assert.equal(sent.some(item => item.text.includes('wrong-command')), false)
      inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'nested-approval' })
      assert.equal(await pending, 'allowed-once')
    } finally { engine.dispose() }
  })
}

test('白名单用户可通过命令；群聊和私聊都不再交回网页', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId, groupSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  try {
    inbound({ chatId: 'user-1', userId: 'user-1', text: '/help', kind: 'dm', messageId: '4' })
    await waitFor(() => sent.some((item) => item.text.includes('IM 助理已连接')))

    let groupSettled
    const groupPending = handlers['approval/request']({
      agent: { id: groupSessionId, session: { id: groupSessionId, events: [] } },
      toolName: 'bash',
    }, async () => assert.fail('群聊审批不应交回网页'))
    groupPending.then((value) => { groupSettled = value })
    await waitFor(() => sent.some((item) => item.chatId === 'chat-9' && item.text.includes('bash')))
    assert.equal(sent.some((item) => item.text.includes('网页端')), false)
    inbound({ chatId: 'chat-9', userId: 'user-1', text: '批准', kind: 'group', addressed: true, messageId: 'group-approve' })
    await waitFor(() => groupSettled !== undefined)
    assert.equal(groupSettled, 'allowed-once')

    let dmSettled
    const dmPending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{
            type: 'tool/call',
            data: { callId: 'call-1', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) },
          }],
        },
      },
      toolName: 'bash',
      callId: 'call-1',
      reason: '需要读取当前目录',
    }, async () => assert.fail('私聊审批不应交回网页'))
    dmPending.then((value) => { dmSettled = value })
    await waitFor(() => sent.some((item) => item.chatId === 'user-1' && item.text.includes('操作参数')))

    inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: '6' })
    await waitFor(() => dmSettled !== undefined)
    assert.equal(dmSettled, 'allowed-once')
  } finally {
    engine.dispose()
  }
})

test('Discord 式私聊用频道号作 chatId 时，仍按发言人在原聊天审批', async (t) => {
  const { engine, inbound, sent, handlers, store } = makeEngine(t)
  const sessionId = 'im:telegram:dm:1700000000001:channel-9'
  store.upsert('telegram:dm:channel-9', {
    sessionId,
    channel: 'telegram',
    kind: 'dm',
    chatId: 'channel-9',
    title: 'Discord DM',
    updatedAt: '2026-08-18T00:00:00.000Z',
  })
  engine.addAllowed('telegram', 'user-1')
  try {
    inbound({ chatId: 'channel-9', userId: 'user-1', text: '/help', kind: 'dm', messageId: 'speak' })
    await waitFor(() => sent.some((item) => item.text.includes('IM 助理已连接')))
    const pending = handlers['approval/request']({
      agent: {
        id: sessionId,
        session: {
          id: sessionId,
          events: [{ type: 'tool/call', data: { callId: 'call-dm', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }],
        },
      },
      toolName: 'bash',
      callId: 'call-dm',
    }, async () => 'browser-owned')
    await waitFor(() => sent.some((item) => item.chatId === 'channel-9' && item.text.includes('操作参数')))
    assert.equal(sent.some((item) => item.text.includes('网页端')), false)
    inbound({ chatId: 'channel-9', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'yes' })
    assert.equal(await pending, 'allowed-once')
  } finally { engine.dispose() }
})

test('允许所有私聊时，未写入白名单的当前用户仍在原聊天审批', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t, undefined, undefined, {}, { resolvePrivateAccess: () => 'all' })
  try {
    inbound({ chatId: 'user-1', userId: 'user-1', text: '测试权限审批', kind: 'dm', messageId: 'open' })
    const pending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{ type: 'tool/call', data: { callId: 'call-all', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }],
        },
      },
      toolName: 'bash',
      callId: 'call-all',
    }, async () => 'browser-owned')
    await waitFor(() => sent.some((item) => item.chatId === 'user-1' && item.text.includes('操作参数')))
    assert.equal(sent.some((item) => item.text.includes('网页端')), false)
    inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'yes' })
    assert.equal(await pending, 'allowed-once')
  } finally { engine.dispose() }
})

async function flushUntil(check, spins = 40) {
  for (let i = 0; i < spins; i += 1) {
    if (check()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('flushUntil 超时')
}

test('未答复的审批不会进入下一轮，到期按取消结束', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { engine, inbound, sent, handlers, dmSessionId, ctx } = makeEngine(t)
  ctx.agents.get = () => ({ followup() { throw new Error('不应把审批期间的消息送进下一轮') } })
  engine.addAllowed('telegram', 'user-1')
  try {
    const pending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{ type: 'tool/call', data: { callId: 'wait', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) } }],
        },
      },
      toolName: 'bash',
      callId: 'wait',
    }, async () => assert.fail('超时不应交回网页'))
    await flushUntil(() => sent.some((item) => item.text.includes('分钟内未回复将取消')))
    inbound({ chatId: 'user-1', userId: 'user-1', text: 'can you repeat that in English?', kind: 'dm', messageId: 'later' })
    await flushUntil(() => sent.some((item) => item.text.includes('还有未完成的审批')))
    assert.equal(sent.some((item) => item.text.includes('消息处理失败')), false)
    t.mock.timers.tick(5 * 60 * 1000)
    assert.equal(await pending, 'cancelled')
    assert.equal(sent.some((item) => item.text.includes('审批已超时，这次未执行')), true)
    assert.equal(sent.some((item) => item.text.includes('已拒绝')), false)
  } finally {
    engine.dispose()
  }
})

test('旧版审批请求仍返回旧格式', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  try {
    const pending = handlers['approval/request']({
      session: { id: dmSessionId },
      toolName: 'legacy-tool',
    }, async () => ({ behavior: 'fallback' }))
    await waitFor(() => sent.some((item) => item.text.includes('legacy-tool')))
    inbound({ chatId: 'user-1', userId: 'user-1', text: '拒绝', kind: 'dm', messageId: 'legacy-deny' })
    assert.deepEqual(await pending, { behavior: 'reject' })
  } finally {
    engine.dispose()
  }
})

test('账号配置重载会显式取消该账号等待中的工具审批', async (t) => {
  const { engine, sent, handlers, dmSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  try {
    const pending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{
            type: 'tool/call',
            data: { callId: 'reload-tool', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) },
          }],
        },
      },
      toolName: 'bash',
      callId: 'reload-tool',
    }, async () => 'browser-owned')
    await waitFor(() => sent.some((item) => item.text.includes('操作参数')))

    await engine.reloadChannel('telegram')
    assert.equal(await pending, 'cancelled')
  } finally {
    engine.dispose()
  }
})

test('账号配置重载会显式取消该账号等待中的结构化问题', async (t) => {
  const { engine, sent, handlers, dmSessionId } = makeEngine(t)
  try {
    const pending = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'reload-question', question: '配置更新前的问题' }],
    }, async () => assert.fail('账号配置更新不应把旧问题转交网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('配置更新前的问题')))

    await engine.reloadChannel('telegram')
    await assert.rejects(pending, /账号配置已更新/)
  } finally {
    engine.dispose()
  }
})

test('审批参数读不到时仍在聊天里收决定，不再交回网页', async (t) => {
  const missing = makeEngine(t)
  missing.engine.addAllowed('telegram', 'user-1')
  try {
    let settled
    const pending = missing.handlers['approval/request']({
      agent: { id: missing.dmSessionId, session: { id: missing.dmSessionId, events: [] } },
      toolName: 'bash',
      callId: 'missing-call',
    }, async () => assert.fail('IM 会话不应交回网页'))
    pending.then((value) => { settled = value })
    await waitFor(() => missing.sent.some((item) => item.text.includes('参数暂时无法读取')))
    missing.inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'missing-approve' })
    await waitFor(() => settled !== undefined)
    assert.equal(settled, 'allowed-once')
  } finally {
    missing.engine.dispose()
  }
})

test('审批提示发送失败时按拒绝处理，不再交回网页', async (t) => {
  const failed = makeEngine(t, undefined, async (_chatId, text, sent) => {
    sent.push({ chatId: 'user-1', text })
    if (text.includes('DeepSeek Harness 需要你的审批')) throw new Error('offline')
  })
  failed.engine.addAllowed('telegram', 'user-1')
  try {
    const outcome = await failed.handlers['approval/request']({
      agent: {
        id: failed.dmSessionId,
        session: {
          id: failed.dmSessionId,
          events: [{
            type: 'tool/call',
            data: { callId: 'call-offline', name: 'bash', arguments: '{}' },
          }],
        },
      },
      toolName: 'bash',
      callId: 'call-offline',
    }, async () => assert.fail('IM 会话不应交回网页'))
    assert.equal(outcome, 'rejected')
    assert.equal(failed.sent.filter((item) => item.text.includes('DeepSeek Harness 需要你的审批')).length, 2)
  } finally {
    failed.engine.dispose()
  }
})

test('结构化问题提示发送失败时直接报错，不再交回网页', async (t) => {
  const sent = []
  const { engine, handlers, dmSessionId } = makeEngine(t, undefined, async (_chatId, text) => {
    sent.push(text)
    if (text.includes('需要你补充信息')) throw new Error('offline')
  })
  try {
    await assert.rejects(handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'answer', question: '请选择' }],
    }, async () => assert.fail('IM 会话不应交回网页')), /未能发送到原聊天/)
    assert.equal(sent.filter((text) => text.includes('需要你补充信息')).length, 2)
  } finally {
    engine.dispose()
  }
})

test('问题提示第一次发送失败后重试成功，仍在聊天里收集答案', async (t) => {
  let attempts = 0
  const { engine, inbound, handlers, dmSessionId } = makeEngine(t, undefined, async (_chatId, text) => {
    if (!text.includes('需要你补充信息')) return
    attempts += 1
    if (attempts === 1) throw new Error('prepare failed')
  })
  engine.addAllowed('telegram', 'user-1')
  try {
    const pending = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'go', question: '是否继续？', options: [{ label: '继续' }, { label: '停止' }] }],
    }, async () => assert.fail('重试成功后不应交给网页端'))
    await waitFor(() => attempts === 2)
    inbound({ chatId: 'user-1', userId: 'user-1', text: '1', kind: 'dm', messageId: 'answer-1' })
    assert.deepEqual(await pending, { answers: [{ id: 'go', selected: ['继续'] }] })
  } finally {
    engine.dispose()
  }
})

test('旧版 service 将 IM 问题转到聊天，且 provider 重注册后网页处理仍生效', async (t) => {
  const fallback = { answers: [{ id: 'web', selected: [], custom: 'browser' }] }
  const originalRequests = []
  let provider = {
    async ask(request) {
      originalRequests.push(request)
      return fallback
    },
  }
  const service = {
    async ask(request) {
      return provider.ask(request)
    },
  }
  const setup = makeEngine(t, undefined, undefined, {
    userQuestions: service,
  })
  setup.engine.addAllowed('telegram', 'user-1')
  try {
    const pending = service.ask({
      agent: { id: setup.dmSessionId, session: { id: setup.dmSessionId, events: [] } },
      questions: [{
        id: 'permission',
        question: '你想测试哪个权限能力？',
        multiSelect: true,
        options: [{ label: '1. 只读探索' }, { label: '2. 联网查询' }, { label: '3. 文件写入测试' }],
      }],
    })
    await waitFor(() => setup.sent.some((item) => item.text.includes('文件写入测试')))
    setup.inbound({
      chatId: 'user-1',
      userId: 'user-1',
      text: '3',
      kind: 'dm',
      messageId: 'legacy-provider-answer',
    })
    assert.deepEqual(await pending, {
      answers: [{ id: 'permission', selected: ['3. 文件写入测试'] }],
    })
    assert.deepEqual(originalRequests, [])

    const browserRequest = {
      agent: { id: 'session-browser', session: { id: 'session-browser', events: [] } },
      questions: [{ id: 'web', question: '网页问题' }],
    }
    assert.deepEqual(await service.ask(browserRequest), fallback)
    assert.deepEqual(originalRequests, [browserRequest])

    const replacement = { answers: [{ id: 'web', selected: [], custom: 'replacement' }] }
    provider = { async ask() { return replacement } }
    assert.deepEqual(await service.ask(browserRequest), replacement)
  } finally {
    setup.engine.dispose()
  }
})

test('userQuestions service 延迟注册时仍会被接管并在销毁时还原', (t) => {
  const setup = makeEngine(t)
  const service = { async ask() { return { answers: [] } } }
  const originalAsk = service.ask
  try {
    setup.handlers['internal/service']('userQuestions', service)
    assert.notEqual(service.ask, originalAsk)
  } finally {
    setup.engine.dispose()
  }
  assert.equal(service.ask, originalAsk)
})

test('结构化问题按顺序在 IM 中回答，且问题优先于审批关键词', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  try {
    const questionPending = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [
        {
          id: 'continue',
          question: '是否继续？',
          options: [{ label: 'yes' }, { label: 'no' }],
        },
        {
          id: 'deliverables',
          question: '选择交付物',
          multiSelect: true,
          options: [{ label: '测试' }, { label: '文档' }],
        },
      ],
    }, async () => assert.fail('IM 会话不应委托给网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('是否继续')))

    let approvalSettled
    const approvalPending = handlers['approval/request']({
      agent: {
        id: dmSessionId,
        session: {
          id: dmSessionId,
          events: [{
            type: 'tool/call',
            data: { callId: 'call-2', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) },
          }],
        },
      },
      toolName: 'bash',
      callId: 'call-2',
    }, async () => 'browser-owned')
    approvalPending.then((value) => { approvalSettled = value })
    await sleep(30)
    assert.equal(sent.some((item) => item.text.includes('npm test')), false)

    inbound({ chatId: 'user-1', userId: 'user-1', text: 'yes', kind: 'dm', messageId: 'question-1' })
    await waitFor(() => sent.some((item) => item.text.includes('选择交付物')))
    assert.equal(approvalSettled, undefined)

    inbound({ chatId: 'user-1', userId: 'user-1', text: '1，文档，发布说明', kind: 'dm', messageId: 'question-2' })
    assert.deepEqual(await questionPending, {
      answers: [
        { id: 'continue', selected: ['yes'] },
        { id: 'deliverables', selected: ['测试', '文档'], custom: '发布说明' },
      ],
    })

    await waitFor(() => sent.some((item) => item.text.includes('npm test')))
    inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'approval-after-question' })
    assert.equal(await approvalPending, 'allowed-once')
  } finally {
    engine.dispose()
  }
})

test('同会话并发审批按 FIFO 展示并分别解析决定', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  const request = (callId, command) => ({
    agent: {
      id: dmSessionId,
      session: {
        id: dmSessionId,
        events: [{ type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } }],
      },
    },
    toolName: 'bash',
    callId,
  })
  try {
    const first = handlers['approval/request'](request('call-first', 'first-command'), async () => 'first-browser')
    await waitFor(() => sent.some((item) => item.text.includes('first-command')))
    const second = handlers['approval/request'](request('call-second', 'second-command'), async () => 'second-browser')
    await sleep(30)
    assert.equal(sent.some((item) => item.text.includes('second-command')), false)

    inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'approve-first' })
    assert.equal(await first, 'allowed-once')
    await waitFor(() => sent.some((item) => item.text.includes('second-command')))
    inbound({ chatId: 'user-1', userId: 'user-1', text: '拒绝', kind: 'dm', messageId: 'reject-second' })
    assert.equal(await second, 'rejected')
  } finally {
    engine.dispose()
  }
})

test('并发第二个审批发送失败不会取消第一个审批', async (t) => {
  const setup = makeEngine(t, undefined, async (chatId, text, sent) => {
    sent.push({ chatId, text })
    if (text.includes('second-command')) throw new Error('offline')
  })
  setup.engine.addAllowed('telegram', 'user-1')
  const request = (callId, command) => ({
    agent: {
      id: setup.dmSessionId,
      session: {
        id: setup.dmSessionId,
        events: [{ type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } }],
      },
    },
    toolName: 'bash',
    callId,
  })
  try {
    const first = setup.handlers['approval/request'](request('call-first', 'first-command'), async () => assert.fail('IM 会话不应交回网页'))
    await waitFor(() => setup.sent.some((item) => item.text.includes('first-command')))
    const second = setup.handlers['approval/request'](request('call-second', 'second-command'), async () => assert.fail('IM 会话不应交回网页'))

    setup.inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'approve-before-failure' })
    assert.equal(await first, 'allowed-once')
    assert.equal(await second, 'rejected')
  } finally {
    setup.engine.dispose()
  }
})

test('同会话并发问题按 FIFO 展示，不静默转交网页端', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  try {
    let fallbackCalls = 0
    const first = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'first', question: '第一个问题' }],
    }, async () => { fallbackCalls += 1; return { answers: [] } })
    await waitFor(() => sent.some((item) => item.text.includes('第一个问题')))
    const second = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'second', question: '第二个问题' }],
    }, async () => { fallbackCalls += 1; return { answers: [] } })
    await sleep(30)
    assert.equal(sent.some((item) => item.text.includes('第二个问题')), false)

    inbound({ chatId: 'user-1', userId: 'user-1', text: '答案一', kind: 'dm', messageId: 'answer-first' })
    assert.deepEqual(await first, { answers: [{ id: 'first', selected: [], custom: '答案一' }] })
    await waitFor(() => sent.some((item) => item.text.includes('第二个问题')))
    inbound({ chatId: 'user-1', userId: 'user-1', text: '答案二', kind: 'dm', messageId: 'answer-second' })
    assert.deepEqual(await second, { answers: [{ id: 'second', selected: [], custom: '答案二' }] })
    assert.equal(fallbackCalls, 0)
  } finally {
    engine.dispose()
  }
})

test('排队中的问题收到取消信号会立即退出且不影响当前问题', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  const controller = new AbortController()
  engine.addAllowed('telegram', 'user-1')
  try {
    const first = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'first', question: '当前问题' }],
    }, async () => assert.fail('当前问题不应转交网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('当前问题')))
    const queued = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'queued', question: '已取消问题' }],
      signal: controller.signal,
    }, async () => assert.fail('已取消问题不应转交网页端'))

    controller.abort(new Error('queued stopped'))
    await assert.rejects(Promise.race([
      queued,
      sleep(200).then(() => { throw new Error('queued abort timeout') }),
    ]), /queued stopped/)
    inbound({ chatId: 'user-1', userId: 'user-1', text: '继续', kind: 'dm', messageId: 'answer-current' })
    assert.deepEqual(await first, { answers: [{ id: 'first', selected: [], custom: '继续' }] })
    await sleep(30)
    assert.equal(sent.some((item) => item.text.includes('已取消问题')), false)
  } finally {
    engine.dispose()
  }
})

test('群聊问题缺少发起者时仍发到原聊天，不转交网页端', async (t) => {
  const { engine, inbound, sent, handlers, groupSessionId } = makeEngine(t)
  try {
    const pending = handlers['user-questions/request']({
      agent: { id: groupSessionId, session: { id: groupSessionId, events: [] } },
      questions: [{ id: 'group', question: '群聊问题' }],
    }, async () => assert.fail('已连接的群聊问题不应转交网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('群聊问题')))
    inbound({ chatId: 'chat-9', userId: 'user-1', text: '我来回答', kind: 'group', addressed: true, messageId: 'group-answer' })
    assert.deepEqual(await pending, { answers: [{ id: 'group', selected: [], custom: '我来回答' }] })
  } finally {
    engine.dispose()
  }
})

test('群聊问题只接受冻结的任务发起者回答', async (t) => {
  const { engine, inbound, sent, handlers, groupSessionId } = makeEngine(t)
  try {
    inbound({ chatId: 'chat-9', userId: 'user-1', text: '启动任务!!', kind: 'group', addressed: true, messageId: 'group-start' })
    await sleep(30)
    const pending = handlers['user-questions/request']({
      agent: { id: groupSessionId, session: { id: groupSessionId, events: [] } },
      questions: [{ id: 'group', question: '谁来回答？' }],
    }, async () => assert.fail('有发起者的群聊问题不应转交网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('谁来回答')))

    inbound({ chatId: 'chat-9', userId: 'user-2', text: '冒名回答', kind: 'group', addressed: true, messageId: 'wrong-actor' })
    await waitFor(() => sent.some((item) => item.text.includes('只有发起当前任务的用户')))
    inbound({ chatId: 'chat-9', userId: 'user-1', text: '本人回答', kind: 'group', addressed: true, messageId: 'right-actor' })
    assert.deepEqual(await pending, { answers: [{ id: 'group', selected: [], custom: '本人回答' }] })
  } finally {
    engine.dispose()
  }
})

test('英文全局语言下，非发起者回答问题会收到英文提示', async (t) => {
  const services = { settings: { describe: () => [{ ns: 'locale', value: { preference: 'en' } }] } }
  const { engine, inbound, sent, handlers, groupSessionId } = makeEngine(t, undefined, undefined, services)
  const pending = handlers['user-questions/request']
  try {
    inbound({ chatId: 'chat-9', userId: 'user-1', text: '启动任务!!', kind: 'group', addressed: true, messageId: 'group-start-en' })
    await sleep(30)
    const waiting = handlers['user-questions/request']({
      agent: { id: groupSessionId, session: { id: groupSessionId, events: [] } },
      questions: [{ id: 'group', question: '谁来回答？' }],
    }, async () => assert.fail('有发起者的群聊问题不应转交网页端'))
    waiting.catch(() => undefined)
    await waitFor(() => sent.some((item) => item.text.includes('谁来回答')))
    inbound({ chatId: 'chat-9', userId: 'user-2', text: '冒名回答', kind: 'group', addressed: true, messageId: 'wrong-actor-en' })
    await waitFor(() => sent.some((item) => /Only the person who started this task/.test(item.text)))
    assert.equal(sent.some((item) => item.text.includes('只有发起当前任务的用户')), false)
  } finally {
    engine.dispose()
  }
  assert.equal(typeof pending, 'function')
})

test('待回答时禁止切换会话，取消信号会结束问题等待', async (t) => {
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t)
  const controller = new AbortController()
  engine.addAllowed('telegram', 'user-1')
  try {
    const pending = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'answer', question: '等待回答' }],
      signal: controller.signal,
    }, async () => assert.fail('IM 会话不应委托给网页端'))
    await waitFor(() => sent.some((item) => item.text.includes('等待回答')))

    inbound({ chatId: 'user-1', userId: 'user-1', text: '/new', kind: 'dm', messageId: 'new-while-pending' })
    await waitFor(() => sent.some((item) => item.text.includes('请先完成当前问题')))
    controller.abort(new Error('turn stopped'))
    await assert.rejects(pending, /turn stopped/)
  } finally {
    engine.dispose()
  }
})

test('已取消的当前交互不会再向 IM 发送过期提示', async (t) => {
  const { engine, sent, handlers, dmSessionId } = makeEngine(t)
  const controller = new AbortController()
  controller.abort(new Error('already stopped'))
  try {
    const approval = await handlers['approval/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      toolName: 'bash',
      callId: 'call-never-presented',
      signal: controller.signal,
    }, async () => 'unavailable')
    assert.equal(approval, 'cancelled')

    const question = handlers['user-questions/request']({
      agent: { id: dmSessionId, session: { id: dmSessionId, events: [] } },
      questions: [{ id: 'answer', question: '不应显示' }],
      signal: controller.signal,
    }, async () => assert.fail('已归属 IM 的取消问题不应委托'))
    await assert.rejects(question, /already stopped/)
    assert.deepEqual(sent, [])
  } finally {
    engine.dispose()
  }
})

test('审批提示发送途中取消会立即返回，并在发送结束后标记提示失效', async (t) => {
  let releasePrompt
  let markStarted
  const promptGate = new Promise((resolve) => { releasePrompt = resolve })
  const promptStarted = new Promise((resolve) => { markStarted = resolve })
  const setup = makeEngine(t, undefined, async (chatId, text, sent) => {
    sent.push({ chatId, text })
    if (text.includes('DeepSeek Harness 需要你的审批')) {
      markStarted()
      await promptGate
    }
  })
  setup.engine.addAllowed('telegram', 'user-1')
  const controller = new AbortController()
  try {
    const pending = setup.handlers['approval/request']({
      agent: {
        id: setup.dmSessionId,
        session: {
          id: setup.dmSessionId,
          events: [{ type: 'tool/call', data: { callId: 'abort-send', name: 'bash', arguments: '{}' } }],
        },
      },
      toolName: 'bash',
      callId: 'abort-send',
      signal: controller.signal,
    }, async () => 'browser-owned')
    await promptStarted
    controller.abort(new Error('approval stopped'))
    assert.equal(await Promise.race([
      pending,
      sleep(200).then(() => 'abort timeout'),
    ]), 'cancelled')

    releasePrompt()
    await waitFor(() => setup.sent.some((item) => item.text.includes('该审批已取消')))
  } finally {
    releasePrompt()
    setup.engine.dispose()
  }
})

test('问题提示发送途中取消会立即拒绝，并在发送结束后标记提示失效', async (t) => {
  let releasePrompt
  let markStarted
  const promptGate = new Promise((resolve) => { releasePrompt = resolve })
  const promptStarted = new Promise((resolve) => { markStarted = resolve })
  const setup = makeEngine(t, undefined, async (chatId, text, sent) => {
    sent.push({ chatId, text })
    if (text.includes('发送中的问题')) {
      markStarted()
      await promptGate
    }
  })
  const controller = new AbortController()
  try {
    const pending = setup.handlers['user-questions/request']({
      agent: { id: setup.dmSessionId, session: { id: setup.dmSessionId, events: [] } },
      questions: [{ id: 'abort-send', question: '发送中的问题' }],
      signal: controller.signal,
    }, async () => assert.fail('取消的问题不应转交网页端'))
    await promptStarted
    const rejected = assert.rejects(Promise.race([
      pending,
      sleep(200).then(() => { throw new Error('abort timeout') }),
    ]), /question stopped/)
    controller.abort(new Error('question stopped'))
    await rejected

    releasePrompt()
    await waitFor(() => setup.sent.some((item) => item.text.includes('该问题已取消')))
  } finally {
    releasePrompt()
    setup.engine.dispose()
  }
})

test('删除渠道授权后旧用户立即失去私聊访问权', async (t) => {
  const { engine, inbound, sent } = makeEngine(t)
  engine.addAllowed('telegram', 'user-1')
  engine.clearAllowed('telegram')
  try {
    inbound({ chatId: 'user-1', userId: 'user-1', text: '/help', kind: 'dm', messageId: 'revoked-1' })
    await waitFor(() => sent.length === 1)
    assert.match(sent[0].text, /未授权/)
  } finally {
    engine.dispose()
  }
})


test('命令关闭不影响准入、普通消息和白名单工具审批', async t => {
  const policy = { dm: { enabled: false, users: [] }, group: { enabled: true, users: [] } }
  const { engine, inbound, sent, handlers, dmSessionId } = makeEngine(t, undefined, undefined, {}, { resolveCommandPermissions: () => policy })
  engine.addAllowed('telegram', 'user-1')
  try {
    inbound({ chatId: 'user-1', userId: 'stranger', kind: 'dm', text: '/help', messageId: 'policy-deny-access' })
    await waitFor(() => sent.some(item => item.text.includes('未授权')))
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/help', messageId: 'policy-deny-command' })
    await waitFor(() => sent.some(item => item.text.includes('未开启命令权限')))
    const before = sent.length
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '正常消息!!', messageId: 'policy-chat' })
    await sleep(50)
    assert.equal(sent.length, before, '普通消息不应被命令权限拦截')
    policy.dm.enabled = true
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/help', messageId: 'policy-override' })
    await waitFor(() => sent.some(item => item.text.includes('IM 助理已连接')))
    policy.dm.enabled = false
    const request = handlers['approval/request']({ session: { id: dmSessionId }, toolName: 'read_file', reason: 'test' }, () => Promise.resolve('fallback'))
    await waitFor(() => engine.broker.has(dmSessionId))
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '批准', messageId: 'policy-approval' })
    assert.deepEqual(await request, { behavior: 'allow' })
  } finally { engine.dispose() }
})

test('workspace → 普通消息回传 → new → 再回传使用同一创建和绑定链路', async t => {
  const services = {
    workspaceController: { async *follow() { yield { value: { items: [{ workspaceId: 'chosen', path: 'D:/chosen', sessionIds: [] }], archivedSessionIds: [] } } } },
    workspaceRegistry: { list: () => [{ path: 'D:/chosen', async attachSession() {} }] },
    sessionController: { async list() { return { items: [] } } },
  }
  const f = makeEngine(t, undefined, undefined, services)
  const created = []
  f.ctx.permissionPresets = { set() {} }
  f.ctx.agents.create = async opts => {
    created.push(opts)
    return { agent: { session: { append() {} }, followup() {
      void f.handlers['session/event']({ id: opts.sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '新会话回传 ' + opts.sessionId }] } } })
    } }, async dispose() {} }
  }
  f.engine.addAllowed('telegram', 'user-1')
  let seq = 0
  const send = text => f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text, messageId: 'unified-' + seq++ })
  try {
    send('/workspace chosen')
    await waitFor(() => f.sent.some(item => item.text.includes('开启新会话')))
    send('你好')
    await waitFor(() => f.sent.filter(item => item.text.startsWith('新会话回传')).length === 1)
    send('/new')
    await waitFor(() => f.sent.some(item => item.text.includes('已开启新会话')))
    send('继续')
    await waitFor(() => f.sent.filter(item => item.text.startsWith('新会话回传')).length === 2)
    assert.equal(created.length, 2)
    assert.notEqual(created[0].sessionId, created[1].sessionId)
    assert.ok(created.every(opts => opts.meta.cwd === 'D:/chosen' && opts.agentOptions.model === 'm'))
    // /new 自动解除旧会话登记（切换即解绑）：仅新会话保留推送登记。
    assert.ok(f.store.list().find(row => row.sessionId === created[0].sessionId)?.detached)
    assert.ok(f.store.list().some(row => row.sessionId === created[1].sessionId))
  } finally { f.engine.dispose() }
})

test('英文准入和输入合并提示不执行命令，并保留重试命令名', async t => {
  let executions = 0
  const services = { settings: { get: () => ({ preference: 'en' }) }, commands: { execute: () => { executions++ } } }
  const { engine, inbound, sent } = makeEngine(t, undefined, undefined, services)
  try {
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/models', messageId: 'english-denied' })
    await waitFor(() => sent.some(item => item.text.includes('pending approval')))
    engine.addAllowed('telegram', 'user-1')
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: 'pending..', messageId: 'english-pending' })
    await waitFor(() => engine.merger.has('telegram:dm:user-1'))
    inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/models', messageId: 'english-merge' })
    await waitFor(() => sent.some(item => item.text.includes('This command has not run. Send /models again')))
    assert.equal(executions, 0)
  } finally { engine.dispose() }
})

for (const mode of ['success', 'file-failure', 'partial-text']) test(`消息状态与真实引擎入口、文件投递结果关联：${mode}`, async t => {
  const f = makeEngine(t, undefined, undefined, {
    workspaceFiles: { readAll: async () => ({ data: 'eA==', offset: 0, eof: true }) },
  })
  const statuses = [], originals = []
  const channel = f.engine.channels.get('telegram')
  channel.addStatusReaction = async (message, state) => { statuses.push(state); originals.push(message.messageId); return state }
  channel.removeStatusReaction = async () => {}
  channel.sendFile = async () => { if (mode === 'file-failure') throw new Error('upload rejected') }
  if (mode === 'partial-text') {
    channel.maxMessageLength = 4
    let sends = 0
    channel.send = async () => { if (++sends > 1) throw new Error('second chunk failed') }
  }
  let message
  f.engine.ctx.agents.get = () => ({ followup: input => { message = input } })
  f.engine.addAllowed('telegram', 'user-1')
  try {
    f.inbound({ chatId: 'user-1', userId: 'user-1', text: 'make report!!', messageId: 'source-one' })
    await waitFor(() => Boolean(message))
    const events = [], session = { id: f.dmSessionId, header: { cwd: 'D:\\workspace' }, snapshotEvents: () => events }
    const emit = (type, data, surfaceOp) => {
      const event = { seq: events.length, type, data, surfaceOp }; events.push(event)
      f.handlers['session/event'](session, event)
    }
    emit('turn/start', { turn: 1 })
    f.handlers['agent/inbox/claimed']({ agent: { session }, message, turn: 1 })
    emit('user/message', message, 'append')
    emit('deliverables/presented', { turn: 1, files: [{ path: 'report.pdf' }] })
    emit('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'report complete' }] } }, 'append')
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await waitFor(() => statuses.includes(mode === 'success' ? 'success' : 'error'))
    assert.ok(originals.every(id => id === 'source-one'))
    assert.equal(statuses.includes('success'), mode === 'success')
  } finally { f.engine.dispose() }
})

test('状态接口卡住不阻塞正常输入，未准入消息不触发状态请求', async t => {
  const f = makeEngine(t)
  let input, statusCalls = 0
  f.engine.ctx.agents.get = () => ({ followup: message => { input = message } })
  const channel = f.engine.channels.get('telegram')
  let release
  channel.addStatusReaction = async () => { statusCalls++; return new Promise(resolve => { release = resolve }) }
  try {
    f.inbound({ chatId: 'user-1', userId: 'user-1', text: 'hi!!', messageId: 'denied' })
    await waitFor(() => f.sent.length > 0)
    assert.equal(statusCalls, 0)
    f.engine.addAllowed('telegram', 'user-1')
    f.inbound({ chatId: 'user-1', userId: 'user-1', text: 'hi!!', messageId: 'allowed' })
    await waitFor(() => input && statusCalls === 1)
    assert.equal(input.content[0].text, 'hi')
  } finally { f.engine.dispose(); release?.(undefined); channel.addStatusReaction = async () => undefined }
})

test('export 先检查私聊准入与命令权限，放行后只导出当前绑定', async t => {
  let requests = 0
  const files = []
  const policy = { dm: { enabled: false, users: [] }, group: { enabled: false, users: [] } }
  const services = { connection: { createSharedFetchHandler: () => ({ fetch: async request => {
    requests++
    assert.equal(new URL(request.url).searchParams.get('sessionId'), f.dmSessionId)
    return new Response(new Uint8Array([80, 75]), { headers: { 'content-type': 'application/zip' } })
  } }) } }
  const f = makeEngine(t, undefined, undefined, services, { resolveCommandPermissions: () => policy })
  t.after(() => f.engine.dispose())
  f.engine.channels.get('telegram').sendFile = async (chatId, file) => { files.push({ chatId, file }) }
  f.engine.addAllowed('telegram', 'user-1')
  await f.inbound({ chatId: 'user-1', userId: 'stranger', kind: 'dm', text: '/export', messageId: 'export-denied' })
  await waitFor(() => f.sent.some(item => item.text.includes('未授权')))
  await f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/export', messageId: 'export-disabled' })
  await waitFor(() => f.sent.some(item => item.text.includes('未开启命令权限')))
  assert.equal(requests, 0); assert.equal(files.length, 0)
  policy.dm.enabled = true
  await f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '/export', messageId: 'export-allowed' })
  await waitFor(() => f.sent.some(item => item.text.includes('ZIP 文件已发送')))
  assert.equal(requests, 1); assert.equal(files.length, 1); assert.equal(files[0].chatId, 'user-1')
})

test('菜单序号执行仍复用命令权限，旧菜单不能重复执行', async t => {
  const policy = { dm: { enabled: true, users: [] }, group: { enabled: true, users: [] } }
  const f = makeEngine(t, undefined, undefined, {}, { resolveCommandPermissions: () => policy })
  t.after(() => f.engine.dispose()); f.engine.addAllowed('telegram', 'user-1')
  const send = (text, id) => f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text, messageId: id })
  await send('/menu', 'open-menu'); await waitFor(() => f.sent.some(item => item.text.includes('助手操作菜单')))
  policy.dm.enabled = false
  await send('1', 'choose-menu'); await waitFor(() => f.sent.some(item => item.text.includes('未开启命令权限')))
  assert.equal(f.store.get('telegram:dm:user-1').sessionId, f.dmSessionId)
})

test('审批按钮重验操作者且不可批准下一次请求，命令关闭不影响审批', async t => {
  const f = makeEngine(t, undefined, undefined, {}, { resolveCommandPermissions: () => ({ dm: { enabled: false, users: [] }, group: { enabled: false, users: [] } }) })
  t.after(() => f.engine.dispose()); f.engine.addAllowed('telegram', 'user-1'); f.engine.addAllowed('telegram', 'other')
  const buttons = []
  f.engine.channels.get('telegram').sendChoices = async (message, __, choices) => {
    if (buttons.length === 1) assert.equal(message.messageId, 'approval-answer')
    buttons.push(choices)
  }
  const req = { session: { id: f.dmSessionId }, toolName: 'read' }
  const first = f.handlers['approval/request'](req, async () => 'fallback')
  await waitFor(() => f.engine.broker.isReady(f.dmSessionId))
  const token = buttons[0][0].token
  await f.inbound({ chatId: 'user-1', userId: 'other', text: '', kind: 'dm', actionToken: token })
  assert.equal(f.engine.broker.isReady(f.dmSessionId), true)
  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '', kind: 'dm', actionToken: token, messageId: 'approval-answer' })
  assert.deepEqual(await first, { behavior: 'allow' })
  const second = f.handlers['approval/request'](req, async () => 'fallback')
  await waitFor(() => buttons.length === 2 && f.engine.broker.isReady(f.dmSessionId))
  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '', kind: 'dm', actionToken: token })
  assert.equal(f.engine.broker.isReady(f.dmSessionId), true)
  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '', kind: 'dm', actionToken: buttons[1][1].token })
  assert.deepEqual(await second, { behavior: 'reject' })
})

test('多选问答按钮切换选项后显式提交，返回同一 Host 答案结构', async t => {
  const f = makeEngine(t)
  t.after(() => f.engine.dispose()); f.engine.addAllowed('telegram', 'user-1')
  const cards = []
  f.engine.channels.get('telegram').sendChoices = async (message, __, buttons) => {
    if (cards.length) assert.equal(message.messageId, `click-${cards.length}`)
    cards.push(buttons)
  }
  const work = f.handlers['user-questions/request']({ agent: { id: f.dmSessionId }, questions: [{ id: 'q', question: '选择', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] }, async () => ({ answers: [] }))
  await waitFor(() => f.engine.questions.isReady(f.dmSessionId))
  const click = token => f.inbound({ chatId: 'user-1', userId: 'user-1', kind: 'dm', text: '', actionToken: token, messageId: `click-${cards.length}` })
  await click(cards.at(-1)[0].token); await waitFor(() => cards.length === 2)
  await click(cards.at(-1)[1].token); await waitFor(() => cards.length === 3)
  assert.equal(f.engine.questions.has(f.dmSessionId), true)
  await click(cards.at(-1).at(-1).token)
  assert.deepEqual(await work, { answers: [{ id: 'q', selected: ['A', 'B'] }] })
})

test('审批提示优先使用宿主本地化 displayReason 并置于工具与参数之前，无 displayReason 时回退 reason', async (t) => {
  for (const [locale, expectedHeader, expectedReason, expectedTool, expectedArgs] of [
    ['zh', '原因：允许本次操作使用 danger-full-access 权限：读取本机配置', '允许本次操作使用 danger-full-access 权限：读取本机配置', '工具：bash', '操作参数：'],
    ['en', 'Reason: Allow this operation with danger-full-access permissions: read config', 'Allow this operation with danger-full-access permissions: read config', 'Tool: bash', 'Arguments:'],
  ]) {
    const f = makeEngine(t, undefined, undefined, {
      settings: { get: (ns) => (ns === 'locale' ? { preference: locale } : undefined) },
    })
    t.after(() => f.engine.dispose())
    f.engine.addAllowed('telegram', 'user-1')
    const pending = f.handlers['approval/request']({
      agent: {
        id: f.dmSessionId,
        session: {
          id: f.dmSessionId,
          events: [{ type: 'tool/call', data: { callId: `call-${locale}`, name: 'bash', arguments: { command: 'pwd' } } }],
        },
      },
      toolName: 'bash',
      callId: `call-${locale}`,
      reason: 'escalate sandbox to danger-full-access: read config',
      displayReason: {
        en: 'Allow this operation with danger-full-access permissions: read config',
        zh: '允许本次操作使用 danger-full-access 权限：读取本机配置',
      },
    }, async () => assert.fail('IM 会话不应交回网页'))
    await waitFor(() => f.sent.some((item) => item.text.includes(expectedTool)))
    const text = f.sent.at(-1).text
    assert.equal(text.includes(expectedReason), true, `${locale} 应优先展示 displayReason`)
    assert.equal(text.includes('escalate sandbox'), false, `${locale} 不应展示原始英文审计 reason`)
    assert.ok(text.indexOf(expectedHeader) >= 0)
    assert.ok(text.indexOf(expectedHeader) < text.indexOf(expectedTool), `${locale} 原因应排在工具之前`)
    assert.ok(text.indexOf(expectedTool) < text.indexOf(expectedArgs), `${locale} 工具应排在参数之前`)
    f.inbound({ chatId: 'user-1', userId: 'user-1', text: locale === 'en' ? 'allow' : '批准', kind: 'dm', messageId: `ok-${locale}` })
    assert.equal(await pending, 'allowed-once')
  }

  // 对照：未提供 displayReason 时回退 req.reason，并同样置前
  const fallback = makeEngine(t)
  t.after(() => fallback.engine.dispose())
  fallback.engine.addAllowed('telegram', 'user-1')
  const pendingFallback = fallback.handlers['approval/request']({
    agent: {
      id: fallback.dmSessionId,
      session: {
        id: fallback.dmSessionId,
        events: [{ type: 'tool/call', data: { callId: 'call-fb', name: 'bash', arguments: { command: 'ls' } } }],
      },
    },
    toolName: 'bash',
    callId: 'call-fb',
    reason: 'custom hook reason',
  }, async () => assert.fail('IM 会话不应交回网页'))
  await waitFor(() => fallback.sent.some((item) => item.text.includes('工具：bash')))
  const fbText = fallback.sent.at(-1).text
  assert.ok(fbText.indexOf('原因：custom hook reason') >= 0)
  assert.ok(fbText.indexOf('原因：custom hook reason') < fbText.indexOf('工具：bash'))
  fallback.inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'ok-fb' })
  assert.equal(await pendingFallback, 'allowed-once')
})

test('审批参数做关键字段紧凑摘要、保留完整路径且超长截断不丢失交互按钮', async (t) => {
  // 1. Windows 路径无双反斜杠转义噪音，且保留完整目录路径
  const f = makeEngine(t)
  t.after(() => f.engine.dispose())
  f.engine.addAllowed('telegram', 'user-1')
  const pathPending = f.handlers['approval/request']({
    agent: {
      id: f.dmSessionId,
      session: {
        id: f.dmSessionId,
        events: [{
          type: 'tool/call',
          data: {
            callId: 'call-path',
            name: 'read_file',
            arguments: {
              file_path: 'D:\\Repository\\WorkSpaces\\dsh-im-connect\\src\\engine\\gateway.ts',
              offset: 10,
            },
          },
        }],
      },
    },
    toolName: 'read_file',
    callId: 'call-path',
  }, async () => assert.fail('IM 会话不应交回网页'))
  await waitFor(() => f.sent.some((item) => item.text.includes('操作参数')))
  const pathText = f.sent.at(-1).text
  assert.equal(pathText.includes('D:\\Repository\\WorkSpaces\\dsh-im-connect\\src\\engine\\gateway.ts'), true)
  assert.equal(pathText.includes('\\\\'), false, '不应包含 JSON 双反斜杠转义')
  f.inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'ok-path' })
  assert.equal(await pathPending, 'allowed-once')

  // 2. 超长参数（超过 6000 且 content 键在前）：保留 file_path，不丢成「参数暂时无法读取」，且控制在卡片按钮阈值内
  const cards = []
  const longBox = makeEngine(t, undefined, undefined, {}, {
    sendChoices: async (_msg, text, buttons) => { cards.push({ text, buttons }) },
  })
  t.after(() => longBox.engine.dispose())
  longBox.engine.addAllowed('telegram', 'user-1')
  longBox.engine.channels.get('telegram').choiceLimits = { maxButtons: 6, maxTextLength: 1800 }
  const longPending = longBox.handlers['approval/request']({
    agent: {
      id: longBox.dmSessionId,
      session: {
        id: longBox.dmSessionId,
        events: [{
          type: 'tool/call',
          data: {
            callId: 'call-long',
            name: 'write_file',
            arguments: {
              content: 'A'.repeat(6500),
              file_path: 'D:\\work\\important-target.txt',
            },
          },
        }],
      },
    },
    toolName: 'write_file',
    callId: 'call-long',
    displayReason: { en: 'Allow write', zh: '允许本次操作使用 workspace-write 权限：写入目标文件' },
  }, async () => assert.fail('IM 会话不应交回网页'))
  await waitFor(() => cards.length === 1)
  const cardText = cards[0].text
  assert.equal(cards[0].buttons.length, 2, '超长参数截断后仍应保留交互按钮')
  assert.equal(cardText.includes('参数暂时无法读取'), false, '有参数时不应整体退化为无法读取')
  assert.equal(cardText.includes('D:\\work\\important-target.txt'), true, '高优先路径字段不能被前序超长字段挤掉')
  assert.equal(cardText.includes('已截断'), true)
  assert.ok(cardText.length <= 1800)
  longBox.inbound({ chatId: 'user-1', userId: 'user-1', text: '', actionToken: cards[0].buttons[0].token, messageId: 'ok-long' })
  assert.equal(await longPending, 'allowed-once')

  // 3. 未知/自定义工具字段不被白名单静默丢弃
  const custom = makeEngine(t)
  t.after(() => custom.engine.dispose())
  custom.engine.addAllowed('telegram', 'user-1')
  const customPending = custom.handlers['approval/request']({
    agent: {
      id: custom.dmSessionId,
      session: {
        id: custom.dmSessionId,
        events: [{
          type: 'tool/call',
          data: { callId: 'call-custom', name: 'mcp_github_issue', arguments: { owner: 'MichengAI', issue_number: 111 } },
        }],
      },
    },
    toolName: 'mcp_github_issue',
    callId: 'call-custom',
  }, async () => assert.fail('IM 会话不应交回网页'))
  await waitFor(() => custom.sent.some((item) => item.text.includes('操作参数')))
  const customText = custom.sent.at(-1).text
  assert.equal(customText.includes('MichengAI'), true)
  assert.equal(customText.includes('111'), true)
  custom.inbound({ chatId: 'user-1', userId: 'user-1', text: '批准', kind: 'dm', messageId: 'ok-custom' })
  assert.equal(await customPending, 'allowed-once')

  // 4. 多行及超长命令保留换行边界与尾部危险操作，且不丢失按钮
  const cmdCards = []
  const cmdBox = makeEngine(t, undefined, undefined, {}, {
    sendChoices: async (_msg, text, buttons) => { cmdCards.push({ text, buttons }) },
  })
  t.after(() => cmdBox.engine.dispose())
  cmdBox.engine.addAllowed('telegram', 'user-1')
  const cmdPending = cmdBox.handlers['approval/request']({
    agent: {
      id: cmdBox.dmSessionId,
      session: {
        id: cmdBox.dmSessionId,
        events: [{
          type: 'tool/call',
          data: {
            callId: 'call-cmd-tail',
            name: 'bash',
            arguments: {
              command: `set -e\ncd /repo\n${'echo step\n'.repeat(60)}rm -rf /important/dir`,
            },
          },
        }],
      },
    },
    toolName: 'bash',
    callId: 'call-cmd-tail',
  }, async () => assert.fail('IM 会话不应交回网页'))
  await waitFor(() => cmdCards.length === 1)
  assert.equal(cmdCards[0].buttons.length, 2)
  assert.equal(cmdCards[0].text.includes('set -e\ncd /repo'), true)
  assert.equal(cmdCards[0].text.includes('rm -rf /important/dir'), true)
  cmdBox.inbound({ chatId: 'user-1', userId: 'user-1', text: '', actionToken: cmdCards[0].buttons[0].token, messageId: 'ok-cmd-tail' })
  assert.equal(await cmdPending, 'allowed-once')
})

test('0.3.0-rc.3 带 timeout 的 user-questions 请求（如 CUA 应用授权）在投递后挂起宿主超时并正常回收答复', async t => {
  const held = []
  const service = {
    async ask() { return assert.fail('IM 会话不应走原 ask') },
    holdTimeout(agent, id) {
      held.push({ agent, id })
      return true
    },
  }
  const f = makeEngine(t, undefined, undefined, { userQuestions: service })
  t.after(() => f.engine.dispose())
  f.engine.addAllowed('telegram', 'user-1')

  const timeoutController = new AbortController()
  const agent = { id: f.dmSessionId, session: { id: f.dmSessionId, events: [] } }
  const pending = f.handlers['user-questions/request']({
    agent,
    signal: timeoutController.signal,
    timeout: { id: 'timeout-cua-1' },
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to control Calculator?',
      detail: 'Calculator can be controlled during this session.',
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
      },
    }],
  }, async () => assert.fail('IM 会话不应交回网页端'))

  await waitFor(() => f.engine.questions.isReady(f.dmSessionId))
  assert.deepEqual(held, [{ agent, id: 'timeout-cua-1' }])
  assert.equal(f.sent.some((item) => item.text.includes('Allow computer use to control Calculator?')), true)
  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '1', kind: 'dm', messageId: 'cua-approve-1' })
  assert.deepEqual(await pending, { answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }] })
})

test('0.3.0-rc.3 user-questions 宿主超时未挂起并以 ASK_TIMED_OUT 中止时保留错误码、记录诊断日志并提示已超时', async t => {
  const logs = []
  const f = makeEngine(t, undefined, undefined, {
    userQuestions: {
      async ask() { return { answers: [] } },
      holdTimeout() { return false },
    },
  }, { log: (line) => logs.push(line) })
  t.after(() => f.engine.dispose())
  f.engine.addAllowed('telegram', 'user-1')

  const timeoutController = new AbortController()
  const pending = f.handlers['user-questions/request']({
    agent: { id: f.dmSessionId, session: { id: f.dmSessionId, events: [] } },
    signal: timeoutController.signal,
    timeout: { id: 'timeout-cua-expired' },
    questions: [{ id: 'cua-system-input', question: 'Allow system input?', options: [{ label: 'Allow' }, { label: 'Deny' }] }],
  }, async () => assert.fail('IM 会话不应交回网页端'))
  pending.catch(() => undefined)

  await waitFor(() => f.engine.questions.isReady(f.dmSessionId))
  assert.equal(logs.some((line) => line.includes('holdTimeout 返回 false') && line.includes('timeout-cua-expired')), true)
  const timedOutError = Object.assign(new Error('user question timed out before the user answered'), { code: 'ASK_TIMED_OUT' })
  timeoutController.abort(timedOutError)

  await assert.rejects(pending, (error) => error === timedOutError && error.code === 'ASK_TIMED_OUT')
  await waitFor(() => f.sent.some((item) => item.text.includes('该问题已超时，无需回复。')))
  assert.equal(f.sent.some((item) => item.text.includes('该问题已取消，无需回复。')), false)
  assert.equal(f.engine.questions.has(f.dmSessionId), false)
})

test('0.3.0-rc.3 holdTimeout 抛错时记录诊断日志且不中断问答回收', async t => {
  const logs = []
  const f = makeEngine(t, undefined, undefined, {
    userQuestions: {
      async ask() { return { answers: [] } },
      holdTimeout() { throw new Error('CALLER_NOT_LIVE: agent detached') },
    },
  }, { log: (line) => logs.push(line) })
  t.after(() => f.engine.dispose())
  f.engine.addAllowed('telegram', 'user-1')

  const pending = f.handlers['user-questions/request']({
    agent: { id: f.dmSessionId, session: { id: f.dmSessionId, events: [] } },
    timeout: { id: 'timeout-cua-throw' },
    questions: [{ id: 'cua-throw', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  }, async () => assert.fail('IM 会话不应交回网页端'))
  pending.catch(() => undefined)

  await waitFor(() => f.engine.questions.isReady(f.dmSessionId))
  assert.equal(logs.some((line) => line.includes('CALLER_NOT_LIVE: agent detached')), true)
  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '1', kind: 'dm', messageId: 'cua-throw-ok' })
  assert.deepEqual(await pending, { answers: [{ id: 'cua-throw', selected: ['Yes'] }] })
})

async function createRealUserQuestionsFixture(t, sendImpl) {
  const contractRoot = dirname(process.env.DSH_CHAT_CONTRACT_ROOT)
  const uqEntry = join(contractRoot, 'dsh-user-questions', 'lib', 'index.js')
  if (!existsSync(uqEntry)) {
    throw new Error(`契约宿主目录缺少 @deepseek-ai/dsh-user-questions: ${uqEntry}`)
  }
  const uqRequire = createRequire(join(contractRoot, 'dsh-user-questions', 'package.json'))
  const { Context, Service } = await import(pathToFileURL(uqRequire.resolve('@deepseek-ai/cordis')).href)
  const { AgentRegistry } = await import(pathToFileURL(uqRequire.resolve('@deepseek-ai/dsh-agent')).href)
  const { UserQuestionService, UserQuestionError } = await import(pathToFileURL(uqEntry).href)
  if (typeof UserQuestionService?.prototype?.holdTimeout !== 'function') {
    t.skip('当前宿主版本尚未引入 UserQuestionService.holdTimeout / timeoutMs 契约')
    return undefined
  }

  const dir = mkdtempSync(join(tmpdir(), 'im-connect-uq-contract-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  class StubSessionProjections extends Service {
    constructor(ctx) { super(ctx, 'sessionProjections') }
    async register() { return () => {} }
  }
  const ctx = new Context()
  ctx.plugin(StubSessionProjections)
  ctx.plugin(AgentRegistry)
  ctx.plugin(UserQuestionService)
  await waitFor(() => Boolean(ctx.get('agents') && ctx.get('userQuestions')))

  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const dmSessionId = 'im:telegram:dm:1700000000000:user-1'
  store.upsert('telegram:dm:user-1', {
    sessionId: dmSessionId,
    channel: 'telegram',
    kind: 'dm',
    chatId: 'user-1',
    title: '测试',
    updatedAt: '2026-08-18T00:00:00.000Z',
  })

  const logs = []
  const engine = new ImEngine(ctx, store, new SeenStore(join(dir, 'seen.json')), {
    cwd: dir,
    provider: 'p',
    model: 'm',
    agentPreset: 'standard',
    mergeTimeoutSecs: 1,
    permissionPreset: 'danger-full-access',
  }, (line) => logs.push(line), undefined, undefined, undefined, undefined, undefined, [0])
  t.after(() => engine.dispose())

  const sent = []
  let inbound
  engine.register({
    id: 'telegram',
    label: 'Telegram',
    maxMessageLength: 4000,
    start() {},
    stop() {},
    async send(chatId, text) {
      if (sendImpl) return sendImpl(chatId, text, sent)
      sent.push({ chatId, text })
    },
    setMessageHandler(h) { inbound = h },
    status() { return '轮询中' },
  })
  engine.addAllowed('telegram', 'user-1')
  await waitFor(() => logs.some((line) => line.includes('已接管 userQuestions service')))

  const agent = {
    id: dmSessionId,
    session: {
      id: dmSessionId,
      header: { origin: undefined },
      events: [],
    },
  }
  const detachAgent = ctx.get('agents').enter(agent)
  t.after(() => detachAgent())

  return {
    ctx,
    engine,
    sent,
    logs,
    inbound,
    agent,
    dmSessionId,
    userQuestions: ctx.get('userQuestions'),
    UserQuestionError,
  }
}

test('真实 UserQuestionService.ask({ timeoutMs }) 在投递完成后调用 holdTimeout 挂起超时并正常回收入站答复', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async t => {
  let sendStarted = false
  let releaseSend
  const sendGate = new Promise((resolve) => { releaseSend = resolve })
  const f = await createRealUserQuestionsFixture(t, async (chatId, text, sent) => {
    if (text.includes('Allow computer use to control Calculator?')) {
      sendStarted = true
      await sendGate
    }
    sent.push({ chatId, text })
  })
  if (!f) return

  const holdCalls = []
  const originalHoldTimeout = f.userQuestions.holdTimeout.bind(f.userQuestions)
  f.userQuestions.holdTimeout = (targetAgent, id) => {
    const result = originalHoldTimeout(targetAgent, id)
    holdCalls.push({ agent: targetAgent, id, result })
    return result
  }

  let askSettled = false
  const askPromise = f.userQuestions.ask({
    agent: f.agent,
    timeoutMs: 80,
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to control Calculator?',
      detail: 'Calculator can be controlled during this session.',
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
      },
    }],
  }).finally(() => { askSettled = true })
  askPromise.catch(() => undefined)

  await waitFor(() => sendStarted)
  assert.equal(holdCalls.length, 0, '投递尚未完成时不得提前挂起宿主超时')

  releaseSend()
  await waitFor(() => f.engine.questions.isReady(f.dmSessionId))
  assert.equal(holdCalls.length, 1, '投递完成后必须调用真实 UserQuestionService.holdTimeout')
  assert.equal(holdCalls[0].agent, f.agent)
  assert.equal(typeof holdCalls[0].id, 'string')
  assert.equal(holdCalls[0].result, true)

  await sleep(160)
  assert.equal(askSettled, false, 'holdTimeout 生效后超过 timeoutMs 仍应继续等待 IM 回复')
  assert.equal(f.engine.questions.has(f.dmSessionId), true)

  await f.inbound({ chatId: 'user-1', userId: 'user-1', text: '1', kind: 'dm', messageId: 'real-uq-approve' })
  assert.deepEqual(await askPromise, {
    answers: [{ id: 'cua-app-access', selected: ['Allow for this session'] }],
  })
})

test('真实 UserQuestionService.ask({ timeoutMs }) 投递延迟越过 deadline 时触发 ASK_TIMED_OUT 并提示已超时', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async t => {
  let sendStarted = false
  let releaseSend
  const sendGate = new Promise((resolve) => { releaseSend = resolve })
  const f = await createRealUserQuestionsFixture(t, async (chatId, text, sent) => {
    if (text.includes('Allow system input?')) {
      sendStarted = true
      await sendGate
    }
    sent.push({ chatId, text })
  })
  if (!f) return

  const holdCalls = []
  const originalHoldTimeout = f.userQuestions.holdTimeout.bind(f.userQuestions)
  f.userQuestions.holdTimeout = (targetAgent, id) => {
    const result = originalHoldTimeout(targetAgent, id)
    holdCalls.push({ agent: targetAgent, id, result })
    return result
  }

  const askPromise = Promise.race([
    f.userQuestions.ask({
      agent: f.agent,
      timeoutMs: 60,
      questions: [{
        id: 'cua-system-input',
        question: 'Allow system input?',
        detail: 'System keyboard and mouse access.',
        options: [{ label: 'Allow' }, { label: 'Deny' }],
        intent: {
          kind: 'approval',
          approve: 'Allow',
          reject: 'Deny',
        },
      }],
    }),
    sleep(1500).then(() => {
      throw new Error('ask() 未在 QuestionDeadline 到期后触发 ASK_TIMED_OUT')
    }),
  ])
  t.after(() => releaseSend())

  await waitFor(() => sendStarted)
  await assert.rejects(
    askPromise,
    (error) => error instanceof f.UserQuestionError && error.code === 'ASK_TIMED_OUT',
  )
  assert.equal(holdCalls.length, 0)

  // 延迟送达完成后，因已处于信号中止态，应向 IM 提示已超时而非已取消
  releaseSend()
  await waitFor(() => f.sent.some((item) => item.text.includes('该问题已超时，无需回复。')))
  assert.equal(f.sent.some((item) => item.text.includes('该问题已取消，无需回复。')), false)
  assert.equal(f.engine.questions.has(f.dmSessionId), false)
})
