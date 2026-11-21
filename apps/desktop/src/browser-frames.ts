/** Resolve live documents and element handles inside one Chromium guest. */
import { z } from 'zod'

type Send = (method: string, params?: object, sessionId?: string) => Promise<unknown>

const protocolFrame = z.object({
  id: z.string(), loaderId: z.string(), parentId: z.string().optional(), url: z.string(), name: z.string().optional(),
})
interface FrameTree {
  readonly frame: z.infer<typeof protocolFrame>
  readonly childFrames?: readonly FrameTree[] | undefined
}
const frameTree: z.ZodType<FrameTree> = z.object({
  frame: protocolFrame, childFrames: z.lazy(() => z.array(frameTree)).optional(),
})
const frameResult = z.object({ frameTree })
const attachResult = z.object({ sessionId: z.string(), targetInfo: z.object({ type: z.literal('iframe') }) })
const sessionResult = z.object({ sessionId: z.string() })
const executionResult = z.object({
  result: z.object({ value: z.unknown().optional(), objectId: z.string().optional() }),
  exceptionDetails: z.object({ text: z.string(), exception: z.object({ description: z.string().optional() }).optional() }).optional(),
})
const objectResult = z.object({ object: z.object({ objectId: z.string() }) })
const ownerResult = z.object({ backendNodeId: z.number().int() })
const autoAttach = {
  autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: 'iframe' }, { exclude: true }],
}

/** The document and CDP route from the same inventory snapshot. */
export interface BrowserFrame {
  readonly id: string
  readonly documentId: string
  readonly parentId?: string | undefined
  readonly url: string
  readonly name: string
  readonly sessionId?: string | undefined
}

/** Track Chromium's same-process frames and its separate iframe targets. */
export class BrowserFrames {
  private readonly children = new Map<string, { parent: string | undefined; ready: Promise<void> }>()

  /** @param send - transport for the exact Chromium guest. */
  constructor(private readonly send: Send) {}

  /** Listen for out-of-process frames in this guest. */
  async start(): Promise<void> { await this.send('Target.setAutoAttach', autoAttach) }

  /** Release CDP routing state when the debugger disconnects. */
  clear(): void { this.children.clear() }

  /** @param method - CDP event. @param params - CDP payload. @param sessionId - event's owning session. */
  receive(method: string, params: unknown, sessionId?: string): void {
    const parent = sessionId === '' ? undefined : sessionId
    if (parent !== undefined && !this.children.has(parent)) return
    if (method === 'Target.detachedFromTarget') {
      const detached = sessionResult.safeParse(params)
      if (!detached.success) return
      const expired = new Set([detached.data.sessionId])
      for (const [id, child] of this.children) {
        if (expired.has(id) || (child.parent !== undefined && expired.has(child.parent))) {
          expired.add(id)
          this.children.delete(id)
        }
      }
    }
    if (method === 'Target.attachedToTarget') {
      const attached = attachResult.safeParse(params)
      if (!attached.success) return
      const id = attached.data.sessionId
      const ready = this.send('Target.setAutoAttach', autoAttach, id).then(() => {})
      this.children.set(id, { parent, ready })
      // A frame can disappear whilst Chromium is wiring up its child session.
      void ready.catch(() => {})
    }
  }

  /** @returns live documents without exposing their protocol session IDs. */
  async list(): Promise<object[]> {
    const tree = await this.tree()
    return [...tree.values()].map(({ documentId, url, name, parentId }) => ({
      id: documentId, url, name, parentId: parentId === undefined ? null : tree.get(parentId)?.documentId ?? null,
    }))
  }

  /** @param id - optional live document ID. @returns the selected document in its inventory. */
  async resolve(id?: string): Promise<{ frame: BrowserFrame; tree: ReadonlyMap<string, BrowserFrame> }> {
    const tree = await this.tree()
    const frame = [...tree.values()].find(candidate => id === undefined ? candidate.parentId === undefined : candidate.documentId === id)
    if (frame === undefined) throw new Error('Use frames to select a live browser document.')
    return { frame, tree }
  }

