const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  isTempExecutablePath,
  resolvePortableExe,
  loginItemOptions,
  parseRunEntryPath,
  download,
  createSpeedMonitor,
} = require('../src/updater')

test('isTempExecutablePath detects unpacked portable stubs inside temp dir only', () => {
  const tmp = 'C:\\Users\\tiger\\AppData\\Local\\Temp'
  assert.strictEqual(
    isTempExecutablePath('C:\\Users\\tiger\\AppData\\Local\\Temp\\3MPf6aRRmT560SpDrFpO723ZOU4\\Whale Usage.exe', tmp),
    true,
  )
  assert.strictEqual(
    isTempExecutablePath('c:/users/tiger/appdata/local/temp/abc/Whale Usage.exe', tmp),
    true,
  )
  assert.strictEqual(isTempExecutablePath('C:\\Users\\tiger\\AppData\\Local\\Temp2\\Whale Usage.exe', tmp), false)
  assert.strictEqual(isTempExecutablePath('C:\\AI应用\\WhaleUsage-v0.10.0-portable.exe', tmp), false)
  assert.strictEqual(isTempExecutablePath('', tmp), false)
})

test('resolvePortableExe prefers env var and recovers saved portable exe when launched from temp stub', () => {
  const tmp = 'C:\\Users\\tiger\\AppData\\Local\\Temp'
  assert.strictEqual(
    resolvePortableExe({
      envPortable: 'C:\\AI应用\\WhaleUsage.exe',
      execPath: `${tmp}\\hash\\Whale Usage.exe`,
      savedPortable: 'C:\\Old\\Whale.exe',
      existsSync: () => true,
      tmpDir: tmp,
    }),
    'C:\\AI应用\\WhaleUsage.exe',
  )
  assert.strictEqual(
    resolvePortableExe({
      envPortable: '',
      execPath: `${tmp}\\hash\\Whale Usage.exe`,
      savedPortable: 'C:\\AI应用\\WhaleUsage.exe',
      existsSync: p => p === 'C:\\AI应用\\WhaleUsage.exe',
      tmpDir: tmp,
    }),
    'C:\\AI应用\\WhaleUsage.exe',
  )
  // Does not falsely treat a source / non-temp run as portable
  assert.strictEqual(
    resolvePortableExe({
      envPortable: '',
      execPath: 'C:\\AI应用\\Claude Whale\\node_modules\\electron\\dist\\electron.exe',
      savedPortable: 'C:\\AI应用\\WhaleUsage.exe',
      existsSync: () => true,
      tmpDir: tmp,
    }),
    null,
  )
  // Returns null if saved portable exe no longer exists
  assert.strictEqual(
    resolvePortableExe({
      envPortable: '',
      execPath: `${tmp}\\hash\\Whale Usage.exe`,
      savedPortable: 'C:\\Missing\\WhaleUsage.exe',
      existsSync: () => false,
      tmpDir: tmp,
    }),
    null,
  )
})

test('loginItemOptions passes portable path so Windows autostart never registers the temp binary', () => {
  assert.deepStrictEqual(loginItemOptions(true, 'C:\\AI应用\\WhaleUsage.exe'), {
    openAtLogin: true,
    path: 'C:\\AI应用\\WhaleUsage.exe',
  })
  assert.deepStrictEqual(loginItemOptions(false, null), { openAtLogin: false })
})

test('parseRunEntryPath extracts exe paths from quoted and unquoted Windows Run values', () => {
  assert.strictEqual(
    parseRunEntryPath('"C:\\Users\\tiger\\AppData\\Local\\Temp\\3MPf\\Whale Usage.exe"'),
    'C:\\Users\\tiger\\AppData\\Local\\Temp\\3MPf\\Whale Usage.exe',
  )
  assert.strictEqual(
    parseRunEntryPath('"C:\\AI应用\\WhaleUsage-v0.1.0-t5-portable.exe" --autostart'),
    'C:\\AI应用\\WhaleUsage-v0.1.0-t5-portable.exe',
  )
  assert.strictEqual(
    parseRunEntryPath('C:\\AI应用\\WhaleUsage.exe --hidden'),
    'C:\\AI应用\\WhaleUsage.exe',
  )
  assert.strictEqual(parseRunEntryPath(''), null)
})

