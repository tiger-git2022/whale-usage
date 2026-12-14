// Multi-device Antigravity quota & per-conversation usage history storage and analytics engine.
//
// Zero-conflict sync design (OneDrive / Syncthing / iCloud friendly):
//   <historyDir>/devices/<deviceId>/device.json           device display name & metadata (owned by that device)
//   <historyDir>/devices/<deviceId>/quota-YYYY-MM.jsonl   append-only quota snapshots (UTC month)
//   <historyDir>/devices/<deviceId>/tasks-YYYY-MM.jsonl   append-only per-conversation token deltas (UTC month)
//
// Each computer writes ONLY inside its own devices/<deviceId>/ folder, while reads merge all devices
// under <historyDir>/devices/ to deduplicate shared account quota pools and attribute quota deltas
// across devices and conversations.

const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const UNATTRIBUTED_DEVICE_ID = '__unattributed__'
const UNATTRIBUTED_CID = '__unattributed__'
const SAME_RESET_TOLERANCE_MS = 90 * 1000
const EXPIRED_RESET_TOLERANCE_MS = 2 * 60 * 1000
const STALE_CROSS_DEVICE_MS = 6 * 60 * 1000
const BASELINE_STALE_MS = 2 * 60 * 1000
const MATCH_LOOKBACK_MS = 15 * 1000
const MATCH_LOOKAHEAD_MS = 15 * 1000
const CACHE_LAG_FALLBACK_MS = 3 * 60 * 1000
const FALLBACK_LOOKAHEAD_MS = 75 * 1000
const DEVICE_META_REFRESH_MS = 10 * 60 * 1000
const PRE_RANGE_LOOKBACK_MS = 48 * 60 * 60 * 1000
const CYCLE_DISCOVERY_LOOKBACK_MS = 35 * 24 * 60 * 60 * 1000
const FIVE_HOUR_MS = 5 * 60 * 60 * 1000
const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000

const GROUP_DISPLAY = {
  gemini: { id: 'gemini', label: 'Gemini 模型', shortLabel: 'Gem', color: 'gemini', order: 0 },
  gemini_argon: { id: 'gemini_argon', label: 'Gemini 4 Argon', shortLabel: 'Argon', color: 'flash', order: 1 },
  gemini_pro: { id: 'gemini_pro', label: 'Gemini Pro', shortLabel: 'Pro', color: 'gemini', order: 0 },
  gemini_flash: { id: 'gemini_flash', label: 'Gemini Flash', shortLabel: 'Flash', color: 'flash', order: 1 },
  claude: { id: 'claude', label: 'Claude 模型', shortLabel: 'Cla', color: 'claude', order: 2 },
  other: { id: 'other', label: '其他模型', shortLabel: 'Other', color: 'other', order: 9 },
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function safeSegment(value, fallback = 'device') {
  const clean = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64)
  return clean || fallback
}

function generateDeviceId(hostname = os.hostname()) {
  const slug = String(hostname || 'pc')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20) || 'pc'
  const suffix = crypto.randomBytes(3).toString('hex')
  return `${slug}-${suffix}`
}

function defaultHistoryDir() {
  const base = process.env.ANTIGRAVITY_WHALE_DIR
    ? process.env.ANTIGRAVITY_WHALE_DIR
    : path.join(os.homedir(), '.gemini', 'antigravity', 'whale')
  return path.join(base, 'history')
}

function detectOneDriveDir() {
  const candidates = [
    process.env.OneDrive,
    process.env.OneDriveConsumer,
    process.env.OneDriveCommercial,
    path.join(os.homedir(), 'OneDrive'),
  ].filter(Boolean)
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir
    } catch {
      // ignore missing candidates
    }
  }
  return null
}

function utcMonthKey(ms) {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

function monthsOverlapping(startMs, endMs) {
  const start = new Date(startMs)
  const end = new Date(endMs)
  const keys = []
  let y = start.getUTCFullYear()
  let m = start.getUTCMonth()
  const endY = end.getUTCFullYear()
  const endM = end.getUTCMonth()
  while (y < endY || (y === endY && m <= endM)) {
    keys.push(`${y}-${String(m + 1).padStart(2, '0')}`)
    m += 1
    if (m >= 12) {
      m = 0
      y += 1
    }
    if (keys.length > 48) break
  }
  return keys
}

function deviceFolder(rootDir, deviceId) {
  return path.join(rootDir, 'devices', safeSegment(deviceId, 'device'))
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const text = JSON.stringify(data, null, 2)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, text)
  try {
    fs.renameSync(tmp, file)
  } catch {
    fs.writeFileSync(file, text)
    try {
      fs.unlinkSync(tmp)
    } catch {
      // ignore cleanup failure
    }
  }
}

