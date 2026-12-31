// Binds DOM elements to `View.surface` slots. This module owns placement, clipping, identity and
// event ordering; an adapter supplied by the page owns the element itself, so no media or server
// knowledge lives here. `host.js` creates it only when `start({ slots })` opts in.

const VIDEO_IDLE = 0

/**
 * Resolves a slot rect against the host bounds and its clip.
 * Returns the visible intersection plus the full rect's offset inside it, or `null` when the
 * geometry is invalid or nothing is visible. Units are CSS pixels.
 */
export function clipSlot(rect, clip, width, height) {
  if (![...rect, ...clip, width, height].every(Number.isFinite)) return null
  const [x, y, w, h] = rect
  if (!(w > 0 && h > 0)) return null
  let left = Math.max(x, 0), top = Math.max(y, 0)
  let right = Math.min(x + w, width), bottom = Math.min(y + h, height)
  // All zeros means unclipped (`ui.engine.is_no_clip`); any other empty clip hides the slot.
  if (clip.some(v => v !== 0)) {
    const [cx, cy, cw, ch] = clip
    left = Math.max(left, cx)
    top = Math.max(top, cy)
    right = Math.min(right, cx + cw)
    bottom = Math.min(bottom, cy + ch)
  }
  if (!(right > left && bottom > top)) return null
  return { left, top, width: right - left, height: bottom - top, dx: x - left, dy: y - top }
}

/**
 * Mounts `#media` directly before `access` and reconciles it with each committed frame.
 *
 * `slots` lists `{ id, create }`. `create({ surface, record, emit })` returns
 * `{ element, update(record), command(opcode, argument, serial), dispose() }` and runs once per
 * generation. `command` runs once per new non-idle serial, inside the frame that requested it.
 * `emit(kind, value, detail)` may be called at any time: `dispatch(slot, generation, kind, value,
 * detail)` always runs later from a microtask, never inside an active send.
 */
export function createPortals({ surface, access, slots, dispatch }) {
  const bindings = new Map()
  for (const { id, create } of slots) {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw Error(`Invalid surface slot id (${id})`)
    if (typeof create !== 'function') throw Error(`Surface slot ${id} has no create()`)
    if (bindings.has(id)) throw Error(`Surface slot ${id} is bound twice`)
    bindings.set(id, create)
  }

  let layer = document.getElementById('media')
  const created = !layer
  if (created) {
    layer = document.createElement('div')
    layer.id = 'media'
  }
  Object.assign(layer.style, {
    position: 'absolute', inset: '0', width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'none',
  })
  if (layer.parentNode !== surface || layer.nextSibling !== access) surface.insertBefore(layer, access)

  let active = null, destroyed = false, draining = false, complaint = ''
  // Outlives the element, so remounting one generation cannot replay its last command.
  let doneSlot = -1, doneGeneration = 0, doneSerial = 0
  const queue = []

  function drain() {
    draining = false
    while (queue.length) dispatch(...queue.shift())
  }

  function unmount() {
    if (!active) return
    const gone = active
    active = null
    queue.length = 0
    try {
      gone.player?.dispose()
    } finally {
      gone.wrapper.remove()
    }
  }

  function mount(record) {
    const wrapper = document.createElement('div'), box = document.createElement('div')
    Object.assign(wrapper.style, { position: 'absolute', overflow: 'hidden' })
    Object.assign(box.style, { position: 'absolute', overflow: 'hidden' })
    wrapper.appendChild(box)
    layer.appendChild(wrapper)
    const mounted = { slot: record.slot, generation: record.generation, wrapper, box, player: null }
    active = mounted
    const emit = (kind, value = 0, detail = 0) => {
      if (active !== mounted) return
      queue.push([mounted.slot, mounted.generation, kind, value, detail])
      if (!draining) {
        draining = true
        queueMicrotask(drain)
      }
    }
    try {
      mounted.player = bindings.get(record.slot)({ surface, record, emit })
      const el = mounted.player.element
      Object.assign(el.style, { display: 'block', width: '100%', height: '100%', objectFit: 'contain' })
      box.appendChild(el)
    } catch (err) {
      unmount()
      throw err
    }
  }

  function place({ rect, radii, clip, visible }, width, height) {
    const at = visible && radii.every(Number.isFinite) ? clipSlot(rect, clip, width, height) : null
    const { wrapper, box } = active
    // Hiding keeps the element and its playback clock; only absence removes them.
    wrapper.style.display = at ? '' : 'none'
    if (!at) return
    Object.assign(wrapper.style, {
      left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px`, height: `${at.height}px`,
    })
    Object.assign(box.style, {
      left: `${at.dx}px`, top: `${at.dy}px`, width: `${rect[2]}px`, height: `${rect[3]}px`,
      borderRadius: radii.map(r => `${Math.max(r, 0)}px`).join(' '),
    })
  }

  // The one usable placement for `record`, or `null`. Misuse is reported once per distinct problem.
  function placementFor(record, surfaces) {
    if (!record || !bindings.has(record.slot)) return null
    const found = surfaces.filter(s => s.slotId === record.slot)
    let problem = ''
    if (found.length > 1) problem = `Surface slot ${record.slot} is placed ${found.length} times`
    else if (found[0]?.overlay) problem = `Surface slot ${record.slot} is in the overlay layer; only base slots carry media`
    if (problem && problem !== complaint) console.error(problem)
    complaint = problem
    return problem ? null : found[0] ?? null
  }

  return {
    reconcile(frame, width, height) {
      if (destroyed) return
      layer.inert = !!frame.modal
      const record = frame.video
      const placement = placementFor(record, frame.surfaces)
      if (!placement) { unmount(); return }
      if (active && (active.slot !== record.slot || active.generation !== record.generation)) unmount()
      if (!active) mount(record)
      place(placement, width, height)
      active.player.update(record)
      const { slot, generation, serial, opcode, argument } = record
      if (slot !== doneSlot || generation !== doneGeneration) {
        doneSlot = slot
        doneGeneration = generation
        doneSerial = 0
      }
      if (serial === doneSerial) return
      doneSerial = serial
      if (opcode !== VIDEO_IDLE) active.player.command(opcode, argument, serial)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      try {
        unmount()
      } finally {
        if (created) layer.remove()
      }
    },
  }
}
