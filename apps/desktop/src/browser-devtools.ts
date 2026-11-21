/** CDP diagnostics scoped to a single approved Chromium guest. */
import type { WebContents } from 'electron'
import { z } from 'zod'
import { BrowserFrames } from './browser-frames.ts'
import { installBrowserPrompt } from './browser-prompt.ts'

interface NetworkEntry {
  readonly id: string
  readonly url: string
  readonly method: string
  readonly resourceType: string
  readonly requestHeaders: Record<string, string>
  status?: number | undefined
  failed?: string | undefined
  complete?: boolean | undefined
  responseHeaders?: Record<string, string> | undefined
}

interface BrowserDialog {
  readonly type: string
  readonly message: string
  readonly defaultValue: string
}
const requestEvent = z.object({ request: z.object({ url: z.string(), method: z.string(), headers: z.record(z.string(), z.unknown()) }) })
const responseEvent = z.object({ response: z.object({ status: z.number(), headers: z.record(z.string(), z.unknown()) }) })
const postBody = z.object({ postData: z.string() })
const responseBodySchema = z.object({ body: z.string(), base64Encoded: z.boolean() })

function headers(value: Record<string, unknown> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(value ?? {}).slice(0, 100).map(([key, header]) =>
    [key, /^(?:authorization|proxy-authorization|cookie|set-cookie)$/iu.test(key) ? '[redacted]' : String(header).slice(0, 2048)]))
}

function limitedBody(body: string, encoded: boolean, maximum: number): object {
  return { text: body.slice(0, maximum), base64: encoded, truncated: body.length > maximum }
}

/** Keep the protocol session alive for network inspection and multi-call recordings. */
export class BrowserDevTools {
  /** Document identities and protocol routes belonging to this guest. */
  readonly frames: BrowserFrames
  private readonly requests = new Map<string, NetworkEntry>()
  private readonly observers = new Set<(method: string, params: Record<string, unknown>) => void>()
  private readonly dialogWaiters = new Set<(dialog: BrowserDialog) => void>()
  private dialog: BrowserDialog | null = null
  private ready: Promise<void> | undefined
  private disposePrompt: (() => void) | undefined

  /** @param contents - the exact agent tab, whose lifetime owns the CDP attachment. */
  constructor(private readonly contents: WebContents) {
    this.frames = new BrowserFrames((method, params, sessionId) => contents.debugger.sendCommand(method, params, sessionId))
    contents.debugger.on('message', this.receive)
    contents.debugger.on('detach', () => { this.ready = undefined; this.dialog = null; this.frames.clear() })
    contents.once('destroyed', () => {
      this.disposePrompt?.()
      this.observers.clear()
      this.dialogWaiters.clear()
      this.frames.clear()
    })
  }

  /** @returns after Chrome enables capture on the selected guest. */
  connect(): Promise<void> {
    if (this.ready !== undefined) return this.ready
    if (!this.contents.debugger.isAttached()) this.contents.debugger.attach('1.3')
    this.ready = Promise.all([
      this.contents.debugger.sendCommand('Page.enable'),
      this.contents.debugger.sendCommand('Runtime.enable'),
      this.contents.debugger.sendCommand('Network.enable', { maxTotalBufferSize: 8 * 1024 * 1024, maxResourceBufferSize: 1024 * 1024 }),
      this.frames.start(),
      installBrowserPrompt(this.contents, (method, params) => this.contents.debugger.sendCommand(method, params))
        .then((dispose) => { this.disposePrompt ??= dispose }),
    ]).then(() => {}).catch((error: unknown) => { this.ready = undefined; throw error })
    return this.ready
  }

  /**
   * Invoke a fixed Chromium command selected by the shell.
   * @param method - CDP command.
   * @param params - command arguments.
   * @param sessionId - optional child CDP session, for Lighthouse.
   * @returns Chromium's command result.
   */
  async send(method: string, params?: object, sessionId?: string): Promise<unknown> {
    await this.connect()
    return await this.contents.debugger.sendCommand(method, params, sessionId)
  }

  /** @param listener - receives events from this tab's main CDP session. @returns its unsubscribe callback. */
  observe(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.observers.add(listener)
    return () => { this.observers.delete(listener) }
  }

