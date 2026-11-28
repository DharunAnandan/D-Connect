// Calls and phone music on Windows.
//
// Calls: with the phone paired, Windows shows its call link as two "Hands-Free AG Audio" sound
// devices (the caller's voice coming in, and a way to send your voice out). A hidden window joins
// them to this PC: caller -> your speaker, your mic (echo cancellation + noise suppression) ->
// the phone. Opening them also asks the phone to move the call's audio to the PC; the phone's
// call screen is pressed too, as on Linux, in case it doesn't.
//
// Music: Windows 10 2004+ can be a Bluetooth speaker for the phone (AudioPlaybackConnection),
// through a small PowerShell helper (resources/win/phone-audio.ps1).
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { CallState } from '@shared/protocol'
import type { Ctx } from '../context'
import { phoneBluetoothOn } from './bluetooth'

type CallRoute = 'pc' | 'phone' | 'speaker'

const resource = (...p: string[]): string => path.join(app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources') : path.join(app.getAppPath(), 'resources'), ...p)

// the hidden window that joins the call's sound devices to this PC's speaker and mic
const BRIDGE = `<script>
const { ipcRenderer } = require('electron')
// the phone's call-audio devices: Windows names them "... Hands-Free AG Audio" (AG = the phone's
// side of a call). Earbuds also have "... Hands-Free" devices, so plain "Hands-Free" isn't enough;
// the phone's full name counts too.
const isAG = (l, phone) => /\bAG Audio\b|Audio Gateway/i.test(l || '') || (!!phone && phone.length > 3 && (l || '').toLowerCase().includes(phone))
let streams = [], players = []
// Chromium only shows device names after the mic was opened once: open it once (briefly), never
// again just to list devices (Windows shows every opening as "using your microphone")
let unlocked = false
async function unlock() {
  if (unlocked) return
  const d = await navigator.mediaDevices.enumerateDevices()
  if (d.some((x) => x.label)) { unlocked = true; return }
  try { (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop()); unlocked = true } catch (e) {}
}
async function list() { await unlock(); return (await navigator.mediaDevices.enumerateDevices()).map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label })) }
function stop() { players.forEach((p) => { p.pause(); p.srcObject = null }); streams.forEach((s) => s.getTracks().forEach((t) => t.stop())); players = []; streams = [] }
ipcRenderer.on('devices', async () => ipcRenderer.send('cb-devices', await list()))
ipcRenderer.on('stop', () => stop())
ipcRenderer.on('mute', (_e, on) => streams[1] && streams[1].getAudioTracks().forEach((t) => (t.enabled = !on)))
ipcRenderer.on('start', async (_e, o) => {
  stop()
  try {
    const d = await list()
    const want = (kind) => d.filter((x) => x.kind === kind && x.deviceId !== 'default' && x.id !== 'default' && x.id !== 'communications' && isAG(x.label, o.phone))
    const pick = (kind) => want(kind).find((x) => o.phone && x.label.toLowerCase().includes(o.phone)) || want(kind)[0]
    const agIn = pick('audioinput'), agOut = pick('audiooutput')
    if (!agIn || !agOut) return ipcRenderer.send('cb-status', { ok: false, reason: 'no-link', devices: d.map((x) => x.kind + ': ' + x.label) })
    const caller = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: agIn.id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
    const a1 = new Audio(); a1.srcObject = caller; if (o.out) await a1.setSinkId(o.out); await a1.play()
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: o.in ? { exact: o.in } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    if (o.muted) mic.getAudioTracks().forEach((t) => (t.enabled = false))
    const a2 = new Audio(); a2.srcObject = mic; await a2.setSinkId(agOut.id); await a2.play()
    streams = [caller, mic]; players = [a1, a2]
    ipcRenderer.send('cb-status', { ok: true })
  } catch (e) { stop(); ipcRenderer.send('cb-status', { ok: false, reason: String(e), devices: (await list().catch(() => [])).map((x) => x.kind + ': ' + x.label) }) }
})
</script>`

export function winCallAudio(ctx: Ctx): { answeredHere: () => void; setMuted: (m: boolean) => void } {
  // the hidden window may use the microphone and sound devices
  const allowed = new Set(['media', 'notifications', 'clipboard-read', 'clipboard-sanitized-write', 'speaker-selection', 'display-capture'])
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => {
    const ok = allowed.has(perm)
    if (!ok) {
      try {
        fs.appendFileSync(path.join(app.getPath('userData'), 'permissions.log'), `${new Date().toISOString()} denied ${perm}\n`)
      } catch {}
    }
    cb(ok)
  })

  let bridge: BrowserWindow | null = null
  const getBridge = async (): Promise<BrowserWindow> => {
    if (bridge && !bridge.isDestroyed()) return bridge
    bridge = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } })
    // a real file, not a data: address: Chromium gives no microphone or speaker access
    // (navigator.mediaDevices) to data: pages
    const page = path.join(app.getPath('userData'), 'call-bridge.html')
    fs.writeFileSync(page, BRIDGE)
    await bridge.loadFile(page)
    return bridge
  }
  const once = <T>(channel: string, ms: number): Promise<T | null> =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        ipcMain.removeListener(channel, h)
        resolve(null)
      }, ms)
      const h = (_e: unknown, v: T): void => {
        clearTimeout(t)
        ipcMain.removeListener(channel, h)
        resolve(v)
      }
      ipcMain.on(channel, h)
    })

  let route: CallRoute | null = null
  let phoneSaid: CallRoute | null = null
  let state = 'idle'
  let here = false
  let muted = false
  let outDev: string | null = null
  let inDev: string | null = null
  let bridged = false
  let busy = Promise.resolve()
  const phoneName = (): string => (ctx.hub.session?.device.name || '').toLowerCase().trim()
  const emitRoute = (): void => ctx.emit('call.route', route)

  // a small log for diagnosing call audio on Windows (%APPDATA%\D-Connect\call-route.log)
  const routeLog = (line: string): void => {
    try {
      const f = path.join(app.getPath('userData'), 'call-route.log')
      if (fs.existsSync(f) && fs.statSync(f).size > 200000) fs.rmSync(f)
      fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`)
    } catch {}
  }
  // PowerShell one-liners (Bluetooth state on Windows)
  const psOut = (cmd: string): Promise<string> =>
    new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 15000 }, (_e, out) => resolve(String(out || '').trim())))
  // this PC's Bluetooth address (its Bluetooth network adapter has the radio's address)
  const pcAddress = async (): Promise<string | null> => {
    const mac = await psOut("(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object InterfaceDescription -match 'Bluetooth' | Select-Object -First 1).MacAddress")
    return /^([0-9A-F]{2}[-:]){5}[0-9A-F]{2}$/i.test(mac) ? mac.replace(/-/g, ':').toUpperCase() : null
  }
  // is the phone paired with Windows? (a Bluetooth device named like it)
  let phoneBtName = ''
  ctx.hub.on('message', (type, data) => {
    if (type === 'bt.info' && data?.name) phoneBtName = String(data.name)
  })
  const paired = async (): Promise<boolean> => {
    const names = [phoneBtName, ctx.hub.session?.device.name || ''].filter(Boolean).map((n) => n.replace(/'/g, "''"))
    if (!names.length) return false
    const q = names.map((n) => `$_.FriendlyName -eq '${n}'`).join(' -or ')
    return (await psOut(`@(Get-PnpDevice -Class Bluetooth -ErrorAction SilentlyContinue | Where-Object { ${q} }).Count`)) !== '0'
  }
  const agReady = async (): Promise<boolean> => {
    const w = await getBridge()
    const got = once<{ kind: string; label: string }[]>('cb-devices', 8000)
    w.webContents.send('devices')
    return ((await got) || []).some((d) => /\bAG Audio\b|Audio Gateway/i.test(d.label))
  }
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  // No call link yet: pair the phone with Windows if needed, then wait for its call-audio devices
  const linkUp = async (): Promise<boolean> => {
    if (!(await phoneBluetoothOn(ctx))) return false // Bluetooth off on the phone: asked to turn it on
    if (!(await paired())) {
      const addr = await pcAddress()
      if (!addr) return false
      ctx.toast({ kind: 'info', title: 'Connecting your phone for calls', body: 'Tap Pair on the phone, and Allow/Yes on this PC when Windows asks. This is needed once.', ttl: 30000 })
      routeLog(`pairing with Windows (${addr})`)
      ctx.hub.send('bt.pair', { address: addr })
      let ok = false
      for (let i = 0; i < 45 && !ok; i++) {
        await wait(2000)
        ok = await paired()
      }
      routeLog(`paired: ${ok}`)
      if (!ok) return false
    }
    // Windows connects the phone's hands-free link by itself after pairing; nudge the phone once
    for (let i = 0; i < 10; i++) {
      if (await agReady()) return true
      if (i === 3) {
        const addr = await pcAddress()
        if (addr) await ctx.hub.request('bt.refresh', { address: addr }, 8000).catch(() => null)
      }
      await wait(3000)
    }
    return false
  }
  let lastReason = ''
  const startBridge = async (): Promise<boolean> => {
    const w = await getBridge()
    const status = once<{ ok: boolean; reason?: string; devices?: string[] }>('cb-status', 12000)
    w.webContents.send('start', { phone: phoneName(), out: outDev, in: inDev, muted })
    const r = await status
    bridged = !!r?.ok
    lastReason = r?.reason || (r ? '' : 'timeout')
    routeLog(`bridge ${bridged ? 'started' : 'failed: ' + lastReason} phone="${phoneName()}"${r?.devices ? ' devices: ' + r.devices.join(' | ') : ''}`)
    return bridged
  }
  const stopBridge = (): void => {
    bridged = false
    if (bridge && !bridge.isDestroyed()) bridge.webContents.send('stop')
  }

  const setRoute = (r: CallRoute | null): Promise<void> =>
    (busy = busy.then(async () => {
      if (r === route) return
      if (r === 'pc') {
        // ask the phone's call screen too (needs screen control), then open the call's sound devices
        await ctx.hub.request('call.control', { action: 'audio-pc', target: os.hostname() }, 8000).catch(() => null)
        let ok = await startBridge()
        // no call link: connect it first (pairing once if needed), then try again
        if (!ok && lastReason === 'no-link' && (await linkUp())) ok = await startBridge()
        route = ok ? 'pc' : phoneSaid || 'phone'
        if (!ok)
          ctx.toast({
            kind: 'info',
            title: 'Call audio stays on the phone',
            body: lastReason === 'no-link'
              ? "Windows lets only Microsoft's Phone Link take a phone's Bluetooth call audio, so the call stays on the phone here. (On Ubuntu, calls play on the laptop.)"
              : `Windows couldn't open the phone's call audio (${lastReason || 'no answer'}). Details are in call-route.log in D-Connect's settings folder.`,
            ttl: 20000
          })
      } else if (r === 'phone' || r === 'speaker') {
        stopBridge()
        await ctx.hub.request('call.control', { action: r === 'speaker' ? 'audio-speaker' : 'audio-phone' }, 8000).catch(() => null)
        route = r
      } else {
        stopBridge()
        route = null
      }
      emitRoute()
    }))

  ctx.hub.on('message', (type, data) => {
    if (type === 'call.audio' && data) {
      const r: CallRoute = data.route === 'speaker' ? 'speaker' : data.route === 'bluetooth' || bridged ? 'pc' : 'phone'
      phoneSaid = r
      if (r !== route && !(bridged && r !== 'speaker')) {
        route = r
        emitRoute()
      }
      return
    }
    if (type !== 'call.state') return
    const prev = state
    state = (data as CallState).state
    if (state === 'idle') {
      here = false
      muted = false
      phoneSaid = null
      void setRoute(null)
    } else if ((state === 'offhook' || state === 'dialing') && !(data as any).existing) {
      if (prev === 'ringing' || prev === 'idle' || route === null) void setRoute(here ? 'pc' : 'phone')
    }
  })
  ctx.hub.on('disconnected', () => {
    here = false
    state = 'idle'
    void setRoute(null)
  })

  // Ask Windows to keep the phone's calls link for D-Connect (it drops it otherwise). Allowed only
  // for some apps; the answer goes to call-route.log. Packaged (Store) builds declare the
  // capability that may allow it.
  let registeredFor = ''
  const registerCallLink = (): void => {
    const name = ctx.hub.session?.device.name || ''
    if (!name || registeredFor === name) return
    registeredFor = name
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resource('win', 'call-link.ps1')], { windowsHide: true, timeout: 30000 }, (_e, out) => {
      routeLog(`call link registration: ${String(out || 'no answer').trim().replace(/\s+/g, ' ')} (packaged: ${!!(process as any).windowsStore})`)
    })
  }
  ctx.hub.on('connected', () => setTimeout(registerCallLink, 4000))

  ctx.handle('callRoute', () => route)
  ctx.handle('setCallRoute', (r: CallRoute) => setRoute(r))
  ctx.handle('callDevices', async () => {
    const w = await getBridge()
    const got = once<{ kind: string; id: string; label: string }[]>('cb-devices', 8000)
    w.webContents.send('devices')
    const all = ((await got) || []).filter((d) => d.id !== 'default' && d.id !== 'communications' && !/\bAG Audio\b|Audio Gateway/i.test(d.label) && !(phoneName().length > 3 && d.label.toLowerCase().includes(phoneName())))
    const outputs = all.filter((d) => d.kind === 'audiooutput').map((d) => ({ name: d.id, label: d.label || 'Speaker' }))
    const inputs = all.filter((d) => d.kind === 'audioinput').map((d) => ({ name: d.id, label: d.label || 'Microphone' }))
    return { outputs, inputs, out: outDev || outputs[0]?.name || null, in: inDev || inputs[0]?.name || null }
  })
  ctx.handle('setCallDevices', async (out: string | null, inp: string | null) => {
    outDev = out || null
    inDev = inp || null
    if (bridged) await startBridge()
  })
  ctx.handle('phoneControl', async () => ((await ctx.hub.request('control.status', {}, 5000).catch(() => null)) as any)?.on !== false)
  ctx.handle('openPhoneSetting', (which: string) => ctx.hub.send('open.setting', { which }))

  // ---------------------------------------------------------------- phone music on this PC
  let music: ChildProcessWithoutNullStreams | null = null
  let musicFor = ''
  const stopMusic = (): void => {
    if (music) {
      try {
        music.stdin.write('stop\n')
      } catch {}
      setTimeout(() => music?.kill(), 1500)
    }
    music = null
    musicFor = ''
  }
  const phoneMusic = (): void => {
    const want = !!ctx.store.get('phoneAudioOnPc') && !!ctx.hub.session
    const name = ctx.hub.session?.device.name || ''
    if (!want) return stopMusic()
    if (music && musicFor === name) return
    stopMusic()
    musicFor = name
    music = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resource('win', 'phone-audio.ps1'), '-Phone', name.split(' ')[0]], { windowsHide: true })
    music.on('exit', () => {
      music = null
      musicFor = ''
    })
  }
  ctx.store.on('change', (k: string) => k === 'phoneAudioOnPc' && phoneMusic())
  ctx.hub.on('connected', () => setTimeout(phoneMusic, 3000))
  ctx.hub.on('disconnected', stopMusic)
  app.on('before-quit', stopMusic)

  return {
    answeredHere: () => (here = true),
    setMuted: (m: boolean) => {
      muted = m
      if (bridge && !bridge.isDestroyed()) bridge.webContents.send('mute', m)
    }
  }
}
