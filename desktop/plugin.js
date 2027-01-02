import { CHAT_OVERLAY_AREA, ToggleRow, atom, host, useChatOverlay, usePortalShell, useTheme, useValue } from '@hermes/plugin-sdk'
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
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

function localProfile(connection, owner) {
  return connection === 'local' && owner?.connectionId === 'local' && owner.profile === 'default'
}

function useTurns(sessionId, runtimeId, busy, counts) {
  const [result, update] = useState(null)
  const refresh = useRef(null)
  useEffect(() => {
    if (!sessionId) { update(null); return }
    let live = true, running = false, pending = false, timer
    let { count = 0, cursor } = counts.get(sessionId) || {}
    const current = () => live && host.state.focusedStoredSessionId.get() === sessionId &&
      host.state.focusedSessionId.get() === runtimeId &&
      localProfile(host.state.connectionId.get(), host.state.focusedSessionOwner.get())

    // Keep one page in flight. The last completed count stays visible even
    // when a reset makes us walk the whole display transcript again.
    async function read(delay = 1200) {
      if (!current() || document.hidden) return
      if (running) { pending = true; return }
      running = true
      clearTimeout(timer)
      try {
        while (current() && !document.hidden) {
          const page = await host.request('session.transcript', {
            session_id: sessionId, order: 'oldest', limit: 500, ...(cursor ? { cursor } : {})
          })
          if (!current()) return
          if (!Array.isArray(page.rows) || !page.next_cursor) throw Error('Incomplete transcript page')
          if (page.reset) count = 0
          for (const row of page.rows) if (userTurn(row)) count++
          cursor = page.next_cursor
          if (!page.rows.length) {
            if (count !== counts.get(sessionId)?.count) update({ sessionId, count })
            counts.set(sessionId, { count, cursor })
            // Catch changes from other windows and compactions without a busy edge.
            timer = setTimeout(read, pending ? 0 : 8000)
            break
          }
        }
      } catch {
        if (current()) timer = setTimeout(() => read(Math.min(delay * 2, 30000)), delay)
      } finally {
        running = pending = false
      }
    }
    const request = () => read()
    refresh.current = request
    document.addEventListener('visibilitychange', request)
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', request)
      refresh.current = null
    }
  }, [sessionId, runtimeId, counts])
  useEffect(() => {
    // Desktop marks the turn busy just before the question becomes durable.
    // Give the write time to land. A fast completion refreshes immediately.
    if (!busy) { refresh.current?.(); return }
    const timer = setTimeout(() => refresh.current?.(), 200)
    return () => clearTimeout(timer)
  }, [sessionId, runtimeId, busy])
  return result?.sessionId === sessionId ? result.count : counts.get(sessionId)?.count ?? 0
}

function strength(levels, index, count) {
  if (!levels) return 0
  const first = Math.floor(24 * index / count)
  const end = Math.ceil(24 * (index + 1) / count)
  let peak = 0
  for (let b = first; b < end; b++) peak = Math.max(peak, levels[b])
  return peak
}

// Only explicit overrides are saved. Defaults follow the active Desktop theme.
const palettes = {
  Classic: [
    ['Bars', '#aaaaaa', '#52525c', 'var(--ui-text-secondary, currentColor)'],
    ['Highlight', '#eeeeee', '#171717', 'var(--ui-text-primary, currentColor)']
  ],
  Pearl: [['Bars', '#d6e8ff', '#2b4a6d']],
  Peak: [['Start', '#824bfd', '#5630c9'], ['End', '#a676ff', '#8850ee'], ['Dots', '#eadbff', '#421592']],
  Ember: [['Bars', '#ff873e', '#c54a09'], ['Highs', '#ffcd74', '#e1640a']],
  Prism: [['Low', '#ff5e8e', '#d62467'], ['Mid', '#9b6dff', '#6d36e6'], ['High', '#38d9ff', '#0284c7']],
  Thermal: [['Cool', '#4458e8', '#3730a3'], ['Warm', '#f4513e', '#dc2626'], ['Hot', '#ffe066', '#d97706']],
  VFD: [['Bars', '#39f3c6', '#0d9488'], ['Peak', '#ff4d6d', '#e11d48']],
  Beads: [['Dots', '#c8d3e6', '#64748b'], ['Lead', '#ff5c28', '#ea4c1d']]
}
const styles = Object.keys(palettes)
const eased = { Pearl: [.68, .29], Prism: [.62, .34], Thermal: [.78, .21], Beads: [.74, .35] }
const hex = /^#[0-9a-f]{6}$/i
const primary = 'var(--ui-text-primary, currentColor)'
const secondary = 'var(--ui-text-secondary, currentColor)'
const stroke = 'var(--ui-stroke-secondary, #8885)'

