// Updates come from this repository's GitHub releases, the way the EhViewer fork does it.
//
// Every push to main publishes a release ("v0.8.0", before "v0.1.0-t3", see .github/workflows/build.yml) with
// update.json attached: the fields of the API's release object that matter here. It is fetched from
// /releases/latest/download/update.json, which, unlike api.github.com (60 requests an hour per IP
// without login), has no request limit; releases without it fall back to the API.

const { app, net } = process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE ? require('electron') : {}
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const log = require('./log')
const { isNewer } = require('./version')

const REPO = 'tiger-git2022/whale-usage'
const PROXY_ORIGIN = 'https://gh.19890704.xyz'
const PROXY_GITHUB_PREFIX = `${PROXY_ORIGIN}/github/`
const RELEASES_URL = `https://github.com/${REPO}/releases`
const LATEST_MANIFEST_URL = `${RELEASES_URL}/latest/download/update.json`
const PROXY_MANIFEST_URL = `${PROXY_GITHUB_PREFIX}${REPO}/releases/latest/download/update.json`
const LATEST_API_URL = `https://api.github.com/repos/${REPO}/releases/latest`
const PROXY_API_URL = `${PROXY_ORIGIN}/api/repos/${REPO}/releases/latest`

const SLOW_PROXY_WARMUP_MS = 8000
const SLOW_PROXY_WINDOW_MS = 5000
const SLOW_PROXY_MIN_BYTES_PER_SEC = 200 * 1024
const SLOW_PROXY_CHECK_INTERVAL_MS = 1000
const DIRECT_TIMEOUT_MS = 10000

class ProxySlowError extends Error {
  constructor(speedBytesPerSec) {
    super(`proxy download too slow (${Math.round(speedBytesPerSec / 1024)} KB/s)`)
    this.name = 'ProxySlowError'
    this.code = 'PROXY_SLOW'
    this.speedBytesPerSec = speedBytesPerSec
  }
}

function createSpeedMonitor({
  warmupMs = SLOW_PROXY_WARMUP_MS,
  windowMs = SLOW_PROXY_WINDOW_MS,
  minBytesPerSec = SLOW_PROXY_MIN_BYTES_PER_SEC,
  now = Date.now,
} = {}) {
  const startedAt = now()
  const samples = []
  let windowBytes = 0

  function prune(t) {
    while (samples.length > 0 && t - samples[0].time > windowMs) {
      windowBytes -= samples.shift().bytes
    }
  }

  return {
    record(bytes, t = now()) {
      if (bytes > 0) {
        samples.push({ time: t, bytes })
        windowBytes += bytes
      }
      prune(t)
    },
    speed(t = now()) {
      prune(t)
      return windowBytes / (windowMs / 1000)
    },
    isSlow(t = now()) {
      prune(t)
      if (t - startedAt < warmupMs) return false
      return (windowBytes / (windowMs / 1000)) < minBytesPerSec
    },
  }
}

function makeAbortError(reason) {
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'download aborted')
  err.name = 'AbortError'
  return err
}

function parseContentRange(header) {
  if (typeof header !== 'string') return null
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
  if (!match) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  }
}

// electron-builder's portable exe sets these; the installed app does not.
const portableFile = () => process.env.PORTABLE_EXECUTABLE_FILE || null

function normalizeDir(dir) {
  if (!dir || typeof dir !== 'string') return ''
  const resolved = path.win32.resolve(dir).replace(/[\\/]+$/, '')
  return resolved.toLowerCase()
}

// True when `exePath` points inside the system temp folder (e.g. an unpacked electron-builder portable stub).
function isTempExecutablePath(exePath, tmpDir = os.tmpdir()) {
  if (!exePath || typeof exePath !== 'string') return false
  const tmp = normalizeDir(tmpDir)
  if (!tmp) return false
  const exe = normalizeDir(exePath)
  return exe.startsWith(`${tmp}\\`) || exe.startsWith(`${tmp}/`)
}

// Resolves the outer portable exe path: prefers PORTABLE_EXECUTABLE_FILE, and falls back to the last
// known portable exe when launched directly from an unpacked %TEMP% stub (e.g. a broken legacy autostart).
function resolvePortableExe({
  envPortable = process.env.PORTABLE_EXECUTABLE_FILE,
  execPath = process.execPath,
  savedPortable = null,
  existsSync = fs.existsSync,
  tmpDir = os.tmpdir(),
} = {}) {
  if (typeof envPortable === 'string' && envPortable.trim()) return envPortable.trim()
  if (typeof savedPortable === 'string' && savedPortable.trim() && isTempExecutablePath(execPath, tmpDir)) {
    const candidate = savedPortable.trim()
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // ignore fs errors
    }
  }
  return null
}

