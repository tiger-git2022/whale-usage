// Standalone "Antigravity 用量统计" Electron window.
//
// Displays time-range quota consumption, per-device breakdown (with optional OneDrive sync folder),
// and per-conversation quota attribution + exact token consumption.

const { BrowserWindow, dialog, ipcMain, nativeTheme, shell, systemPreferences } = require('electron')
const fs = require('fs')
const path = require('path')
const history = require('./antigravity-history')
const log = require('./log')

let statsWin = null
let bridge = null
let ipcRegistered = false
let notifyTimer = null

function currentTheme() {
  let accent = '#2f80ed'
  try {
    const raw = systemPreferences.getAccentColor?.()
    if (raw && raw.length >= 6) accent = `#${raw.slice(0, 6)}`
  } catch {
    // fallback on non-Windows or restricted env
  }
  return { dark: nativeTheme.shouldUseDarkColors, accent }
}

function isOneDrivePath(dirPath) {
  return /onedrive/i.test(String(dirPath || ''))
}

function buildConfig() {
  const info = bridge.getConfig()
  const defaultDir = history.defaultHistoryDir()
  const historyDir = info.historyDir || defaultDir
  const isCustomDir = path.resolve(historyDir) !== path.resolve(defaultDir)
  return {
    historyDir,
    defaultDir,
    isCustomDir,
    isOneDrive: isOneDrivePath(historyDir),
    oneDriveDir: history.detectOneDriveDir(),
    deviceId: info.deviceId,
    deviceName: info.deviceName,
    ...currentTheme(),
  }
}

function registerIpc() {
  if (ipcRegistered) return
  ipcRegistered = true

  ipcMain.handle('stats:report', (_e, query = {}) => {
    const config = buildConfig()
    const report = history.buildUsageReport(config.historyDir, {
      startMs: typeof query.startMs === 'number' ? query.startMs : undefined,
      endMs: typeof query.endMs === 'number' ? query.endMs : undefined,
      cycleId: typeof query.cycleId === 'string' ? query.cycleId : undefined,
      windowKind: query.windowKind === 'seven_day' ? 'seven_day' : 'five_hour',
      deviceId: query.deviceId || 'all',
      groupId: query.groupId || 'all',
      bucketMode: query.bucketMode || 'auto',
      currentDeviceId: config.deviceId,
      currentDeviceName: config.deviceName,
    })
    return { report, config }
  })

  ipcMain.handle('stats:choose-dir', async () => {
    const prev = buildConfig()
    const defaultPath = prev.isCustomDir
      ? prev.historyDir
      : prev.oneDriveDir || prev.historyDir
    const result = await dialog.showOpenDialog(statsWin || undefined, {
      title: '选择反重力用量历史同步文件夹（推荐选 OneDrive 里的专用目录）',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) {
      return { ok: false, canceled: true, config: prev }
    }
    const chosen = result.filePaths[0]
    try {
      fs.mkdirSync(chosen, { recursive: true })
      const migrated = history.migrateDeviceHistory(prev.historyDir, chosen, prev.deviceId)
      bridge.setHistoryDir(chosen)
      const next = buildConfig()
      log.info('antigravity history dir changed:', prev.historyDir, '->', chosen, `(migrated ${migrated.copiedFiles} files)`)
      return { ok: true, canceled: false, copiedFiles: migrated.copiedFiles, config: next }
    } catch (err) {
      log.warn('failed to set antigravity history dir:', err.message)
      return { ok: false, canceled: false, error: err.message, config: prev }
    }
  })

  ipcMain.handle('stats:reset-dir', () => {
    const prev = buildConfig()
    const target = history.defaultHistoryDir()
    try {
      const migrated = history.migrateDeviceHistory(prev.historyDir, target, prev.deviceId)
      bridge.setHistoryDir(null)
      const next = buildConfig()
      log.info('antigravity history dir reset to local:', target, `(migrated ${migrated.copiedFiles} files)`)
      return { ok: true, copiedFiles: migrated.copiedFiles, config: next }
    } catch (err) {
      log.warn('failed to reset antigravity history dir:', err.message)
      return { ok: false, error: err.message, config: prev }
    }
  })

  ipcMain.handle('stats:open-dir', () => {
    const cfg = buildConfig()
    try {
      fs.mkdirSync(cfg.historyDir, { recursive: true })
    } catch {}
    shell.openPath(cfg.historyDir)
    return { ok: true }
  })

  ipcMain.handle('stats:set-device-name', (_e, rawName) => {
    const name = String(rawName || '').trim().slice(0, 40)
    if (!name) return { ok: false, error: '设备名称不能为空', config: buildConfig() }
    bridge.setDeviceName(name)
    return { ok: true, config: buildConfig() }
  })

  ipcMain.handle('stats:refresh', () => {
    bridge.refreshNow?.()
    return { ok: true }
  })

  nativeTheme.on('updated', () => {
    if (statsWin && !statsWin.isDestroyed()) {
      statsWin.webContents.send('stats:theme', currentTheme())
    }
  })
}

function init(options) {
  bridge = options
  registerIpc()
}

function open() {
  if (!bridge) return
  if (statsWin && !statsWin.isDestroyed()) {
    if (statsWin.isMinimized()) statsWin.restore()
    statsWin.show()
    statsWin.focus()
    return
  }

  const theme = currentTheme()
  statsWin = new BrowserWindow({
    width: 960,
    height: 700,
    minWidth: 720,
    minHeight: 520,
    title: '反重力用量统计 - Whale Usage',
    icon: bridge.iconPath,
    autoHideMenuBar: true,
    backgroundColor: theme.dark ? '#181b22' : '#f4f6fa',
    webPreferences: {
      preload: path.join(__dirname, 'stats-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  const win = statsWin
  win.on('closed', () => {
    if (statsWin === win) statsWin = null
  })
  win.loadFile(path.join(__dirname, 'renderer', 'stats.html'))
}

function notifyUpdated() {
  if (!statsWin || statsWin.isDestroyed()) return
  clearTimeout(notifyTimer)
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    if (statsWin && !statsWin.isDestroyed()) {
      statsWin.webContents.send('stats:updated')
    }
  }, 600)
}

function close() {
  clearTimeout(notifyTimer)
  notifyTimer = null
  if (statsWin && !statsWin.isDestroyed()) statsWin.close()
}

module.exports = { init, open, close, notifyUpdated }
