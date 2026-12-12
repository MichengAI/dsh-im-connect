import assert from 'node:assert/strict'
import test from 'node:test'
import { archiveStateOf, isArchivedSession } from '../lib/engine/session-archive.js'

/** 按宿主真实形状的最小子集构造 host.get(name, strict?)。 */
function hostWith(registry) {
  return { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
}

test('命中宿主全局归档集合即为已归档', () => {
  const host = hostWith({ archivedSessionIds: ['a', 'b'] })
  assert.equal(archiveStateOf(host, 'b'), 'archived')
  assert.equal(isArchivedSession(host, 'b'), true)
})

test('宿主列表里的非字符串 id 也按字符串比较', () => {
  const host = hostWith({ archivedSessionIds: [{ toString: () => 'session-1' }] })
  assert.equal(isArchivedSession(host, 'session-1'), true)
})

test('未命中归档集合视为确认未归档', () => {
  const host = hostWith({ archivedSessionIds: ['a'] })
  assert.equal(archiveStateOf(host, 'z'), 'active')
  assert.equal(isArchivedSession(host, 'z'), false)
})

test('注册表缺失或形状不含数组时返回 unknown，且不当作已归档', () => {
  for (const registry of [undefined, {}, { archivedSessionIds: null }]) {
    assert.equal(archiveStateOf(hostWith(registry), 's'), 'unknown')
    assert.equal(isArchivedSession(hostWith(registry), 's'), false)
  }
  assert.equal(archiveStateOf(undefined, 's'), 'unknown')
})

test('读取归档集合抛错时返回 unknown，不让异常上抛', () => {
  const host = {
    get() {
      throw new Error('registry unavailable')
    },
  }
  assert.doesNotThrow(() => archiveStateOf(host, 's'))
  assert.equal(archiveStateOf(host, 's'), 'unknown')
  assert.equal(isArchivedSession(host, 's'), false)
})
