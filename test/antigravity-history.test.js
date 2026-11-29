const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
  UNATTRIBUTED_DEVICE_ID,
  createHistoryRecorder,
  computeQuotaIntervals,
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