function rgb(value) {
  const n = parseInt(value.slice(1), 16)
  return [n >> 16 & 255, n >> 8 & 255, n & 255]
}

function mix(a, b, t) {
  const c = Math.max(0, Math.min(1, t))
  const [r1, g1, b1] = rgb(a), [r2, g2, b2] = rgb(b)
  return 'rgb(' + Math.round(r1 + (r2 - r1) * c) + ', ' + Math.round(g1 + (g2 - g1) * c) + ', ' + Math.round(b1 + (b2 - b1) * c) + ')'
}

function mix3(a, b, c, t) {
  const u = Math.max(0, Math.min(1, t))
  return u <= .5 ? mix(a, b, u * 2) : mix(b, c, (u - .5) * 2)
}

function readAppearance(saved) {
  const colors = {}
  for (const style of styles) {
    colors[style] = {}
    // Read pre-release Current overrides, but only save Classic from now on.
    const overrides = saved?.colors?.[style] ?? (style === 'Classic' ? saved?.colors?.Current : null)
    for (const [name] of palettes[style]) {
      const value = overrides?.[name]
      if (typeof value === 'string' && hex.test(value)) colors[style][name] = value
    }
  }
  return { style: styles.includes(saved?.style) ? saved.style : 'Classic', colors }
}

function palette(style, overrides, light) {
  return palettes[style].map(([name, dark, day, theme]) => overrides[name] ?? theme ?? (light ? day : dark))
}

// Anchor the fill, peak dot and first LED at the right. Update existing nodes
// on audio packets, without re-rendering React or resubscribing the feed.
function marker(style, colors, key, sample, total, light) {
  const [base, end, dot] = colors
  // Lock the row height even when a 4 px LED extends into the surrounding gap.
  const box = { display: 'flex', flexDirection: 'row-reverse', alignItems: 'center', position: 'relative', flex: '0 0 2px', minHeight: 0, width: 26 }
  let children
  if (style === 'Classic') {
    Object.assign(box, { backgroundColor: 'currentColor', transformOrigin: 'right center',
      transform: 'scaleX(.230769)', opacity: .4, transition: 'color 80ms ease-out, opacity 80ms ease-out' })
  } else if (style === 'Pearl') {
    children = jsx('i', { style: { height: 3, borderRadius: 4, background: base } })
  } else if (style === 'Peak') {
    children = [
      jsx('i', { style: { height: 2, background: 'linear-gradient(270deg,' + base + ',' + end + ')', borderRadius: 2 } }, 'fill'),
      jsx('i', { style: { position: 'absolute', width: 3, height: 3, borderRadius: '50%',
        background: dot, boxShadow: '0 0 3.5px ' + dot + '99' } }, 'dot')
    ]
  } else if (style === 'Ember') {
    box.gap = 1
    children = Array.from({ length: 8 }, (_, n) => jsx('i', {
      style: { width: 2.375, height: 4, borderRadius: .45, background: n < 6 ? base : end }
    }, n))
  } else if (style === 'Prism') {
    const rowColor = mix3(base, end, dot, total > 1 ? key / (total - 1) : .5)
    children = jsx('i', { style: { height: 2.5, borderRadius: 4, background: rowColor,
      boxShadow: light ? 'none' : '0 0 4px ' + rowColor.replace('rgb(', 'rgba(').replace(')', ', .45)') } })
  } else if (style === 'Thermal') {
    children = jsx('i', { style: { height: 2.5, borderRadius: '2px .75px .75px 2px', background: base } })
  } else if (style === 'VFD') {
    box.gap = 1.1
    children = Array.from({ length: 10 }, (_, n) => jsx('i', {
      style: { width: 1.5, height: 3.5, borderRadius: .4, background: n < 7 ? base : end }
    }, n))
  } else {
    box.gap = 1.2
    children = Array.from({ length: 7 }, (_, n) => jsx('i', {
      style: { width: 2.6, height: 2.6, borderRadius: '50%', background: base, transformOrigin: 'center' }
    }, n))
  }
  return jsx('span', { style: box, children, ref: sample == null ? undefined : node => {
    if (node) paintMarker(node, style, colors, sample, Math.min(1, sample + .22), false, light)
  } }, style + key)
}

