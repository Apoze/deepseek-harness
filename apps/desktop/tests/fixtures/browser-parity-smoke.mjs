import { strict as assert } from 'node:assert'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, nativeImage } from 'electron'

const [, , built, root, origin] = process.argv
app.setPath('userData', root)
app.commandLine.appendSwitch('site-per-process')

async function qualify() {
  const { DesktopBrowserAutomation } = await import(pathToFileURL(join(built, 'browser-automation.js')).href)
  const { installDesktopShortcuts } = await import(pathToFileURL(join(built, 'keyboard.js')).href)
  await app.whenReady()
  const window = new BrowserWindow({ width: 1000, height: 800, webPreferences: { webviewTag: true } })
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  const shortcuts = installDesktopShortcuts(() => window, root, platform, () => {}, () => ({ revision: 0, blocked: false }))
  const guests = new Map()
  const sidebar = []
  await window.loadURL('data:text/html,' + encodeURIComponent('<!doctype html><input id="chat">'))
  const automation = new DesktopBrowserAutomation({
    canNavigate: value => new URL(value).origin === origin,
    async openForAgent(_owner, _session, url, _signal, onAttach) {
      const id = randomUUID()
      const attached = new Promise((resolve, reject) => {
        window.webContents.once('did-attach-webview', (_e, guest) => {
          shortcuts.attachGuest(window, guest, id)
          guests.set(id, guest)
          guest.once('destroyed', () => { guests.delete(id) })
          guest.once('did-finish-load', () => {
            void onAttach(guest, id).then(() => resolve(guest), reject)
          })
        })
      })
      await window.webContents.executeJavaScript(`(() => {
        const view = document.createElement('webview');
        view.style.cssText = 'width:940px;height:680px;position:absolute;left:15px;top:45px';
        view.setAttribute('partition', ${JSON.stringify('browser-parity-' + id)});
        view.setAttribute('src','about:blank');
        document.body.append(view);
      })()`)
      const guest = await attached
      if (url !== undefined) await guest.loadURL(url)
      return guest
    },
    command(_owner, command) { sidebar.push(command) },
    registerDownloads(guest, save) {
      guest.session.on('will-download', (event, item, sender) => {
        if (guest !== sender) event.preventDefault()
        else save(item)
      })
    },
  }, shortcuts.sendBrowserKey)
  const seen = new Set()
  const call = async (action, fields = {}, resources = {}, session = 'session-fixture') => {
    try {
      const response = await automation.run(window.webContents, session, { action, ...fields }, AbortSignal.timeout(17_000), resources)
      seen.add(action)
      try { return { ...response, data: JSON.parse(response.text) } }
      catch { return response }
    } catch (error) { throw new Error(action, { cause: error }) }
  }
  const data = async (...args) => (await call(...args)).data
  const evaluate = async (script, fields) => (await data('evaluate', { script, ...fields })).value
  const url = path => origin + path

  const first = (await data('open', { url: url('/') })).tabId
  assert.equal((await data('tabs.list')).selected, first)
  const other = (await data('tabs.open', { focus: false })).tabId
  assert.equal((await data('tabs.list')).selected, first)
  assert.equal((await data('tabs.list')).tabs.length, 2)
  assert.equal((await data('tabs.list', {}, {}, 'other-session')).tabs.length, 0)
  await assert.rejects(call('snapshot', { tabId: first }, {}, 'other-session'), /snapshot/u)
  assert.equal((await data('tabs.focus', { tabId: other })).tabId, other)
  assert.equal(sidebar.at(-1).kind, 'focus')
  assert.equal((await data('navigate', { url: url('/other') })).url, url('/other'))
  assert.equal((await data('tabs.close', { tabId: other })).tabs.length, 1)
  await call('preview', { path: 'example.html' }, { previewAddress: 'fixture-address' })
  assert.equal(sidebar.at(-1).address, 'fixture-address')

  await call('navigate', { url: url('/other') })
  assert.equal((await data('back')).url, url('/'))
  assert.equal((await data('forward')).url, url('/other'))
  await call('navigate', { url: url('/') })
  await call('reload')
  const guest = guests.get(first)
  const loading = guest.loadURL(url('/slow')).catch(() => {})
  await delay(120)
  await call('stop')
  await loading
  await call('navigate', { url: url('/') })
  const { frames } = await data('frames')
  const frame = frames.find(frame => frame.url === url('/frame'))
  const cross = frames.find(frame => new URL(frame.url).pathname === '/cross')
  const deep = frames.find(frame => new URL(frame.url).pathname === '/deep')
  assert.ok(frame?.id && cross?.id && deep?.id)
  assert.equal(deep.parentId, cross.id)
  assert.equal(await evaluate('document.querySelector("p").textContent', { frameId: frame.id }), 'Nested frame content')
  const realFrames = guest.mainFrame.framesInSubtree
  assert.notEqual(realFrames.find(frame => frame.url.endsWith('/deep')).processId, guest.mainFrame.processId)
  const pixelRatio = await evaluate('devicePixelRatio')
  for (const [target, cssWidth, cssHeight, color] of [[frame, 120, 40, [50, 24, 192, 255]], [deep, 150, 50, [68, 122, 37, 255]]]) {
    const response = await call('screenshot', { frameId: target.id, selector: '#card', format: 'png' })
    const image = nativeImage.createFromBuffer(Buffer.from(response.screenshot, 'base64'))
    const width = Math.round(cssWidth * pixelRatio)
    const height = Math.round(cssHeight * pixelRatio)
    assert.deepEqual(image.getSize(), { width, height })
    const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
    const pixel = [...image.toBitmap().subarray(offset, offset + 4)]
    // NativeImage color-manages the bitmap using the display profile.
    assert.ok(color.every((channel, index) => Math.abs(channel - pixel[index]) <= 30), JSON.stringify({ pixel, color }))
  }
  const snapshot = await data('snapshot', { boxes: true })
  assert.ok(snapshot.controls.some(row => row.selector === '#visitor' && row.box.width > 0))
  assert.ok((await data('find', { text: 'Locate me' })).controls.some(row => row.selector === '#hover'))
  assert.equal(await evaluate('(element) => element.id', { selector: '#visitor' }), 'visitor')

  await call('fill', { selector: '#visitor', text: 'Apoze' })
  assert.equal(await evaluate('document.querySelector("#visitor").value'), 'Apoze')
  await call('press', { selector: '#visitor', key: 'Enter' })
  await call('wait', { condition: 'text', text: 'submitted Apoze' })
  await call('select', { selector: '#choice', values: ['b'] })
  await call('check', { selector: '#check', checked: true })
  assert.deepEqual(await evaluate('[document.querySelector("#choice").value,document.querySelector("#check").checked]'), ['b', true])
  await call('fill_form', { fields: [{ selector: '#visitor', text: '' }, { selector: '#choice', values: ['a'] },
    { selector: '#check', checked: false }] })
  assert.deepEqual(await evaluate('[document.querySelector("#visitor").value,document.querySelector("#choice").value,document.querySelector("#check").checked]'),
    ['', 'a', false])
  await call('hover', { selector: '#hover' })
  await call('wait', { condition: 'text', text: 'hovered' })
  await call('drag', { from: '#from', to: '#to' })
  await call('wait', { condition: 'text', text: 'dragged' })
  await call('scroll', { deltaY: 400 })
  assert.ok(await evaluate('scrollY') > 0)
  await call('wait', { condition: 'visible', selector: '#last' })
  const shot = await call('screenshot', { fullPage: true, format: 'png', maxWidth: 600 })
  assert.equal(shot.mimeType, 'image/png')
  assert.equal(Buffer.from(shot.screenshot, 'base64').subarray(1, 4).toString(), 'PNG')
  assert.ok((await call('screenshot', { selector: '#visitor', format: 'webp' })).screenshot)

  // A stalled Chromium capture must release the conversation when the request cancels.
  const debuggerClient = guest.debugger
  const sendCommand = debuggerClient.sendCommand
  const enteredCapture = Promise.withResolvers()
  debuggerClient.sendCommand = (method, ...args) => {
    if (method !== 'Page.captureScreenshot') return sendCommand.call(debuggerClient, method, ...args)
    enteredCapture.resolve()
    return new Promise(() => {})
  }
  const cancellation = new AbortController()
  const interrupted = assert.rejects(automation.run(window.webContents, 'session-fixture',
    { action: 'screenshot', selector: '#visitor' }, cancellation.signal), /test capture cancelled/u)
  await enteredCapture.promise
  cancellation.abort(new Error('test capture cancelled'))
  await interrupted
  debuggerClient.sendCommand = (method, ...args) => method === 'Page.captureScreenshot'
    ? Promise.reject(new Error('fixture capture unavailable')) : sendCommand.call(debuggerClient, method, ...args)
  try {
    const fallback = await call('screenshot', { selector: '#visitor', format: 'png' })
    assert.ok(!nativeImage.createFromBuffer(Buffer.from(fallback.screenshot, 'base64')).isEmpty())
    assert.ok((await data('snapshot')).controls.some(row => row.selector === '#visitor'))
  } finally { debuggerClient.sendCommand = sendCommand }

  const alert = await data('click', { selector: '#prompt' })
  if (alert.dialog?.type !== 'confirm') {
    throw new Error(JSON.stringify({ click: alert, prompt: await data('dialog', { response: 'get' }), console: await data('console') }))
  }
  assert.equal((await data('dialog', { response: 'get' })).dialog.message, 'Confirm fixture')
  await call('dialog', { response: 'accept' })
  await call('wait', { condition: 'text', text: 'accepted' })
  assert.equal((await data('dialog', { response: 'get' })).dialog, null)
  await call('click', { selector: '#prompt' })
  await call('dialog', { response: 'dismiss' })
  await call('wait', { condition: 'text', text: 'dismissed' })

  const prompt = await data('click', { selector: '#text-prompt' })
  assert.equal(prompt.dialog?.type, 'prompt')
  assert.equal(prompt.dialog?.defaultValue, 'initial text')
  await call('dialog', { response: 'accept', promptText: 'Apoze test' })
  await call('wait', { condition: 'text', selector: '#text-prompt-out', text: '"Apoze test"' })
  await call('click', { selector: '#text-prompt' })
  await call('dialog', { response: 'dismiss' })
  await call('wait', { condition: 'text', selector: '#text-prompt-out', text: 'null' })
  const framePrompt = await data('click', { frameId: frame.id, selector: '#frame-prompt' })
  assert.equal(framePrompt.dialog?.message, 'Iframe question')
  await call('dialog', { response: 'accept' })
  await call('wait', { frameId: frame.id, condition: 'text', selector: '#frame-out', text: 'iframe default' })

  const uploadPath = join(root, 'test.txt')
  const bytes = Buffer.from('local content')
  await writeFile(uploadPath, bytes)
  const input = { path: uploadPath, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  for (const target of [frame, deep]) {
    const frameId = target.id
    await call('files.upload', { frameId, selector: '#upload', paths: [uploadPath] }, { files: [input] })
    await call('wait', { frameId, condition: 'text', selector: '#frame-out', text: 'test.txt local content trusted=true' })
    assert.equal(await evaluate('document.querySelector("#upload").files.length'), 0)
  }
  await call('files.upload', { selector: '#upload', paths: [uploadPath] }, { files: [input] })
  await call('wait', { condition: 'text', text: 'uploaded test.txt local content' })
  await call('files.drop', { selector: '#drop', paths: [uploadPath] }, { files: [input] })
  await call('wait', { condition: 'text', text: 'dropped test.txt local content' })
  await call('click', { selector: '#download' })
  let downloaded
  for (let attempt = 0; attempt < 75 && downloaded === undefined; attempt++) {
    downloaded = (await data('files.list')).files.find(file => file.kind === 'download' && file.state === 'completed')
    if (downloaded === undefined) await delay(50)
  }
  assert.ok(downloaded)
  const { file } = await data('files.get', { fileId: downloaded.id })
  assert.equal(await readFile(file.path, 'utf8'), 'downloaded browser file')

  assert.equal(await evaluate('fetch("/payload").then(response => response.text())'), 'network fixture')
  const request = (await data('network.list', { urlContains: '/payload' })).requests.find(value => value.status === 200)
  assert.ok(request)
  assert.equal((await data('network.get', { requestId: request.id, includeBody: true })).responseBody.text, 'network fixture')
  await evaluate('console.error("console fixture")')
  assert.ok((await data('console', { level: 'error' })).messages.some(entry => entry.message.includes('console fixture')))

  await call('trace.start', { durationMs: 2000 })
  await call('cpu.start')
  await evaluate('(() => {const stop=performance.now()+120;while(performance.now()<stop){Math.sqrt(Math.random())}document.body.style.color="blue";return true})()')
  const cpu = await data('cpu.stop')
  assert.ok((await data('cpu.analyze', { fileId: cpu.id })).functions.length > 0)
  const trace = await data('trace.stop')
  assert.ok((await data('trace.analyze', { fileId: trace.id })).totalEvents > 0)
  const heap = await data('heap.snapshot')
  assert.ok((await data('heap.summary', { fileId: heap.id })).count > 0)
  const sample = (await data('heap.query', { fileId: heap.id, limit: 1 })).nodes[0]
  assert.equal((await data('heap.object', { fileId: heap.id, objectId: sample.id, limit: 2 })).node.id, sample.id)
  await evaluate('globalThis.retainedFixture = Array.from({length:300}, () => new Date())')
  const secondHeap = await data('heap.snapshot')
  assert.ok((await data('heap.compare', { before: heap.id, after: secondHeap.id })).classes.length > 0)
  const audit = await data('lighthouse')
  assert.deepEqual(audit.scores.map(score => score.id).sort(), ['accessibility', 'best-practices', 'seo'])
  assert.equal(audit.files.length, 2)
  shortcuts.dispose()
  console.log('BROWSER_ACTIONS ' + JSON.stringify([...seen].sort()))
}

void qualify().then(() => { app.exit(0) }, error => { console.error(error); app.exit(1) })
