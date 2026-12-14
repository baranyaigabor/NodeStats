/* eslint-disable @typescript-eslint/no-require-imports -- Electron's sandboxed preload uses CommonJS. */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nodeStatsPanel', {
    onState: (listener) => ipcRenderer.on('tray:state', (_event, state) => listener(state)),
    onVisibility: (listener) => ipcRenderer.on('tray:visibility', (_event, visible) => listener(visible === true)),
    action: (action, nodeId) => ipcRenderer.send('tray:action', action, nodeId),
    resize: (height) => ipcRenderer.send('tray:resize', height),
    close: () => ipcRenderer.send('tray:close'),
})
