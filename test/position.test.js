const test = require('node:test')
const assert = require('node:assert')
const { dims, boundsFor, clampWindowBounds, anchorFromDrop, DEFAULT_BOX_ANCHOR } = require('../src/position')

const PRIMARY = {
  bounds: { x: 0, y: 0, width: 1707, height: 960 },
  workArea: { x: 0, y: 0, width: 1707, height: 920 },
}
const LEFT_SECONDARY = {
  bounds: { x: -1280, y: -145, width: 1280, height: 800 },
  workArea: { x: -1280, y: -145, width: 1280, height: 760 },
}
const DISPLAYS = [PRIMARY, LEFT_SECONDARY]

test('boundsFor leaves a visible pet untouched on the input box', () => {
  const d = dims(0.7)
  const host = { x: 100, y: 40, width: 1484, height: 876 }
  const box = { x: 507, y: 788, width: 960, height: 81 }
  const pos = { anchor: { dx: 0, dy: -100 }, boxAnchor: { dx: 0, dy: 2 } }

  const b = boundsFor(host, box, pos, d, DISPLAYS)
  assert.strictEqual(b.clamped, false)
  assert.strictEqual(b.x, Math.round(507 + 960 + d.inset - d.w))
  assert.strictEqual(b.y, Math.round(788 + 2 + d.inset - d.h))
  assert.strictEqual(b.width, d.w)
  assert.strictEqual(b.height, d.h)
})

test('boundsFor clamps an off-screen boxAnchor back onto the host display', () => {
  const d = dims(0.7)
  const host = { x: 100, y: 40, width: 1484, height: 876 }
  const box = { x: 507, y: 788, width: 960, height: 81 }
  const pos = { anchor: { dx: 0, dy: -100 }, boxAnchor: { dx: 424, dy: 2 } }

  const b = boundsFor(host, box, pos, d, DISPLAYS)
  assert.strictEqual(b.clamped, true)
  const petRight = b.x + d.w - d.inset
  const petLeft = petRight - d.pet
  assert.ok(petRight <= PRIMARY.workArea.x + PRIMARY.workArea.width + 1)
  assert.ok(petLeft >= PRIMARY.workArea.x - 1)
  assert.strictEqual(b.x, Math.round(PRIMARY.workArea.width + d.inset - d.w))
})

test('boundsFor respects a pet placed fully inside a secondary display', () => {
  const d = dims(0.7)
  const host = { x: -1200, y: -100, width: 1100, height: 700 }
  const pos = { anchor: { dx: 0, dy: -100 }, boxAnchor: { dx: 0, dy: 2 } }

  const b = boundsFor(host, null, pos, d, DISPLAYS)
  assert.strictEqual(b.clamped, false)
  assert.strictEqual(b.x, Math.round(-1200 + 1100 + d.inset - d.w))
})

test('boundsFor clamps a pet spanning a gap between non-adjacent displays onto one display', () => {
  const d = dims(0.7)
  const gappedDisplays = [
    { bounds: { x: -1320, y: 0, width: 1280, height: 800 }, workArea: { x: -1320, y: 0, width: 1280, height: 760 } },
    PRIMARY,
  ]
  // Pet width ~75.6 spans [-45.6, 30], straddling the [-40, 0] gap with left corners on left display and right corners on primary
  const host = { x: 0, y: 40, width: 1200, height: 700 }
  const box = { x: 0, y: 500, width: 30, height: 80 }
  const pos = { anchor: { dx: 0, dy: -100 }, boxAnchor: { dx: 0, dy: 2 } }

  const b = boundsFor(host, box, pos, d, gappedDisplays)
  assert.strictEqual(b.clamped, true)
  const petRight = b.x + d.w - d.inset
  const petLeft = petRight - d.pet
  assert.ok(petLeft >= PRIMARY.workArea.x - 1)
  assert.ok(petRight <= PRIMARY.workArea.x + PRIMARY.workArea.width + 1)
})

test('boundsFor clamps vertically inside workArea unless the host covers full display bounds', () => {
  const d = dims(0.7)
  const normalHost = { x: 100, y: 40, width: 1400, height: 880 }
  const lowPos = { anchor: { dx: 0, dy: 80 }, boxAnchor: { dx: 0, dy: 2 } }

  const clampedNormal = boundsFor(normalHost, null, lowPos, d, [PRIMARY])
  assert.strictEqual(clampedNormal.clamped, true)
  const normalPetBottom = clampedNormal.y + d.h - d.inset
  assert.ok(normalPetBottom + d.inset <= PRIMARY.workArea.height + 1)

  const fullscreenHost = { x: 0, y: 0, width: 1707, height: 960 }
  const nearBottomPos = { anchor: { dx: 0, dy: -10 }, boxAnchor: { dx: 0, dy: 2 } }
  const inFullscreen = boundsFor(fullscreenHost, null, nearBottomPos, d, [PRIMARY])
  assert.strictEqual(inFullscreen.clamped, false)
  assert.strictEqual(inFullscreen.y, Math.round(960 - 10 + d.inset - d.h))
})

test('clampWindowBounds prevents dragging the pet past display edges', () => {
  const d = dims(0.7)
  const host = { x: 100, y: 40, width: 1484, height: 876 }
  const draggedOffRight = { x: 1900, y: 300, width: d.w, height: d.h }

  const clamped = clampWindowBounds(draggedOffRight, d, DISPLAYS, host)
  assert.strictEqual(clamped.clamped, true)
  assert.strictEqual(clamped.x, Math.round(PRIMARY.workArea.width + d.inset - d.w))
})

test('anchorFromDrop snaps near the input box top-right and keeps explicit offsets', () => {
  const d = dims(0.7)
  const host = { x: 100, y: 40, width: 1484, height: 876 }
  const box = { x: 507, y: 788, width: 960, height: 81 }

  const nearBounds = {
    x: Math.round(box.x + box.width + 10 + d.inset - d.w),
    y: Math.round(box.y + 8 + d.inset - d.h),
    width: d.w,
    height: d.h,
  }
  assert.deepStrictEqual(anchorFromDrop(nearBounds, host, box, d, DEFAULT_BOX_ANCHOR), {
    boxAnchor: { dx: 0, dy: 2 },
  })

  const shiftedBounds = {
    x: Math.round(box.x + box.width - 120 + d.inset - d.w),
    y: Math.round(box.y - 60 + d.inset - d.h),
    width: d.w,
    height: d.h,
  }
  assert.deepStrictEqual(anchorFromDrop(shiftedBounds, host, box, d, DEFAULT_BOX_ANCHOR), {
    boxAnchor: { dx: -120, dy: -60 },
  })
})
