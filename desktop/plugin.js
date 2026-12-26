import { CHAT_OVERLAY_AREA, ToggleRow, atom, host, useChatOverlay, useValue } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx } from 'react/jsx-runtime'

const id = 'audio-visualizer'
const scope = "Works only in chats with Hermes' original default profile, even if you've set another agent as your default."
const issues = {
  permission: 'Allow system audio recording for Hermes in macOS System Settings, then toggle Audio visualizer back on.',
  compiler: 'Install the Xcode Command Line Tools to build the local audio helper, then try again.',
  unsupported: 'Audio visualizer requires a local Mac running macOS 14.2 or later.',
  connection: 'Waiting for the local Desktop audio connection.',
  device: 'Couldn’t connect to the audio output. Check the selected device.',
  format: 'Audio visualizer needs a floating-point PCM output. Check the audio device format.',
  start: 'Couldn’t start the visualizer. Check System Audio Recording permission and your output device.'
}

// One producer per Desktop window. Never keep capture alive for a hidden chat.
function createFeed(ctx, status) {
  const listeners = new Set()
  // A reconnect can emit ready (and even a frame) before the helper exits
  // again. Show each distinct warning once while this feed is subscribed.
  const warned = new Set()
  let disconnect, stale, deadline, sequence = 0
  const publish = (frame, ready = true) => listeners.forEach(listener => listener(frame, ready))
  function stop() {
    warned.clear()
    sequence++
    clearTimeout(stale)
    clearTimeout(deadline)
    disconnect?.()
    disconnect = undefined
    publish(null, false)
  }
  function start() {
    const generation = ++sequence
    // Hermes owns socket reconnection and switches routes with the active
    // profile. A silent tap and a missing route both leave the preference alone.
    const warn = code => {
      const message = issues[code] || issues.start
      if (!warned.has(message)) {
        warned.add(message)
        host.notify({ kind: 'warning', message })
      }
      status.set(message)
    }
    deadline = setTimeout(() => {
      if (sequence === generation) status.set(issues.connection)
    }, 90000)
    try {
      disconnect = ctx.socket('/spectrum', packet => {
        if (sequence !== generation) return
        if (packet?.error) {
          clearTimeout(deadline)
          clearTimeout(stale)
          publish(null, false)
          warn(packet.error)
          // Explicit errors end the helper. Avoid repeated permission prompts.
          if (['permission', 'compiler', 'unsupported'].includes(packet.error)) {
            disconnect?.()
            disconnect = undefined
          }
          return
        }
        if (packet?.ready === true) {
          clearTimeout(deadline)
          status.set(null)
          publish(null)
          return
        }
        const levels = packet?.levels
        if (!Array.isArray(levels) || levels.length !== 24 ||
            !levels.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return
        clearTimeout(deadline)
        clearTimeout(stale)
        if (status.get()) status.set(null)
        publish(levels)
        stale = setTimeout(() => publish(null), 250)
      })
    } catch {
      clearTimeout(deadline)
      warn('connection')
      deadline = setTimeout(() => { if (sequence === generation) start() }, 15000)
    }
  }
  ctx.onDispose(() => { stop(); listeners.clear() })
  return listener => {
    listeners.add(listener)
    if (listeners.size === 1) start()
    return () => {
      listeners.delete(listener)
      if (!listeners.size) stop()
    }
  }
}

// Timeline events can have role=user too. Older gateways left some
// machine-generated notices untyped.
function userTurn(row) {
  if (row.role !== 'user') return false
  if (row.display_kind) return ['skill_invocation', 'steer'].includes(row.display_kind)
  const text = typeof row.text === 'string' ? row.text.trimStart() : ''
  return text.length > 0 && !/^(?:\[(?:System:|CONTEXT|PRIOR CONTEXT|IMPORTANT: (?:Background|Shell hook wake)|ASYNC DELEGATION|Background process \S+ heartbeat #|Your active task list|Planning state preserved)|Cronjob Response:)/.test(text)
}

function useTurns(sessionId, busy) {
  const [result, update] = useState(null)
  useEffect(() => {
    if (!sessionId) { update(null); return }
    let live = true, retry
    // Count only. No message content is retained or sent to the analyzer.
    async function refresh(delay) {
      try {
        const history = await host.request('session.history', { session_id: sessionId })
        if (!live) return
        const count = history.messages.reduce((n, row) => n + Number(userTurn(row)), 0)
        update({ sessionId, count })
      } catch {
        if (live) retry = setTimeout(() => refresh(Math.min(delay * 2, 30000)), delay)
      }
    }
    refresh(1200)
    return () => { live = false; clearTimeout(retry) }
  }, [sessionId, busy])
  return result?.sessionId === sessionId ? result.count : 0
}

function strength(levels, index, count) {
  if (!levels) return 0
  const first = Math.floor(24 * index / count)
  const end = Math.ceil(24 * (index + 1) / count)
  let peak = 0
  for (let b = first; b < end; b++) peak = Math.max(peak, levels[b])
  return peak
}

function Rail({ chat, count, subscribe }) {
  const root = useRef(null)
  const last = useRef(null)
  const refresh = useRef(null)
  const [moving, setMoving] = useState(false)
  const [ready, setReady] = useState(false)
  const available = Math.min(640, chat.height * .7, chat.composer.top - 16)
  const visible = moving && ready ? Math.min(count, Math.floor(available / 10)) : 0
  const height = visible * 10
  const top = Math.round((chat.composer.top - height) / 2)
  const left = chat.width >= 640 ? 16 : 4
  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)')
    const refresh = () => setMoving(!media.matches && !document.hidden)
    refresh()
    media.addEventListener('change', refresh)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      media.removeEventListener('change', refresh)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])
  useEffect(() => {
    if (!moving) { last.current = null; setReady(false); return }
    return subscribe((levels, available) => {
      setReady(available)
      last.current = levels
      refresh.current?.()
    })
  }, [moving, subscribe])
  useEffect(() => {
    if (!visible) return
    const nodes = root.current.children
    let hover = -1
    function paint() {
      for (let j = 0; j < nodes.length; j++) {
        const distance = hover < 0 ? Infinity : Math.abs(hover - j)
        const active = hover < 0 && j === nodes.length - 1 && !chat.scrolledUp
        const progress = [1, .7, .4, .2][distance] ?? strength(last.current, j, nodes.length)
        const style = nodes[j].style
        style.transform = 'scaleX(' + ((6 + 20 * progress) / 26) + ')'
        style.color = active || distance === 0 ? 'var(--ui-text-primary, currentColor)' : 'var(--ui-text-secondary, currentColor)'
        style.opacity = distance === 0 ? '1' : active ? '.6' : '.4'
      }
    }
    refresh.current = paint
    paint()
    const unlisten = chat.onActivity(event => {
      const next = event.type === 'pointer' && event.x >= left && event.x < left + 36 &&
        event.y >= top && event.y < top + height ? Math.floor((event.y - top) / 10) : -1
      if (next !== hover) { hover = next; paint() }
    })
    return () => { refresh.current = null; unlisten() }
  }, [moving, chat.onActivity, chat.scrolledUp, count, height, top, left, subscribe, visible])
  return jsx('div', {
    ref: root, 'aria-hidden': true,
    style: { position: 'absolute', pointerEvents: 'none', left, top, height, width: 36,
      display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4, overflow: 'hidden',
      boxSizing: 'border-box', maskImage: count > visible ? 'linear-gradient(transparent, black 40px)' : undefined },
    children: Array.from({length: visible}, (_, index) => jsx('span', {
      style: { display: 'block', flex: '0 0 2px', width: 26, backgroundColor: 'currentColor',
        transformOrigin: 'left center', transform: 'scaleX(.230769)', opacity: .4,
        transition: moving ? 'color 80ms ease-out, opacity 80ms ease-out' : 'none' }
    }, index))
  })
}

function Overlay({ enabled, subscribe }) {
  const chat = useChatOverlay(0)
  const on = useValue(enabled)
  // The socket follows focus, not the window's gateway profile. Require
  // the owner and runtime id to agree before reading history or subscribing.
  const owner = useValue(host.state.focusedSessionOwner)
  const focused = useValue(host.state.focusedSessionId)
  const connection = useValue(host.state.connectionId)
  const local = connection === 'local' && owner?.connectionId === 'local'
  const supported = local && owner.profile === 'default' &&
    chat.focused && focused === chat.sessionId
  const session = on && supported && !chat.landing && chat.composer.top >= 64 ? chat.sessionId : null
  const count = useTurns(session, chat.busy)
  return session && count >= 4 ? jsx(Rail, { chat, count, subscribe }, session) : null
}

export default {
  id, name: 'Audio Visualizer',
  register(ctx) {
    const enabled = atom(ctx.storage.get('enabled', false) === true)
    const status = atom(null)
    const subscribe = createFeed(ctx, status)
    ctx.registerSettingsPage({
      id: 'settings', title: 'Audio Visualizer', icon: 'pulse',
      render: function Settings() {
        const issue = useValue(status)
        return jsx(ToggleRow, {
          label: 'Audio visualizer', checked: useValue(enabled),
          description: scope + ' ' + (issue || 'Open a local chat with at least four user messages. The bars stay hidden in remote chats and when Reduce Motion is on. Audio stays on this Mac.'),
          onChange: on => { status.set(null); ctx.storage.set('enabled', on); enabled.set(on) }
        })
      }
    })
    ctx.register({ id: 'rail', area: CHAT_OVERLAY_AREA, render: () => jsx(Overlay, { enabled, subscribe }) })
  }
}
