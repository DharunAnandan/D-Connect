// Where phone-call audio plays, decided per call. PulseAudio stays the system sound server for
// everything (Teams, browsers, earbuds); PipeWire runs alongside only as the Bluetooth
// hands-free unit for the linked phone. During a call taken in D-Connect, two small GStreamer
// bridges carry the call between PipeWire and PulseAudio's *default* speaker and mic:
//   phone call (PipeWire bluez_input)  -> pulsesink  (laptop speakers)
//   pulsesrc (laptop mic)              -> PipeWire bluez_output -> phone call
// Nothing is ever made a default device, so other apps are untouched.
//  - answered or dialled in D-Connect  -> laptop
//  - answered on the phone             -> the PC drops the call audio link, the phone keeps it
import { ChildProcess, execFile, spawn } from 'child_process'
import type { CallState } from '@shared/protocol'
import fs from 'fs'
import path from 'path'
import { app } from 'electron'
import type { Ctx } from '../context'
import { callLinkUp, fixCallLink, pairPhoneNow, phoneBluetoothOn } from './bluetooth'
import { winCallAudio } from './winaudio'
import { inSnap } from '../snap'

function sh(cmd: string, args: string[], timeout = 6000): Promise<string> {
  return new Promise((resolve) => execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (err, out) => resolve(err ? '' : out)))
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export type CallRoute = 'pc' | 'phone' | 'speaker' // laptop · phone receiver · phone speaker

interface PwObject {
  id: number
  type: string
  info?: { props?: Record<string, any>; params?: Record<string, any[]> }
}

async function pwDump(): Promise<PwObject[]> {
  try {
    return JSON.parse((await sh('pw-dump', [])) || '[]')
  } catch {
    return []
  }
}

