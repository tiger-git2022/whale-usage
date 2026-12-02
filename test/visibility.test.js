const test = require('node:test')
const assert = require('node:assert')
const { DEFAULT_TOGGLE_SHORTCUT, shouldShowPet, normalizeShortcut, trayTooltip } = require('../src/visibility')

test('shouldShowPet hides the pet whenever hidden is true, even in open or forceShow modes', () => {
  assert.strictEqual(
    shouldShowPet({ hasHost: true, minimized: false, hostInFront: true, showWhen: 'front', hidden: true }),
    false,
  )
  assert.strictEqual(
    shouldShowPet({ hasHost: true, minimized: false, hostInFront: false, showWhen: 'open', hidden: true }),
    false,
  )
  assert.strictEqual(
    shouldShowPet({ hasHost: true, minimized: false, hostInFront: true, forceShow: true, hidden: true }),
    false,
  )
})

test('shouldShowPet follows host presence, minimized state, front focus, and showWhen when not hidden', () => {
  assert.strictEqual(shouldShowPet({ hasHost: false, hostInFront: true }), false)
  assert.strictEqual(shouldShowPet({ hasHost: true, minimized: true, hostInFront: true, showWhen: 'open' }), false)
  assert.strictEqual(shouldShowPet({ hasHost: true, hostInFront: false, showWhen: 'front' }), false)
  assert.strictEqual(shouldShowPet({ hasHost: true, hostInFront: true, showWhen: 'front' }), true)
  assert.strictEqual(shouldShowPet({ hasHost: true, selfInFront: true, showWhen: 'front' }), true)
  assert.strictEqual(shouldShowPet({ hasHost: true, dragging: true, showWhen: 'front' }), true)
  assert.strictEqual(shouldShowPet({ hasHost: true, hostInFront: false, showWhen: 'open' }), true)
})

test('normalizeShortcut keeps custom accelerators, trims whitespace, and allows disabling', () => {
  assert.strictEqual(normalizeShortcut(undefined), DEFAULT_TOGGLE_SHORTCUT)
  assert.strictEqual(normalizeShortcut('  Ctrl+Alt+H  '), 'Ctrl+Alt+H')
  assert.strictEqual(normalizeShortcut(''), '')
  assert.strictEqual(normalizeShortcut(null), '')
  assert.strictEqual(normalizeShortcut(false), '')
})

test('trayTooltip indicates update progress, hidden state, and active host', () => {
  assert.strictEqual(trayTooltip({ updateProgress: '正在下载更新 50%', hidden: true }), 'Whale Usage：正在下载更新 50%')
  assert.strictEqual(trayTooltip({ hidden: true, activeHost: 'antigravity' }), 'Whale Usage：已隐藏（点击恢复显示）')
  assert.strictEqual(trayTooltip({ hidden: false, activeHost: 'antigravity' }), 'Whale Usage：Antigravity 额度')
  assert.strictEqual(trayTooltip({ hidden: false, activeHost: 'claude' }), 'Whale Usage：Claude 额度')
})
