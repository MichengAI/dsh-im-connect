import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChannelManager } from '../lib/manager.js'

function makeManagerWithLlm(t, llm) {
  const stateDir = mkdtempSync(join(tmpdir(), 'im-connect-badge-'))
  const permissionPresets = {
    names: ['review'],
    defaultPreset: 'review',
    optionOf: (name) => ({ value: name, name }),
  }
  const manager = new ChannelManager({
    ctx: {
      permissionPresets,
      get: (name) => (name === 'llm' ? llm : undefined),
    },
    stateDir,
    log: () => undefined,
    engineConfig: {
      cwd: stateDir,
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      agentPreset: 'standard',
      mergeTimeoutSecs: 5,
      permissionPreset: 'review',
    },
  })
  t.after(() => {
    manager.disposeApi()
    rmSync(stateDir, { recursive: true, force: true })
  })
  return manager
}

/** 从 lib/client.js 加载 ModuleLoader 工厂（兼容未导出内部符号的基线回退）。 */
function loadClientFactory(primitivesOverride) {
  const libClient = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let definition
  new Function('window', libClient)({
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  })
  const primitives = {
    Button: (props) => React.createElement('button', props, props.children),
    Input: (props) => React.createElement('input', props),
    Modal: () => null,
    SegmentedTabs: () => null,
    Switch: (props) => React.createElement('input', { type: 'checkbox', checked: Boolean(props.checked), readOnly: true }),
    Menu: (props) => React.createElement(
      'div',
      { 'data-menu': true },
      props.anchor,
      ...(props.items || []).map((item, idx) =>
        React.createElement('div', { key: item.id || idx, 'data-menu-item-id': item.id }, item.label ?? item.text),
      ),
    ),
    ...primitivesOverride,
  }
  return definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    if (id.startsWith('react-dom')) return { createPortal: (node) => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })
}

/** 提取并运行 client.js 的 renderModelOptionLabel（优先使用 exports，基线期回退源码片段）。 */
function getRenderModelOptionLabel(clientSource, clientExports, tagImpl) {
  if (typeof clientExports.renderModelOptionLabel === 'function') {
    return clientExports.renderModelOptionLabel
  }
  const fnStart = clientSource.indexOf('    function renderModelOptionLabel(item)')
  const fnEnd = clientSource.indexOf('    function resolveThreadSessionsSelect', fnStart)
  assert.ok(fnStart >= 0 && fnEnd > fnStart, '找不到 renderModelOptionLabel')
  return new Function('React', 'Tag', `${clientSource.slice(fnStart, fnEnd)}; return renderModelOptionLabel;`)(
    React,
    tagImpl,
  )
}

test('后端 listModelCatalog 正确透传模型 badge 并兼容无 badge 的老宿主', async (t) => {
  const manager = makeManagerWithLlm(t, {
    listProviders: () => [
      { id: 'deepseek-account', name: 'DeepSeek Account' },
      { id: 'deepseek-official', name: 'DeepSeek API' },
    ],
    async listModels(provider) {
      if (provider === 'deepseek-account') {
        return [
          {
            id: 'deepseek-flash',
            name: 'DeepSeek-V4.1-Flash',
            badge: { text: '1017', tone: 'info' },
          },
          {
            id: 'deepseek-v4-pro',
            name: 'DeepSeek-V4-Pro',
            badge: { text: { en: 'New', zh: '新' }, tone: 'success' },
          },
          {
            id: 'legacy-model',
            name: 'Legacy Model',
          },
        ]
      }
      return [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
        },
        {
          id: 'override-model',
          name: 'Override Model',
          badge: { text: 'Old', tone: 'neutral' },
        },
      ]
    },
    async resolveModelInfo(provider, model) {
      if (provider === 'deepseek-official' && model === 'override-model') {
        return {
          description: 'resolved description',
          badge: { text: { en: 'Preview', zh: '预览' }, tone: 'warning' },
        }
      }
      return { description: `${provider}/${model}` }
    },
  })

  const catalog = await manager.listModelCatalog()
  const accountGroup = catalog.find((group) => group.id === 'deepseek-account')
  const officialGroup = catalog.find((group) => group.id === 'deepseek-official')

  assert.deepEqual(accountGroup.models[0].badge, { text: '1017', tone: 'info' })
  assert.deepEqual(accountGroup.models[1].badge, { text: { en: 'New', zh: '新' }, tone: 'success' })
  assert.equal('badge' in accountGroup.models[2], false, '无 badge 模型不应附加 badge 字段')

  assert.equal('badge' in officialGroup.models[0], false, '未下发 badge 的 deepseek-flash 不应伪造 1017')
  assert.deepEqual(
    officialGroup.models[1].badge,
    { text: { en: 'Preview', zh: '预览' }, tone: 'warning' },
    'resolveModelInfo 返回的 badge 应优先于 listModels',
  )
})

