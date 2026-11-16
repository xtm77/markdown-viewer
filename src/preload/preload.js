'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const subscribe = (channel) => (callback) => {
  ipcRenderer.on(channel, (_event, payload) => callback(payload));
};

contextBridge.exposeInMainWorld('api', {
  ready: () => ipcRenderer.send('renderer:ready'),
  openDialog: () => ipcRenderer.send('doc:open-dialog'),
  openFolderDialog: () => ipcRenderer.send('tree:open-folder-dialog'),
  // jump: 검색 결과에서 열 때 이동할 { line, query }
  openPath: (filePath, jump) => ipcRenderer.send('doc:open-path', filePath, jump),
  openLink: (url) => ipcRenderer.send('link:open', url),
  pathForFile: (file) => webUtils.getPathForFile(file),
  listDir: (dir) => ipcRenderer.invoke('tree:list', dir),
  search: (id, query) => ipcRenderer.send('search:start', { id, query }),
  cancelSearch: () => ipcRenderer.send('search:cancel'),
  zoomStep: (direction) => ipcRenderer.send('zoom:step', direction),
  onDocument: subscribe('doc:loaded'),
  onError: subscribe('doc:error'),
  onTreeRoot: subscribe('tree:root'),
  onTreeChanged: subscribe('tree:changed'),
  onToggleSidebar: subscribe('ui:toggle-sidebar'),
  onShowTab: subscribe('ui:show-tab'),
  onFind: subscribe('ui:find'),
  onZoom: subscribe('ui:zoom'),
  onSearchNames: subscribe('search:names'),
  onSearchContent: subscribe('search:content'),
  onSearchProgress: subscribe('search:progress'),
  onSearchDone: subscribe('search:done'),
});
