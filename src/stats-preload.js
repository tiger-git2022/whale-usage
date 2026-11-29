const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('statsApi', {
  getReport: query => ipcRenderer.invoke('stats:report', query),
  chooseSyncDir: () => ipcRenderer.invoke('stats:choose-dir'),
  resetSyncDir: () => ipcRenderer.invoke('stats:reset-dir'),
  openSyncDir: () => ipcRenderer.invoke('stats:open-dir'),
  setDeviceName: name => ipcRenderer.invoke('stats:set-device-name', name),
  refreshNow: () => ipcRenderer.invoke('stats:refresh'),
  onTheme: fn => ipcRenderer.on('stats:theme', (_e, theme) => fn(theme)),
  onHistoryUpdated: fn => ipcRenderer.on('stats:updated', () => fn()),
})
