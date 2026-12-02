// Window geometry, display-boundary clamping, and drag-drop anchor calculations.
// Kept free of Electron imports so it can be unit-tested directly under Node.

const BASE = { w: 320, h: 580, inset: 6, pet: 108 }
const SNAP_DIP = 28
const DEFAULT_BOX_ANCHOR = { dx: 0, dy: 2 }

function dims(scale) {
  return {
    w: Math.round(BASE.w * scale),
    h: Math.round(BASE.h * scale),
    inset: BASE.inset * scale,
    pet: BASE.pet * scale,
  }
}

function isRect(r) {
  return Boolean(r && Number.isFinite(r.x) && Number.isFinite(r.y) && r.width > 0 && r.height > 0)
}

function coversRect(outer, inner) {
  if (!isRect(outer) || !isRect(inner)) return false
  return (
    outer.x <= inner.x + 2 &&
    outer.y <= inner.y + 2 &&
    outer.x + outer.width >= inner.x + inner.width - 2 &&
    outer.y + outer.height >= inner.y + inner.height - 2
  )
}

// Use the workArea (keeps the pet above the taskbar) unless the host window itself covers
// the full display bounds (e.g. fullscreen mode).
function displayAreaFor(display, hostRect) {
  if (!display) return null
  if (isRect(display.bounds) && isRect(display.workArea)) {
    return coversRect(hostRect, display.bounds) ? display.bounds : display.workArea
  }
  if (isRect(display.workArea)) return display.workArea
  if (isRect(display.bounds)) return display.bounds
  return isRect(display) ? display : null
}

function pointInRect(px, py, r) {
  return px >= r.x && px <= r.x + r.width && py >= r.y && py <= r.y + r.height
}

function overlapArea(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return w > 0 && h > 0 ? w * h : 0
}

function centerDistanceSq(a, b) {
  const dx = a.x + a.width / 2 - (b.x + b.width / 2)
  const dy = a.y + a.height / 2 - (b.y + b.height / 2)
  return dx * dx + dy * dy
}

function pickClampArea(petRect, areas, hostRect) {
  let best = null
  let bestOverlap = 0
  for (const area of areas) {
    const ov = overlapArea(petRect, area)
    if (ov > bestOverlap) {
      bestOverlap = ov
      best = area
    }
  }
  if (best) return best

  if (isRect(hostRect)) {
    let hostBest = null
    let hostOverlap = 0
    for (const area of areas) {
      const ov = overlapArea(hostRect, area)
      if (ov > hostOverlap) {
        hostOverlap = ov
        hostBest = area
      }
    }
    if (hostBest) return hostBest
  }

  let nearest = areas[0]
  let nearestDist = Infinity
  for (const area of areas) {
    const dist = centerDistanceSq(petRect, area)
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = area
    }
  }
  return nearest
}

// Ensures the character sprite (and its bottom badges) stays fully visible on-screen.
function clampPetToDisplays(petRight, petBottom, d, displays, hostRect) {
  if (!Array.isArray(displays) || displays.length === 0) {
    return { petRight, petBottom, clamped: false }
  }
  const areas = displays.map(disp => displayAreaFor(disp, hostRect)).filter(Boolean)
  if (areas.length === 0) {
    return { petRight, petBottom, clamped: false }
  }

  const left = petRight - d.pet
  const right = petRight
  const top = petBottom - d.pet
  const bottom = petBottom + d.inset
  const corners = [
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom],
  ]
  const allVisible = corners.every(([cx, cy]) => areas.some(area => pointInRect(cx, cy, area)))
  if (allVisible) {
    return { petRight, petBottom, clamped: false }
  }

  const petRect = { x: left, y: top, width: d.pet, height: d.pet + d.inset }
  const area = pickClampArea(petRect, areas, hostRect)
  const minRight = area.x + d.pet
  const maxRight = Math.max(minRight, area.x + area.width)
  const minBottom = area.y + d.pet
  const maxBottom = Math.max(minBottom, area.y + area.height - d.inset)

  const nextRight = Math.min(maxRight, Math.max(minRight, petRight))
  const nextBottom = Math.min(maxBottom, Math.max(minBottom, petBottom))
  return {
    petRight: nextRight,
    petBottom: nextBottom,
    clamped: Math.abs(nextRight - petRight) > 0.01 || Math.abs(nextBottom - petBottom) > 0.01,
  }
}

// Window position for a given host rectangle (DIP) and saved anchor; on the input box when known.
function boundsFor(hostRect, box, pos, d, displays = null) {
  const rawRight = box ? box.x + box.width + pos.boxAnchor.dx : hostRect.x + hostRect.width + pos.anchor.dx
  const rawBottom = box ? box.y + pos.boxAnchor.dy : hostRect.y + hostRect.height + pos.anchor.dy
  const { petRight, petBottom, clamped } = clampPetToDisplays(rawRight, rawBottom, d, displays, hostRect)
  return {
    x: Math.round(petRight + d.inset - d.w),
    y: Math.round(petBottom + d.inset - d.h),
    width: d.w,
    height: d.h,
    clamped,
  }
}

// Clamps an arbitrary overlay window bounds (e.g. during dragging) so the pet cannot leave the screen.
function clampWindowBounds(bounds, d, displays, hostRect) {
  const rawRight = bounds.x + d.w - d.inset
  const rawBottom = bounds.y + d.h - d.inset
  const { petRight, petBottom, clamped } = clampPetToDisplays(rawRight, rawBottom, d, displays, hostRect)
  return {
    x: Math.round(petRight + d.inset - d.w),
    y: Math.round(petBottom + d.inset - d.h),
    width: d.w,
    height: d.h,
    clamped,
  }
}

// Snaps the character flush to the host's left/right edge or input box when dropped close to it.
function anchorFromDrop(bounds, hostRect, box, d, defaultBoxAnchor = DEFAULT_BOX_ANCHOR) {
  let petRight = bounds.x + d.w - d.inset
  const petBottom = bounds.y + d.h - d.inset
  if (box) {
    const right = box.x + box.width
    if (Math.abs(petRight - right) < SNAP_DIP) petRight = right
    let dy = petBottom - box.y
    if (Math.abs(dy - defaultBoxAnchor.dy) < SNAP_DIP) dy = defaultBoxAnchor.dy
    return { boxAnchor: { dx: Math.round(petRight - right), dy: Math.round(dy) } }
  }
  const right = hostRect.x + hostRect.width
  if (Math.abs(petRight - right) < SNAP_DIP) petRight = right
  if (Math.abs(petRight - d.pet - hostRect.x) < SNAP_DIP) petRight = hostRect.x + d.pet
  return { anchor: { dx: Math.round(petRight - right), dy: Math.round(petBottom - (hostRect.y + hostRect.height)) } }
}

module.exports = {
  BASE,
  SNAP_DIP,
  DEFAULT_BOX_ANCHOR,
  dims,
  clampPetToDisplays,
  boundsFor,
  clampWindowBounds,
  anchorFromDrop,
}
