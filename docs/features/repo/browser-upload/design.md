# 브라우저 드라이버 파일 전달 기술 설계

스펙: [spec.md](spec.md)

파일을 직접 꾸며 페이지에 넣지 않고, 브라우저가 가진 파일 선택과 드래그 기능에 경로를 넘긴다. 그러면 브라우저가 채운 파일을 페이지가 읽는다. 백엔드는 실제로 브라우저를 조작하는 도구(ego, Orca, agent-browser, cmux)다.

파일 선택(`upload`)은 네 백엔드가 모두 지원하고, 파일 드롭(`drop-file`)은 ego 만 지원한다. 확인한 내용은 아래 "백엔드 조사" 에 있다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | ego 의 파일 선택 API와 Orca, agent-browser, cmux 의 파일 선택 명령에 경로를 넘긴다 |
| REQ2 | ego 에서 브라우저 프로토콜로 파일이 든 드래그 이벤트를 보낸다 |
| REQ3 | 백엔드가 지원하는 명령 목록으로 거절하고 도움말에 같은 결과를 표시한다 |
| REQ4 | 브라우저를 건드리기 전에 좌표와 전체 파일 목록을 확인한다. 브라우저의 조작 실패는 기존 오류 처리 경로를 쓴다 |

## 책임과 경계

- [CLI 진입점](../../../../skills/browser/browser-driver/browser_driver.ts)이 명령과 백엔드를 고른다.
- [인자 파서](../../../../skills/browser/browser-driver/driver/args.ts)가 좌표와 파일 경로를 정리한다.
- 백엔드가 열린 탭에 파일을 전달한다. 드라이버는 경로만 넘기고 파일 사본을 만들거나 보관하지 않는다.

## 인터페이스와 데이터

파일 경로는 현재 작업 디렉터리를 기준으로 절대 경로로 바꾼다. 상위 폴더의 심볼릭 링크는 풀고 파일 이름은 준 그대로 둔다.

| 백엔드 | 파일 선택에 쓰는 것 | 주의할 점 |
| --- | --- | --- |
| ego | `page.setInputFiles` | |
| agent-browser | `upload` | 핸들(드라이버가 연 탭을 가리키는 값)에 담긴 세션을 함께 넘긴다. 이 저장소가 관리를 멈춘 백엔드라 부를 때마다 경고가 나온다 |
| Orca | `exec` 안의 `upload` | 쉼표가 든 경로도 한 인자로 전달하도록 인자마다 따옴표로 감싼다 |
| cmux | `set-input-files` | 파일마다 `--file` 을 되풀이한다 |

ego 의 파일 드롭은 같은 파일 목록과 좌표로 `Input.dispatchDragEvent` 의 `dragEnter`, `dragOver`, `drop` 을 차례로 호출한다. 그러면 Chromium 이 페이지에 파일(`dataTransfer.files`)과 파일 항목(`webkitGetAsEntry()`)을 채운다. 이 호출은 [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/tot/Input/#method-dispatchDragEvent)에 있다.

### 백엔드 조사

이 기능을 만들 때 표에 적은 버전으로 확인한 결과다.

| 백엔드 | 파일 선택 | 파일 드롭 | 확인한 방법 |
| --- | --- | --- | --- |
| ego 0.6.4.23 | 지원 | 지원 | 로컬 HTTP 페이지에서 두 파일의 선택과 드롭을 확인했다. 파일명에 공백, 한글, 쉼표를 넣고 내용도 읽었다 |
| Orca 1.4.282 | 지원 | 미지원 | 로컬 페이지에서 CSS 선택자와 여러 파일의 내용을 확인했다 |
| agent-browser 0.45.0 | 지원 | 미지원 | 로컬 페이지에서 파일명과 내용을 확인했다 |
| cmux | 지원 | 미지원 | 이 PC 에서 실행해 보지 않았다. 공식 도움말에 `set-input-files` 와 되풀이할 수 있는 `--file` 이 있다 |

Orca 와 agent-browser 에서 드롭을 지원하지 않는 이유는 같다. 두 도구의 `drag` 는 페이지 요소를 옮기는 기능이라 파일을 넣을 수 없고, 브라우저 프로토콜을 직접 부르는 `cdp` 도 거절했다. cmux 에서는 파일을 드롭하는 명령을 확인하지 못했다.

근거 문서는 [agent-browser 명령 문서](https://agent-browser.dev/commands)와 [cmux 공식 CLI 도움말 원본](https://raw.githubusercontent.com/manaflow-ai/cmux/12023d89feb5425c766ba05e8d8e4cfc176e3991/CLI/cmux.swift)이다.

## 실패와 일관성

확인은 인자 수, 백엔드, 지원 여부, 선택자나 좌표, 파일 순서로 한다. 경로가 없거나 일반 파일이 아니면 브라우저를 건드리기 전에 거절한다.

cmux 는 버전마다 지원이 다를 수 있다. 도움말을 만들 때 `cmux browser --help` 에 `set-input-files` 가 있는지 보고 지원 여부를 표시한다. 지원하지 않는 버전에서 실행하면 종료 코드 2 를 반환한다.

파일을 보낸 뒤에는 자동으로 재시도하지 않는다. 파일을 받은 사이트가 이미 다음 작업을 시작했을 수 있다.

## 검증 전략

- **실제 브라우저**: 로컬 페이지에서 `upload` 의 변경 이벤트를, ego 의 로컬 HTTP 페이지에서 `drop-file` 의 드롭 이벤트를 기다린다. 드롭은 `dataTransfer.files` 와 각 `webkitGetAsEntry()` 결과의 이름과 내용을 읽는다.
- **CLI 테스트**: 인자 정리, 백엔드별 미지원 안내와 종료 코드, 조작 실패를 확인한다.
- **cmux**: 가짜 실행 파일로 명령 인자와 종료 코드를 확인한다.

이어서 이 저장소의 전체 테스트를 실행한다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 파일 전달 방식 | 백엔드가 제공하는 파일 선택과 브라우저 입력 기능을 사용한다 | 작성자 | 로컬 실측에서 Chromium 이 채운 파일 항목을 페이지에서 읽었다 |
| DECISION2 | 지원 범위 | 파일을 전달할 공개 조작 API를 확인한 백엔드에 기능을 연결한다 | 작성자 | 이미 있던 지원 목록과 대상 탭을 고르는 방법을 그대로 쓴다 |
