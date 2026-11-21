/** Session-owned Chromium tab commands and their model-visible results. */
import type { WebContents } from 'electron'
import { z } from 'zod'
import { parseBrowserAction, type BrowserAction } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'
import { BrowserArtifacts, type BrowserInputFile } from './browser-artifacts.ts'
import { BrowserDevTools } from './browser-devtools.ts'
import type { DesktopBrowserGuests } from './browser-guests.ts'
import { auditBrowser } from './browser-lighthouse.ts'
import {
  clickPoint, dragPointer, elementScript, evaluate, fieldScript, nativeKey, snapshotScript, waitForPage, type FrameSelection,
} from './browser-page.ts'
import { BrowserProfiling, type BrowserProfileAction } from './browser-profiling.ts'
import { captureBrowserScreenshot } from './browser-screenshot.ts'

/** Validate a request from the Desktop Host before selecting a renderer or tab. */
export const browserInvocation = z.object({
  type: z.literal('browser-control'), requestId: z.uuid(), sessionId: z.string().min(1).max(256), args: z.unknown(),
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u) })).max(8).optional(),
  previewAddress: z.string().max(16384).optional(),
})

/** The private Desktop transport returns text, with an optional compressed capture. */
export interface DesktopBrowserResult {
  readonly text: string
  readonly screenshot?: string
  readonly mimeType?: 'image/jpeg' | 'image/png' | 'image/webp'
}

interface InvocationResources {
  readonly files?: readonly BrowserInputFile[] | undefined
  readonly previewAddress?: string | undefined
}

interface BrowserTab {
  readonly id: string
  readonly contents: WebContents
  readonly console: { level: string; message: string }[]
  readonly cdp: BrowserDevTools
  readonly files: BrowserArtifacts
  readonly profiling: BrowserProfiling
}

interface BrowserSession {
  readonly tabs: Map<string, BrowserTab>
  selected?: string | undefined
}

type PageAction = Exclude<BrowserAction, { action: 'open' | 'tabs.open' | 'tabs.list' | 'tabs.focus' | 'tabs.close' | 'preview' }>
const levels = ['debug', 'info', 'warning', 'error']
const pageUrl = (contents: WebContents): string => contents.getURL().startsWith('about:blank') ? 'about:blank' : contents.getURL()

function result(value: object): DesktopBrowserResult {
  return { text: JSON.stringify(value) }
}

function tabInfo(tab: BrowserTab): object {
  return { tabId: tab.id, url: pageUrl(tab.contents), title: tab.contents.getTitle(), loading: tab.contents.isLoading() }
}

function watchPage(contents: WebContents, id: string): BrowserTab {
  const console: BrowserTab['console'] = []
  const files = new BrowserArtifacts()
  const cdp = new BrowserDevTools(contents)
  const record = (level: string, message: string): void => {
    console.push({ level, message: message.slice(0, 2048) })
    if (console.length > 100) console.shift()
  }
  contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) console.length = 0
  })
  contents.on('console-message', ({ level, message }) => { record(level, message) })
  cdp.observe((method, params) => {
    if (method === 'Runtime.exceptionThrown') {
      const details = z.object({ exceptionDetails: z.object({ text: z.string(),
        exception: z.object({ description: z.string().optional() }).optional() }) }).safeParse(params)
      if (details.success) record('error', details.data.exceptionDetails.exception?.description ?? details.data.exceptionDetails.text)
    }
  })
  contents.once('destroyed', () => { files.dispose() })
  const profiling = new BrowserProfiling(contents, cdp, files)
  return { id, contents, console, cdp, files, profiling }
}

async function navigation(contents: WebContents, action: () => void, signal: AbortSignal): Promise<void> {
  let off = (): void => {}
  try {
    await new Promise<void>((resolve, reject) => {
      const done = (): void => { resolve() }
      const fail = (_event: Electron.Event, code: number, description: string, _url: string, main: boolean): void => {
        if (main && code !== -3) reject(new Error(description))
      }
      const abort = (): void => {
        if (!contents.isDestroyed()) contents.stop()
        const reason: unknown = signal.reason
        reject(reason instanceof Error ? reason : new Error('Browser navigation cancelled.'))
      }
      contents.once('did-finish-load', done)
      contents.once('did-navigate-in-page', done)
      contents.once('destroyed', done)
      contents.on('did-fail-load', fail)
      signal.addEventListener('abort', abort, { once: true })
      off = () => {
        contents.off('did-finish-load', done); contents.off('did-navigate-in-page', done)
        contents.off('destroyed', done); contents.off('did-fail-load', fail); signal.removeEventListener('abort', abort)
      }
      signal.throwIfAborted()
      action()
    })
  } finally { off() }
}

