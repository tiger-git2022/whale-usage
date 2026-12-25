'use strict'

// Pure animation state machine shared by both the renderer (loaded via <script>)
// and Node/main-process modules + unit tests (loaded via require()).
;(function initPetMotionCore(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api
  }
  if (root && typeof root === 'object') {
    root.PetMotion = api
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this, () => {
  const ANIMATION_IDS = [
    'idle',
    'thinking',
    'coding',
    'reading',
    'running',
    'done',
    'error',
    'low_quota',
    'petting',
    'reset_hype',
    'searching',
    'sweat',
    'sleeping',
    'coffee',
    'proud',
    'music',
    'waiting',
    'magic',
    'spin',
    'wave',
    'wrench',
    'notes',
    'brainstorm',
    'dangling',
    'eat_tokens',
    'edge_peek',
    'holo_desk',
    'holo_panels',
    'pout_turn',
  ]

  const ONE_SHOT_IDS = new Set([
    'wave',
    'spin',
    'eat_tokens',
    'pout_turn',
    'petting',
    'done',
    'proud',
    'reset_hype',
    'coffee',
    'magic',
  ])

  const WORK_STATES = new Set([
    'thinking',
    'brainstorm',
    'coding',
    'holo_desk',
    'reading',
    'notes',
    'searching',
    'holo_panels',
    'running',
    'wrench',
    'sweat',
  ])

  const WORK_ROTATIONS = {
    thinking: ['thinking', 'brainstorm', 'notes'],
    coding: ['coding', 'holo_desk', 'sweat'],
    reading: ['reading', 'notes'],
    searching: ['searching', 'holo_panels'],
    wrench: ['wrench', 'running', 'sweat'],
    running: ['running', 'wrench', 'sweat'],
  }

  const IDLE_AMBIENT_IDS = ['coffee', 'music', 'waiting', 'magic', 'spin', 'notes', 'reading', 'edge_peek']
  const IDLE_SURPRISE_IDS = [
    'wave',
    'proud',
    'eat_tokens',
    'petting',
    'pout_turn',
    'reset_hype',
    'sweat',
    'low_quota',
    'brainstorm',
    'holo_desk',
    'holo_panels',
  ]

  const SLEEP_AFTER_MS = 5 * 60 * 1000
  // Fallback wall-clock rotation interval when cycle-based rotation isn't supplied;
  // kept above the ~10.04s WebM clip length so clips are never cut in half.
  const WORK_ROTATE_MS = 10_500
  // Safety upper bounds for non-looping clips (normal completion is driven by video `ended`).
  const ONE_SHOT_MAX_MS = 20_000
  const AMBIENT_MAX_MS = 20_000
  const MAX_CYCLE_WAIT_MS = 22_000
  const HIGH_QUOTA_5H_PCT = 50
  const HIGH_QUOTA_7D_PCT = 60
  const RESET_ADVANCE_TOLERANCE_MS = 90 * 1000

  // Maps Antigravity / Claude Code tool names to semantic pet work states.
  function classifyToolAction(toolName) {
    const name = String(toolName || '').toLowerCase()
    if (!name) return 'thinking'
    if (/ask_question|exitplanmode|request_user/.test(name)) return 'edge_peek'
    if (/edit|write|replace|patch|create_file|delete_file|notebook/.test(name)) return 'coding'
    if (/read|view_|list_dir|list_file|get_file|open_file|cat/.test(name)) return 'reading'
    if (/search|grep|find|glob|query|lookup|web|fetch|browse|mcp|list_/.test(name)) return 'searching'
    if (/run_command|bash|shell|terminal|exec|powershell|command|workflow|build|test/.test(name)) return 'wrench'
    if (/subagent|agent|task/.test(name)) return 'thinking'
    return 'coding'
  }

  function isWorkState(state) {
    return WORK_STATES.has(state)
  }

  function pickWorkPose(baseState, now, startedAt = 0, cycleIndex = null) {
    const pool = WORK_ROTATIONS[baseState]
    if (!pool || pool.length <= 1) return baseState
    if (Number.isInteger(cycleIndex) && cycleIndex >= 0) {
      return pool[cycleIndex % pool.length]
    }
    const elapsed = Math.max(0, now - (startedAt || 0))
    const index = Math.floor(elapsed / WORK_ROTATE_MS) % pool.length
    return pool[index]
  }

  // Resolves which animation should be shown right now based on priority:
  // dragging > error > active one-shot > live agent work > waiting for user > sleeping > low quota > ambient > idle
  //
  // Work states with multi-clip rotation pools and all idle ambient clips use `loop: false` so each clip
  // plays to its natural WebM end (`ended` event) before advancing, preventing mid-clip snap-backs.
  function resolvePetMotion({
    now = Date.now(),
    dragging = false,
    activity = null,
    runningTaskCount = 0,
    hasWait = false,
    highQuota = false,
    lastInteractAt = 0,
    oneShot = null,
    ambient = null,
    workCycle = null,
    sleepingAfterMs = SLEEP_AFTER_MS,
  } = {}) {
    if (dragging) return { id: 'dangling', loop: true, source: 'drag' }

    if (activity && Number.isFinite(activity.errorUntil) && activity.errorUntil > now) {
      return { id: 'error', loop: true, source: 'error' }
    }

    if (oneShot && oneShot.id && (!Number.isFinite(oneShot.until) || oneShot.until > now)) {
      return {
        id: oneShot.id,
        loop: false,
        token: oneShot.token,
        source: 'oneShot',
        urgent: Boolean(oneShot.urgent),
      }
    }

    const hookWorkActive =
      activity &&
      isWorkState(activity.state) &&
      Number.isFinite(activity.until) &&
      activity.until > now
    if (hookWorkActive) {
      const base = activity.state
      const pool = WORK_ROTATIONS[base]
      const rotateWork = Boolean(pool && pool.length > 1)
      const id = pickWorkPose(base, now, activity.startedAt || activity.updatedAt, workCycle)
      return {
        id,
        loop: !rotateWork,
        source: 'work',
        workBase: base,
        rotateWork,
        ...(Number.isInteger(workCycle) && workCycle >= 0 ? { cycle: workCycle } : {}),
      }
    }

    if (runningTaskCount > 0) {
      const base = 'thinking'
      const pool = WORK_ROTATIONS[base]
      const rotateWork = Boolean(pool && pool.length > 1)
      const cycle = Number.isInteger(workCycle) && workCycle >= 0 ? workCycle : 0
      const id = pickWorkPose(base, now, 0, cycle)
      return {
        id,
        loop: !rotateWork,
        source: 'work',
        workBase: base,
        rotateWork,
        cycle,
      }
    }

    if (hasWait) {
      return { id: 'edge_peek', loop: true, source: 'wait' }
    }

    const lastActive = Math.max(
      Number.isFinite(lastInteractAt) ? lastInteractAt : 0,
      Number.isFinite(activity?.updatedAt) ? activity.updatedAt : 0,
    )
    if (lastActive > 0 && now - lastActive >= sleepingAfterMs) {
      return { id: 'sleeping', loop: true, source: 'sleep' }
    }

    if (highQuota) {
      return { id: 'low_quota', loop: true, source: 'quota' }
    }

    if (ambient && ambient.id && (!Number.isFinite(ambient.until) || ambient.until > now)) {
      // Every idle ambient clip plays one full cycle to `ended`, then returns smoothly to idle.
      return { id: ambient.id, loop: false, token: ambient.token, source: 'ambient' }
    }

    return { id: 'idle', loop: true, source: 'idle' }
  }

  // Decides whether a state change should interrupt the currently playing clip immediately
  // or wait until the current clip reaches its natural cycle end (`ended` event).
  function shouldInterruptPlayback(current, target, { now = Date.now(), maxWaitMs = MAX_CYCLE_WAIT_MS } = {}) {
    if (!current || !current.id || current.ended) return true
    if (!target || !target.id) return false
    const isUrgentRestart = Boolean(
      target.urgent && target.token !== undefined && target.token !== current.token,
    )
    // Same clip continuing without a new urgent interaction token: never interrupt or restart mid-clip.
    if (current.id === target.id && !isUrgentRestart) return false
    if (Number.isFinite(current.startedAt) && now - current.startedAt >= maxWaitMs) return true
    // Idle is the neutral base pose; leaving it immediately feels responsive and never looks snapped.
    if (current.id === 'idle') return true
    // Immediate physical / wake-up / error / direct user interaction transitions.
    if (current.id === 'dangling' || target.id === 'dangling') return true
    if (current.id === 'sleeping' && target.id !== 'sleeping') return true
    if (target.id === 'error') return true
    if (target.urgent) return true
    // All other transitions (work action changes, work rotation, ambient -> idle/work, turn celebration
    // following work, quota/wait transitions) wait for the current clip to complete its full cycle.
    return false
  }

  function effectiveLimitPercent(limit, now = Date.now()) {
    if (!limit || typeof limit.percentUsed !== 'number' || !Number.isFinite(limit.percentUsed)) return 0
    if (limit.resetsAt && Date.parse(limit.resetsAt) <= now) return 0
    return limit.percentUsed
  }

  function isHighQuotaUsage(usage, now = Date.now()) {
    if (!usage || !Array.isArray(usage.limits)) return false
    return usage.limits.some(limit => {
      const pct = effectiveLimitPercent(limit, now)
      const threshold = limit.kind === 'five_hour' ? HIGH_QUOTA_5H_PCT : HIGH_QUOTA_7D_PCT
      return pct >= threshold
    })
  }

  // Tracks per-window quota percentages/reset times and returns true when any window genuinely resets.
  function detectQuotaReset(prevMap, usage, now = Date.now()) {
    if (!prevMap || !usage || !Array.isArray(usage.limits) || usage.limits.length === 0) return false
    const host = usage.host || 'claude'
    let resetTriggered = false
    for (const limit of usage.limits) {
      if (!limit || !limit.kind) continue
      const key = `${host}:${limit.groupId || ''}:${limit.kind}`
      const currPct = effectiveLimitPercent(limit, now)
      const currResetMs = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
      const prev = prevMap[key]
      prevMap[key] = { pct: currPct, resetMs: currResetMs }
      if (!prev) continue
      const droppedToFresh = prev.pct >= 5 && currPct <= 2
      const advancedWindow =
        !Number.isNaN(prev.resetMs) &&
        !Number.isNaN(currResetMs) &&
        currResetMs > prev.resetMs + RESET_ADVANCE_TOLERANCE_MS &&
        prev.pct >= 3 &&
        currPct <= prev.pct - 3
      if (droppedToFresh || advancedWindow) resetTriggered = true
    }
    return resetTriggered
  }

  // Chooses the one-shot celebration for a completed turn without clobbering an active `proud` clip
  // or cutting off an already-unfolding `done` clip mid-animation.
  function chooseTurnReaction({
    totalDelta = 0,
    currentOneShot = null,
    now = Date.now(),
    activePlayedMs = 0,
    graceReplaceMs = 400,
  } = {}) {
    const active = Boolean(
      currentOneShot && currentOneShot.id && (!Number.isFinite(currentOneShot.until) || currentOneShot.until > now),
    )
    const proudActive = Boolean(active && currentOneShot.id === 'proud')
    const celebrationInProgress = Boolean(
      active && (currentOneShot.id === 'done' || currentOneShot.id === 'proud') && activePlayedMs >= graceReplaceMs,
    )
    if (celebrationInProgress) return null
    if (totalDelta >= 2) return 'eat_tokens'
    if (totalDelta >= 1) return proudActive ? null : 'eat_tokens'
    return proudActive ? null : 'done'
  }

  // Picks the next idle ambient clip, blending everyday chill actions with occasional surprise actions
  // (wave, proud, eat_tokens, petting, pout_turn, reset_hype, low_quota, etc.) without repeating recent picks.
  function pickNextAmbient({ availableVideos = {}, recentIds = [], rng = Math.random, surpriseChance = 0.4 } = {}) {
    const core = IDLE_AMBIENT_IDS.filter(id => availableVideos[id])
    const surprise = IDLE_SURPRISE_IDS.filter(id => availableVideos[id])
    const all = [...core, ...surprise]
    if (all.length === 0) return null

    const useSurprise = surprise.length > 0 && (core.length === 0 || rng() < surpriseChance)
    const preferred = useSurprise ? surprise : core
    const recentSet = new Set(recentIds)
    let candidates = preferred.filter(id => !recentSet.has(id))
    if (candidates.length === 0) candidates = all.filter(id => !recentSet.has(id))
    if (candidates.length === 0) candidates = preferred
    const idx = Math.min(candidates.length - 1, Math.floor(rng() * candidates.length))
    return candidates[idx]
  }

  return {
    ANIMATION_IDS,
    ONE_SHOT_IDS,
    WORK_STATES,
    WORK_ROTATIONS,
    IDLE_AMBIENT_IDS,
    IDLE_SURPRISE_IDS,
    SLEEP_AFTER_MS,
    WORK_ROTATE_MS,
    ONE_SHOT_MAX_MS,
    AMBIENT_MAX_MS,
    MAX_CYCLE_WAIT_MS,
    HIGH_QUOTA_5H_PCT,
    HIGH_QUOTA_7D_PCT,
    RESET_ADVANCE_TOLERANCE_MS,
    classifyToolAction,
    isWorkState,
    pickWorkPose,
    resolvePetMotion,
    shouldInterruptPlayback,
    effectiveLimitPercent,
    isHighQuotaUsage,
    detectQuotaReset,
    chooseTurnReaction,
    pickNextAmbient,
  }
})
