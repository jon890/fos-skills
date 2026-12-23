# 브라우저 드라이버 파일 전달 기술 설계

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | ego 의 파일 선택 API와 Orca, agent-browser, cmux 의 파일 선택 명령에 경로를 넘긴다 |
| REQ2 | ego 에서 브라우저 프로토콜로 파일이 든 드래그 이벤트를 보낸다 |
| REQ3 | 백엔드의 기존 지원 목록으로 명령을 거절하고 도움말에 같은 결과를 표시한다 |
| REQ4 | 호출 진입점에서 좌표와 전체 파일 목록을 확인한다. 브라우저의 조작 실패는 기존 오류 처리 경로를 쓴다 |

## 책임과 경계

[CLI 진입점](../../../../skills/browser/browser-driver/browser_driver.ts)이 명령과 백엔드를 선택한다. [인자 파서](../../../../skills/browser/browser-driver/driver/args.ts)가 좌표와 파일 경로를 정규화하고, 백엔드가 열린 탭에 파일을 전달한다. 브라우저에 파일 경로를 넘기며 드라이버는 파일 사본을 만들거나 보관하지 않는다.

## 인터페이스와 데이터

파일 경로는 현재 작업 디렉터리를 기준으로 절대 경로로 바꾼다. ego 의 `page.setInputFiles`, agent-browser 의 `upload`, Orca 의 `exec` 안에서 동작하는 `upload`, cmux 의 `set-input-files` 를 쓴다. agent-browser 에는 핸들에 담긴 세션을 넘긴다. Orca 에서는 쉼표가 든 경로도 한 인자로 전달하도록 각 인자를 인용한다.

ego 는 동일한 파일 목록과 좌표로 `Input.dispatchDragEvent` 의 `dragEnter`, `dragOver`, `drop` 을 차례로 호출한다. Chromium 이 페이지에 파일과 파일 항목을 채운다. [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/tot/Input/#method-dispatchDragEvent)

### 백엔드 조사

| 백엔드 | 파일 선택 | 파일 드롭 | 근거 |
| --- | --- | --- | --- |
| ego 0.6.4.23 | 지원 | 지원 | 로컬 HTTP 페이지에서 두 파일의 선택과 드롭을 확인했다. 파일명에 공백, 한글, 쉼표를 넣고 내용도 읽었다 |
| Orca 1.4.282 | 지원 | 미지원 | 로컬 페이지에서 CSS 선택자와 여러 파일의 내용을 확인했다. 명령 목록의 `drag` 는 페이지 요소를 옮기는 기능이며 `exec` 는 `cdp` 를 거절했다 |
| agent-browser 0.45.0 | 지원 | 미지원 | 로컬 페이지에서 파일명과 내용을 확인했다. CLI의 `drag` 는 페이지 요소를 옮기는 기능이며 `cdp` 호출은 거절됐다. [명령 문서](https://agent-browser.dev/commands) |
| cmux | 지원 | 미지원 | cmux: 이 PC 에서 확인 안 함. 공식 도움말에 `set-input-files` 와 반복 가능한 `--file` 이 있다. [공식 CLI 도움말 원본](https://raw.githubusercontent.com/manaflow-ai/cmux/12023d89feb5425c766ba05e8d8e4cfc176e3991/CLI/cmux.swift) |

## 실패와 일관성

대응 명령이 없는 백엔드는 기존 지원 목록에서 거절한다. cmux 는 CLI 도움말에서 `set-input-files` 가 있는지 확인해 지원 여부를 표시한다. 이 명령을 지원하지 않는 버전은 실행 시 종료 코드 2를 반환한다. 경로가 없거나 일반 파일이 아니면 브라우저를 건드리기 전에 거절한다. 파일을 받는 사이트가 후속 작업을 시작할 수 있으므로 파일을 보낸 뒤 자동으로 재시도하지 않는다.

## 검증 전략

로컬 페이지에서 `upload` 의 변경 이벤트를 기다리고, ego 의 로컬 HTTP 페이지에서 `drop-file` 의 드롭 이벤트를 기다린다. 드롭 검증에서는 `dataTransfer.files` 와 각 `webkitGetAsEntry()` 결과의 이름과 내용을 읽는다. CLI 테스트는 인자 정규화, 백엔드별 미지원 안내와 종료 코드, 조작 실패를 확인한다. cmux 는 가짜 실행 파일로 명령 인자와 종료 코드를 확인한다. 이어서 이 저장소의 전체 테스트를 실행한다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 파일 전달 방식 | 백엔드가 제공하는 파일 선택과 브라우저 입력 기능을 사용한다 | 작성자 | 로컬 실측에서 Chromium 이 채운 파일 항목을 페이지에서 읽었다 |
| DECISION2 | 지원 범위 | 파일을 전달할 공개 조작 API를 확인한 백엔드에 기능을 연결한다 | 작성자 | 기존 지원 목록과 대상 탭의 선택 경계를 재사용한다 |
