/** Lighthouse snapshot audit over one scoped Electron CDP target. */
import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { z } from 'zod'
import type { BrowserArtifacts } from './browser-artifacts.ts'
import type { BrowserDevTools } from './browser-devtools.ts'

const target = z.object({ targetInfo: z.object({ targetId: z.string() }) })
const attached = z.object({ sessionId: z.string() })

/**
 * Inspect the loaded document and save HTML and JSON Lighthouse reports.
 * @param contents - approved Chromium guest.
 * @param cdp - CDP commands for that guest.
 * @param files - tab-scoped artifacts.
 * @param signal - request cancellation.
 * @returns category scores, unsuccessful audits and report file IDs.
 */
export async function auditBrowser(contents: WebContents, cdp: BrowserDevTools, files: BrowserArtifacts,
  signal: AbortSignal): Promise<object> {
  const { snapshot, generateReport } = await import('lighthouse')
  const { targetInfo } = target.parse(await cdp.send('Target.getTargetInfo'))
  const sessions = new Map<string, EventEmitter>()
  const session = (id: string) => {
    const emitter = Object.assign(new EventEmitter(), {
      id: () => id,
      send: async (method: string, params?: object) => {
        const value = await cdp.send(method, params, id)
        if (method !== 'Target.getTargetInfo') return value
        const info = z.object({ targetInfo: z.looseObject({ targetId: z.string(), type: z.string() }) }).parse(value).targetInfo
        // Lighthouse knows Chromium page targets, including the Electron guest we attached to directly.
        return { targetInfo: info.targetId === targetInfo.targetId ? { ...info, type: 'page' } : info }
      },
      detach: async () => {
        if (!sessions.delete(id)) return
        await cdp.send('Target.detachFromTarget', { sessionId: id })
      },
    })
    sessions.set(id, emitter)
    return emitter
  }
  const receive = (_event: Electron.Event, method: string, params: unknown, id?: string): void => {
    if (id === undefined) return
    const emitter = sessions.get(id)
    if (emitter === undefined) return
    if (method === 'Target.attachedToTarget') {
      const child = attached.safeParse(params)
      if (child.success) emitter.emit('sessionattached', session(child.data.sessionId))
    }
    if (method === 'Target.detachedFromTarget') {
      const child = attached.safeParse(params)
      if (child.success) sessions.delete(child.data.sessionId)
    }
    emitter.emit(method, params)
    emitter.emit('*', method, params)
  }
  contents.debugger.on('message', receive)
  const cancelled = Promise.withResolvers<never>()
  const abort = (): void => {
    const reason: unknown = signal.reason
    cancelled.reject(reason instanceof Error ? reason : new Error('Lighthouse cancelled.'))
  }
  try {
    const { sessionId } = attached.parse(await cdp.send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true }))
    const root = session(sessionId)
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    // Lighthouse snapshot uses these two Puppeteer methods to attach to the
    // existing page. Keep the CDP adapter local rather than exposing a debug port.
    const page = { url: () => contents.getURL(), target: () => ({ createCDPSession: () => Promise.resolve(root) }) }
    const running = Reflect.apply(snapshot, undefined, [page, { flags: {
      onlyCategories: ['accessibility', 'seo', 'best-practices'], formFactor: 'desktop',
      screenEmulation: { disabled: true }, throttlingMethod: 'provided',
      disableStorageReset: true, disableFullPageScreenshot: true,
    } }]) as ReturnType<typeof snapshot>
    const result = await Promise.race([running, cancelled.promise])
    if (result === undefined) throw new Error('Lighthouse could not produce a report for this page.')
    return {
      scores: Object.values(result.lhr.categories).map(({ id, title, score }) => ({ id, title, score })),
      failures: Object.values(result.lhr.audits).filter(audit => audit.score !== null && audit.score < 1).slice(0, 100)
        .map(({ id, title, description }) => ({ id, title, description })),
      files: await Promise.all([
        files.save('lighthouse.json', 'application/json', Buffer.from(generateReport(result.lhr, 'json')), 'lighthouse'),
        files.save('lighthouse.html', 'text/html', Buffer.from(generateReport(result.lhr, 'html')), 'lighthouse'),
      ]),
    }
  } finally {
    signal.removeEventListener('abort', abort)
    contents.debugger.off('message', receive)
    await Promise.allSettled([...sessions.keys()].map(id => cdp.send('Target.detachFromTarget', { sessionId: id })))
  }
}
