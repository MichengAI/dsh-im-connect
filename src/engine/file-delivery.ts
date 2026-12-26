import { basename, posix, resolve, win32 } from 'node:path'
import type { ChannelAdapter } from './types.js'
import { KeyedSerialQueue } from './keyed-queue.js'
import { replyText, withReplyLocale } from './command-locale.js'
import { readLiveSessionHistory } from './session-history.js'
import { sameWorkspacePath } from './workspace-path.js'

type Event = { type?: string; seq?: number; surfaceOp?: unknown; data?: any }
export interface DeliverySession {
  id?: string
  header?: { cwd?: string }
  events?: readonly Event[]
}

/** 只选当前回复所在回合、明确由宿主交付服务（tool-present）交付的文件。 */
export function filesForReply(events: readonly Event[], closing: Event): { turn: number; paths: string[] } | undefined {
  let end = events.findIndex(event => event === closing || (closing.seq !== undefined && event.seq === closing.seq))
  if (end < 0) end = events.length
  if (closing.surfaceOp !== 'append' || closing.data?.interrupted
    || closing.data?.message?.content?.some((part: any) => part.type === 'tool-call')) return
  const prefix = events.slice(0, end)
  const turn = closing.data?.turn
  if (!Number.isSafeInteger(turn)) return
  const paths = new Set<string>()
  for (const event of prefix) {
    const data = event.data
    if (event.type === 'deliverables/presented' && data?.turn === turn && Array.isArray(data.files)) {
      for (const file of data.files) if (typeof file?.path === 'string' && file.path.trim()) paths.add(file.path)
    }
  }
  return { turn, paths: [...paths] }
}

/** 文件在投递前已被删除（例如同一回合写入后又被清理）不是投递失败：静默跳过，不打扰用户。 */
export function missingFileError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') {
    const tail = code.slice(code.lastIndexOf('/') + 1)
    if (tail === 'not-found') return true
  }
  const message = error instanceof Error ? error.message : ''
  return message === 'file-not-found'
}

/** 复用 Chat 完整文件读取服务，宿主负责路径、文件类型和大小限制。 */
export class FileDelivery {
  private readonly queue = new KeyedSerialQueue()
  private readonly sent = new Map<string, Set<string>>()
  private readonly lifetime = new AbortController()

  constructor(private readonly host: { get(name: string): unknown }, private readonly log: (line: string) => void) {}

  dispose(): void { this.lifetime.abort(); this.sent.clear() }

  deliver(session: DeliverySession, closing: Event, target: () => { channel: ChannelAdapter; chatId: string } | undefined, onContent?: () => void): Promise<boolean> {
    let ok = true
    const initial = target()
    return this.queue.run(String(session.id), async () => {
      if (this.lifetime.signal.aborted) { ok = false; return }
      const selected = filesForReply(readLiveSessionHistory(session) ?? [], closing)
      if (!selected?.paths.length) return
      onContent?.()
      if (!initial) { ok = false; return }
      const key = `${session.id}:${selected.turn}:${initial.channel.id}:${initial.chatId}`
      const sent = this.sent.get(key) ?? new Set<string>()
      this.sent.set(key, sent)
      if (this.sent.size > 256) this.sent.delete(this.sent.keys().next().value!)
      for (const path of selected.paths) {
        if (this.lifetime.signal.aborted) { ok = false; return }
        const current = target()
        if (!current || current.channel !== initial.channel || current.chatId !== initial.chatId) { ok = false; return }
        const name = basename(path.replace(/\\/g, '/'))
        try {
          const cwd = session.header?.cwd ?? (this.host.get('sandboxPolicy') as { workspaceRoot?: string } | undefined)?.workspaceRoot
          if (!cwd || !current.channel.sendFile) throw new Error('file-delivery-unavailable')
          // 同一文件可能同时以 write 的绝对路径和 present 的相对路径出现。
          // 仅规范化去重键，实际读取仍由 Chat 服务校验原始路径。
          const identity = resolve(cwd, path)
          if (sent.has(identity)) continue
          const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(120_000)])
          const result = await readWorkspaceFile(this.host, String(session.id), cwd, path, signal)
          signal.throwIfAborted()
          if (!result.eof || result.offset !== 0 || typeof result.data !== 'string') throw new Error('incomplete-file')
          const latest = target()
          if (!latest || latest.channel !== initial.channel || latest.chatId !== initial.chatId) { ok = false; return }
          await latest.channel.sendFile!(latest.chatId, { name, data: Buffer.from(result.data, 'base64') }, signal)
          sent.add(identity)
        } catch (error) {
          if (this.lifetime.signal.aborted) { ok = false; return }
          if (missingFileError(error)) continue
          ok = false
          const code = typeof (error as { code?: unknown })?.code === 'string' ? ` code=${(error as { code: string }).code}` : ''
          this.log(`[${initial.channel.id}] 文件回传失败（${error instanceof Error ? error.name : 'Error'}${code}；敏感详情已隐藏）`)
          const latest = target()
          if (!latest || latest.channel !== initial.channel || latest.chatId !== initial.chatId) { ok = false; return }
          const text = withReplyLocale(this.host, () => replyText('文件“{0}”未能发送，请在网页 Chat 中打开该文件；也可让助手重新交付。', name))
          await initial.channel.send(initial.chatId, text).catch(() => undefined)
        }
      }
    }).then(() => ok).catch(error => { this.log(`[file-delivery] ${error instanceof Error ? error.message : String(error)}`); return false })
  }
}

