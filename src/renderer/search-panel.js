'use strict';

// 사이드바의 검색 탭. 검색어 하나로 파일명과 내용을 함께 찾는다.
// 실제 검색은 메인 프로세스가 하고, 결과를 나눠서 보내 준다.
window.createSearchPanel = function createSearchPanel({ api, onOpen }) {
  const input = document.getElementById('app-search-input');
  const status = document.getElementById('app-search-status');
  const results = document.getElementById('app-search-results');

  const DEBOUNCE = 250;
  const number = (value) => value.toLocaleString('ko-KR');

  let searchId = 0; // 늦게 도착한 이전 검색의 결과를 버리는 데 쓴다.
  let timer = null;
  let query = '';
  let nameTotal = 0;
  let contentFiles = 0;
  let contentLines = 0;
  /** @type {HTMLElement | null} */
  let contentSection = null;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setStatus(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function createSection(title) {
    const section = element('section', 'search-section');
    section.append(element('h3', 'search-heading', title), element('div', 'search-list'));
    results.append(section);
    return section;
  }

  function fileLabel(row, file) {
    row.append(element('span', 'search-file', file.name));
    if (file.dir) row.append(element('span', 'search-dir', file.dir));
    row.title = file.dir ? `${file.dir}/${file.name}` : file.name;
  }

  function renderNames({ items, total }) {
    nameTotal = total;
    if (!total) return;

    const section = createSection(`파일명 (${number(total)})`);
    // 파일명 결과는 항상 내용 결과 위에 둔다.
    results.prepend(section);
    const list = section.lastElementChild;
    for (const file of items) {
      const row = element('button', 'search-row search-name');
      row.type = 'button';
      row.dataset.path = file.path;
      fileLabel(row, file);
      list.append(row);
    }
    if (total > items.length) {
      list.append(element('p', 'search-more', `상위 ${number(items.length)}개만 표시했습니다.`));
    }
  }

  // 일치한 줄의 문맥. 일치 부분만 <mark>로 감싼다.
  function snippet(match) {
    const text = element('span', 'search-text');
    let cursor = 0;
    if (match.clippedStart) text.append('…');
    for (const [start, end] of match.ranges) {
      text.append(match.text.slice(cursor, start), element('mark', '', match.text.slice(start, end)));
      cursor = end;
    }
    text.append(match.text.slice(cursor));
    if (match.clippedEnd) text.append('…');
    return text;
  }

  function renderContent(files) {
    if (!contentSection) contentSection = createSection('');
    const list = contentSection.lastElementChild;

    for (const file of files) {
      contentFiles += 1;
      contentLines += file.count;

      const group = element('div', 'search-group');
      const head = element('button', 'search-row search-group-head');
      head.type = 'button';
      head.setAttribute('aria-expanded', 'true');
      head.append(element('span', 'tree-arrow', '▾'));
      fileLabel(head, file);
      head.append(element('span', 'search-count', number(file.count)));

      const lines = element('div', 'search-lines');
      for (const match of file.matches) {
        const row = element('button', 'search-row search-match');
        row.type = 'button';
        row.dataset.path = file.path;
        row.dataset.line = match.line;
        row.append(element('span', 'search-line', String(match.line + 1)), snippet(match));
        lines.append(row);
      }
      if (file.count > file.matches.length) {
        lines.append(
          element('p', 'search-more', `…외 ${number(file.count - file.matches.length)}줄`),
        );
      }
      group.append(head, lines);
      list.append(group);
    }
    contentSection.firstElementChild.textContent =
      `내용 (${number(contentLines)}건, ${number(contentFiles)}개 파일)`;
  }

  function finish(summary) {
    if (summary.error) {
      setStatus(`검색하지 못했습니다: ${summary.error}`);
      return;
    }
    const notes = [];
    if (!nameTotal && !contentFiles) notes.push('결과가 없습니다.');
    if (summary.skipped) notes.push('내용 검색은 2글자 이상부터 합니다.');
    if (summary.truncated) {
      notes.push(`내용 결과가 많아 ${number(contentFiles)}개 파일까지만 표시했습니다.`);
    }
    if (summary.indexTruncated) notes.push('파일이 너무 많아 일부만 검색했습니다.');
    setStatus(notes.join(' '));
  }

  function run() {
    clearTimeout(timer);
    query = input.value.trim();
    searchId += 1;
    nameTotal = 0;
    contentFiles = 0;
    contentLines = 0;
    contentSection = null;
    results.replaceChildren();

    if (!query) {
      api.cancelSearch();
      setStatus('');
      return;
    }
    setStatus('검색 중…');
    api.search(searchId, query);
  }

  const current = (payload) => payload.id === searchId;
  api.onSearchNames((payload) => current(payload) && renderNames(payload));
  api.onSearchContent((payload) => current(payload) && renderContent(payload.files));
  api.onSearchProgress((payload) => {
    if (current(payload)) {
      setStatus(`검색 중… (${number(payload.scanned)} / ${number(payload.total)})`);
    }
  });
  api.onSearchDone((payload) => current(payload) && finish(payload));

  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE);
  });

  // 입력란과 결과 사이를 화살표 키로 오간다.
  function moveFocus(from, step) {
    const rows = [...results.querySelectorAll('.search-row')].filter(
      (row) => row.offsetParent !== null,
    );
    const next = rows[rows.indexOf(from) + step];
    if (next) next.focus();
    else if (step < 0) input.focus();
  }

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      run();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(null, 1);
    }
  });

  results.addEventListener('keydown', (event) => {
    const row = event.target.closest('.search-row');
    if (!row || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
    event.preventDefault();
    moveFocus(row, event.key === 'ArrowDown' ? 1 : -1);
  });

  results.addEventListener('click', (event) => {
    const row = event.target.closest('.search-row');
    if (!row) return;

    if (row.classList.contains('search-group-head')) {
      const expanded = row.getAttribute('aria-expanded') !== 'true';
      row.setAttribute('aria-expanded', String(expanded));
      row.firstElementChild.textContent = expanded ? '▾' : '▸';
      row.nextElementSibling.hidden = !expanded;
    } else if (row.classList.contains('search-match')) {
      onOpen(row.dataset.path, { line: Number(row.dataset.line), query });
    } else {
      onOpen(row.dataset.path, null);
    }
  });

  return {
    focus() {
      input.focus();
      input.select();
    },
    /** 루트 폴더가 바뀌었을 때: 이전 폴더의 결과를 지우고 같은 검색어로 다시 찾는다. */
    reset() {
      run();
    },
  };
};
