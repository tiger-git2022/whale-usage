// Pure visibility, shortcut, and tray tooltip helpers for the overlay pet.

const DEFAULT_TOGGLE_SHORTCUT = 'Alt+Shift+W'

function shouldShowPet({
  hasHost = false,
  minimized = false,
  hostInFront = false,
  selfInFront = false,
  dragging = false,
  showWhen = 'front',
  hidden = false,
  forceShow = false,
} = {}) {
  if (!hasHost || minimized || hidden) return false
  if (showWhen === 'open' || forceShow) return true
  return Boolean(hostInFront || selfInFront || dragging)
}

function normalizeShortcut(value) {
  if (value === null || value === false) return ''
  if (typeof value !== 'string') return DEFAULT_TOGGLE_SHORTCUT
  return value.trim()
}

function trayTooltip({ updateProgress = null, hidden = false, activeHost = 'claude' } = {}) {
  if (updateProgress) return `Whale Usage：${updateProgress}`
  if (hidden) return 'Whale Usage：已隐藏（点击恢复显示）'
  const hostText = activeHost === 'antigravity' ? 'Antigravity 额度' : 'Claude 额度'
  return `Whale Usage：${hostText}`
}

module.exports = {
  DEFAULT_TOGGLE_SHORTCUT,
  shouldShowPet,
  normalizeShortcut,
  trayTooltip,
}
