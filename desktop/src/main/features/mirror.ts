// Screen mirror: H.264 from the phone's hardware encoder, decoded in the renderer by WebCodecs.
// Mouse and keys go back and the phone's accessibility service turns them into touches.
import { Channel } from '@shared/protocol'
import type { Ctx } from '../context'

export function mirror(ctx: Ctx, video: (header: any, payload: Buffer) => void): void {
  let active = false
  // the last state, for a Screen page opened while sharing is already running
  let last: any = { state: 'off' }
  const emit = (st: any): void => {
    last = st
    ctx.emit('mirror', st)
  }
  // Sharing keeps running when the Screen page is closed (Android asks "Start now?" again for every
  // new session), and stops 10 minutes after nobody is looking at it
  let idle: NodeJS.Timeout | null = null
  const viewing = (on: boolean): void => {
    if (idle) clearTimeout(idle)
    idle = null
    if (!on && active) idle = setTimeout(() => active && ctx.hub.send('mirror.stop'), 10 * 60 * 1000)
  }
  ctx.hub.on('binary', (channel, header, payload) => {
    if (channel === Channel.Video && active) video(header, payload)
  })
  ctx.hub.on('message', (type, data) => {
    if (type === 'mirror.started') {
      active = true
      emit({ state: 'on', ...data })
    } else if (type === 'mirror.stopped' || type === 'mirror.denied') {
      active = false
      emit({ state: type === 'mirror.denied' ? 'denied' : 'off', ...data })
    } else if (type === 'mirror.control') {
      ctx.emit('mirror.control', !!data?.control)
    } else if (type === 'mirror.error') {
      active = false
      emit({ state: 'error', ...data })
    }
  })
  ctx.hub.on('disconnected', () => {
    active = false
    viewing(true)
    emit({ state: 'off' })
  })
  ctx.handle('mirrorActive', () => active)
  ctx.handle('mirrorState', () => last)
  ctx.handle('mirrorViewing', (on: boolean) => viewing(on))
  ctx.handle('mirrorStart', (o: { maxSize?: number; bitrate?: number; fps?: number }) => {
    emit({ state: 'starting' })
    ctx.hub.send('mirror.start', { maxSize: o?.maxSize ?? 1600, bitrate: o?.bitrate ?? 8_000_000, fps: o?.fps ?? 60 })
  })
  ctx.handle('mirrorStop', () => ctx.hub.send('mirror.stop'))
  ctx.handle('openPhoneSetting', (which: string) => ctx.hub.send('open.setting', { which }))
  ctx.handle('mirrorKeyframe', () => ctx.hub.send('mirror.keyframe'))
  ctx.handle('inputTouch', (e: { action: string; x: number; y: number }) => ctx.hub.send('input.touch', e))
  ctx.handle('inputScroll', (e: { x: number; y: number; dy: number }) => ctx.hub.send('input.scroll', e))
  ctx.handle('inputKey', (action: string) => ctx.hub.send('input.key', { action }))
  ctx.handle('inputText', (text: string) => ctx.hub.send('input.text', { text }))
}
