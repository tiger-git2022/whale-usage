const test = require('node:test')
const assert = require('node:assert')
const {
  hostOfExePath,
  toolWindowExStyle,
  isTopMostExStyle,
  isTopMost,
  ensureTopMost,
  WS_EX_TOPMOST,
  WS_EX_TOOLWINDOW,
  WS_EX_APPWINDOW,
} = require('../src/win32')

test('hostOfExePath recognizes Claude and Antigravity desktop executables only', () => {
  assert.strictEqual(hostOfExePath('C:\\Users\\tiger\\AppData\\Local\\AnthropicClaude\\Claude.exe'), 'claude')
  assert.strictEqual(hostOfExePath('C:\\Users\\tiger\\.local\\bin\\claude.exe'), null)
  assert.strictEqual(hostOfExePath('C:\\Users\\tiger\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'), 'antigravity')
  assert.strictEqual(hostOfExePath('C:\\Program Files\\Microsoft VS Code\\Code.exe'), null)
  assert.strictEqual(hostOfExePath(''), null)
})

test('toolWindowExStyle sets WS_EX_TOOLWINDOW and clears WS_EX_APPWINDOW while preserving other bits', () => {
  const WS_EX_LAYERED = 0x00080000
  const base = WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_APPWINDOW
  const next = toolWindowExStyle(base)
  assert.strictEqual(Boolean(next & WS_EX_TOOLWINDOW), true)
  assert.strictEqual(Boolean(next & WS_EX_APPWINDOW), false)
  assert.strictEqual(Boolean(next & WS_EX_LAYERED), true)
  assert.strictEqual(Boolean(next & WS_EX_TOPMOST), true)
  assert.strictEqual(toolWindowExStyle(next), next)
})

test('isTopMostExStyle detects WS_EX_TOPMOST accurately', () => {
  assert.strictEqual(isTopMostExStyle(0x002800a0), false)
  assert.strictEqual(isTopMostExStyle(0x002800a0 | WS_EX_TOPMOST), true)
  assert.strictEqual(isTopMostExStyle(0), false)
})

test('isTopMost and ensureTopMost handle empty or invalid window handles safely', () => {
  assert.strictEqual(isTopMost(null), false)
  assert.strictEqual(isTopMost(Buffer.alloc(0)), false)
  assert.strictEqual(ensureTopMost(null), false)
  assert.strictEqual(ensureTopMost(Buffer.alloc(8)), false)
})
