'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, shell, nativeTheme } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const { renderMarkdown } = require('./markdown');
const { MARKDOWN_EXTENSIONS, isMarkdown, isIgnoredPath, listDir } = require('./file-tree');
const { buildFileIndex, searchNames, searchContent } = require('./search');

const APP_NAME = 'Markdown Viewer';
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const THEMES = ['system', 'light', 'dark'];
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const MIN_CONTENT_QUERY = 2; // 내용 검색을 시작하는 최소 글자 수
const MAX_QUERY_LENGTH = 200;
const isMac = process.platform === 'darwin';

/** @type {Map<BrowserWindow, WindowState>} */
const windows = new Map();
const pendingFiles = []; // 앱 준비 전에 들어온 열기 요청 (macOS open-file)
let settings = {};

// ---------------------------------------------------------------- 설정

const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  Object.assign(settings, patch);
  fs.promises.writeFile(settingsPath(), JSON.stringify(settings, null, 2)).catch(() => {});
}

// ---------------------------------------------------------------- 창

/** @param {{filePath?: string|null, rootDir?: string|null}} [initial] */
function createWindow({ filePath = null, rootDir = null } = {}) {
  const origin = BrowserWindow.getFocusedWindow();
  const [x, y] = origin ? origin.getPosition().map((v) => v + 24) : [];

  const win = new BrowserWindow({
    x,
    y,
    width: 1100,
    height: 800,
    minWidth: 480,
    minHeight: 320,
    show: false,
    title: APP_NAME,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d1117' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  /** @typedef {{filePath: string|null, initialPath: string|null, ready: boolean,
   *   watcher: fs.FSWatcher|null, timer: NodeJS.Timeout|null, seq: number,
   *   history: string[], index: number, rootDir: string|null,
   *   treeWatcher: fs.FSWatcher|null, treeTimer: NodeJS.Timeout|null,
   *   emptyCache: Map<string, boolean>,
   *   fileIndex: Promise<{files: string[], truncated: boolean}>|null,
   *   search: AbortController|null}} WindowState */
  const state = {
    filePath: null,
    initialPath: filePath,
    ready: false,
    watcher: null,
    timer: null,
    seq: 0,
    history: [],
    index: -1,
    rootDir: null,
    treeWatcher: null,
    treeTimer: null,
    emptyCache: new Map(), // 폴더별 "마크다운 없음" 판정
    fileIndex: null, // 검색용 파일 목록. 트리가 바뀌면 버린다.
    search: null, // 진행 중인 검색
  };
  windows.set(win, state);
  if (rootDir) setRoot(win, rootDir);

  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (event) => event.preventDefault());
  win.on('closed', () => {
    stopWatching(state);
    stopWatchingTree(state);
    cancelSearch(state);
    windows.delete(win);
  });

  // 뷰어 페이지 밖으로의 이동과 새 창 생성은 모두 막는다. 링크는 IPC로 처리한다.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('did-finish-load', () => applyZoom(win));
  // Ctrl+휠 확대/축소 (Windows, Linux). macOS에서는 이 이벤트가 오지 않아서
  // 렌더러가 ⌘+휠을 zoom:step으로 보낸다.
  win.webContents.on('zoom-changed', (_event, direction) => {
    stepZoom(direction === 'in' ? 1 : -1);
  });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  return win;
}

function stateOf(webContents) {
  const win = BrowserWindow.fromWebContents(webContents);
  const state = win && windows.get(win);
  return state ? { win, state } : null;
}

// ---------------------------------------------------------------- 문서

function describeError(err) {
  if (err.code === 'ENOENT') return '파일을 찾을 수 없습니다.';
  if (err.code === 'EACCES' || err.code === 'EPERM') return '파일을 읽을 권한이 없습니다.';
  return err.message;
}

/**
 * 파일을 읽어 렌더링한 뒤 창에 보낸다.
 * @param {{hash?: string, reload?: boolean, fromHistory?: boolean,
 *   jump?: {line: number, query: string}|null}} [opts]
 *   jump는 검색 결과에서 열 때 이동할 원본 줄과 강조할 검색어다.
 */