export function callAudio(ctx: Ctx): { answeredHere: () => void; setMuted: (m: boolean) => void } {
  if (process.platform === 'win32') return winCallAudio(ctx) // Windows: its own (winaudio.ts)
  if (process.platform !== 'linux') return { answeredHere: () => {}, setMuted: () => {} }

  let here = false
  let route: CallRoute | null = null
  let bridges: ChildProcess[] = []
  let state: CallState['state'] = 'idle'
  let busy = Promise.resolve()
  let lastError = ''
  let controlOff = false
  let phoneSaid: CallRoute | null = null // where the phone last said the call audio is
  // where the call plays and listens on this PC (null = the system default)
  let outDev: string | null = null
  let inDev: string | null = null
  let nodesNow: { source?: PwObject; sink?: PwObject } = {}
  let phoneWantedUntil = 0

  // the linked phone's Bluetooth address (by name), e.g. 18:AB:1D:B9:E5:AA
  const phoneAddress = async (): Promise<string | null> => {
    const name = ctx.hub.session?.device.name?.toLowerCase().replace(/[^a-z0-9]/g, '')
    if (!name) return null
    for (const line of (await sh('bluetoothctl', ['devices'])).split('\n')) {
      const m = /^Device\s+([0-9A-F:]{17})\s+(.*)$/i.exec(line.trim())
      if (m && m[2].toLowerCase().replace(/[^a-z0-9]/g, '') === name) return m[1]
    }
    return null
  }

  const pwPhone = async (): Promise<{ device?: PwObject; source?: PwObject; sink?: PwObject }> => {
    const addr = (await phoneAddress())?.replace(/:/g, '_')
    const all = await pwDump()
    const match = (o: PwObject): boolean => !addr || JSON.stringify(o.info?.props || {}).includes(addr)
    const props = (o: PwObject): Record<string, any> => o.info?.props || {}
    return {
      device: all.find((o) => o.type === 'PipeWire:Interface:Device' && String(props(o)['device.name'] || '').startsWith('bluez_card') && match(o)),
      // the call's audio from the phone / to the phone (PipeWire 0.3 names them bluez_input /
      // bluez_output and labels them as streams, not devices)
      source: all.find((o) => o.type === 'PipeWire:Interface:Node' && String(props(o)['node.name'] || '').startsWith('bluez_input') && match(o)),
      sink: all.find((o) => o.type === 'PipeWire:Interface:Node' && String(props(o)['node.name'] || '').startsWith('bluez_output') && match(o))
    }
  }

  const setPwProfile = async (name: 'off' | 'audio-gateway'): Promise<void> => {
    const { device } = await pwPhone()
    if (!device) return
    const profiles = device.info?.params?.EnumProfile || []
    const p = profiles.find((x: any) => x.name === name)
    if (!p) return
    await sh('pw-cli', ['set-param', String(device.id), 'Profile', `{ index: ${p.index}, save: false }`])
  }

  let rnnModules: string[] = [] // the RNNoise stage's modules (see startRnnoise)
  // Remove every call-mic filter module by name, including ones left by an earlier run of the
  // app (closed or restarted mid-call): nothing may keep the mic open after a call.
  const sweepCallModules = async (): Promise<void> => {
    const mods = (await sh('pactl', ['list', 'short', 'modules'])).split('\n')
    const ids = mods.filter((l) => /dconnect_call_(mic|speaker|ai)/.test(l)).map((l) => l.split('\t')[0]).filter((x) => /^\d+$/.test(x))
    for (const id of ids.sort((a, b) => +b - +a)) await sh('pactl', ['unload-module', id])
  }
  const stopBridges = (): void => {
    for (const b of bridges) b.kill()
    // unload this bridge's voice processing (not a newer one started right after)
    const mod = ecModule
    if (!bridging && (mod || rnnModules.length)) {
      ecModule = null
      rnnModules = []
      setTimeout(() => {
        if (!bridging && !bridges.length) void sweepCallModules()
      }, 300)
    }
    bridges = []
  }

  const startBridge = (args: string[]): void => {
    const p = spawn('gst-launch-1.0', ['-q', ...args], { stdio: 'ignore' })
    p.on('error', () => {})
    bridges.push(p)
  }

  // what the phone did when asked to move the call (and a small log for diagnosing failures)
  let lastRouteResult: { action: string; ok: boolean; detail: string } | null = null
  const routeLog = (line: string): void => {
    try {
      const f = path.join(app.getPath('userData'), 'call-route.log')
      if (fs.existsSync(f) && fs.statSync(f).size > 200000) fs.rmSync(f)
      fs.appendFileSync(f, `${new Date().toISOString()} ${line}\n`)
    } catch {}
  }
  ctx.hub.on('message', (type, data) => {
    if (type === 'call.debug') return routeLog(`dialer notification: ${JSON.stringify(data)}`)
    if (type !== 'call.route.result') return
    lastRouteResult = data
    routeLog(`phone: ${JSON.stringify(data)}`)
  })

  const toPc = async (): Promise<boolean> => {
    lastRouteResult = null
    // Bluetooth off on the phone: ask it on first
    if (!(await phoneBluetoothOn(ctx))) {
      lastError = 'Bluetooth is off on the phone. Turn it on, then choose This PC again.'
      return false
    }
    // never paired over Bluetooth: pair first (the phone asks to confirm), then carry on
    let addr = await phoneAddress()
    if (!addr) {
      ctx.toast({ kind: 'info', title: 'Connecting your phone for calls', body: 'Tap Pair on the phone when it asks. This is needed once.', ttl: 20000 })
      if (await pairPhoneNow()) addr = await phoneAddress()
      if (!addr) {
        lastError = 'The phone wasn\'t paired over Bluetooth. Tap Pair on the phone when it asks, then try This PC again.'
        return false
      }
    }
    // make sure the phone's hands-free call link is open (phones don't always open it themselves)
    if (addr && !(await callLinkUp(addr))) {
      const r = await fixCallLink(ctx, [ctx.hub.session?.device.name || ''])
      if (!r.ok) {
        lastError = r.message
        return false
      }
    }
    await setPwProfile('audio-gateway')
    // Android keeps a live call on its earpiece/speaker unless its own call screen moves it:
    // ask the phone to pick this PC in its Audio menu (needs screen control on the phone)
    ctx.hub.send('call.route.bt', {})
    const alias = /Alias:\s*(.+)/.exec(await sh('bluetoothctl', ['show']))?.[1]?.trim()
    const r: any = await ctx.hub.request('call.control', { action: 'audio-pc', target: alias }, 8000).catch(() => null)
    controlOff = r?.ok === false
    phoneWantedUntil = 0
    let n: { source?: PwObject; sink?: PwObject } = {}
    for (let i = 0; i < 60 && !(n.source || n.sink); i++) {
      n = await pwPhone()
      if (!(n.source || n.sink)) await wait(250)
    }
    if (!n.source && !n.sink) {
      const rr = lastRouteResult as { ok: boolean } | null // set by the phone meanwhile
      routeLog(`toPc failed: control=${r?.ok} phone said: ${rr ? JSON.stringify(rr) : 'nothing'} callLink=${await callLinkUp(addr || '')}`)
      lastError = rr && !rr.ok
        ? "The phone couldn't pick this PC on its call screen. On the phone's call screen, tap the speaker/Audio button → choose this PC."
        : controlOff
        ? 'Turn on Screen control on the phone (phone app → Settings → Screen control). Android only lets its own call screen move a call to the laptop.'
        : "The phone didn't move the call to the laptop. On the phone's call screen, tap Audio → choose this PC."
      return false
    }
    nodesNow = n
    if (!bridges.length) await startCallBridges()
    return true
  }

  // PipeWire only links the phone's call streams to a speaker/mic *device*, and it has none
  // (PulseAudio owns the sound card). PipeWire's PulseAudio tunnel gives it two real ones:
  //  - "dconnect-call-speaker": a PipeWire sink whose audio plays on a PulseAudio speaker
  //  - "dconnect-call-mic":     a PipeWire source fed by a PulseAudio microphone
  // WirePlumber links the call to them by itself. Each tunnel lives in its own pw-cli process,
  // so stopping the bridge is just killing those. (A GStreamer pipewiresink into PipeWire sent
  // only silence on this PipeWire version, and two independent clocks made audio lag.)
  const tunnel = (mode: 'playback' | 'capture', name: string, desc: string, cls: string, target: string | null): void => {
    const sock = `/run/user/${process.getuid?.() ?? 1000}/pulse/native`
    const args = [
      `tunnel.mode=${mode}`,
      `pulse.server.address="${sock}"`,
      `pulse.latency=${mode === 'playback' ? 90 : 60}`,
      'audio.rate=16000',
      'audio.channels=1',
      'audio.position=[ MONO ]',
      target ? `node.target="${target}"` : '',
      `stream.props={ node.name=${name} node.description="${desc}" media.class=${cls} priority.driver=1 priority.session=1 }`
    ].filter(Boolean).join(' ')
    const p = spawn('pw-cli', [], { stdio: ['pipe', 'ignore', 'ignore'] })
    p.on('error', () => {})
    p.stdin.write(`load-module libpipewire-module-pulse-tunnel { ${args} }\n`) // stdin stays open: the module lives while pw-cli runs
    bridges.push(p)
  }

  // A PipeWire module that lives in its own pw-cli process (killed with the other bridges)
  const pwModule = (name: string, args: string): ChildProcess => {
    const p = spawn('pw-cli', [], { stdio: ['pipe', 'ignore', 'ignore'] })
    p.on('error', () => {})
    p.stdin.write(`load-module ${name} { ${args} }\n`)
    bridges.push(p)
    return p
  }

  // Snap Store version: Ubuntu's PulseAudio won't load modules for snaps, so the echo canceller and
  // RNNoise run in PipeWire instead, between the phone and the two tunnels:
  //   phone -> dconnect-ec-sink -> echo canceller -> dconnect-call-speaker (tunnel) -> speaker
  //   mic (tunnel dconnect-call-mic) -> echo canceller -> dconnect-ec-source -> RNNoise
  //     -> dconnect-call-mic-ai -> phone
  // The canceller hears what the speaker plays, so the caller no longer hears their own voice back.
  let micNode = 'dconnect-call-mic' // what feeds the phone
  let rnnProc: ChildProcess | null = null
  const mono = 'audio.rate=48000 audio.channels=1 audio.position=[ MONO ]'
  const startSnapRnnoise = (): void => {
    rnnProc?.kill()
    bridges = bridges.filter((b) => b !== rnnProc)
    rnnProc = null
    const plugin = ctx.store.get('callNoiseAi') !== false ? rnnPlugin() : null
    if (!plugin) {
      micNode = 'dconnect-ec-source'
      return
    }
    const vad = Number(ctx.store.get('callNoiseVad') ?? 35)
    rnnProc = pwModule(
      'libpipewire-module-filter-chain',
      `node.description="D-Connect call mic (AI noise removal)" media.name="D-Connect call mic (AI noise removal)" ` +
        `filter.graph={ nodes=[ { type=ladspa name=rnnoise plugin="${plugin}" label=noise_suppressor_mono control={ "VAD Threshold (%)"=${vad}.0 } } ] } ` +
        `capture.props={ node.name=dconnect-ai-capture ${mono} } ` +
        `playback.props={ node.name=dconnect-call-mic-ai media.class=Audio/Source priority.session=3100 priority.driver=3100 ${mono} }`
    )
    micNode = 'dconnect-call-mic-ai'
  }
  const startSnapVoice = (): void => {
    pwModule(
      'libpipewire-module-echo-cancel',
      `library.name=aec/libspa-aec-webrtc node.latency=480/48000 ` +
        `aec.args={ webrtc.gain_control=false webrtc.noise_suppression=true webrtc.high_pass_filter=true webrtc.extended_filter=true } ` +
        `source.props={ node.name=dconnect-ec-source node.description="D-Connect call mic (echo cancelled)" priority.session=3000 priority.driver=3000 } ` +
        `sink.props={ node.name=dconnect-ec-sink node.description="D-Connect call speaker (echo cancel)" priority.session=3000 priority.driver=3000 }`
    )
    startSnapRnnoise()
  }
  // only `src` feeds `dst`: drop any other link into it, then link src
  const relink = async (dst: string, src: string): Promise<void> => {
    const from: string[] = []
    let cur = ''
    for (const l of (await sh('pw-link', ['-l'])).split('\n')) {
      if (!/^\s/.test(l)) cur = l.trim()
      else if (cur === dst) {
        const m = /\|<-\s*(\S+)/.exec(l)
        if (m) from.push(m[1])
      }
    }
    for (const f of from) if (f !== src) await sh('pw-link', ['-d', f, dst])
    if (!from.includes(src)) await sh('pw-link', [src, dst])
  }
  // WirePlumber links the chain by priority, so the order is set here (checked on host PipeWire 0.3.48):
  // mic -> canceller -> RNNoise, phone -> canceller sink, canceller -> speaker
  const linkSnapChain = async (): Promise<void> => {
    if (!inSnap || !bridges.length) return
    await relink('echo-cancel-capture:input_MONO', 'dconnect-call-mic:capture_MONO')
    await relink('dconnect-call-speaker:playback_MONO', 'echo-cancel-playback:output_MONO')
    if (micNode === 'dconnect-call-mic-ai') await relink('dconnect-ai-capture:input_MONO', 'dconnect-ec-source:capture_FL')
    const phone = (await sh('pw-link', ['-o'])).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('bluez_input.'))
    if (phone.length) {
      await relink('dconnect-ec-sink:playback_FL', phone[0])
      await relink('dconnect-ec-sink:playback_FR', phone[phone.length - 1])
    }
  }

  // a new strength/on-off during a call: only the RNNoise stage restarts
  ctx.store.on('change', (k: string) => {
    if ((k === 'callNoiseAi' || k === 'callNoiseVad') && bridges.length) {
      if (inSnap) {
        startSnapRnnoise()
        setTimeout(() => void ensureMicLinked(), 800)
        setTimeout(() => void ensureMicLinked(), 2500)
      } else void startCallBridges()
    }
  })

  // A real microphone on this PC: the one picked on the call card, else the default, but never
  // the phone's own Bluetooth music link (PulseAudio lists it as a "source"), a monitor, or ours.
  const notAMic = (n: string): boolean => !n || n.startsWith('bluez_') || n.endsWith('.monitor') || n.startsWith('dconnect')
  const realMic = async (): Promise<string> => {
    const sources = (await sh('pactl', ['list', 'short', 'sources'])).split('\n').map((l) => l.split('\t')[1]).filter(Boolean)
    if (inDev && sources.includes(inDev) && !inDev.includes('a2dp_source')) return inDev
    const def = (await sh('pactl', ['get-default-source'])).trim()
    if (!notAMic(def)) return def
    return sources.find((n) => n.startsWith('alsa_input.')) || sources.find((n) => !notAMic(n)) || def
  }

  // PulseAudio's WebRTC voice processing (as in video-call apps): background noise suppressed,
  // the caller's own voice coming out of the laptop speakers cancelled, level kept steady.
  // The call plays into its speaker side and the mic is taken from its cleaned output.
  let ecModule: string | null = null
  const startVoiceProcessing = async (): Promise<{ sink: string; source: string } | null> => {
    await stopVoiceProcessing()
    await sweepCallModules()
    // Ubuntu's PulseAudio doesn't let snap apps load modules: in the Snap Store version the call
    // goes straight to the speaker and mic, without the echo/noise filters
    if (inSnap) return null
    const sinkMaster = outDev || (await sh('pactl', ['get-default-sink'])).trim()
    const sourceMaster = await realMic()
    if (!sinkMaster || !sourceMaster) return null
    const id = (
      await sh('pactl', [
        'load-module',
        'module-echo-cancel',
        'aec_method=webrtc',
        'aec_args="noise_suppression=1 analog_gain_control=0 digital_gain_control=1 high_pass_filter=1 extended_filter=1"',
        `source_master=${sourceMaster}`,
        `sink_master=${sinkMaster}`,
        'source_name=dconnect_call_mic_clean',
        'sink_name=dconnect_call_speaker_ec',
        `source_properties='device.description="D-Connect call mic (noise suppressed)"'`,
        `sink_properties='device.description="D-Connect call speaker"'`
      ])
    ).trim()
    if (!/^\d+$/.test(id)) return null
    ecModule = id
    // then RNNoise (a neural network trained on speech): keeps your voice, drops voices in the
    // room, traffic, typing and clatter that the WebRTC filter lets through
    const rnn = ctx.store.get('callNoiseAi') !== false ? await startRnnoise('dconnect_call_mic_clean') : null
    return { sink: 'dconnect_call_speaker_ec', source: rnn || 'dconnect_call_mic_clean' }
  }
  const stopVoiceProcessing = async (): Promise<void> => {
    rnnModules = []
    ecModule = null
    await sweepCallModules()
  }

  // RNNoise, bundled with the app (LADSPA plugin, GPL-3.0: resources/rnnoise). Copied to a fixed
  // place first: the AppImage's own path changes every launch. mic -> RNNoise -> a virtual mic.
  const rnnPlugin = (): string | null => {
    try {
      const base = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources') : path.join(app.getAppPath(), 'resources')
      const src = path.join(base, 'rnnoise', 'librnnoise_ladspa.so')
      if (!fs.existsSync(src)) return null
      if (inSnap) return src // the snap's path is fixed (and code in the home folder can't be loaded)
      const dst = path.join(app.getPath('userData'), 'rnnoise', 'librnnoise_ladspa.so')
      if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(src).size) {
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        fs.copyFileSync(src, dst)
      }
      return dst
    } catch {
      return null
    }
  }
  const startRnnoise = async (from: string): Promise<string | null> => {
    const plugin = rnnPlugin()
    if (!plugin) return null
    const load = async (args: string[]): Promise<string | null> => {
      const id = (await sh('pactl', ['load-module', ...args])).trim()
      if (!/^\d+$/.test(id)) return null
      rnnModules.push(id)
      return id
    }
    const out = await load(['module-null-sink', 'sink_name=dconnect_call_mic_ai', 'rate=48000', 'channels=1', `sink_properties='device.description="D-Connect call mic (AI noise removal)"'`])
    const fx = out && (await load(['module-ladspa-sink', 'sink_name=dconnect_call_ai_in', 'sink_master=dconnect_call_mic_ai', 'label=noise_suppressor_mono', `plugin=${plugin}`, `control=${ctx.store.get('callNoiseVad') ?? 35},200,0,0,0`]))
    const loop = fx && (await load(['module-loopback', `source=${from}`, 'sink=dconnect_call_ai_in', 'channels=1', 'latency_msec=10', 'source_dont_move=true', 'sink_dont_move=true']))
    if (!loop) {
      for (const m of rnnModules.reverse()) await sh('pactl', ['unload-module', m])
      rnnModules = []
      routeLog('RNNoise unavailable: using the WebRTC filter only')
      return null
    }
    return 'dconnect_call_mic_ai.monitor'
  }

  let bridging: Promise<void> | null = null
  const startCallBridges = (): Promise<void> => {
    if (!bridging) bridging = doStartCallBridges().finally(() => (bridging = null))
    return bridging
  }
  const doStartCallBridges = async (): Promise<void> => {
    stopBridges()
    // (the mic level is left as the user set it)
    const vp = await startVoiceProcessing() // falls back to the plain devices if unavailable
    // drop the virtual speaker left from older versions so WirePlumber picks the tunnel
    const old = (await pwDump()).find((o) => o.info?.props?.['node.name'] === 'dconnect-call-speaker' && o.info?.props?.['factory.name'] === 'support.null-audio-sink')
    if (old) await sh('pw-cli', ['destroy', String(old.id)])
    tunnel('playback', 'dconnect-call-speaker', 'D-Connect call speaker', 'Audio/Sink', vp?.sink || outDev)
    tunnel('capture', 'dconnect-call-mic', 'D-Connect call mic', 'Audio/Source', vp?.source || (await realMic()))
    micNode = 'dconnect-call-mic'
    if (inSnap) startSnapVoice()
    if (muted) setTimeout(() => applyMute(), 1200)
    routeLog(`bridges started: speaker→${vp?.sink || outDev || 'default'} mic←${vp?.source || 'raw'} (from ${await realMic()})`)
    for (const ms of [1500, 4000, 8000]) {
      setTimeout(async () => {
        if (!bridges.length) return
        await ensureMicLinked()
        if (ms === 8000) routeLog(`links: ${await callLinks()}`)
      }, ms)
    }
  }

  // the call's PipeWire links, one line (for the log)
  const callLinks = async (): Promise<string> =>
    (await sh('pw-link', ['-l'])).split('\n').reduce<{ out: string[]; cur: string }>((a, l) => {
      if (!/^\s/.test(l)) a.cur = l.trim()
      else if (/\|->/.test(l) && /dconnect|bluez/.test(a.cur + l)) a.out.push(`${a.cur} -> ${l.replace(/.*\|->\s*/, '').trim()}`)
      return a
    }, { out: [], cur: '' }).out.join(' ; ') || 'none'


  const ensureMicLinked = async (): Promise<void> => {
    await linkSnapChain()
    const links = await sh('pw-link', ['-l'])
    // only the end of the mic chain may feed the phone (WirePlumber may link an earlier stage)
    let cur = ''
    for (const l of links.split('\n')) {
      if (!/^\s/.test(l)) cur = l.trim()
      else if (cur.startsWith('dconnect-') && !cur.startsWith(micNode + ':')) {
        const m = /\|->\s*(bluez_output\S+)/.exec(l)
        if (m) await sh('pw-link', ['-d', cur, m[1]])
      }
    }
    const esc = micNode.replace(/[-]/g, '\\-')
    if (new RegExp(`${esc}:\\S+\\s*\\n\\s*\\|->\\s*bluez_output`).test(await sh('pw-link', ['-l']))) return
    let outs = (await sh('pw-link', ['-o'])).split('\n').filter((l) => l.startsWith(micNode + ':'))
    // the AI stage didn't start: the echo-cancelled mic goes to the phone instead of nothing
    if (!outs.length && micNode === 'dconnect-call-mic-ai') {
      routeLog('AI noise removal unavailable: using the echo-cancelled mic')
      micNode = 'dconnect-ec-source'
      outs = (await sh('pw-link', ['-o'])).split('\n').filter((l) => l.startsWith(micNode + ':'))
    }
    const ins = (await sh('pw-link', ['-i'])).split('\n').filter((l) => l.startsWith('bluez_output.'))
    if (!outs.length || !ins.length) return
    // pair ports in order; a mono end feeds every port on the other side
    for (let i = 0; i < Math.max(outs.length, ins.length); i++) await sh('pw-link', [outs[Math.min(i, outs.length - 1)].trim(), ins[Math.min(i, ins.length - 1)].trim()])
  }

  const toPhone = async (speaker = false): Promise<void> => {
    stopBridges()
    phoneWantedUntil = Date.now() + 6000 // don't re-bridge while the phone moves the audio away
    const r: any = await ctx.hub.request('call.control', { action: speaker ? 'audio-speaker' : 'audio-phone' }, 8000).catch(() => null)
    // no screen control: dropping the hands-free audio link puts the call back on the phone
    if (r?.ok !== true) await setPwProfile('off')
  }

  const restore = async (): Promise<void> => {
    stopBridges()
    await setPwProfile('audio-gateway')
  }

  const setRoute = (r: CallRoute | null): Promise<void> =>
    (busy = busy.then(async () => {
      if (r === route) return
      if (r === 'pc') {
        const ok = await toPc()
        // couldn't move it: show where the audio really is (what the phone last said), never nothing
        route = ok ? 'pc' : phoneSaid || 'phone'
        if (!ok)
          ctx.toast({
            kind: 'info',
            title: 'Call audio stays on the phone',
            body: controlOff ? "Screen control is off on the phone (Android turns it off after an app update), so D-Connect can't move the call. Turn it on once and it works again." : lastError || 'Pair the phone over Bluetooth in Settings → Take calls on this PC.',
            ttl: 20000,
            actions: controlOff ? [{ id: 'phone-setting:accessibility', label: 'Turn on (opens on phone)' }] : undefined
          })
      } else if (r === 'phone' || r === 'speaker') {
        await toPhone(r === 'speaker')
        route = r
      } else {
        await restore()
        route = null
      }
      ctx.emit('call.route', route)
    }))

  // The phone reports where the call's audio really is; the card follows that.
  let pcAddr: string | null = null
  ctx.hub.on('message', async (type, data) => {
    if (type !== 'call.audio' || !data) return
    pcAddr = pcAddr || /Controller\s+([0-9A-F:]{17})/i.exec(await sh('bluetoothctl', ['show']))?.[1] || null
    let r: CallRoute
    if (data.route === 'speaker') r = 'speaker'
    else if (data.route === 'bluetooth' && (!data.address || !pcAddr || String(data.address).toUpperCase() === pcAddr.toUpperCase())) r = 'pc'
    else r = 'phone' // receiver, a wired headset, or another Bluetooth headset on the phone
    // the call's audio streaming here over Bluetooth is the truth: some phones (OnePlus) keep
    // reporting "receiver" while the call is on this PC
    if (r !== 'pc' && bridges.length) {
      const n = await pwPhone()
      if (n.source || n.sink) r = 'pc'
    }
    phoneSaid = r
    if (r !== route) {
      route = r
      ctx.emit('call.route', route)
    }
  })

  ctx.hub.on('message', (type, data) => {
    if (type !== 'call.state') return
    const prev = state
    state = (data as CallState).state
    if (state === 'idle') {
      phoneSaid = null
      here = false
      setRoute(null)
    } else if (state === 'offhook' || state === 'dialing') {
      // a call that was already going when the PC connected: leave its audio where it is (the
      // watcher bridges it if it's on this PC)
      if ((data as any).existing) return
      if (prev === 'ringing' || prev === 'idle' || route === null) setRoute(here ? 'pc' : 'phone')
    }
  })
  ctx.hub.on('disconnected', () => {
    here = false
    state = 'idle'
    setRoute(null)
  })

  let watching = false
  setInterval(async () => {
    // any time the phone sends call audio here (phone calls, and app calls like Teams that use
    // this PC as their Bluetooth headset), bridge it. Also when the phone's D-Connect is linked to
    // another PC: its Bluetooth may still be connected here, and then the call's sound is here.
    if (watching) return
    watching = true
    try {
      const n = await pwPhone()
      const audioHere = !!(n.source || n.sink)
      if (audioHere && !bridges.length && Date.now() > phoneWantedUntil) {
        nodesNow = n
        await startCallBridges()
        if (route !== 'pc') {
          route = 'pc'
          ctx.emit('call.route', route)
        }
      } else if (audioHere && bridges.length) {
        await ensureMicLinked() // WirePlumber doesn't always link the mic into the call
      } else if (!audioHere && bridges.length) {
        stopBridges()
        if (route === 'pc') {
          route = 'phone'
          ctx.emit('call.route', route)
        }
      } else if (audioHere && bridges.length && route !== 'pc') {
        route = 'pc'
        ctx.emit('call.route', route)
      }
    } finally {
      watching = false
    }
  }, 1000)

  // The phone's media (Spotify, YouTube...) over Bluetooth: with "Play phone audio on this PC"
  // on, keep its music link active and play it on this PC's speaker (a plain loopback, music
  // role, so nothing else gets paused). Off: keep that link off so stray phone sounds never play here.
  // One loopback only, even after restarts (the module outlives the app). While the music plays
  // here the phone's own media volume goes to full (Android scales the sound before Bluetooth,
  // so a low phone volume made it quiet here); loudness is then set on this PC, up to 300%.
  let mediaLoop: string | null = null
  let phoneVolBefore: number | null = null
  const loopsFor = async (src: string): Promise<string[]> =>
    (await sh('pactl', ['list', 'short', 'modules'])).split('\n').filter((l) => /\tmodule-loopback\t/.test(l) && l.includes(`source=${src} `)).map((l) => l.split('\t')[0])
  // Snap Store version: PulseAudio won't load a loopback module for a snap, so a recorder (parec)
  // piped into a player (pacat) plays the phone's music source on this PC instead
  // One shell pipe (parec | pacat) in its own process group: a kernel pipe keeps whole samples and
  // holds at most ~0.3 s. (Relaying through Node let a backlog build up and split a sample, which
  // plays as loud static.) The player keeps 300 ms in hand for Bluetooth's bursts.
  let snapPlayer: ChildProcess | null = null
  const stopSnapPlayer = (): void => {
    const p = snapPlayer
    snapPlayer = null
    if (p?.pid) {
      try {
        process.kill(-p.pid, 'SIGTERM')
      } catch {}
    }
  }
  app.on('will-quit', stopSnapPlayer)
  // When the phone pauses it can drop its music link: PulseAudio removes the source and moves the
  // recorder to the default one, the laptop mic, and the speaker would play the mic (a feedback
  // howl). So the player ends the moment that source is removed; the next check starts a new one.
  const startSnapPlayer = (src: string, index: string): void => {
    const q = (x: string): string => `'${x.replace(/'/g, `'\\''`)}'`
    const fmt = '--raw --format=s16le --rate=44100 --channels=2'
    const cmd =
      `parec -d ${q(src)} ${fmt} --latency-msec=50 | ` +
      `pacat --playback ${fmt} --latency-msec=300 --process-time-msec=50 --stream-name='D-Connect phone audio' --property=media.role=music --property=application.name=dconnect-phone & P=$!; ` +
      `pactl subscribe | while read -r l; do case "$l" in *"'remove' on source #${index}") kill 0;; esac; done & ` +
      // a watchdog: if the app is gone (even force-closed) the player goes too
      `while kill -0 ${process.pid} 2>/dev/null && kill -0 $P 2>/dev/null; do sleep 2; done; kill 0`
    const p = spawn('sh', ['-c', cmd], { stdio: 'ignore', detached: true })
    const gone = (): void => {
      if (snapPlayer === p) {
        stopSnapPlayer()
        mediaLoop = null // started again on the next check
      }
    }
    p.on('error', gone).on('exit', gone)
    snapPlayer = p
  }
  const applyPhoneVolume = async (): Promise<void> => {
    if (!mediaLoop) return
    if (inSnap) {
      const pct = Math.max(0, Math.min(300, Number(ctx.store.get('phoneAudioVolume') ?? 100)))
      for (const b of (await sh('pactl', ['list', 'sink-inputs'])).split(/^Sink Input #/m).slice(1))
        if (/application\.name = "dconnect-phone"/.test(b)) await sh('pactl', ['set-sink-input-volume', b.split(/\s/)[0], `${pct}%`])
      return
    }
    const list = await sh('pactl', ['list', 'short', 'sink-inputs'])
    const pct = Math.max(0, Math.min(300, Number(ctx.store.get('phoneAudioVolume') ?? 100)))
    for (const l of list.split('\n')) {
      const [idx, , mod] = l.split('\t')
      if (mod === mediaLoop) await sh('pactl', ['set-sink-input-volume', idx, `${pct}%`])
    }
  }
  const phoneFullVolume = async (on: boolean): Promise<void> => {
    if (!ctx.hub.session) return
    if (on) {
      const r: any = await ctx.hub.request('phone.volume', {}, 4000).catch(() => null)
      if (r && typeof r.pct === 'number' && r.pct < 100) {
        phoneVolBefore = r.pct
        await ctx.hub.request('phone.volume', { pct: 100 }, 4000).catch(() => null)
      }
    } else if (phoneVolBefore != null) {
      await ctx.hub.request('phone.volume', { pct: phoneVolBefore }, 4000).catch(() => null)
      phoneVolBefore = null
    }
  }
  // the loopback's recording side must be the phone's music source, nothing else
  const loopIsOnPhone = async (mod: string, srcIndex: string): Promise<boolean> => {
    await wait(300)
    const blocks = (await sh('pactl', ['list', 'source-outputs'])).split(/^Source Output #/m).slice(1)
    const mine = blocks.filter((b) => new RegExp(`Owner Module: ${mod}\\b`).test(b))
    return mine.length > 0 && mine.every((b) => new RegExp(`^\\s*Source: ${srcIndex}\\s*$`, 'm').test(b))
  }
  let mediaBusy = false
  const phoneMedia = async (): Promise<void> => {
    if (mediaBusy) return
    mediaBusy = true
    try {
      const addr = (await phoneAddress())?.replace(/:/g, '_')
      if (!addr) return
      const card = `bluez_card.${addr}`
      const info = (await sh('pactl', ['list', 'cards'])).split('Name: ').find((b) => b.startsWith(card))
      if (!info) return
      const want = !!ctx.store.get('phoneAudioOnPc')
      const active = /Active Profile: (\S+)/.exec(info)?.[1]
      const src = `bluez_source.${addr}.a2dp_source`
      const loops = await loopsFor(src)
      if (!want) {
        stopSnapPlayer()
        for (const m of loops) await sh('pactl', ['unload-module', m])
        if (mediaLoop) await phoneFullVolume(false)
        mediaLoop = null
        if (active !== 'off') await sh('pactl', ['set-card-profile', card, 'off'])
        return
      }
      if (active !== 'a2dp_source' && /a2dp_source:/.test(info)) await sh('pactl', ['set-card-profile', card, 'a2dp_source'])
      // PulseAudio makes a newly connected source the default mic: undo that for the phone's
      // music link, or Teams/Meet (and calls) would "hear" the phone instead of you
      if ((await sh('pactl', ['get-default-source'])).trim() === src) {
        const mic = await realMic()
        if (mic && mic !== src) await sh('pactl', ['set-default-source', mic])
      }
      if (inSnap) {
        const row = (await sh('pactl', ['list', 'short', 'sources'])).split('\n').find((l) => l.split('\t')[1] === src)
        if (!row) return stopSnapPlayer()
        if (!snapPlayer) {
          startSnapPlayer(src, row.split('\t')[0])
          mediaLoop = 'snap'
          await wait(600)
          await applyPhoneVolume()
          await phoneFullVolume(true)
        }
        return
      }
      // keep exactly one
      for (const m of loops.slice(1)) await sh('pactl', ['unload-module', m])
      if (loops[0]) {
        if (mediaLoop !== loops[0]) {
          mediaLoop = loops[0]
          await applyPhoneVolume()
          await phoneFullVolume(true)
        }
        return
      }
      // only when the phone's music source really exists: on PipeWire (newer Ubuntu) a loopback
      // from a missing source silently takes the default microphone instead, and you hear yourself
      const srcIndex = (await sh('pactl', ['list', 'short', 'sources'])).split('\n').map((l) => l.split('\t')).find((c) => c[1] === src)?.[0]
      if (!srcIndex) return
      const sink = (await sh('pactl', ['get-default-sink'])).trim()
      const id = (await sh('pactl', ['load-module', 'module-loopback', `source=${src}`, `sink=${sink}`, 'latency_msec=120', 'source_dont_move=true', "sink_input_properties='media.role=music application.name=dconnect-phone'"])).trim()
      mediaLoop = /^\d+$/.test(id) ? id : null
      if (mediaLoop && !(await loopIsOnPhone(mediaLoop, srcIndex))) {
        await sh('pactl', ['unload-module', mediaLoop]) // it grabbed something else (a mic): never keep that
        mediaLoop = null
      }
      if (mediaLoop) {
        await wait(300)
        await applyPhoneVolume()
        await phoneFullVolume(true)
      }
    } finally {
      mediaBusy = false
    }
  }
  setInterval(() => ctx.hub.session && phoneMedia(), 4000)
  ctx.store.on('change', (k: string) => {
    if (k === 'phoneAudioOnPc') phoneMedia()
    if (k === 'phoneAudioVolume') applyPhoneVolume()
  })
  ctx.hub.on('disconnected', async () => {
    stopSnapPlayer()
    if (mediaLoop && mediaLoop !== 'snap') await sh('pactl', ['unload-module', mediaLoop])
    mediaLoop = null
  })

  // A mic set so high it overloads (clips) can't be echo-cancelled: the caller hears themselves
  // and a hiss. The call card warns and offers to lower it; the level is never changed by itself.
  const micLevel = async (): Promise<{ pct: number; clipping: boolean } | null> => {
    if (process.platform !== 'linux') return null
    const mic = await realMic()
    if (!mic) return null
    const pct = Number(/(\d+)%/.exec(await sh('pactl', ['get-source-volume', mic]))?.[1])
    if (!Number.isFinite(pct)) return null
    const buf = await new Promise<Buffer>((res) => {
      const chunks: Buffer[] = []
      const p = spawn('parec', ['-d', mic, '--raw', '--format=s16le', '--rate=16000', '--channels=1', '--latency-msec=50'], { stdio: ['ignore', 'pipe', 'ignore'] })
      p.on('error', () => res(Buffer.alloc(0)))
      p.stdout.on('data', (d: Buffer) => chunks.push(d))
      setTimeout(() => {
        p.kill()
        res(Buffer.concat(chunks))
      }, 1200)
    })
    const n = Math.floor(buf.length / 2)
    if (n < 4000) return { pct, clipping: false }
    let clipped = 0
    let sum = 0
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(i * 2)
      if (v >= 32000 || v <= -32000) clipped++
      sum += v * v
    }
    // overloaded: many clipped samples, or a level near the top even between words
    return { pct, clipping: clipped / n > 0.005 || Math.sqrt(sum / n) > 12000 }
  }
  ctx.handle('callMicLevel', () => micLevel())
  ctx.handle('lowerCallMic', async () => {
    const mic = await realMic()
    const cur = await micLevel()
    if (!mic || !cur) return null
    const pct = Math.max(10, Math.round(cur.pct * 0.6))
    await sh('pactl', ['set-source-volume', mic, `${pct}%`])
    routeLog(`mic lowered by the user from the call card: ${cur.pct}% -> ${pct}%`)
    return pct
  })

  // speakers/headsets and mics on this PC (never the phone itself)
  // Real speakers and microphones on this PC, by name. Not D-Connect's own filter devices (the
  // noise removal is applied by itself) and not the phone. "out"/"in" are the ones in use.
  ctx.handle('callDevices', async () => {
    const friendly = (kind: 'sinks' | 'sources', name: string, label: string): string => {
      if (/^alsa_/.test(name) && /Built-in Audio/i.test(label)) return kind === 'sinks' ? (/hdmi/i.test(name) ? `HDMI · ${label.replace(/^Built-in Audio\s*/, '')}` : 'Laptop speaker') : 'Laptop microphone'
      return label
    }
    const list = async (kind: 'sinks' | 'sources'): Promise<{ name: string; label: string }[]> => {
      const out = await sh('pactl', ['list', kind])
      return out
        .split(kind === 'sinks' ? 'Sink #' : 'Source #')
        .slice(1)
        .map((b) => ({ name: /Name:\s*(\S+)/.exec(b)?.[1] || '', label: /Description:\s*(.+)/.exec(b)?.[1]?.trim() || '' }))
        .filter((d) => d.name && !d.name.endsWith('.monitor') && !d.name.includes('bluez_card') && !/2C_A7|18_AB/.test(d.name))
        .filter((d) => !(d.name.startsWith('bluez_') && /a2dp_source|headset_audio_gateway|handsfree_audio_gateway/.test(d.name)))
        .filter((d) => !d.name.startsWith('dconnect') && !/^D-Connect/i.test(d.label))
        .map((d) => ({ name: d.name, label: friendly(kind, d.name, d.label) }))
    }
    const outputs = await list('sinks')
    const inputs = await list('sources')
    const defSink = (await sh('pactl', ['get-default-sink'])).trim()
    const out = outDev && outputs.some((o) => o.name === outDev) ? outDev : outputs.find((o) => o.name === defSink)?.name || outputs[0]?.name || null
    const mic = await realMic()
    const inp = inDev && inputs.some((i) => i.name === inDev) ? inDev : inputs.find((i) => i.name === mic)?.name || inputs[0]?.name || null
    return { outputs, inputs, out, in: inp }
  })
  ctx.handle('setCallDevices', (out: string | null, inp: string | null) => {
    outDev = out || null
    inDev = inp || null
    if (route === 'pc' || bridges.length) startCallBridges()
  })
  // leftovers from an earlier run (the app was restarted mid-call)
  setTimeout(() => {
    if (!bridges.length && !bridging) void sweepCallModules()
  }, 3000)
  ctx.handle('callRoute', () => route)
  // is the phone's screen control on? (needed to move a phone call to this PC)
  ctx.handle('phoneControl', async () => ((await ctx.hub.request('control.status', {}, 5000).catch(() => null)) as any)?.on !== false)
  ctx.handle('openPhoneSetting', (which: string) => ctx.hub.send('open.setting', { which }))
  ctx.handle('setCallRoute', (r: CallRoute) => setRoute(r))

  // Mute while the call is on the laptop: silence the laptop-mic stream that feeds the call.
  let muted = false
  const applyMute = async (): Promise<void> => {
    const mic = (await pwDump()).find((o) => o.info?.props?.['node.name'] === 'dconnect-call-mic')
    if (mic) await sh('pw-cli', ['set-param', String(mic.id), 'Props', `{ mute: ${muted ? 'true' : 'false'} }`])
  }
  const setMuted = (m: boolean): void => {
    muted = m
    applyMute()
  }
  // a new call (or a fresh bridge) starts unmuted unless the user muted it
  ctx.hub.on('message', (type, data) => {
    if (type === 'call.state' && (data as CallState).state === 'idle') muted = false
  })
  setInterval(() => route === 'pc' && muted && applyMute(), 2000)

  return { answeredHere: () => (here = true), setMuted }
}
