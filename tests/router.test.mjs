import { preparePromptAgent, promptServices } from './host-prompt-fixture.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionRouter } from '../lib/engine/router.js'
import { SessionMapStore } from '../lib/engine/session-store.js'
import { sessionSelection } from './host-contract.mjs'

test('新版 setup 使用显式 Agent，创建和恢复不访问未注入属性', async t => {
  const f = makeRouter(t)
  const guarded = Object.defineProperty({}, 'agent', { get() { throw new Error('cannot get property "agent" without inject') } })
  f.ctx.agents.create = async opts => {
    const handle = createHandle(opts.sessionId)
    await opts.setup(guarded, handle.agent)
    return handle
  }
  const first = await f.router.getOrCreate('telegram', 'dm', 'new-host', 'test')
  assert.equal(f.permissionSelections.length, 1)
  await f.router.disposeChannel('telegram')
  f.ctx.agents.resume = async opts => {
    const handle = createHandle(opts.resumeSessionId)
    handle.agent.session.append('permission/preset', { preset: 'read-only' })
    await opts.setup(guarded, handle.agent)
    return handle
  }
  assert.equal((await f.router.getOrCreate('telegram', 'dm', 'new-host', 'test')).sessionId, first.sessionId)
  assert.equal(f.permissionSelections.length, 1)
})

for (const shape of ['legacy', 'stat', 'invalid']) {
  test(`持久化列表 ${shape} 不能误删现存索引`, async t => {
    const f = makeRouter(t)
    const item = await f.router.getOrCreate('telegram', 'dm', 'stored', 'test')
    await f.router.disposeChannel('telegram')
    const header = { id: item.sessionId, cwd: 'D:/test', createdAt: 1 }
    const get = f.ctx.get
    f.ctx.get = name => name === 'sessionPersistence' ? { list: async () => [shape === 'legacy' ? header : shape === 'stat' ? { header, eventCount: 1 } : {}] } : get(name)
    assert.equal(await f.router.pruneMissingSessions(), 0)
    assert.equal(await f.router.cleanupMissing(item.sessionId), false)
    assert.equal(await f.router.onHostDisposed(item.sessionId), false)
    assert.equal(f.store.list().length, 1)
  })
}

for (const shape of ['legacy', 'stat']) {
  test(`历史恢复跳过坏条目并保留前后有效记录：${shape}`, async t => {
    const f = makeRouter(t)
    const headers = ['before', 'after'].map(chatId => ({ id: `im:wecom:dm:1724000000000:${chatId}`, cwd: 'D:/recovered', createdAt: 1000 }))
    const entry = header => shape === 'stat' ? { header, eventCount: 1 } : header
    f.ctx.get = name => name === 'sessionPersistence' ? { list: async () => [entry(headers[0]), {}, null, entry(headers[1])] } : undefined
    await f.router.recoverMappedSessions(() => true)
    await f.router.recoverMappedSessions(() => true)
    assert.deepEqual(f.store.list().map(item => item.sessionId).sort(), headers.map(item => item.id).sort())
    assert.equal(f.store.get('wecom:dm:before'), undefined)
    assert.equal(f.store.get('wecom:dm:after'), undefined)
  })
}

test('新版持久化列表恢复历史头信息且幂等', async t => {
  const f = makeRouter(t)
  const header = { id: 'im:wecom:dm:1724000000000:recovered', cwd: 'D:/recovered', createdAt: 1000 }
  f.ctx.get = name => name === 'sessionPersistence' ? { list: async () => [{ header, eventCount: 3 }] } : undefined
  await f.router.recoverMappedSessions(() => true)
  await f.router.recoverMappedSessions(() => true)
  assert.equal(f.store.list().length, 1)
  assert.equal(f.store.list()[0].cwd, header.cwd)
  assert.equal(f.store.list()[0].sessionId, header.id)
})

for (const mode of ['missing', 'present', 'failed', 'unavailable']) {
  test(`归档失败清理仅接受可靠缺失证据：${mode}`, async t => {
    const { router, store, archivedIds } = makeRouter(t)
    const old = await router.getOrCreate('wecom', 'dm', 'orphan', 'old')
    const current = await router.rotate('wecom', 'dm', 'orphan', 'new')
    archivedIds.push(old.sessionId)
    const get = router.ctx.get.bind(router.ctx)
    router.ctx.get = name => name === 'sessionPersistence'
      ? mode === 'unavailable' ? undefined : { list: async () => {
        if (mode === 'failed') throw new Error('storage unavailable')
        return mode === 'present' ? [{ id: old.sessionId }] : []
      } }
      : get(name)
    assert.equal(await router.cleanupMissing(old.sessionId), mode === 'missing')
    assert.equal(store.list().some(item => item.sessionId === old.sessionId), mode !== 'missing')
    assert.equal(router.lookup('wecom', 'dm', 'orphan').sessionId, current.sessionId)
  })
}

test('新会话挂载账号 Agent 预设，恢复旧会话保持原预设', async t => {
  let agentPreset = 'research'
  const { router, store, createdOptions } = makeRouter(t, { resolveConfig: () => ({ provider: 'p', model: 'm', agentPreset, mergeTimeoutSecs: 1 }) })
  const mounted = []
  router.ctx.agentPresets = { mount: async (_ctx, id) => mounted.push(id) }
  await router.getOrCreate('telegram', 'dm', 'u', 'test')
  assert.equal(createdOptions[0].meta.agentPreset, 'research')
  assert.equal(store.list()[0].agentPreset, 'research')
  await router.disposeChannel('telegram')
  agentPreset = 'standard'
  await router.getOrCreate('telegram', 'dm', 'u', 'test')
  assert.deepEqual(mounted, ['research', 'research'])
})

