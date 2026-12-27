const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('captureUI', {
  send: (op, value, generation) => ipcRenderer.send('capture:action', op, value, generation),
  listen: (fn) => ipcRenderer.on('capture:state', (_, s) => fn(s)),
});
