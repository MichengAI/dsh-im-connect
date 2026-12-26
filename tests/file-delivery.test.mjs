import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { FileDelivery, filesForReply } from '../lib/engine/file-delivery.js'

function fixture(paths = ['D:\\outside\\报告.pdf']) {
  const events = [{ type: 'turn/start', data: { turn: 1 } }]
  events.push({ type: 'deliverables/presented', data: { turn: 1, files: paths.map(path => ({ path })) } })
  const closing = { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: 'Done' }] } } }
  events.push(closing)
  events.forEach((event, seq) => { event.seq = seq })
  return { events, closing, session: { id: 'im:s', header: { cwd: 'D:\\workspace' }, snapshotEvents: () => events } }
}
function delivery(t, readAll, options = {}) {
  const files = [], messages = [], reads = []
  const host = { get(name) {
    if (name === 'workspaceFiles') return { readAll: async (...args) => { reads.push(args); return readAll ? readAll(...args) : { data: Buffer.from('report').toString('base64'), offset: 0, eof: true } } }
    if (name === 'settings') return { get: () => ({ preference: options.locale }) }
    if (name === 'sessionController') return options.sessionController
  } }
  const channel = { id: 'test', sendFile: async (id, file) => files.push({ id, ...file }), send: async (id, text) => messages.push(text) }
  const sender = new FileDelivery(host, () => {})
  t.after(() => sender.dispose())
  return { sender, channel, files, messages, reads, target: () => ({ channel, chatId: 'chat' }) }
}

test('找不到 closing 身份时仍按回合回传', () => {
  const f = fixture()
  const clone = { type: f.closing.type, surfaceOp: f.closing.surfaceOp, data: f.closing.data }
  assert.deepEqual(filesForReply(f.events, clone).paths, ['D:\\outside\\报告.pdf'])
})

test('回传用活日志，忽略 inspect 的空存储前缀', async t => {
  const f = fixture()
  const s = delivery(t, undefined, {
    sessionController: { inspect: async () => ({ events: [] }) },
  })
  await s.sender.deliver(f.session, f.closing, s.target)
  assert.equal(s.files.length, 1)
})

test('普通 write/edit 工具修改不自动作为交付物，只有 present 才回传', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { turn: 1, callId: '1', name: 'write', arguments: JSON.stringify({ file_path: 'C:\\secret.md', content: 'note' }) } },
    { seq: 2, type: 'tool/result', surfaceOp: 'append', data: { turn: 1, message: { source: { callId: '1' }, content: [{ type: 'tool-result', isError: false }] } } },
    { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { content: [{ type: 'text', text: 'Done' }] } } },
  ]
  assert.deepEqual(filesForReply(events, events[3]).paths, [])
})

