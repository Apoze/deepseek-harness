/** Keep Chromium's synchronous text prompt available to an agent-owned guest. */
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'

type Send = (method: string, params?: object) => Promise<unknown>
type DialogCallback = (accept: boolean, text: string) => void
const handled = new WeakSet<WebContents>()

/**
 * Register both document scripts and keep Electron's handler for other dialog types.
 * Chromium supplies the prompt, its return value and the normal CDP dialog events.
 * @param guest - verified agent-owned webview.
 * @param send - its attached debugger.
 * @returns prompt cleanup on the first install, once both document scripts are registered.
 */
export async function installBrowserPrompt(guest: WebContents, send: Send): Promise<(() => void) | undefined> {
  const request = JSON.stringify('dsh-prompt-' + randomUUID())
  const reply = JSON.stringify('dsh-prompt-' + randomUUID())
  // Electron replaces prompt in the page world. A fresh isolated world still
  // has Chromium's implementation and can return its value synchronously.
  await send('Page.addScriptToEvaluateOnNewDocument', { worldName: 'dsh-browser-prompt', runImmediately: true, source: `(() => {
    const prompt = window.prompt.bind(window);
    document.addEventListener(${request}, ({ detail }) => {
      const [message, initial] = JSON.parse(detail);
      const value = prompt(message, initial);
      document.dispatchEvent(new CustomEvent(${reply}, { detail: JSON.stringify(value) }));
    });
  })()` })
  await send('Page.addScriptToEvaluateOnNewDocument', { runImmediately: true, source: `(() => {
    const document = window.document;
    const Event = window.CustomEvent;
    window.prompt = (message = '', initial = '') => {
      let value = null;
      const receive = ({ detail }) => { value = JSON.parse(detail); };
      document.addEventListener(${reply}, receive, { once: true });
      try {
        document.dispatchEvent(new Event(${request}, { detail: JSON.stringify([String(message), String(initial)]) }));
        return value;
      } finally { document.removeEventListener(${reply}, receive); }
    };
  })()` })
  // Electron's default internal handler cancels prompts before CDP can answer.
  // Change only this guest's handler and only for a prompt. Chromium still owns
  // dialog admission (user activation/origin/sandbox) and the response.
  if (handled.has(guest)) return
  const dialogs: EventEmitter = guest
  const electronHandler = dialogs.listeners('-run-dialog')[0] as ((info: unknown, callback: DialogCallback) => void) | undefined
  if (electronHandler === undefined) return
  handled.add(guest)
  dialogs.removeListener('-run-dialog', electronHandler)
  let expiry: NodeJS.Timeout | undefined
  dialogs.on('-run-dialog', (info: { dialogType: string }, callback: DialogCallback) => {
    if (info.dialogType !== 'prompt') { electronHandler.call(guest, info, callback); return }
    clearTimeout(expiry)
    expiry = setTimeout(() => { callback(false, '') }, 90_000)
    expiry.unref()
  })
  guest.debugger.on('message', (_event, method) => {
    if (method === 'Page.javascriptDialogClosed') clearTimeout(expiry)
  })
  return () => { clearTimeout(expiry) }
}