async function loadDocument(win, filePath, opts = {}) {
  const state = windows.get(win);
  if (!state) return;
  if (!state.ready) {
    state.initialPath = filePath; // 렌더러가 준비되면 연다.
    return;
  }

  const seq = ++state.seq;
  let html;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error('파일이 아닙니다.');
    if (stat.size > MAX_FILE_SIZE) throw new Error('파일이 너무 큽니다 (최대 20MB).');
    html = renderMarkdown(await fs.promises.readFile(filePath, 'utf8'));
  } catch (err) {
    if (seq === state.seq && !win.isDestroyed()) {
      win.webContents.send('doc:error', {
        message: `${path.basename(filePath)}: ${describeError(err)}`,
      });
    }
    return;
  }
  if (seq !== state.seq || win.isDestroyed()) return; // 더 최신 요청이 있다.

  if (state.filePath !== filePath) {
    state.filePath = filePath;
    watchFile(win, state, filePath);
    app.addRecentDocument(filePath);
    win.setTitle(`${path.basename(filePath)} — ${APP_NAME}`);
    if (isMac) win.setRepresentedFilename(filePath);
  }
  // 문서가 현재 트리 밖에 있으면 그 문서의 폴더를 새 루트로 삼는다.
  if (!state.rootDir || !isInside(state.rootDir, filePath)) {
    setRoot(win, path.dirname(filePath));
  }
  if (!opts.fromHistory && state.history[state.index] !== filePath) {
    state.history.splice(state.index + 1);
    state.history.push(filePath);
    state.index = state.history.length - 1;
  }

  win.webContents.send('doc:loaded', {
    filePath,
    fileName: path.basename(filePath),
    baseUrl: pathToFileURL(filePath).href,
    html,
    hash: opts.hash || '',
    reload: Boolean(opts.reload),
    jump: opts.jump || null,
  });
}

function stopWatching(state) {
  clearTimeout(state.timer);
  state.watcher?.close();
  state.watcher = null;
}

// 에디터의 원자적 저장(임시 파일 → rename)에도 끊기지 않도록 디렉터리를 감시한다.
function watchFile(win, state, filePath) {
  stopWatching(state);
  const base = path.basename(filePath);
  try {
    state.watcher = fs.watch(path.dirname(filePath), (_event, name) => {
      if (name && name !== base) return;
      clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        if (state.filePath === filePath && fs.existsSync(filePath)) {
          loadDocument(win, filePath, { reload: true });
        }
      }, 120);
    });
    state.watcher.on('error', () => stopWatching(state));
  } catch {
    state.watcher = null;
  }
}

// ---------------------------------------------------------------- 폴더 트리