test('present 交付物合并去重，任意正文路径不回传', () => {
  const f = fixture(['one.txt', 'one.txt'])
  f.events.splice(-1, 0, { type: 'deliverables/presented', data: { turn: 1, files: [{ path: 'existing.pdf' }, { path: 'one.txt' }] } })
  f.closing.data.message.content[0].text = 'C:\\secret.txt'
  assert.deepEqual(filesForReply(f.events, f.closing).paths, ['one.txt', 'existing.pdf'])
})
for (const mode of ['interrupted', 'replacement', 'tool-call', 'missing-turn']) test(`不在 ${mode} 助手事件回传`, () => {
  const f = fixture()
  if (mode === 'interrupted') f.closing.data.interrupted = true
  if (mode === 'replacement') f.closing.surfaceOp = 'replace'
  if (mode === 'tool-call') f.closing.data.message.content.push({ type: 'tool-call' })
  if (mode === 'missing-turn') delete f.closing.data.turn
  assert.equal(filesForReply(f.events, f.closing), undefined)
})
test('新回合不重发历史文件，按事件 turn 归属而非相邻 start 推测', () => {
  const f = fixture()
  f.events.splice(-1, 0, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(filesForReply(f.events, f.closing).paths.length, 1)
  f.closing.data.turn = 2
  assert.deepEqual(filesForReply(f.events, f.closing).paths, [])
})
test('write 绝对路径与 present 相对路径只回传一次，下一回合允许再发', async t => {
  const cwd = resolve('workspace')
  const absolute = resolve(cwd, 'demo.txt')
  const f = fixture([absolute]), s = delivery(t)
  f.session.header.cwd = cwd
  f.events.splice(-1, 0, { type: 'deliverables/presented', data: { turn: 1, files: [{ path: './demo.txt' }, { path: 'sub/../demo.txt' }] } })
  await Promise.all([s.sender.deliver(f.session, f.closing, s.target), s.sender.deliver(f.session, f.closing, s.target)])
  assert.equal(s.files.length, 1)
  assert.equal(s.reads.length, 1)
  assert.equal(s.reads[0][1], absolute)
  const next = fixture(['demo.txt'])
  next.session.header.cwd = cwd
  for (const event of next.events) if (event.data?.turn) event.data.turn = 2
  await s.sender.deliver(next.session, next.closing, s.target)
  assert.equal(s.files.length, 2)
})

test('不同目录的同名文件仍分别回传', async t => {
  const f = fixture(['one/demo.txt', 'two/demo.txt']), s = delivery(t)
  await s.sender.deliver(f.session, f.closing, s.target)
  assert.equal(s.files.length, 2)
})

test('工作区外路径原样交给 Chat 服务；并发重复事件只发一次', async t => {
  const f = fixture(), s = delivery(t)
  await Promise.all([s.sender.deliver(f.session, f.closing, s.target), s.sender.deliver(f.session, f.closing, s.target)])
  assert.equal(s.files.length, 1)
  assert.equal(s.files[0].name, '报告.pdf')
  assert.equal(Buffer.from(s.files[0].data).toString(), 'report')
  assert.deepEqual(s.reads[0].slice(0, 2), [{ sessionId: 'im:s', workspaceRoot: 'D:\\workspace' }, 'D:\\outside\\报告.pdf'])
})
for (const mode of ['denied', 'incomplete']) test(`Chat ${mode} 不发字节且继续下一个文件，失败回复国际化`, async t => {
  const f = fixture(['bad.pdf', 'good.pdf'])
  const s = delivery(t, async (_, path) => {
    if (path === 'bad.pdf') {
      if (mode === 'denied') throw new Error('denied')
      return { data: 'eA==', offset: 0, eof: false }
    }
    return { data: 'eA==', offset: 0, eof: true }
  }, { locale: 'en' })
  await s.sender.deliver(f.session, f.closing, s.target)
  assert.deepEqual(s.files.map(f => f.name), ['good.pdf'])
  assert.match(s.messages[0], /Could not send "bad.pdf"/)
})
for (const mode of ['rebind', 'dispose']) test(`读取途中 ${mode} 不回传`, async t => {
  const f = fixture()
  let release, entered
  const ready = new Promise(r => { entered = r })
  const s = delivery(t, () => { entered(); return new Promise(r => { release = r }) })
  let active = true
  const work = s.sender.deliver(f.session, f.closing, () => active ? s.target() : undefined)
  await ready
  if (mode === 'rebind') active = false
  else s.sender.dispose()
  release({ data: 'eA==', offset: 0, eof: true })
  await work
  assert.equal(s.files.length, 0)
  assert.equal(s.messages.length, 0)
})
test('0.1.7 用 workspaceFiles.readBytes 读完整文件，data 可以是原始字节', async t => {
  const f = fixture(), reads = []
  const sender = new FileDelivery({
    get(name) {
      if (name !== 'workspaceFiles') return
      return {
        readBytes: async (scope, path, options, signal) => {
          reads.push({ scope, path, options, aborted: signal.aborted })
          return { data: Buffer.from('bytes-file'), offset: 0, eof: true }
        },
      }
    },
  }, () => {})
  t.after(() => sender.dispose())
  const files = []
  const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => files.push(file) }
  await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
  assert.equal(files.length, 1)
  assert.equal(Buffer.from(files[0].data).toString(), 'bytes-file')
  assert.deepEqual(reads[0].scope, { sessionId: 'im:s', workspaceRoot: 'D:\\workspace' })
  assert.deepEqual(reads[0].options, {})
})

test('readBytes 不带 range 时缺 eof/offset 仍按完整文件回传', async t => {
  const f = fixture()
  const sender = new FileDelivery({
    get(name) {
      if (name !== 'workspaceFiles') return
      return { readBytes: async () => ({ data: Buffer.from('bytes-only') }) }
    },
  }, () => {})
  t.after(() => sender.dispose())
  const files = []
  const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => files.push(file) }
  await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
  assert.equal(files.length, 1)
  assert.equal(Buffer.from(files[0].data).toString(), 'bytes-only')
})