async function screenshot(tab: BrowserTab, selection: FrameSelection | undefined,
  args: Extract<BrowserAction, { action: 'screenshot' }>, signal: AbortSignal): Promise<DesktopBrowserResult> {
  const { cdp, contents, files } = tab
  const { bytes, format } = await captureBrowserScreenshot(contents, cdp, selection, args, signal)
  signal.throwIfAborted()
  const mimeType = `image/${format}` as const
  const file = await files.save(`screenshot.${format}`, mimeType, bytes, 'screenshot')
  return { ...result({ tabId: tab.id, url: pageUrl(contents), file }), screenshot: bytes.toString('base64'), mimeType }
}

async function upload(tab: BrowserTab, selection: FrameSelection | undefined, args: Extract<BrowserAction, { action: 'files.upload' | 'files.drop' }>,
  input: readonly BrowserInputFile[], signal: AbortSignal): Promise<void> {
  const { contents, cdp, files } = tab
  if (args.action === 'files.drop') {
    const staged = await files.stage(input, signal)
    const position = await clickPoint(contents, cdp.frames, selection, args.selector)
    const data = { items: [], files: staged, dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      signal.throwIfAborted()
      await cdp.send('Input.dispatchDragEvent', { type, ...position, data })
    }
    return
  }
  const frame = selection?.frame ?? (await cdp.frames.resolve()).frame
  await cdp.frames.withElement(frame, elementScript(args.selector, `
    if (!(element instanceof HTMLInputElement) || element.type !== 'file' || (!element.multiple && ${input.length} > 1)) {
      throw new Error('Choose a file input that supports the number of files.');
    }
    return element;
  `), async (objectId) => {
    const staged = await files.stage(input, signal)
    signal.throwIfAborted()
    await cdp.send('DOM.setFileInputFiles', { objectId, files: staged }, frame.sessionId)
  })
}

/** The live browser only controls tabs created by this exact conversation. */
export class DesktopBrowserAutomation {
  private readonly sessions = new Map<string, BrowserSession>()
  private readonly busy = new Set<string>()

  /** @param guests - approved guest owner. @param sendKey - scoped native input delivery. */
  constructor(private readonly guests: DesktopBrowserGuests,
    private readonly sendKey: (contents: WebContents, key: string, character: boolean,
      modifiers?: NonNullable<Electron.KeyboardInputEvent['modifiers']>) => void) {}

  /**
   * Apply one catalog operation in its owning conversation.
   * @param owner - authenticated main renderer.
   * @param sessionId - exact Host conversation.
   * @param value - raw model arguments.
   * @param signal - cancellation or transport deadline.
   * @param resources - file capabilities checked by the Host.
   * @returns bounded observations and optional image content.
   */
  async run(owner: WebContents, sessionId: string, value: unknown, signal: AbortSignal,
    resources: InvocationResources = {}): Promise<DesktopBrowserResult> {
    const args = parseBrowserAction(value)
    if (this.busy.has(sessionId)) throw new Error('Run one browser action at a time in this conversation.')
    signal.throwIfAborted()
    this.busy.add(sessionId)
    try {
      const existing = this.sessions.get(sessionId)
      if (args.action === 'tabs.list') return this.list(existing)
      if (args.action === 'preview') {
        if (resources.previewAddress === undefined) throw new Error('Preview requires a file from the Desktop Host.')
        this.guests.command(owner, { kind: 'preview', sessionId, address: resources.previewAddress })
        return result({ path: args.path, opened: true })
      }
      const session = existing ?? { tabs: new Map<string, BrowserTab>() }
      const id = 'tabId' in args ? args.tabId ?? session.selected : session.selected
      const tab = id === undefined ? undefined : session.tabs.get(id)
      if (args.action === 'tabs.open' || (args.action === 'open' && tab === undefined && args.tabId === undefined)) {
        if (session.tabs.size >= 12) throw new Error('Close a browser tab before opening another.')
        this.sessions.set(sessionId, session)
        return await this.open(owner, sessionId, session, args.url, args.action === 'open' || args.focus !== false, signal)
      }
      if (tab === undefined || tab.contents.isDestroyed()) throw new Error('Use tabs.open or choose a live tab ID from tabs.list.')
      if (args.action === 'tabs.focus') {
        session.selected = tab.id
        this.guests.command(owner, { kind: 'focus', sessionId, request: tab.id })
        return result(tabInfo(tab))
      }
      if (args.action === 'tabs.close') {
        this.guests.command(owner, { kind: 'close', sessionId, request: tab.id })
        tab.contents.close({ waitForBeforeUnload: false })
        this.forget(sessionId, session, tab.id)
        return this.list(session)
      }
      if (args.action === 'open') return await this.page(tab, { ...args, action: 'navigate' }, signal, resources)
      return await this.page(tab, args, signal, resources)
    } finally { this.busy.delete(sessionId) }
  }

