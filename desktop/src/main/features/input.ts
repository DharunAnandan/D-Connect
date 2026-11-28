// The phone as touchpad, keyboard and presenter for the PC.
// Linux: our uinput helper (Wayland and X11), else xdotool. Windows: a resident PowerShell
// driving SendInput through user32.
import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { app, clipboard } from 'electron'
import type { Ctx } from '../context'

interface Backend {
  name: string
  send(m: any): void
  stop(): void
}

function resource(name: string): string {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources') : path.join(app.getAppPath(), 'resources')
  return path.join(base, name)
}

function uinputBackend(): Backend | null {
  try {
    fs.accessSync('/dev/uinput', fs.constants.W_OK)
  } catch {
    return null
  }
  let proc: ChildProcessWithoutNullStreams | null = null
  const ensure = (): ChildProcessWithoutNullStreams => {
    if (proc && !proc.killed && proc.exitCode === null) return proc
    proc = spawn('python3', [resource('uinput_helper.py')], { stdio: 'pipe' })
    proc.on('error', () => (proc = null))
    proc.stderr.on('data', () => {})
    return proc
  }
  return {
    name: 'uinput',
    send: (m) => ensure().stdin.write(JSON.stringify(m) + '\n'),
    stop: () => proc?.kill()
  }
}

function xdotoolBackend(): Backend | null {
  if (process.env.XDG_SESSION_TYPE === 'wayland') return null
  const x = (args: string[]): void => {
    execFile('xdotool', args, () => {})
  }
  const btn: Record<string, string> = { left: '1', middle: '2', right: '3' }
  const keymap: Record<string, string> = { enter: 'Return', backspace: 'BackSpace', esc: 'Escape', tab: 'Tab', space: 'space', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', delete: 'Delete', volumeup: 'XF86AudioRaiseVolume', volumedown: 'XF86AudioLowerVolume', mute: 'XF86AudioMute', playpause: 'XF86AudioPlay', nextsong: 'XF86AudioNext', previoussong: 'XF86AudioPrev', leftctrl: 'ctrl', leftalt: 'alt', leftshift: 'shift', leftmeta: 'super', f5: 'F5', print: 'Print' }
  let acc = 0
  return {
    name: 'xdotool',
    send: (m) => {
      if (m.t === 'move') x(['mousemove_relative', '--', String(m.dx), String(m.dy)])
      else if (m.t === 'btn') x([m.s === 'down' ? 'mousedown' : m.s === 'up' ? 'mouseup' : 'click', btn[m.b] || '1'])
      else if (m.t === 'scroll') {
        acc += m.dy || 0
        while (Math.abs(acc) >= 120) {
          x(['click', acc > 0 ? '4' : '5'])
          acc -= Math.sign(acc) * 120
        }
      } else if (m.t === 'key') x(['key', keymap[m.k] || m.k])
      else if (m.t === 'combo') x(['key', m.k.map((k: string) => keymap[k] || k).join('+')])
      else if (m.t === 'text') x(['type', '--delay', '4', m.s])
    },
    stop: () => {}
  }
}

function windowsBackend(): Backend | null {
  if (process.platform !== 'win32') return null
  // a small PowerShell helper that stays running (resources/win/input.ps1), like the mixer's
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resource(path.join('win', 'input.ps1'))], { windowsHide: true })
  ps.on('error', () => {})
  const run = (s: string): void => {
    if (!ps.killed && ps.stdin.writable) ps.stdin.write(s + '\n')
  }
  const vk: Record<string, number> = {
    enter: 0x0d, backspace: 0x08, esc: 0x1b, tab: 0x09, space: 0x20, left: 0x25, up: 0x26, right: 0x27, down: 0x28,
    home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, delete: 0x2e, insert: 0x2d, volumeup: 0xaf, volumedown: 0xae,
    mute: 0xad, playpause: 0xb3, nextsong: 0xb0, previoussong: 0xb1, leftctrl: 0x11, rightctrl: 0x11, leftshift: 0x10,
    rightshift: 0x10, leftalt: 0x12, rightalt: 0x12, leftmeta: 0x5b, meta: 0x5b, print: 0x2c, capslock: 0x14
  }
  for (let i = 1; i <= 12; i++) vk['f' + i] = 0x6f + i
  const code = (k: string): number | undefined => vk[k] ?? (/^[a-z0-9]$/i.test(k) ? k.toUpperCase().charCodeAt(0) : undefined)
  const flags: Record<string, [number, number]> = { left: [0x02, 0x04], right: [0x08, 0x10], middle: [0x20, 0x40] }
  // pointer moves arrive many times a second: add them up and send at most every 8 ms
  let mx = 0
  let my = 0
  let flush: NodeJS.Timeout | null = null
  const move = (dx: number, dy: number): void => {
    mx += dx
    my += dy
    flush ??= setTimeout(() => {
      flush = null
      if (mx || my) run(`m ${Math.round(mx)} ${Math.round(my)}`)
      mx = my = 0
    }, 8)
  }
  return {
    name: 'sendinput',
    send: (m) => {
      if (m.t === 'move') return move(m.dx | 0, m.dy | 0)
      if (m.t === 'btn') {
        const [d, u] = flags[m.b] || flags.left
        if (m.s !== 'up') run(`b ${d}`)
        if (m.s !== 'down') run(`b ${u}`)
      } else if (m.t === 'scroll') {
        if (m.dy) run(`w ${-(m.dy | 0)}`)
        if (m.dx) run(`h ${m.dx | 0}`)
      } else if (m.t === 'key') {
        const c = code(m.k)
        if (c !== undefined) run(`kd ${c}\nku ${c}`)
      } else if (m.t === 'combo') {
        const codes = (m.k as string[]).map(code).filter((c): c is number => c !== undefined)
        run([...codes.map((c) => `kd ${c}`), ...[...codes].reverse().map((c) => `ku ${c}`)].join('\n'))
      } else if (m.t === 'text') run(`t ${Buffer.from(m.s, 'utf8').toString('base64')}`)
    },
    stop: () => ps.kill()
  }
}