test('旧宿主基于 fs 完整读取，拒绝符号链接与超限文件', async () => {
  const f = fixture(), sent = []
  let type = 'file', size = 4
  const fs = { lstat: async () => ({ type }), resolve: async path => path, stat: async () => ({ type, size }), readBytes: async (_, signal, max) => { assert.equal(max, 32 * 1024 * 1024); return Buffer.from('file') } }
  for (const mode of ['ok', 'symlink', 'large']) {
    type = mode === 'symlink' ? 'symlink' : 'file'; size = mode === 'large' ? 33 * 1024 * 1024 : 4
    const sender = new FileDelivery({ get: n => n === 'fs' ? fs : undefined }, () => {})
    const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => sent.push(file) }
    await sender.deliver(f.session, f.closing, () => ({ chatId: 'c', channel }))
    sender.dispose()
  }
  assert.equal(sent.length, 1)
})
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'

test('0.4.0-alpha.1 scopeOf 返回 workspaceRoot 时沿用旧 readBytes 字符串路径签名', async t => {
  const f = fixture(['sub/report.pdf']), reads = []
  const scope = { sessionId: 'im:s', workspaceRoot: 'D:\\a1-workspace' }
  const sender = new FileDelivery({
    get(name) {
      if (name !== 'workspaceFiles') return
      return {
        scopeOf: async () => scope,
        readBytes: async (sc, path, options) => {
          reads.push({ scope: sc, path, options })
          return { data: Buffer.from('a1-bytes'), offset: 0, eof: true }
        },
      }
    },
  }, () => {})
  t.after(() => sender.dispose())
  const files = []
  const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => files.push(file) }
  await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
  assert.equal(files.length, 1)
  assert.equal(Buffer.from(files[0].data).toString(), 'a1-bytes')
  assert.deepEqual(reads[0], { scope, path: 'sub/report.pdf', options: {} })
})

test('0.4.0-alpha.2 通过 scopeOf 获取授权范围并向 readBytes 传绝对路径与 hostId', async t => {
  const f = fixture(['sub/report.pdf', 'D:\\outside\\绝对.pdf']), calls = []
  f.events.splice(1, 0, { seq: 1, type: 'deliverables/presented', data: { turn: 1, files: [{ path: 'sub/report.pdf' }, { path: 'D:\\outside\\绝对.pdf' }] } })
  const scope = { sessionId: 'im:s', roots: [{ host: { kind: 'local' }, rootDir: 'D:\\authoritative' }] }
  const sender = new FileDelivery({
    get(name) {
      if (name !== 'workspaceFiles') return
      return {
        scopeOf: async (id) => { calls.push({ op: 'scopeOf', id }); return scope },
        readBytes: async (sc, location, options, signal) => {
          calls.push({ op: 'readBytes', scope: sc, location, options, aborted: signal.aborted })
          return { data: Buffer.from(`content:${location.path}`), offset: 0, eof: true }
        },
      }
    },
  }, () => {})
  t.after(() => sender.dispose())
  const files = []
  const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => files.push(file) }
  await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
  assert.equal(files.length, 2)
  assert.equal(Buffer.from(files[0].data).toString(), 'content:D:\\authoritative\\sub\\report.pdf')
  assert.equal(Buffer.from(files[1].data).toString(), 'content:D:\\outside\\绝对.pdf')
  assert.deepEqual(calls.find(c => c.op === 'scopeOf'), { op: 'scopeOf', id: 'im:s' })
  const reads = calls.filter(c => c.op === 'readBytes')
  assert.deepEqual(reads[0].scope, scope)
  assert.deepEqual(reads[0].location, { path: 'D:\\authoritative\\sub\\report.pdf' })
  assert.deepEqual(reads[0].options, {})
  assert.deepEqual(reads[1].location, { path: 'D:\\outside\\绝对.pdf' })
})

test('0.4.0-alpha.2 远程 exec-host 会话透传 hostId 并按 POSIX 解析相对路径', async t => {
  const f = fixture(['out/报告.pdf']), reads = []
  f.session.header.cwd = '/home/dev/proj'
  const scope = { sessionId: 'im:s', roots: [{ host: { kind: 'exec-host', id: 'ssh-dev' }, rootDir: '/home/dev/proj' }] }
  const sender = new FileDelivery({
    get(name) {
      if (name !== 'workspaceFiles') return
      return {
        scopeOf: async () => scope,
        readBytes: async (sc, location, options) => {
          reads.push({ scope: sc, location, options })
          return { data: Buffer.from('remote-bytes'), offset: 0, eof: true }
        },
      }
    },
  }, () => {})
  t.after(() => sender.dispose())
  const files = []
  const channel = { id: 'test', send: async () => {}, sendFile: async (_, file) => files.push(file) }
  await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
  assert.equal(files.length, 1)
  assert.equal(Buffer.from(files[0].data).toString(), 'remote-bytes')
  assert.deepEqual(reads[0], { scope, location: { path: '/home/dev/proj/out/报告.pdf', hostId: 'ssh-dev' }, options: {} })
})

