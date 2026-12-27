const { ipcRenderer } = require('electron');
addEventListener('DOMContentLoaded', () => {
  const send = (op, args) => ipcRenderer.send('test:dock', op, args);
  for (const id of ['select', 'mark', 'back']) document.getElementById(id).onclick = () => send(id);
  const handle = document.querySelector('strong');
  let drag;
  handle.onpointerdown = (e) => {
    drag = [e.clientX, e.clientY];
  };
  window.onpointerup = (e) => {
    if (drag) send('move', [e.clientX - drag[0], e.clientY - drag[1]]);
    drag = null;
  };
  ipcRenderer.on('test:packet', (_, p) => {
    document.querySelector('span').textContent = p?.label ?? '';
    document.querySelector('img').src = p?.screenshot?.dataUrl ?? '';
  });
});
