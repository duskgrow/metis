'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('metisDesktop', {
  getSnapshot: () => ipcRenderer.invoke('metis:get-snapshot'),
  selectNode: (nodeId) => ipcRenderer.invoke('metis:select-node', nodeId),
  reloadNode: (nodeId) => ipcRenderer.invoke('metis:reload-node', nodeId),
  refreshHub: () => ipcRenderer.invoke('metis:refresh-hub'),
  setModalOpen: (open) => ipcRenderer.invoke('metis:set-modal-open', open),
  saveSettings: (payload) => ipcRenderer.invoke('metis:save-settings', payload),
  copyPublicKey: () => ipcRenderer.invoke('metis:copy-public-key'),
  openDevTools: () => ipcRenderer.invoke('metis:open-devtools'),
  onSnapshot: (callback) => {
    const listener = (_event, snapshot) => callback(snapshot)
    ipcRenderer.on('metis:snapshot', listener)
    return () => ipcRenderer.removeListener('metis:snapshot', listener)
  },
})
