const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('docCheck', {
  // mode: 'multi' (select many folders at once) | 'subfolders' (one parent -> its subfolders)
  pickFolders: (mode) => ipcRenderer.invoke('pick-folders', mode),
  // add folders by absolute path (drag & drop, session restore)
  addPaths: (paths) => ipcRenderer.invoke('add-paths', paths),
  // open a folder (or file) in Windows Explorer
  openPath: (target) => ipcRenderer.invoke('open-path', target),
  // start a native drag of real files out to Explorer
  startDrag: (files) => ipcRenderer.send('start-drag', files),
  // move/copy selected files into a folder the user picks (returns a summary)
  transferFiles: (payload) => ipcRenderer.invoke('transfer-files', payload),
  // rename files in place: { items: [{ abs, newName }] }
  renameFiles: (payload) => ipcRenderer.invoke('rename-files', payload),
  // undo the last move/rename (one step)
  getUndo: () => ipcRenderer.invoke('get-undo'),
  undoLast: () => ipcRenderer.invoke('undo-last'),
  // re-scan a folder by absolute path (to refresh after a move)
  readFolder: (fullPath) => ipcRenderer.invoke('read-folder', fullPath),
  // sizes for matched files only — the scan skips stat for speed
  statFiles: (paths) => ipcRenderer.invoke('stat-files', paths),
  // tiny JSON store in userData: keys 'presets' | 'session'
  storeGet: (key) => ipcRenderer.invoke('store-get', key),
  storeSet: (key, value) => ipcRenderer.invoke('store-set', key, value),
  // write bytes to a user-chosen path (Excel/CSV export)
  saveFile: (payload) => ipcRenderer.invoke('save-file', payload),
  // keyword-set backup to/from a JSON file the user picks
  exportJson: (payload) => ipcRenderer.invoke('export-json', payload),
  importJson: () => ipcRenderer.invoke('import-json'),
  // Electron 32+ removed File.path; this is the supported replacement.
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (e) { return ''; }
  },
});