  /** @param operation - action that may block on a page dialog. @returns when it settles or the dialog opens. */
  async withDialog<T>(operation: () => Promise<T>): Promise<T | { dialog: BrowserDialog }> {
    if (this.dialog !== null) return { dialog: this.dialog }
    const opened = Promise.withResolvers<{ dialog: BrowserDialog }>()
    const onDialog = (dialog: BrowserDialog): void => { opened.resolve({ dialog }) }
    this.dialogWaiters.add(onDialog)
    try { return await Promise.race([operation(), opened.promise]) }
    finally { this.dialogWaiters.delete(onDialog) }
  }

  /** @param response - read, accept, or dismiss. @param promptText - optional replacement for a prompt. @returns the prior dialog. */
  async handleDialog(response: 'get' | 'accept' | 'dismiss', promptText?: string): Promise<BrowserDialog | null> {
    const current = this.dialog
    if (response !== 'get' && current !== null) {
      const value = current.type === 'prompt' && response === 'accept' ? promptText ?? current.defaultValue : undefined
      await this.send('Page.handleJavaScriptDialog', { accept: response === 'accept', ...(value === undefined ? {} : { promptText: value }) })
    }
    return current
  }

  /** @param url - literal URL filter. @param resourceType - resource kind. @param limit - maximum rows. @returns current requests. */
  list(url: string | undefined, resourceType: string | undefined, limit: number): object {
    const matching = [...this.requests.values()].filter(entry => (url === undefined || entry.url.includes(url))
      && (resourceType === undefined || entry.resourceType.toLowerCase() === resourceType.toLowerCase()))
    return { requests: matching.slice(-limit).map(({ requestHeaders: _request, responseHeaders: _response, ...entry }) => entry),
      truncated: matching.length > limit }
  }

  /**
   * Read a captured request and optionally its bounded bodies.
   * @param id - Chromium's captured request ID.
   * @param includeBody - request upload/response bytes from the guest buffer.
   * @param maximum - size limit for each body.
   * @returns captured metadata and available bodies, without refetching.
   */
  async get(id: string, includeBody: boolean, maximum: number): Promise<object> {
    const request = this.requests.get(id)
    if (request === undefined) throw new Error('Use network.list to find a current request ID.')
    if (!includeBody) return { request }
    const requestBody = this.send('Network.getRequestPostData', { requestId: id }).then(
      data => limitedBody(postBody.parse(data).postData, false, maximum), () => null)
    const responseBody = this.send('Network.getResponseBody', { requestId: id }).then(
      (data) => {
        const body = responseBodySchema.parse(data)
        return limitedBody(body.body, body.base64Encoded, maximum)
      }, () => null)
    return { request, requestBody: await requestBody, responseBody: await responseBody }
  }

  private readonly receive = (_event: Electron.Event, method: string, params: Record<string, unknown> = {}, sessionId?: string): void => {
    this.frames.receive(method, params, sessionId)
    if (sessionId !== undefined && sessionId !== '') return
    const id = typeof params.requestId === 'string' ? params.requestId : ''
    const known = this.requests.get(id)
    if (method === 'Network.requestWillBeSent' && id !== '') {
      const event = requestEvent.safeParse(params)
      if (!event.success) return
      if (this.requests.size >= 200 && known === undefined) {
        const oldest = this.requests.keys().next()
        if (!oldest.done) this.requests.delete(oldest.value)
      }
      const { request } = event.data
      this.requests.set(id, { id, url: request.url, method: request.method,
        resourceType: typeof params.type === 'string' ? params.type : 'Other', requestHeaders: headers(request.headers) })
    }
    if (method === 'Network.responseReceived' && known !== undefined) {
      const event = responseEvent.safeParse(params)
      if (!event.success) return
      known.status = event.data.response.status
      known.responseHeaders = headers(event.data.response.headers)
    }
    if (method === 'Network.loadingFinished' && known !== undefined) known.complete = true
    if (method === 'Network.loadingFailed' && known !== undefined) known.failed = String(params.errorText)
    if (method === 'Page.javascriptDialogOpening') {
      const { type, message, defaultPrompt } = params
      if (typeof type !== 'string' || typeof message !== 'string') return
      this.dialog = { type, message, defaultValue: typeof defaultPrompt === 'string' ? defaultPrompt : '' }
      for (const resolve of this.dialogWaiters) resolve(this.dialog)
    }
    if (method === 'Page.javascriptDialogClosed') this.dialog = null
    for (const listener of this.observers) listener(method, params)
  }
}
