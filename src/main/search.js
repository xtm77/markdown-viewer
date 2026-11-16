'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isMarkdown, isIgnoredName } = require('./file-tree');

const MAX_INDEX_FILES = 50000;
const WALK_CONCURRENCY = 32;
const READ_CONCURRENCY = 16;
const MAX_NAME_RESULTS = 100;
const MAX_CONTENT_FILES = 200;
const MAX_LINES_PER_FILE = 20;
const MAX_SEARCH_FILE_SIZE = 5 * 1024 * 1024;
const SNIPPET_BEFORE = 40; // 일치 위치 앞뒤로 보여 줄 글자 수
const SNIPPET_AFTER = 110;
const PROGRESS_INTERVAL = 100; // ms

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

// macOS 파일명은 자모가 분리된(NFD) 한글일 수 있다. 입력한 검색어와 맞도록 NFC로 맞춘다.
const fold = (text) => text.normalize('NFC').toLowerCase();

/**
 * 루트 아래의 모든 마크다운 파일 경로를 모은다. 트리와 같은 규칙으로 제외한다.
 * @returns {Promise<{files: string[], truncated: boolean}>}
 */
async function buildFileIndex(rootDir) {
  const files = [];
  const queue = [rootDir];
  let truncated = false;

  while (queue.length && !truncated) {
    const batch = queue.splice(0, WALK_CONCURRENCY);
    await Promise.all(
      batch.map(async (dir) => {
        let entries;
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (isIgnoredName(entry.name)) continue;
          // 심볼릭 링크는 isDirectory/isFile 모두 false라서 따라가지 않는다.
          if (entry.isDirectory()) queue.push(path.join(dir, entry.name));
          else if (entry.isFile() && isMarkdown(entry.name)) files.push(path.join(dir, entry.name));
        }
      }),
    );
    if (files.length >= MAX_INDEX_FILES) truncated = true;
  }
  return { files: truncated ? files.slice(0, MAX_INDEX_FILES) : files, truncated };
}

function relativeTo(rootDir, file) {
  const prefix = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

function describe(rootDir, file) {
  const rel = relativeTo(rootDir, file);
  const dir = path.dirname(rel);
  return { path: file, name: path.basename(rel), dir: dir === '.' ? '' : dir };
}

/**
 * 상대 경로에 검색어의 모든 단어가 들어 있는 파일을 찾는다.
 * 정렬: 파일명이 검색어로 시작 > 파일명에 모두 포함 > 경로에만 포함, 그다음 짧은 경로.
 * @returns {{items: {path: string, name: string, dir: string}[], total: number}}
 */
function searchNames(files, rootDir, query) {
  const terms = fold(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return { items: [], total: 0 };

  const hits = [];
  for (const file of files) {
    const rel = fold(relativeTo(rootDir, file));
    if (!terms.every((term) => rel.includes(term))) continue;

    const name = rel.slice(rel.lastIndexOf(path.sep) + 1);
    let rank = 2;
    if (terms.every((term) => name.includes(term))) rank = name.startsWith(terms[0]) ? 0 : 1;
    hits.push({ file, rel, rank });
  }
  hits.sort(
    (a, b) => a.rank - b.rank || a.rel.length - b.rel.length || collator.compare(a.rel, b.rel),
  );
  return {
    items: hits.slice(0, MAX_NAME_RESULTS).map((hit) => describe(rootDir, hit.file)),
    total: hits.length,
  };
}

// 일치한 줄에서 일치 위치 주변만 잘라 낸다. ranges는 잘라 낸 글 안에서의 [시작, 끝)이다.
function makeSnippet(line, lower, needle, first, lineIndex) {
  let start = Math.max(0, first - SNIPPET_BEFORE);
  const end = Math.min(line.length, first + needle.length + SNIPPET_AFTER);
  while (start < first && /\s/.test(line[start])) start += 1; // 들여쓰기는 버린다.

  const ranges = [];
  for (let at = first; at !== -1 && at + needle.length <= end; ) {
    ranges.push([at - start, at - start + needle.length]);
    at = lower.indexOf(needle, at + needle.length);
  }
  return {
    line: lineIndex, // 0부터 센다. markdown-it의 줄 번호와 같다.
    text: line.slice(start, end),
    ranges,
    clippedStart: start > 0 && first > SNIPPET_BEFORE,
    clippedEnd: end < line.length,
  };
}

function findLines(text, needle) {
  if (!text.toLowerCase().includes(needle)) return null;

  const matches = [];
  let count = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const lower = lines[i].toLowerCase();
    const first = lower.indexOf(needle);
    if (first === -1) continue;
    count += 1;
    if (matches.length < MAX_LINES_PER_FILE) {
      matches.push(makeSnippet(lines[i], lower, needle, first, i));
    }
  }
  return count ? { matches, count } : null;
}

/**
 * 파일 내용에서 검색어(한 구절)를 찾는다. 결과는 찾는 대로 onBatch로 흘려보낸다.
 * @param {{signal: AbortSignal,
 *   onBatch: (files: object[]) => void,
 *   onProgress: (scanned: number, total: number) => void}} options
 * @returns {Promise<{files: number, lines: number, truncated: boolean}>}
 */
async function searchContent(files, rootDir, query, { signal, onBatch, onProgress }) {
  const needle = fold(query);
  let next = 0;
  let scanned = 0;
  let matchedFiles = 0;
  let matchedLines = 0;
  let truncated = false;
  let batch = [];
  let lastEmit = Date.now();

  const flush = () => {
    if (batch.length) onBatch(batch);
    batch = [];
    onProgress(scanned, files.length);
    lastEmit = Date.now();
  };

  async function worker() {
    while (next < files.length && !signal.aborted && !truncated) {
      const file = files[next];
      next += 1;

      let found = null;
      try {
        const stat = await fs.promises.stat(file);
        if (stat.size <= MAX_SEARCH_FILE_SIZE) {
          found = findLines(await fs.promises.readFile(file, 'utf8'), needle);
        }
      } catch {
        /* 읽을 수 없는 파일은 건너뛴다. */
      }
      scanned += 1;
      if (signal.aborted) return;

      if (found) {
        if (matchedFiles >= MAX_CONTENT_FILES) {
          truncated = true;
          return;
        }
        matchedFiles += 1;
        matchedLines += found.count;
        batch.push({ ...describe(rootDir, file), matches: found.matches, count: found.count });
      }
      if (Date.now() - lastEmit >= PROGRESS_INTERVAL) flush();
    }
  }

  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
  if (!signal.aborted) flush();
  return { files: matchedFiles, lines: matchedLines, truncated };
}

module.exports = { buildFileIndex, searchNames, searchContent };