function makeStreamResponse(chunks, { status = 200, headers = {}, delayMs = 0, stallAfter = -1, signal = null } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  let index = 0
  const body = {
    getReader() {
      let cancelled = false
      return {
        async read() {
          if (cancelled || signal?.aborted) {
            throw signal?.reason || Object.assign(new Error('aborted'), { name: 'AbortError' })
          }
          if (stallAfter >= 0 && index >= stallAfter) {
            await new Promise((resolve, reject) => {
              const onAbort = () => reject(signal?.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }))
              if (signal) signal.addEventListener('abort', onAbort, { once: true })
            })
          }
          if (index >= chunks.length) return { done: true, value: undefined }
          if (delayMs > 0) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, delayMs)
              const onAbort = () => {
                clearTimeout(timer)
                reject(signal?.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }))
              }
              if (signal) signal.addEventListener('abort', onAbort, { once: true })
            })
          }
          const value = chunks[index++]
          return { done: false, value }
        },
        async cancel() {
          cancelled = true
        },
        releaseLock() {},
      }
    },
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => hdrs.get(name.toLowerCase()) ?? null },
    body,
  }
}

test('createSpeedMonitor enforces warmup and sliding 5s window threshold', () => {
  let t = 0
  const mon = createSpeedMonitor({
    warmupMs: 8000,
    windowMs: 5000,
    minBytesPerSec: 200 * 1024,
    now: () => t,
  })
  // Fast initial burst during warmup
  mon.record(2 * 1024 * 1024, 1000)
  t = 7999
  assert.strictEqual(mon.isSlow(t), false)
  // At t=8000, initial burst at t=1000 is outside the 5s window (8000 - 1000 > 5000)
  t = 8000
  assert.strictEqual(mon.isSlow(t), true)
  // Recording >= 1 MB in the 5s window brings speed to >= 200 KB/s
  mon.record(1024 * 1024, 8000)
  assert.strictEqual(mon.isSlow(8000), false)
})

