/** Run the integrated browser's keyboard path in Electron against a loopback form. */
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const built = fileURLToPath(new URL('../lib/types/', import.meta.url))
const hasDisplay = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)

it.skipIf(!hasDisplay)('submits a native Chromium form with Enter while the chat owns focus and respects preventDefault', { retry: 0 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-browser-enter-'))
  const receipts: string[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    response.setHeader('content-type', 'text/html')
    if (url.pathname === '/submitted') {
      receipts.push(url.search)
      response.end('<p id="receipt">Native form submitted</p>')
      return
    }
    response.end(`<!doctype html><meta charset="utf-8">
      <form action="/submitted">
        <label>Name <input id="visitor" name="name" required></label>
        <input id="trusted" type="hidden" name="trusted" value="false">
      </form><p id="receipt">Waiting</p>
      <script>
        document.querySelector('#visitor').addEventListener('keydown', event => {
          if (event.key !== 'Enter') return;
          document.querySelector('#trusted').value = String(event.isTrusted);
          if (new URL(location.href).searchParams.has('prevent')) event.preventDefault();
        });
        document.querySelector('#visitor').addEventListener('keyup', event => {
          if (event.key === 'Enter' && event.isTrusted) document.querySelector('#receipt').textContent = 'Trusted Enter prevented';
        });
      </script>`)
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('Missing fixture listener')
    if (!existsSync(join(built, 'browser-automation.js'))) throw new Error('Build the Desktop Host artifacts before running this test')
    const electron: unknown = require('electron')
    if (typeof electron !== 'string') throw new Error('Electron executable is unavailable')
    const fixture = fileURLToPath(new URL('./fixtures/browser-enter-smoke.mjs', import.meta.url))
    const result = await execa(electron, [fixture, built, root, `http://127.0.0.1:${address.port}`], {
      env: { ELECTRON_RUN_AS_NODE: undefined }, timeout: 25_000, reject: false,
    })
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain('Native form submitted')
    expect(result.stdout).toContain('Trusted Enter prevented')
    expect(receipts).toEqual(['?name=Apoze&trusted=true'])
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true })
  }
})