test('后端 listModelCatalog 忽略异常 badge 结构并将异常 tone 回退为 neutral', async (t) => {
  const manager = makeManagerWithLlm(t, {
    listProviders: () => [{ id: 'custom', name: 'Custom' }],
    async listModels() {
      return [
        { id: 'bad-null', name: 'Bad Null', badge: null },
        { id: 'bad-text-empty', name: 'Bad Empty', badge: { text: '   ', tone: 'info' } },
        { id: 'bad-text-obj', name: 'Bad Obj', badge: { text: {}, tone: 'info' } },
        { id: 'bad-tone', name: 'Bad Tone', badge: { text: 'Beta', tone: 'invalid-tone' } },
      ]
    },
    async resolveModelInfo() {
      return {}
    },
  })

  const catalog = await manager.listModelCatalog()
  const models = catalog[0].models
  assert.equal('badge' in models[0], false)
  assert.equal('badge' in models[1], false)
  assert.equal('badge' in models[2], false)
  assert.deepEqual(models[3].badge, { text: 'Beta', tone: 'neutral' })
})

test('client.js 不得包含写死的 isOfficialFlash 或 1017，且在 modelGroups 中透传 entry.badge', () => {
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const libClientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(clientSource, /isOfficialFlash/, '必须移除写死的 isOfficialFlash 判断')
  assert.doesNotMatch(clientSource, /["']1017["']/, '必须移除写死的 1017 文案')
  assert.doesNotMatch(libClientSource, /isOfficialFlash/, '构建产物也必须同步移除 isOfficialFlash')
  assert.doesNotMatch(libClientSource, /["']1017["']/, '构建产物也必须同步移除 1017')
  assert.match(clientSource, /badge:\s*entry\.badge/, 'modelGroups 映射必须透传 entry.badge')
})

test('renderModelOptionLabel 在 deepseek-flash 无 badge 时仅返回纯文本，不渲染 1017', () => {
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const clientExports = loadClientFactory()
  const FakeTag = ({ tone, color, children }) =>
    React.createElement('span', { 'data-tone': tone, 'data-color': color }, children)
  const renderModelOptionLabel = getRenderModelOptionLabel(clientSource, clientExports, FakeTag)

  for (const provider of ['deepseek-account', 'deepseek-official']) {
    const label = renderModelOptionLabel({
      provider,
      model: 'deepseek-flash',
      label: 'DeepSeek-V4.1-Flash',
    })
    assert.equal(label, 'DeepSeek-V4.1-Flash', `${provider} 下无 badge 时不应渲染 1017 Tag`)
  }
})

test('renderModelOptionLabel 正确渲染字符串与 LocalizedText 对象 badge，并兼容宿主/本地 Tag tone', () => {
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const capturedHostTags = []
  const HostTag = ({ tone, className, children }) => {
    capturedHostTags.push({ tone, className, children })
    return React.createElement('span', { 'data-host-tag': 'true', 'data-tone': tone }, children)
  }

  // 1. 宿主提供 primitives.Tag 与 resolveText 时
  const withHost = loadClientFactory({ Tag: HostTag })
  const renderWithHost = getRenderModelOptionLabel(clientSource, withHost, HostTag)

  const strEl = renderWithHost({
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    label: 'DeepSeek-V4.1-Flash',
    badge: { text: '1017', tone: 'info' },
  })
  const strHtml = renderToStaticMarkup(strEl)
  assert.match(strHtml, /DeepSeek-V4\.1-Flash/)
  assert.match(strHtml, /data-host-tag="true"/)
  assert.match(strHtml, /data-tone="info"/)
  assert.match(strHtml, />1017</)

  const locEl = renderWithHost(
    {
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      label: 'DeepSeek-V4-Pro',
      badge: { text: { en: 'New', zh: '新' }, tone: 'success' },
    },
    (text) => (typeof text === 'string' ? text : text.zh ?? text.en),
    'zh',
  )
  const locHtml = renderToStaticMarkup(locEl)
  assert.match(locHtml, /data-tone="success"/)
  assert.match(locHtml, />新</)

  // 2. 老宿主不提供 primitives.Tag 且不提供 resolveText 时，回退到本地 Tag 与本地多语言解析
  const withoutHostTag = loadClientFactory({ Tag: undefined })
  const renderFallback = getRenderModelOptionLabel(clientSource, withoutHostTag, withoutHostTag.Tag || HostTag)

  const zhFallbackHtml = renderToStaticMarkup(renderFallback(
    {
      provider: 'custom',
      model: 'm1',
      label: 'Model 1',
      badge: { text: { en: 'Preview', zh: '预览' }, tone: 'warning' },
    },
    undefined,
    'zh-CN',
  ))
  assert.match(zhFallbackHtml, /ima-tag-warning/)
  assert.match(zhFallbackHtml, />预览</)

  const enFallbackHtml = renderToStaticMarkup(renderFallback(
    {
      provider: 'custom',
      model: 'm2',
      label: 'Model 2',
      badge: { text: { en: 'Preview', zh: '预览' }, tone: 'neutral' },
    },
    undefined,
    'ja',
  ))
  assert.match(enFallbackHtml, /ima-tag-neutral/)
  assert.match(enFallbackHtml, />Preview</)
})

test('renderModelOptionLabel 在 badge 缺失或异常字段时回退纯文本，tone 异常回退 neutral', () => {
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const HostTag = ({ tone, children }) => React.createElement('span', { 'data-tone': tone }, children)
  const clientExports = loadClientFactory({ Tag: HostTag })
  const renderModelOptionLabel = getRenderModelOptionLabel(clientSource, clientExports, HostTag)

  for (const invalidBadge of [undefined, null, '1017', 42, {}, { tone: 'info' }, { text: '', tone: 'info' }, { text: '   ', tone: 'info' }, { text: [], tone: 'info' }, { text: { zh: '' }, tone: 'info' }]) {
    const out = renderModelOptionLabel({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      label: 'DeepSeek-V4.1-Flash',
      badge: invalidBadge,
    })
    assert.equal(out, 'DeepSeek-V4.1-Flash', `异常 badge ${JSON.stringify(invalidBadge)} 应回退纯文本`)
  }

  const badToneHtml = renderToStaticMarkup(renderModelOptionLabel({
    provider: 'custom',
    model: 'm3',
    label: 'Model 3',
    badge: { text: 'Beta', tone: 'unknown' },
  }))
  assert.match(badToneHtml, /data-tone="neutral"/)
  assert.match(badToneHtml, />Beta</)
})

test('AccountSettingsPicker 渲染模型选项时动态展示 badge 并随语言解析切换', () => {
  const clientExports = loadClientFactory({
    Tag: ({ tone, children }) => React.createElement('span', { 'data-host-tag': 'true', 'data-tone': tone }, children),
  })
  assert.equal(typeof clientExports.AccountSettingsPicker, 'function', 'client 应导出 AccountSettingsPicker 以便测试')

  const html = renderToStaticMarkup(React.createElement(clientExports.AccountSettingsPicker, {
    value: { provider: 'deepseek-account', model: 'deepseek-flash', cwd: 'D:/work', permission: 'review' },
    workspaces: [{ path: 'D:/work', title: 'work' }],
    permissions: [{ value: 'review', name: 'review' }],
    agentPresets: [],
    catalog: [
      {
        id: 'deepseek-account',
        name: 'DeepSeek Account',
        models: [
          { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' },
          { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', badge: { text: { en: 'New', zh: '新模型' }, tone: 'success' } },
        ],
      },
    ],
    t: (key) => key,
    modelT: (key) => key,
    permissionT: (key) => key,
    presetT: (key) => key,
    activeLocale: 'zh',
  }))

  assert.doesNotMatch(html, /1017/, '未下发 badge 时深算 Flash 不应显示 1017')
  assert.match(html, /DeepSeek-V4\.1-Flash/)
  assert.match(html, /DeepSeek-V4-Pro/)
  assert.match(html, /data-tone="success"/)
  assert.match(html, />新模型</)
})
