/** Capture the displayed Chromium surface with a bounded lifetime. */
import type { WebContents } from 'electron'
import { z } from 'zod'
import type { BrowserAction } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'
import type { BrowserDevTools } from './browser-devtools.ts'
import { elementBounds, screenshotBounds, type FrameSelection } from './browser-page.ts'

type Screenshot = Extract<BrowserAction, { action: 'screenshot' }>
const layout = z.object({
  cssContentSize: elementBounds,
  cssVisualViewport: z.object({ pageX: z.number(), pageY: z.number(),
    clientWidth: z.number().positive(), clientHeight: z.number().positive() }),
})
const capture = z.object({ data: z.base64() })
const painting = { stayHidden: false, stayAwake: true }

async function bounded<T>(signal: AbortSignal, milliseconds: number, run: (deadline: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(milliseconds)])
  deadline.throwIfAborted()
  const interrupted = Promise.withResolvers<never>()
  const cancel = (): void => {
    const reason: unknown = deadline.reason
    interrupted.reject(reason instanceof Error ? reason : new Error('Screenshot cancelled.'))
  }
  deadline.addEventListener('abort', cancel, { once: true })
  try { return await Promise.race([run(deadline), interrupted.promise]) }
  finally { deadline.removeEventListener('abort', cancel) }
}

/**
 * Capture a viewport, a full document or an element in any frame.
 * @param contents - approved Chromium guest.
 * @param cdp - attached debugger for the tab.
 * @param selection - optional scoped live frame.
 * @param args - screenshot options.
 * @param signal - request lifetime.
 * @returns encoded image bytes in the requested format.
 */
export async function captureBrowserScreenshot(contents: WebContents, cdp: BrowserDevTools, selection: FrameSelection | undefined,
  args: Screenshot, signal: AbortSignal): Promise<{ bytes: Buffer; format: 'png' | 'jpeg' | 'webp' }> {
  return await bounded(signal, 20_000, async (deadline) => {
    const element = args.selector === undefined ? undefined : await screenshotBounds(contents, cdp.frames, selection, args.selector)
    deadline.throwIfAborted()
    const { cssContentSize, cssVisualViewport: view } = layout.parse(await cdp.send('Page.getLayoutMetrics'))
    const viewport = { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight }
    const bounds = element ?? (args.fullPage === true ? cssContentSize : viewport)
    const scale = Math.min(1, (args.maxWidth ?? 1440) / bounds.width, Math.sqrt(10_000_000 / (bounds.width * bounds.height)))
    const format = args.format ?? 'jpeg'
    const quality = args.quality ?? 82
    const inViewport = bounds.x >= viewport.x && bounds.y >= viewport.y
      && bounds.x + bounds.width <= viewport.x + viewport.width && bounds.y + bounds.height <= viewport.y + viewport.height
    const rect = { x: Math.floor(bounds.x - viewport.x), y: Math.floor(bounds.y - viewport.y),
      width: Math.ceil(bounds.width), height: Math.ceil(bounds.height) }

    try {
      const bytes = await bounded(deadline, 8_000, async (attempt) => {
        if (element !== undefined) {
          // A scroll can leave the composited surface behind the document geometry.
          await contents.capturePage(undefined, painting)
        }
        attempt.throwIfAborted()
        const { data } = capture.parse(await cdp.send('Page.captureScreenshot', { format, clip: { ...bounds, scale },
          captureBeyondViewport: !inViewport, fromSurface: true, ...(format === 'png' ? {} : { quality }) }))
        return Buffer.from(data, 'base64')
      })
      return { bytes, format }
    } catch (error) {
      deadline.throwIfAborted()
      if (!inViewport || format === 'webp') throw error
      // Electron can read the visible surface directly if DevTools' capture stalls.
      let image = await contents.capturePage(rect, painting)
      deadline.throwIfAborted()
      if (image.isEmpty()) throw error
      if (scale < 1) image = image.resize({ width: Math.max(1, Math.round(image.getSize().width * scale)) })
      return { bytes: format === 'png' ? image.toPNG() : image.toJPEG(quality), format }
    }
  })
}
