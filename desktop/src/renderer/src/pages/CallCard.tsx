// Incoming / ongoing call: a floating card with a pulsing avatar, answer and decline.
import { AnimatePresence, motion, useMotionValue, useTransform } from 'framer-motion'
import { BellOff, Bluetooth, Check, ChevronDown, Combine, Headphones, Laptop, Maximize2, Mic, MicOff, Minimize2, MessageSquare, Pause, Phone, PhoneOff, Play, Repeat, Search, Smartphone, UserPlus, Volume2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { CallState } from '@shared/protocol'
import { Avatar } from '@/components/ui'
import { call, dc } from '@/lib/api'
import { duration } from '@/lib/format'
import { sfx } from '@/lib/sfx'

export function CallCard() {
  const [c, setC] = useState<CallState>({ state: 'idle' })
  const [muted, setMuted] = useState(false)
  const [route, setRoute] = useState<'pc' | 'phone' | 'speaker' | null>(null)
  const [switching, setSwitching] = useState<'pc' | 'phone' | 'speaker' | null>(null)
  const [hint, setHint] = useState('')
  const [compact, setCompact] = useState(false)
  // No half-drawn card while the window changes size: shrinking draws the small bar first and
  // then shrinks the window; growing grows the window first and then draws the full card.
  const setSize = async (on: boolean): Promise<void> => {
    if (on) {
      setCompact(true)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      await call('callCompact', true)
    } else {
      await call('callCompact', false)
      await new Promise((r) => requestAnimationFrame(r))
      setCompact(false)
    }
  }
  useEffect(() => {
    if ((c.state === 'idle' || c.state === 'ringing') && compact) void setSize(false) // ringing always shows in full
  }, [c.state])
  const [devs, setDevs] = useState<{ outputs: { name: string; label: string }[]; inputs: { name: string; label: string }[]; out: string | null; in: string | null } | null>(null)
  useEffect(() => {
    if (route !== 'pc') return
    const load = (): void => {
      call('callDevices').then(setDevs)
    }
    load()
    const t = setInterval(load, 4000) // a headset plugged in mid-call shows up
    return () => clearInterval(t)
  }, [route])
  const pick = (out: string | null, inp: string | null): void => {
    setDevs((d) => (d ? { ...d, out, in: inp } : d))
    call('setCallDevices', out, inp)
  }
  useEffect(() => {
    if (c.state === 'idle') {
      setMuted(false)
      setAdding(false)
    }
  }, [c.state])
  const control = async (action: 'hold' | 'swap' | 'merge'): Promise<void> => {
    setHint('')
    const r = await call<{ ok: boolean }>('callControl', action)
    if (!r?.ok) setHint('Turn on Screen control on the phone (Settings → Screen control) to hold, swap and merge from here.')
  }
  useEffect(() => dc.on('call.hint', (h: string) => setHint(h)), [])
  useEffect(() => dc.on('call.minimise', (on: boolean) => void setSize(on)), []) // tray / tests
  // every call the phone has going: the one in front, others on hold, one waiting
  const lines = c.calls || []
  const inCall = lines.filter((l) => l.status !== 'ringing')
  // the call in front is the main card; the rest (on hold, or in a conference) get a row each
  const front = inCall.findIndex((l) => l.number === c.number && (c.held ? l.status === 'held' : l.status !== 'held'))
  const others = inCall.filter((_, i) => i !== (front < 0 ? 0 : front))
  const conference = inCall.length > 1 && inCall.every((l) => l.conference)
  const twoCalls = inCall.length > 1 && !conference
  const waitingCall = c.waitingCall || null
  const [adding, setAdding] = useState(false)
  const [replyTo, setReplyTo] = useState<string | null>(null) // decline with a message to this number
  useEffect(() => {
    if (c.state !== 'ringing' && !c.waitingCall) setReplyTo(null)
  }, [c.state, !!c.waitingCall])
  const [menu, setMenu] = useState<'out' | 'in' | null>(null) // one speaker/mic menu open at a time
  // the phone's screen control (needed to move a phone call here): check when a call is live
  const [controlOff, setControlOff] = useState(false)
  useEffect(() => {
    if (c.state === 'idle' || c.app) return setControlOff(false)
    let alive = true
    const check = (): void => {
      call<boolean>('phoneControl').then((on) => alive && setControlOff(on === false)).catch(() => {})
    }
    check()
    const t = setInterval(check, 10000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [c.state === 'idle', c.app])
  useEffect(() => {
    call('callRoute').then(setRoute)
    return dc.on('call.route', (r) => {
      setRoute(r)
      setSwitching(null)
    })
  }, [])
  // an outgoing call was picked up: a soft chime and a short "Connected"
  const [justAnswered, setJustAnswered] = useState(false)
  const prevState = useRef(c.state)
  useEffect(() => {
    if (prevState.current === 'dialing' && c.state === 'offhook') {
      sfx.connect()
      setJustAnswered(true)
      const t = setTimeout(() => setJustAnswered(false), 2500)
      prevState.current = c.state
      return () => clearTimeout(t)
    }
    prevState.current = c.state
  }, [c.state])
  const [, tick] = useState(0)
  useEffect(() => {
    call('lastCall').then(setC)
    return dc.on('call', setC)
  }, [])
  // tell the PC the call is drawn: the window is shown only then (never an empty/black box)
  const drawnFor = `${c.state}|${c.number || c.name || ''}`
  useEffect(() => {
    if (c.state === 'idle') return
    requestAnimationFrame(() => requestAnimationFrame(() => call('callDrawn')))
  }, [drawnFor])
  // Ringing on the PC: a full ring for a call when you're free; while you're on a call, only two
  // quiet beeps now and then. "Silence" stops the PC's sound (the call keeps ringing for them;
  // it isn't declined).
  const ringKey = c.waitingCall ? 'w:' + (c.waitingCall.number || c.waitingCall.name || '') : c.state === 'ringing' ? 'r:' + (c.number || c.name || '') : ''
  const [silenced, setSilenced] = useState('')
  const isSilenced = !!ringKey && silenced === ringKey
  useEffect(() => {
    if (!ringKey || isSilenced || (c as any).quiet) return // set to ring only on the phone, or Do Not Disturb
    const waiting = ringKey.startsWith('w:')
    const play = (): void => (waiting ? sfx.waitBeep() : sfx.ring())
    play()
    const t = setInterval(play, waiting ? 5000 : 2600)
    return () => clearInterval(t)
  }, [ringKey, isSilenced, (c as any).quiet])
  useEffect(() => {
    const t = setInterval(() => tick((x) => x + 1), 1000)
    return () => clearInterval(t)
  }, [])

  const name = conference ? 'Conference call' : c.name || c.number || (c.state === 'ringing' ? 'Incoming call' : 'Ongoing call')
  const live = c.state === 'offhook' || c.state === 'dialing'
  if (compact && live) {
    return (
      <div className="flex h-screen flex-col items-stretch p-2">
        <motion.div
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="glass-strong drag flex w-full items-center gap-2.5 rounded-[22px] py-2 pl-2 pr-2 text-white"
        >
          <Avatar name={name} src={c.photo ? `data:image/jpeg;base64,${c.photo}` : undefined} size={40} />
          <button className="no-drag min-w-0 flex-1 text-left" onClick={() => setSize(false)} title="Show the full call card">
            <div className="truncate text-[13px] font-semibold">{name}</div>
            <div className="flex items-center gap-1.5 text-[11px] text-mint">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-mint" />
              {c.state === 'dialing' ? 'Calling…' : c.since ? duration((Date.now() - c.since) / 1000) : 'On call'}
              {route === 'pc' ? ' · on this PC' : route === 'speaker' ? ' · phone speaker' : ''}
            </div>
          </button>
          <button title={muted ? 'Unmute' : 'Mute'} onClick={() => { setMuted(!muted); call('callMute', !muted) }} className={`no-drag grid h-9 w-9 place-items-center rounded-full ${muted ? 'bg-rose text-white' : 'bg-white/10 hover:bg-white/15'}`}>
            {muted ? <MicOff size={16} /> : <Mic size={16} />}
          </button>
          <button title="End call" onClick={() => call('callEnd')} className="no-drag grid h-9 w-9 place-items-center rounded-full bg-rose">
            <PhoneOff size={16} />
          </button>
          <button title="Expand" onClick={() => setSize(false)} className="no-drag grid h-9 w-7 place-items-center rounded-full text-white/60 hover:text-white">
            <Maximize2 size={14} />
          </button>
        </motion.div>
        <HangingPhone onPull={() => void setSize(false)} />
      </div>
    )
  }

  return (
    <div className="flex h-screen items-start justify-center p-4">
      <AnimatePresence>
        {c.state !== 'idle' && (
          <motion.div
            key="card"
            initial={{ opacity: 0, y: -40, scale: 0.9, filter: 'blur(10px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -30, scale: 0.92, filter: 'blur(8px)' }}
            transition={{ type: 'spring', stiffness: 320, damping: 28 }}
            className="glass-strong drag relative w-full overflow-hidden rounded-[30px] px-6 pb-7 pt-8 text-center text-white"
          >
            {live && (
              <button title="Minimise" onClick={() => setSize(true)} className="no-drag absolute right-3 top-3 z-10 grid h-8 w-8 place-items-center rounded-full bg-white/[0.06] text-white/60 hover:bg-white/[0.12] hover:text-white">
                <Minimize2 size={14} />
              </button>
            )}
            <div className="absolute -left-10 -top-16 h-48 w-48 rounded-full bg-[radial-gradient(circle,rgb(var(--c-mint)/0.25)_0%,transparent_70%)]" />
            <AnimatePresence>
              {waitingCall && (
                <motion.div key="waiting" initial={{ opacity: 0, y: -12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} className="no-drag relative mt-3 mb-4">
                  <div className="rounded-2xl bg-mint/10 p-3 text-left ring-1 ring-mint/30">
                    <div className="flex items-center gap-3">
                      <motion.div animate={isSilenced ? {} : { scale: [1, 1.08, 1] }} transition={{ duration: 1.2, repeat: Infinity }}>
                        <Avatar name={waitingCall.name || waitingCall.number || '?'} size={40} />
                      </motion.div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[10px] font-semibold uppercase tracking-[0.2em] text-mint">Call waiting</div>
                        <div className="truncate text-sm font-semibold">{waitingCall.name || waitingCall.number || 'Unknown'}</div>
                        <div className="truncate text-[11px] text-white/50">{isSilenced ? 'Silenced here · still ringing for them' : `Answer puts ${c.name || c.number || 'this call'} on hold`}</div>
                      </div>
                    </div>
                    <div className="mt-2.5 grid grid-cols-4 gap-1.5">
                      {[
                        { show: true, label: isSilenced ? 'Silenced' : 'Silence', I: BellOff, cls: isSilenced ? 'bg-white/5 text-white/35' : 'bg-white/10 hover:bg-white/15', on: () => setSilenced(ringKey), title: "Stop the beep here; it keeps ringing for them (not declined)" },
                        { show: !!waitingCall.number, label: 'Message', I: MessageSquare, cls: 'bg-white/10 hover:bg-white/15', on: () => setReplyTo(waitingCall.number || null), title: 'Decline and send a text' },
                        { show: true, label: 'Decline', I: PhoneOff, cls: 'bg-rose', on: () => call('callReject'), title: 'Decline' },
                        { show: true, label: 'Answer', I: Phone, cls: 'bg-mint text-ink-950', on: () => call('callAnswer'), title: 'Answer and hold the current call' }
                      ].map((b) => (
                        <button key={b.label} disabled={!b.show} title={b.title} onClick={b.on} className={`flex flex-col items-center gap-1 rounded-xl py-1.5 text-[10.5px] font-semibold disabled:opacity-25 ${b.cls}`}>
                          <b.I size={15} /> {b.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            <div className="absolute -bottom-16 -right-10 h-48 w-48 rounded-full bg-[radial-gradient(circle,rgb(var(--c-violet)/0.30)_0%,transparent_70%)]" />
            <div className="relative mx-auto grid h-32 w-32 place-items-center">
              {(c.state === 'ringing' || c.state === 'dialing') && [0, 1, 2].map((i) => <motion.span key={i} className="absolute inset-2 rounded-full border-2 border-mint/70" initial={{ scale: 0.8, opacity: 0.9 }} animate={{ scale: 1.6, opacity: 0 }} transition={{ duration: 1.8, repeat: Infinity, delay: i * 0.6 }} />)}
              <motion.div animate={c.state === 'ringing' ? { scale: [1, 1.05, 1] } : {}} transition={{ duration: 1.2, repeat: Infinity }}>
                <Avatar name={name} src={c.photo ? `data:image/jpeg;base64,${c.photo}` : undefined} size={96} />
              </motion.div>
            </div>
            <div className="relative mt-4 text-[11px] font-semibold uppercase tracking-[0.25em] text-mint">{c.state === 'ringing' ? (c.waiting ? 'Call waiting' : 'Incoming call') : c.state === 'dialing' ? 'Calling… ringing' : justAnswered ? 'Connected' : c.held ? 'On hold' : conference ? `${inCall.length} people` : 'On call'}</div>
            <div className="relative mt-1 truncate text-2xl font-bold">{name}</div>
            {conference ? (
              <div className="relative truncate text-sm text-white/55">{inCall.map((l) => l.name || l.number).join(' · ')}</div>
            ) : (
              c.name && c.number && <div className="relative text-sm text-white/55">{c.number}</div>
            )}
            {live && c.state !== 'dialing' && c.since && <div className="relative mt-1 text-sm tabular-nums text-white/70">{duration((Date.now() - c.since) / 1000)}</div>}
            {c.state === 'dialing' && <div className="relative mt-1 text-sm text-white/55">Waiting for them to pick up</div>}
            {c.state === 'ringing' && c.waiting && <div className="relative mt-2 text-xs text-white/60">Answering puts your current call on hold</div>}
            {live && conference && (
              <div className="no-drag relative mx-auto mt-4 w-full max-w-[310px] rounded-2xl bg-white/[0.05] p-2 text-left ring-1 ring-white/10">
                <div className="px-1.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-white/40">In this call · {inCall.length}</div>
                {inCall.map((l, i) => (
                  <div key={(l.number || '') + i} className="flex items-center gap-2.5 rounded-xl px-1.5 py-1.5">
                    <Avatar name={l.name || l.number || '?'} size={30} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold">{l.name || l.number || 'Caller'}</div>
                      {l.name && l.number && <div className="truncate text-[10.5px] text-white/45">{l.number}</div>}
                    </div>
                    {l.since && <span className="text-[10.5px] tabular-nums text-white/40">{duration((Date.now() - l.since) / 1000)}</span>}
                    <button
                      title={`End the call with ${l.name || l.number} (the others stay)`}
                      onClick={() => {
                        setHint('')
                        call('callControl', 'drop', l.number || l.name).then((r: any) => !r?.ok && setHint('Turn on Screen control on the phone (Settings → Screen control) to remove someone from here.'))
                      }}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-rose/15 text-rose hover:bg-rose hover:text-white"
                    >
                      <PhoneOff size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {live && !conference && others.length > 0 && (
              <div className="no-drag relative mx-auto mt-4 w-full max-w-[310px] space-y-1.5">
                {others.map((l, i) => (
                  <div key={(l.number || '') + i} className="flex items-center gap-2.5 rounded-2xl bg-white/[0.05] px-3 py-2 text-left ring-1 ring-white/10">
                    <Avatar name={l.name || l.number || '?'} size={30} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold">{l.name || l.number || 'Call'}</div>
                      <div className={`text-[10.5px] font-semibold ${l.status === 'held' ? 'text-amber' : 'text-mint'}`}>{l.status === 'held' ? 'On hold' : l.conference ? 'In the conference' : 'On call'}</div>
                    </div>
                    {l.status === 'held' && <button onClick={() => control('swap')} className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold hover:bg-white/15">Switch to</button>}
                  </div>
                ))}
              </div>
            )}
            {live && c.app && (
              <div className="relative mt-2 text-[11px] text-white/45">{c.app} call · hold, add call and merge are in {c.app} itself</div>
            )}
            {live && !c.app && (
              <div className="no-drag relative mx-auto mt-4 flex flex-wrap justify-center gap-2">
                {[
                  { a: 'hold' as const, I: c.held ? Play : Pause, label: c.held ? 'Resume' : 'Hold', show: !twoCalls },
                  { a: 'swap' as const, I: Repeat, label: 'Swap', show: twoCalls },
                  { a: 'merge' as const, I: Combine, label: 'Merge', show: twoCalls }
                ].filter((b) => b.show).map(({ a, I, label }) => (
                  <button key={a} onClick={() => control(a)} className="flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1.5 text-xs font-semibold text-white/80 ring-1 ring-white/10 hover:bg-white/[0.12]">
                    <I size={13} /> {label}
                  </button>
                ))}
                {!waitingCall && (
                  <button onClick={() => setAdding(!adding)} className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ring-1 ${adding ? 'bg-white text-ink-950 ring-white' : 'bg-white/[0.07] text-white/80 ring-white/10 hover:bg-white/[0.12]'}`}>
                    <UserPlus size={13} /> Add call
                  </button>
                )}
              </div>
            )}
            <AnimatePresence>{live && !c.app && adding && <AddCall onDone={() => setAdding(false)} />}</AnimatePresence>
            {hint && <div className="relative mt-2 text-[11px] text-amber">{hint}</div>}
            {live && controlOff && (
              <div className="no-drag relative mx-auto mt-3 flex max-w-[310px] items-center gap-2 rounded-2xl bg-amber/10 px-3 py-2 text-left text-[11.5px] text-amber ring-1 ring-amber/25">
                <span className="flex-1">Screen control is off on the phone, so the call can't move to this PC.</span>
                <button onClick={() => call('openPhoneSetting', 'accessibility')} className="shrink-0 rounded-full bg-amber px-2.5 py-1 text-[11px] font-semibold text-ink-950">Turn on</button>
              </div>
            )}
            {live && route === 'pc' && devs && (
              <div className="no-drag relative mx-auto mt-4 flex w-full max-w-[310px] flex-col gap-2">
                <DevicePicker kind="out" value={devs.out} options={devs.outputs} onPick={(v) => pick(v, devs.in)} open={menu === 'out'} onOpen={(o) => setMenu(o ? 'out' : (m) => (m === 'out' ? null : m))} />
                <DevicePicker kind="in" value={devs.in} options={devs.inputs} onPick={(v) => pick(devs.out, v)} open={menu === 'in'} onOpen={(o) => setMenu(o ? 'in' : (m) => (m === 'in' ? null : m))} />
                <NoisePicker />
                <MicTooHigh />
              </div>
            )}
            {live && (
              <div className="no-drag relative mx-auto mt-4 flex w-fit rounded-full bg-white/[0.06] p-1 ring-1 ring-white/10">
                {(['pc', 'phone', 'speaker'] as const).map((r) => (
                  <button
                    key={r}
                    onClick={() => {
                      if ((switching || route) === r) return
                      setSwitching(r) // highlight at once; the real route arrives when the phone has switched
                      call('setCallRoute', r)
                      setTimeout(() => setSwitching((x) => (x === r ? null : x)), 12000)
                    }}
                    className={`relative flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${(switching || route) === r ? 'text-ink-950' : 'text-white/60 hover:text-white'}`}
                  >
                    {(switching || route) === r && <motion.span layoutId="route" transition={{ type: 'spring', stiffness: 500, damping: 34 }} className={`absolute inset-0 rounded-full ${switching === r ? 'animate-pulse bg-mint/70' : 'bg-mint'}`} />}
                    <span className="relative flex items-center gap-1.5">{r === 'pc' ? <Laptop size={13} /> : r === 'phone' ? <Smartphone size={13} /> : <Volume2 size={13} />}{r === 'pc' ? 'This PC' : r === 'phone' ? 'Receiver' : 'Speaker'}</span>
                  </button>
                ))}
              </div>
            )}
            <AnimatePresence>{replyTo && <DeclineMessage onSend={(text) => { call('callReject'); call('smsSend', replyTo, text); setReplyTo(null) }} onClose={() => setReplyTo(null)} />}</AnimatePresence>
            <div className="no-drag relative mt-7 flex items-center justify-center gap-8">
              {live && (
                <div className="flex flex-col items-center gap-1.5">
                  <motion.button whileTap={{ scale: 0.88 }} title={muted ? 'Unmute' : 'Mute'} onClick={() => { setMuted(!muted); call('callMute', !muted) }} className={`grid h-14 w-14 place-items-center rounded-full transition-colors ${muted ? 'bg-rose text-white shadow-[0_0_24px_rgba(248,113,113,0.6)]' : 'bg-white/10 hover:bg-white/15'}`}>
                    {muted ? <MicOff size={22} /> : <Mic size={22} />}
                  </motion.button>
                  <span className={`text-[11px] font-semibold ${muted ? 'text-rose' : 'text-white/55'}`}>{muted ? 'Muted' : 'Mute'}</span>
                </div>
              )}
              <motion.button whileHover={{ scale: 1.08 }} whileTap={{ scale: 0.88 }} onClick={() => call(c.state === 'ringing' ? 'callReject' : 'callEnd')} className="grid h-16 w-16 place-items-center rounded-full bg-rose shadow-[0_10px_30px_-6px_rgba(248,113,113,0.9)]">
                <PhoneOff size={26} />
              </motion.button>
              {c.state === 'ringing' && (
                <div className="flex flex-col items-center gap-1.5">
                  <motion.button whileTap={{ scale: 0.88 }} title="Silence the ring on this PC (the call isn't declined)" onClick={() => setSilenced(ringKey)} className={`grid h-12 w-12 place-items-center rounded-full ${isSilenced ? 'bg-white/5 text-white/35' : 'bg-white/10 hover:bg-white/15'}`}>
                    <BellOff size={19} />
                  </motion.button>
                  <span className="text-[11px] font-semibold text-white/55">{isSilenced ? 'Silenced' : 'Silence'}</span>
                </div>
              )}
              {c.state === 'ringing' && !c.app && c.number && (
                <div className="flex flex-col items-center gap-1.5">
                  <motion.button whileTap={{ scale: 0.88 }} title="Decline with a message" onClick={() => setReplyTo(c.number || null)} className="grid h-12 w-12 place-items-center rounded-full bg-white/10 hover:bg-white/15">
                    <MessageSquare size={19} />
                  </motion.button>
                  <span className="text-[11px] font-semibold text-white/55">Message</span>
                </div>
              )}
              {c.state === 'ringing' && (
                <motion.button whileHover={{ scale: 1.08 }} whileTap={{ scale: 0.88 }} animate={{ rotate: [0, -14, 14, -14, 14, 0] }} transition={{ duration: 0.7, repeat: Infinity, repeatDelay: 0.8 }} title={c.waiting ? 'Answer and hold the current call' : 'Answer'} onClick={() => call('callAnswer')} className="grid h-16 w-16 place-items-center rounded-full bg-mint text-ink-950 shadow-[0_10px_30px_-6px_rgb(var(--c-mint)/0.9)]">
                  <Phone size={26} fill="currentColor" />
                </motion.button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// A phone handset hanging under the minimised call bar on a curly cord. It sways; grab it and
// it swings and springs back. Pull it down hard (far or fast) and the full call card comes back.
function HangingPhone({ onPull }: { onPull: () => void }) {
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const [gone, setGone] = useState(false)
  const AX = 46 // where the cord hangs from (under the avatar)
  const REST = 46 // handset top at rest, below the anchor
  // the cord: a curly line from the bar to the handset, stretching with it
  const cord = useTransform([x, y], ([dx, dy]: number[]) => {
    const ex = AX + dx
    const ey = REST + dy
    // A coiled phone cord: a spring (a helix seen from the side) wound around the line from the
    // bar to the handset, in whatever direction it's pulled. Same number of coils always, so it
    // stretches like a spring; the loops narrow a little as it stretches.
    const len = Math.hypot(ex - AX, ey) || 1
    const tx = (ex - AX) / len // along the cord
    const ty = ey / len
    const nx = -ty // across it
    const ny = tx
    const coils = 11
    const r = Math.max(2.6, 5.2 - Math.max(0, len - REST) / 60) // narrower when stretched
    const steps = coils * 12
    let d = `M ${AX} 0`
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const th = t * coils * Math.PI * 2
      const ease = Math.min(1, t * 8, (1 - t) * 8) // straight where it leaves the bar and joins the handset
      const across = Math.sin(th) * r * ease
      const along = (Math.cos(th) - 1) * r * 0.55 * ease
      const px = AX + (ex - AX) * t + nx * across + tx * along
      const py = ey * t + ny * across + ty * along
      d += ` L ${px.toFixed(1)} ${py.toFixed(1)}`
    }
    return d
  })
  return (
    <div className="no-drag relative h-[112px] w-full">
      <svg className="pointer-events-none absolute left-0 top-0 h-full w-full overflow-visible">
        <motion.path d={cord} fill="none" stroke="rgba(0,0,0,0.35)" strokeWidth={2.8} strokeLinejoin="round" strokeLinecap="round" transform="translate(1 1.5)" />
        <motion.path d={cord} fill="none" style={{ stroke: 'rgb(var(--c-cyan-soft) / 0.85)' }} strokeWidth={1.8} strokeLinejoin="round" strokeLinecap="round" />
      </svg>
      <motion.div
        drag
        dragSnapToOrigin
        dragElastic={0.6}
        dragConstraints={{ left: -30, right: 230, top: -30, bottom: 120 }}
        dragTransition={{ bounceStiffness: 260, bounceDamping: 9 }}
        style={{ x, y, left: AX - 19, top: REST - 6, transformOrigin: '50% 0%' }}
        animate={gone ? { y: -90, scale: 0.6, opacity: 0 } : { rotate: [-7, 7, -7] }}
        transition={gone ? { duration: 0.35 } : { duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
        whileDrag={{ scale: 1.12, rotate: 0 }}
        // while it's held, the window reaches further down so the handset never leaves it
        onDragStart={() => call('callCompact', true, true)}
        onDragEnd={(_, info) => {
          // a firm pull down: far or fast
          if (info.offset.y > 45 || info.velocity.y > 700) {
            setGone(true)
            setTimeout(onPull, 280)
          } else setTimeout(() => call('callCompact', true, false), 650) // after it springs back
        }}
        title="Pull down to open the call"
        className="absolute cursor-grab active:cursor-grabbing"
      >
        <svg width="40" height="52" viewBox="0 0 24 24" className="overflow-visible drop-shadow-[0_8px_14px_rgba(0,0,0,0.55)]" style={{ filter: 'drop-shadow(0 0 10px rgb(var(--c-cyan) / 0.45))' }}>
          <defs>
            <linearGradient id="hs" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" style={{ stopColor: 'rgb(var(--c-violet-soft))' }} />
              <stop offset="0.5" style={{ stopColor: 'rgb(var(--c-cyan))' }} />
              <stop offset="1" style={{ stopColor: 'rgb(var(--c-mint))' }} />
            </linearGradient>
            <linearGradient id="hs-gloss" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.75" />
              <stop offset="0.55" stopColor="#fff" stopOpacity="0" />
            </linearGradient>
            <clipPath id="hs-clip"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" /></clipPath>
          </defs>
          {/* a telephone handset, turned to hang straight down from its cord: glossy body, light on top, fine rim */}
          <g transform="rotate(-45 12 12)">
            <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" fill="url(#hs)" />
            <g clipPath="url(#hs-clip)">
              <rect x="0" y="0" width="24" height="11" fill="url(#hs-gloss)" transform="rotate(45 12 12)" />
            </g>
            <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" fill="none" stroke="rgba(11,16,32,0.55)" strokeWidth="0.55" />
            <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth="0.3" transform="translate(-0.25 -0.25)" />
          </g>
        </svg>
      </motion.div>
    </div>
  )
}

// Decline and text the caller: ready replies, or your own.
const QUICK_REPLIES = ["Can't talk now. I'll call you back.", "I'm on another call. I'll call you soon.", 'In a meeting. Please text me.', 'Driving right now. Will call later.']
function DeclineMessage({ onSend, onClose }: { onSend: (text: string) => void; onClose: () => void }) {
  const [own, setOwn] = useState('')
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 10 }} className="no-drag relative mx-auto mt-4 w-full max-w-[310px] rounded-2xl bg-white/[0.06] p-2 text-left ring-1 ring-white/10">
      <div className="flex items-center px-1.5 pb-1">
        <span className="flex-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-white/40">Decline and text</span>
        <button onClick={onClose} className="text-[11px] text-white/50 hover:text-white">Cancel</button>
      </div>
      {QUICK_REPLIES.map((q) => (
        <button key={q} onClick={() => onSend(q)} className="block w-full rounded-xl px-2.5 py-2 text-left text-[12.5px] text-white/85 hover:bg-white/[0.08]">{q}</button>
      ))}
      <div className="mt-1 flex items-center gap-2 rounded-xl bg-white/[0.06] px-2.5 py-1.5 ring-1 ring-white/10 focus-within:ring-cyan/50">
        <input value={own} onChange={(e) => setOwn(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && own.trim() && onSend(own.trim())} placeholder="Write your own…" className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-white/35" />
        <button disabled={!own.trim()} onClick={() => onSend(own.trim())} className="rounded-full bg-mint px-2.5 py-1 text-[11px] font-semibold text-ink-950 disabled:opacity-40">Send</button>
      </div>
    </motion.div>
  )
}

// "Add call": type a number or find a contact; the current call goes on hold while it rings.
function AddCall({ onDone }: { onDone: () => void }) {
  const [q, setQ] = useState('')
  const [all, setAll] = useState<{ name: string; number: string }[]>([])
  useEffect(() => {
    call<{ items: { name: string; number: string }[] }>('contacts', '').then((r) => setAll(r?.items || [])).catch(() => {})
  }, [])
  const needle = q.trim().toLowerCase()
  const digits = needle.replace(/[^\d]/g, '')
  const hits = needle ? all.filter((c) => c.name.toLowerCase().includes(needle) || (digits.length >= 2 && c.number.replace(/\D/g, '').includes(digits))).slice(0, 5) : []
  const dial = (n: string): void => {
    const num = n.replace(/[^\d+*#]/g, '')
    if (!num) return
    call('callDial', num)
    onDone()
  }
  return (
    <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="no-drag relative mx-auto mt-3 w-full max-w-[310px] overflow-hidden text-left">
      <div className="flex items-center gap-2 rounded-2xl bg-white/[0.07] px-3 py-2 ring-1 ring-white/10 focus-within:ring-cyan/50">
        <Search size={14} className="text-white/40" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') dial(hits[0] && !/^[\d+*# ]+$/.test(q) ? hits[0].number : q); if (e.key === 'Escape') onDone() }} placeholder="Name or number" className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-white/35" />
        {/^[\d+*# ]{3,}$/.test(q) && <button onClick={() => dial(q)} className="grid h-7 w-7 place-items-center rounded-full bg-mint text-ink-950"><Phone size={13} fill="currentColor" /></button>}
      </div>
      {hits.map((h) => (
        <button key={h.name + h.number} onClick={() => dial(h.number)} className="mt-1 flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 hover:bg-white/[0.06]">
          <Avatar name={h.name} size={28} />
          <span className="min-w-0 flex-1"><span className="block truncate text-[12.5px] font-semibold">{h.name}</span><span className="block truncate text-[10.5px] text-white/45">{h.number}</span></span>
          <Phone size={13} className="text-mint" />
        </button>
      ))}
      <div className="mt-1.5 text-center text-[10.5px] text-white/40">Your current call goes on hold while the new one rings</div>
    </motion.div>
  )
}

// A glass pill that opens an animated list of speakers / microphones.
function DevicePicker({ kind, value, options, onPick, open, onOpen }: { kind: 'out' | 'in'; value: string | null; options: { name: string; label: string }[]; onPick: (v: string | null) => void; open: boolean; onOpen: (o: boolean) => void }) {
  const setOpen = onOpen
  const box = useRef<HTMLDivElement>(null)
  // a click anywhere outside this menu closes it
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    const blur = (): void => setOpen(false)
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', esc)
    window.addEventListener('blur', blur)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', esc)
      window.removeEventListener('blur', blur)
    }
  }, [open])
  // real devices only (the PC says which one is in use); noise removal is applied by itself
  const all = options.length ? options : [{ name: '', label: kind === 'out' ? 'Speaker' : 'Microphone' }]
  const current = all.find((o) => o.name === (value || '')) || all[0]
  const iconFor = (label: string, name: string) => {
    if (/bluez|bluetooth|buds|airpods|headset|wh-|jbl|noise|realme|oneplus/i.test(name + label)) return Bluetooth
    if (/usb|headphone|head/i.test(name + label)) return Headphones
    return kind === 'out' ? Volume2 : Mic
  }
  const CurIcon = iconFor(current.label, current.name)
  return (
    <div ref={box} className="relative">
      <motion.button
        whileTap={{ scale: 0.98 }}
        onClick={() => setOpen(!open)}
        className={`flex w-full items-center gap-2.5 rounded-2xl px-3 py-2 text-left ring-1 transition-colors ${open ? 'bg-white/[0.12] ring-cyan/40' : 'bg-white/[0.06] ring-white/10 hover:bg-white/[0.09]'}`}
      >
        <span className={`grid h-7 w-7 shrink-0 place-items-center rounded-xl ${kind === 'out' ? 'bg-[linear-gradient(135deg,rgb(var(--c-violet)),rgb(var(--c-cyan)))]' : 'bg-[linear-gradient(135deg,rgb(var(--c-mint)),rgb(var(--c-cyan)))]'} text-ink-950`}>
          <CurIcon size={14} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[9.5px] font-semibold uppercase tracking-widest text-white/40">{kind === 'out' ? 'Speaker' : 'Microphone'}</span>
          <span className="block truncate text-[12.5px] font-medium text-white/90">{current.label}</span>
        </span>
        <motion.span animate={{ rotate: open ? 180 : 0 }} className="text-white/50">
          <ChevronDown size={15} />
        </motion.span>
      </motion.button>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -6, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.97 }}
            transition={{ type: 'spring', stiffness: 500, damping: 34 }}
            className="glass-strong absolute left-0 right-0 top-full z-30 mt-1.5 max-h-48 overflow-y-auto rounded-2xl p-1.5"
          >
            {all.map((o) => {
              const I = iconFor(o.label, o.name)
              const sel = o.name === current.name
              return (
                <button
                  key={o.name || 'none'}
                  onClick={() => {
                    onPick(o.name || null)
                    setOpen(false)
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[12.5px] transition-colors ${sel ? 'bg-white/[0.1] text-white' : 'text-white/75 hover:bg-white/[0.06] hover:text-white'}`}
                >
                  <I size={14} className={sel ? 'text-cyan-soft' : 'text-white/45'} />
                  <span className="min-w-0 flex-1 truncate">{o.label}</span>
                  {sel && <Check size={14} className="text-mint" />}
                </button>
              )
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// AI noise removal for this call: off or a strength, changed live (the filter restarts in a moment)
// the PC's mic is set so high it overloads: echo cancelling can't work, the caller hears
// themselves. Says so, with a button to lower it (never changed without asking).
function MicTooHigh() {
  const [lvl, setLvl] = useState<{ pct: number; clipping: boolean } | null>(null)
  useEffect(() => {
    let alive = true
    const check = (): void => void call<any>('callMicLevel').then((x) => alive && setLvl(x))
    check()
    const t = setInterval(check, 8000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])
  if (!lvl?.clipping) return null
  return (
    <div className="flex items-center gap-2 rounded-2xl bg-amber/10 px-3 py-2 text-left text-[11.5px] text-amber ring-1 ring-amber/25">
      <span className="flex-1">Your mic is set too high ({lvl.pct}%). It overloads, so they may hear an echo of their own voice.</span>
      <button
        onClick={async () => {
          await call('lowerCallMic')
          setLvl(await call<any>('callMicLevel'))
        }}
        className="shrink-0 rounded-full bg-amber px-2.5 py-1 text-[11px] font-semibold text-ink-950"
      >
        Lower it
      </button>
    </div>
  )
}

function NoisePicker() {
  const [st, setSt] = useState<{ on: boolean; vad: number } | null>(null)
  useEffect(() => {
    const apply = (x: any): void => setSt({ on: x?.callNoiseAi !== false, vad: Number(x?.callNoiseVad ?? 35) })
    call<any>('settings').then(apply)
    return dc.on('settings', apply)
  }, [])
  if (!st) return null
  const opts = [
    { id: 'off', label: 'Off' },
    { id: '20', label: 'Light' },
    { id: '35', label: 'Normal' },
    { id: '60', label: 'Strong' }
  ]
  const cur = !st.on ? 'off' : String(st.vad)
  const pick = async (id: string): Promise<void> => {
    if (id === 'off') return void call('setSetting', 'callNoiseAi', false)
    if (!st.on) await call('setSetting', 'callNoiseAi', true)
    await call('setSetting', 'callNoiseVad', Number(id))
  }
  return (
    <div className="flex items-center gap-2 rounded-2xl bg-white/[0.05] px-3 py-2 ring-1 ring-white/10">
      <span className="flex-1 text-left">
        <span className="block text-[9.5px] font-semibold uppercase tracking-widest text-white/40">Noise removal</span>
      </span>
      <div className="flex rounded-full bg-black/20 p-0.5">
        {opts.map((o) => (
          <button key={o.id} onClick={() => pick(o.id)} className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold transition-colors ${cur === o.id ? 'bg-white text-ink-950' : 'text-white/60 hover:text-white'}`}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  )
}
