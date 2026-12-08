'use strict'

// Antigravity lifecycle hook bridge for Whale Usage.
// Compatible with Node.js 14+ (zero external dependencies).
//
// Reads the hook payload JSON from stdin and updates files under ~/.gemini/antigravity/whale/:
//   state.json             latest active modelName, conversationId, and live pet activity state
//   sessions/<id>.json     waiting state (ask_question) and finished-turn marker/deltas
//
// Always writes a valid JSON object to stdout and never throws, so the agent loop is never blocked.

const fs = require('fs')
const os = require('os')
const path = require('path')

const WORK_LEASE_MS = 90 * 1000
const ERROR_HOLD_MS = 5 * 1000
const DONE_HOLD_MS = 6 * 1000
const PROUD_AFTER_MS = 20 * 1000

function whaleDir() {
  if (process.env.ANTIGRAVITY_WHALE_DIR) return process.env.ANTIGRAVITY_WHALE_DIR
  return path.join(os.homedir(), '.gemini', 'antigravity', 'whale')
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch (_) {
    return null
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  try {
    fs.renameSync(tmp, file)
  } catch (_) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2))
    try {
      fs.unlinkSync(tmp)
    } catch (__) {}
  }
}

function safeId(id) {
  const clean = String(id || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  return clean.slice(0, 96) || 'default'
}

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

function isWaitTool(toolName) {
  const name = String(toolName || '').toLowerCase()
  return name === 'ask_question' || name === 'exitplanmode'
}

function isToolError(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (payload.isError === true || payload.error || payload.toolError) return true
  const resp = payload.toolResponse || payload.toolResult || payload.response
  if (resp && typeof resp === 'object' && (resp.isError === true || resp.error)) return true
  return false
}

// Extracts rounded percentUsed readings keyed by "<groupId>:<kind>" from usage.json if present.
function readUsagePercents(dir) {
  const usage = readJson(path.join(dir, 'usage.json'))
  if (!usage || typeof usage !== 'object') return {}
  const out = {}
  if (Array.isArray(usage.groups)) {
    for (let i = 0; i < usage.groups.length; i++) {
      const g = usage.groups[i]
      if (!g || !Array.isArray(g.limits)) continue
      for (let j = 0; j < g.limits.length; j++) {
        const l = g.limits[j]
        if (l && typeof l.percentUsed === 'number') {
          out[`${g.id || 'group'}:${l.kind || 'five_hour'}`] = Math.round(l.percentUsed)
        }
      }
    }
  } else if (Array.isArray(usage.limits)) {
    for (let i = 0; i < usage.limits.length; i++) {
      const l = usage.limits[i]
      if (l && typeof l.percentUsed === 'number') {
        out[l.kind || 'five_hour'] = Math.round(l.percentUsed)
      }
    }
  }
  return out
}

function updateState(dir, { now, convId, modelName, activity }) {
  const stateFile = path.join(dir, 'state.json')
  const prev = readJson(stateFile) || {}
  const next = {
    ...prev,
    updatedAt: now,
    conversationId: convId,
  }
  if (modelName) {
    const shouldWriteModel =
      modelName.toLowerCase() !== 'auto' || !prev.modelName || prev.conversationId !== convId
    if (shouldWriteModel) next.modelName = modelName
  }
  if (activity) {
    const prevAct = prev.activity || {}
    const sameWork = prevAct.state === activity.state && prevAct.until > now
    next.activity = {
      ...activity,
      startedAt: activity.startedAt || (sameWork ? prevAct.startedAt || prevAct.updatedAt : now),
      updatedAt: now,
      eventId: `${activity.event || 'ev'}-${now}-${Math.random().toString(36).slice(2, 7)}`,
    }
  }
  writeJson(stateFile, next)
}

function handleEvent(payload, now) {
  const dir = whaleDir()
  const event = payload && payload.hookEventName ? String(payload.hookEventName) : ''
  const convId = safeId(payload && payload.conversationId)
  const modelName = payload && typeof payload.modelName === 'string' ? payload.modelName.trim() : ''

  const sessionFile = path.join(dir, 'sessions', `${convId}.json`)
  const session = readJson(sessionFile) || {
    updatedAt: 0,
    host: 'antigravity',
    wait: null,
    turn: null,
    turnStart: null,
  }
  session.host = 'antigravity'

  if (event === 'SessionStart') {
    session.wait = null
    session.turnStart = null
    session.updatedAt = now
    writeJson(sessionFile, session)
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: { state: 'wave', event, until: now + DONE_HOLD_MS, errorUntil: 0 },
    })
    return {}
  }

  if (event === 'PreInvocation') {
    const inv = typeof payload.invocationNum === 'number' ? payload.invocationNum : 0
    if (!session.turnStart || inv <= 1) {
      session.turnStart = { at: now, percents: readUsagePercents(dir) }
      session.updatedAt = now
      writeJson(sessionFile, session)
    }
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: { state: 'thinking', event, until: now + WORK_LEASE_MS, errorUntil: 0 },
    })
    return {}
  }

  if (event === 'PreToolUse') {
    const rawToolName = payload && payload.toolCall && payload.toolCall.name ? String(payload.toolCall.name) : ''
    const toolName = rawToolName || 'ask_question'
    if (isWaitTool(toolName)) {
      session.wait = { kind: 'question', tool: toolName, since: now }
      session.updatedAt = now
      writeJson(sessionFile, session)
    }
    const action = classifyToolAction(toolName)
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: {
        state: action,
        event,
        tool: toolName,
        until: now + WORK_LEASE_MS,
        errorUntil: 0,
      },
    })
    return { decision: 'allow' }
  }

  if (event === 'PostToolUse') {
    const rawToolName = payload && payload.toolCall && payload.toolCall.name ? String(payload.toolCall.name) : ''
    if (session.wait && (!rawToolName || isWaitTool(rawToolName))) {
      session.wait = null
      session.updatedAt = now
      writeJson(sessionFile, session)
    }
    const errored = isToolError(payload)
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: {
        state: errored ? 'sweat' : classifyToolAction(rawToolName || 'thinking'),
        event,
        tool: rawToolName || undefined,
        until: now + WORK_LEASE_MS,
        errorUntil: errored ? now + ERROR_HOLD_MS : 0,
      },
    })
    return {}
  }

  if (event === 'PostInvocation') {
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: { state: 'thinking', event, until: now + WORK_LEASE_MS, errorUntil: 0 },
    })
    return {}
  }

  if (event === 'Stop') {
    session.wait = null
    const reason = String(payload.terminationReason || '')
    const turnStartedAt = session.turnStart && typeof session.turnStart.at === 'number' ? session.turnStart.at : 0
    const before = session.turnStart && session.turnStart.percents ? session.turnStart.percents : null
    session.turnStart = null

    const cleanStop = reason === 'NO_TOOL_CALL' || reason === ''
    if (cleanStop) {
      const after = readUsagePercents(dir)
      const deltas = {}
      if (before) {
        const keys = Object.keys(after)
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i]
          if (typeof before[k] === 'number' && after[k] >= before[k]) {
            deltas[k] = after[k] - before[k]
          }
        }
      }
      const execNum = typeof payload.executionNum === 'number' ? payload.executionNum : 0
      session.turn = {
        id: `ag-${now}-${execNum}`,
        at: now,
        deltas: deltas,
        modelName: modelName || null,
        host: 'antigravity',
      }
    }
    session.updatedAt = now
    writeJson(sessionFile, session)

    const longTurn = turnStartedAt > 0 && now - turnStartedAt >= PROUD_AFTER_MS
    const failedStop = !cleanStop && /error|fail|abort|cancel/i.test(reason)
    updateState(dir, {
      now,
      convId,
      modelName,
      activity: failedStop
        ? { state: 'error', event, until: now + ERROR_HOLD_MS, errorUntil: now + ERROR_HOLD_MS }
        : { state: longTurn ? 'proud' : 'done', event, until: now + DONE_HOLD_MS, errorUntil: 0 },
    })
    return {}
  }

  if (modelName) {
    updateState(dir, { now, convId, modelName })
  }
  return {}
}

function main() {
  let raw = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    raw += chunk
  })
  process.stdin.on('end', () => {
    let result = {}
    try {
      const payload = raw.trim() ? JSON.parse(raw) : {}
      result = handleEvent(payload, Date.now())
    } catch (_) {
      result = {}
    }
    process.stdout.write(`${JSON.stringify(result)}\n`)
  })
}

if (require.main === module) {
  main()
}

module.exports = { handleEvent, readUsagePercents, classifyToolAction }
