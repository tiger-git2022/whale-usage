'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  ANIMATION_IDS,
  IDLE_AMBIENT_IDS,
  IDLE_SURPRISE_IDS,
  SLEEP_AFTER_MS,
  WORK_ROTATE_MS,
  ONE_SHOT_MAX_MS,
  AMBIENT_MAX_MS,
  MAX_CYCLE_WAIT_MS,
  classifyToolAction,
  resolveUnpackedAssetPath,
  loadAnimatedSkinManifest,
  resolvePetMotion,
  shouldInterruptPlayback,
  isHighQuotaUsage,
  detectQuotaReset,
  chooseTurnReaction,
  pickNextAmbient,
} = require('../src/pet-motion')
const { handleEvent } = require('../antigravity-plugin/scripts/hook')
const { readState } = require('../src/antigravity')

test('deepseek-live animated skin bundles all 29 WebM animations and fallback PNG', () => {
  const skinDir = path.join(__dirname, '..', 'skins', 'deepseek-live')
  const manifest = loadAnimatedSkinManifest(skinDir)
  assert.ok(manifest.fallbackUrl && manifest.fallbackUrl.endsWith('/character.png'))
  for (const id of ANIMATION_IDS) {
    assert.ok(manifest.videos[id], `missing bundled animation: ${id}.webm`)
    assert.match(manifest.videos[id], new RegExp(`/${id}\\.webm$`))
  }
  assert.equal(Object.keys(manifest.videos).length, 29)
})

test('all bundled tray icon .ico files contain multi-size 32bpp RGBA PNG entries', () => {
  const expectedSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
  for (const name of ['icon-peek.ico', 'icon-smile.ico']) {
    const buf = fs.readFileSync(path.join(__dirname, '..', 'assets', name))
    assert.equal(buf.readUInt16LE(0), 0, name)
    assert.equal(buf.readUInt16LE(2), 1, name)
    const count = buf.readUInt16LE(4)
    assert.equal(count, expectedSizes.length, `${name} should contain ${expectedSizes.length} DPI sizes`)
    const foundSizes = []
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16
      const w = buf[off] === 0 ? 256 : buf[off]
      const bpp = buf.readUInt16LE(off + 6)
      const imgOff = buf.readUInt32LE(off + 12)
      assert.equal(bpp, 32, `${name} ${w}px must be 32bpp RGBA`)
      assert.equal(buf.subarray(imgOff, imgOff + 4).toString('hex'), '89504e47', `${name} ${w}px must be PNG-encoded`)
      foundSizes.push(w)
    }
    assert.deepEqual(foundSizes, expectedSizes, name)
  }
})

test('resolveUnpackedAssetPath rewrites app.asar paths when unpacked file exists', () => {
  const asarPath = 'C:\\app\\resources\\app.asar\\skins\\deepseek-live\\videos\\idle.webm'
  const expected = 'C:\\app\\resources\\app.asar.unpacked\\skins\\deepseek-live\\videos\\idle.webm'
  assert.equal(resolveUnpackedAssetPath(asarPath, p => p === expected), expected)
  assert.equal(resolveUnpackedAssetPath(asarPath, () => false), asarPath)
  const devPath = 'C:\\repo\\skins\\deepseek-live\\videos\\idle.webm'
  assert.equal(resolveUnpackedAssetPath(devPath, () => true), devPath)
})

test('classifyToolAction maps tool names to semantic pet work states', () => {
  assert.equal(classifyToolAction('edit_file'), 'coding')
  assert.equal(classifyToolAction('write_file'), 'coding')
  assert.equal(classifyToolAction('read_file'), 'reading')
  assert.equal(classifyToolAction('list_dir'), 'reading')
  assert.equal(classifyToolAction('search_web'), 'searching')
  assert.equal(classifyToolAction('grep_search'), 'searching')
  assert.equal(classifyToolAction('run_command'), 'wrench')
  assert.equal(classifyToolAction('ask_question'), 'edge_peek')
  assert.equal(classifyToolAction('invoke_subagent'), 'thinking')
  assert.equal(classifyToolAction(''), 'thinking')
})