// Builds options for Electron's app.setLoginItemSettings / getLoginItemSettings so Windows autostart
// points at the real outer portable exe instead of the temporary unpacked %TEMP% binary.
function loginItemOptions(openAtLogin, portablePath = null) {
  const opts = { openAtLogin: Boolean(openAtLogin) }
  if (typeof portablePath === 'string' && portablePath.trim()) opts.path = portablePath.trim()
  return opts
}

// Extracts the executable path from a Windows Run registry REG_SZ value (quoted or unquoted).
function parseRunEntryPath(raw) {
  if (!raw || typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const quoted = text.match(/^"([^"]+)"/)
  if (quoted) return quoted[1].trim() || null
  const exeMatch = text.match(/^(.+?\.exe)(?:\s|$)/i)
  if (exeMatch) return exeMatch[1].trim() || null
  return text.split(/\s+/)[0] || null
}

async function getJson(url) {
  const response = await net.fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': `WhaleUsage/${app.getVersion()}` },
  })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response.json()
}

async function fetchFromHost(manifestUrl, apiUrl) {
  try {
    return await getJson(manifestUrl)
  } catch (err) {
    log.warn('update manifest unavailable, asking the API:', err.message)
    return getJson(apiUrl)
  }
}

async function fetchLatestRelease() {
  try {
    return { release: await fetchFromHost(PROXY_MANIFEST_URL, PROXY_API_URL), usedProxy: true }
  } catch (err) {
    log.warn('update proxy unavailable, falling back to GitHub:', err.message)
    return { release: await fetchFromHost(LATEST_MANIFEST_URL, LATEST_API_URL), usedProxy: false }
  }
}

/** The newer release, or null when this build is the latest. */
async function checkForUpdate() {
  const { release, usedProxy } = await fetchLatestRelease()
  const latest = String(release.tag_name).replace(/^v/, '')
  const current = app.getVersion()
  const newer = isNewer(latest, current)
  log.info(`update check: running ${current}, latest ${latest}, ${newer ? 'update available' : 'up to date'}`)
  if (!newer) return null
  return {
    version: latest,
    notes: release.body || '',
    pageUrl: release.html_url || `${RELEASES_URL}/tag/v${latest}`,
    assets: (release.assets || []).map(a => {
      const rawUrl = a.browser_download_url
      const url = usedProxy && typeof rawUrl === 'string' && rawUrl.startsWith('https://github.com/')
        ? `${PROXY_GITHUB_PREFIX}${rawUrl.slice('https://github.com/'.length)}`
        : rawUrl
      return { name: a.name, url }
    }),
  }
}

function pickAsset(update) {
  return update.assets.find(a => a.name.endsWith('-portable.exe')) ?? null
}

async function download(url, target, onProgress, options = {}) {
  const isUserAbort = () => Boolean(options.signal?.aborted)
  try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }

  if (typeof url !== 'string' || !url.startsWith(PROXY_GITHUB_PREFIX)) {
    return downloadOnce(url, target, onProgress, {
      ...options,
      monitorSlow: false,
      resume: false,
    })
  }

  const directUrl = `https://github.com/${url.slice(PROXY_GITHUB_PREFIX.length)}`
  try {
    return await downloadOnce(url, target, onProgress, {
      ...options,
      monitorSlow: true,
      resume: false,
    })
  } catch (err) {
    if (isUserAbort()) {
      try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }
      throw err
    }

    if (err instanceof ProxySlowError) {
      log.warn(`proxy download slow (${Math.round(err.speedBytesPerSec / 1024)} KB/s), falling back to GitHub`)
      try {
        return await downloadOnce(directUrl, target, onProgress, {
          ...options,
          monitorSlow: false,
          stallTimeoutMs: options.directTimeoutMs ?? DIRECT_TIMEOUT_MS,
          resume: true,
        })
      } catch (directErr) {
        if (isUserAbort()) {
          try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }
          throw directErr
        }
        log.warn('GitHub direct fallback failed, resuming via proxy without speed floor:', directErr.message)
        if (directErr.status === 416) {
          try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }
        }
        try {
          return await downloadOnce(url, target, onProgress, {
            ...options,
            monitorSlow: false,
            stallTimeoutMs: null,
            resume: true,
          })
        } catch (resumeErr) {
          if (resumeErr.status === 416 && !isUserAbort()) {
            try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }
            return downloadOnce(url, target, onProgress, {
              ...options,
              monitorSlow: false,
              stallTimeoutMs: null,
              resume: false,
            })
          }
          throw resumeErr
        }
      }
    }

    log.warn('proxy download failed, falling back to GitHub:', err.message)
    try { fs.rmSync(target, { force: true }) } catch { /* ignore */ }
    return downloadOnce(directUrl, target, onProgress, {
      ...options,
      monitorSlow: false,
      resume: false,
    })
  }
}

