/** Private files owned by an agent-controlled tab. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { DownloadItem } from 'electron'

/** Cap the bytes transferred between the agent and an embedded page. */
export const MAX_BROWSER_FILE = 5 * 1024 * 1024

/** File identity checked through the Host's filesystem before the renderer receives it. */
export interface BrowserInputFile {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

interface BrowserFile {
  readonly id: string
  readonly path: string
  readonly name: string
  readonly mime: string
  readonly kind: string
  bytes: number
  state: 'pending' | 'completed' | 'failed'
}

/** Bound the number and size of captures, profiles, and downloads per tab. */
export class BrowserArtifacts {
  private directory: string | undefined
  private readonly files = new Map<string, BrowserFile>()
  private readonly downloads = new Set<DownloadItem>()
  private stagedBytes = 0
  private closed = false

  /** @returns Captures and downloads identified by opaque per-tab file IDs. */
  list(): readonly Omit<BrowserFile, 'path'>[] {
    return [...this.files.values()].map(({ path: _path, ...file }) => ({ ...file }))
  }

  /** @param id - artifact ID. @param kind - required profiling format, when relevant. @returns a completed file. */
  get(id: string, kind?: string): Readonly<BrowserFile> {
    const file = this.files.get(id)
    if (file?.state !== 'completed' || (kind !== undefined && file.kind !== kind)) {
      throw new Error('Choose a completed file of the requested type from this tab.')
    }
    return file
  }

  /**
   * Publish a generated capture.
   * @param name - suggested file name.
   * @param mime - file MIME type.
   * @param bytes - bounded file body.
   * @param kind - capture family.
   * @returns the saved artifact and its local path.
   */
  async save(name: string, mime: string, bytes: Buffer, kind: string): Promise<Readonly<BrowserFile>> {
    if (bytes.length > MAX_BROWSER_FILE) throw new Error('Browser capture exceeds 5 MiB.')
    const file = this.reserve(name, mime, kind)
    try {
      await writeFile(file.path, bytes, { mode: 0o600, flag: 'wx' })
      if (this.closed) {
        await rm(file.path, { force: true })
        throw new Error('The browser tab was closed.')
      }
      file.bytes = bytes.length
      file.state = 'completed'
      return file
    } catch (error) {
      file.state = 'failed'
      throw error
    }
  }

  /** @param item - download directly attributable to the agent's browser tab. */
  download(item: DownloadItem): void {
    if (item.getTotalBytes() > MAX_BROWSER_FILE) { item.cancel(); return }
    const file = this.reserve(item.getFilename(), item.getMimeType(), 'download')
    this.downloads.add(item)
    item.setSavePath(file.path)
    item.on('updated', () => { if (item.getReceivedBytes() > MAX_BROWSER_FILE) item.cancel() })
    item.once('done', (_event, state) => {
      this.downloads.delete(item)
      file.bytes = item.getReceivedBytes()
      file.state = state === 'completed' && file.bytes <= MAX_BROWSER_FILE ? 'completed' : 'failed'
      if (file.state === 'failed') void rm(file.path, { force: true }).catch(() => {})
    })
  }

  /**
   * Copy approved file bytes into private staging before a page can read them.
   * @param inputs - Host-authorized local files.
   * @param signal - request cancellation.
   * @returns staged files the browser can consume for the lifetime of the tab.
   */
  async stage(inputs: readonly BrowserInputFile[], signal: AbortSignal): Promise<readonly string[]> {
    let remaining = Math.min(MAX_BROWSER_FILE, 8 * MAX_BROWSER_FILE - this.stagedBytes)
    const staged: string[] = []
    for (const input of inputs) {
      signal.throwIfAborted()
      if (input.size > remaining) throw new Error('Upload exceeds 5 MiB.')
      const handle = await open(input.path, 'r')
      let bytes: Buffer
      try {
        const buffer = Buffer.alloc(input.size + 1)
        const { bytesRead } = await handle.read(buffer)
        bytes = buffer.subarray(0, bytesRead)
      } finally { await handle.close() }
      if (bytes.length !== input.size || createHash('sha256').update(bytes).digest('hex') !== input.sha256) {
        throw new Error('The file changed after it was approved. Retry the upload.')
      }
      remaining -= input.size
      const root = mkdtempSync(join(this.root(), 'upload-'))
      const path = join(root, safeName(input.path))
      await writeFile(path, bytes, { mode: 0o600, flag: 'wx', signal })
      this.stagedBytes += bytes.length
      staged.push(path)
    }
    return staged
  }

  /** Stop downloads and release the tab's temporary files. */
  dispose(): void {
    this.closed = true
    for (const download of this.downloads) download.cancel()
    if (this.directory !== undefined) void rm(this.directory, { recursive: true, force: true }).catch(() => {})
  }

  private root(): string {
    if (this.closed) throw new Error('The browser tab was closed.')
    return this.directory ??= mkdtempSync(join(tmpdir(), 'dsh-browser-'))
  }

  private reserve(name: string, mime: string, kind: string): BrowserFile {
    if (this.files.size >= 24) {
      const oldest = [...this.files.values()].find(file => file.state !== 'pending')
      if (oldest === undefined) throw new Error('This browser tab has too many pending downloads.')
      this.files.delete(oldest.id)
      void rm(oldest.path, { force: true }).catch(() => {})
    }
    const file = { id: randomUUID(), path: join(this.root(), randomUUID() + '-' + safeName(name)),
      name: safeName(name), mime, kind, bytes: 0, state: 'pending' as const }
    this.files.set(file.id, file)
    return file
  }
}

function safeName(value: string): string {
  const name = basename(value).replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').slice(-120)
  return name === '' || name === '.' || name === '..' ? 'browser-file' : name
}