function appendJsonl(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(obj)}\n`, 'utf8')
}

function readJsonSafe(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function readJsonlSafe(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object') rows.push(parsed)
    } catch {
      // Skip partial/corrupted lines (e.g., mid-sync cloud file)
    }
  }
  return rows
}

// Copies a single device's history folder when switching storage directory (e.g. moving into OneDrive).
function migrateDeviceHistory(fromRootDir, toRootDir, deviceId) {
  if (!fromRootDir || !toRootDir || !deviceId) return { copiedFiles: 0 }
  if (path.resolve(fromRootDir) === path.resolve(toRootDir)) return { copiedFiles: 0 }
  const srcDir = deviceFolder(fromRootDir, deviceId)
  if (!fs.existsSync(srcDir)) return { copiedFiles: 0 }
  const dstDir = deviceFolder(toRootDir, deviceId)
  fs.mkdirSync(dstDir, { recursive: true })

  let copiedFiles = 0
  let names = []
  try {
    names = fs.readdirSync(srcDir)
  } catch {
    return { copiedFiles: 0 }
  }
  for (const name of names) {
    if (!name.endsWith('.json') && !name.endsWith('.jsonl')) continue
    const srcFile = path.join(srcDir, name)
    const dstFile = path.join(dstDir, name)
    try {
      if (!fs.existsSync(dstFile)) {
        fs.copyFileSync(srcFile, dstFile)
        copiedFiles += 1
      } else if (name.endsWith('.jsonl')) {
        // Merge unique JSONL lines if both exist
        const existing = new Set(
          fs
            .readFileSync(dstFile, 'utf8')
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean),
        )
        const extra = fs
          .readFileSync(srcFile, 'utf8')
          .split(/\r?\n/)
          .map(l => l.trim())
          .filter(l => l && !existing.has(l))
        if (extra.length > 0) {
          fs.appendFileSync(dstFile, `${extra.join('\n')}\n`, 'utf8')
          copiedFiles += 1
        }
      }
    } catch {
      // ignore individual file errors
    }
  }
  return { copiedFiles }
}

function compactQuotaGroups(usage, now = null) {
  if (!usage || !Array.isArray(usage.groups) || usage.groups.length === 0) return null
  const out = {}
  for (const g of usage.groups) {
    if (!g || !g.id || !Array.isArray(g.limits)) continue
    const limits = {}
    for (const l of g.limits) {
      if (!l || typeof l.percentUsed !== 'number' || !Number.isFinite(l.percentUsed)) continue
      const resetsAt = l.resetsAt ? String(l.resetsAt) : null
      // Drop stale cached limits whose reset window already expired (e.g. laptop waking from sleep
      // before language_server refreshes quota from the server).
      if (resetsAt && typeof now === 'number' && Number.isFinite(now)) {
        const rMs = Date.parse(resetsAt)
        if (!Number.isNaN(rMs) && rMs < now - EXPIRED_RESET_TOLERANCE_MS) continue
      }
      const kind = l.kind || 'five_hour'
      limits[kind] = {
        p: round1(Math.max(0, Math.min(100, l.percentUsed))),
        ...(resetsAt ? { r: resetsAt } : {}),
      }
    }
    if (Object.keys(limits).length > 0) {
      out[g.id] = {
        label: g.label || GROUP_DISPLAY[g.id]?.label || g.id,
        limits,
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function quotaSignature(groups) {
  if (!groups) return ''
  return Object.keys(groups)
    .sort()
    .map(gid => {
      const lim = groups[gid].limits || {}
      const parts = Object.keys(lim)
        .sort()
        .map(k => `${k}=${lim[k].p}@${lim[k].r || ''}`)
        .join(',')
      return `${gid}[${parts}]`
    })
    .join('|')
}

function cloneByGroup(byGroup) {
  const out = {}
  if (!byGroup || typeof byGroup !== 'object') return out
  for (const [gid, v] of Object.entries(byGroup)) {
    if (!v || typeof v !== 'object') continue
    out[gid] = {
      calls: Number(v.calls) || 0,
      inputTokens: Number(v.inputTokens ?? v.in) || 0,
      cacheReadTokens: Number(v.cacheReadTokens ?? v.cr) || 0,
      cacheCreationTokens: Number(v.cacheCreationTokens ?? v.cc) || 0,
      outputTokens: Number(v.outputTokens ?? v.out) || 0,
    }
  }
  return out
}

function compactByGroup(byGroup) {
  const out = {}
  for (const [gid, v] of Object.entries(byGroup || {})) {
    const calls = Number(v.calls) || 0
    const input = Number(v.inputTokens ?? v.in) || 0
    const cr = Number(v.cacheReadTokens ?? v.cr) || 0
    const cc = Number(v.cacheCreationTokens ?? v.cc) || 0
    const output = Number(v.outputTokens ?? v.out) || 0
    if (calls <= 0 && input <= 0 && cr <= 0 && cc <= 0 && output <= 0) continue
    out[gid] = { calls, in: input, cr, cc, out: output }
  }
  return out
}

function diffByGroup(prevByGroup, currByGroup) {
  const delta = {}
  let totalDeltaTokens = 0
  let totalDeltaCalls = 0
  for (const [gid, curr] of Object.entries(currByGroup || {})) {
    const prev = prevByGroup?.[gid] || {}
    const dCalls = Math.max(0, (Number(curr.calls) || 0) - (Number(prev.calls) || 0))
    const dIn = Math.max(0, (Number(curr.inputTokens ?? curr.in) || 0) - (Number(prev.inputTokens ?? prev.in) || 0))
    const dCr = Math.max(0, (Number(curr.cacheReadTokens ?? curr.cr) || 0) - (Number(prev.cacheReadTokens ?? prev.cr) || 0))
    const dCc = Math.max(0, (Number(curr.cacheCreationTokens ?? curr.cc) || 0) - (Number(prev.cacheCreationTokens ?? prev.cc) || 0))
    const dOut = Math.max(0, (Number(curr.outputTokens ?? curr.out) || 0) - (Number(prev.outputTokens ?? prev.out) || 0))
    const sum = dIn + dCr + dCc + dOut
    if (sum > 0 || dCalls > 0) {
      delta[gid] = { calls: dCalls, in: dIn, cr: dCr, cc: dCc, out: dOut }
      totalDeltaTokens += sum
      totalDeltaCalls += dCalls
    }
  }
  return { delta, totalDeltaTokens, totalDeltaCalls }
}

// Stateful recorder owned by the main process for the local machine.
function createHistoryRecorder({ getDir, getDevice, log } = {}) {
  let activeKey = ''
  let lastQuotaSig = ''
  let deviceMetaWrittenAt = 0
  let lastDeviceName = ''
  const taskCheckpoints = new Map() // cascadeId -> { calls, totalTokens, byGroup }

  function resolveContext() {
    const rootDir = (typeof getDir === 'function' ? getDir() : null) || defaultHistoryDir()
    const dev = (typeof getDevice === 'function' ? getDevice() : null) || {}
    const deviceId = safeSegment(dev.deviceId || os.hostname(), 'device')
    const deviceName = String(dev.deviceName || os.hostname() || deviceId).trim() || deviceId
    return { rootDir, deviceId, deviceName }
  }

  // Seeds lastQuotaSig & taskCheckpoints from the latest JSONL files of this device so restarts
  // never duplicate the previous quota snapshot or re-emit old task totals as fresh deltas.
  function seedIfNeeded(rootDir, deviceId) {
    const key = `${path.resolve(rootDir)}::${deviceId}`
    if (key === activeKey) return
    activeKey = key
    lastQuotaSig = ''
    deviceMetaWrittenAt = 0
    taskCheckpoints.clear()

    const dir = deviceFolder(rootDir, deviceId)
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }

    const quotaFiles = names.filter(n => /^quota-\d{4}-\d{2}\.jsonl$/.test(n)).sort()
    if (quotaFiles.length > 0) {
      const rows = readJsonlSafe(path.join(dir, quotaFiles[quotaFiles.length - 1]))
      if (rows.length > 0) {
        const last = rows[rows.length - 1]
        if (last?.g) lastQuotaSig = quotaSignature(last.g)
      }
    }

    const taskFiles = names.filter(n => /^tasks-\d{4}-\d{2}\.jsonl$/.test(n)).sort().slice(-2)
    for (const file of taskFiles) {
      const rows = readJsonlSafe(path.join(dir, file))
      for (const row of rows) {
        if (!row?.cid || !row.byGroup) continue
        taskCheckpoints.set(row.cid, {
          calls: Number(row.calls) || 0,
          totalTokens:
            (Number(row.tot?.in) || 0) +
            (Number(row.tot?.cr) || 0) +
            (Number(row.tot?.cc) || 0) +
            (Number(row.tot?.out) || 0),
          byGroup: cloneByGroup(row.byGroup),
        })
      }
    }
  }

  function writeDeviceMeta(rootDir, deviceId, deviceName, now, force = false) {
    if (!force && deviceMetaWrittenAt > 0 && lastDeviceName === deviceName && now - deviceMetaWrittenAt < DEVICE_META_REFRESH_MS) {
      return
    }
    try {
      writeJsonAtomic(path.join(deviceFolder(rootDir, deviceId), 'device.json'), {
        deviceId,
        name: deviceName,
        hostname: os.hostname(),
        platform: process.platform,
        updatedAt: now,
      })
      deviceMetaWrittenAt = now
      lastDeviceName = deviceName
    } catch (err) {
      if (log?.warn) log.warn('antigravity history: could not write device.json:', err.message)
    }
  }

  function touchDevice(now = Date.now()) {
    const { rootDir, deviceId, deviceName } = resolveContext()
    seedIfNeeded(rootDir, deviceId)
    writeDeviceMeta(rootDir, deviceId, deviceName, now, true)
  }

  function recordQuota(usage, { source = 'native', now = Date.now() } = {}) {
    const groups = compactQuotaGroups(usage, now)
    if (!groups) return false
    const { rootDir, deviceId, deviceName } = resolveContext()
    seedIfNeeded(rootDir, deviceId)
    const sig = quotaSignature(groups)
    if (sig === lastQuotaSig) return false
    try {
      writeDeviceMeta(rootDir, deviceId, deviceName, now)
      const file = path.join(deviceFolder(rootDir, deviceId), `quota-${utcMonthKey(now)}.jsonl`)
      appendJsonl(file, { t: now, d: deviceId, src: source || 'native', g: groups })
      lastQuotaSig = sig
      return true
    } catch (err) {
      if (log?.warn) log.warn('antigravity history: could not append quota record:', err.message)
      return false
    }
  }

  function recordTasks(tasks, { now = Date.now() } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) return 0
    const { rootDir, deviceId, deviceName } = resolveContext()
    seedIfNeeded(rootDir, deviceId)

    let written = 0
    const file = path.join(deviceFolder(rootDir, deviceId), `tasks-${utcMonthKey(now)}.jsonl`)
    for (const task of tasks) {
      if (!task?.cascadeId || !task.cumulative || !(task.cumulative.calls > 0)) continue
      const cum = task.cumulative
      const currByGroup = cloneByGroup(cum.byGroup)
      const prev = taskCheckpoints.get(task.cascadeId)

      let entry = null
      if (!prev) {
        const isHistorical = task.lastModifiedMs > 0 && now - task.lastModifiedMs > BASELINE_STALE_MS
        const deltaInfo = isHistorical ? { delta: {}, totalDeltaTokens: 0, totalDeltaCalls: 0 } : diffByGroup({}, currByGroup)
        entry = {
          t: now,
          d: deviceId,
          cid: task.cascadeId,
          ...(task.parentCascadeId ? { parent: task.parentCascadeId } : {}),
          title: task.title || task.cascadeId.slice(0, 8),
          ws: task.workspace || '',
          model: task.modelLabel || task.model || '',
          calls: cum.calls,
          dCalls: deltaInfo.totalDeltaCalls,
          ...(isHistorical ? { baseline: true } : {}),
          tot: {
            in: cum.inputTokens || 0,
            cr: cum.cacheReadTokens || 0,
            cc: cum.cacheCreationTokens || 0,
            out: cum.outputTokens || 0,
          },
          byGroup: compactByGroup(currByGroup),
          dByGroup: deltaInfo.delta,
        }
      } else {
        const { delta, totalDeltaTokens, totalDeltaCalls } = diffByGroup(prev.byGroup, currByGroup)
        if (totalDeltaTokens > 0 || totalDeltaCalls > 0) {
          entry = {
            t: now,
            d: deviceId,
            cid: task.cascadeId,
            ...(task.parentCascadeId ? { parent: task.parentCascadeId } : {}),
            title: task.title || task.cascadeId.slice(0, 8),
            ws: task.workspace || '',
            model: task.modelLabel || task.model || '',
            calls: cum.calls,
            dCalls: totalDeltaCalls,
            tot: {
              in: cum.inputTokens || 0,
              cr: cum.cacheReadTokens || 0,
              cc: cum.cacheCreationTokens || 0,
              out: cum.outputTokens || 0,
            },
            byGroup: compactByGroup(currByGroup),
            dByGroup: delta,
          }
        }
      }

      if (entry) {
        try {
          writeDeviceMeta(rootDir, deviceId, deviceName, now)
          appendJsonl(file, entry)
          written += 1
        } catch (err) {
          if (log?.warn) log.warn('antigravity history: could not append task record:', err.message)
        }
      }

      taskCheckpoints.set(task.cascadeId, {
        calls: cum.calls,
        totalTokens: cum.totalTokens || 0,
        byGroup: currByGroup,
      })
    }
    return written
  }

  function resetCache() {
    activeKey = ''
    lastQuotaSig = ''
    deviceMetaWrittenAt = 0
    taskCheckpoints.clear()
  }

  return { recordQuota, recordTasks, touchDevice, resetCache }
}

// ---------- Cross-device aggregation & attribution ----------

function sameResetWindow(r1, r2, p1, p2) {
  const t1 = r1 ? Date.parse(r1) : NaN
  const t2 = r2 ? Date.parse(r2) : NaN
  if (!Number.isNaN(t1) && !Number.isNaN(t2)) {
    return Math.abs(t1 - t2) <= SAME_RESET_TOLERANCE_MS
  }
  if (p2 >= p1) return true
  if (p2 === 0) return false
  // Without both reset timestamps, avoid treating minor dips/jitter as a full window reset.
  return !(p1 - p2 >= 15 && p2 < p1 * 0.5)
}

function groupInfoFor(id, labelOverride) {
  const base = GROUP_DISPLAY[id] || {
    id,
    label: labelOverride || id,
    shortLabel: (labelOverride || id).slice(0, 5),
    color: 'other',
    order: 8,
  }
  return {
    id: base.id,
    label: labelOverride || base.label,
    shortLabel: base.shortLabel,
    color: base.color,
    order: base.order,
  }
}

function mapTaskGroupToQuotaGroup(taskGroupId, knownQuotaGroups) {
  if (knownQuotaGroups.has(taskGroupId)) return taskGroupId
  if (
    (taskGroupId === 'gemini_argon' || taskGroupId === 'gemini_pro' || taskGroupId === 'gemini_flash') &&
    knownQuotaGroups.has('gemini')
  ) {
    return 'gemini'
  }
  if (taskGroupId === 'other' && knownQuotaGroups.size === 1) {
    return [...knownQuotaGroups][0]
  }
  return taskGroupId
}

function tokenWeight(d) {
  const inp = Number(d.in) || 0
  const cr = Number(d.cr) || 0
  const cc = Number(d.cc) || 0
  const out = Number(d.out) || 0
  const weighted = inp * 1.0 + cc * 1.25 + cr * 0.1 + out * 5.0
  if (weighted > 0) return weighted
  return Number(d.calls) || 0
}

function loadAllDevicesData(rootDir, startMs, endMs) {
  const devicesRoot = path.join(rootDir, 'devices')
  const devices = new Map() // deviceId -> { deviceId, name, hostname, updatedAt }
  const quotaEvents = []
  const taskEvents = []

  let dirs = []
  try {
    dirs = fs.readdirSync(devicesRoot, { withFileTypes: true }).filter(d => d.isDirectory())
  } catch {
    return { devices, quotaEvents, taskEvents }
  }

  const wantedMonths = new Set(monthsOverlapping(Math.max(0, startMs - PRE_RANGE_LOOKBACK_MS), endMs + 24 * 60 * 60 * 1000))

  for (const dirent of dirs) {
    const dirId = dirent.name
    const dirPath = path.join(devicesRoot, dirId)
    const meta = readJsonSafe(path.join(dirPath, 'device.json'))
    const deviceId = safeSegment(meta?.deviceId || dirId, dirId)
    devices.set(deviceId, {
      deviceId,
      name: String(meta?.name || meta?.hostname || deviceId).trim() || deviceId,
      hostname: meta?.hostname || '',
      updatedAt: Number(meta?.updatedAt) || 0,
    })

    let files = []
    try {
      files = fs.readdirSync(dirPath)
    } catch {
      continue
    }

    for (const name of files) {
      const qm = name.match(/^quota-(\d{4}-\d{2})\.jsonl$/)
      if (qm && wantedMonths.has(qm[1])) {
        const rows = readJsonlSafe(path.join(dirPath, name))
        for (const r of rows) {
          if (typeof r.t === 'number' && r.g && typeof r.g === 'object') {
            quotaEvents.push({ ...r, d: safeSegment(r.d || deviceId, deviceId) })
          }
        }
        continue
      }
      const tm = name.match(/^tasks-(\d{4}-\d{2})\.jsonl$/)
      if (tm && wantedMonths.has(tm[1])) {
        const rows = readJsonlSafe(path.join(dirPath, name))
        for (const r of rows) {
          if (typeof r.t === 'number' && r.cid) {
            taskEvents.push({ ...r, d: safeSegment(r.d || deviceId, deviceId) })
          }
        }
      }
    }
  }

  quotaEvents.sort((a, b) => a.t - b.t)
  taskEvents.sort((a, b) => a.t - b.t)
  return { devices, quotaEvents, taskEvents }
}

// Computes deduplicated account-wide quota delta intervals across all synced devices.
// Filters stale expired / backward-reset cache snapshots (e.g. a sleeping computer waking up with
// an old language_server cache) and removes temporary server-side overshoots via a backward running
// minimum within each reset window so subsequent real usage is never swallowed.
function computeQuotaIntervals(quotaEvents) {
  const rawPoints = new Map() // `${groupId}:${kind}` -> [{ t, p, r, rMs, d }]
  const groupLabels = new Map()
  const knownQuotaGroups = new Set()

  for (const ev of quotaEvents) {
    for (const [groupId, gData] of Object.entries(ev.g || {})) {
      if (!gData || typeof gData !== 'object') continue
      knownQuotaGroups.add(groupId)
      if (gData.label) groupLabels.set(groupId, gData.label)
      const limits = gData.limits || {}
      for (const [kind, lim] of Object.entries(limits)) {
        if (!lim || typeof lim.p !== 'number' || !Number.isFinite(lim.p)) continue
        const r = lim.r || null
        const rMs = r ? Date.parse(r) : NaN
        // Skip readings whose reset window already expired before the sample was captured.
        if (!Number.isNaN(rMs) && rMs < ev.t - EXPIRED_RESET_TOLERANCE_MS) continue

        const key = `${groupId}:${kind}`
        let pts = rawPoints.get(key)
        if (!pts) {
          pts = []
          rawPoints.set(key, pts)
        }
        const last = pts[pts.length - 1]
        if (last) {
          // A quota reset timestamp never legitimately moves backwards; ignore stale older-window caches.
          if (!Number.isNaN(last.rMs) && !Number.isNaN(rMs) && rMs < last.rMs - SAME_RESET_TOLERANCE_MS) {
            continue
          }
          // Ignore short cross-device stale-cache lower readings within the same window (each client
          // caches RetrieveUserQuotaSummary for ~5 minutes).
          const bothSameWindow =
            (!Number.isNaN(last.rMs) && !Number.isNaN(rMs) && Math.abs(last.rMs - rMs) <= SAME_RESET_TOLERANCE_MS) ||
            (Number.isNaN(last.rMs) && Number.isNaN(rMs))
          if (bothSameWindow && last.d !== ev.d && ev.t - last.t < STALE_CROSS_DEVICE_MS && lim.p < last.p) {
            continue
          }
        }
        pts.push({ t: ev.t, p: lim.p, r, rMs, d: ev.d })
      }
    }
  }

  const streams = new Map() // `${groupId}:${kind}` -> { prev, intervals }
  for (const [key, pts] of rawPoints.entries()) {
    const sep = key.lastIndexOf(':')
    const groupId = key.slice(0, sep)
    const kind = key.slice(sep + 1)

    // Partition cleaned points into monotonically advancing reset windows.
    const windows = []
    for (const pt of pts) {
      const cur = windows[windows.length - 1]
      if (!cur) {
        windows.push({ r: pt.r, rMs: pt.rMs, pts: [pt] })
        continue
      }
      const prevPt = cur.pts[cur.pts.length - 1]
      if (sameResetWindow(cur.r, pt.r, prevPt.p, pt.p)) {
        cur.pts.push(pt)
        if (Number.isNaN(cur.rMs) && !Number.isNaN(pt.rMs)) {
          cur.r = pt.r
          cur.rMs = pt.rMs
        }
      } else {
        windows.push({ r: pt.r, rMs: pt.rMs, pts: [pt] })
      }
    }

    const intervals = []
    for (let wi = 0; wi < windows.length; wi++) {
      const win = windows[wi]
      const wPts = win.pts
      // Backward running minimum turns temporary server-side overshoots (which later settle down)
      // into a clean monotonic cumulative curve whose sum exactly equals net settled usage.
      const settled = new Array(wPts.length)
      settled[wPts.length - 1] = wPts[wPts.length - 1].p
      for (let i = wPts.length - 2; i >= 0; i--) {
        settled[i] = Math.min(wPts[i].p, settled[i + 1])
      }

      if (wi > 0 && settled[0] > 0) {
        const prevWin = windows[wi - 1]
        const prevLast = prevWin.pts[prevWin.pts.length - 1]
        const fromT =
          !Number.isNaN(prevWin.rMs) && prevWin.rMs <= wPts[0].t ? Math.max(prevLast.t, prevWin.rMs) : prevLast.t
        intervals.push({
          fromT,
          toT: wPts[0].t,
          groupId,
          kind,
          delta: round2(settled[0]),
          afterP: settled[0],
          resetsAt: wPts[0].r || win.r,
          observedBy: wPts[0].d,
          isReset: true,
        })
      }

      let prevP = settled[0]
      let prevT = wPts[0].t
      for (let i = 1; i < wPts.length; i++) {
        if (settled[i] > prevP) {
          const delta = round2(settled[i] - prevP)
          if (delta > 0) {
            intervals.push({
              fromT: prevT,
              toT: wPts[i].t,
              groupId,
              kind,
              delta,
              afterP: settled[i],
              resetsAt: wPts[i].r || win.r,
              observedBy: wPts[i].d,
              isReset: false,
            })
          }
          prevP = settled[i]
          prevT = wPts[i].t
        }
      }
    }

    const lastPt = pts[pts.length - 1]
    streams.set(key, {
      prev: lastPt ? { t: lastPt.t, p: lastPt.p, r: lastPt.r, d: lastPt.d } : null,
      intervals,
    })
  }

  return { streams, groupLabels, knownQuotaGroups }
}

function buildTimeBuckets(startMs, endMs, bucketMode = 'auto') {
  const spanMs = Math.max(1, endMs - startMs)
  const useHour = bucketMode === 'hour' || (bucketMode === 'auto' && spanMs <= 48 * 60 * 60 * 1000)
  const buckets = []

  if (useHour) {
    const cur = new Date(startMs)
    cur.setMinutes(0, 0, 0)
    while (cur.getTime() < endMs) {
      const bStart = cur.getTime()
      const next = new Date(bStart + 60 * 60 * 1000)
      const bEnd = next.getTime()
      const hh = String(cur.getHours()).padStart(2, '0')
      const mm = String(cur.getMonth() + 1).padStart(2, '0')
      const dd = String(cur.getDate()).padStart(2, '0')
      buckets.push({
        key: `${cur.getFullYear()}-${mm}-${dd} ${hh}:00`,
        label: spanMs > 25 * 60 * 60 * 1000 ? `${mm}/${dd} ${hh}时` : `${hh}:00`,
        shortLabel: `${hh}:00`,
        startMs: bStart,
        endMs: bEnd,
        total: 0,
        fiveHour: 0,
        sevenDay: 0,
        tokens: 0,
        byGroup: {},
        byDevice: {},
      })
      cur.setTime(bEnd)
      if (buckets.length >= 96) break
    }
  } else {
    const cur = new Date(startMs)
    cur.setHours(0, 0, 0, 0)
    while (cur.getTime() < endMs) {
      const bStart = cur.getTime()
      const next = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1)
      const bEnd = next.getTime()
      const mm = String(cur.getMonth() + 1).padStart(2, '0')
      const dd = String(cur.getDate()).padStart(2, '0')
      buckets.push({
        key: `${cur.getFullYear()}-${mm}-${dd}`,
        label: `${mm}/${dd}`,
        shortLabel: `${mm}/${dd}`,
        startMs: bStart,
        endMs: bEnd,
        total: 0,
        fiveHour: 0,
        sevenDay: 0,
        tokens: 0,
        byGroup: {},
        byDevice: {},
      })
      cur.setTime(bEnd)
      if (buckets.length >= 120) break
    }
  }

  return { buckets, granularity: useHour ? 'hour' : 'day' }
}

function findBucket(buckets, ts) {
  let lo = 0
  let hi = buckets.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const b = buckets[mid]
    if (ts < b.startMs) hi = mid - 1
    else if (ts >= b.endMs) lo = mid + 1
    else return b
  }
  return null
}

// Discovers the latest valid 5-hour and weekly reset timestamps from recent quota history
// (independent of the currently selected view range) and builds reset-aligned cycle presets.
function buildResetCycles(rootDir, { now = Date.now(), groupId = 'all' } = {}) {
  const { quotaEvents } = loadAllDevicesData(rootDir, Math.max(0, now - CYCLE_DISCOVERY_LOOKBACK_MS), now)
  const latestByGroup = new Map() // groupId -> { five_hour: { t, rMs }, seven_day: { t, rMs } }

  for (const ev of quotaEvents) {
    for (const [gid, gData] of Object.entries(ev.g || {})) {
      if (!gData || typeof gData !== 'object') continue
      const limits = gData.limits || {}
      for (const kind of ['five_hour', 'seven_day']) {
        const lim = limits[kind]
        if (!lim?.r) continue
        const rMs = Date.parse(lim.r)
        if (Number.isNaN(rMs) || rMs < ev.t - EXPIRED_RESET_TOLERANCE_MS) continue
        let slot = latestByGroup.get(gid)
        if (!slot) {
          slot = {}
          latestByGroup.set(gid, slot)
        }
        const prev = slot[kind]
        if (!prev || rMs > prev.rMs + SAME_RESET_TOLERANCE_MS || (Math.abs(rMs - prev.rMs) <= SAME_RESET_TOLERANCE_MS && ev.t >= prev.t)) {
          slot[kind] = { t: ev.t, rMs }
        }
      }
    }
  }

  const pickKind = kind => {
    if (groupId && groupId !== 'all') {
      const hit = latestByGroup.get(groupId)?.[kind]
      return hit ? { groupId, ...hit } : null
    }
    if (latestByGroup.get('gemini')?.[kind]) {
      return { groupId: 'gemini', ...latestByGroup.get('gemini')[kind] }
    }
    let best = null
    for (const [gid, slot] of latestByGroup.entries()) {
      const cur = slot[kind]
      if (!cur) continue
      if (!best || cur.t > best.t) best = { groupId: gid, ...cur }
    }
    return best
  }

  const weekly = pickKind('seven_day')
  const fiveHour = pickKind('five_hour')

  const items = []
  let weeklyAnchorMs = null
  let fiveHourAnchorMs = null

  if (fiveHour) {
    let rMs = fiveHour.rMs
    while (rMs < now) rMs += FIVE_HOUR_MS
    fiveHourAnchorMs = rMs
    items.push({
      id: 'curr_5h',
      kind: 'five_hour',
      label: '本 5h 周期',
      startMs: rMs - FIVE_HOUR_MS,
      endMs: now,
      displayEndMs: now,
      resetAt: rMs,
      isCurrent: true,
    })
  }

  if (weekly) {
    let rMs = weekly.rMs
    while (rMs < now) rMs += SEVEN_DAY_MS
    weeklyAnchorMs = rMs
    items.push(
      {
        id: 'curr_7d',
        kind: 'seven_day',
        label: '本周期（当前 7 天）',
        startMs: rMs - SEVEN_DAY_MS,
        endMs: now,
        displayEndMs: now,
        resetAt: rMs,
        isCurrent: true,
      },
      {
        id: 'prev_7d',
        kind: 'seven_day',
        label: '上个周期（上个 7 天）',
        startMs: rMs - 2 * SEVEN_DAY_MS,
        endMs: rMs - SEVEN_DAY_MS - 1,
        displayEndMs: rMs - SEVEN_DAY_MS,
        resetAt: rMs - SEVEN_DAY_MS,
        isCurrent: false,
      },
      {
        id: 'last_14d',
        kind: 'seven_day',
        label: '近 2 周期（14 天）',
        startMs: rMs - 2 * SEVEN_DAY_MS,
        endMs: now,
        displayEndMs: now,
        resetAt: rMs,
        isCurrent: true,
      },
      {
        id: 'prev2_7d',
        kind: 'seven_day',
        label: '上上个周期（再前 7 天）',
        startMs: rMs - 3 * SEVEN_DAY_MS,
        endMs: rMs - 2 * SEVEN_DAY_MS - 1,
        displayEndMs: rMs - 2 * SEVEN_DAY_MS,
        resetAt: rMs - 2 * SEVEN_DAY_MS,
        isCurrent: false,
      },
      {
        id: 'last_21d',
        kind: 'seven_day',
        label: '近 3 周期（21 天）',
        startMs: rMs - 3 * SEVEN_DAY_MS,
        endMs: now,
        displayEndMs: now,
        resetAt: rMs,
        isCurrent: true,
      },
      {
        id: 'last_28d',
        kind: 'seven_day',
        label: '近 4 周期（28 天）',
        startMs: rMs - 4 * SEVEN_DAY_MS,
        endMs: now,
        displayEndMs: now,
        resetAt: rMs,
        isCurrent: true,
      },
    )
  }

  return {
    hasWeeklyAnchor: Boolean(weeklyAnchorMs),
    hasFiveHourAnchor: Boolean(fiveHourAnchorMs),
    weeklyResetAt: weeklyAnchorMs,
    fiveHourResetAt: fiveHourAnchorMs,
    anchorGroupId: weekly?.groupId || fiveHour?.groupId || null,
    items,
  }
}

function buildUsageReport(rootDir, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const windowKind = options.windowKind === 'seven_day' ? 'seven_day' : 'five_hour'
  const deviceFilter = options.deviceId && options.deviceId !== 'all' ? String(options.deviceId) : 'all'
  const groupFilter = options.groupId && options.groupId !== 'all' ? String(options.groupId) : 'all'
  const currentDeviceId = options.currentDeviceId ? safeSegment(options.currentDeviceId, 'device') : ''
  const currentDeviceName = options.currentDeviceName || ''
  let bucketMode = options.bucketMode || 'auto'

  const cycles = buildResetCycles(rootDir, { now, groupId: groupFilter })
  const requestedCycleId = typeof options.cycleId === 'string' && options.cycleId ? options.cycleId : null
  const activeCycle = requestedCycleId ? cycles.items.find(c => c.id === requestedCycleId) || null : null

  let endMs = typeof options.endMs === 'number' ? options.endMs : now
  let startMs = typeof options.startMs === 'number' ? options.startMs : endMs - 24 * 60 * 60 * 1000
  if (activeCycle) {
    startMs = activeCycle.startMs
    endMs = activeCycle.endMs
    bucketMode = activeCycle.kind === 'five_hour' ? 'hour' : 'auto'
  }

  const { devices, quotaEvents, taskEvents } = loadAllDevicesData(rootDir, startMs, endMs)
  if (currentDeviceId && !devices.has(currentDeviceId)) {
    devices.set(currentDeviceId, {
      deviceId: currentDeviceId,
      name: currentDeviceName || os.hostname() || currentDeviceId,
      hostname: os.hostname(),
      updatedAt: 0,
    })
  }

  const { streams, groupLabels, knownQuotaGroups } = computeQuotaIntervals(quotaEvents)

  // Build conversation metadata catalog (titles, workspaces, models, parent relationships)
  const convCatalog = new Map() // `${deviceId}::${cid}` -> meta
  const deltaTaskEvents = [] // normalized task delta events with mapped groups

  for (const ev of taskEvents) {
    const rootCid = ev.parent || ev.cid
    const rootKey = `${ev.d}::${rootCid}`
    let meta = convCatalog.get(rootKey)
    if (!meta) {
      meta = {
        key: rootKey,
        deviceId: ev.d,
        cid: rootCid,
        title: ev.parent ? `任务 (${String(rootCid).slice(0, 8)})` : ev.title || String(rootCid).slice(0, 8),
        workspace: ev.ws || '',
        model: ev.model || '',
        lastActiveAt: ev.t,
      }
      convCatalog.set(rootKey, meta)
    }
    if (!ev.parent) {
      if (ev.title && !/^未命名任务/.test(ev.title)) meta.title = ev.title
      else if (ev.title && (!meta.title || meta.title.startsWith('任务 ('))) meta.title = ev.title
      if (ev.ws) meta.workspace = ev.ws
      if (ev.model) meta.model = ev.model
    } else if (!meta.workspace && ev.ws) {
      meta.workspace = ev.ws
    }
    if (ev.t > meta.lastActiveAt) meta.lastActiveAt = ev.t

    if (ev.baseline) continue
    const rawDelta = ev.dByGroup || {}
    const mappedByGroup = {}
    let hasAny = false
    for (const [rawGid, d] of Object.entries(rawDelta)) {
      const mappedGid = mapTaskGroupToQuotaGroup(rawGid, knownQuotaGroups)
      const inp = Number(d.in) || 0
      const cr = Number(d.cr) || 0
      const cc = Number(d.cc) || 0
      const out = Number(d.out) || 0
      const calls = Number(d.calls) || 0
      if (inp + cr + cc + out <= 0 && calls <= 0) continue
      hasAny = true
      const slot = mappedByGroup[mappedGid] || (mappedByGroup[mappedGid] = { in: 0, cr: 0, cc: 0, out: 0, calls: 0 })
      slot.in += inp
      slot.cr += cr
      slot.cc += cc
      slot.out += out
      slot.calls += calls
    }
    if (hasAny) {
      deltaTaskEvents.push({
        t: ev.t,
        d: ev.d,
        rootCid,
        rootKey,
        mappedByGroup,
      })
    }
  }

  // Attribute quota intervals to conversations & devices
  const attributed = [] // { t, groupId, kind, delta, deviceId, cid, rootKey, mode }

  for (const [, stream] of streams.entries()) {
    const consumed = new Set()
    for (let idx = 0; idx < stream.intervals.length; idx++) {
      const iv = stream.intervals[idx]
      const nextIv = stream.intervals[idx + 1]
      const upperT = nextIv
        ? Math.min(iv.toT + MATCH_LOOKAHEAD_MS, iv.toT + Math.floor((nextIv.toT - iv.toT) / 2))
        : iv.toT + MATCH_LOOKAHEAD_MS
      const weights = new Map() // rootKey -> { weight, deviceId, cid }
      let totalWeight = 0

      for (let i = 0; i < deltaTaskEvents.length; i++) {
        if (consumed.has(i)) continue
        const ev = deltaTaskEvents[i]
        if (ev.t > upperT) break
        if (ev.t < iv.fromT - MATCH_LOOKBACK_MS) continue
        const gd = ev.mappedByGroup[iv.groupId]
        if (!gd) continue
        const w = tokenWeight(gd)
        if (w <= 0) continue
        consumed.add(i)
        const existing = weights.get(ev.rootKey)
        if (existing) existing.weight += w
        else weights.set(ev.rootKey, { weight: w, deviceId: ev.d, cid: ev.rootCid })
        totalWeight += w
      }

      // Fallback for Antigravity's ~5-minute local quota cache lag and 60s idle task polling:
      // when an interval finds zero unconsumed tasks in its tight primary window (e.g. two devices
      // refreshed seconds apart, or a running turn's tokens were flushed right after the quota jump),
      // attribute proportionally to tasks active in the nearby fallback window around iv.toT.
      if (totalWeight === 0) {
        const fbStart = iv.toT - CACHE_LAG_FALLBACK_MS
        const fbEnd = nextIv
          ? Math.min(iv.toT + FALLBACK_LOOKAHEAD_MS, iv.toT + Math.floor((nextIv.toT - iv.toT) / 2))
          : iv.toT + FALLBACK_LOOKAHEAD_MS
        for (let i = 0; i < deltaTaskEvents.length; i++) {
          const ev = deltaTaskEvents[i]
          if (ev.t > fbEnd) break
          if (ev.t < fbStart) continue
          const gd = ev.mappedByGroup[iv.groupId]
          if (!gd) continue
          const w = tokenWeight(gd)
          if (w <= 0) continue
          const existing = weights.get(ev.rootKey)
          if (existing) existing.weight += w
          else weights.set(ev.rootKey, { weight: w, deviceId: ev.d, cid: ev.rootCid })
          totalWeight += w
        }
      }

      if (totalWeight > 0) {
        const mode = weights.size === 1 ? 'exact' : 'split'
        for (const [rootKey, info] of weights.entries()) {
          const share = iv.delta * (info.weight / totalWeight)
          if (share <= 0) continue
          attributed.push({
            t: iv.toT,
            groupId: iv.groupId,
            kind: iv.kind,
            delta: share,
            deviceId: info.deviceId,
            cid: info.cid,
            rootKey,
            mode,
          })
        }
      } else {
        attributed.push({
          t: iv.toT,
          groupId: iv.groupId,
          kind: iv.kind,
          delta: iv.delta,
          deviceId: UNATTRIBUTED_DEVICE_ID,
          cid: UNATTRIBUTED_CID,
          rootKey: `${UNATTRIBUTED_DEVICE_ID}::${UNATTRIBUTED_CID}`,
          mode: 'unattributed',
        })
      }
    }
  }

  // Prepare containers for the selected [startMs, endMs] window
  const { buckets, granularity } = buildTimeBuckets(startMs, endMs, bucketMode)
  const groupStatsMap = new Map() // groupId -> { id, label, shortLabel, color, order, fiveHour, sevenDay, tokens, calls }
  const deviceStatsMap = new Map() // deviceId -> { deviceId, name, isCurrent, lastSeenAt, fiveHour, sevenDay, tokens, calls, convSet }
  const convStatsMap = new Map() // rootKey -> conversation row

  const ensureGroupStat = gid => {
    let g = groupStatsMap.get(gid)
    if (!g) {
      g = { ...groupInfoFor(gid, groupLabels.get(gid)), fiveHour: 0, sevenDay: 0, tokens: 0, calls: 0 }
      groupStatsMap.set(gid, g)
    }
    return g
  }

  const ensureDeviceStat = did => {
    let d = deviceStatsMap.get(did)
    if (!d) {
      if (did === UNATTRIBUTED_DEVICE_ID) {
        d = {
          deviceId: UNATTRIBUTED_DEVICE_ID,
          name: '其他设备 / 未同步端',
          isCurrent: false,
          isUnattributed: true,
          lastSeenAt: 0,
          fiveHour: 0,
          sevenDay: 0,
          tokens: 0,
          calls: 0,
          convSet: new Set(),
        }
      } else {
        const meta = devices.get(did)
        d = {
          deviceId: did,
          name: meta?.name || did,
          isCurrent: Boolean(currentDeviceId && did === currentDeviceId),
          isUnattributed: false,
          lastSeenAt: meta?.updatedAt || 0,
          fiveHour: 0,
          sevenDay: 0,
          tokens: 0,
          calls: 0,
          convSet: new Set(),
        }
      }
      deviceStatsMap.set(did, d)
    }
    return d
  }

  // Ensure every discovered synced device appears in the device strip (even if 0 in current range)
  for (const [did] of devices.entries()) ensureDeviceStat(did)

  const ensureConvStat = (rootKey, did, cid) => {
    let c = convStatsMap.get(rootKey)
    if (!c) {
      const meta = convCatalog.get(rootKey)
      const isUnattr = did === UNATTRIBUTED_DEVICE_ID
      const devMeta = devices.get(did)
      c = {
        key: rootKey,
        deviceId: did,
        deviceName: isUnattr ? '其他设备 / 未同步端' : devMeta?.name || did,
        isCurrentDevice: Boolean(currentDeviceId && did === currentDeviceId),
        isUnattributed: isUnattr,
        cid,
        title: isUnattr ? '其他设备 / 未归因消耗' : meta?.title || String(cid).slice(0, 8),
        workspace: isUnattr ? '' : meta?.workspace || '',
        model: isUnattr ? '' : meta?.model || '',
        groupSet: new Set(),
        fiveHour: 0,
        sevenDay: 0,
        tokens: { total: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
        calls: 0,
        lastActiveAt: meta?.lastActiveAt || 0,
        modes: new Set(),
      }
      convStatsMap.set(rootKey, c)
    }
    return c
  }

  // First aggregate device-level stats across ALL devices (so the device comparison strip stays informative
  // even when a single device is selected, still respecting groupFilter).
  let totalAllDevicesPrimary = 0
  let totalAttributedPrimary = 0
  let summaryFiveHour = 0
  let summarySevenDay = 0
  const allGroupsSet = new Set(knownQuotaGroups)

  for (const rec of attributed) {
    if (rec.t < startMs || rec.t > endMs) continue
    allGroupsSet.add(rec.groupId)
    if (groupFilter !== 'all' && rec.groupId !== groupFilter) continue

    const devStat = ensureDeviceStat(rec.deviceId)
    if (rec.kind === 'five_hour') devStat.fiveHour += rec.delta
    else if (rec.kind === 'seven_day') devStat.sevenDay += rec.delta
    if (rec.t > devStat.lastSeenAt) devStat.lastSeenAt = rec.t
    if (rec.cid !== UNATTRIBUTED_CID) devStat.convSet.add(rec.rootKey)

    if (deviceFilter !== 'all' && rec.deviceId !== deviceFilter) continue

    const grpStat = ensureGroupStat(rec.groupId)
    if (rec.kind === 'five_hour') {
      grpStat.fiveHour += rec.delta
      summaryFiveHour += rec.delta
    } else if (rec.kind === 'seven_day') {
      grpStat.sevenDay += rec.delta
      summarySevenDay += rec.delta
    }

    if (rec.kind === windowKind) {
      totalAllDevicesPrimary += rec.delta
      if (rec.mode !== 'unattributed') totalAttributedPrimary += rec.delta
    }

    const bucket = findBucket(buckets, rec.t)
    if (bucket) {
      if (rec.kind === 'five_hour') bucket.fiveHour += rec.delta
      else if (rec.kind === 'seven_day') bucket.sevenDay += rec.delta
      if (rec.kind === windowKind) {
        bucket.total += rec.delta
        bucket.byGroup[rec.groupId] = (bucket.byGroup[rec.groupId] || 0) + rec.delta
        bucket.byDevice[rec.deviceId] = (bucket.byDevice[rec.deviceId] || 0) + rec.delta
      }
    }

    const conv = ensureConvStat(rec.rootKey, rec.deviceId, rec.cid)
    conv.groupSet.add(rec.groupId)
    conv.modes.add(rec.mode)
    if (rec.kind === 'five_hour') conv.fiveHour += rec.delta
    else if (rec.kind === 'seven_day') conv.sevenDay += rec.delta
    if (rec.t > conv.lastActiveAt) conv.lastActiveAt = rec.t
  }

  // Aggregate exact token deltas within [startMs, endMs]
  const totalTokens = { total: 0, input: 0, cacheRead: 0, cacheCreation: 0, output: 0, calls: 0 }

  for (const ev of deltaTaskEvents) {
    if (ev.t < startMs || ev.t > endMs) continue
    for (const [gid, gd] of Object.entries(ev.mappedByGroup)) {
      allGroupsSet.add(gid)
      if (groupFilter !== 'all' && gid !== groupFilter) continue
      const tokSum = gd.in + gd.cr + gd.cc + gd.out
      const devStat = ensureDeviceStat(ev.d)
      devStat.tokens += tokSum
      devStat.calls += gd.calls
      devStat.convSet.add(ev.rootKey)
      if (ev.t > devStat.lastSeenAt) devStat.lastSeenAt = ev.t

      if (deviceFilter !== 'all' && ev.d !== deviceFilter) continue

      const grpStat = ensureGroupStat(gid)
      grpStat.tokens += tokSum
      grpStat.calls += gd.calls

      totalTokens.total += tokSum
      totalTokens.input += gd.in
      totalTokens.cacheRead += gd.cr
      totalTokens.cacheCreation += gd.cc
      totalTokens.output += gd.out
      totalTokens.calls += gd.calls

      const bucket = findBucket(buckets, ev.t)
      if (bucket) bucket.tokens += tokSum

      const conv = ensureConvStat(ev.rootKey, ev.d, ev.rootCid)
      conv.groupSet.add(gid)
      conv.tokens.total += tokSum
      conv.tokens.input += gd.in
      conv.tokens.cacheRead += gd.cr
      conv.tokens.cacheCreation += gd.cc
      conv.tokens.output += gd.out
      conv.calls += gd.calls
      if (ev.t > conv.lastActiveAt) conv.lastActiveAt = ev.t
    }
  }

  // Finalize rounded values
  const groupsList = [...allGroupsSet]
    .map(gid => groupInfoFor(gid, groupLabels.get(gid)))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  const byGroup = [...groupStatsMap.values()]
    .map(g => ({
      id: g.id,
      label: g.label,
      shortLabel: g.shortLabel,
      color: g.color,
      order: g.order,
      fiveHour: round1(g.fiveHour),
      sevenDay: round1(g.sevenDay),
      primary: round1(windowKind === 'seven_day' ? g.sevenDay : g.fiveHour),
      tokens: g.tokens,
      calls: g.calls,
    }))
    .sort((a, b) => a.order - b.order || b.primary - a.primary)

  const deviceList = [...deviceStatsMap.values()]
    .filter(d => !d.isUnattributed || d.fiveHour > 0 || d.sevenDay > 0)
    .map(d => ({
      deviceId: d.deviceId,
      name: d.name,
      isCurrent: d.isCurrent,
      isUnattributed: d.isUnattributed,
      lastSeenAt: d.lastSeenAt,
      fiveHour: round1(d.fiveHour),
      sevenDay: round1(d.sevenDay),
      primary: round1(windowKind === 'seven_day' ? d.sevenDay : d.fiveHour),
      tokens: d.tokens,
      calls: d.calls,
      conversationCount: d.convSet.size,
    }))
    .sort((a, b) => {
      if (a.isUnattributed !== b.isUnattributed) return a.isUnattributed ? 1 : -1
      if (b.primary !== a.primary) return b.primary - a.primary
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      return b.tokens - a.tokens
    })

  const conversations = [...convStatsMap.values()]
    .map(c => {
      let attributionMode = 'tokens_only'
      if (c.isUnattributed) attributionMode = 'unattributed'
      else if (c.modes.has('exact') && c.modes.has('split')) attributionMode = 'mixed'
      else if (c.modes.has('exact')) attributionMode = 'exact'
      else if (c.modes.has('split')) attributionMode = 'split'
      const primary = windowKind === 'seven_day' ? c.sevenDay : c.fiveHour
      return {
        key: c.key,
        deviceId: c.deviceId,
        deviceName: c.deviceName,
        isCurrentDevice: c.isCurrentDevice,
        isUnattributed: c.isUnattributed,
        cid: c.cid,
        title: c.title,
        workspace: c.workspace,
        model: c.model,
        groups: [...c.groupSet].map(gid => groupInfoFor(gid, groupLabels.get(gid))),
        fiveHour: round1(c.fiveHour),
        sevenDay: round1(c.sevenDay),
        primary: round1(primary),
        tokens: c.tokens,
        calls: c.calls,
        lastActiveAt: c.lastActiveAt,
        attributionMode,
      }
    })
    .sort((a, b) => {
      if (a.isUnattributed !== b.isUnattributed) return a.isUnattributed ? 1 : -1
      if (b.primary !== a.primary) return b.primary - a.primary
      if (b.tokens.total !== a.tokens.total) return b.tokens.total - a.tokens.total
      return b.lastActiveAt - a.lastActiveAt
    })

  const finalizedBuckets = buckets.map(b => {
    const roundedByGroup = {}
    for (const [k, v] of Object.entries(b.byGroup)) roundedByGroup[k] = round2(v)
    const roundedByDevice = {}
    for (const [k, v] of Object.entries(b.byDevice)) roundedByDevice[k] = round2(v)
    return {
      ...b,
      total: round1(b.total),
      fiveHour: round1(b.fiveHour),
      sevenDay: round1(b.sevenDay),
      byGroup: roundedByGroup,
      byDevice: roundedByDevice,
    }
  })

  const realConversations = conversations.filter(c => !c.isUnattributed)
  const syncedDeviceCount = [...devices.keys()].length

  return {
    range: {
      startMs,
      endMs,
      displayEndMs: activeCycle ? activeCycle.displayEndMs : endMs,
      cycleId: activeCycle ? activeCycle.id : null,
      cycleLabel: activeCycle ? activeCycle.label : null,
      granularity,
      windowKind,
      deviceFilter,
      groupFilter,
    },
    cycles,
    summary: {
      fiveHour: round1(summaryFiveHour),
      sevenDay: round1(summarySevenDay),
      primary: round1(windowKind === 'seven_day' ? summarySevenDay : summaryFiveHour),
      tokens: totalTokens,
      conversationCount: realConversations.length,
      deviceCount: syncedDeviceCount,
      attributedRatio: totalAllDevicesPrimary > 0 ? Math.round((totalAttributedPrimary / totalAllDevicesPrimary) * 100) : 100,
      byGroup,
    },
    groups: groupsList,
    devices: deviceList,
    buckets: finalizedBuckets,
    conversations,
    meta: {
      historyDir: rootDir,
      currentDeviceId,
      currentDeviceName: devices.get(currentDeviceId)?.name || currentDeviceName || os.hostname(),
      quotaEventCount: quotaEvents.length,
      taskEventCount: taskEvents.length,
      generatedAt: now,
    },
  }
}

module.exports = {
  UNATTRIBUTED_DEVICE_ID,
  UNATTRIBUTED_CID,
  GROUP_DISPLAY,
  generateDeviceId,
  defaultHistoryDir,
  detectOneDriveDir,
  utcMonthKey,
  monthsOverlapping,
  deviceFolder,
  migrateDeviceHistory,
  createHistoryRecorder,
  computeQuotaIntervals,
  buildResetCycles,
  buildUsageReport,
}