async function downloadOnce(url, target, onProgress, options = {}) {
  const {
    fetchFn = (...args) => net.fetch(...args),
    signal = null,
    monitorSlow = false,
    stallTimeoutMs = null,
    resume = false,
    warmupMs = SLOW_PROXY_WARMUP_MS,
    windowMs = SLOW_PROXY_WINDOW_MS,
    minBytesPerSec = SLOW_PROXY_MIN_BYTES_PER_SEC,
    checkIntervalMs = SLOW_PROXY_CHECK_INTERVAL_MS,
    now = Date.now,
  } = options

  if (signal?.aborted) throw makeAbortError(signal.reason)

  let savedBytes = 0
  if (resume) {
    try {
      savedBytes = fs.statSync(target).size
    } catch {
      savedBytes = 0
    }
  }

  const controller = new AbortController()
  let abortReason = null
  const onExternalAbort = () => {
    controller.abort(makeAbortError(signal.reason))
  }
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true })

  let slowInterval = null
  let stallTimer = null
  let reader = null
  let out = null
  let outError = null

  const clearTimers = () => {
    if (slowInterval) {
      clearInterval(slowInterval)
      slowInterval = null
    }
    if (stallTimer) {
      clearTimeout(stallTimer)
      stallTimer = null
    }
  }

  const triggerInternalAbort = err => {
    if (abortReason || signal?.aborted) return
    abortReason = err
    controller.abort(err)
    if (reader) {
      reader.cancel(err).catch(() => {})
    }
  }

  const resetStallTimer = () => {
    if (!stallTimeoutMs || stallTimeoutMs <= 0) return
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      triggerInternalAbort(new Error(`download timed out after ${stallTimeoutMs}ms`))
    }, stallTimeoutMs)
  }

  const monitor = monitorSlow
    ? createSpeedMonitor({ warmupMs, windowMs, minBytesPerSec, now })
    : null

  if (monitor) {
    slowInterval = setInterval(() => {
      if (monitor.isSlow()) {
        triggerInternalAbort(new ProxySlowError(monitor.speed()))
      }
    }, checkIntervalMs)
  }

  try {
    const headers = {}
    if (savedBytes > 0) headers.Range = `bytes=${savedBytes}-`

    resetStallTimer()
    const response = await fetchFn(url, { headers, signal: controller.signal })
    resetStallTimer()

    if (!response.ok || !response.body) {
      const err = new Error(`download failed: HTTP ${response.status}`)
      err.status = response.status
      throw err
    }

    const contentLengthHeader = response.headers?.get?.('content-length')
    const contentLength = contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== ''
      ? Number(contentLengthHeader)
      : null
    const validContentLength = Number.isFinite(contentLength) && contentLength >= 0 ? contentLength : null

    let append = false
    let done = 0
    let total = null

    if (savedBytes > 0 && response.status === 206) {
      const rangeHeader = response.headers?.get?.('content-range')
      const range = parseContentRange(rangeHeader)
      if (rangeHeader && (!range || range.start !== savedBytes)) {
        throw new Error(`unexpected Content-Range: ${rangeHeader}`)
      }
      append = true
      done = savedBytes
      if (range && range.total !== null) total = range.total
      else if (validContentLength !== null) total = savedBytes + validContentLength
    } else {
      append = false
      done = 0
      total = validContentLength
    }

    const ensureOut = () => {
      if (out) return out
      out = fs.createWriteStream(target, { flags: append ? 'a' : 'w' })
      out.on('error', err => { outError = err })
      return out
    }

    reader = response.body.getReader()
    for (;;) {
      const { done: finished, value } = await reader.read()
      if (outError) throw outError
      if (signal?.aborted) throw makeAbortError(signal.reason)
      if (abortReason) throw abortReason
      if (finished) break

      resetStallTimer()
      const chunk = Buffer.from(value)
      const stream = ensureOut()
      done += chunk.length
      if (!stream.write(chunk)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            stream.off('error', onErr)
            resolve()
          }
          const onErr = err => {
            stream.off('drain', onDrain)
            reject(err)
          }
          stream.once('drain', onDrain)
          stream.once('error', onErr)
        })
      }
      if (onProgress) onProgress(done, total)

      if (monitor) {
        monitor.record(chunk.length)
        if (monitor.isSlow()) {
          const slowErr = new ProxySlowError(monitor.speed())
          triggerInternalAbort(slowErr)
          throw slowErr
        }
      }
    }

    if (!out && !append) ensureOut()
    if (outError) throw outError
    if (total && done !== total) throw new Error(`download incomplete: ${done} of ${total} bytes`)
  } catch (err) {
    if (signal?.aborted) throw makeAbortError(signal.reason)
    if (abortReason) throw abortReason
    throw err
  } finally {
    clearTimers()
    if (signal) signal.removeEventListener('abort', onExternalAbort)
    if (reader) {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    if (out) {
      await new Promise(resolve => {
        if (out.closed || out.destroyed) return resolve()
        out.once('close', resolve)
        out.once('error', resolve)
        out.end()
      })
    }
  }
}

