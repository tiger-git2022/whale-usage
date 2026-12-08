const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('whale', {
  onUsage: fn => ipcRenderer.on('usage', (_e, usage) => fn(usage)),
  onConfig: fn => ipcRenderer.on('config', (_e, config) => fn(config)),
  onShowBubble: fn => ipcRenderer.on('show-bubble', () => fn()),
  onWaits: fn => ipcRenderer.on('waits', (_e, waits) => fn(waits)),
  onTurn: fn => ipcRenderer.on('turn', (_e, turn) => fn(turn)),
  onMotion: fn => ipcRenderer.on('motion', (_e, motion) => fn(motion)),
  onVisible: fn => ipcRenderer.on('visible', (_e, visible) => fn(visible)),
  mouseOverPet: over => ipcRenderer.send('mouse-over-pet', over),
  dragStart: () => ipcRenderer.send('drag-start'),
  dragMove: () => ipcRenderer.send('drag-move'),
  dragEnd: (commit = true) => ipcRenderer.send('drag-end', commit),
  resizeStep: direction => ipcRenderer.send('resize-step', direction),
  openMenu: () => ipcRenderer.send('open-menu'),
  selectGroup: groupId => ipcRenderer.send('select-group', groupId),
})