function paintMarker(node, style, colors, value, peak, active, light) {
  const box = node.style
  if (style === 'Classic') {
    box.transform = 'scaleX(' + ((6 + 20 * value) / 26) + ')'
    box.color = active ? colors[1] : colors[0]
    box.opacity = active ? '.6' : '.4'
    return
  }
  const parts = node.children
  if (style === 'Pearl') {
    parts[0].style.width = 6 + 20 * value + 'px'
    box.opacity = Math.min(1, (active ? .61 : .32) + value * .75)
  } else if (style === 'Peak') {
    parts[0].style.width = 4 + 17.5 * value + 'px'
    parts[0].style.opacity = Math.min(1, (active ? .8 : .42) + value * .98)
    parts[1].style.right = 5.5 + 17.5 * peak + 'px'
    parts[1].style.opacity = active ? 1 : Math.min(1, .26 + peak * 1.7)
  } else if (style === 'Ember') {
    const lit = 2 + Math.round(6 * value)
    for (let n = 0; n < 8; n++) {
      parts[n].style.opacity = n < lit ? Math.min(1, (active ? .73 : .38) + value * .9 + n * .045) : .075
    }
  } else if (style === 'Prism') {
    parts[0].style.width = 5 + 21 * value + 'px'
    box.opacity = Math.min(1, (active ? .72 : .38) + value * .72)
  } else if (style === 'Thermal') {
    const [cool, warm, hot] = colors
    const tip = mix3(cool, warm, hot, value)
    parts[0].style.width = 5 + 21 * value + 'px'
    parts[0].style.background = value > .04 ? 'linear-gradient(270deg,' + cool + ',' + tip + ')' : cool
    parts[0].style.boxShadow = !light && value > .55
      ? '0 0 5px ' + tip.replace('rgb(', 'rgba(').replace(')', ',' + ((value - .55) / .45 * .55).toFixed(2) + ')')
      : 'none'
    box.opacity = Math.min(1, (active ? .78 : .44) + value * .65)
  } else if (style === 'VFD') {
    const [bars, peakCol] = colors
    const lit = 2 + Math.round(8 * value)
    const peakIdx = peak > .06 ? Math.min(9, 1 + Math.round(8 * peak)) : -1
    const unlit = light ? .11 : .09
    for (let n = 0; n < 10; n++) {
      const seg = parts[n].style
      const col = n < 7 ? bars : peakCol
      if (n < lit) {
        seg.opacity = Math.min(1, (active ? .85 : .56) + value * .45 + n * .03)
        seg.boxShadow = light ? 'none' : '0 0 3.5px ' + col + '88'
      } else if (n === peakIdx) {
        seg.opacity = .92
        seg.boxShadow = light ? 'none' : '0 0 4.5px ' + col + 'bb'
      } else {
        seg.opacity = unlit
        seg.boxShadow = 'none'
      }
    }
  } else {
    const [dots, lead] = colors
    const exact = 1.4 + 5.6 * value
    const full = Math.floor(exact)
    const frac = exact - full
    const leadIdx = Math.min(6, Math.max(0, Math.round(exact) - 1))
    for (let n = 0; n < 7; n++) {
      const dot = parts[n].style
      const isLead = n === leadIdx && (value > .06 || active)
      if (n < full) {
        dot.background = isLead ? lead : dots
        dot.opacity = isLead ? 1 : Math.min(.92, (active ? .68 : .45) + value * .48)
        dot.transform = isLead ? 'scale(1.18)' : 'scale(1)'
      } else if (n === full && frac > .08) {
        dot.background = isLead ? lead : dots
        dot.opacity = Math.min(1, .14 + frac * (isLead ? .86 : .65))
        dot.transform = 'scale(' + (isLead ? .88 + frac * .3 : .82 + frac * .18).toFixed(2) + ')'
      } else {
        dot.background = dots
        dot.opacity = light ? .12 : .1
        dot.transform = 'scale(.82)'
      }
    }
  }
}

