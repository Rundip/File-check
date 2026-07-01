const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('docCheck', {
  // mode: 'multi' (select many folders at once) | 'subfolders' (one parent -> its subfolders)
  pickFolders: (mode) => ipcRenderer.invoke('pick-folders', mode),
  // open a folder (or file) in Windows Explorer
  openPath: (target) => ipcRenderer.invoke('open-path', target),
  // start a native drag of real files out to Explorer
  startDrag: (files) => ipcRenderer.send('start-drag', files),
  // move/copy selected files into a folder the user picks (returns a summary)
  transferFiles: (payload) => ipcRenderer.invoke('transfer-files', payload),
  // re-scan a folder by absolute path (to refresh after a move)
  readFolder: (fullPath) => ipcRenderer.invoke('read-folder', fullPath),
});
