/** Exercise every advertised browser action with the compiled Electron guest driver. */
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { expect, it } from 'vitest'
import { browserActions } from '@deepseek-ai/dsh-client-ui-sidebar-browser/protocol'

const require = createRequire(import.meta.url)
const built = fileURLToPath(new URL('../lib/types/', import.meta.url))
const hasDisplay = process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
const html = (childOrigin: string): string => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Browser qualification</title>
<meta name="description" content="Browser qualification project"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>#from,#to,#drop {display:inline-block;width:110px;height:35px;background:#ddd} #last{margin-top:1300px}</style>
<h1>Browser fixture</h1><form id="fixture"><label>Name <input id="visitor"></label></form><output id="form-out"></output>
<label>Choice <select id="choice"><option value="a">A</option><option value="b">B</option></select></label>
<label><input id="check" type="checkbox"> Check</label><p><button id="hover">Locate me</button> <button id="prompt">Prompt</button>
<button id="text-prompt">Text prompt</button><output id="text-prompt-out"></output>
<span id="hover-out"></span> <span id="prompt-out"></span></p>
<div id="from">Drag from</div><div id="to">Drag to</div><span id="drag-out"></span>
<p><label>Upload <input id="upload" type="file"></label> <div id="drop">Drop here</div> <span id="file-out"></span></p>
<a id="download" href="/download" download>Download file</a><iframe title="Child document" src="/frame" width="300" height="155"></iframe>
<p id="last">End of page</p>
<iframe title="Cross origin" src="${childOrigin}/cross" width="430" height="240"></iframe>
<script>
  const get=id=>document.getElementById(id);
  get('fixture').onsubmit=e=>{e.preventDefault();get('form-out').textContent='submitted '+get('visitor').value};
  get('hover').onmouseenter=()=>{get('hover-out').textContent='hovered'};
  get('prompt').onclick=()=>{get('prompt-out').textContent=confirm('Confirm fixture')?'accepted':'dismissed'};
  const showPrompt = window.prompt;
  get('text-prompt').onclick=()=>{get('text-prompt-out').textContent=JSON.stringify(showPrompt('Text prompt fixture','initial text'))};
  get('to').onmouseup=()=>{get('drag-out').textContent='dragged'};
  get('upload').onchange=async()=>{const f=get('upload').files[0];get('file-out').textContent='uploaded '+f.name+' '+await f.text()};
  get('drop').ondragover=e=>e.preventDefault();
  get('drop').ondrop=async e=>{e.preventDefault();const f=e.dataTransfer.files[0];get('file-out').textContent='dropped '+f.name+' '+await f.text()};
</script></html>`

const frameHtml = (color: string): string => `<!doctype html><meta charset="utf-8">
<style>body{margin:0}#card{width:120px;height:40px;background:${color}}</style>
<p>Nested frame content</p><div id="card"></div><input id="upload" type="file">
<button id="frame-prompt">Text prompt</button><output id="frame-out"></output>
<script>
  const showPrompt = window.prompt;
  const output = document.querySelector('#frame-out');
  document.querySelector('#upload').onchange = async (event) => {
    const file = event.target.files[0];
    output.textContent = file.name + ' ' + await file.text() + ' trusted=' + event.isTrusted;
  };
  document.querySelector('#frame-prompt').onclick = () => output.textContent = String(showPrompt('Iframe question', 'iframe default'));
</script>`

it.skipIf(!hasDisplay)('exercises the catalog on real Chromium documents', { retry: 0 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-browser-parity-'))
  const server = createServer((request, response) => {
    if (request.url === '/slow') return
    if (request.url === '/download') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="result.txt"' })
      response.end('downloaded browser file')
      return
    }
    if (request.url === '/payload') { response.setHeader('content-type', 'text/plain'); response.end('network fixture'); return }
    response.setHeader('content-type', 'text/html')
    if (request.url === '/frame') { response.end(frameHtml('#c01832')); return }
    if (request.url === '/deep') { response.end(frameHtml('#257a44')); return }
    if (request.url === '/cross') {
      response.end('<!doctype html><iframe style="transform:scale(1.25);transform-origin:top left" src="/deep" width="270" height="160"></iframe>')
      return
    }
    const host = server.address()
    if (host === null || typeof host === 'string') { response.writeHead(500).end(); return }
    response.end(request.url === '/other' ? '<h1>Other test page</h1>' : html(`http://localhost:${host.port}`))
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
    const fixture = fileURLToPath(new URL('./fixtures/browser-parity-smoke.mjs', import.meta.url))
    const result = await execa(electron, [fixture, built, root, `http://127.0.0.1:${address.port}`], {
      env: { ELECTRON_RUN_AS_NODE: undefined }, timeout: 80_000, reject: false,
    })
    expect(result.exitCode, result.stderr).toBe(0)
    const marker = result.stdout.split('\n').find(line => line.startsWith('BROWSER_ACTIONS '))
    if (marker === undefined) throw new Error('Missing test evidence from Chromium')
    expect(JSON.parse(marker.slice('BROWSER_ACTIONS '.length))).toEqual(Object.keys(browserActions).sort())
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => { resolve() })
      server.closeAllConnections()
    })
    await rm(root, { recursive: true, force: true })
  }
})
