const test = require('node:test')
const assert = require('node:assert')
const {
  isLimitBanner,
  isModelLabel,
  extractModelLabel,
  bannerDue,
} = require('../src/composer')

test('isLimitBanner knows the weekly limit banner in Chinese and English', () => {
  assert.ok(isLimitBanner('即将达到每周使用限额11月8日周日 23:00 重置'))
  assert.ok(isLimitBanner('已达到每周使用限额'))
  assert.ok(isLimitBanner('Approaching weekly usage limit'))
  assert.ok(isLimitBanner("You're close to your weekly limit"))
  // Other status bars and the usage button's text stay alone
  assert.ok(!isLimitBanner('用量：每周 · 所有模型：76%周日23:00 重置'))
  assert.ok(!isLimitBanner('Claude 正在回复'))
  assert.ok(!isLimitBanner('即将达到 5 小时使用限额'))
})

test('bannerDue waits for a high weekly figure, spaces checks, and waits for more use after closing', () => {
  const now = 10 * 60 * 60 * 1000
  assert.strictEqual(bannerDue({ weeklyPercent: 40, now }), false)
  assert.strictEqual(bannerDue({ weeklyPercent: 69.9, now }), false)
  assert.strictEqual(bannerDue({ weeklyPercent: 76, now }), true)
  // Unknown use: look anyway
  assert.strictEqual(bannerDue({ weeklyPercent: null, now }), true)
  assert.strictEqual(bannerDue({ weeklyPercent: 80, checkedAt: now - 1000, now }), false)
  assert.strictEqual(bannerDue({ weeklyPercent: 80, checkedAt: now - 3000, now }), true)
  // Closed at 76%: quiet until 79%, however long it takes
  const dismissed = { at: now - 5 * 60 * 60 * 1000, weeklyPercent: 76 }
  assert.strictEqual(bannerDue({ weeklyPercent: 78.9, dismissed, now }), false)
  assert.strictEqual(bannerDue({ weeklyPercent: 79, dismissed, now }), true)
  // The week started over and climbed back: look again
  assert.strictEqual(bannerDue({ weeklyPercent: 72, dismissed, now }), true)
  // Use not known: a half-hour rest instead
  assert.strictEqual(bannerDue({ weeklyPercent: null, dismissed: { at: now - 10 * 60 * 1000, weeklyPercent: 76 }, now }), false)
  assert.strictEqual(bannerDue({ weeklyPercent: null, dismissed: { at: now - 31 * 60 * 1000, weeklyPercent: 76 }, now }), true)
})

test('isModelLabel and extractModelLabel recognize Antigravity model picker labels', () => {
  assert.strictEqual(extractModelLabel('Gemini 4 Neon (High)'), 'Gemini 4 Neon (High)')
  assert.strictEqual(extractModelLabel('Gemini 4 Neon 高'), 'Gemini 4 Neon 高')
  assert.strictEqual(extractModelLabel('Gemini 4 Argon\n中'), 'Gemini 4 Argon 中')
  assert.strictEqual(extractModelLabel('Gemini 4 Neon\nExtra High'), 'Gemini 4 Neon Extra High')
  assert.strictEqual(extractModelLabel('Claude Opus 5.5\nHigh'), 'Claude Opus 5.5 High')
  assert.strictEqual(extractModelLabel('Orchestrator (Argon)'), 'Orchestrator (Argon)')
  assert.strictEqual(extractModelLabel('Claude Sonnet 4.6'), 'Claude Sonnet 4.6')
  assert.strictEqual(extractModelLabel('Model: Gemini 2.5 Flash'), 'Gemini 2.5 Flash')
  assert.strictEqual(extractModelLabel('Select model, current: Gemini 4 Neon High'), 'Gemini 4 Neon High')
  assert.strictEqual(extractModelLabel('Select model, current: Gemini 4 Neon (Extra High)'), 'Gemini 4 Neon (Extra High)')
  assert.strictEqual(extractModelLabel('Select model, current: Claude Opus 5.5 (High)'), 'Claude Opus 5.5 (High)')
  assert.strictEqual(extractModelLabel('Select model, current: GPT-OSS 120B (Medium)'), 'GPT-OSS 120B (Medium)')
  assert.strictEqual(extractModelLabel('选择模型，当前：Gemini 4 Neon 高'), 'Gemini 4 Neon 高')
  assert.strictEqual(extractModelLabel('GPT-OSS 120B'), 'GPT-OSS 120B')
  assert.ok(!isModelLabel('GPT-OSS 120B (Medium) Notice'))
  assert.ok(!isModelLabel('Select model, current: Gemini 4 Neon High, extra note'))
  assert.ok(!isModelLabel('Gemini 4 Neon 中 新建'))
  assert.ok(!isModelLabel('Gemini 4 Carbon 不可用'))
  assert.ok(!isModelLabel('Claude Whale'))
  assert.ok(!isModelLabel('https://antigravity.google/docs/gemini'))
  assert.ok(!isModelLabel('这是一段很长的聊天消息内容，提到了 Gemini 和 Claude 但是绝对不应该被误认为模型选择器按钮名称'))
  assert.ok(!isModelLabel('line1\nGemini 2.5 Pro'))
})

test('fitToWindow maps a box Windows scaled back onto the real window', () => {
  const { fitToWindow } = require('../src/composer')
  const real = { left: -8, top: -8, right: 2568, bottom: 1400 }
  const box = { left: 100, top: 1200, right: 2400, bottom: 1300 }
  // Same size: left alone
  assert.strictEqual(fitToWindow(box, real, real), box)
  assert.strictEqual(fitToWindow(box, null, real), box)
  // The reader still thinks the display is at 100% while it is at 175%
  const k = 1 / 1.75
  const s = r => ({ left: r.left * k, top: r.top * k, right: r.right * k, bottom: r.bottom * k })
  const fitted = fitToWindow(s(box), s(real), real)
  for (const side of ['left', 'top', 'right', 'bottom']) assert.ok(Math.abs(fitted[side] - box[side]) <= 1, side)
  // The window is being resized: the answer is a moment behind, so sizes differ, but nothing is scaled
  const widened = { ...real, right: real.right + 300 }
  assert.strictEqual(fitToWindow(box, real, widened), box)
  const nudged = { ...real, right: real.right + 20, bottom: real.bottom + 10 }
  assert.strictEqual(fitToWindow(box, real, nudged), box)
})