test('download falls back to GitHub with Range 206 resume when proxy is slow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-updater-'))
  const target = path.join(dir, 'update.exe')
  const part1 = Buffer.from('AAAA-part1-')
  const part2 = Buffer.from('BBBB-part2-done')
  const full = Buffer.concat([part1, part2])
  const requests = []
  let fakeNow = 0

  const fetchFn = async (url, { headers, signal }) => {
    requests.push({ url, range: headers.Range || null })
    if (url.startsWith('https://gh.19890704.xyz/github/')) {
      return makeStreamResponse([part1, part2], {
        status: 200,
        headers: { 'content-length': full.length },
        delayMs: 25,
        signal,
      })
    }
    // GitHub direct supports Range -> 206
    assert.strictEqual(headers.Range, `bytes=${part1.length}-`)
    return makeStreamResponse([part2], {
      status: 206,
      headers: {
        'content-length': part2.length,
        'content-range': `bytes ${part1.length}-${full.length - 1}/${full.length}`,
      },
      signal,
    })
  }

  try {
    await download(
      'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe',
      target,
      () => { fakeNow += 100 },
      {
        fetchFn,
        warmupMs: 50,
        windowMs: 50,
        minBytesPerSec: 1024 * 1024,
        checkIntervalMs: 10,
        directTimeoutMs: 500,
        now: () => fakeNow,
      },
    )
    assert.deepStrictEqual(fs.readFileSync(target), full)
    assert.strictEqual(requests.length, 2)
    assert.strictEqual(requests[0].url, 'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe')
    assert.strictEqual(requests[1].url, 'https://github.com/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe')
    assert.strictEqual(requests[1].range, `bytes=${part1.length}-`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('download overwrites partial file cleanly when GitHub ignores Range and returns 200', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-updater-'))
  const target = path.join(dir, 'update.exe')
  const part1 = Buffer.from('PART1-')
  const full = Buffer.from('PART1-PART2-FULL')
  let fakeNow = 0

  const fetchFn = async (url, { signal }) => {
    if (url.startsWith('https://gh.19890704.xyz/github/')) {
      return makeStreamResponse([part1, Buffer.from('PART2-FULL')], {
        status: 200,
        headers: { 'content-length': full.length },
        delayMs: 25,
        signal,
      })
    }
    return makeStreamResponse([full], {
      status: 200,
      headers: { 'content-length': full.length },
      signal,
    })
  }

  try {
    await download(
      'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe',
      target,
      () => { fakeNow += 100 },
      {
        fetchFn,
        warmupMs: 50,
        windowMs: 50,
        minBytesPerSec: 1024 * 1024,
        checkIntervalMs: 10,
        directTimeoutMs: 500,
        now: () => fakeNow,
      },
    )
    assert.deepStrictEqual(fs.readFileSync(target), full)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('download resumes on proxy without speed floor when GitHub direct is unreachable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-updater-'))
  const target = path.join(dir, 'update.exe')
  const part1 = Buffer.from('CHUNK1-')
  const part2 = Buffer.from('CHUNK2-')
  const part3 = Buffer.from('CHUNK3')
  const full = Buffer.concat([part1, part2, part3])
  const requests = []
  let fakeNow = 0
  let proxyAttempt = 0

  const fetchFn = async (url, { headers, signal }) => {
    requests.push({ url, range: headers.Range || null })
    if (url.startsWith('https://gh.19890704.xyz/github/')) {
      proxyAttempt += 1
      if (proxyAttempt === 1) {
        return makeStreamResponse([part1, part2, part3], {
          status: 200,
          headers: { 'content-length': full.length },
          delayMs: 25,
          signal,
        })
      }
      // Second proxy attempt resumes without speed floor even though it's still slow
      assert.strictEqual(headers.Range, `bytes=${part1.length}-`)
      return makeStreamResponse([part2, part3], {
        status: 206,
        headers: {
          'content-length': part2.length + part3.length,
          'content-range': `bytes ${part1.length}-${full.length - 1}/${full.length}`,
        },
        delayMs: 25,
        signal,
      })
    }
    // Simulate blocked GitHub (stalls until directTimeoutMs aborts it)
    return makeStreamResponse([], { status: 200, stallAfter: 0, signal })
  }

  try {
    await download(
      'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe',
      target,
      () => { fakeNow += 100 },
      {
        fetchFn,
        warmupMs: 50,
        windowMs: 50,
        minBytesPerSec: 1024 * 1024,
        checkIntervalMs: 10,
        directTimeoutMs: 60,
        now: () => fakeNow,
      },
    )
    assert.deepStrictEqual(fs.readFileSync(target), full)
    assert.strictEqual(requests.length, 3)
    assert.strictEqual(requests[0].url.startsWith('https://gh.19890704.xyz/github/'), true)
    assert.strictEqual(requests[1].url.startsWith('https://github.com/'), true)
    assert.strictEqual(requests[2].url.startsWith('https://gh.19890704.xyz/github/'), true)
    assert.strictEqual(requests[2].range, `bytes=${part1.length}-`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('download respects user cancellation immediately without fallback', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-updater-'))
  const target = path.join(dir, 'update.exe')
  const controller = new AbortController()
  const requests = []

  const fetchFn = async (url, { signal }) => {
    requests.push(url)
    setTimeout(() => controller.abort(new Error('user cancelled')), 20)
    return makeStreamResponse([], { status: 200, stallAfter: 0, signal })
  }

  try {
    await assert.rejects(
      download(
        'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe',
        target,
        null,
        { fetchFn, signal: controller.signal },
      ),
      /user cancelled/,
    )
    assert.strictEqual(requests.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('download preserves GitHub fallback on real proxy HTTP error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-updater-'))
  const target = path.join(dir, 'update.exe')
  const full = Buffer.from('DIRECT-FALLBACK-OK')
  const requests = []

  const fetchFn = async (url, { signal }) => {
    requests.push(url)
    if (url.startsWith('https://gh.19890704.xyz/github/')) {
      return makeStreamResponse([], { status: 502, signal })
    }
    return makeStreamResponse([full], {
      status: 200,
      headers: { 'content-length': full.length },
      signal,
    })
  }

  try {
    await download(
      'https://gh.19890704.xyz/github/tiger-git2022/whale-usage/releases/download/v1.0.0/app.exe',
      target,
      null,
      { fetchFn },
    )
    assert.deepStrictEqual(fs.readFileSync(target), full)
    assert.strictEqual(requests.length, 2)
    assert.strictEqual(requests[1].startsWith('https://github.com/'), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
