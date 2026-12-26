/** Expose the Desktop shell's conversation browser through the normal tool pipeline. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { browserToolSchema, parseBrowserAction } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import type {} from '@deepseek-ai/dsh-api-workspace-files'
import { localDragResource } from './file-drag.ts'

interface BrowserResponse {
  readonly text: string
  readonly screenshot?: string
  readonly mimeType?: 'image/jpeg' | 'image/png' | 'image/webp'
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    desktopBrowserTransport: {
      schema: ReturnType<typeof browserToolSchema>
      run(args: unknown, sessionId: SessionId, signal: AbortSignal): Promise<BrowserResponse>
    }
  }
}

/**
 * Register the Browser transport only in the Desktop Host.
 * @param ctx - running Desktop profile context.
 * @param send - private connected shell transport.
 * @returns the registration fiber, awaited before Desktop signals readiness.
 */
export function installDesktopBrowserTransport(ctx: Context, send: (message: object) => Promise<void>): PromiseLike<unknown> {
  return ctx.plugin({
    name: 'desktop-browser-transport',
    inject: ['workspaceFiles', 'fs'],
    apply(scope: Context) {
      const lifetime = new AbortController()
      const waiting = new Map<string, { resolve: (value: BrowserResponse) => void; reject: (error: Error) => void }>()
      const receive = (message: unknown): void => {
        if (typeof message !== 'object' || message === null || !('type' in message)
          || message.type !== 'browser-control-result' || !('requestId' in message)
          || typeof message.requestId !== 'string') return
        const request = waiting.get(message.requestId)
        if (request === undefined) return
        if ('error' in message && typeof message.error === 'string') {
          request.reject(new Error(message.error))
          return
        }
        const result = 'result' in message ? message.result : undefined
        if (typeof result !== 'object' || result === null || !('text' in result) || typeof result.text !== 'string'
          || ('screenshot' in result && (typeof result.screenshot !== 'string' || result.screenshot.length > 7_000_000))) {
          request.reject(new Error('The Desktop shell returned an invalid browser result.'))
          return
        }
        const mime = 'mimeType' in result ? result.mimeType : undefined
        request.resolve({ text: result.text, ...('screenshot' in result && typeof result.screenshot === 'string'
          ? { screenshot: result.screenshot, mimeType: mime === 'image/png' || mime === 'image/webp' ? mime : 'image/jpeg' } : {}) })
      }
      scope.effect(() => {
        process.on('message', receive)
        return () => {
          lifetime.abort()
          process.off('message', receive)
        }
      }, 'desktop-browser.transport')
      scope.provide('desktopBrowserTransport', {
        schema: browserToolSchema(),
        async run(args, sessionId, cancellation) {
          const signal = AbortSignal.any([cancellation, lifetime.signal, AbortSignal.timeout(25_000)])
          signal.throwIfAborted()
          const action = parseBrowserAction(args)
          const fileScope = await scope.workspaceFiles.scopeOf(sessionId, signal)
          if (!fileScope) throw new Error('Desktop browser session unavailable')
          const localRoot = fileScope.roots.find(root => root.host.kind === 'local')?.rootDir
          const address = (path: string): string => {
            if (localRoot === undefined) throw new Error('Choose an accessible local file from this conversation.')
            return fileAddressFor(sessionId, localRoot, path)
          }
          const files = action.action === 'files.upload' || action.action === 'files.drop'
            ? await Promise.all(action.paths.map(async (path) => {
              const file = await localDragResource(scope, address(path), signal, 5 * 1024 * 1024)
              if (file === null) throw new Error('Choose an accessible local file from this conversation.')
              return file
            })) : undefined
          const previewAddress = action.action === 'preview' ? address(action.path) : undefined
          signal.throwIfAborted()
          const requestId = randomUUID()
          const abort = (): void => {
            void send({ type: 'browser-control-cancel', requestId }).catch(() => {
              // Cancellation already rejects the local invocation.
            })
            const reason: unknown = signal.reason
            waiting.get(requestId)?.reject(reason instanceof Error ? reason : new Error('Desktop browser cancelled.'))
          }
          try {
            const result = await new Promise<BrowserResponse>((resolve, reject) => {
              waiting.set(requestId, { resolve, reject })
              signal.addEventListener('abort', abort, { once: true })
              void send({ type: 'browser-control', requestId, sessionId, args: action, files, previewAddress }).catch(reject)
            })
            signal.throwIfAborted()
            return result
          } finally {
            signal.removeEventListener('abort', abort)
            waiting.delete(requestId)
          }
        },
      })
    },
  })
}
