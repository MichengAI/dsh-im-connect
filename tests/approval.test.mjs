import assert from 'node:assert/strict'
import test from 'node:test'
import { ApprovalBroker, buildApprovalPrompt, summarizeApprovalArguments } from '../lib/engine/approval.js'
import { withReplyLocale } from '../lib/engine/command-locale.js'

test('ApprovalBroker 只在审批详情完整展示后接受决定', async () => {
  const broker = new ApprovalBroker()
  const pending = broker.wait('session')

  assert.equal(broker.has('session'), true)
  assert.equal(broker.isReady('session'), false)
  assert.equal(broker.answer('session', true), false)
  assert.equal(broker.activate('session'), true)
  assert.equal(broker.answer('session', true), true)
  assert.equal(await pending, 'allow')
})

test('ApprovalBroker 响应 AbortSignal 并清理等待', async () => {
  const broker = new ApprovalBroker()
  const controller = new AbortController()
  const pending = broker.wait('session', undefined, controller.signal)
  controller.abort()

  assert.equal(await pending, undefined)
  assert.equal(broker.has('session'), false)
})

test('ApprovalBroker 到期返回 timeout，取消和中止不是超时', async () => {
  const broker = new ApprovalBroker()
  const timed = broker.wait('timed', 15)
  const controller = new AbortController()
  const aborted = broker.wait('aborted', 1_000, controller.signal)
  controller.abort()
  const cancelled = broker.wait('cancelled', 1_000)
  assert.equal(broker.cancel('cancelled'), true)

  assert.equal(await timed, 'timeout')
  assert.equal(await aborted, undefined)
  assert.equal(await cancelled, undefined)
  assert.equal(broker.size, 0)
})

test('ApprovalBroker 不用第二个等待覆盖同会话中的第一个审批', async () => {
  const broker = new ApprovalBroker()
  const first = broker.wait('session')
  const second = broker.wait('session')

  assert.equal(second, undefined)
  assert.equal(broker.activate('session'), true)
  assert.equal(broker.answer('session', true), true)
  assert.equal(await first, 'allow')
})

test('summarizeApprovalArguments 处理空对象、单字段满预算、非 JSON 字符串与不可序列化对象', () => {
  assert.deepEqual(summarizeApprovalArguments({}), { text: '{}', truncated: false, totalChars: 2 })
  assert.equal(summarizeApprovalArguments('   '), undefined)

  const circular = {}
  circular.self = circular
  assert.equal(summarizeApprovalArguments(circular), undefined)

  const singleLong = summarizeApprovalArguments({ command: 'x'.repeat(600) })
  assert.equal(singleLong.truncated, true)
  assert.ok([...singleLong.text].length <= 500)
  assert.ok(singleLong.text.startsWith('command: '))

  const rawText = summarizeApprovalArguments('curl https://example.com/a\n--data hello')
  assert.deepEqual(rawText, { text: 'curl https://example.com/a --data hello', truncated: false, totalChars: 39 })
})

test('buildApprovalPrompt 支持缺失中文回退英文及超长原因截断', () => {
  const hostZh = { get: (n) => n === 'settings' ? { get: (ns) => ns === 'locale' ? { preference: 'zh-CN' } : undefined } : undefined }
  const fallbackEn = withReplyLocale(hostZh, () => buildApprovalPrompt({
    toolName: 'bash',
    displayReason: { en: 'Allow this operation: fallback to English' },
    reason: 'raw audit reason',
    arguments: { command: 'echo ok' },
    argumentsAvailable: true,
    waitMinutes: 5,
  }))
  assert.equal(fallbackEn.includes('原因：Allow this operation: fallback to English'), true)
  assert.equal(fallbackEn.includes('raw audit reason'), false)

  const clippedReason = withReplyLocale(hostZh, () => buildApprovalPrompt({
    toolName: 'bash',
    displayReason: { en: 'en', zh: '理由'.repeat(400) },
    arguments: { command: 'echo ok' },
    argumentsAvailable: true,
    waitMinutes: 5,
  }))
  assert.equal(clippedReason.includes('…'), true)
  assert.ok(clippedReason.length < 900)
})
