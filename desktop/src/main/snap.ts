// Running as a strict snap (Snap Store / Ubuntu App Center). Then HOME points inside the snap's
// own folder, host config files and services are out of reach, and some features need a snap
// "connection" the user grants once (sudo snap connect …).
import { execFile } from 'child_process'
import os from 'os'
import path from 'path'

export const inSnap = process.platform === 'linux' && !!process.env.SNAP
export const SNAP_NAME = process.env.SNAP_INSTANCE_NAME || process.env.SNAP_NAME || 'd-connect'

// Inside a snap XDG_RUNTIME_DIR is the snap's own /run/user/<uid>/snap.d-connect, so the bundled
// pactl / pw-cli / pw-dump wouldn't find the user's sound servers: point them at the real sockets
// (the pulseaudio and pipewire connections allow exactly those).
if (inSnap && typeof process.getuid === 'function') {
  const run = `/run/user/${process.getuid()}`
  process.env.PIPEWIRE_RUNTIME_DIR ||= run
  process.env.PULSE_SERVER ||= `unix:${run}/pulse/native`
  // pactl's own library (libpulsecommon) sits in a pulseaudio/ subfolder the snap doesn't search
  const lib = `${process.env.SNAP}/usr/lib/x86_64-linux-gnu`
  process.env.LD_LIBRARY_PATH = [`${lib}/pulseaudio`, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
}

// the user's real home folder (os.homedir() is ~/snap/d-connect/<rev> inside a snap)
export const realHome = (): string => process.env.SNAP_REAL_HOME || os.homedir()

// a file inside the snap as the host sees it (/snap/d-connect/current/…), for commands the user
// runs in their own terminal
export function hostPath(p: string): string {
  if (!inSnap || !process.env.SNAP || !p.startsWith(process.env.SNAP)) return p
  return path.join('/snap', SNAP_NAME, 'current', p.slice(process.env.SNAP.length))
}

// the connections D-Connect asks for, and what each one is for
export const SNAP_PLUGS: { plug: string; why: string }[] = [
  { plug: 'bluez', why: 'Bluetooth: pair the phone for calls' },
  { plug: 'bluetooth-control', why: 'Bluetooth: turn the adapter on' },
  { plug: 'pulseaudio', why: 'Calls and sound: your speaker, mic and volume' },
  { plug: 'pipewire', why: 'Calls: the phone call audio' },
  { plug: 'audio-record', why: 'Calls: your microphone' },
  { plug: 'raw-usb', why: 'USB mode and app windows over a cable' },
  { plug: 'login-session-control', why: 'Lock PC from the phone' },
  { plug: 'uinput', why: 'Remote: use the phone as touchpad and keyboard' }
]

export function plugConnected(plug: string): Promise<boolean> {
  return new Promise((resolve) => execFile('snapctl', ['is-connected', plug], { timeout: 4000 }, (err) => resolve(!err)))
}

export async function snapStatus(): Promise<{ snap: boolean; name: string; plugs: { plug: string; why: string; connected: boolean }[]; command: string }> {
  if (!inSnap) return { snap: false, name: SNAP_NAME, plugs: [], command: '' }
  const plugs = await Promise.all(SNAP_PLUGS.map(async (p) => ({ ...p, connected: await plugConnected(p.plug) })))
  const missing = plugs.filter((p) => !p.connected)
  const command = missing.length ? `sudo sh -c '${missing.map((p) => `snap connect ${SNAP_NAME}:${p.plug}`).join('; ')}'` : ''
  return { snap: true, name: SNAP_NAME, plugs, command }
}