// press a key combination on this PC (for PC actions like screenshot and screen recording)
export let pressKeys: (keys: string[]) => boolean = () => false

export function remoteInput(ctx: Ctx): void {
  let backend: Backend | null = null
  const get = (): Backend | null => (backend = backend || windowsBackend() || uinputBackend() || xdotoolBackend())
  pressKeys = (keys) => {
    const b = get()
    if (!b) return false
    b.send(keys.length === 1 ? { t: 'key', k: keys[0] } : { t: 'combo', k: keys })
    return true
  }

  const send = async (m: any): Promise<void> => {
    const b = get()
    if (!b) return
    // anything a keyboard layout can't type goes in by paste
    if (m.t === 'text' && /[^\x20-\x7e\n\t]/.test(m.s)) {
      const before = await clipboard.readText()
      await clipboard.writeText(m.s)
      b.send({ t: 'combo', k: ['leftctrl', 'v'] })
      setTimeout(() => clipboard.writeText(before), 400)
      return
    }
    b.send(m)
  }

  ctx.hub.on('message', (type, data) => {
    switch (type) {
      case 'pc.mouse.move':
        return void send({ t: 'move', dx: Math.round(data.dx), dy: Math.round(data.dy) })
      case 'pc.mouse.button':
        return void send({ t: 'btn', b: data.button || 'left', s: data.state || 'click' })
      case 'pc.mouse.scroll':
        return void send({ t: 'scroll', dy: Math.round(data.dy || 0), dx: Math.round(data.dx || 0) })
      case 'pc.key':
        return void send({ t: 'key', k: data.key })
      case 'pc.combo':
        return void send({ t: 'combo', k: data.keys })
      case 'pc.text':
        return void send({ t: 'text', s: data.text })
      case 'pc.slide':
        return void send({ t: 'key', k: data.dir === 'prev' ? 'left' : data.dir === 'start' ? 'f5' : data.dir === 'end' ? 'esc' : 'right' })
    }
  })

  ctx.handle('inputBackend', () => get()?.name || 'none')
}