// The portable exe stays locked while this copy runs (its launcher keeps it open), so a small script
// waits for it to close, moves the new exe over it and starts it. ping is the delay because timeout
// does not work without a console.
// How the new exe is told to put itself in place: `<new exe> --whale-finish-update <old exe>`
const FINISH_FLAG = '--whale-finish-update'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Downloads the update beside this exe as `<exe>.new`, starts it to finish the update, and quits.
 *
 * The running exe cannot be replaced or renamed (Windows locks it), and a helper script would need a
 * console program, which shows a window. So the new exe does the swap itself (finishUpdate): it is a
 * windowed program like this one, needs no script, and Chinese or other characters in paths are fine.
 * Only the portable exe updates itself (a source checkout has no exe to replace).
 */
async function installUpdate(update, onProgress, portableOverride = null, options = {}) {
  const portable = portableOverride || portableFile()
  if (!portable) throw new Error('只有打包好的 exe 能自动更新，源码运行请用 git pull')
  const asset = pickAsset(update)
  if (!asset) throw new Error('这个版本没有可下载的 exe')
  log.info('downloading', asset.name)

  const fresh = `${portable}.new`
  await download(asset.url, fresh, onProgress, options)
  log.info('starting the new version to replace', portable)
  app.releaseSingleInstanceLock()
  spawn(fresh, [FINISH_FLAG, portable], { detached: true, stdio: 'ignore' }).unref()
  app.quit()
}

/** The old exe to replace, when this copy was started to finish an update; otherwise null. */
function finishTarget() {
  const at = process.argv.indexOf(FINISH_FLAG)
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : null
}

/**
 * Run by the new exe (`<old exe>.new`): waits for the old copy to quit, copies itself over it and
 * starts it. A copy, not a move: this file is in use while it runs. The started copy removes it.
 */
async function finishUpdate(target) {
  const self = portableFile()
  if (!self) return log.error('finish update: not started as the portable exe')
  let lastError = null
  for (let i = 0; i < 120; i++) {
    try {
      fs.copyFileSync(self, target)
      log.info('update finished, starting', target)
      spawn(target, [], { detached: true, stdio: 'ignore' }).unref()
      return
    } catch (err) {
      lastError = err
      await sleep(1000)
    }
  }
  log.error('finish update: could not replace', target, lastError)
}

/**
 * Removes the `<exe>.new` an update left behind. Right after an update the copy that finished it may
 * still be closing, so this keeps trying for a minute.
 */
async function cleanUpAfterUpdate(portableOverride = null) {
  const portable = portableOverride || portableFile()
  if (!portable) return
  const leftover = `${portable}.new`
  for (let i = 0; i < 30 && fs.existsSync(leftover); i++) {
    try {
      fs.rmSync(leftover, { force: true })
      log.info('removed', leftover)
      return
    } catch (err) {
      if (i === 29) log.warn('could not remove', leftover, err.message)
      await sleep(2000)
    }
  }
}

module.exports = {
  checkForUpdate,
  installUpdate,
  download,
  createSpeedMonitor,
  ProxySlowError,
  finishTarget,
  finishUpdate,
  cleanUpAfterUpdate,
  isTempExecutablePath,
  resolvePortableExe,
  loginItemOptions,
  parseRunEntryPath,
  RELEASES_URL,
}