const pitch = .4375 // rem, matching the Desktop timeline

function Rail({ chat, count, subscribe, appearance }) {
  const { style, colors } = useValue(appearance)
  const { renderedMode } = useTheme()
  const light = renderedMode === 'light'
  const tones = palette(style, colors[style], light)
  const root = useRef(null)
  const motion = useRef(null)
  const last = useRef(null)
  const refresh = useRef(null)
  const [moving, setMoving] = useState(false)
  const [ready, setReady] = useState(false)
  const portal = usePortalShell()
  const [capacity, setCapacity] = useState(0)
  const visible = moving && ready ? Math.min(count, capacity) : 0
  // Measure only our own 3rem box. Its width also tracks root text scaling.
  // Allocate just the visible bands, even for a many-thousand-turn chat.
  useLayoutEffect(() => {
    const element = root.current
    const measure = () => {
      const { width, height } = element.getBoundingClientRect()
      setCapacity(width ? Math.round(height / (width / 3 * pitch)) : 0)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [count])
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
  useLayoutEffect(() => {
    if (!visible) { motion.current = null; return }
    const nodes = root.current.children
    // A layout or theme change is not an audio frame. Reuse each band's
    // envelope and hold time, even when a resize changes the row count.
    const previous = motion.current?.style === style ? motion.current.rows : null
    const rows = previous?.length === visible ? previous : Array.from({ length: visible }, (_, j) => {
      const prior = previous?.[Math.floor((j + .5) * previous.length / visible)]
      return prior ? { ...prior } : { value: 0, peak: 0, age: 0 }
    })
    motion.current = { style, rows }
    function paint(advance = false) {
      const raw = Array.from({ length: visible }, (_, j) => strength(last.current, j, visible))
      for (let j = 0; j < visible; j++) {
        const row = rows[j]
        let level = raw[j]
        if (style === 'Prism' && last.current && visible > 2) {
          level = .2 * (raw[j - 1] ?? level) + .6 * level + .2 * (raw[j + 1] ?? level)
        }
        const curve = eased[style]
        if (curve && last.current) {
          if (advance) row.value += (level - row.value) * (level > row.value ? curve[0] : curve[1])
        } else {
          row.value = level
        }
        if (style === 'Peak' && advance) {
          if (!last.current || level >= row.peak) {
            row.peak = level
            row.age = 0
          } else if (++row.age > 3) {
            row.peak = Math.max(level, row.peak - (row.age - 3) * .032)
          }
        } else if (style === 'VFD' && advance) {
          if (!last.current || level >= row.peak) {
            row.peak = level
            row.age = 0
          } else if (++row.age > 5 && row.age % 2 === 0) {
            row.peak = Math.max(level, row.peak - .125)
          }
        }
        const active = j === visible - 1 && !chat.scrolledUp
        paintMarker(nodes[j], style, tones, row.value, row.peak, active, light)
      }
    }
    refresh.current = () => paint(true)
    paint(!previous)
    return () => { refresh.current = null }
  }, [chat.scrolledUp, visible, style, colors, renderedMode])
  // Hermes owns hit testing, hover, the active tick, and internal scrolling.
  // Clip from the top, keeping the bottom row aligned at the end of a chat.
  return jsx('div', {
    ref: root, 'aria-hidden': true, 'data-audio-visualizer': '',
    style: { position: 'absolute', pointerEvents: 'none', right: portal ? '.375rem' : 0,
      top: '50%', transform: 'translateY(-50%)', width: '3rem', height: 'min(' + count * pitch + 'rem, 50%)',
      display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'flex-end',
      gap: 'calc(' + pitch + 'rem - 2px)', paddingBottom: 'calc(' + pitch / 2 + 'rem - 1px)',
      paddingRight: '.375rem', overflow: 'hidden', boxSizing: 'border-box' },
    children: Array.from({length: visible}, (_, index) => marker(style, tones, index, null, visible, light))
  })
}

function Overlay({ enabled, subscribe, appearance, counts }) {
  const chat = useChatOverlay(0)
  const on = useValue(enabled)
  // The socket follows focus, not the window's gateway profile. Require
  // the owner and runtime id to agree before reading history or subscribing.
  const owner = useValue(host.state.focusedSessionOwner)
  const focused = useValue(host.state.focusedSessionId)
  const connection = useValue(host.state.connectionId)
  const stored = useValue(host.state.focusedStoredSessionId)
  const supported = localProfile(connection, owner) && chat.focused && focused && focused === chat.sessionId
  const session = on && supported && !chat.landing && chat.composer.top >= 64 ? stored : null
  const count = useTurns(session, focused, chat.busy, counts)
  return session && count > 0 ? jsx(Rail, { chat, count, subscribe, appearance }, session) : null
}

function ColorField({ name, color, fallback, onChange }) {
  const [draft, edit] = useState(null)
  const value = draft ?? (hex.test(color) ? color : '')
  const invalid = draft !== null && !hex.test(draft)
  function commit() {
    if (draft && !invalid) onChange(draft.toLowerCase())
    edit(null)
  }
  return h('div', { style: { display: 'grid', gap: 6, fontSize: 13, color: secondary } },
    name,
    h('span', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: 6, borderRadius: 8,
      border: '1px solid ' + (invalid ? 'currentColor' : stroke) } },
      h('span', { style: { width: 26, height: 26, borderRadius: 6, border: '1px solid ' + stroke, background: color } },
        h('input', { type: 'color', 'aria-label': name + ' color', value: hex.test(color) ? color : fallback,
          style: { width: '100%', height: '100%', cursor: 'pointer', opacity: 0 },
          onFocus: e => { e.target.parentElement.style.outline = '2px solid currentColor' },
          onBlur: e => { e.target.parentElement.style.outline = '' },
          onChange: event => { edit(null); onChange(event.target.value) } })),
      h('input', { type: 'text', 'aria-label': name + ' hex', placeholder: 'Theme', maxLength: 8, spellCheck: false,
        'aria-invalid': invalid, title: 'Six-digit hex color, for example #8050ff', value,
        style: { width: 76, minWidth: 0, padding: 0, color: primary, background: 'transparent', border: 0, font: '13px monospace' },
        onChange: e => {
          const next = e.target.value.trim()
          edit(next && !next.startsWith('#') ? '#' + next : next)
        },
        onBlur: commit, onKeyDown: e => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') { e.stopPropagation(); edit(null) }
        }
      })
    )
  )
}