function isInside(rootDir, filePath) {
  const relative = path.relative(rootDir, filePath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function stopWatchingTree(state) {
  clearTimeout(state.treeTimer);
  state.treeWatcher?.close();
  state.treeWatcher = null;
}

function watchTree(win, state, rootDir) {
  stopWatchingTree(state);
  try {
    state.treeWatcher = fs.watch(rootDir, { recursive: true }, (_event, name) => {
      if (name) {
        // 숨김 폴더, node_modules, 마크다운이 아닌 파일의 변경은 트리에 영향이 없다.
        if (isIgnoredPath(name)) return;
        if (path.extname(name) && !isMarkdown(name)) return;
      }
      clearTimeout(state.treeTimer);
      state.treeTimer = setTimeout(() => notifyTreeChanged(win), 300);
    });
    state.treeWatcher.on('error', () => stopWatchingTree(state));
  } catch {
    state.treeWatcher = null;
  }
}

// 렌더러에 루트를 알린다. 목록은 렌더러가 펼치는 폴더만 tree:list로 읽어 간다.
function sendRoot(win) {
  const state = windows.get(win);
  if (!state?.rootDir || !state.ready || win.isDestroyed()) return; // 준비 전이면 renderer:ready에서 보낸다.
  win.webContents.send('tree:root', {
    rootDir: state.rootDir,
    rootName: path.basename(state.rootDir) || state.rootDir,
  });
}

function notifyTreeChanged(win) {
  const state = windows.get(win);
  if (!state?.rootDir || win.isDestroyed()) return;
  // 진행 중인 판정이 낡은 결과를 다시 써넣지 못하게 캐시를 새 객체로 바꾼다.
  state.emptyCache = new Map();
  state.fileIndex = null;
  if (state.ready) win.webContents.send('tree:changed');
}

function setRoot(win, rootDir) {
  const state = windows.get(win);
  if (!state || state.rootDir === rootDir) return;
  state.rootDir = rootDir;
  state.emptyCache = new Map();
  state.fileIndex = null;
  cancelSearch(state);
  watchTree(win, state, rootDir);
  sendRoot(win);
}

// ---------------------------------------------------------------- 열기

function focusWindow(win) {
  if (win.isMinimized()) win.restore();
  win.focus();
}

// 문서도 폴더도 열지 않은 창. 새로 여는 대상을 여기에 넣는다.
function findEmptyWindow() {
  return [...windows].find(([, s]) => !s.filePath && !s.initialPath && !s.rootDir)?.[0];
}

/** 폴더를 트리의 루트로 연다. */
function openFolder(dir, targetWin = null) {
  const win = targetWin || findEmptyWindow();
  if (!win) return createWindow({ rootDir: dir });
  setRoot(win, dir);
  focusWindow(win);
  return win;
}

/**
 * 경로가 폴더면 트리로, 파일이면 문서로 연다.
 * @param {{jump?: {line: number, query: string}|null}} [opts]
 */
function openPath(target, targetWin = null, opts = {}) {
  const resolved = path.resolve(target);
  let isDirectory = false;
  try {
    isDirectory = fs.statSync(resolved).isDirectory();
  } catch {
    /* 없는 경로는 openFile이 오류를 보여 준다. */
  }
  return isDirectory ? openFolder(resolved, targetWin) : openFile(resolved, targetWin, opts);
}

/**
 * 파일을 연다. targetWin이 있으면 그 창에서, 없으면 빈 창이나 새 창에서 연다.
 * 이미 열려 있는 파일이면 해당 창을 앞으로 가져온다.
 */
function openFile(filePath, targetWin = null, opts = {}) {
  const resolved = path.resolve(filePath);

  for (const [win, state] of windows) {
    if ((state.filePath || state.initialPath) === resolved && win !== targetWin) {
      if (opts.jump) loadDocument(win, resolved, { jump: opts.jump });
      focusWindow(win);
      return win;
    }
  }

  const reusable = targetWin || findEmptyWindow();
  if (!reusable) return createWindow({ filePath: resolved });

  loadDocument(reusable, resolved, { jump: opts.jump });
  focusWindow(reusable);
  return reusable;
}

async function showOpenDialog(win) {
  const options = {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Markdown', extensions: MARKDOWN_EXTENSIONS },
      { name: '텍스트', extensions: ['txt'] },
      { name: '모든 파일', extensions: ['*'] },
    ],
  };
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled) return;

  // 첫 파일은 현재 창에서, 나머지는 새 창에서 연다.
  result.filePaths.forEach((file, i) => openFile(file, i === 0 ? win : null));
}

async function showOpenFolderDialog(win) {
  const options = { properties: ['openDirectory'] };
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  if (!result.canceled && result.filePaths[0]) openFolder(result.filePaths[0], win);
}

// ---------------------------------------------------------------- 검색

function cancelSearch(state) {
  state.search?.abort();
  state.search = null;
}

function getFileIndex(state) {
  if (!state.fileIndex) state.fileIndex = buildFileIndex(state.rootDir);
  return state.fileIndex;
}

