const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  UNATTRIBUTED_DEVICE_ID,
  createHistoryRecorder,
  computeQuotaIntervals,
  buildResetCycles,
  buildUsageReport,
  migrateDeviceHistory,
  generateDeviceId,
} = require('../src/antigravity-history')

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ag-history-'))
}

function usageSnapshot(groups) {
  return {
    updatedAt: Date.now(),
    groups: groups.map(g => ({
      id: g.id,
      label: g.label || g.id,
      limits: g.limits,
    })),
  }
}

test('generateDeviceId produces safe filesystem-friendly ids', () => {
  const id = generateDeviceId('My Desktop PC 01!')
  assert.match(id, /^my-desktop-pc-01-[a-f0-9]{6}$/)
})

test('recorder deduplicates unchanged quota, baselines old tasks, and survives restart without re-emitting deltas', () => {
  const dir = makeTempDir()
  try {
    const t0 = Date.parse('2026-11-30T01:00:00Z')
    const rec = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'pc-a', deviceName: '台式机' }),
    })

    const snap1 = usageSnapshot([
      {
        id: 'gemini',
        label: 'Gemini 模型',
        limits: [{ kind: 'five_hour', percentUsed: 10.5, resetsAt: '2026-11-30T06:00:00Z' }],
      },
    ])
    assert.strictEqual(rec.recordQuota(snap1, { now: t0 }), true)
    assert.strictEqual(rec.recordQuota(snap1, { now: t0 + 60000 }), false)

    // Historical task modified 10 minutes earlier -> stored as baseline (0 delta)
    // Brand-new task modified 5s ago -> recorded as real delta
    const written = rec.recordTasks(
      [
        {
          cascadeId: 'old-task',
          title: '旧任务',
          workspace: 'proj',
          modelLabel: 'Gemini 4 Neon (High)',
          lastModifiedMs: t0 - 10 * 60 * 1000,
          cumulative: {
            calls: 5,
            inputTokens: 50000,
            cacheReadTokens: 100000,
            cacheCreationTokens: 0,
            outputTokens: 5000,
            totalTokens: 155000,
            byGroup: {
              gemini: { calls: 5, inputTokens: 50000, cacheReadTokens: 100000, cacheCreationTokens: 0, outputTokens: 5000 },
            },
          },
        },
        {
          cascadeId: 'new-task',
          title: '新对话',
          workspace: 'whale',
          modelLabel: 'Gemini 4 Neon (High)',
          lastModifiedMs: t0 - 5000,
          cumulative: {
            calls: 1,
            inputTokens: 2000,
            cacheReadTokens: 10000,
            cacheCreationTokens: 0,
            outputTokens: 600,
            totalTokens: 12600,
            byGroup: {
              gemini: { calls: 1, inputTokens: 2000, cacheReadTokens: 10000, cacheCreationTokens: 0, outputTokens: 600 },
            },
          },
        },
      ],
      { now: t0 },
    )
    assert.strictEqual(written, 2)

    // Simulate process restart: same snapshot and same tasks must NOT produce duplicate lines
    const rec2 = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'pc-a', deviceName: '台式机' }),
    })
    assert.strictEqual(rec2.recordQuota(snap1, { now: t0 + 120000 }), false)
    assert.strictEqual(
      rec2.recordTasks(
        [
          {
            cascadeId: 'old-task',
            title: '旧任务',
            lastModifiedMs: t0 - 10 * 60 * 1000,
            cumulative: {
              calls: 5,
              inputTokens: 50000,
              cacheReadTokens: 100000,
              cacheCreationTokens: 0,
              outputTokens: 5000,
              totalTokens: 155000,
              byGroup: {
                gemini: { calls: 5, inputTokens: 50000, cacheReadTokens: 100000, cacheCreationTokens: 0, outputTokens: 5000 },
              },
            },
          },
        ],
        { now: t0 + 120000 },
      ),
      0,
    )

    // Report should only include new-task's tokens, not old-task's baseline
    const report = buildUsageReport(dir, {
      startMs: t0 - 60000,
      endMs: t0 + 300000,
      currentDeviceId: 'pc-a',
      now: t0 + 300000,
    })
    assert.strictEqual(report.summary.tokens.total, 12600)
    assert.strictEqual(report.conversations.length, 1)
    assert.strictEqual(report.conversations[0].cid, 'new-task')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('computeQuotaIntervals handles window resets and deduplicates overlapping multi-device readings', () => {
  const base = Date.parse('2026-11-30T01:00:00Z')
  const r1 = '2026-11-30T06:00:00.000Z'
  const r2 = '2026-11-30T11:00:00.000Z'
  const { streams } = computeQuotaIntervals([
    { t: base, d: 'pc-a', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 10, r: r1 } } } } },
    // pc-b polls 5s later with same 10% -> ignored
    { t: base + 5000, d: 'pc-b', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 10, r: r1 } } } } },
    // pc-a sees 25% -> +15%
    { t: base + 60000, d: 'pc-a', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 25, r: r1 } } } } },
    // pc-b still had stale 22% 2s later -> ignored (no drop/re-count)
    { t: base + 62000, d: 'pc-b', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 22, r: r1 } } } } },
    // pc-b sees 40% -> +15%
    { t: base + 120000, d: 'pc-b', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 40, r: r1 } } } } },
    // Window reset! New window r2 already at 12% -> +12%
    { t: base + 5 * 3600 * 1000 + 60000, d: 'pc-b', g: { gemini: { label: 'Gemini 模型', limits: { five_hour: { p: 12, r: r2 } } } } },
  ])

  const ivs = streams.get('gemini:five_hour').intervals
  assert.deepStrictEqual(
    ivs.map(x => x.delta),
    [15, 15, 12],
  )
  assert.strictEqual(ivs[2].isReset, true)
})

