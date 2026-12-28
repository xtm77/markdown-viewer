# Markdown Viewer

Electron으로 만든 데스크톱 마크다운 뷰어입니다.
폴더째 열어서 트리로 둘러보고, 폴더 전체에서 검색할 수 있습니다.

## 주요 기능

- **렌더링**: GitHub 스타일, 코드 강조, 체크박스, front matter, 상대 경로 이미지, 라이트/다크 테마
- **폴더 트리**: 하위 폴더까지 표시합니다. 마크다운이 없는 폴더는 흐리게 보입니다.
- **목차**: 문서의 제목 목록과 지금 읽는 위치를 보여 줍니다.
- **사이드바 너비 조절**: 경계를 끌어서 창 너비의 절반까지 넓힐 수 있습니다. 두 번 클릭하면 기본 너비로 돌아갑니다.
- **폴더 검색**: 파일명과 내용을 한 번에 찾습니다. 결과를 누르면 해당 줄로 이동합니다.
- **문서 안 찾기**: 일치 개수를 보여 주고 이전/다음으로 이동합니다.
- **확대/축소**: 50%~300%이며, 다음 실행에도 유지됩니다.
- **라이브 리로드**: 파일을 저장하면 스크롤 위치를 유지한 채 다시 그립니다.

그 밖에 드래그 앤 드롭, 뒤로/앞으로, 최근 문서, 인쇄를 지원합니다.

## 단축키

Windows와 Linux에서는 `⌘` 대신 `Ctrl`을 누릅니다.

| 동작 | 단축키 |
| --- | --- |
| 파일 열기 / 폴더 열기 | `⌘O` / `⌘⇧O` |
| 새 창 | `⌘N` |
| 다시 불러오기 | `⌘R` |
| 문서 안 찾기 / 다음 / 이전 | `⌘F` / `⌘G` / `⇧⌘G` |
| 폴더에서 찾기 | `⌘⇧F` |
| 사이드바 열기/닫기 | `⌘\` |
| 파일 / 목차 / 검색 탭 | `⌘1` / `⌘2` / `⌘3` |
| 확대 / 축소 / 실제 크기 | `⌘=` / `⌘-` / `⌘0` (또는 `⌘` + 휠) |
| 뒤로 / 앞으로 | `⌘[` / `⌘]` |

## 개발 환경에서 실행

Node.js 22에서 확인했습니다.

```bash
npm install
npm start
```

## 빌드

[electron-builder](https://www.electron.build/)로 설치 파일을 만듭니다. 결과물은 `dist/`에 생깁니다.

| 대상 | 명령 | 결과물 |
| --- | --- | --- |
| macOS (현재 Mac의 아키텍처) | `npm run dist` | `.dmg`, `.zip` |
| Windows x64 | `npx electron-builder --win --x64` | NSIS 설치 파일 `.exe` |

`build/icon.png`(1024×1024)에서 macOS용 `.icns`와 Windows용 `.ico`를 자동으로 만듭니다.

### 처음 실행할 때 (서명 없는 빌드)

코드 서명이 없어서 운영체제가 실행을 막을 수 있습니다.

- **macOS**: 앱을 `응용 프로그램`으로 옮긴 뒤 아래 명령을 실행합니다.

  ```bash
  xattr -cr "/Applications/Markdown Viewer.app"
  ```

- **Windows**: SmartScreen 경고가 뜨면 `추가 정보` → `실행`을 누릅니다.

## 프로젝트 구조

```
src/
├── main/                메인 프로세스 (Node.js)
│   ├── main.js          창, 메뉴, IPC, 파일 감시, 확대/축소
│   ├── markdown.js      마크다운 → HTML (markdown-it, highlight.js)
│   ├── file-tree.js     폴더 목록, 빈 폴더 판정
│   └── search.js        파일 색인, 파일명·내용 검색
├── preload/
│   └── preload.js       렌더러에 window.api 노출 (contextBridge)
└── renderer/            화면 (sandbox)
    ├── index.html
    ├── renderer.js      문서 표시, 트리, 목차
    ├── find.js          문서 안 찾기 (CSS Custom Highlight API)
    ├── search-panel.js  검색 탭
    └── styles.css
build/                   앱 아이콘 (icon.svg 원본, icon.png)
```

렌더러는 Node.js에 직접 접근하지 않습니다. 파일 읽기와 렌더링은 메인 프로세스가 맡고, 렌더러는 `window.api`로만 요청합니다.
받은 HTML은 DOMPurify로 정화한 뒤 화면에 넣습니다.

## 라이선스

MIT
