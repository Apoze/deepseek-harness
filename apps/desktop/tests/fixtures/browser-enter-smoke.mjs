import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [, , built, root, origin] = process.argv
app.setPath('userData', root)

async function qualify() {
  const { DesktopBrowserAutomation } = await import(pathToFileURL(join(built, 'browser-automation.js')).href)
  const { installDesktopShortcuts } = await import(pathToFileURL(join(built, 'keyboard.js')).href)
  await app.whenReady()
  const window = new BrowserWindow({ width: 900, height: 600, webPreferences: { webviewTag: true } })
  const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
  const shortcuts = installDesktopShortcuts(() => window, root, platform, () => {}, () => ({ revision: 0, blocked: false }))
  const attached = new Promise(resolve => {
    window.webContents.once('did-attach-webview', (_event, guest) => {
      shortcuts.attachGuest(window, guest, 'browser-enter-test')
      resolve(guest)
    })
  })
  const page = `<!doctype html><input id="chat"><webview style="width:800px;height:400px" src="${origin}"></webview>`
  await window.loadURL('data:text/html,' + encodeURIComponent(page))
  const guest = await attached
  await guest.executeJavaScript('document.querySelector("#visitor").id')
  const automation = new DesktopBrowserAutomation({
    canNavigate: value => new URL(value).origin === origin,
    async openForAgent(_owner, _session, _url, _signal, onAttach) { await onAttach(guest, 'browser-enter-test'); return guest },
    registerDownloads() {},
  }, shortcuts.sendBrowserKey)
  const invoke = args => automation.run(window.webContents, 'browser-enter-test', args, AbortSignal.timeout(6000))

  async function pressEnter(expected) {
    window.webContents.focus()
    await window.webContents.executeJavaScript('document.querySelector("#chat").focus(); null')
    await invoke({ action: 'fill', selector: '#visitor', text: 'Apoze' })
    await invoke({ action: 'press', key: 'Enter', selector: '#visitor' })
    for (let attempt = 0; attempt < 80; attempt++) {
      const observed = await guest.executeJavaScript('document.querySelector("#receipt")?.textContent')
      if (observed === expected) { console.log(observed); return }
      await delay(50)
    }
    throw new Error(`Chromium did not display the expected result: ${expected}`)
  }
  await invoke({ action: 'open', url: origin })
  await pressEnter('Native form submitted')
  await invoke({ action: 'open', url: origin + '/?prevent' })
  await pressEnter('Trusted Enter prevented')
  shortcuts.dispose()
}

void qualify().then(() => { app.exit(0) }, error => { console.error(error); app.exit(1) })