test('multi-device attribution splits concurrent conversations by weighted tokens, rolls up subagents, maps Argon into Gemini, and tracks unattributed', () => {
  const dir = makeTempDir()
  try {
    const t0 = Date.parse('2026-11-30T02:00:00Z')
    const r5h = '2026-11-30T07:00:00.000Z'
    const r7d = '2026-12-06T07:00:00.000Z'

    const recA = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'pc-desktop', deviceName: '家里台式机' }),
    })
    const recB = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'pc-laptop', deviceName: '公司笔记本' }),
    })

    // Initial anchor snapshot at t0 (gemini 10% 5h, 20% 7d)
    recA.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          label: 'Gemini 模型',
          limits: [
            { kind: 'five_hour', percentUsed: 10, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 20, resetsAt: r7d },
          ],
        },
      ]),
      { now: t0 },
    )

    // Interval 1 (t0 + 30s -> t0 + 60s): Only desktop runs main conv1 + its subagent (using Argon model mapped to gemini pool)
    // Quota rises +6% (5h) and +2% (7d) -> 100% exact attribution to conv1 on pc-desktop
    recA.recordTasks(
      [
        {
          cascadeId: 'conv-1',
          title: '重构统计模块',
          workspace: 'whale usage',
          modelLabel: 'Gemini 4 Argon (High)',
          lastModifiedMs: t0 + 25000,
          cumulative: {
            calls: 1,
            inputTokens: 5000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1000,
            totalTokens: 6000,
            byGroup: {
              gemini_argon: { calls: 1, inputTokens: 5000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1000 },
            },
          },
        },
        {
          cascadeId: 'sub-1',
          parentCascadeId: 'conv-1',
          title: '[subagent] search helper',
          workspace: 'whale usage',
          modelLabel: 'Gemini 4 Neon (High)',
          lastModifiedMs: t0 + 28000,
          cumulative: {
            calls: 1,
            inputTokens: 2000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 400,
            totalTokens: 2400,
            byGroup: {
              gemini: { calls: 1, inputTokens: 2000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 400 },
            },
          },
        },
      ],
      { now: t0 + 30000 },
    )
    recA.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          label: 'Gemini 模型',
          limits: [
            { kind: 'five_hour', percentUsed: 16, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 22, resetsAt: r7d },
          ],
        },
      ]),
      { now: t0 + 60000 },
    )

    // Interval 2 (t0 + 90s -> t0 + 120s): Desktop conv-1 AND Laptop conv-2 run concurrently!
    // conv-1 delta weight = 1000*1 + 200*5 = 2000 (25%)
    // conv-2 delta weight = 1000*1 + 1000*5 = 6000 (75%)
    // Quota rises +8% (5h) -> conv-1 gets +2%, conv-2 gets +6%
    recA.recordTasks(
      [
        {
          cascadeId: 'conv-1',
          title: '重构统计模块',
          workspace: 'whale usage',
          modelLabel: 'Gemini 4 Neon (High)',
          lastModifiedMs: t0 + 88000,
          cumulative: {
            calls: 2,
            inputTokens: 6000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1200,
            totalTokens: 7200,
            byGroup: {
              gemini_argon: { calls: 1, inputTokens: 5000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1000 },
              gemini: { calls: 1, inputTokens: 1000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 200 },
            },
          },
        },
      ],
      { now: t0 + 90000 },
    )
    recB.recordTasks(
      [
        {
          cascadeId: 'conv-2',
          title: '排查安卓构建',
          workspace: 'ehviewer',
          modelLabel: 'Gemini 4 Neon (High)',
          lastModifiedMs: t0 + 92000,
          cumulative: {
            calls: 1,
            inputTokens: 1000,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 1000,
            totalTokens: 2000,
            byGroup: {
              gemini: { calls: 1, inputTokens: 1000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1000 },
            },
          },
        },
      ],
      { now: t0 + 95000 },
    )
    recB.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          label: 'Gemini 模型',
          limits: [
            { kind: 'five_hour', percentUsed: 24, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 24, resetsAt: r7d },
          ],
        },
      ]),
      { now: t0 + 120000 },
    )

    // Interval 3 (t0 + 5m): Quota jumps +4% with NO active tasks on either synced PC -> unattributed
    recA.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          label: 'Gemini 模型',
          limits: [
            { kind: 'five_hour', percentUsed: 28, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 25, resetsAt: r7d },
          ],
        },
      ]),
      { now: t0 + 5 * 60000 },
    )

    const report = buildUsageReport(dir, {
      startMs: t0,
      endMs: t0 + 10 * 60000,
      windowKind: 'five_hour',
      currentDeviceId: 'pc-desktop',
      now: t0 + 10 * 60000,
    })

    // Total 5h delta = 6 + 8 + 4 = 18%, Total 7d delta = 2 + 2 + 1 = 5%
    assert.strictEqual(report.summary.fiveHour, 18)
    assert.strictEqual(report.summary.sevenDay, 5)
    assert.strictEqual(report.summary.deviceCount, 2)
    assert.strictEqual(report.summary.conversationCount, 2)

    // Check per-conversation results (sub-1 rolled into conv-1: 6000 + 2400 + 1200 = 9600 tokens)
    const conv1 = report.conversations.find(c => c.cid === 'conv-1')
    const conv2 = report.conversations.find(c => c.cid === 'conv-2')
    const unattr = report.conversations.find(c => c.isUnattributed)
    assert.ok(conv1 && conv2 && unattr)
    assert.strictEqual(conv1.fiveHour, 8) // 6 exact + 2 split
    assert.strictEqual(conv1.attributionMode, 'mixed')
    assert.strictEqual(conv1.tokens.total, 9600)
    assert.strictEqual(conv1.calls, 3) // 2 main + 1 subagent

    assert.strictEqual(conv2.fiveHour, 6) // 75% of 8
    assert.strictEqual(conv2.attributionMode, 'split')
    assert.strictEqual(conv2.deviceId, 'pc-laptop')
    assert.strictEqual(conv2.tokens.total, 2000)

    assert.strictEqual(unattr.fiveHour, 4)
    assert.strictEqual(unattr.deviceId, UNATTRIBUTED_DEVICE_ID)

    // Filter to laptop only
    const laptopReport = buildUsageReport(dir, {
      startMs: t0,
      endMs: t0 + 10 * 60000,
      windowKind: 'five_hour',
      deviceId: 'pc-laptop',
      currentDeviceId: 'pc-desktop',
      now: t0 + 10 * 60000,
    })
    assert.strictEqual(laptopReport.summary.fiveHour, 6)
    assert.strictEqual(laptopReport.summary.tokens.total, 2000)
    assert.strictEqual(laptopReport.conversations.length, 1)
    assert.strictEqual(laptopReport.conversations[0].cid, 'conv-2')
    // Device comparison strip still shows all devices so user can switch
    assert.ok(laptopReport.devices.some(d => d.deviceId === 'pc-desktop' && d.fiveHour === 8))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('migrateDeviceHistory copies and merges JSONL files into a new sync directory without duplicates', () => {
  const srcRoot = makeTempDir()
  const dstRoot = makeTempDir()
  try {
    const t0 = Date.parse('2026-11-30T03:00:00Z')
    const rec = createHistoryRecorder({
      getDir: () => srcRoot,
      getDevice: () => ({ deviceId: 'pc-1', deviceName: '笔记本' }),
    })
    rec.recordQuota(
      usageSnapshot([{ id: 'gemini', limits: [{ kind: 'five_hour', percentUsed: 15, resetsAt: '2026-11-30T08:00:00Z' }] }]),
      { now: t0 },
    )
    rec.recordQuota(
      usageSnapshot([{ id: 'gemini', limits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: '2026-11-30T08:00:00Z' }] }]),
      { now: t0 + 60000 },
    )

    const first = migrateDeviceHistory(srcRoot, dstRoot, 'pc-1')
    assert.ok(first.copiedFiles >= 2) // device.json + quota-2026-11.jsonl

    // Running migration a second time must not duplicate JSONL lines
    const second = migrateDeviceHistory(srcRoot, dstRoot, 'pc-1')
    assert.strictEqual(second.copiedFiles, 0)

    const dstFile = path.join(dstRoot, 'devices', 'pc-1', 'quota-2026-11.jsonl')
    const lines = fs
      .readFileSync(dstFile, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
    assert.strictEqual(lines.length, 2)
  } finally {
    fs.rmSync(srcRoot, { recursive: true, force: true })
    fs.rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('computeQuotaIntervals ignores expired sleep-wake cache and backward resets, and de-overshoots mid-window settlements', () => {
  const tDay1 = Date.parse('2026-12-08T01:00:00Z')
  const rOldWeek = '2026-12-12T21:51:53.000Z'
  const rNewWeek = '2026-12-19T21:51:53.000Z'

  const { streams } = computeQuotaIntervals([
    // Day 1: rises from 29.4% to temporary overshoot 41.6%, then settles to 38.0%
    { t: tDay1, d: 'pc', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 29.4, r: rOldWeek } } } } },
    { t: tDay1 + 6 * 3600000, d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 41.6, r: rOldWeek } } } } },
    { t: tDay1 + 8 * 3600000, d: 'pc', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 38.0, r: rOldWeek } } } } },
    // Day 2: climbs from 38.0% -> 41.9% with a minor oscillation 41.9 -> 41.0 -> 41.8 -> 41.9
    { t: tDay1 + 24 * 3600000, d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 41.9, r: rOldWeek } } } } },
    { t: tDay1 + 24 * 3600000 + 300000, d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 41.0, r: rOldWeek } } } } },
    { t: tDay1 + 24 * 3600000 + 600000, d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 41.8, r: rOldWeek } } } } },
    { t: tDay1 + 25 * 3600000, d: 'pc', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 41.9, r: rOldWeek } } } } },
    // Weekly reset on 12/13 into rNewWeek at 4.0%
    { t: Date.parse('2026-12-13T19:13:42Z'), d: 'pc', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 4.0, r: rNewWeek } } } } },
    // Monday morning: office wakes from sleep and reports stale expired Friday cache (52.4% @ rOldWeek)
    { t: Date.parse('2026-12-14T01:39:53Z'), d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 52.4, r: rOldWeek } } } } },
    // 5 min later office refreshes to real 4.0% @ rNewWeek, then rises to 5.5%
    { t: Date.parse('2026-12-14T01:45:34Z'), d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 4.0, r: rNewWeek } } } } },
    { t: Date.parse('2026-12-14T02:00:00Z'), d: 'office', g: { gemini: { label: 'Gemini 模型', limits: { seven_day: { p: 5.5, r: rNewWeek } } } } },
  ])

  const ivs = streams.get('gemini:seven_day').intervals
  // Day 1 settled gain: 38.0 - 29.4 = 8.6 (overshoot 41.6 shaved)
  // Day 2 gain: 41.0 - 38.0 = 3.0, then 41.8 - 41.0 = 0.8, then 41.9 - 41.8 = 0.1 -> Day 2 total = 3.9 (not swallowed!)
  // Reset into rNewWeek: +4.0 (stale 52.4% completely ignored, no double +4.0% on recovery!)
  // Monday growth: 5.5 - 4.0 = 1.5
  assert.deepStrictEqual(
    ivs.map(x => x.delta),
    [8.6, 3, 0.8, 0.1, 4, 1.5],
  )
  assert.strictEqual(ivs.filter(x => x.isReset).length, 1)
  const total = Math.round(ivs.reduce((s, x) => s + x.delta, 0) * 10) / 10
  assert.strictEqual(total, 18) // (41.9 - 29.4) + 5.5 = 18.0
})

