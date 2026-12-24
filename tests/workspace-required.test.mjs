import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChannelManager } from '../lib/manager.js'

function makeManager(t, workspaces) {
  const stateDir = mkdtempSync(join(tmpdir(), 'im-connect-workspace-required-'))
  const manager = new ChannelManager({
    ctx: {
      permissionPresets: { names: ['review'], defaultPreset: 'review', optionOf: (name) => ({ value: name, name }) },
      get(name) {
        if (name !== 'workspaceRegistry' || workspaces === undefined) return undefined
        return { list: () => workspaces }
      },
    },
    stateDir,
    log: () => undefined,
    engineConfig: {
      cwd: 'D:\\DeepSeekHarness\\Data\\profiles\\desktop',
      provider: 'provider',
      model: 'model',
      agentPreset: 'standard',
      mergeTimeoutSecs: 5,
      permissionPreset: 'review',
    },
  })
  manager.startOne = async () => undefined
  t.after(() => {
    manager.disposeApi()
    rmSync(stateDir, { recursive: true, force: true })
  })
  return manager
}

const settings = {
  provider: 'provider',
  model: 'model',
  permission: 'review',
  cwd: 'D:\\DeepSeekHarness\\Data\\profiles\\desktop',
}

test('宿主没有任何工作区时拒绝保存账号', async (t) => {
  const manager = makeManager(t, [])
  const result = await manager.connect('telegram', { token: 'empty-workspaces' }, settings)
  assert.deepEqual(result, { ok: false, error: '请先添加工作区' })
  assert.equal(Object.keys(manager.store.channels).length, 0)
})

test('工作区不在宿主列表中时拒绝保存', async (t) => {
  const manager = makeManager(t, [{ path: 'D:/proj' }])
  const result = await manager.connect('telegram', { token: 'unlisted-workspace' }, settings)
  assert.deepEqual(result, { ok: false, error: '请选择工作区' })
  assert.equal(Object.keys(manager.store.channels).length, 0)
})

test('选中已有工作区后允许保存', async (t) => {
  const manager = makeManager(t, [{ path: 'D:/proj' }])
  const result = await manager.connect('telegram', { token: 'listed-workspace' }, { ...settings, cwd: 'D:/proj/' })
  assert.equal(result.ok, true)
  assert.equal(manager.store.channels[result.accountId].cwd, 'D:/proj/')
})

function makeEnvManager(t, workspaces, envDirs) {
  const stateDir = mkdtempSync(join(tmpdir(), 'im-connect-workspace-env-'))
  const manager = new ChannelManager({
    ctx: {
      permissionPresets: { names: ['review'], defaultPreset: 'review', optionOf: (name) => ({ value: name, name }) },
      get(name) {
        if (name !== 'workspaceRegistry') return undefined
        return {
          list: () => workspaces,
          environments: {
            mainDirectory(id) {
              if (envDirs instanceof Error) throw envDirs
              if (!(id in envDirs)) throw new Error(`unknown environment: ${String(id)}`)
              return envDirs[id]
            },
          },
        }
      },
    },
    stateDir,
    log: () => undefined,
    engineConfig: {
      cwd: 'D:\\DeepSeekHarness\\Data\\profiles\\desktop',
      provider: 'provider',
      model: 'model',
      agentPreset: 'standard',
      mergeTimeoutSecs: 5,
      permissionPreset: 'review',
    },
  })
  manager.startOne = async () => undefined
  t.after(() => {
    manager.disposeApi()
    rmSync(stateDir, { recursive: true, force: true })
  })
  return manager
}

test('0.4.0 工作区移除 path 时通过 environments.mainDirectory 校验并允许保存', async (t) => {
  const manager = makeEnvManager(t, [{ id: 'w1', defaultEnvironmentId: 'env-1' }], { 'env-1': 'D:/proj-v3' })
  const rejected = await manager.connect('telegram', { token: 'unlisted-workspace-v3' }, settings)
  assert.deepEqual(rejected, { ok: false, error: '请选择工作区' })
  const accepted = await manager.connect('telegram', { token: 'listed-workspace-v3' }, { ...settings, cwd: 'D:/proj-v3/' })
  assert.equal(accepted.ok, true)
  assert.equal(manager.store.channels[accepted.accountId].cwd, 'D:/proj-v3/')
})

test('0.4.0 environments.mainDirectory 抛错时安全跳过异常记录且不中断其余工作区校验', async (t) => {
  const manager = makeEnvManager(
    t,
    [{ id: 'bad', defaultEnvironmentId: 'missing-env' }, { id: 'ok', defaultEnvironmentId: 'env-ok' }],
    { 'env-ok': 'D:/ok-v3' },
  )
  const accepted = await manager.connect('telegram', { token: 'ok-after-bad' }, { ...settings, cwd: 'D:/ok-v3' })
  assert.equal(accepted.ok, true)
  const rejected = await manager.connect('telegram', { token: 'reject-unregistered' }, { ...settings, cwd: 'D:/not-registered' })
  assert.deepEqual(rejected, { ok: false, error: '请选择工作区' })
})

test('resolveWorkspaceDirectory 跳过空 envId 并裁剪返回目录前后空白', async () => {
  const { resolveWorkspaceDirectory } = await import('../lib/engine/workspace-path.js')
  let called = 0
  const registry = {
    environments: {
      mainDirectory(id) {
        called += 1
        if (id === 'env-padded') return '  D:/padded  '
        if (id === 'env-space') return '   '
        if (id === 'env-throw') throw new Error('boom')
        return 123
      },
    },
  }
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: '', path: 'D:/legacy' }), 'D:/legacy')
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: '   ', path: '  D:/legacy-pad  ' }), 'D:/legacy-pad')
  assert.equal(called, 0)
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: 'env-padded' }), 'D:/padded')
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: 'env-space', path: 'D:/fb' }), 'D:/fb')
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: 'env-num' }), undefined)
  const errs = []
  assert.equal(resolveWorkspaceDirectory(registry, { defaultEnvironmentId: 'env-throw', path: 'D:/fb2' }, (err, id) => errs.push([id, err.message])), 'D:/fb2')
  assert.deepEqual(errs, [['env-throw', 'boom']])
})