function Appearance({ appearance, save }) {
  const { renderedMode } = useTheme()
  const light = renderedMode === 'light'
  const { style, colors } = useValue(appearance)
  const current = colors[style]
  const chosen = palette(style, current, light)
  const update = next => save({ style, colors: { ...colors, [style]: next } })
  const heading = { fontSize: 14, fontWeight: 550, color: primary }
  const hasColors = Object.keys(current).length > 0

  function styleButton(name) {
    const selected = style === name
    const tones = palette(name, colors[name], light)
    return h('button', { key: name, type: 'button', 'aria-pressed': selected,
      onClick: () => save({ style: name, colors }),
      style: { display: 'grid', justifyItems: 'center',
        gap: 10, padding: '16px 0 10px', cursor: 'pointer',
        borderRadius: 10, border: '1px solid ' + (selected ? 'var(--ui-accent, currentColor)' : stroke),
        boxShadow: selected ? 'inset 0 0 0 1px var(--ui-accent, currentColor)' : 'none',
        color: selected ? primary : secondary, fontSize: 13, fontWeight: selected ? 600 : 450,
        background: selected ? 'color-mix(in srgb, var(--ui-accent, currentColor) 7%, transparent)' : 'transparent' }
    }, h('span', { 'aria-hidden': true, style: { display: 'flex', flexDirection: 'column', gap: 7, height: 47 } },
      [.27, .72, 1, .46, .12, .58].map((value, i, all) => marker(name, tones, i, value, all.length, light))), name)
  }

  return h('div', { style: { display: 'grid', gap: 12, marginTop: 20 } },
    h('div', { style: heading }, 'Bar style'),
    h('div', { role: 'group', 'aria-label': 'Bar style', style: { display: 'grid', gap: 8 } },
      [0, 4].map(row => h('div', { key: row,
        style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(176px, 100%), 1fr))', gap: 8 }
      }, [row, row + 2].map(start => h('div', { key: start,
        style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }
      }, styles.slice(start, start + 2).map(styleButton)))))),
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 } },
      h('div', { style: heading }, style + ' colors'),
      h('button', { type: 'button', disabled: !hasColors, onClick: () => update({}),
        style: { fontSize: 13, color: secondary, border: 0, background: 'transparent', padding: '4px 0',
          opacity: hasColors ? 1 : .5, cursor: hasColors ? 'pointer' : 'default' }
      }, 'Reset colors')),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(130px, 100%), 1fr))', gap: 10 } },
      palettes[style].map(([name, dark, day], i) => h(ColorField, { key: style + name, name,
        color: chosen[i], fallback: light ? day : dark, onChange: value => update({ ...current, [name]: value })
      }))),
    h('div', { style: { color: secondary, fontSize: 13 } }, 'Pick a swatch or enter a hex color. Each style keeps its own colors.')
  )
}