// 파일명 결과를 먼저 보내고, 내용 결과는 찾는 대로 나눠 보낸다.
async function runSearch(win, state, id, query) {
  cancelSearch(state);
  if (!state.rootDir || !query) return;

  const controller = new AbortController();
  const { signal } = controller;
  const { rootDir } = state;
  state.search = controller;

  const send = (channel, payload) => {
    if (!signal.aborted && !win.isDestroyed()) win.webContents.send(channel, { id, ...payload });
  };

  try {
    const index = await getFileIndex(state);
    if (signal.aborted) return;
    send('search:names', searchNames(index.files, rootDir, query));

    const skipped = query.length < MIN_CONTENT_QUERY;
    const summary = skipped
      ? { files: 0, lines: 0, truncated: false }
      : await searchContent(index.files, rootDir, query, {
          signal,
          onBatch: (files) => send('search:content', { files }),
          onProgress: (scanned, total) => send('search:progress', { scanned, total }),
        });
    send('search:done', { ...summary, skipped, indexTruncated: index.truncated });
  } catch (err) {
    send('search:done', { error: err.message });
  } finally {
    if (state.search === controller) state.search = null;
  }
}

// ---------------------------------------------------------------- 확대/축소

function currentZoom() {
  const zoom = Number(settings.zoom);
  return zoom >= ZOOM_STEPS[0] && zoom <= ZOOM_STEPS.at(-1) ? zoom : 1;
}

function applyZoom(win) {
  if (win.isDestroyed()) return;
  win.webContents.setZoomFactor(currentZoom());
  // 트랙패드 핀치 확대를 허용한다. 이쪽은 배율 설정과 별개로 일시적이다.
  win.webContents.setVisualZoomLevelLimits(1, 3).catch(() => {});
}

// 배율은 모든 창이 함께 쓰고 다음 실행 때도 유지한다.
function setZoom(zoom) {
  if (zoom !== currentZoom()) saveSettings({ zoom });
  for (const win of windows.keys()) applyZoom(win);

  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.get(focused)?.ready) {
    focused.webContents.send('ui:zoom', Math.round(currentZoom() * 100));
  }
}

function stepZoom(direction) {
  const zoom = currentZoom();
  const next =
    direction > 0
      ? ZOOM_STEPS.find((step) => step > zoom + 0.001)
      : ZOOM_STEPS.findLast((step) => step < zoom - 0.001);
  setZoom(next ?? zoom); // 끝에 닿아도 현재 배율은 알려 준다.
}

function goHistory(win, delta) {
  const state = windows.get(win);
  if (!state) return;
  const next = state.index + delta;
  if (next < 0 || next >= state.history.length) return;
  state.index = next;
  loadDocument(win, state.history[next], { fromHistory: true });
}

// ---------------------------------------------------------------- IPC

ipcMain.on('renderer:ready', (event) => {
  const ctx = stateOf(event.sender);
  if (!ctx) return;
  ctx.state.ready = true;
  const target = ctx.state.filePath || ctx.state.initialPath;
  ctx.state.initialPath = null;
  sendRoot(ctx.win);
  if (target) loadDocument(ctx.win, target);
});

// 폴더 한 단계의 목록. 현재 루트 밖의 경로는 읽어 주지 않는다.
ipcMain.handle('tree:list', (event, dir) => {
  const ctx = stateOf(event.sender);
  const rootDir = ctx?.state.rootDir;
  if (!rootDir || typeof dir !== 'string') return null;
  if (dir !== rootDir && !isInside(rootDir, dir)) return null;
  return listDir(dir, ctx.state.emptyCache);
});

ipcMain.on('tree:open-folder-dialog', (event) => {
  const ctx = stateOf(event.sender);
  if (ctx) showOpenFolderDialog(ctx.win);
});

ipcMain.on('doc:open-dialog', (event) => {
  const ctx = stateOf(event.sender);
  if (ctx) showOpenDialog(ctx.win);
});

ipcMain.on('doc:open-path', (event, filePath, jump) => {
  const ctx = stateOf(event.sender);
  if (!ctx || typeof filePath !== 'string' || !filePath) return;

  const valid =
    jump && Number.isInteger(jump.line) && jump.line >= 0 && typeof jump.query === 'string';
  openPath(filePath, ctx.win, {
    jump: valid ? { line: jump.line, query: jump.query.slice(0, MAX_QUERY_LENGTH) } : null,
  });
});