  private list(session: BrowserSession | undefined): DesktopBrowserResult {
    return result({ selected: session?.selected ?? null, tabs: [...(session?.tabs.values() ?? [])].map(tabInfo) })
  }

  private forget(sessionId: string, session: BrowserSession, id: string): void {
    session.tabs.delete(id)
    if (session.selected === id) session.selected = [...session.tabs.keys()].at(-1)
    if (session.tabs.size === 0 && this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
  }

  private async open(owner: WebContents, sessionId: string, session: BrowserSession, url: string | undefined,
    focus: boolean, signal: AbortSignal): Promise<DesktopBrowserResult> {
    const previous = session.selected
    const attached = Promise.withResolvers<BrowserTab>()
    const opened = this.guests.openForAgent(owner, sessionId, url === 'about:blank' ? undefined : url, signal, async (contents, id) => {
      const tab = watchPage(contents, id)
      session.tabs.set(id, tab)
      if (focus || previous === undefined) session.selected = id
      contents.once('destroyed', () => { this.forget(sessionId, session, id) })
      this.guests.registerDownloads(contents, (item) => { tab.files.download(item) })
      attached.resolve(tab)
      await tab.cdp.connect()
    })
    try {
      await Promise.race([
        opened.then(() => undefined),
        attached.promise.then(tab => tab.cdp.withDialog(() => opened)),
      ])
      const tab = await attached.promise
      if (!focus && previous !== undefined) this.guests.command(owner, { kind: 'focus', sessionId, request: previous })
      const dialog = await tab.cdp.handleDialog('get')
      return result({ ...tabInfo(tab), dialog })
    } catch (error) {
      if (session.tabs.size === 0) this.sessions.delete(sessionId)
      throw error
    }
  }

  private async page(tab: BrowserTab, args: PageAction, signal: AbortSignal,
    resources: InvocationResources): Promise<DesktopBrowserResult> {
    const { contents, cdp, files } = tab
    if (args.action === 'dialog') return result({ dialog: await cdp.handleDialog(args.response, args.promptText) })
    const run = async (): Promise<DesktopBrowserResult> => {
      const selection = 'frameId' in args && args.frameId !== undefined && args.action !== 'wait'
        ? await cdp.frames.resolve(args.frameId) : undefined
      const frame = selection?.frame
      switch (args.action) {
        case 'navigate': {
          if (args.url !== 'about:blank' && !this.guests.canNavigate(args.url)) throw new Error('Use an HTTP(S) address outside the DSH application.')
          const stop = (): void => { if (!contents.isDestroyed()) contents.stop() }
          signal.addEventListener('abort', stop, { once: true })
          try { await contents.loadURL(args.url) } finally { signal.removeEventListener('abort', stop) }
          return result(tabInfo(tab))
        }
        case 'back':
        case 'forward': {
          const history = contents.navigationHistory
          if (args.action === 'back' ? !history.canGoBack() : !history.canGoForward()) throw new Error('No page in that direction.')
          await navigation(contents, () => { if (args.action === 'back') history.goBack(); else history.goForward() }, signal)
          return result(tabInfo(tab))
        }
        case 'reload': await navigation(contents, () => { contents.reload() }, signal); return result(tabInfo(tab))
        case 'stop': contents.stop(); return result(tabInfo(tab))
        case 'frames': return result({ frames: await cdp.frames.list() })
        case 'snapshot':
        case 'find': {
          const script = args.action === 'find' ? snapshotScript({ query: args.text, limit: args.limit }) : snapshotScript(args)
          const text = await evaluate(contents, cdp.frames, frame, script)
          if (typeof text !== 'string') throw new Error('The page returned no snapshot.')
          return { text }
        }
        case 'evaluate': {
          const script = args.selector === undefined ? args.script : elementScript(args.selector, `return (${args.script})(element);`)
          const value = await evaluate(contents, cdp.frames, frame, script)
          const text = JSON.stringify({ value: value ?? null })
          if (text.length > 60_000) throw new Error('Return a smaller JSON value from evaluate.')
          return { text }
        }
        case 'click':
        case 'hover': {
          const position = await clickPoint(contents, cdp.frames, selection, args.selector)
          signal.throwIfAborted()
          if (args.action === 'hover') await cdp.send('Input.dispatchMouseEvent', { ...position, type: 'mouseMoved' })
          else {
            const modifier = { Alt: 1, Control: 2, Meta: 4, Shift: 8 }
            const params = { ...position, button: args.button ?? 'left', modifiers: (args.modifiers ?? []).reduce((mask, key) => mask | modifier[key], 0) }
            for (let clickCount = 1; clickCount <= (args.count ?? 1); clickCount++) {
              await cdp.send('Input.dispatchMouseEvent', { ...params, type: 'mousePressed', clickCount })
              await cdp.send('Input.dispatchMouseEvent', { ...params, type: 'mouseReleased', clickCount })
            }
          }
          // Wait for the renderer to process the input. A synchronous page
          // dialog can suspend this command and complete the outer dialog race.
          await cdp.send('Runtime.evaluate', { expression: 'void 0' })
          return result(tabInfo(tab))
        }
        case 'drag': {
          const to = await clickPoint(contents, cdp.frames, selection, args.to)
          const from = await clickPoint(contents, cdp.frames, selection, args.from)
          await dragPointer(cdp, from, to, signal)
          return result(tabInfo(tab))
        }
        case 'fill':
        case 'fill_form':
        case 'select':
        case 'check': {
          for (const field of args.action === 'fill_form' ? args.fields : [args]) {
            signal.throwIfAborted()
            if (await evaluate(contents, cdp.frames, frame, fieldScript(field)) !== true) throw new Error(`The requested state did not hold at ${field.selector}.`)
          }
          return result(tabInfo(tab))
        }
        case 'press': {
          if (args.selector !== undefined && await evaluate(contents, cdp.frames, frame,
            elementScript(args.selector, 'element.focus(); return document.activeElement === element;')) !== true) {
            throw new Error('Choose a focusable control for keyboard input.')
          }
          const key = nativeKey(args.key)
          signal.throwIfAborted()
          // Native delivery reaches an embedded guest even when the chat owns focus.
          this.sendKey(contents, key.key, key.character, key.modifiers)
          return { text: `Pressed ${args.key}.` }
        }
        case 'scroll': {
          const coords = JSON.stringify([args.deltaX ?? 0, args.deltaY])
          await evaluate(contents, cdp.frames, frame, args.selector === undefined ? `window.scrollBy(...${coords})`
            : elementScript(args.selector, `element.scrollBy(...${coords});`))
          return result(tabInfo(tab))
        }
        case 'wait': await waitForPage(args, contents, cdp.frames, signal); return result(tabInfo(tab))
        case 'screenshot': return await screenshot(tab, selection, args, signal)
        case 'files.upload':
        case 'files.drop': {
          if (resources.files?.length !== args.paths.length) throw new Error('File transfer requires authorization from the Desktop Host.')
          await upload(tab, selection, args, resources.files, signal)
          return result(tabInfo(tab))
        }
        case 'files.list': return result({ files: files.list() })
        case 'files.get': return result({ file: files.get(args.fileId) })
        case 'console': {
          const threshold = levels.indexOf(args.level ?? 'debug')
          const messages = tab.console.filter(entry => levels.indexOf(entry.level) >= threshold)
          return result({ messages: messages.slice(-(args.limit ?? 30)), truncated: messages.length > (args.limit ?? 30) })
        }
        case 'network.list': return result(cdp.list(args.urlContains, args.resourceType, args.limit ?? 30))
        case 'network.get': return result(await cdp.get(args.requestId, args.includeBody === true, args.maxBodyChars ?? 4000))
        case 'lighthouse': return result(await auditBrowser(contents, cdp, files, signal))
        default: return result(await tab.profiling.run(args satisfies BrowserProfileAction, signal))
      }
    }
    const outcome = await cdp.withDialog(run)
    signal.throwIfAborted()
    return 'dialog' in outcome ? result({ tabId: tab.id, ...outcome }) : outcome
  }
}
