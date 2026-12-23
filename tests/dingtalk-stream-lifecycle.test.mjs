import test from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { createDingtalkChannel } from '../lib/channels/dingtalk.js'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

// 通过 dingtalk-stream 真实路径解析其传递依赖 ws，避免新增开发依赖。
const req = createRequire(realpathSync(new URL('../node_modules/dingtalk-stream/package.json', import.meta.url)))
const { WebSocketServer } = req('ws')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(fn, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await sleep(25)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

async function createMockStreamServer() {
  const server = createServer()
  const wss = new WebSocketServer({ server, autoPong: false })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const state = {
    url: `ws://127.0.0.1:${port}/stream`,
    dropPong: false,
    connections: [],
    acks: [],
    pings: 0,
  }
  wss.on('connection', ws => {
    const rec = { ws, pings: 0, closed: false }
    state.connections.push(rec)
    ws.send(JSON.stringify({ type: 'SYSTEM', headers: { topic: 'REGISTERED' }, data: '{}' }))
    ws.on('ping', () => {
      rec.pings++
      state.pings++
      if (!state.dropPong) ws.pong()
    })
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString())
      state.acks.push(msg)
    })
    ws.on('close', () => { rec.closed = true })
  })
  return {
    state,
    close: async () => {
      for (const rec of state.connections) rec.ws.terminate()
      await new Promise(resolve => wss.close(resolve))
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function patchClient(state, getEndpointImpl) {
  const origGetEndpoint = DWClient.prototype.getEndpoint
  const origConnect = DWClient.prototype._connect
  DWClient.prototype.getEndpoint = async function () {
    this.reconnectBaseInterval = 120
    this.reconnectMaxInterval = 240
    if (getEndpointImpl) return getEndpointImpl.call(this, state)
    this.dw_url = state.url
    return this
  }
  DWClient.prototype._connect = function () {
    // 仅缩短周期加速测试，不改变心跳/重连状态机逻辑。
    this.heartbeat_interval = 180
    this.reconnectBaseInterval = 120
    this.reconnectMaxInterval = 240
    return origConnect.call(this)
  }
  return () => {
    DWClient.prototype.getEndpoint = origGetEndpoint
    DWClient.prototype._connect = origConnect
  }
}

test('Dingtalk real DWClient keeps alive, recovers from half-open pong loss, ACKs disconnect, deduplicates robot callbacks, and stops cleanly', async () => {
  const mock = await createMockStreamServer()
  const restore = patchClient(mock.state)
  const logs = []
  const received = []
  const channel = createDingtalkChannel({ clientId: 'bot', clientSecret: 'secret' }, line => logs.push(line))
  channel.setMessageHandler(msg => { received.push(msg) })
  try {
    // 1. 正常 ping/pong 稳定保持单连接
    await channel.start()
    assert.equal(channel.status(), 'Stream 已连接')
    await waitFor(() => mock.state.pings >= 3, 2_000, 'initial ping/pong >= 3')
    assert.equal(mock.state.connections.length, 1)

    // 2. 模拟半开连接（不回 pong）：自动 terminate 并重连，恢复 pong 后旧定时器不互杀
    mock.state.dropPong = true
    await waitFor(() => mock.state.connections.length >= 2, 3_000, 'half-open reconnect')
    mock.state.dropPong = false
    await waitFor(() => channel.status() === 'Stream 已连接', 2_000, 'status restored after half-open')
    const countAfterHalfOpen = mock.state.connections.length
    const pingsBefore = mock.state.connections.at(-1).pings
    await sleep(750) // ~4 个心跳周期：只应维持单连接，且不应有多重定时器叠加
    assert.equal(mock.state.connections.length, countAfterHalfOpen)
    const pingsDelta = mock.state.connections.at(-1).pings - pingsBefore
    assert.ok(pingsDelta >= 2 && pingsDelta <= 6, `unexpected ping count after reconnect: ${pingsDelta}`)

    // 3. 服务端下发 SYSTEM/disconnect：先回 code=200 ACK，再关闭重连，且观测到本次独立的状态变更日志
    const prevCount = mock.state.connections.length
    const disconnectLogStart = logs.length
    mock.state.connections.at(-1).ws.send(JSON.stringify({
      type: 'SYSTEM',
      headers: { topic: 'disconnect', messageId: 'disc-1' },
      data: JSON.stringify({ reason: 'maintenance' }),
    }))
    await waitFor(() => mock.state.acks.some(m => m.headers?.topic === 'disconnect' && m.code === 200), 2_000, 'disconnect ACK')
    await waitFor(() => mock.state.connections.length > prevCount, 3_000, 'reconnect after server disconnect')
    await waitFor(() => channel.status() === 'Stream 已连接', 2_000, 'status restored after disconnect')
    const disconnectLogs = logs.slice(disconnectLogStart)
    assert.ok(disconnectLogs.some(line => line.includes('重连中 -> Stream 已连接')), `expected reconnect transition log for server disconnect, got: ${JSON.stringify(disconnectLogs)}`)

    // 4. TOPIC_ROBOT 回调立即回 socketCallBackResponse ACK，且相同 messageId 重投只触发一次 handler
    const latestWs = mock.state.connections.at(-1).ws
    const frame = {
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: { topic: TOPIC_ROBOT, messageId: 'robot-cb-1', contentType: 'application/json' },
      data: JSON.stringify({ msgtype: 'text', text: { content: 'hi' }, senderStaffId: 'u1', conversationType: '1', msgId: 'm1' }),
    }
    latestWs.send(JSON.stringify(frame))
    await waitFor(() => received.length === 1, 2_000, 'first robot callback delivered')
    await waitFor(() => mock.state.acks.filter(m => m.headers?.messageId === 'robot-cb-1' && m.code === 200).length === 1, 2_000, 'first robot ACK')
    latestWs.send(JSON.stringify(frame))
    await waitFor(() => mock.state.acks.filter(m => m.headers?.messageId === 'robot-cb-1' && m.code === 200).length === 2, 2_000, 'duplicate robot ACK')
    await sleep(100)
    assert.equal(received.length, 1, 'duplicate TOPIC_ROBOT messageId must not re-enter handler')

    // 5. stop() 后状态为已停止，不再产生重连
    const countBeforeStop = mock.state.connections.length
    await channel.stop()
    assert.equal(channel.status(), '已停止')
    await sleep(600)
    assert.equal(mock.state.connections.length, countBeforeStop)
    assert.equal(channel.status(), '已停止')
  } finally {
    await channel.stop()
    restore()
    await mock.close()
  }
})

test('Dingtalk real DWClient logs recovery without status polling after initial getEndpoint failure', async () => {
  const mock = await createMockStreamServer()
  let attempts = 0
  const restore = patchClient(mock.state, async function (state) {
    attempts++
    if (attempts === 1) throw new Error('gateway down')
    this.dw_url = state.url
    return this
  })
  const logs = []
  const channel = createDingtalkChannel({ clientId: 'bot', clientSecret: 'secret' }, line => logs.push(line))
  try {
    await channel.start()
    assert.equal(channel.status(), '重连中')
    assert.ok(logs.every(line => !line.includes('Stream 已连接')), `should not log connected on retry: ${JSON.stringify(logs)}`)
    // 不主动轮询 channel.status()，验证后台观察定时器会记录自愈恢复日志
    await waitFor(() => logs.some(line => line.includes('重连中 -> Stream 已连接')), 4_000, 'background recovery log')
    assert.equal(channel.status(), 'Stream 已连接')
  } finally {
    await channel.stop()
    restore()
    await mock.close()
  }
})
