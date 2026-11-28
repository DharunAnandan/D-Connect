// Full-screen recording without any desktop tool (used on Windows): a hidden window captures the
// screen with Chromium's screen capture and MediaRecorder, and the video is written to
// Videos/D-Connect as it records.
import { app, BrowserWindow, desktopCapturer, ipcMain, screen } from 'electron'
import fs from 'fs'
import path from 'path'

let win: BrowserWindow | null = null
let out: fs.WriteStream | null = null
let file = ''
let done: ((f: string) => void) | null = null

ipcMain.on('dc-rec-chunk', (_e, buf: ArrayBuffer) => out?.write(Buffer.from(buf)))
ipcMain.on('dc-rec-end', (_e, err?: string) => {
  const f = file
  // nothing captured: remove the empty file and say so (the reason goes to screen-record.log)
  if (err) {
    try {
      fs.appendFileSync(path.join(app.getPath('userData'), 'screen-record.log'), `${new Date().toISOString()} ${err}\n`)
    } catch {}
  }
  out?.end(() => {
    if (err || (fs.existsSync(f) && fs.statSync(f).size === 0)) {
      try {
        fs.rmSync(f)
      } catch {}
      done?.('')
    } else done?.(f)
  })
  out = null
  win?.destroy()
  win = null
})

// the page has no Node access (the standard, isolated setup: screen capture is refused to pages
// with Node access on Windows); a tiny preload passes only these three messages
const PRELOAD = `const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('dcRec', {
  chunk: (b) => ipcRenderer.send('dc-rec-chunk', b),
  end: (err) => ipcRenderer.send('dc-rec-end', err),
  onStop: (f) => ipcRenderer.on('stop', () => f())
})`

const PAGE = `<script>
const ipcRenderer = { send: (ch, v) => (ch === 'dc-rec-chunk' ? window.dcRec.chunk(v) : window.dcRec.end(v)) }
let rec
// asked for as a screen share; D-Connect answers it with the screen (setDisplayMediaRequestHandler)
window.startRec = async (w, h) => {
  let stream
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ audio: false, video: { width: w, height: h, frameRate: 30 } })
  } catch (e) { return ipcRenderer.send('dc-rec-end', String(e)) }
  rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 8000000 })
  rec.ondataavailable = async (e) => { if (e.data.size) ipcRenderer.send('dc-rec-chunk', await e.data.arrayBuffer()) }
  rec.onstop = () => { stream.getTracks().forEach((t) => t.stop()); setTimeout(() => ipcRenderer.send('dc-rec-end'), 300) }
  rec.start(1000)
}
window.dcRec.onStop(() => rec && rec.state !== 'inactive' && rec.stop())
</script>`

export const screenRecorder = {
  async start(): Promise<void> {
    if (win) return
    const d = screen.getPrimaryDisplay()
    const sources = await desktopCapturer.getSources({ types: ['screen'] })
    const src = sources.find((s) => s.display_id === String(d.id)) || sources[0]
    if (!src) throw new Error('no screen')
    const dir = path.join(app.getPath('videos'), 'D-Connect')
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
    file = path.join(dir, `Screen recording ${stamp}.webm`)
    out = fs.createWriteStream(file)
    const preload = path.join(app.getPath('userData'), 'screen-recorder-preload.js')
    fs.writeFileSync(preload, PRELOAD)
    win = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false } })
    // a real file, not a data: address: data: pages get no screen capture (navigator.mediaDevices)
    const page = path.join(app.getPath('userData'), 'screen-recorder.html')
    fs.writeFileSync(page, PAGE)
    await win.loadFile(page)
    const scale = d.scaleFactor || 1
    // the screen share request from the page gets this screen, with no picker
    win.webContents.session.setDisplayMediaRequestHandler((req, cb) => {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'screen-record.log'), `${new Date().toISOString()} share asked by ${req.securityOrigin || req.frame?.url || '?'}; giving ${src.id}\n`)
      } catch {}
      cb({ video: src })
    })
    // run as if clicked: Chromium only allows a screen share after a user action
    await win.webContents.executeJavaScript(`startRec(${Math.round(d.size.width * scale)}, ${Math.round(d.size.height * scale)})`, true)
  },
  stop(): Promise<string> {
    return new Promise((resolve) => {
      if (!win) return resolve('')
      done = resolve
      win.webContents.send('stop')
      setTimeout(() => resolve(file), 8000) // never hang
    })
  }
}