test('real Chat selection owns assembly and request after account initialization', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async t => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { pathToFileURL } = await import('node:url')
  const { ApiSessionAgentController } = await import(pathToFileURL(join(process.env.DSH_CHAT_CONTRACT_ROOT, 'lib/types/agent.js')).href)
  const { SessionCommandController } = await import(pathToFileURL(join(process.env.DSH_CHAT_CONTRACT_ROOT, 'lib/types/commands.js')).href)
  const { SessionController } = await import(pathToFileURL(join(process.env.DSH_CHAT_CONTRACT_ROOT, 'lib/types/index.js')).href)
  const { router } = makeRouter(t, { resolveConfig: () => ({ provider: 'account', model: 'text-only', reasoningEffort: 'high', agentPreset: 'standard', mergeTimeoutSecs: 1 }) })
  const agentCtx = new Context()
  const received = [], resolved = []
  let options
  router.ctx.agents.create = async opts => {
    options = opts.agentOptions
    const handle = createHandle(opts.sessionId)
    handle.agent.id = opts.sessionId
    handle.agent.ctx = agentCtx
    handle.agent.session.header = {}
    handle.agent.session.requestHeader = () => undefined
    handle.agent.followup = message => received.push(message)
    agentCtx.provide('agent', handle.agent)
    await opts.setup(agentCtx)
    return handle
  }
  const binding = await router.getOrCreate('wecom', 'dm', 'selection-contract', 'image')
  const agent = binding.handle.agent
  preparePromptAgent(agent)
  const assemble = () => agentCtx.waterfall('system-prompt/assemble', {}, {}, async () => ({ variables: { provider: options.provider, model: options.model } }))
  const request = () => agentCtx.waterfall('agent/request', {}, async () => ({ ...options }))
  // Older text-only hosts still use the account's initial options and effort.
  assert.deepEqual((await assemble()).variables, { provider: 'account', model: 'text-only' })
  assert.deepEqual(await request(), { provider: 'account', model: 'text-only', reasoningEffort: 'high' })
  const host = {
    agents: { get: () => agent },
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose); return dispose },
    typert: { lookups: { configure() {} }, contexts: { configureHost() {} } },
    sessionProjections: { stateOf: () => ({ pending: agent.session.events.at(-1).data }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'global', model: 'default' }) },
    llm: { listProviders: () => [{ id: 'chat' }], async resolveModelInfo(provider, model) { resolved.push([provider, model]); return { inputModalities: ['text', 'image'] } } },
    attachments: { async saveImages(images) { return images.map(() => ({ attachmentId: 'image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 })) } },
  }
  Object.assign(host, promptServices(process.env.DSH_CHAT_CONTRACT_ROOT, host.attachments))
  const owner = new ApiSessionAgentController(host)
  const selection = sessionSelection(owner, agent)
  // 0.2.2 起会话选择由 Agent 自身装配（stub Agent 没有该状态），0.2.1 由 controller 从配置推导。
  const initialSelection = selection.current
  if (initialSelection !== undefined) {
    assert.deepEqual(initialSelection, { provider: 'account', model: 'text-only', reasoningEffort: 'high' })
  }
  const controller = Object.create(SessionController.prototype)
  // 新宿主从 ctx.invocation 读取调用者；进程内调用也必须保留 ctx。
  controller.ctx = host
  controller.commands = new SessionCommandController(host, owner, process.cwd())
  for (const current of [{ provider: 'chat', model: 'vision', reasoningEffort: 'low' }, { provider: 'chat', model: 'vision' }]) {
    selection.current = current
    await controller.prompt({ requestId: crypto.randomUUID(), sessionId: agent.id, mode: 'queue', content: [{ type: 'image', data: 'AA==', mediaType: 'image/png' }] }, new AbortController().signal)
    assert.deepEqual(resolved.at(-1), ['chat', 'vision'])
    assert.equal(received.at(-1).content[0].type, 'image')
  }
})

test('legacy resumed sessions retain account reasoning effort in agentOptions', async t => {
  const { router } = makeRouter(t, { resolveConfig: () => ({ provider: 'account', model: 'text-only', reasoningEffort: 'high', agentPreset: 'standard', mergeTimeoutSecs: 1 }) })
  await router.getOrCreate('wecom', 'dm', 'reasoning', 'text')
  await router.disposeChannel('wecom')
  let options
  router.ctx.agents.resume = async opts => { options = opts.agentOptions; return createHandle(opts.resumeSessionId) }
  await router.getOrCreate('wecom', 'dm', 'reasoning', 'text')
  assert.deepEqual(options, { provider: 'account', model: 'text-only', reasoningEffort: 'high' })
})

function createHandle(sessionId) {
  return {
    agent: { followup() {}, session: { id: sessionId, events: [], append(type, data) { this.events.push({ type, data }) } } },
    async dispose() {},
  }
}

test('/new 保留历史，打开、改名和删除历史不改变当前绑定', async t => {
  const { router, store } = makeRouter(t)
  const first = await router.getOrCreate('wecom', 'dm', 'history', '旧会话')
  const next = await router.rotate('wecom', 'dm', 'history', '新会话')
  assert.equal(store.list().length, 2)
  assert.equal(await router.ensure(first.sessionId), true)
  assert.equal(router.lookup('wecom', 'dm', 'history').sessionId, next.sessionId)
  assert.equal(router.rename(first.sessionId, '历史改名'), true)
  assert.equal(store.get('wecom:dm:history').sessionId, next.sessionId)
  assert.equal(await router.remove(first.sessionId), true)
  assert.equal(router.lookup('wecom', 'dm', 'history').sessionId, next.sessionId)
  assert.deepEqual(store.list().map(x => x.sessionId), [next.sessionId])
})

test('启动补回孤立日志且不自动设为当前会话，重复恢复保持幂等', async t => {
  const { router, store } = makeRouter(t)
  const id = 'im:wecom:dm:1724000000000:orphan'
  router.ctx.get = name => name === 'sessionPersistence' ? { async list() { return [{ id }] } } : undefined
  await router.recoverMappedSessions(() => true)
  await router.recoverMappedSessions(() => true)
  assert.deepEqual(store.list().map(x => x.sessionId), [id])
  assert.equal(store.get('wecom:dm:orphan'), undefined)
  assert.equal(await router.ensure(id), true)
  assert.equal(store.get('wecom:dm:orphan'), undefined)
})

test('归档历史后保留索引，取消归档可重新打开且不改变当前会话', async t => {
  const { router, store, archivedIds } = makeRouter(t)
  const first = await router.getOrCreate('wecom', 'dm', 'archive', '旧')
  const next = await router.rotate('wecom', 'dm', 'archive', '新')
  archivedIds.push(first.sessionId)
  await router.remove(first.sessionId)
  assert.equal(store.list().length, 2)
  assert.equal(await router.ensure(first.sessionId), false)
  archivedIds.length = 0
  assert.equal(await router.ensure(first.sessionId), true)
  assert.equal(router.lookup('wecom', 'dm', 'archive').sessionId, next.sessionId)
})

test('只有活会话列表的宿主不能清除已卸载历史', async t => {
  const { router, store } = makeRouter(t)
  await router.getOrCreate('wecom', 'dm', 'offline', '旧')
  router.ctx.get = name => name === 'sessions' ? { list: () => [] } : undefined
  assert.equal(await router.pruneMissingSessions(), 0)
  assert.equal(store.list().length, 1)
})

test('启动恢复保留归档标记，不把已归档会话重新挂入工作区', async t => {
  const { router, store } = makeRouter(t)
  const id = 'im:wecom:dm:1724000000000:archived'
  const attached = []
  router.ctx.get = name => {
    if (name === 'sessionPersistence') return { async list() { return [{ id }] } }
    if (name === 'sessionController') return { list: async () => ({ items: [{ sessionId: id, blank: false }] }) }
    if (name === 'workspaceRegistry') return { archivedSessionIds: [id], list: () => [{ path: '.', async attachSession(value) { attached.push(value) } }] }
  }
  await router.recoverMappedSessions(() => true)
  await router.attachMappedSessions()
  assert.equal(store.list().length, 1)
  assert.deepEqual(attached, [])
})

test('命名从首条消息升级为宿主标题，手动标题不被自动结果覆盖', async t => {
  const { router, store } = makeRouter(t)
  const item = await router.getOrCreate('wecom', 'dm', 'title', '用户名')
  router.setTitle(item.sessionId, '帮我分析订单', 'message')
  router.setTitle(item.sessionId, '后续消息', 'message')
  assert.equal(store.list()[0].title, '帮我分析订单')
  router.setTitle(item.sessionId, '订单分析', 'host')
  assert.equal(store.list()[0].title, '订单分析')
  router.rename(item.sessionId, '季度订单')
  router.setTitle(item.sessionId, '过期自动结果', 'host')
  assert.equal(store.list()[0].title, '季度订单')
})

test('恢复历史时同步持久化标题，当前会话保持不变', async t => {
  const { router, store } = makeRouter(t)
  const old = await router.getOrCreate('wecom', 'dm', 'restore-title', '用户名')
  const next = await router.rotate('wecom', 'dm', 'restore-title', '新会话')
  // 模拟宿主独立卸载后从持久化日志恢复；普通轮换现在保留历史句柄。
  await router.onHostDisposed(old.sessionId)
  router.ctx.agents.resume = async opts => {
    const handle = createHandle(opts.resumeSessionId)
    handle.agent.session.events.push({ type: 'session/title', data: { title: '宿主保存的历史标题', source: { kind: 'user' } } })
    return handle
  }
  assert.equal(await router.ensure(old.sessionId), true)
  assert.equal(store.list().find(item => item.sessionId === old.sessionId).title, '宿主保存的历史标题')
  assert.equal(store.get('wecom:dm:restore-title').sessionId, next.sessionId)
})

function makeRouter(t, { archivedIds = [], resumeFails = new Set(), collideIds = new Set(), resolveConfig, disposeTimeoutMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'im-connect-router-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new SessionMapStore(join(dir, 'sessions.json'))
  const created = []
  const createdOptions = []
  const permissionSelections = []
  const ctx = {
    permissionPresets: {
      set(session, permission) { permissionSelections.push({ sessionId: session.id, permission }) },
    },
    agents: {
      async create(opts) {
        const id = String(opts.sessionId)
        if (collideIds.has(id)) {
          throw new Error(`session "${id}" already has a persisted log on disk that does not match this live session (id collision)`)
        }
        created.push(id)
        createdOptions.push(opts)
        await opts.setup?.({ agent: { session: { id } } })
        return createHandle(id)
      },
      get() { return undefined },
      async resume(opts) {
        const id = String(opts.resumeSessionId)
        if (resumeFails.has(id)) throw new Error('session missing')
        await opts.setup?.({ agent: { session: { id } } })
        return createHandle(id)
      },
    },
    get(name) {
      if (name !== 'workspaceRegistry') return undefined
      return {
        list() { return [] },
        get archivedSessionIds() { return [...archivedIds] },
      }
    },
  }
  const router = new SessionRouter(ctx, store, {
    cwd: dir,
    provider: 'deepseek',
    model: 'deepseek-chat',
    agentPreset: 'standard',
    mergeTimeoutSecs: 5,
    permissionPreset: 'danger-full-access',
  }, () => undefined, resolveConfig, { disposeTimeoutMs })
  return { router, store, created, createdOptions, archivedIds, permissionSelections, ctx }
}

test('轮换保留历史句柄，打开历史不换绑，停用统一释放且不重复释放', async t => {
  const f = makeRouter(t)
  const disposed = []
  const bindings = []
  for (let i = 0; i < 3; i++) {
    const binding = await f.router.rotate('wecom', 'dm', 'web-history', '会话')
    binding.handle.dispose = async () => { disposed.push(binding.sessionId) }
    bindings.push(binding)
  }
  assert.deepEqual(disposed, [])
  f.ctx.agents.resume = async () => { throw new Error('历史已有句柄，不应重新恢复') }
  assert.equal(await f.router.ensure(bindings[0].sessionId), true)
  assert.equal(f.router.lookup('wecom', 'dm', 'web-history').sessionId, bindings[2].sessionId)
  await f.router.disposeAll()
  assert.deepEqual(new Set(disposed), new Set(bindings.map(item => item.sessionId)))
  assert.equal(disposed.length, 3)
  await f.router.disposeAll()
  assert.equal(disposed.length, 3)
})

test('真实网页 SessionManager 在 new 后无需刷新即可重新选择历史', { skip: !process.env.DSH_CHAT_CONTRACT_ROOT }, async t => {
  // 旧宿主有 select；alpha.2 导航已离开 SessionManager，只核列表准入与 Host 绑定。
  const source = readFileSync(join(process.env.DSH_CHAT_CONTRACT_ROOT, 'lib/types/client/sessions/manager.js'), 'utf8')
  const start = source.indexOf('    select(sessionId) {')
  const end = start >= 0 ? source.indexOf('    /**', start) : -1
  const hasSelect = start >= 0 && end > start
  const browser = {
    ...(hasSelect ? new Function('return ({' + source.slice(start, end) + '})')() : {}),
    summaries: [], sessions: new Map(), addresses: new Map(), catalogs: new Map(),
    completedNotifications: new Set(), navigationAddress() {}, refreshSubagents() {}, notifier: { notifyNow() {} },
    handleSessionAdded(row) { this.summaries.push(row) },
    handleSessionRemoved(id) { this.summaries = this.summaries.filter(row => row.sessionId !== id) },
  }
  const f = makeRouter(t)
  const create = f.ctx.agents.create
  f.ctx.agents.create = async opts => {
    const handle = await create(opts)
    browser.handleSessionAdded({ sessionId: opts.sessionId, cwd: opts.meta.cwd, running: false })
    // 真实 Host 把 session/disposed 转发为 api-session/removed。
    handle.dispose = async () => { browser.handleSessionRemoved(opts.sessionId) }
    return handle
  }
  const old = await f.router.getOrCreate('wecom', 'dm', 'browser', '你好')
  if (hasSelect) browser.select(old.sessionId)
  const next = await f.router.rotate('wecom', 'dm', 'browser', '新会话')
  if (hasSelect) {
    browser.select(next.sessionId)
    assert.doesNotThrow(() => browser.select(old.sessionId))
  } else {
    assert.equal(f.store.list().some(item => item.sessionId === old.sessionId), true)
    assert.equal(f.store.list().some(item => item.sessionId === next.sessionId), true)
    assert.equal(await f.router.ensure(old.sessionId), true)
  }
  assert.equal(f.router.lookup('wecom', 'dm', 'browser').sessionId, next.sessionId)
  await f.router.disposeAll()
})

test('轮换创建失败保留原绑定和句柄，重试成功才切换', async t => {
  const f = makeRouter(t)
  const first = await f.router.getOrCreate('wecom', 'dm', 'atomic', '旧会话')
  let disposed = false
  first.handle.dispose = async () => { disposed = true }
  const create = f.ctx.agents.create
  f.ctx.agents.create = async () => { throw new Error('预设加载失败') }
  await assert.rejects(f.router.rotate('wecom', 'dm', 'atomic', '新会话'), /预设加载失败/)
  assert.equal(f.router.lookup('wecom', 'dm', 'atomic').sessionId, first.sessionId)
  assert.equal(f.store.get('wecom:dm:atomic').sessionId, first.sessionId)
  assert.equal(disposed, false)
  f.ctx.agents.create = create
  const next = await f.router.rotate('wecom', 'dm', 'atomic', '新会话')
  assert.notEqual(next.sessionId, first.sessionId)
  assert.ok(f.store.list().some(row => row.sessionId === first.sessionId))
})

test('指定工作区的新建、new、归档轮换都保留目录和账号配置', async t => {
  const f = makeRouter(t)
  const first = await f.router.rotate('wecom', 'dm', 'cwd', '新会话', { cwd: 'D:/chosen' })
  const next = await f.router.rotate('wecom', 'dm', 'cwd', '新会话')
  f.archivedIds.push(next.sessionId)
  await f.router.getOrCreate('wecom', 'dm', 'cwd', '继续')
  assert.equal(f.createdOptions.length, 3)
  for (const opts of f.createdOptions) {
    assert.equal(opts.meta.cwd, 'D:/chosen')
    assert.equal(opts.meta.agentPreset, 'standard')
    assert.equal(opts.agentOptions.model, 'deepseek-chat')
  }
  assert.equal(f.permissionSelections.length, 3)
  assert.equal(f.store.list().find(row => row.sessionId === first.sessionId).cwd, 'D:/chosen')
})

for (const mode of ['unavailable', 'failed', 'present']) {
  test(`恢复失败但日志状态 ${mode} 时不轮换`, async t => {
    const f = makeRouter(t, { resumeFails: new Set(['old']) })
    f.store.upsert('wecom:dm:resume', { sessionId: 'old', channel: 'wecom', kind: 'dm', chatId: 'resume', title: '旧', updatedAt: '' })
    const get = f.ctx.get
    f.ctx.get = name => name === 'sessionPersistence' ? (mode === 'unavailable' ? undefined : { async list() { if (mode === 'failed') throw new Error('磁盘忙'); return [{ id: 'old' }] } }) : get(name)
    await assert.rejects(f.router.getOrCreate('wecom', 'dm', 'resume', '继续'), /恢复/)
    assert.equal(f.store.get('wecom:dm:resume').sessionId, 'old')
    assert.deepEqual(f.created, [])
  })
}

test('新会话把账号模型写为会话选择，首次图片不能退回宿主默认模型；恢复不覆盖选择', async t => {
  const { router } = makeRouter(t)
  const binding = await router.getOrCreate('wecom', 'dm', 'image-first', 'photo')
  assert.deepEqual(binding.handle.agent.session.events, [{ type: 'model/selection', data: { provider: 'deepseek', model: 'deepseek-chat' } }])
  await router.disposeChannel('wecom')
  const resumed = await router.getOrCreate('wecom', 'dm', 'image-first', 'photo')
  assert.deepEqual(resumed.handle.agent.session.events, [])
})

test('不同账号实例使用各自的模型、工作区和权限', async (t) => {
  const configs = {
    wecom_alpha: { cwd: 'D:/workspace/alpha', provider: 'provider-a', model: 'model-a', agentPreset: 'standard', mergeTimeoutSecs: 5, permissionPreset: 'read-only' },
    wecom_beta: { cwd: 'D:/workspace/beta', provider: 'provider-b', model: 'model-b', agentPreset: 'standard', mergeTimeoutSecs: 5, permissionPreset: 'danger-full-access' },
  }
  const { router, createdOptions, permissionSelections } = makeRouter(t, { resolveConfig: (id) => configs[id] })
  await router.getOrCreate('wecom_alpha', 'dm', 'user-1', 'Alpha')
  await router.getOrCreate('wecom_beta', 'dm', 'user-1', 'Beta')
  assert.equal(createdOptions[0].meta.cwd, 'D:/workspace/alpha')
  assert.deepEqual(createdOptions[0].agentOptions, { provider: 'provider-a', model: 'model-a' })
  assert.equal(createdOptions[1].meta.cwd, 'D:/workspace/beta')
  assert.deepEqual(createdOptions[1].agentOptions, { provider: 'provider-b', model: 'model-b' })
  assert.deepEqual(permissionSelections.map((item) => item.permission), ['read-only', 'danger-full-access'])
})

test('新建 IM 会话通过 Host 官方权限服务应用所选预设', async (t) => {
  const { router, permissionSelections } = makeRouter(t)
  const binding = await router.getOrCreate('wecom', 'dm', 'user-permission', '你好')
  assert.deepEqual(permissionSelections, [{ sessionId: binding.sessionId, permission: 'danger-full-access' }])
})

test('同一聊天未归档时复用当前会话', async (t) => {
  const { router, created } = makeRouter(t)
  const first = await router.getOrCreate('wecom', 'dm', 'user-1', '你好')
  const second = await router.getOrCreate('wecom', 'dm', 'user-1', '还在吗')
  assert.equal(first.sessionId, second.sessionId)
  assert.equal(created.length, 1)
  assert.match(first.sessionId, /^dsh-im-session-/)
})

test('账号修改工作区后丢弃旧映射，后续消息在新目录创建会话', async (t) => {
  let cwd = 'D:/workspace/old'
  const { router, store, createdOptions } = makeRouter(t, {
    resolveConfig: () => ({
      cwd,
      provider: 'deepseek',
      model: 'deepseek-chat',
      agentPreset: 'standard',
      mergeTimeoutSecs: 5,
      permissionPreset: 'workspace-write',
    }),
  })
  const first = await router.getOrCreate('wecom', 'dm', 'user-workspace', '旧目录会话')

  cwd = 'D:/workspace/new'
  await router.resetChannelSessions('wecom')

  assert.equal(store.get('wecom:dm:user-workspace'), undefined)
  const next = await router.getOrCreate('wecom', 'dm', 'user-workspace', '新目录会话')
  assert.notEqual(next.sessionId, first.sessionId)
  assert.equal(createdOptions[1].meta.cwd, 'D:/workspace/new')
})

test('会话重置期间到达的新消息等待映射清理后再创建会话', async (t) => {
  let cwd = 'D:/workspace/old'
  const { router, createdOptions } = makeRouter(t, {
    resolveConfig: () => ({
      cwd,
      provider: 'deepseek',
      model: 'deepseek-chat',
      agentPreset: 'standard',
      mergeTimeoutSecs: 5,
      permissionPreset: 'workspace-write',
    }),
  })
  const first = await router.getOrCreate('wecom', 'dm', 'user-race', '旧目录会话')
  let releaseDispose
  let markDisposeStarted
  const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
  const disposeStarted = new Promise((resolve) => { markDisposeStarted = resolve })
  first.handle.dispose = async () => {
    markDisposeStarted()
    await disposeGate
  }

  cwd = 'D:/workspace/new'
  const resetting = router.resetChannelSessions('wecom')
  await disposeStarted
  let incomingSettled = false
  const incoming = router.getOrCreate('wecom', 'dm', 'user-race', '新目录消息').then((binding) => {
    incomingSettled = true
    return binding
  })
  await new Promise((resolve) => setImmediate(resolve))
  const settledBeforeRelease = incomingSettled
  releaseDispose()
  await resetting
  const next = await incoming

  assert.equal(settledBeforeRelease, false)
  assert.notEqual(next.sessionId, first.sessionId)
  assert.equal(createdOptions[1].meta.cwd, 'D:/workspace/new')
})

test('会话句柄卸载超时后仍完成本地映射清理', async (t) => {
  const { router, store } = makeRouter(t, { disposeTimeoutMs: 10 })
  const first = await router.getOrCreate('wecom', 'dm', 'user-timeout', '超时会话')
  first.handle.dispose = async () => new Promise(() => undefined)

  await Promise.race([
    router.resetChannelSessions('wecom'),
    new Promise((_, reject) => setTimeout(() => reject(new Error('会话卸载未在限定时间内结束')), 100)),
  ])

  assert.equal(store.get('wecom:dm:user-timeout'), undefined)
  assert.equal(router.get('wecom', 'dm', 'user-timeout'), undefined)
})

test('归档后再发消息必须新建会话', async (t) => {
  const archivedIds = []
  const { router, store, created } = makeRouter(t, { archivedIds })
  const first = await router.getOrCreate('wecom', 'dm', 'user-1', '你好')
  archivedIds.push(first.sessionId)
  const next = await router.getOrCreate('wecom', 'dm', 'user-1', '又来了')
  assert.notEqual(next.sessionId, first.sessionId)
  assert.equal(store.get('wecom:dm:user-1')?.sessionId, next.sessionId)
  assert.equal(created.length, 2)
})

test('入站恢复失败时轮换新会话，不按原 id 重建', async (t) => {
  const { router, store, created, ctx } = makeRouter(t, { resumeFails: new Set(['im:wecom:dm:woOoKtPAAAvBcwwV96r5UweRxau8h0zw']) })
  const get = ctx.get
  ctx.get = name => name === 'sessionPersistence' ? { async list() { return [] } } : get(name)
  store.upsert('wecom:dm:user-1', {
    sessionId: 'im:wecom:dm:woOoKtPAAAvBcwwV96r5UweRxau8h0zw',
    channel: 'wecom',
    kind: 'dm',
    chatId: 'user-1',
    title: '旧会话',
    updatedAt: '2026-08-16T00:00:00.000Z',
  })
  const next = await router.getOrCreate('wecom', 'dm', 'user-1', '又来了')
  assert.notEqual(next.sessionId, 'im:wecom:dm:woOoKtPAAAvBcwwV96r5UweRxau8h0zw')
  assert.match(next.sessionId, /^dsh-im-session-/)
  assert.equal(store.get('wecom:dm:user-1')?.sessionId, next.sessionId)
  assert.deepEqual(created, [next.sessionId])
})

test('打开缺失日志失败时不创建空会话冒充历史', async (t) => {
  const { router, store, created } = makeRouter(t, { resumeFails: new Set(['im:wecom:dm:old']) })
  store.upsert('wecom:dm:user-1', {
    sessionId: 'im:wecom:dm:old',
    channel: 'wecom',
    kind: 'dm',
    chatId: 'user-1',
    title: '旧会话',
    updatedAt: '2026-08-16T00:00:00.000Z',
  })
  assert.equal(await router.ensure('im:wecom:dm:old'), false)
  assert.equal(store.get('wecom:dm:user-1')?.sessionId, 'im:wecom:dm:old')
  assert.deepEqual(created, [])
})

test('打开失败不轮换当前绑定，也不创建不同 id 的会话', async (t) => {
  const oldId = 'im:wecom:dm:woOoKtPAAAvBcwwV96r5UweRxau8h0zw'
  const { router, store, created } = makeRouter(t, {
    resumeFails: new Set([oldId]),
    collideIds: new Set([oldId]),
  })
  store.upsert('wecom:dm:user-1', {
    sessionId: oldId,
    channel: 'wecom',
    kind: 'dm',
    chatId: 'user-1',
    title: '已归档',
    updatedAt: '2026-08-16T00:00:00.000Z',
  })
  assert.equal(await router.ensure(oldId), false)
  const current = store.get('wecom:dm:user-1')?.sessionId
  assert.equal(current, oldId)
  assert.deepEqual(created, [])
})


test('宿主已删除的会话要从频道映射里拿掉', async (t) => {
  const { router, store } = makeRouter(t)
  store.upsert('wecom:dm:user-1', {
    sessionId: 'im:wecom:dm:deleted',
    channel: 'wecom',
    kind: 'dm',
    chatId: 'user-1',
    title: '已删',
    updatedAt: '2026-08-16T00:00:00.000Z',
  })
  Object.defineProperty(router.ctx, 'sessions', {
    configurable: true,
    get() { throw new Error('cannot get property "sessions" without inject') },
  })
  router.ctx.get = (name) => {
    if (name === 'sessions') return { list() { return [{ id: 'im:wecom:dm:alive' }] } }
    if (name === 'sessionPersistence') return { async list() { return [{ id: 'im:wecom:dm:alive' }] } }
    if (name === 'workspaceRegistry') return { list() { return [] }, get archivedSessionIds() { return [] } }
    return undefined
  }
  assert.equal(await router.pruneMissingSessions(), 1)
  assert.equal(store.get('wecom:dm:user-1'), undefined)
})

test('未 inject sessions 时对账不能把 Host 打挂', async (t) => {
  const { router, store } = makeRouter(t)
  store.upsert('wecom:dm:user-1', {
    sessionId: 'im:wecom:dm:deleted',
    channel: 'wecom',
    kind: 'dm',
    chatId: 'user-1',
    title: '已删',
    updatedAt: '2026-08-16T00:00:00.000Z',
  })
  Object.defineProperty(router.ctx, 'sessions', {
    configurable: true,
    get() { throw new Error('cannot get property "sessions" without inject') },
  })
  assert.equal(await router.pruneMissingSessions(), 0)
  assert.equal(store.get('wecom:dm:user-1')?.sessionId, 'im:wecom:dm:deleted')
})

test('对账时禁止直接读 ctx.sessions', () => {
  const src = readFileSync(new URL('../src/engine/router.ts', import.meta.url), 'utf8')
  assert.match(src, /this\.ctx\.get\?\.\('sessions'\)/)
  assert.doesNotMatch(src, /this\.ctx\.sessions/)
})
test('配置重载 dispose 不应删除频道映射', async (t) => {
  const { router, store } = makeRouter(t)
  const first = await router.getOrCreate('wecom', 'dm', 'user-1', '你好')
  await router.disposeAll()
  assert.equal(await router.onHostDisposed(first.sessionId), false)
  assert.equal(store.get('wecom:dm:user-1')?.sessionId, first.sessionId)
})

test('宿主真正销毁会话时才删除频道映射', async (t) => {
  const { router, store } = makeRouter(t)
  const first = await router.getOrCreate('wecom', 'dm', 'user-1', '你好')
  router.ctx.get = name => name === 'sessionPersistence' ? { async list() { return [] } } : undefined
  assert.equal(await router.onHostDisposed(first.sessionId), true)
  assert.equal(store.get('wecom:dm:user-1'), undefined)
})

for (const mode of ['missing', 'failed', 'present']) {
  test(`宿主卸载时持久化状态 ${mode} 保留索引并释放句柄`, async t => {
    const { router, store } = makeRouter(t)
    const first = await router.getOrCreate('wecom', 'dm', 'unload', '旧标题')
    router.ctx.get = name => name !== 'sessionPersistence' || mode === 'missing' ? undefined : {
      async list() {
        if (mode === 'failed') throw new Error('磁盘暂不可读')
        return [{ id: first.sessionId }]
      },
    }
    assert.equal(await router.onHostDisposed(first.sessionId), false)
    assert.equal(router.get('wecom', 'dm', 'unload'), undefined)
    assert.equal(store.get('wecom:dm:unload').sessionId, first.sessionId)
  })
}

test('旧格式非空标题不被升级后新消息覆盖，可靠宿主标题仍可同步', async t => {
  const { router, store } = makeRouter(t)
  const record = { sessionId: 'im:wecom:dm:legacy', channel: 'wecom', kind: 'dm', chatId: 'legacy', title: '原手动名称', updatedAt: '2026-09-01T00:00:00.000Z' }
  store.upsert('wecom:dm:legacy', record)
  assert.equal(router.setTitle(record.sessionId, '升级后消息', 'message'), false)
  assert.equal(store.get('wecom:dm:legacy').title, '原手动名称')
  assert.equal(router.setTitle(record.sessionId, '宿主持久化名称', 'host'), true)
})

test('确认日志已删除时清除历史索引，即使宿主仍残留归档标记', async t => {
  const { router, store, archivedIds } = makeRouter(t)
  const old = await router.getOrCreate('wecom', 'dm', 'deleted-history', '旧')
  const current = await router.rotate('wecom', 'dm', 'deleted-history', '新')
  await router.onHostDisposed(old.sessionId)
  archivedIds.push(old.sessionId)
  const originalGet = router.ctx.get
  router.ctx.get = name => name === 'sessionPersistence' ? { async list() { return [{ id: current.sessionId }] } } : originalGet(name)
  assert.equal(await router.onHostDisposed(old.sessionId), true)
  assert.deepEqual(store.list().map(item => item.sessionId), [current.sessionId])
})


test('显式接续会话保留历史，重启恢复不改工作区和默认模型', async t => {
  const { router, store } = makeRouter(t)
  const old = await router.getOrCreate('wecom', 'dm', 'adopt', 'old')
  const hostAgent = { session: { id: 'web-session' }, followup() {} }
  await router.bind('wecom', 'dm', 'adopt', 'web-session', '网页任务', hostAgent)
  assert.equal(router.lookup('wecom', 'dm', 'adopt').sessionId, 'web-session')
  assert.ok(store.list().some(item => item.sessionId === old.sessionId))
  await router.disposeChannel('wecom')
  const originalGet = router.ctx.get?.bind(router.ctx)
  router.ctx.get = name => name === 'sessionController' ? { resolveAgent: async id => { assert.equal(id, 'web-session'); return { agent: hostAgent } } } : originalGet?.(name)
  router.ctx.agents.resume = async () => { throw new Error('不能用机器人配置恢复已接续会话') }
  assert.equal((await router.getOrCreate('wecom', 'dm', 'adopt', 'ignored')).handle.agent, hostAgent)
  await assert.rejects(router.bind('wecom', 'dm', 'other', 'web-session', 'other', hostAgent), /其他聊天/)
})

for (const archived of [false, true]) {
  test(`接续普通会话后${archived ? '归档续聊' : 'new'}保留工作区，使用账号配置`, async t => {
    const f = makeRouter(t)
    await f.router.bind('wecom', 'dm', 'adopt-cwd', 'session-chat', '旧', {}, 'D:/chosen')
    if (archived) f.archivedIds.push('session-chat')
    const next = archived
      ? await f.router.getOrCreate('wecom', 'dm', 'adopt-cwd', '继续')
      : await f.router.rotate('wecom', 'dm', 'adopt-cwd', '新')
    assert.match(next.sessionId, /^dsh-im-session-/)
    assert.equal(f.createdOptions[0].meta.cwd, 'D:/chosen')
    assert.equal(f.createdOptions[0].agentOptions.model, 'deepseek-chat')
    assert.equal(f.permissionSelections[0].permission, 'danger-full-access')
  })
}

test('空白 IM 会话保留频道绑定和工作目录，不成为工作区草稿', async t => {
  const f = makeRouter(t)
  const attached = []
  const get = f.ctx.get
  f.ctx.get = name => name === 'workspaceRegistry'
    ? { list: () => [{ path: 'D:/chosen', sessionIds: attached, async attachSession(id) { attached.push(id) } }] }
    : get(name)
  const next = await f.router.rotate('telegram', 'dm', 'blank', '新', { cwd: 'D:/chosen' })
  assert.equal(f.router.lookup('telegram', 'dm', 'blank').sessionId, next.sessionId)
  assert.equal(f.createdOptions[0].meta.cwd, 'D:/chosen')
  assert.deepEqual(attached, [], '空白 IM 会话不能成为工作区新建时的候选')
})

test('启动只摘除已确认空白的自建 IM 成员，保留已使用和无法确认的会话', async t => {
  const f = makeRouter(t)
  const ids = new Set(['dsh-im-session-live', 'im:telegram:dm:1700000000000:past', 'dsh-im-session-unknown', 'ordinary-adopted'])
  const members = {
    path: 'D:/chosen',
    get sessionIds() { return [...ids] },
    async attachSession(id) { ids.add(id) },
    async detachSession(id) { ids.delete(id) },
  }
  const entries = [
    ['dsh-im-session-live', true, {}],
    ['im:telegram:dm:1700000000000:past', true, { detached: true }],
    ['dsh-im-session-used', false, {}],
    ['dsh-im-session-unknown', undefined, {}],
    ['ordinary-adopted', true, { adopted: true }],
  ]
  for (const [sessionId, , flags] of entries) {
    f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: sessionId, title: '测试', cwd: members.path, updatedAt: '2026-01-01T00:00:00Z', ...flags })
  }
  f.ctx.get = name => name === 'workspaceRegistry' ? { list: () => [members] }
    : name === 'sessionController' ? { list: async () => ({ items: entries.map(([sessionId, blank]) => ({ sessionId, blank })) }) } : undefined
  await f.router.attachMappedSessions()
  await f.router.attachMappedSessions()
  assert.deepEqual([...ids].sort(), ['dsh-im-session-unknown', 'dsh-im-session-used', 'ordinary-adopted'])
  assert.equal(f.store.list().length, entries.length)
})

test('启动核对工作区成员时 sessionController 缺失安全降级并输出日志', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  f.store.upsert('dsh-im-session-test', { sessionId: 'dsh-im-session-test', channel: 'telegram', kind: 'dm', chatId: 'test', title: '测试', updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => undefined
  await f.router.attachMappedSessions()
  assert.ok(logs.some(msg => msg.includes('sessionController 未就绪或未提供 list 接口')))
})

test('摘除空白会话时若工作区未实现 detachSession 输出日志并不抛错', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'dsh-im-session-test'
  const members = {
    path: 'D:/chosen',
    sessionIds: [sessionId],
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'test', title: '测试', cwd: members.path, updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => name === 'workspaceRegistry' ? { list: () => [members] }
    : name === 'sessionController' ? { list: async () => ({ items: [{ sessionId, blank: true }] }) } : undefined
  await f.router.attachMappedSessions()
  assert.ok(logs.some(msg => msg.includes('未提供 detachSession 方法')))
})

test('恢复和打开空白频道会话不重新挂入工作区', async t => {
  const f = makeRouter(t)
  const attached = []
  const next = await f.router.rotate('telegram', 'dm', 'cold-draft', '新', { cwd: 'D:/chosen' })
  await f.router.disposeChannel('telegram')
  f.ctx.get = name => name === 'workspaceRegistry'
    ? { list: () => [{ path: 'D:/chosen', sessionIds: attached, async attachSession(id) { attached.push(id) } }] }
    : undefined
  assert.equal(await f.router.ensure(next.sessionId), true)
  assert.deepEqual(attached, [])
  assert.equal(f.router.lookup('telegram', 'dm', 'cold-draft').sessionId, next.sessionId)
})

test('创建中取消不替换当前绑定', async t => {
  const f = makeRouter(t)
  const old = await f.router.getOrCreate('wecom', 'dm', 'attach', '旧')
  const scope = new AbortController(), create = f.ctx.agents.create
  f.ctx.agents.create = async opts => { const result = await create(opts); scope.abort(); return result }
  await assert.rejects(f.router.rotate('wecom', 'dm', 'attach', '新', { signal: scope.signal }), { name: 'AbortError' })
  assert.equal(f.store.get('wecom:dm:attach').sessionId, old.sessionId)
})

test('索引写入失败保留原磁盘映射与内存绑定', async t => {
  const f = makeRouter(t)
  const old = await f.router.getOrCreate('wecom', 'dm', 'write', '旧')
  const flush = f.store.flush
  f.store.flush = () => { throw new Error('磁盘只读') }
  await assert.rejects(f.router.rotate('wecom', 'dm', 'write', '新'), /磁盘只读/)
  assert.equal(f.store.get('wecom:dm:write').sessionId, old.sessionId)
  assert.equal(f.router.lookup('wecom', 'dm', 'write').sessionId, old.sessionId)
  f.store.flush = flush
})

test('inspect 空数组时恢复权限仍读同步快照', async t => {
  const f = makeRouter(t)
  const old = await f.router.getOrCreate('wecom', 'dm', 'inspect-empty', '旧')
  await f.router.disposeChannel('wecom')
  const originalGet = f.ctx.get
  f.ctx.get = name => name === 'sessionController'
    ? { inspect: async () => ({ events: [] }) }
    : originalGet?.(name)
  const session = { id: old.sessionId, snapshotEvents: () => [{ type: 'permission/preset', data: {} }] }
  f.ctx.agents.resume = async opts => {
    await opts.setup({ agent: { session } })
    return { agent: { session }, async dispose() {} }
  }
  const before = f.permissionSelections.length
  await f.router.getOrCreate('wecom', 'dm', 'inspect-empty', '继续')
  assert.equal(f.permissionSelections.length - before, 0)
})

test('恢复权限优先 inspect，不读同步快照', async t => {
  const f = makeRouter(t)
  const old = await f.router.getOrCreate('wecom', 'dm', 'inspect-permission', '旧')
  await f.router.disposeChannel('wecom')
  const originalGet = f.ctx.get
  f.ctx.get = name => name === 'sessionController'
    ? { inspect: async id => { assert.equal(id, old.sessionId); return { events: [{ type: 'permission/preset', data: {} }] } } }
    : originalGet?.(name)
  f.ctx.agents.resume = async opts => {
    await opts.setup({ agent: { session: { id: old.sessionId, snapshotEvents: () => [] } } })
    return { agent: { session: { id: old.sessionId } }, async dispose() {} }
  }
  const before = f.permissionSelections.length
  await f.router.getOrCreate('wecom', 'dm', 'inspect-permission', '继续')
  assert.equal(f.permissionSelections.length - before, 0)
})

for (const type of ['permission/preset', 'sandbox/mode', 'approval/policy', 'legacy']) {
  test(`恢复会话权限 ${type} 不被账号默认覆盖，旧空记录补默认`, async t => {
    const f = makeRouter(t)
    const old = await f.router.getOrCreate('wecom', 'dm', 'permissions', '旧')
    await f.router.disposeChannel('wecom')
    const session = { id: old.sessionId, snapshotEvents: () => type === 'legacy' ? [] : [{ type, data: {} }] }
    f.ctx.agents.resume = async opts => {
      await opts.setup({ agent: { session } })
      return { agent: { session }, async dispose() {} }
    }
    const before = f.permissionSelections.length
    await f.router.getOrCreate('wecom', 'dm', 'permissions', '继续')
    assert.equal(f.permissionSelections.length - before, type === 'legacy' ? 1 : 0)
  })
}

test('取消的换绑不改当前映射', async t => {
  const f = makeRouter(t)
  const old = await f.router.getOrCreate('wecom', 'dm', 'cancel-bind', '旧')
  const scope = new AbortController()
  scope.abort()
  await assert.rejects(f.router.bind('wecom', 'dm', 'cancel-bind', 'forked', '分叉', {}, 'D:/chosen', scope.signal), { name: 'AbortError' })
  assert.equal(f.router.lookup('wecom', 'dm', 'cancel-bind').sessionId, old.sessionId)
})

test('普通消息按发送方式选择 followup 或 steer，旧宿主无 steer 时回落排队', async t => {
  const { router } = makeRouter(t)
  const binding = await router.getOrCreate('wecom', 'dm', 'send-mode', '任务')
  const calls = []
  binding.handle.agent.followup = message => calls.push(['followup', message])
  binding.handle.agent.steer = message => calls.push(['steer', message])
  const message = { id: 'm1', role: 'user', content: [{ type: 'text', text: '补一句' }] }

  // 缺省与显式 queue 保持既有排队语义。
  router.followup(binding, message)
  router.followup(binding, message, 'queue')
  assert.deepEqual(calls.map(([kind]) => kind), ['followup', 'followup'])

  calls.length = 0
  router.followup(binding, message, 'steer')
  assert.deepEqual(calls, [['steer', message]])

  // 宿主 Agent 没有 next-step 注入能力时，插话设置回落为排队，消息不丢失。
  calls.length = 0
  delete binding.handle.agent.steer
  router.followup(binding, message, 'steer')
  assert.deepEqual(calls, [['followup', message]])
})

test('启动核对冷会话：若 host list 未标记 blank 但在工作区中，sessionQuery 验证无 turn/start 则判定为 blank 并摘除', async t => {
  const f = makeRouter(t)
  const sessionId = 'im:telegram:dm:1700000000000:cold-blank'
  const detached = []
  let disposed = false
  const members = {
    path: 'D:/chosen',
    sessionIds: [sessionId],
    async detachSession(id) {
      detached.push(id)
      members.sessionIds = members.sessionIds.filter(x => x !== id)
    },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'test', title: '冷草稿', cwd: members.path, updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => {
    if (name === 'workspaceRegistry') return { list: () => [members] }
    if (name === 'sessionController') return { list: async () => ({ items: [{ sessionId, blank: false }] }) }
    if (name === 'sessionQuery') {
      return {
        async observeSession(id) {
          assert.equal(id, sessionId)
          return {
            events: [{ type: 'session/created' }],
            [Symbol.dispose]() { disposed = true },
          }
        },
      }
    }
    return undefined
  }
  await f.router.attachMappedSessions()
  assert.deepEqual(detached, [sessionId])
  assert.equal(disposed, true)
})

test('启动核对冷会话：若 sessionQuery 发现包含 turn/start，判定非空白并保留在工作区', async t => {
  const f = makeRouter(t)
  const sessionId = 'im:telegram:dm:1700000000000:cold-active'
  const detached = []
  let disposed = false
  const members = {
    path: 'D:/chosen',
    sessionIds: [sessionId],
    async detachSession(id) { detached.push(id) },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'test', title: '有对话', cwd: members.path, updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => {
    if (name === 'workspaceRegistry') return { list: () => [members] }
    if (name === 'sessionController') return { list: async () => ({ items: [{ sessionId, blank: false }] }) }
    if (name === 'sessionQuery') {
      return {
        async observeSession(id) {
          return {
            events: [{ type: 'session/created' }, { type: 'turn/start' }],
            [Symbol.dispose]() { disposed = true },
          }
        },
      }
    }
    return undefined
  }
  await f.router.attachMappedSessions()
  assert.deepEqual(detached, [])
  assert.equal(disposed, true)
})

test('启动核对冷会话：sessionQuery 异常时安全记录日志并降级，不阻断对齐流程', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'im:telegram:dm:1700000000000:cold-error'
  const detached = []
  const members = {
    path: 'D:/chosen',
    sessionIds: [sessionId],
    async detachSession(id) { detached.push(id) },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'test', title: '测试', cwd: members.path, updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => {
    if (name === 'workspaceRegistry') return { list: () => [members] }
    if (name === 'sessionController') return { list: async () => ({ items: [{ sessionId, blank: false }] }) }
    if (name === 'sessionQuery') {
      return {
        async observeSession() {
          throw new Error('disk read failed')
        },
      }
    }
    return undefined
  }
  await f.router.attachMappedSessions()
  assert.deepEqual(detached, [])
  assert.ok(logs.some(msg => msg.includes('无法读取会话') && msg.includes('disk read failed')))
})

test('0.4.0 工作区无 path 字段时通过 environments.mainDirectory 挂载会话并在异常环境时安全跳过', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'im:telegram:dm:1700000000000:env-v3'
  const attached = []
  const broken = { id: 'w-broken', defaultEnvironmentId: 'missing-env', sessionIds: [], async attachSession(id) { attached.push(['broken', id]) } }
  const target = { id: 'w-target', defaultEnvironmentId: 'env-target', sessionIds: [], async attachSession(id) { attached.push(['target', id]) } }
  const registry = {
    list: () => [broken, target],
    environments: {
      mainDirectory(id) {
        if (id === 'env-target') return 'D:/chosen-v3'
        throw new Error(`unknown env ${String(id)}`)
      },
    },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'env-v3', title: 'v3', cwd: 'D:/chosen-v3/', updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => name === 'workspaceRegistry' ? registry
    : name === 'sessionController' ? { list: async () => ({ items: [{ sessionId, blank: false }] }) } : undefined
  await f.router.attachMappedSessions()
  assert.deepEqual(attached, [['target', sessionId]])
  assert.ok(logs.some(msg => msg.includes('已把') && msg.includes('D:/chosen-v3')))
})

test('0.4.0 轮换采用会话时通过 environments.mainDirectory 解析工作区目录', async t => {
  const f = makeRouter(t)
  const sessionId = 'adopted-env-v3'
  let createdCwd
  f.ctx.agents.create = async opts => {
    createdCwd = opts.meta?.cwd
    return createHandle(opts.sessionId)
  }
  f.store.upsert('telegram:dm:adopted-v3', {
    sessionId,
    channel: 'telegram',
    kind: 'dm',
    chatId: 'adopted-v3',
    title: 'adopted',
    adopted: true,
    updatedAt: '2026-01-01T00:00:00Z',
  })
  const registry = {
    list: () => [{ id: 'w-v3', defaultEnvironmentId: 'env-v3', sessionIds: [sessionId] }],
    environments: {
      mainDirectory: id => id === 'env-v3' ? 'D:/adopted-v3' : undefined,
    },
  }
  f.ctx.get = name => name === 'workspaceRegistry' ? registry : undefined
  await f.router.rotate('telegram', 'dm', 'adopted-v3', 'adopted')
  assert.equal(createdCwd, 'D:/adopted-v3')
})

test('0.4.0 摘除无 detachSession 方法的工作区空白会话时日志使用 environments.mainDirectory', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'im:telegram:dm:1700000000000:no-detach-v3'
  const registry = {
    list: () => [{ id: 'w-v3', defaultEnvironmentId: 'env-v3', sessionIds: [sessionId] }],
    environments: {
      mainDirectory: id => id === 'env-v3' ? 'D:/no-detach-v3' : undefined,
    },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'no-detach-v3', title: '测试', cwd: 'D:/no-detach-v3', updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => name === 'workspaceRegistry' ? registry
    : name === 'sessionController' ? { list: async () => ({ items: [{ sessionId, blank: true }] }) } : undefined
  await f.router.attachMappedSessions()
  assert.ok(logs.some(msg => msg.includes('D:/no-detach-v3') && msg.includes('未提供 detachSession 方法')))
})

test('0.4.0 无 cwd 历史会话在首项工作区环境异常时不得误挂载到异常工作区', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'im:telegram:dm:1700000000000:nocwd-v3'
  const attached = []
  const broken = { id: 'w-broken', defaultEnvironmentId: 'missing-env', sessionIds: [], async attachSession(id) { attached.push(['broken', id]) } }
  const healthy = { id: 'w-healthy', defaultEnvironmentId: 'env-healthy', sessionIds: [], async attachSession(id) { attached.push(['healthy', id]) } }
  const registry = {
    list: () => [broken, healthy],
    environments: {
      mainDirectory(id) {
        if (id === 'env-healthy') return 'D:/healthy-v3'
        throw new Error(`unknown env ${String(id)}`)
      },
    },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'nocwd-v3', title: 'nocwd', updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => name === 'workspaceRegistry' ? registry
    : name === 'sessionController' ? { list: async () => ({ items: [{ sessionId, blank: false }] }) } : undefined
  await f.router.attachMappedSessions()
  assert.deepEqual(attached, [['healthy', sessionId]])
  assert.ok(logs.some(msg => msg.includes('无法解析工作区环境 missing-env')))
  assert.ok(logs.some(msg => msg.includes('已把') && msg.includes('D:/healthy-v3')))
})

test('0.4.0 无 cwd 历史会话在全部工作区环境异常时拒绝挂载并记录日志', async t => {
  const f = makeRouter(t)
  const logs = []
  f.router.log = msg => logs.push(msg)
  const sessionId = 'im:telegram:dm:1700000000000:all-broken-v3'
  const attached = []
  const broken = { id: 'w-broken', defaultEnvironmentId: 'missing-env', sessionIds: [], async attachSession(id) { attached.push(['broken', id]) } }
  const registry = {
    list: () => [broken],
    environments: {
      mainDirectory(id) { throw new Error(`unknown env ${String(id)}`) },
    },
  }
  f.store.upsert(sessionId, { sessionId, channel: 'telegram', kind: 'dm', chatId: 'all-broken-v3', title: 'all-broken', updatedAt: '2026-01-01T00:00:00Z' })
  f.ctx.get = name => name === 'workspaceRegistry' ? registry
    : name === 'sessionController' ? { list: async () => ({ items: [{ sessionId, blank: false }] }) } : undefined
  await f.router.attachMappedSessions()
  assert.deepEqual(attached, [])
  assert.ok(logs.some(msg => msg.includes('无法解析工作区环境 missing-env')))
  assert.ok(logs.some(msg => msg.includes('挂载会话失败')))
})
