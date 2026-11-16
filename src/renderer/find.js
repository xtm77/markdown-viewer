'use strict';

// 문서 내 찾기. CSS Custom Highlight API로 강조하므로 본문 DOM을 바꾸지 않는다.
// (목차, 앵커, 라이브 리로드와 충돌하지 않는다.)
window.createDocFind = function createDocFind({ content }) {
  const bar = document.getElementById('app-find');
  const input = document.getElementById('app-find-input');
  const counter = document.getElementById('app-find-count');

  const MAX_MATCHES = 5000;
  const VIEW_MARGIN = 96; // 이동할 때 화면 위아래로 남길 여백
  // 이 요소가 바뀌면 다른 문단으로 본다. 문단을 넘는 일치를 막는 데 쓴다.
  const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, dt, dd, summary, div';

  /** @type {Range[]} */
  let ranges = [];
  let index = -1;
  let capped = false;

  const isOpen = () => !bar.hidden;

  // 본문의 텍스트 노드를 이어 붙여 찾는다. 서식으로 쪼개진 단어도 한 번에 찾는다.
  function collect(query) {
    const nodes = [];
    const starts = [];
    let text = '';
    let lastBlock = null;

    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.nodeValue) continue;
      const block = node.parentElement.closest(BLOCKS);
      if (block !== lastBlock && text) text += '\n'; // 문단 경계. 어떤 노드에도 속하지 않는다.
      lastBlock = block;
      starts.push(text.length);
      nodes.push(node);
      text += node.nodeValue;
    }

    // 소문자로 바꾸면 길이가 달라지는 글자가 있으면 위치가 어긋나므로 그대로 비교한다.
    const lower = text.toLowerCase();
    const haystack = lower.length === text.length ? lower : text;
    const needle = lower.length === text.length ? query.toLowerCase() : query;

    // 이어 붙인 글의 위치를 (텍스트 노드, 노드 안 위치)로 바꾼다.
    const locate = (offset, isEnd) => {
      let low = 0;
      let high = nodes.length - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (starts[mid] <= offset) low = mid;
        else high = mid - 1;
      }
      // 끝 위치가 노드의 시작과 겹치면 앞 노드의 끝으로 잡는다.
      if (isEnd && low > 0 && starts[low] === offset) low -= 1;
      return [nodes[low], Math.min(offset - starts[low], nodes[low].nodeValue.length)];
    };

    const found = [];
    capped = false;
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) {
      if (found.length >= MAX_MATCHES) {
        capped = true;
        break;
      }
      const range = new Range();
      range.setStart(...locate(at, false));
      range.setEnd(...locate(at + needle.length, true));
      found.push(range);
    }
    return found;
  }

  function paint() {
    CSS.highlights.delete('find-match');
    CSS.highlights.delete('find-current');
    if (!ranges.length) return;
    CSS.highlights.set('find-match', new Highlight(...ranges));
    if (index >= 0) {
      const current = new Highlight(ranges[index]);
      current.priority = 1;
      CSS.highlights.set('find-current', current);
    }
  }

  function updateCounter() {
    const total = capped ? `${ranges.length}+` : String(ranges.length);
    if (!input.value) counter.textContent = '';
    else if (!ranges.length) counter.textContent = '결과 없음';
    else counter.textContent = `${index + 1} / ${total}`;
    counter.classList.toggle('find-none', Boolean(input.value) && !ranges.length);
  }

  function reveal(range) {
    // 접힌 <details> 안에 있으면 펼친다.
    let closed = range.startContainer.parentElement?.closest('details:not([open])');
    while (closed) {
      closed.open = true;
      closed = closed.parentElement?.closest('details:not([open])');
    }
    const rect = range.getBoundingClientRect();
    if (rect.top < VIEW_MARGIN || rect.bottom > window.innerHeight - VIEW_MARGIN) {
      window.scrollBy(0, rect.top - window.innerHeight / 2);
    }
  }

  function go(next, scroll = true) {
    if (!ranges.length) return;
    index = ((next % ranges.length) + ranges.length) % ranges.length;
    paint();
    updateCounter();
    if (scroll) reveal(ranges[index]);
  }

  /**
   * 현재 입력값으로 다시 찾는다.
   * @param {{anchor?: Element|null, keep?: boolean}} [options]
   *   anchor: 이 요소부터 시작하는 첫 일치를 고른다. 요소 안에 있을 때만 스크롤한다.
   *   keep: 다시 그린 뒤라 순번만 유지하고 스크롤하지 않는다.
   */
  function run({ anchor = null, keep = false } = {}) {
    ranges = input.value ? collect(input.value) : [];
    if (!ranges.length) {
      index = -1;
      paint();
      updateCounter();
      return;
    }

    if (keep) {
      go(Math.min(Math.max(index, 0), ranges.length - 1), false);
    } else if (anchor) {
      const following = Node.DOCUMENT_POSITION_FOLLOWING;
      const at = ranges.findIndex(
        (range) =>
          anchor.contains(range.startContainer) ||
          anchor.compareDocumentPosition(range.startContainer) & following,
      );
      const target = at === -1 ? 0 : at;
      go(target, anchor.contains(ranges[target].startContainer));
    } else {
      // 지금 보고 있는 위치에서 가장 가까운 다음 일치부터 시작한다.
      const at = ranges.findIndex((range) => range.getBoundingClientRect().bottom >= 0);
      go(at === -1 ? 0 : at);
    }
  }

  function open() {
    bar.hidden = false;
    input.focus();
    input.select();
    run({ keep: ranges.length > 0 });
  }

  function close() {
    if (!isOpen()) return;
    bar.hidden = true;
    ranges = [];
    index = -1;
    paint();
    input.blur();
  }

  const next = () => (isOpen() && ranges.length ? go(index + 1) : open());
  const prev = () => (isOpen() && ranges.length ? go(index - 1) : open());

  input.addEventListener('input', () => run());
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (event.shiftKey) prev();
    else next();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen() && !event.isComposing) close();
  });
  document.getElementById('app-find-prev').addEventListener('click', prev);
  document.getElementById('app-find-next').addEventListener('click', next);
  document.getElementById('app-find-close').addEventListener('click', close);

  return {
    open,
    close,
    next,
    prev,
    /** 본문을 다시 그린 뒤 호출한다. 찾기가 열려 있으면 강조를 다시 적용한다. */
    refresh() {
      if (isOpen()) run({ keep: true });
    },
    /** 검색 결과에서 넘어왔을 때: 입력란에 포커스를 주지 않고 검색어를 강조한다. */
    show(query, anchor) {
      bar.hidden = false;
      input.value = query;
      run({ anchor });
    },
  };
};