test('0.4.0-alpha.2 scopeOf 缺失或存在歧义多根时拒绝读取并提示失败', async t => {
  for (const mode of ['undefined', 'empty', 'ambiguous-local', 'ambiguous-remote']) {
    const f = fixture([mode === 'ambiguous-remote' ? '/abs/file.pdf' : 'rel/file.pdf'])
    let readCalled = false
    const errors = []
    const scope =
      mode === 'undefined' ? undefined
        : mode === 'empty' ? { sessionId: 'im:s', roots: [] }
          : mode === 'ambiguous-local'
            ? { sessionId: 'im:s', roots: [{ host: { kind: 'local' }, rootDir: 'D:\\a' }, { host: { kind: 'local' }, rootDir: 'D:\\b' }] }
            : { sessionId: 'im:s', roots: [{ host: { kind: 'exec-host', id: 'h1' }, rootDir: '/a' }, { host: { kind: 'exec-host', id: 'h2' }, rootDir: '/a' }] }
    const sender = new FileDelivery({
      get(name) {
        if (name !== 'workspaceFiles') return
        return {
          scopeOf: async () => scope,
          readBytes: async () => { readCalled = true; return { data: Buffer.from('bad'), offset: 0, eof: true } },
        }
      },
    }, () => {})
    t.after(() => sender.dispose())
    const files = []
    const channel = { id: 'test', send: async (_, text) => errors.push(text), sendFile: async (_, file) => files.push(file) }
    const ok = await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'c' }))
    assert.equal(ok, false, mode)
    assert.equal(readCalled, false, mode)
    assert.equal(files.length, 0, mode)
    assert.equal(errors.length, 1, mode)
  }
})

test('真实宿主文件服务读取工作区外文件并拒绝目录', { skip: !process.env.DSH_FILE_CONTRACT_ROOT }, async t => {
  const root = process.env.DSH_FILE_CONTRACT_ROOT
  const { readFile } = await import('node:fs/promises')
  const { version } = JSON.parse(await readFile(join(root, 'dsh-fs-local/package.json'), 'utf8'))
  const { Context } = await import(pathToFileURL(join(root, 'cordis/lib/index.js')).href)
  const { LocalFileSystem } = await import(pathToFileURL(join(root, 'dsh-fs-local/lib/index.js')).href)
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join((await import('node:os')).tmpdir(), 'im-host-file-'))
  const cwd = join(dir, 'workspace')
  await mkdir(cwd)
  const path = join(dir, 'outside.pdf')
  await writeFile(path, 'real-host-bytes')
  const ctx = new Context()
  const fs = new LocalFileSystem(ctx, LocalFileSystem.Config({ cwd }))
  let workspaceFiles
  if (version !== '0.1.2-rc.1') {
    const { WorkspaceFiles } = await import(pathToFileURL(join(root, 'dsh-api-workspace-files/lib/index.js')).href)
    workspaceFiles = new WorkspaceFiles(ctx, WorkspaceFiles.Config({}))
    if (typeof workspaceFiles.scopeOf === 'function') {
      // 0.4.0-alpha.2+ 通过 scopeOf 解析 live Session 根与执行主机授权。
      ctx.provide('sessions')
      ctx.set('sessions', { get: id => id === 'im:s' ? { id, seq: 0 } : undefined })
      ctx.provide('sandboxPolicy')
      ctx.set('sandboxPolicy', { workspaceRoot: cwd, resolve: () => ({ workspaceRoot: cwd }) })
    }
  }
  const sent = [], errors = []
  const sender = new FileDelivery({ get: name => name === 'fs' ? fs : name === 'workspaceFiles' ? workspaceFiles : undefined }, () => {})
  const channel = { id: 'test', sendFile: async (_, file) => sent.push(file), send: async (_, text) => errors.push(text) }
  try {
    const f = fixture([path, cwd])
    f.session.header.cwd = cwd
    await sender.deliver(f.session, f.closing, () => ({ channel, chatId: 'chat' }))
    assert.equal(sent.length, 1)
    assert.equal(Buffer.from(sent[0].data).toString(), 'real-host-bytes')
    assert.equal(errors.length, 1)
  } finally { sender.dispose(); await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) }
})
