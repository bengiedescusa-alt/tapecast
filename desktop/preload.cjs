// The only way between the bubble's page and the app around it: messages one
// way and the other, and which system the page runs on.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bubbleHost', {
  platform: process.platform,
  send: (message) => ipcRenderer.send('bubble', message),
  listen: (handler) => ipcRenderer.on('host', (_event, message) => handler(message)),
});
