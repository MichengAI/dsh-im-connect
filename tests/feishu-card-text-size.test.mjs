import assert from 'node:assert/strict'
import test from 'node:test'
import { createFeishuChannel, FEISHU_CARD_MAX_TABLES, FEISHU_CARD_THINKING_MAX_BYTES } from '../lib/channels/feishu.js'

const EXPECTED_TEXT_SIZE_KEY = 'cus-0'
const EXPECTED_TEXT_SIZE_STYLE = {
  default: 'normal',
  pc: 'normal',
  mobile: 'large',
}

function createSdkHarness() {
  const created = []
  const replied = []
  const patched = []

  const sdk = {
    defaultHttpInstance: {},
    Client: class {
      request = async () => ({ bot: { open_id: 'ou_bot_1' } })
      im = {
        message: {
          create: async (opts) => {
            created.push(opts)
            return { code: 0, data: { message_id: `om_created_${created.length}` } }
          },
          reply: async (opts) => {
            replied.push(opts)
            return { code: 0, data: { message_id: `om_reply_${replied.length}` } }
          },
          patch: async (opts) => {
            patched.push(opts)
            return { code: 0 }
          },
        },
        messageReaction: {
          create: async () => ({ code: 0, data: { reaction_id: 'rx_1' } }),
          delete: async () => ({ code: 0 }),
        },
        file: { create: async () => ({ file_key: 'fk_1' }) },
        image: { create: async () => ({ image_key: 'ik_1' }) },
      }
    },
    EventDispatcher: class {
      register() { return this }
    },
    WSClient: class {
      async start() {}
      close() {}
    },
  }

  return { sdk, created, replied, patched }
}

function assertTextSizeConfig(card) {
  assert.equal(card.config?.wide_screen_mode, true)
  assert.deepEqual(card.config?.style?.text_size?.[EXPECTED_TEXT_SIZE_KEY], EXPECTED_TEXT_SIZE_STYLE)
}

for (const platform of ['feishu', 'lark']) {
  test(`${platform} 普通回复卡片（含多表拆卡）统一注入分端字号`, async (t) => {
    const { sdk, created } = createSdkHarness()
    const channel = createFeishuChannel(platform, { appId: 'app', appSecret: 'sec' }, () => {}, async () => sdk)
    t.after(() => channel.stop())
    await channel.start()

    const tables = Array.from({ length: FEISHU_CARD_MAX_TABLES + 1 }, (_, i) =>
      `| 列${i} | 值 |\n| --- | --- |\n| a | b |`).join('\n\n')
    await channel.send('oc_chat_1', tables)

    assert.equal(created.length, 2)
    for (const item of created) {
      assert.equal(item.data?.msg_type, 'interactive')
      const card = JSON.parse(item.data.content)
      assert.equal(card.schema, '2.0')
      assertTextSizeConfig(card)
      assert.equal(card.body?.elements?.[0]?.tag, 'markdown')
      assert.equal(card.body?.elements?.[0]?.text_size, EXPECTED_TEXT_SIZE_KEY)
    }
  })

  test(`${platform} 思考折叠卡创建与更新均注入分端字号且标题保持默认`, async (t) => {
    const { sdk, replied, patched } = createSdkHarness()
    const channel = createFeishuChannel(platform, { appId: 'app', appSecret: 'sec' }, () => {}, async () => sdk)
    t.after(() => channel.stop())
    await channel.start()

    const threadChatId = 'oc_group_1:om_root_1'
    await channel.sendThinking(threadChatId, '正在思考第一步...', {
      streamId: 'stream-1',
      label: '🧠 思考中…',
      final: false,
    })
    await channel.sendThinking(threadChatId, '思考完成。', {
      streamId: 'stream-1',
      label: '🧠 思考过程',
      final: true,
    })

    assert.equal(replied.length, 1)
    assert.equal(patched.length, 1)

    for (const card of [
      JSON.parse(replied[0].data.content),
      JSON.parse(patched[0].data.content),
    ]) {
      assert.equal(card.schema, '2.0')
      assertTextSizeConfig(card)
      const panel = card.body?.elements?.[0]
      assert.equal(panel?.tag, 'collapsible_panel')
      assert.equal(panel?.header?.title?.text_size, undefined)
      assert.equal(panel?.elements?.[0]?.tag, 'markdown')
      assert.equal(panel?.elements?.[0]?.text_size, EXPECTED_TEXT_SIZE_KEY)
    }
  })

  test(`${platform} 选择卡发送与关闭 patch 保持 1.0 结构并注入分端字号`, async (t) => {
    const { sdk, created, patched } = createSdkHarness()
    const channel = createFeishuChannel(platform, { appId: 'app', appSecret: 'sec' }, () => {}, async () => sdk)
    t.after(() => channel.stop())
    await channel.start()

    const handle = await channel.sendChoices(
      { chatId: 'oc_chat_1', kind: 'dm' },
      '请选择一项：',
      [{ label: '继续', token: 'opaque:1' }],
    )
    await handle?.close('已选择：继续')

    assert.equal(created.length, 1)
    assert.equal(patched.length, 1)

    const initialCard = JSON.parse(created[0].data.content)
    assert.equal(initialCard.schema, undefined)
    assertTextSizeConfig(initialCard)
    assert.equal(initialCard.elements?.[0]?.tag, 'markdown')
    assert.equal(initialCard.elements?.[0]?.text_size, EXPECTED_TEXT_SIZE_KEY)
    assert.equal(initialCard.elements?.[1]?.tag, 'action')

    const closedCard = JSON.parse(patched[0].data.content)
    assert.equal(closedCard.schema, undefined)
    assertTextSizeConfig(closedCard)
    assert.equal(closedCard.elements?.[0]?.tag, 'markdown')
    assert.equal(closedCard.elements?.[0]?.text_size, EXPECTED_TEXT_SIZE_KEY)
    assert.equal(closedCard.elements?.[1]?.tag, 'div')
    assert.equal(closedCard.elements?.[1]?.text?.text_size, undefined)
  })
}

// BMP 中文字符单字最多 3 字节，8000 字符预算上限约 24KB，实际由字符上限截断
test('注入分端字号后的满字符预算思考折叠卡仍满足飞书 30KB 物理上限', async (t) => {
  const { sdk, replied } = createSdkHarness()
  const channel = createFeishuChannel('feishu', { appId: 'app', appSecret: 'sec' }, () => {}, async () => sdk)
  t.after(() => channel.stop())
  await channel.start()

  const maxPayload = '中'.repeat(Math.floor(FEISHU_CARD_THINKING_MAX_BYTES / 3) + 500)
  await channel.sendThinking('oc_group_1:om_root_2', maxPayload, {
    streamId: 'stream-budget',
    label: '🧠 思考过程',
    final: true,
  })

  assert.equal(replied.length, 1)
  const cardBytes = Buffer.byteLength(replied[0].data.content, 'utf8')
  assert.ok(cardBytes < 30 * 1024, `卡片体积应小于 30KB，实际为 ${cardBytes} 字节`)
  const card = JSON.parse(replied[0].data.content)
  assertTextSizeConfig(card)
  assert.equal(card.body?.elements?.[0]?.elements?.[0]?.text_size, EXPECTED_TEXT_SIZE_KEY)
})
