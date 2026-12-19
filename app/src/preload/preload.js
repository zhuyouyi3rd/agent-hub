'use strict'
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('hub', {
  init: () => ipcRenderer.invoke('hub:init'),
  saveConfig: (cfg) => ipcRenderer.invoke('hub:saveConfig', cfg),
  testProvider: (p) => ipcRenderer.invoke('hub:testProvider', p),

  send: (payload) => ipcRenderer.invoke('hub:send', payload),
  interrupt: (payload) => ipcRenderer.invoke('hub:interrupt', payload),
  resolve: (payload) => ipcRenderer.invoke('hub:resolve', payload),
  answer: (payload) => ipcRenderer.invoke('hub:answer', payload),
  confirm: (payload) => ipcRenderer.invoke('hub:confirm', payload),
  toggleComputer: (on) => ipcRenderer.invoke('hub:toggleComputer', on),

  flowList: () => ipcRenderer.invoke('hub:flowList'),
  flowGet: (id) => ipcRenderer.invoke('hub:flowGet', { id }),
  setActiveCanvas: (id) => ipcRenderer.invoke('hub:setActiveCanvas', { id }),
  flowSave: (flow) => ipcRenderer.invoke('hub:flowSave', { flow }),
  flowExport: (payload) => ipcRenderer.invoke('hub:flowExport', payload || {}),
  flowCreate: (payload) => ipcRenderer.invoke('hub:flowCreate', payload || {}),
  flowRename: (id, name) => ipcRenderer.invoke('hub:flowRename', { id, name }),
  flowDelete: (id) => ipcRenderer.invoke('hub:flowDelete', { id }),
  flowRun: (flow, options) => ipcRenderer.invoke('hub:flowRun', { flow, options: options || {} }),
  flowStop: () => ipcRenderer.invoke('hub:flowStop'),
  flowRuns: (flowId) => ipcRenderer.invoke('hub:flowRuns', { flowId: flowId || '' }),
  flowRunSave: (run) => ipcRenderer.invoke('hub:flowRunSave', { run }),
  flowPromptAnswer: (token, value) => ipcRenderer.invoke('hub:flowPromptAnswer', { token, value }),
  // 登录页用（主界面不调用）
  login: {
    list: () => ipcRenderer.invoke('login:list'),
    create: (payload) => ipcRenderer.invoke('login:create', payload),
    pick: (payload) => ipcRenderer.invoke('login:pick', payload)
  },
  stop: (payload) => ipcRenderer.invoke('hub:stop', payload),
  reset: () => ipcRenderer.invoke('hub:reset'),
  switchWs: (payload) => ipcRenderer.invoke('hub:switchWs', payload),
  createWs: (payload) => ipcRenderer.invoke('hub:createWs', payload),
  removeWs: (payload) => ipcRenderer.invoke('hub:removeWs', payload),

  snapshot: (payload) => ipcRenderer.invoke('hub:snapshot', payload),
  snapList: () => ipcRenderer.invoke('hub:snapList'),
  snapCommit: (payload) => ipcRenderer.invoke('hub:snapCommit', payload),
  snapRestore: (payload) => ipcRenderer.invoke('hub:snapRestore', payload),
  snapRename: (payload) => ipcRenderer.invoke('hub:snapRename', payload),
  snapDelete: (payload) => ipcRenderer.invoke('hub:snapDelete', payload),
  confirmSnapDelete: (payload) => ipcRenderer.invoke('hub:confirmSnapDelete', payload),
  restore: (payload) => ipcRenderer.invoke('hub:restore', payload),

  theme: (t) => ipcRenderer.invoke('hub:theme', t),
  readImage: (payload) => ipcRenderer.invoke('hub:readImage', payload),
  openPath: (payload) => ipcRenderer.invoke('hub:openPath', payload),
  openUrl: (url) => ipcRenderer.invoke('hub:openUrl', { url }),
  stopProcess: (id) => ipcRenderer.invoke('hub:stopProcess', { id }),
  runtimeInfo: () => ipcRenderer.invoke('hub:runtimeInfo'),
  deleteMessage: (payload) => ipcRenderer.invoke('hub:deleteMessage', payload),
  searchMessages: (payload) => ipcRenderer.invoke('hub:searchMessages', payload),
  deleteSnapshot: (payload) => ipcRenderer.invoke('hub:deleteSnapshot', payload),
  dbStats: () => ipcRenderer.invoke('hub:dbStats'),
  pickFolder: () => ipcRenderer.invoke('hub:pickFolder'),
  openFolder: (p) => ipcRenderer.invoke('hub:openFolder', p),

  onEvent: (cb) => {
    const handler = (_e, data) => cb(data)
    ipcRenderer.on('hub:event', handler)
    return () => ipcRenderer.removeListener('hub:event', handler)
  }
})