ipcMain.on('search:start', (event, request) => {
  const ctx = stateOf(event.sender);
  if (!ctx || typeof request?.query !== 'string') return;
  const query = request.query.trim().slice(0, MAX_QUERY_LENGTH);
  runSearch(ctx.win, ctx.state, request.id, query);
});

ipcMain.on('zoom:step', (event, direction) => {
  if (stateOf(event.sender)) stepZoom(direction > 0 ? 1 : -1);
});

ipcMain.on('search:cancel', (event) => {
  const ctx = stateOf(event.sender);
  if (ctx) cancelSearch(ctx.state);
});

ipcMain.on('link:open', (event, href) => {
  const ctx = stateOf(event.sender);
  if (!ctx || typeof href !== 'string') return;

  let url;
  try {
    url = new URL(href);
  } catch {
    return;
  }

  if (['http:', 'https:', 'mailto:'].includes(url.protocol)) {
    shell.openExternal(url.href);
    return;
  }
  if (url.protocol !== 'file:') return;

  let target;
  try {
    target = fileURLToPath(url);
  } catch {
    return;
  }
  if (isMarkdown(target)) {
    loadDocument(ctx.win, target, { hash: url.hash });
  } else if (fs.existsSync(target)) {
    // 임의의 로컬 파일을 실행하지 않고 위치만 보여 준다.
    shell.showItemInFolder(target);
  }
});

// ---------------------------------------------------------------- 메뉴

function setTheme(theme) {
  nativeTheme.themeSource = theme;
  saveSettings({ theme });
}