test('recordQuota skips limits whose reset window already expired (sleep-wake stale cache)', () => {
  const dir = makeTempDir()
  try {
    const now = Date.parse('2026-12-14T01:39:53Z')
    const rec = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'office', deviceName: 'Office' }),
    })
    const stale = usageSnapshot([
      {
        id: 'gemini',
        label: 'Gemini 模型',
        limits: [
          { kind: 'five_hour', percentUsed: 11.6, resetsAt: '2026-12-11T11:40:31.000Z' },
          { kind: 'seven_day', percentUsed: 52.4, resetsAt: '2026-12-12T21:51:53.000Z' },
        ],
      },
    ])
    assert.strictEqual(rec.recordQuota(stale, { now }), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('stats renderer formatTokens uses Chinese 万 / 亿 / 万亿 units cleanly', () => {
  const vm = require('vm')
  const statsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'stats.js'), 'utf8')
  const match = statsSource.match(/function formatTrimmed[\s\S]*?function formatTokens\([\s\S]*?\n\}/)
  assert.ok(match, 'formatTokens definition should exist in src/renderer/stats.js')
  const sandbox = {}
  vm.runInNewContext(`${match[0]}; this.formatTokens = formatTokens;`, sandbox)
  const fmt = sandbox.formatTokens

  assert.strictEqual(fmt(0), '0')
  assert.strictEqual(fmt(8500), '8500')
  assert.strictEqual(fmt(12600), '1.26万')
  assert.strictEqual(fmt(215000), '21.5万')
  assert.strictEqual(fmt(1350000), '135万')
  assert.strictEqual(fmt(7850000), '785万')
  assert.strictEqual(fmt(40910000), '4091万')
  assert.strictEqual(fmt(99998000), '1亿')
  assert.strictEqual(fmt(285350000), '2.85亿')
  assert.strictEqual(fmt(650070000), '6.5亿')
  assert.strictEqual(fmt(935420000), '9.35亿')
  assert.strictEqual(fmt(12340000000), '123.4亿')
  assert.strictEqual(fmt(1250000000000), '1.25万亿')
})

