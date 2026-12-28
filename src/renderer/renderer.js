'use strict';

(() => {
  const { api, DOMPurify } = window;
  const root = document.documentElement;
  const content = document.getElementById('app-content');
  const empty = document.getElementById('app-empty');
  const tocNav = document.getElementById('app-toc');
  const tocNote = document.getElementById('app-toc-note');
  const treeEl = document.getElementById('app-tree');
  const rootName = document.getElementById('app-root-name');
  const filesNote = document.getElementById('app-files-note');
  const tabs = [...document.querySelectorAll('.tab')];
  const panels = {
    files: document.getElementById('app-panel-files'),
    toc: document.getElementById('app-panel-toc'),
    search: document.getElementById('app-panel-search'),
  };
  const TAB_NAMES = Object.keys(panels);
  const toast = document.getElementById('app-toast');

  const docFind = window.createDocFind({ content });
  const searchPanel = window.createSearchPanel({
    api,
    onOpen: (filePath, jump) => api.openPath(filePath, jump),
  });

  const TOC_MAX_LEVEL = 4;
  const ACTIVE_OFFSET = 96; // 이 높이를 지난 마지막 제목을 현재 위치로 본다.

  /** @type {{filePath: string, baseUrl: string} | null} */
  let current = null;
  /** @type {HTMLElement[]} */
  let tocHeadings = [];
  let toastTimer = null;

  /**
   * @typedef {{
   *   dirs: {name: string, path: string, empty: boolean}[],
   *   files: {name: string, path: string}[],
   *   more: number,
   * }} Listing 폴더 한 단계의 목록
   */
  /** @type {string | null} */
  let rootDir = null;
  /** @type {Map<string, Listing>} 읽어 온 폴더 목록. 펼친 폴더만 들어 있다. */
  const listings = new Map();
  /** @type {Map<string, Promise<Listing>>} */
  const pendingLoads = new Map();
  const expandedDirs = new Set(); // 펼친 폴더 경로. 다시 읽은 뒤에도 유지한다.
  let treeEpoch = 0; // 겹친 새로 고침 중 마지막 것만 반영하기 위한 세대 번호
  let revealedKey = ''; // 마지막으로 트리에서 자동으로 펼쳐 보여 준 "루트 + 문서"
  let preferredTab = 'files';

  // ---------------------------------------------------------------- 정화

  // 상대 경로 리소스를 문서 위치 기준으로 바꾼다. 문서에 붙기 전에 처리해야
  // 잘못된 경로로 요청이 나가지 않는다.
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!current || !node.hasAttribute?.('src')) return;
    try {
      node.setAttribute('src', new URL(node.getAttribute('src'), current.baseUrl).href);
    } catch {
      node.removeAttribute('src');
    }
  });

  function sanitize(html) {
    return DOMPurify.sanitize(html, {
      RETURN_DOM_FRAGMENT: true,
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
      FORBID_ATTR: ['srcset'],
    });
  }

  // ---------------------------------------------------------------- 후처리

  // GitHub과 같은 방식: 소문자화, 구두점 제거, 공백은 하이픈.
  function slugify(text) {
    return text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
      .replace(/\s/g, '-');
  }

  function assignHeadingIds(fragment) {
    const used = new Set();
    const headings = [...fragment.querySelectorAll('h1, h2, h3, h4, h5, h6')];
    for (const heading of headings) {
      if (!heading.id) {
        const base = slugify(heading.textContent) || 'section';
        let id = base;
        for (let n = 1; used.has(id); n += 1) id = `${base}-${n}`;
        heading.id = id;
      }
      used.add(heading.id);
    }
    return headings;
  }

  // "- [ ] 할 일" 형태의 목록 항목을 체크박스로 바꾼다.
  function renderTaskLists(fragment) {
    for (const item of fragment.querySelectorAll('li')) {
      let host = item;
      let node = item.firstChild;
      while (node && node.nodeType === Node.TEXT_NODE && !node.nodeValue.trim()) {
        node = node.nextSibling;
      }
      if (node && node.nodeType === Node.ELEMENT_NODE && node.tagName === 'P') {
        host = node;
        node = node.firstChild;
      }
      if (!node || node.nodeType !== Node.TEXT_NODE) continue;

      const match = /^\[([ xX])\]\s+/.exec(node.nodeValue);
      if (!match) continue;

      node.nodeValue = node.nodeValue.slice(match[0].length);
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.disabled = true;
      box.checked = match[1] !== ' ';
      host.prepend(box);
      item.classList.add('task-item');
      item.parentElement?.classList.add('task-list');
    }
  }

  // 넓은 표가 본문 폭을 넘지 않고 가로로 스크롤되게 한다.
  function wrapTables(fragment) {
    for (const table of fragment.querySelectorAll('table')) {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      table.replaceWith(wrap);
      wrap.append(table);
    }
  }

  // ---------------------------------------------------------------- 목차

  function buildToc(headings) {
    tocHeadings = headings.filter((h) => Number(h.tagName[1]) <= TOC_MAX_LEVEL);
    const minLevel = Math.min(...tocHeadings.map((h) => Number(h.tagName[1])));

    tocNav.replaceChildren(
      ...tocHeadings.map((heading) => {
        const link = document.createElement('a');
        link.className = `toc-item toc-depth-${Number(heading.tagName[1]) - minLevel}`;
        link.href = `#${encodeURIComponent(heading.id)}`;
        link.textContent = heading.textContent;
        link.title = heading.textContent;
        return link;
      }),
    );
    tocNote.hidden = tocHeadings.length > 0;
  }

  function updateActiveHeading() {
    let active = -1;
    for (let i = 0; i < tocHeadings.length; i += 1) {
      if (tocHeadings[i].getBoundingClientRect().top > ACTIVE_OFFSET) break;
      active = i;
    }
    [...tocNav.children].forEach((link, i) => {
      const isActive = i === active;
      if (link.classList.contains('active') === isActive) return;
      link.classList.toggle('active', isActive);
      if (isActive) link.scrollIntoView({ block: 'nearest' });
    });
  }

  let scrollQueued = false;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => {
        scrollQueued = false;
        updateActiveHeading();
      });
    },
    { passive: true },
  );

  // ---------------------------------------------------------------- 파일 트리

  const EMPTY_LISTING = { dirs: [], files: [], more: 0 };

  // 폴더 한 단계를 읽는다. 같은 폴더를 동시에 여러 번 요청하지 않는다.
  function loadDir(dir) {
    if (listings.has(dir)) return Promise.resolve(listings.get(dir));
    if (!pendingLoads.has(dir)) {
      const request = api
        .listDir(dir)
        .catch(() => null)
        .then((listing) => {
          pendingLoads.delete(dir);
          const result = listing || EMPTY_LISTING;
          listings.set(dir, result);
          return result;
        });
      pendingLoads.set(dir, request);
    }
    return pendingLoads.get(dir);
  }

  function createTreeRow(node, depth, kind) {
    const isDir = kind === 'dir';
    const isOpen = isDir && expandedDirs.has(node.path);

    const row = document.createElement('button');
    row.type = 'button';
    row.className = isDir ? 'tree-row tree-dir' : 'tree-row tree-file';
    if (isDir && node.empty) row.classList.add('tree-empty');
    row.dataset.path = node.path;
    row.title = isDir && node.empty ? `${node.name} (마크다운 없음)` : node.name;
    row.style.setProperty('--depth', depth);
    if (isDir) row.setAttribute('aria-expanded', String(isOpen));

    const arrow = document.createElement('span');
    arrow.className = 'tree-arrow';
    arrow.textContent = isDir ? (isOpen ? '▾' : '▸') : '';
    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = node.name;
    row.append(arrow, label);

    const item = document.createElement('li');
    item.append(row);
    // 접힌 폴더의 자식은 읽지도 그리지도 않는다.
    if (isOpen) item.append(buildTreeList(node.path, depth + 1));
    return item;
  }

  function createTreeNote(text, depth) {
    const item = document.createElement('li');
    item.className = 'tree-note';
    item.style.setProperty('--depth', depth);
    item.textContent = text;
    return item;
  }

  function buildTreeList(dir, depth) {
    const list = document.createElement('ul');
    list.className = 'tree-list';

    const listing = listings.get(dir);
    if (!listing) {
      // 펼쳐져 있는데 목록이 아직 없다. 읽어 온 뒤 다시 그린다.
      loadDir(dir).then(() => drawTree());
      return list;
    }

    for (const node of listing.dirs) list.append(createTreeRow(node, depth, 'dir'));
    for (const node of listing.files) list.append(createTreeRow(node, depth, 'file'));
    if (listing.more > 0) list.append(createTreeNote(`…외 ${listing.more}개`, depth));
    if (depth > 0 && !listing.dirs.length && !listing.files.length) {
      list.append(createTreeNote('비어 있음', depth));
    }
    return list;
  }

  const findTreeRow = (filePath) =>
    [...treeEl.querySelectorAll('.tree-row')].find((row) => row.dataset.path === filePath);

  function drawTree(focusPath) {
    if (!rootDir) return null;
    treeEl.replaceChildren(buildTreeList(rootDir, 0));

    const rootListing = listings.get(rootDir);
    filesNote.hidden = !rootListing || rootListing.dirs.length + rootListing.files.length > 0;

    const active = current && findTreeRow(current.filePath);
    if (active) active.classList.add('active');
    if (focusPath) findTreeRow(focusPath)?.focus();
    return active || null;
  }

  function parentOf(filePath) {
    const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    if (index < 0) return '';
    return filePath.slice(0, index || 1);
  }

  // 루트 바로 아래부터 대상 파일의 폴더까지, 거쳐 가는 폴더 경로를 위에서부터 돌려준다.
  function trailTo(filePath) {
    const trail = [];
    let dir = parentOf(filePath);
    while (dir.length > rootDir.length) {
      trail.unshift(dir);
      dir = parentOf(dir);
    }
    return dir === rootDir ? trail : [];
  }

  // 현재 문서를 트리에서 강조한다. 문서나 루트가 바뀐 직후에만 상위 폴더를 펼친다.
  // 그래야 사용자가 접어 둔 폴더가 새로 고침 때마다 다시 열리지 않는다.
  async function syncTree() {
    if (!rootDir) return;
    const key = current ? `${rootDir}\n${current.filePath}` : '';
    const reveal = key !== revealedKey && Boolean(current);
    revealedKey = key;

    if (reveal) {
      const trail = trailTo(current.filePath);
      await Promise.all(trail.map(loadDir));
      if (key !== revealedKey) return; // 기다리는 사이 다른 문서로 넘어갔다.
      trail.forEach((dir) => expandedDirs.add(dir));
    }
    const active = drawTree();
    if (reveal) active?.scrollIntoView({ block: 'nearest' });
  }

  // 루트와 펼쳐진 폴더만 다시 읽는다. 접힌 폴더의 캐시는 버린다.
  async function refreshTree() {
    if (!rootDir) return;
    const epoch = ++treeEpoch;
    const dirs = [rootDir, ...expandedDirs];
    const results = await Promise.all(dirs.map((dir) => api.listDir(dir).catch(() => null)));
    if (epoch !== treeEpoch) return; // 더 최신 새로 고침이 있다.

    listings.clear();
    dirs.forEach((dir, i) => listings.set(dir, results[i] || EMPTY_LISTING));
    drawTree();
  }

  async function setTreeRoot(data) {
    if (rootDir !== data.rootDir) {
      listings.clear();
      expandedDirs.clear();
      revealedKey = '';
      treeEl.replaceChildren(); // 새 루트 이름 아래에 이전 트리가 잠깐 보이지 않게 한다.
    }
    const rootChanged = rootDir !== data.rootDir;
    rootDir = data.rootDir;
    if (rootChanged) searchPanel.reset(); // 이전 폴더의 검색 결과는 버린다.
    rootName.textContent = data.rootName;
    rootName.title = data.rootDir;
    updateSidebar();

    await refreshTree();
    await syncTree();
  }

  treeEl.addEventListener('click', async (event) => {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const { path } = row.dataset;

    if (!row.classList.contains('tree-dir')) {
      api.openPath(path);
      return;
    }
    if (!expandedDirs.delete(path)) {
      expandedDirs.add(path);
      await loadDir(path);
    }
    drawTree(path);
  });

  // ---------------------------------------------------------------- 사이드바

  // 보여 줄 탭을 정한다. 내용이 없는 탭이 선택돼 있으면 다른 탭으로 대신한다.
  function updateSidebar() {
    const hasTree = Boolean(rootDir);
    const hasToc = tocHeadings.length > 0;
    root.classList.toggle('no-sidebar', !hasTree && !hasToc);

    let tab = preferredTab;
    if (tab !== 'toc' && !hasTree) tab = 'toc'; // 파일 목록과 검색은 폴더가 있어야 한다.
    if (tab === 'toc' && !current && hasTree) tab = 'files';

    for (const button of tabs) {
      const selected = button.dataset.tab === tab;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', String(selected));
    }
    for (const name of TAB_NAMES) panels[name].hidden = name !== tab;
    return tab;
  }

  function selectTab(tab) {
    preferredTab = TAB_NAMES.includes(tab) ? tab : 'files';
    try {
      localStorage.setItem('sidebarTab', preferredTab);
    } catch {
      /* 저장 실패는 무시한다. */
    }
    const shown = updateSidebar();
    if (shown === 'files') {
      treeEl.querySelector('.tree-row.active')?.scrollIntoView({ block: 'nearest' });
    } else if (shown === 'toc') {
      tocNav.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    } else {
      searchPanel.focus();
    }
  }

  for (const button of tabs) {
    button.addEventListener('click', () => selectTab(button.dataset.tab));
  }

  // ---------------------------------------------------------------- 이동

  function scrollToHash(hash) {
    let id = hash.replace(/^#/, '');
    if (!id) return;
    try {
      id = decodeURIComponent(id);
    } catch {
      /* 잘못된 인코딩은 원문 그대로 찾는다. */
    }
    const escaped = CSS.escape(id);
    const target = content.querySelector(`#${escaped}, a[name="${escaped}"]`);
    target?.scrollIntoView({ block: 'start' });
  }

  content.addEventListener('click', (event) => {
    const link = event.target.closest('a[href]');
    if (!link) return;
    event.preventDefault();

    const href = link.getAttribute('href');
    if (href.startsWith('#')) {
      scrollToHash(href);
      return;
    }
    try {
      api.openLink(new URL(href, current.baseUrl).href);
    } catch {
      /* 해석할 수 없는 링크는 무시한다. */
    }
  });

  tocNav.addEventListener('click', (event) => {
    const link = event.target.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    scrollToHash(link.getAttribute('href'));
  });

  // ---------------------------------------------------------------- 렌더링

  // 원본 줄이 속한 블록 요소를 찾는다. 그 줄 이전에서 시작하는 마지막 블록이다.
  function findBlockForLine(line) {
    let block = null;
    for (const node of content.querySelectorAll('[data-source-line]')) {
      if (Number(node.dataset.sourceLine) > line) break;
      block = node;
    }
    return block;
  }

  // 검색 결과에서 넘어왔을 때: 그 줄의 문단을 보여 주고 검색어를 강조한다.
  function jumpTo({ line, query }) {
    const block = findBlockForLine(line);
    if (block) {
      for (let closed = block.closest('details:not([open])'); closed; ) {
        closed.open = true;
        closed = closed.parentElement?.closest('details:not([open])');
      }
      block.scrollIntoView({ block: 'center' });
      block.classList.add('jump-flash');
      block.addEventListener('animationend', () => block.classList.remove('jump-flash'), {
        once: true,
      });
    }
    docFind.show(query, block);
  }

  function renderDocument(doc) {
    const keepScroll = doc.reload && current?.filePath === doc.filePath;
    const scrollTop = window.scrollY;

    current = { filePath: doc.filePath, baseUrl: doc.baseUrl };
    const fragment = sanitize(doc.html);
    const headings = assignHeadingIds(fragment);
    renderTaskLists(fragment);
    wrapTables(fragment);

    content.replaceChildren(fragment);
    content.hidden = false;
    empty.hidden = true;
    buildToc(headings);
    syncTree();
    updateSidebar();

    if (doc.hash) scrollToHash(doc.hash);
    else window.scrollTo(0, keepScroll ? scrollTop : 0);

    if (doc.jump) jumpTo(doc.jump);
    else docFind.refresh(); // 찾기가 열려 있으면 새 본문에 다시 적용한다.
    updateActiveHeading();
  }

  /** @param {'error' | 'info'} [kind] */
  function showToast(message, kind = 'error') {
    toast.textContent = message;
    toast.classList.toggle('toast-info', kind === 'info');
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => {
        toast.hidden = true;
      },
      kind === 'info' ? 1200 : 4000,
    );
  }

  // ---------------------------------------------------------------- 끌어다 놓기

  const isFileDrag = (event) => event.dataTransfer?.types.includes('Files');
  let dragDepth = 0;

  window.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    dragDepth += 1;
    root.classList.add('dragging');
  });
  window.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) root.classList.remove('dragging');
  });
  window.addEventListener('dragover', (event) => {
    if (isFileDrag(event)) event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth = 0;
    root.classList.remove('dragging');

    const [file] = event.dataTransfer.files;
    const filePath = file && api.pathForFile(file);
    if (filePath) api.openPath(filePath);
  });

  // ---------------------------------------------------------------- 확대/축소

  // macOS에서는 Ctrl+휠 확대가 동작하지 않으므로 ⌘+휠을 직접 처리한다.
  // 핀치 제스처는 ctrlKey가 켜진 휠 이벤트로 오는데, 그쪽은 기본 핀치 확대에 맡긴다.
  if (/Mac/i.test(navigator.platform)) {
    const WHEEL_STEP = 40; // 한 단계로 치는 누적 스크롤 양
    const STEP_INTERVAL = 150; // 트랙패드 관성으로 여러 단계가 한꺼번에 넘어가지 않게 한다.
    let wheelTotal = 0;
    let lastStep = 0;

    window.addEventListener(
      'wheel',
      (event) => {
        if (!event.metaKey || event.ctrlKey) return;
        event.preventDefault();

        const now = Date.now();
        if (now - lastStep < STEP_INTERVAL) return;
        wheelTotal += event.deltaY;
        if (Math.abs(wheelTotal) < WHEEL_STEP) return;

        api.zoomStep(wheelTotal < 0 ? 1 : -1); // 위로 굴리면 확대
        wheelTotal = 0;
        lastStep = now;
      },
      { passive: false },
    );
  }

  // ---------------------------------------------------------------- 사이드바 너비

  const SIDEBAR_DEFAULT = 264;
  const SIDEBAR_MIN = 180;
  const SIDEBAR_MAX_RATIO = 0.5; // 창 너비의 절반까지 넓힐 수 있다.
  const KEY_STEP = 16;
  const resizer = document.getElementById('app-sidebar-resizer');
  // 끌어서 바꾼 너비는 저장하지 않는다. 창을 새로 열면 항상 기본 너비로 시작한다.
  let sidebarWidth = SIDEBAR_DEFAULT;

  function sidebarMaxWidth() {
    return Math.max(SIDEBAR_MIN, Math.floor(window.innerWidth * SIDEBAR_MAX_RATIO));
  }

  function clampSidebarWidth(width) {
    return Math.round(Math.min(sidebarMaxWidth(), Math.max(SIDEBAR_MIN, width)));
  }

  // 사용자가 정한 너비는 그대로 두고, 창이 좁을 때만 화면에 맞게 줄여서 적용한다.
  function applySidebarWidth() {
    const width = clampSidebarWidth(sidebarWidth);
    root.style.setProperty('--sidebar-width', `${width}px`);
    resizer.setAttribute('aria-valuenow', String(width));
    resizer.setAttribute('aria-valuemax', String(sidebarMaxWidth()));
    return width;
  }

  function setSidebarWidth(width) {
    sidebarWidth = clampSidebarWidth(width);
    applySidebarWidth();
  }

  function initSidebarResize() {
    resizer.setAttribute('aria-valuemin', String(SIDEBAR_MIN));
    applySidebarWidth();

    let dragOffset = 0;
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      // 경계의 어느 지점을 잡았든 그 지점이 커서를 따라가게 한다.
      dragOffset = event.clientX - applySidebarWidth();
      resizer.setPointerCapture(event.pointerId);
      root.classList.add('sidebar-resizing');
    });
    resizer.addEventListener('pointermove', (event) => {
      if (!resizer.hasPointerCapture(event.pointerId)) return;
      sidebarWidth = clampSidebarWidth(event.clientX - dragOffset);
      applySidebarWidth();
    });
    // pointerup, pointercancel, 창 포커스 잃음 등 어떤 이유로 끝나든 캡처가 풀리면 정리한다.
    resizer.addEventListener('lostpointercapture', () => {
      if (!root.classList.contains('sidebar-resizing')) return;
      root.classList.remove('sidebar-resizing');
      setSidebarWidth(sidebarWidth);
    });
    resizer.addEventListener('dblclick', () => setSidebarWidth(SIDEBAR_DEFAULT));
    resizer.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? KEY_STEP * 4 : KEY_STEP;
      if (event.key === 'ArrowLeft') setSidebarWidth(applySidebarWidth() - step);
      else if (event.key === 'ArrowRight') setSidebarWidth(applySidebarWidth() + step);
      else if (event.key === 'Home') setSidebarWidth(SIDEBAR_DEFAULT);
      else return;
      event.preventDefault();
    });
    window.addEventListener('resize', applySidebarWidth);
  }

  // ---------------------------------------------------------------- 초기화

  initSidebarResize();

  function setSidebarHidden(hidden) {
    root.classList.toggle('sidebar-hidden', hidden);
    try {
      localStorage.setItem('tocHidden', hidden ? '1' : '0');
    } catch {
      /* 저장 실패는 무시한다. */
    }
  }

  try {
    root.classList.toggle('sidebar-hidden', localStorage.getItem('tocHidden') === '1');
    const savedTab = localStorage.getItem('sidebarTab');
    if (TAB_NAMES.includes(savedTab)) preferredTab = savedTab;
  } catch {
    /* 저장소를 쓸 수 없으면 기본값을 쓴다. */
  }
  updateSidebar();

  document.getElementById('app-open').addEventListener('click', () => api.openDialog());
  document
    .getElementById('app-open-folder')
    .addEventListener('click', () => api.openFolderDialog());
  api.onDocument(renderDocument);
  api.onTreeRoot(setTreeRoot);
  api.onTreeChanged(refreshTree);
  api.onError(({ message }) => showToast(message));
  api.onToggleSidebar(() => setSidebarHidden(!root.classList.contains('sidebar-hidden')));
  api.onShowTab((tab) => {
    setSidebarHidden(false);
    selectTab(tab);
  });
  api.onFind((action) => {
    if (current) docFind[action]?.();
  });
  api.onZoom((percent) => showToast(`${percent}%`, 'info'));
  api.ready();
})();
