'use strict'

// Pure animation state resolver and skin asset loader for animated WebM skins (e.g. DeepSeek-chan).
// Kept free of Electron imports so it can be unit-tested directly under Node.

const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')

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
  coding: ['coding', 'holo_desk'],
  reading: ['reading', 'notes'],
  searching: ['searching', 'holo_panels'],
  wrench: ['wrench', 'running'],
  running: ['running', 'wrench'],
}

const IDLE_AMBIENT_IDS = ['coffee', 'music', 'waiting', 'magic', 'spin', 'notes', 'reading', 'edge_peek']

const SLEEP_AFTER_MS = 5 * 60 * 1000
const WORK_ROTATE_MS = 6500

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

// Chromium's <video> media pipeline cannot reliably stream file:// WebMs from inside app.asar.
// When packaged with electron-builder asarUnpack, rewrite app.asar -> app.asar.unpacked if present.
function resolveUnpackedAssetPath(filePath, existsFn = fs.existsSync) {
  if (typeof filePath !== 'string') return filePath
  const sepPattern = /([\\/])app\.asar([\\/])/i
  if (!sepPattern.test(filePath)) return filePath
  const unpacked = filePath.replace(sepPattern, '$1app.asar.unpacked$2')
  return existsFn(unpacked) ? unpacked : filePath
}

// Loads all available <id>.webm video URLs under <skinDir>/videos/.
function loadAnimatedSkinManifest(skinDir, existsFn = fs.existsSync) {
  const videosDir = path.join(skinDir, 'videos')
  const videos = {}
  for (const id of ANIMATION_IDS) {
    const rawPath = path.join(videosDir, `${id}.webm`)
    const resolved = resolveUnpackedAssetPath(rawPath, existsFn)
    if (existsFn(resolved)) {
      videos[id] = pathToFileURL(resolved).href
    }
  }
  const fallbackRaw = path.join(skinDir, 'character.png')
  return {
    fallbackUrl: existsFn(fallbackRaw) ? pathToFileURL(fallbackRaw).href : null,
    videos,
  }
}

function isWorkState(state) {
  return WORK_STATES.has(state)
}

function pickWorkPose(baseState, now, startedAt = 0) {
  const pool = WORK_ROTATIONS[baseState]
  if (!pool || pool.length <= 1) return baseState
  const elapsed = Math.max(0, now - (startedAt || 0))
  const index = Math.floor(elapsed / WORK_ROTATE_MS) % pool.length
  return pool[index]
}

// Resolves which animation ID should be shown right now based on priority:
// dragging > error > active one-shot > live agent work > waiting for user > sleeping > low quota > ambient > idle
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
  sleepingAfterMs = SLEEP_AFTER_MS,
} = {}) {
  if (dragging) return { id: 'dangling', loop: true }

  if (activity && Number.isFinite(activity.errorUntil) && activity.errorUntil > now) {
    return { id: 'error', loop: true }
  }

  if (oneShot && oneShot.id && (!Number.isFinite(oneShot.until) || oneShot.until > now)) {
    return { id: oneShot.id, loop: false, token: oneShot.token }
  }

  const hookWorkActive =
    activity &&
    isWorkState(activity.state) &&
    Number.isFinite(activity.until) &&
    activity.until > now
  if (hookWorkActive) {
    return { id: pickWorkPose(activity.state, now, activity.startedAt || activity.updatedAt), loop: true }
  }

  if (runningTaskCount > 0) {
    return { id: pickWorkPose('thinking', now, 0), loop: true }
  }

  if (hasWait) {
    return { id: 'edge_peek', loop: true }
  }

  const lastActive = Math.max(
    Number.isFinite(lastInteractAt) ? lastInteractAt : 0,
    Number.isFinite(activity?.updatedAt) ? activity.updatedAt : 0,
  )
  if (lastActive > 0 && now - lastActive >= sleepingAfterMs) {
    return { id: 'sleeping', loop: true }
  }

  if (highQuota) {
    return { id: 'low_quota', loop: true }
  }

  if (ambient && ambient.id && (!Number.isFinite(ambient.until) || ambient.until > now)) {
    return { id: ambient.id, loop: !ONE_SHOT_IDS.has(ambient.id), token: ambient.token }
  }

  return { id: 'idle', loop: true }
}

module.exports = {
  ANIMATION_IDS,
  ONE_SHOT_IDS,
  WORK_STATES,
  WORK_ROTATIONS,
  IDLE_AMBIENT_IDS,
  SLEEP_AFTER_MS,
  WORK_ROTATE_MS,
  classifyToolAction,
  resolveUnpackedAssetPath,
  loadAnimatedSkinManifest,
  isWorkState,
  pickWorkPose,
  resolvePetMotion,
}