test('resolvePetMotion follows priority: drag > error > oneShot > work > wait > sleep > quota > ambient > idle', () => {
  const now = 1_000_000
  const base = { now, lastInteractAt: now - 10_000 }

  assert.equal(resolvePetMotion({ ...base, dragging: true, activity: { errorUntil: now + 5000 } }).id, 'dangling')
  assert.equal(
    resolvePetMotion({ ...base, activity: { errorUntil: now + 5000, state: 'coding', until: now + 5000 } }).id,
    'error',
  )
  assert.equal(
    resolvePetMotion({ ...base, oneShot: { id: 'petting', token: 1, until: now + 5000 }, hasWait: true }).id,
    'petting',
  )
  assert.equal(
    resolvePetMotion({ ...base, activity: { state: 'coding', startedAt: now, until: now + 90_000 } }).id,
    'coding',
  )
  assert.equal(
    resolvePetMotion({
      ...base,
      now: now + WORK_ROTATE_MS + 100,
      activity: { state: 'coding', startedAt: now, until: now + 90_000 },
    }).id,
    'holo_desk',
  )
  assert.equal(resolvePetMotion({ ...base, runningTaskCount: 1 }).id, 'thinking')
  assert.equal(resolvePetMotion({ ...base, hasWait: true }).id, 'edge_peek')
  assert.equal(
    resolvePetMotion({ now, lastInteractAt: now - SLEEP_AFTER_MS - 1, highQuota: true }).id,
    'sleeping',
  )
  assert.equal(resolvePetMotion({ ...base, highQuota: true }).id, 'low_quota')
  assert.equal(resolvePetMotion({ ...base, ambient: { id: 'music', token: 2, until: now + 4000 } }).id, 'music')
  assert.equal(resolvePetMotion(base).id, 'idle')
})