function buildMenu() {
  const themeLabels = { system: '시스템 설정', light: '라이트', dark: '다크' };
  const withWindow = (fn) => (_item, win) => {
    if (win && windows.has(win)) fn(win, windows.get(win));
  };
  const ownWindow = (win) => (win && windows.has(win) ? win : null);

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '파일',
      submenu: [
        {
          label: '열기…',
          accelerator: 'CmdOrCtrl+O',
          click: (_item, win) => showOpenDialog(ownWindow(win)),
        },
        {
          label: '폴더 열기…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: (_item, win) => showOpenFolderDialog(ownWindow(win)),
        },
        { label: '새 창', accelerator: 'CmdOrCtrl+N', click: () => createWindow() },
        ...(isMac
          ? [
              {
                label: '최근 문서',
                role: 'recentDocuments',
                submenu: [{ label: '목록 지우기', role: 'clearRecentDocuments' }],
              },
            ]
          : []),
        { type: 'separator' },
        {
          label: '다시 불러오기',
          accelerator: 'CmdOrCtrl+R',
          click: withWindow((win, state) => {
            if (state.filePath) loadDocument(win, state.filePath, { reload: true });
            notifyTreeChanged(win);
          }),
        },
        {
          label: isMac ? 'Finder에서 보기' : '폴더에서 보기',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: withWindow((_win, state) => {
            if (state.filePath) shell.showItemInFolder(state.filePath);
          }),
        },
        { type: 'separator' },
        {
          label: '인쇄…',
          accelerator: 'CmdOrCtrl+P',
          click: withWindow((win) => win.webContents.print({ printBackground: true })),
        },
        { type: 'separator' },
        isMac ? { label: '창 닫기', role: 'close' } : { label: '종료', role: 'quit' },
      ],
    },
    {
      label: '편집',
      submenu: [
        // 검색 입력란에서 쓰는 기본 편집 동작
        { label: '실행 취소', role: 'undo' },
        { label: '다시 실행', role: 'redo' },
        { type: 'separator' },
        { label: '잘라내기', role: 'cut' },
        { label: '복사', role: 'copy' },
        { label: '붙여넣기', role: 'paste' },
        { label: '전체 선택', role: 'selectAll' },
        { type: 'separator' },
        {
          label: '찾기…',
          accelerator: 'CmdOrCtrl+F',
          click: withWindow((win) => win.webContents.send('ui:find', 'open')),
        },
        {
          label: '다음 찾기',
          accelerator: 'CmdOrCtrl+G',
          click: withWindow((win) => win.webContents.send('ui:find', 'next')),
        },
        {
          label: '이전 찾기',
          accelerator: 'CmdOrCtrl+Shift+G',
          click: withWindow((win) => win.webContents.send('ui:find', 'prev')),
        },
        { type: 'separator' },
        {
          label: '폴더에서 찾기…',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: withWindow((win) => win.webContents.send('ui:show-tab', 'search')),
        },
      ],
    },
    {
      label: '보기',
      submenu: [
        {
          label: '사이드바 표시/숨기기',
          accelerator: 'CmdOrCtrl+\\',
          click: withWindow((win) => win.webContents.send('ui:toggle-sidebar')),
        },
        {
          label: '파일 목록',
          accelerator: 'CmdOrCtrl+1',
          click: withWindow((win) => win.webContents.send('ui:show-tab', 'files')),
        },
        {
          label: '목차',
          accelerator: 'CmdOrCtrl+2',
          click: withWindow((win) => win.webContents.send('ui:show-tab', 'toc')),
        },
        {
          label: '검색',
          accelerator: 'CmdOrCtrl+3',
          click: withWindow((win) => win.webContents.send('ui:show-tab', 'search')),
        },
        {
          label: '테마',
          submenu: THEMES.map((theme) => ({
            label: themeLabels[theme],
            type: 'radio',
            checked: nativeTheme.themeSource === theme,
            click: () => setTheme(theme),
          })),
        },
        { type: 'separator' },
        { label: '실제 크기', accelerator: 'CmdOrCtrl+0', click: () => setZoom(1) },
        { label: '확대', accelerator: 'CmdOrCtrl+=', click: () => stepZoom(1) },
        {
          // Shift를 누른 ⌘+ 입력도 받는다.
          label: '확대',
          accelerator: 'CmdOrCtrl+Plus',
          visible: false,
          acceleratorWorksWhenHidden: true,
          click: () => stepZoom(1),
        },
        { label: '축소', accelerator: 'CmdOrCtrl+-', click: () => stepZoom(-1) },
        { type: 'separator' },
        { label: '전체 화면', role: 'togglefullscreen' },
        { label: '개발자 도구', role: 'toggleDevTools' },
      ],
    },
    {
      label: '이동',
      submenu: [
        {
          label: '뒤로',
          accelerator: 'CmdOrCtrl+[',
          click: withWindow((win) => goHistory(win, -1)),
        },
        {
          label: '앞으로',
          accelerator: 'CmdOrCtrl+]',
          click: withWindow((win) => goHistory(win, 1)),
        },
      ],
    },
    { label: '창', role: 'windowMenu' },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------- 앱 수명 주기

// 명령줄 인자 중 실제로 있는 파일과 폴더만 고른다.
function pathsFromArgv(argv, cwd) {
  return argv
    .filter((arg) => !arg.startsWith('-'))
    .slice(app.isPackaged ? 1 : 2) // 실행 파일(과 개발 모드의 앱 경로)을 건너뛴다.
    .map((arg) => path.resolve(cwd, arg))
    .filter((target) => fs.existsSync(target));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, cwd) => {
    const targets = pathsFromArgv(argv, cwd);
    if (targets.length) {
      targets.forEach((target) => openPath(target));
      return;
    }
    const [win] = windows.keys();
    if (win) focusWindow(win);
    else createWindow();
  });

  app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (app.isReady()) openPath(filePath);
    else pendingFiles.push(filePath);
  });

  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });

  app.whenReady().then(() => {
    settings = loadSettings();
    nativeTheme.themeSource = THEMES.includes(settings.theme) ? settings.theme : 'system';
    buildMenu();

    const targets = [...pendingFiles.splice(0), ...pathsFromArgv(process.argv, process.cwd())];
    if (targets.length) targets.forEach((target) => openPath(target));
    else createWindow();

    app.on('activate', () => {
      if (windows.size === 0) createWindow();
    });
  });
}
