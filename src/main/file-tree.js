'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd', 'mdx'];
const IGNORED_NAMES = new Set(['node_modules']);
const MAX_ENTRIES = 2000; // 한 폴더에서 종류별로 보여 줄 최대 항목 수
const CHECK_BUDGET = 5000; // 목록 한 번에 "마크다운 유무" 판정으로 방문할 최대 폴더 수
const QUICK_QUOTA = 200; // 1차 판정에서 폴더 하나에 쓸 방문 수

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

function isMarkdown(filePath) {
  return MARKDOWN_EXTENSIONS.includes(path.extname(filePath).slice(1).toLowerCase());
}

const isIgnoredName = (name) => name.startsWith('.') || IGNORED_NAMES.has(name);

/** 루트 기준 상대 경로에 숨김 폴더나 node_modules가 끼어 있는지 확인한다. */
function isIgnoredPath(relativePath) {
  return relativePath.split(/[\\/]/).some(isIgnoredName);
}

/**
 * 폴더 아래 어딘가에 마크다운이 있는지 확인한다. 하나라도 찾으면 바로 멈춘다.
 * @param {{left: number}} budget 방문할 수 있는 남은 폴더 수
 * @param {Map<string, boolean>} cache 확정된 판정만 담는다.
 * @returns {Promise<boolean|null>} 예산이 떨어져 확정하지 못하면 null
 */
async function hasMarkdown(dir, budget, cache) {
  if (cache.has(dir)) return cache.get(dir);
  if (budget.left <= 0) return null;
  budget.left -= 1;

  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return false; // 읽을 수 없는 폴더에서는 보여 줄 것이 없다.
  }

  const subdirs = [];
  for (const entry of entries) {
    if (isIgnoredName(entry.name)) continue;
    if (entry.isFile() && isMarkdown(entry.name)) {
      cache.set(dir, true);
      return true;
    }
    // 심볼릭 링크는 isDirectory/isFile 모두 false라서 따라가지 않는다.
    if (entry.isDirectory()) subdirs.push(path.join(dir, entry.name));
  }

  let unknown = false;
  for (const subdir of subdirs) {
    const found = await hasMarkdown(subdir, budget, cache);
    if (found) {
      cache.set(dir, true);
      return true;
    }
    if (found === null) unknown = true;
  }
  if (unknown) return null;
  cache.set(dir, false);
  return false;
}

// 여러 폴더를 판정한다. 먼저 폴더마다 조금씩만 살펴 쉬운 것을 가려낸 뒤,
// 남은 예산을 미확정 폴더에 쓴다. 큰 폴더 하나가 예산을 독차지하지 않는다.
async function checkDirs(dirs, cache) {
  /** @type {Map<string, boolean|null>} */
  const results = new Map();
  let total = CHECK_BUDGET;

  for (const quota of [QUICK_QUOTA, CHECK_BUDGET]) {
    for (const dir of dirs) {
      if (total <= 0) break;
      if (results.get(dir) != null) continue;
      const budget = { left: Math.min(quota, total) };
      const granted = budget.left;
      results.set(dir, await hasMarkdown(dir, budget, cache));
      total -= granted - budget.left;
    }
  }
  return results;
}

/**
 * @typedef {{
 *   dirs: {name: string, path: string, empty: boolean}[],
 *   files: {name: string, path: string}[],
 *   more: number,
 * }} Listing
 *   empty가 true면 그 폴더 아래에 마크다운이 없다. more는 한도를 넘어 생략한 항목 수다.
 */

/**
 * 폴더 한 단계의 하위 폴더와 마크다운 파일을 돌려준다.
 * @param {Map<string, boolean>} [emptyCache] 호출 사이에 재사용할 판정 캐시
 * @returns {Promise<Listing>}
 */
async function listDir(dir, emptyCache = new Map()) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return { dirs: [], files: [], more: 0 };
  }

  const dirNames = [];
  const fileNames = [];
  for (const entry of entries) {
    if (isIgnoredName(entry.name)) continue;
    if (entry.isDirectory()) dirNames.push(entry.name);
    else if (entry.isFile() && isMarkdown(entry.name)) fileNames.push(entry.name);
  }
  dirNames.sort(collator.compare);
  fileNames.sort(collator.compare);

  const more =
    Math.max(0, dirNames.length - MAX_ENTRIES) + Math.max(0, fileNames.length - MAX_ENTRIES);
  const toNode = (name) => ({ name, path: path.join(dir, name) });
  const dirs = dirNames.slice(0, MAX_ENTRIES).map(toNode);
  const files = fileNames.slice(0, MAX_ENTRIES).map(toNode);

  const checks = await checkDirs(
    dirs.map((node) => node.path),
    emptyCache,
  );
  return {
    // 미확정(null)은 흐리게 하지 않는다. 있는 문서를 없는 것처럼 보이게 하지 않기 위해서다.
    dirs: dirs.map((node) => ({ ...node, empty: checks.get(node.path) === false })),
    files,
    more,
  };
}

module.exports = { MARKDOWN_EXTENSIONS, isMarkdown, isIgnoredName, isIgnoredPath, listDir };