type WorkspaceFileBytes = { data: string; eof: boolean; offset: number }
type WorkspaceFileHost =
  | { readonly kind: 'local' }
  | { readonly kind: 'exec-host'; readonly id: string }
type WorkspaceRootBinding = { readonly host: WorkspaceFileHost; readonly rootDir: string }
type WorkspaceFileScopeV2 = { readonly sessionId: string; readonly roots: readonly WorkspaceRootBinding[] }
type WorkspaceLocation = { readonly path: string; readonly hostId?: string }

function isAbsoluteWirePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[/\\]/u.test(path)
}

function resolveLocationPath(baseDir: string, targetPath: string): string {
  if (isAbsoluteWirePath(targetPath)) return targetPath
  return baseDir.startsWith('/') ? posix.resolve(baseDir, targetPath) : win32.resolve(baseDir, targetPath)
}

function selectScopeRoot(roots: readonly WorkspaceRootBinding[], cwd: string, targetPath: string): WorkspaceRootBinding | undefined {
  const matchesCwd = (rootDir: string) =>
    sameWorkspacePath(rootDir, cwd, rootDir.startsWith('/') ? 'linux' : process.platform)
  const localRoots = roots.filter(entry => entry.host.kind === 'local')
  if (localRoots.length === 1) return localRoots[0]
  if (localRoots.length > 1) {
    const matched = localRoots.filter(entry => matchesCwd(entry.rootDir))
    if (matched.length === 1) return matched[0]
    // 多个本机根目录且相对路径无法唯一定位时拒绝猜测，防止误读错误工作区文件。
    return isAbsoluteWirePath(targetPath) ? localRoots[0] : undefined
  }
  const remoteRoots = roots.filter(entry => entry.host.kind === 'exec-host')
  if (remoteRoots.length === 1) return remoteRoots[0]
  if (remoteRoots.length > 1) {
    const matched = remoteRoots.filter(entry => matchesCwd(entry.rootDir))
    return matched.length === 1 ? matched[0] : undefined
  }
  return undefined
}

/** `readBytes(scope, path, {}, signal)` 不带 range：要么整文件，要么 too-large 抛错，不返回分片。0.1.7-alpha.1、alpha.2 和 rc.1 该分支写的是 `offset: 0, eof: true`。缺字段按完整文件处理；显式 `eof: false` 或非零 offset 仍拒绝。 */
function encodeFileBytes(result: { data: unknown; eof?: boolean; offset?: number }): WorkspaceFileBytes {
  const offset = result.offset ?? 0
  const eof = result.eof !== false
  if (typeof result.data === 'string') return { data: result.data, eof, offset }
  if (result.data instanceof Uint8Array) return { data: Buffer.from(result.data).toString('base64'), eof, offset }
  throw new Error('incomplete-file')
}

