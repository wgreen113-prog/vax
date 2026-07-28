const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('vax', {
  // Electron 32+ removed File.path — this is the supported way to get the real
  // on-disk path of a drag-and-dropped File so we can import it.
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // window
  minimize:    () => ipcRenderer.invoke('window-minimize'),
  maximize:    () => ipcRenderer.invoke('window-maximize'),
  close:       () => ipcRenderer.invoke('window-close'),

  // config
  getConfig:   () => ipcRenderer.invoke('get-config'),
  saveConfig:  (cfg) => ipcRenderer.invoke('save-config', cfg),

  // comfy
  checkComfy:       () => ipcRenderer.invoke('check-comfy'),
  listCheckpoints:  () => ipcRenderer.invoke('list-checkpoints'),
  listLoras:        () => ipcRenderer.invoke('list-loras'),
  listControlnets:  () => ipcRenderer.invoke('list-controlnets'),
  generateImage:    (params) => ipcRenderer.invoke('generate-image', params),

  // ollama
  promptFromDescription: (data) => ipcRenderer.invoke('prompt-from-description', data),
  describeImage:         (data) => ipcRenderer.invoke('describe-image', data),

  // library
  pickImages:              () => ipcRenderer.invoke('pick-images'),
  importImage:             (data) => ipcRenderer.invoke('import-image', data),
  saveGeneratedToLibrary:  (data) => ipcRenderer.invoke('save-generated-to-library', data),
  listLibrary:             () => ipcRenderer.invoke('list-library'),
  updateRefTags:  (data) => ipcRenderer.invoke('update-ref-tags', data),
  saveRefAnalysis: (data) => ipcRenderer.invoke('save-ref-analysis', data),
  deleteRef:      (id) => ipcRenderer.invoke('delete-ref', id),
  openOutputFolder: () => ipcRenderer.invoke('open-output-folder'),

  // vex bridge
  onVexPrompt: (cb) => ipcRenderer.on('vex-prompt', (_, data) => cb(data)),
  sendToVex:   (data) => ipcRenderer.invoke('send-to-vex', data),
  critiqueGeneration: (data) => ipcRenderer.invoke('critique-generation', data),
  refineWithVex:      (data) => ipcRenderer.invoke('refine-with-vex', data),

  // history (disk-backed)
  historyList:   () => ipcRenderer.invoke('history-list'),
  historyAdd:    (data) => ipcRenderer.invoke('history-add', data),
  historyClear:  () => ipcRenderer.invoke('history-clear'),
  historyDelete: (id) => ipcRenderer.invoke('history-delete', id)
})
