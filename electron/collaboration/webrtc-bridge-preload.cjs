const { ipcRenderer } = require('electron');

ipcRenderer.on('webrtc:open-peer', (event, options) => {
  window.postMessage({ type: 'webrtc:open-peer', options }, '*', event.ports);
});