  /** @param frame - exact document. @param expression - JavaScript expression. @returns its JSON result. */
  async evaluate(frame: BrowserFrame, expression: string): Promise<unknown> {
    return (await this.evaluateIn(frame, expression, true)).value
  }

  /**
   * Resolve a DOM element in the exact document and release its CDP handle after use.
   * @param frame - target document.
   * @param expression - operation returning a DOM element.
   * @param use - operation on that handle.
   */
  async withElement<T>(frame: BrowserFrame, expression: string, use: (objectId: string) => Promise<T>): Promise<T> {
    const { objectId } = await this.evaluateIn(frame, expression, false)
    if (objectId === undefined) throw new Error('The element is no longer available.')
    return await this.withObject(frame, objectId, use)
  }

  /**
   * Evaluate a function against the live iframe element in its owning document.
   * @param child - the embedded document.
   * @param parent - its parent document.
   * @param expression - function applied to the iframe element as `this`.
   * @returns its JSON value.
   */
  async frameOwner(child: BrowserFrame, parent: BrowserFrame, expression: string): Promise<unknown> {
    const { backendNodeId } = ownerResult.parse(await this.send('DOM.getFrameOwner', { frameId: child.id }, parent.sessionId))
    const { object } = objectResult.parse(await this.send('DOM.resolveNode', { backendNodeId }, parent.sessionId))
    return await this.withObject(parent, object.objectId, async (objectId) => {
      const value = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: expression, returnByValue: true }, parent.sessionId)
      return this.result(value).value
    })
  }

  private async tree(): Promise<Map<string, BrowserFrame>> {
    const root = frameResult.parse(await this.send('Page.getFrameTree')).frameTree
    const frames = new Map<string, BrowserFrame>()
    const add = ({ frame, childFrames }: FrameTree, sessionId?: string): void => {
      frames.set(frame.id, { id: frame.id, documentId: frame.id + ':' + frame.loaderId,
        parentId: frame.parentId, url: frame.url, name: frame.name ?? '', sessionId })
      for (const child of childFrames ?? []) add(child, sessionId)
    }
    add(root)
    const inspected = new Set<string>()
    // New nested targets may attach while the parent is resuming.
    while (true) {
      const children = [...this.children].filter(([id]) => !inspected.has(id))
      if (children.length === 0) break
      await Promise.all(children.map(async ([id, child]) => {
        inspected.add(id)
        try {
          await child.ready
          const { frameTree: tree } = frameResult.parse(await this.send('Page.getFrameTree', {}, id))
          add(tree, id)
        } catch (error) {
          if (this.children.has(id)) throw error
        }
      }))
    }
    return frames
  }

  private async evaluateIn(frame: BrowserFrame, expression: string, returnByValue: boolean): Promise<z.infer<typeof executionResult>['result']> {
    const { executionContextId } = z.object({ executionContextId: z.number() }).parse(await this.send('Page.createIsolatedWorld', {
      frameId: frame.id, worldName: 'dsh-browser-operation',
    }, frame.sessionId))
    const value = await this.send('Runtime.evaluate', {
      contextId: executionContextId, expression, returnByValue, awaitPromise: true, userGesture: true,
    }, frame.sessionId)
    return this.result(value)
  }

  private result(value: unknown): z.infer<typeof executionResult>['result'] {
    const { result, exceptionDetails } = executionResult.parse(value)
    if (exceptionDetails !== undefined) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result
  }

  private async withObject<T>(frame: BrowserFrame, objectId: string, use: (objectId: string) => Promise<T>): Promise<T> {
    try { return await use(objectId) }
    finally { await this.send('Runtime.releaseObject', { objectId }, frame.sessionId).catch(() => undefined) }
  }
}
