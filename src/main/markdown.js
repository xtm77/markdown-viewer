'use strict';

const MarkdownIt = require('markdown-it');
const hljs = require('highlight.js');

const md = new MarkdownIt({
  html: true, // 원시 HTML은 렌더러에서 DOMPurify로 정화한다.
  linkify: true,
  highlight(code, lang) {
    const language = lang && hljs.getLanguage(lang) ? lang : null;
    if (!language) return ''; // markdown-it 기본 이스케이프 사용
    try {
      const { value } = hljs.highlight(code, { language, ignoreIllegals: true });
      return `<pre class="hljs"><code>${value}</code></pre>`;
    } catch {
      return '';
    }
  },
});

// 블록 요소에 원본 줄 번호(0부터)를 남긴다. 검색 결과에서 그 줄의 위치로 이동할 때 쓴다.
const SOURCE_LINE = 'data-source-line';

md.core.ruler.push('source_lines', (state) => {
  for (const token of state.tokens) {
    // fence는 아래 렌더러 규칙에서 <pre>에 직접 붙인다.
    if (token.map && token.nesting >= 0 && token.type !== 'inline' && token.type !== 'fence') {
      token.attrSet(SOURCE_LINE, String(token.map[0]));
    }
  }
});

const renderFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const html = renderFence(tokens, idx, options, env, self);
  const line = tokens[idx].map?.[0];
  return line === undefined ? html : html.replace(/^<pre/, `<pre ${SOURCE_LINE}="${line}"`);
};

// YAML front matter를 본문 대신 코드 블록으로 보여 준다.
const FRONT_MATTER = /^---[ \t]*\r?\n([\w-]+[ \t]*:[\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function renderMarkdown(source) {
  const text = source
    .replace(/^﻿/, '')
    // 줄 수가 바뀌지 않게 치환한다. 바뀌면 검색 결과의 줄 번호와 어긋난다.
    .replace(FRONT_MATTER, (_match, yaml) => `\`\`\`\`yaml\n${yaml}\n\`\`\`\`\n`);
  return md.render(text);
}

module.exports = { renderMarkdown };