export default {
  id, name: 'Audio Visualizer',
  register(ctx) {
    const counts = new Map()
    const enabled = atom(ctx.storage.get('enabled', false) === true)
    const appearance = atom(readAppearance(ctx.storage.get('appearance', null)))
    function save(next) {
      ctx.storage.set('appearance', next)
      appearance.set(next)
    }
    const status = atom(null)
    const subscribe = createFeed(ctx, status)
    ctx.registerSettingsPage({
      id: 'settings', title: 'Audio Visualizer', icon: 'pulse',
      render: function Settings() {
        const issue = useValue(status)
        return h('div', null, h(ToggleRow, {
          label: 'Audio visualizer', checked: useValue(enabled),
          description: scope + ' ' + (issue || 'Bars move behind the right-hand timeline from your first question. Use Hermes’ ticks to preview or jump. Remote chats and Reduce Motion hide the visualizer. Audio stays on this Mac.'),
          onChange: on => { if (!on) counts.clear(); status.set(null); ctx.storage.set('enabled', on); enabled.set(on) }
        }), h(Appearance, { appearance, save }))
      }
    })
    ctx.register({ id: 'rail', area: CHAT_OVERLAY_AREA, render: () => jsx(Overlay, { enabled, subscribe, appearance, counts }) })
  }
}
