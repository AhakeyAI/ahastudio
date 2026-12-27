const { ipcRenderer, contextBridge } = require('electron');
contextBridge.exposeInMainWorld('floatUI', {
  send: (op, value) => ipcRenderer.send('room:action', op, value),
  listen: (fn) => ipcRenderer.on('room:state', (_, value) => fn(value)),
});