test('buildResetCycles and cycleId align reports to exact weekly/5h reset boundaries (current, previous 7d, 14d)', () => {
  const dir = makeTempDir()
  try {
    const rPrev = '2026-12-12T21:51:53.000Z'
    const rCurr = '2026-12-19T21:51:53.000Z'
    const r5h = '2026-12-14T06:45:10.000Z'
    const now = Date.parse('2026-12-14T03:20:00.000Z')

    const rec = createHistoryRecorder({
      getDir: () => dir,
      getDevice: () => ({ deviceId: 'pc-a', deviceName: 'PC' }),
    })

    // Previous weekly cycle (12/06 ~ 12/13 05:51+08): 0% -> 20% -> 56.1%
    rec.recordQuota(
      usageSnapshot([{ id: 'gemini', limits: [{ kind: 'seven_day', percentUsed: 0, resetsAt: rPrev }] }]),
      { now: Date.parse('2026-12-06T00:00:00.000Z') },
    )
    rec.recordQuota(
      usageSnapshot([{ id: 'gemini', limits: [{ kind: 'seven_day', percentUsed: 20, resetsAt: rPrev }] }]),
      { now: Date.parse('2026-12-07T12:00:00.000Z') },
    )
    rec.recordQuota(
      usageSnapshot([{ id: 'gemini', limits: [{ kind: 'seven_day', percentUsed: 56.1, resetsAt: rPrev }] }]),
      { now: Date.parse('2026-12-12T21:50:00.000Z') },
    )

    // Current weekly cycle (12/13 05:51+08 ~ now): resets to 0.1% -> 6.3%
    rec.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          limits: [
            { kind: 'five_hour', percentUsed: 0, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 0.1, resetsAt: rCurr },
          ],
        },
      ]),
      { now: Date.parse('2026-12-12T21:55:00.000Z') },
    )
    rec.recordQuota(
      usageSnapshot([
        {
          id: 'gemini',
          limits: [
            { kind: 'five_hour', percentUsed: 6.0, resetsAt: r5h },
            { kind: 'seven_day', percentUsed: 6.3, resetsAt: rCurr },
          ],
        },
      ]),
      { now: Date.parse('2026-12-14T03:15:00.000Z') },
    )

    const cycles = buildResetCycles(dir, { now })
    assert.strictEqual(cycles.hasWeeklyAnchor, true)
    assert.strictEqual(cycles.hasFiveHourAnchor, true)
    assert.strictEqual(cycles.weeklyResetAt, Date.parse(rCurr))
    assert.ok(cycles.items.some(c => c.id === 'curr_5h'))
    assert.ok(cycles.items.some(c => c.id === 'curr_7d'))
    assert.ok(cycles.items.some(c => c.id === 'prev_7d'))
    assert.ok(cycles.items.some(c => c.id === 'last_14d'))

    const repCurr = buildUsageReport(dir, { now, cycleId: 'curr_7d', windowKind: 'seven_day' })
    assert.strictEqual(repCurr.range.cycleId, 'curr_7d')
    assert.strictEqual(repCurr.summary.sevenDay, 6.3)

    const repPrev = buildUsageReport(dir, { now, cycleId: 'prev_7d', windowKind: 'seven_day' })
    assert.strictEqual(repPrev.range.cycleId, 'prev_7d')
    assert.strictEqual(repPrev.summary.sevenDay, 56.1)

    const rep14d = buildUsageReport(dir, { now, cycleId: 'last_14d', windowKind: 'seven_day' })
    assert.strictEqual(rep14d.range.cycleId, 'last_14d')
    assert.strictEqual(rep14d.summary.sevenDay, 62.4) // 56.1 + 6.3
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