test('antigravity hook writes live activity states without creating waits for non-question tools', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-motion-hook-'))
  const prevEnv = process.env.ANTIGRAVITY_WHALE_DIR
  process.env.ANTIGRAVITY_WHALE_DIR = tmp
  try {
    handleEvent({ hookEventName: 'PreToolUse', conversationId: 'c1', toolCall: { name: 'edit_file' } }, 2000)
    let st = readState(path.join(tmp, 'state.json'))
    assert.equal(st.activity.state, 'coding')
    assert.equal(st.activity.tool, 'edit_file')
    assert.equal(resolvePetMotion({ now: 2500, activity: st.activity, lastInteractAt: 0 }).id, 'coding')
    assert.ok(!fs.existsSync(path.join(tmp, 'sessions', 'c1.json')))

    handleEvent({ hookEventName: 'PostToolUse', conversationId: 'c1', toolCall: { name: 'run_command' }, isError: true }, 3000)
    st = readState(path.join(tmp, 'state.json'))
    assert.equal(st.activity.state, 'sweat')
    assert.ok(st.activity.errorUntil > 3000)
    assert.equal(resolvePetMotion({ now: 3500, activity: st.activity, lastInteractAt: 0 }).id, 'error')

    handleEvent({ hookEventName: 'PreInvocation', conversationId: 'c1', invocationNum: 1 }, 4000)
    handleEvent({ hookEventName: 'Stop', conversationId: 'c1', terminationReason: 'NO_TOOL_CALL', executionNum: 1 }, 30_000)
    st = readState(path.join(tmp, 'state.json'))
    assert.equal(st.activity.state, 'proud')
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_WHALE_DIR
    else process.env.ANTIGRAVITY_WHALE_DIR = prevEnv
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('high quota threshold, reset hype detection, turn reaction, and expanded ambient selection', () => {
  const now = Date.parse('2026-12-14T04:00:00Z')
  const future = '2026-12-14T09:00:00Z'

  // Relaxed high-quota thresholds: 50% for 5h, 60% for weekly
  assert.equal(isHighQuotaUsage({ limits: [{ kind: 'five_hour', percentUsed: 49, resetsAt: future }] }, now), false)
  assert.equal(isHighQuotaUsage({ limits: [{ kind: 'five_hour', percentUsed: 50, resetsAt: future }] }, now), true)
  assert.equal(isHighQuotaUsage({ limits: [{ kind: 'seven_day', percentUsed: 59, resetsAt: future }] }, now), false)
  assert.equal(isHighQuotaUsage({ limits: [{ kind: 'seven_day', percentUsed: 60, resetsAt: future }] }, now), true)

  // Reset detection triggers on realistic 5h reset (e.g. 12% -> 0%) without requiring >= 50%
  const prev = {}
  assert.equal(
    detectQuotaReset(prev, { host: 'antigravity', limits: [{ groupId: 'gemini', kind: 'five_hour', percentUsed: 12, resetsAt: future }] }, now),
    false,
  )
  assert.equal(
    detectQuotaReset(
      prev,
      { host: 'antigravity', limits: [{ groupId: 'gemini', kind: 'five_hour', percentUsed: 14, resetsAt: future }] },
      now + 60_000,
    ),
    false,
  )
  assert.equal(
    detectQuotaReset(
      prev,
      { host: 'antigravity', limits: [{ groupId: 'gemini', kind: 'five_hour', percentUsed: 0, resetsAt: '2026-12-14T14:00:00Z' }] },
      now + 5 * 3600_000,
    ),
    true,
  )

  // Turn reaction preserves active `proud` instead of overwriting it with `done`, and triggers eat_tokens on >= 1%
  const activeProud = { id: 'proud', until: now + 5000 }
  assert.equal(chooseTurnReaction({ totalDelta: 0, currentOneShot: activeProud, now }), null)
  assert.equal(chooseTurnReaction({ totalDelta: 1, currentOneShot: activeProud, now }), null)
  assert.equal(chooseTurnReaction({ totalDelta: 2, currentOneShot: activeProud, now }), 'eat_tokens')
  assert.equal(chooseTurnReaction({ totalDelta: 1, currentOneShot: null, now }), 'eat_tokens')
  assert.equal(chooseTurnReaction({ totalDelta: 0, currentOneShot: null, now }), 'done')

  // Ambient selection mixes core and surprise pools and avoids recent repeats
  const allVideos = Object.fromEntries(ANIMATION_IDS.map(id => [id, `file:///${id}.webm`]))
  const surprisePick = pickNextAmbient({ availableVideos: allVideos, recentIds: ['wave'], rng: () => 0.0 })
  assert.ok(IDLE_SURPRISE_IDS.includes(surprisePick))
  assert.notEqual(surprisePick, 'wave')

  const corePick = pickNextAmbient({ availableVideos: allVideos, recentIds: ['coffee'], rng: () => 0.99 })
  assert.ok(IDLE_AMBIENT_IDS.includes(corePick))
  assert.notEqual(corePick, 'coffee')
})

test('work rotations and idle ambient clips play full single cycles without mid-clip cutoffs', () => {
  const now = 2_000_000
  const base = { now, lastInteractAt: now - 5_000 }

  // Safety timeouts and fallback rotation interval must exceed the ~10.04s WebM clip duration
  assert.ok(WORK_ROTATE_MS > 10_040)
  assert.ok(ONE_SHOT_MAX_MS > 10_040)
  assert.ok(AMBIENT_MAX_MS > 10_040)

  // Cycle-based work rotation advances only when workCycle increments (on video `ended`)
  const coding0 = resolvePetMotion({
    ...base,
    activity: { state: 'coding', startedAt: now, until: now + 90_000 },
    workCycle: 0,
  })
  assert.equal(coding0.id, 'coding')
  assert.equal(coding0.loop, false)
  assert.equal(coding0.rotateWork, true)

  const coding1 = resolvePetMotion({
    ...base,
    activity: { state: 'coding', startedAt: now, until: now + 90_000 },
    workCycle: 1,
  })
  assert.equal(coding1.id, 'holo_desk')
  assert.equal(coding1.loop, false)

  const coding2 = resolvePetMotion({
    ...base,
    activity: { state: 'coding', startedAt: now, until: now + 90_000 },
    workCycle: 2,
  })
  assert.equal(coding2.id, 'sweat')
  assert.equal(coding2.loop, false)

  // Non-one-shot idle ambient clips (e.g. music, holo_desk) also use loop:false so they finish 1 full cycle
  const ambientMusic = resolvePetMotion({
    ...base,
    ambient: { id: 'music', token: 7, until: now + AMBIENT_MAX_MS },
  })
  assert.equal(ambientMusic.id, 'music')
  assert.equal(ambientMusic.loop, false)
  assert.equal(ambientMusic.source, 'ambient')
})

test('shouldInterruptPlayback prevents mid-clip snap-backs while preserving urgent interactions', () => {
  const now = 5_000_000
  const playing = (id, extra = {}) => ({ id, startedAt: now - 3000, ended: false, ...extra })

  // Non-urgent transitions wait for the current clip to finish its full cycle
  assert.equal(shouldInterruptPlayback(playing('thinking'), { id: 'reading', source: 'work' }, { now }), false)
  assert.equal(shouldInterruptPlayback(playing('coding'), { id: 'idle', source: 'idle' }, { now }), false)
  assert.equal(shouldInterruptPlayback(playing('music'), { id: 'idle', source: 'idle' }, { now }), false)
  assert.equal(shouldInterruptPlayback(playing('music'), { id: 'thinking', source: 'work' }, { now }), false)
  assert.equal(
    shouldInterruptPlayback(playing('thinking'), { id: 'done', source: 'oneShot', token: 2, urgent: false }, { now }),
    false,
  )
  assert.equal(shouldInterruptPlayback(playing('low_quota'), { id: 'idle', source: 'idle' }, { now }), false)

  // Same clip never interrupts or restarts itself (including dangling, error, and active urgent one-shot)
  assert.equal(shouldInterruptPlayback(playing('dangling'), { id: 'dangling', source: 'drag' }, { now }), false)
  assert.equal(shouldInterruptPlayback(playing('error'), { id: 'error', source: 'error' }, { now }), false)
  assert.equal(
    shouldInterruptPlayback(
      playing('petting', { token: 5, source: 'oneShot' }),
      { id: 'petting', token: 5, source: 'oneShot', urgent: true },
      { now },
    ),
    false,
  )

  // A new urgent user interaction token restarts immediately
  assert.equal(
    shouldInterruptPlayback(
      playing('petting', { token: 5, source: 'oneShot' }),
      { id: 'petting', token: 6, source: 'oneShot', urgent: true },
      { now },
    ),
    true,
  )
  assert.equal(
    shouldInterruptPlayback(playing('music'), { id: 'petting', token: 9, source: 'oneShot', urgent: true }, { now }),
    true,
  )

  // Leaving idle, dragging/releasing, waking from sleep, error, finished clip, or stall watchdog interrupt immediately
  assert.equal(shouldInterruptPlayback(playing('idle'), { id: 'thinking', source: 'work' }, { now }), true)
  assert.equal(shouldInterruptPlayback(playing('coding'), { id: 'dangling', source: 'drag' }, { now }), true)
  assert.equal(shouldInterruptPlayback(playing('dangling'), { id: 'idle', source: 'idle' }, { now }), true)
  assert.equal(shouldInterruptPlayback(playing('sleeping'), { id: 'thinking', source: 'work' }, { now }), true)
  assert.equal(shouldInterruptPlayback(playing('coding'), { id: 'error', source: 'error' }, { now }), true)
  assert.equal(
    shouldInterruptPlayback({ id: 'coding', startedAt: now - 10_000, ended: true }, { id: 'idle' }, { now }),
    true,
  )
  assert.equal(
    shouldInterruptPlayback(
      { id: 'coding', startedAt: now - MAX_CYCLE_WAIT_MS - 1, ended: false },
      { id: 'idle' },
      { now },
    ),
    true,
  )

  // Turn reaction does not cut off a `done`/`proud` clip that is already visibly playing
  const activeDone = { id: 'done', until: now + 10_000 }
  assert.equal(chooseTurnReaction({ totalDelta: 5, currentOneShot: activeDone, now, activePlayedMs: 1200 }), null)
  assert.equal(chooseTurnReaction({ totalDelta: 5, currentOneShot: activeDone, now, activePlayedMs: 100 }), 'eat_tokens')
})
