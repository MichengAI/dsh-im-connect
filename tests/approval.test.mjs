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

test('summarizeApprovalArguments 对执行类字段保留换行、折叠多余空行并在超长时头尾截断保留尾部危险动作', () => {
  const multiline = summarizeApprovalArguments({
    command: 'set -e\n  cd /repo\n\n\n\ngit fetch   origin\nrm -rf ./dist && npm run build',
    description: 'build   step\nnext   line',
    workdir: '/repo',
  })
  assert.equal(multiline.truncated, false)
  assert.equal(multiline.text.includes('set -e\ncd /repo\n\ngit fetch origin\nrm -rf ./dist && npm run build'), true)
  assert.equal(multiline.text.includes('\n\n\n'), false)
  assert.equal(multiline.text.includes('description: build step next line'), true)

  const longSingleCmd = summarizeApprovalArguments({
    command: `echo start && ${'echo step && '.repeat(50)}rm -rf /important/target`,
  })
  assert.equal(longSingleCmd.truncated, true)
  assert.ok([...longSingleCmd.text].length <= 500)
  assert.equal(longSingleCmd.text.includes('echo start'), true)
  assert.equal(longSingleCmd.text.includes('rm -rf /important/target'), true)
  assert.equal(longSingleCmd.text.includes('…'), true)

  const longMultiCmd = summarizeApprovalArguments({
    command: `echo begin && ${'echo step && '.repeat(40)}rm -rf /prod/data`,
    workdir: '/repo',
  })
  assert.equal(longMultiCmd.truncated, true)
  assert.ok([...longMultiCmd.text].length <= 500)
  assert.equal(longMultiCmd.text.includes('echo begin'), true)
  assert.equal(longMultiCmd.text.includes('rm -rf /prod/data'), true)
  assert.equal(longMultiCmd.text.includes('workdir: /repo'), true)

  const longScript = summarizeApprovalArguments({
    script: `echo head\n${'echo mid\n'.repeat(80)}rm -rf /tmp/danger`,
  })
  assert.equal(longScript.truncated, true)
  assert.ok([...longScript.text].length <= 500)
  assert.equal(longScript.text.includes('echo head\n'), true)
  assert.equal(longScript.text.includes('\nrm -rf /tmp/danger'), true)
})

test('summarizeApprovalArguments 与 buildApprovalPrompt 对超大载荷有界裁剪且不破坏 UTF-16 代理对', () => {
  const hugeCmd = `start_cmd ${' '.repeat(50_000)}${'x'.repeat(2_000_000)} && rm -rf /tail_danger`
  const cmdSummary = summarizeApprovalArguments({ command: hugeCmd, workdir: 'D:\\repo' })
  assert.equal(cmdSummary.truncated, true)
  assert.ok([...cmdSummary.text].length <= 500)
  assert.equal(cmdSummary.text.includes('start_cmd'), true)
  assert.equal(cmdSummary.text.includes('rm -rf /tail_danger'), true)
  assert.equal(cmdSummary.text.includes('workdir: D:\\repo'), true)

  const hugeContent = summarizeApprovalArguments({
    content: `${' '.repeat(50_000)}${'𠮷'.repeat(1_000_000)}`,
    file_path: 'D:\\work\\big.txt',
    extra_note: 'should not be needed once budget is full',
  })
  assert.equal(hugeContent.truncated, true)
  assert.ok([...hugeContent.text].length <= 500)
  assert.equal(hugeContent.text.includes('file_path: D:\\work\\big.txt'), true)
  assert.equal(hugeContent.text.includes('𠮷'), true)
  assert.equal(hugeContent.text.isWellFormed(), true)

  const hostZh = { get: (n) => n === 'settings' ? { get: (ns) => ns === 'locale' ? { preference: 'zh-CN' } : undefined } : undefined }
  const hugeReasonPrompt = withReplyLocale(hostZh, () => buildApprovalPrompt({
    toolName: 'bash',
    displayReason: { en: 'en', zh: '𠮷'.repeat(100_000) },
    arguments: { command: 'echo ok' },
    argumentsAvailable: true,
    waitMinutes: 5,
  }))
  assert.equal(hugeReasonPrompt.includes('…'), true)
  assert.equal(hugeReasonPrompt.isWellFormed(), true)
})

test('summarizeApprovalArguments 对单字段微超预算保留完整内容且快速跳过海量尾随空白', () => {
  const slightOver = summarizeApprovalArguments({ command: 'x'.repeat(495) })
  assert.equal(slightOver.truncated, false)
  assert.equal(slightOver.text, `command: ${'x'.repeat(495)}`)

  const trailingSpaces = summarizeApprovalArguments({
    command: `head_cmd && rm -rf /tail${' '.repeat(2_000_000)}`,
  })
  assert.equal(trailingSpaces.truncated, false)
  assert.equal(trailingSpaces.text, 'command: head_cmd && rm -rf /tail')
})