/** 0.1.5 用 readAll；0.1.7~0.3.x 用 readBytes({ sessionId, workspaceRoot }, path, {}, signal)；0.4.0-alpha.1 新增 scopeOf() 返回 { sessionId, workspaceRoot }；0.4.0-alpha.2 起 scopeOf() 返回 { sessionId, roots } 并改签为 (scope, { path, hostId? }, {}, signal) 且要求绝对路径；0.1.2-rc.1 没有该服务，走本机 fs。 */
async function readWorkspaceFile(
  host: { get(name: string): unknown },
  sessionId: string,
  cwd: string,
  path: string,
  signal: AbortSignal,
): Promise<WorkspaceFileBytes> {
  const files = host.get('workspaceFiles') as {
    readAll?(scope: { sessionId: string; workspaceRoot: string }, path: string, signal: AbortSignal): Promise<{ data: unknown; eof?: boolean; offset?: number }>
    scopeOf?(sessionId: string, signal?: AbortSignal): Promise<{ sessionId: string; workspaceRoot?: string; roots?: readonly WorkspaceRootBinding[] } | undefined>
    readBytes?(
      scope: { sessionId: string; workspaceRoot: string } | WorkspaceFileScopeV2,
      pathOrLocation: string | WorkspaceLocation,
      options: object,
      signal: AbortSignal,
    ): Promise<{ data: unknown; eof?: boolean; offset?: number }>
  } | undefined
  if (typeof files?.readAll === 'function') {
    return encodeFileBytes(await files.readAll({ sessionId, workspaceRoot: cwd }, path, signal))
  }
  if (typeof files?.readBytes === 'function') {
    if (typeof files.scopeOf === 'function') {
      const scope = await files.scopeOf(sessionId, signal)
      if (scope && Array.isArray(scope.roots)) {
        if (!scope.roots.length) throw new Error('file-delivery-unavailable')
        const root = selectScopeRoot(scope.roots, cwd, path)
        if (!root) throw new Error('file-delivery-unavailable')
        const location: WorkspaceLocation = root.host.kind === 'exec-host'
          ? { path: resolveLocationPath(root.rootDir, path), hostId: root.host.id }
          : { path: resolveLocationPath(root.rootDir || cwd, path) }
        return encodeFileBytes(await files.readBytes(scope as WorkspaceFileScopeV2, location, {}, signal))
      }
      if (scope && typeof scope.workspaceRoot === 'string') {
        return encodeFileBytes(await files.readBytes({ sessionId: scope.sessionId, workspaceRoot: scope.workspaceRoot }, path, {}, signal))
      }
      throw new Error('file-delivery-unavailable')
    }
    return encodeFileBytes(await files.readBytes({ sessionId, workspaceRoot: cwd }, path, {}, signal))
  }
  return readLegacyFile(host, cwd, path, signal)
}

/** 旧 Chat 只有本机路径打开；使用宿主 fs，沿用新版完整下载默认 32 MiB 上限。 */
async function readLegacyFile(host: { get(name: string): unknown }, cwd: string, path: string, signal: AbortSignal) {
  const fs = host.get('fs') as {
    lstat(path: string, options: { cwd: string }, signal: AbortSignal): Promise<{ type: string } | undefined>
    resolve(path: string, options: { cwd: string; signal: AbortSignal }): Promise<unknown>
    stat(target: unknown, signal: AbortSignal): Promise<{ type: string; size?: number } | undefined>
    readBytes(target: unknown, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>
  } | undefined
  if (!fs?.readBytes) throw new Error('file-service-unavailable')
  const limit = 32 * 1024 * 1024
  if ((await fs.lstat(path, { cwd }, signal))?.type !== 'file') throw new Error('not-regular-file')
  const target = await fs.resolve(path, { cwd, signal })
  const info = await fs.stat(target, signal)
  if (info?.type !== 'file') throw new Error('not-regular-file')
  if (info.size !== undefined && info.size > limit) throw new Error('file-too-large')
  const bytes = await fs.readBytes(target, signal, limit)
  if (bytes.byteLength > limit) throw new Error('file-too-large')
  return { data: Buffer.from(bytes).toString('base64'), offset: 0, eof: true }
}
