# 브라우저 드라이버

스킬 본문이 특정 브라우저 도구에 묶이지 않게 하는 중립 계층이다.
팀원마다 쓰는 도구가 달라도 같은 스킬이 그대로 돈다.

**명령 목록, 반환값 규약, 종료 코드는 `help` 가 소유한다.**
**지금 무엇이 잡혔고 왜 잡혔는지는 `doctor` 가 낸다.** 이 문서는 둘 다 다시 적지 않는다.

```bash
"$B" help
"$B" doctor
```

예시의 `B` 에는 [browser 스킬](../SKILL.md#2-준비)에서 찾은 드라이버의 절대 경로를 넣는다.

이 문서는 그 둘이 내지 않는 것을 담는다. 백엔드 선택 규칙, 백엔드마다 갈리는 동작, 새 백엔드 추가다.

## 구성

| 파일 | 담는 것 |
| --- | --- |
| `browser_driver.ts` | 진입점. 명령을 나눠 보내고 예외를 종료 코드로 바꾼다. `main` 을 내보내고 직접 실행일 때만 스스로 돈다 |
| `driver/commands.ts` | 명령 스펙과 `help` 렌더 |
| `driver/args.ts` | `--timeout`, `--button` 같은 옵션을 떼어 내고 좌표를 검증한다 |
| `driver/config.ts` | 설정 파일 경로와 기본 제한 시간 |
| `driver/errors.ts` | 예외와 종료 코드 |
| `driver/shell.ts` | 백엔드 프로세스 호출과 반환값 정규화 |
| `driver/io.ts` | 출력과 직접 실행 판정 |
| `driver/runtime.ts` | 명령 호출별 환경, 출력, 실행 함수. 생략하면 실제 CLI 동작을 쓴다 |
| `driver/pylike.ts` | 옛 구현이 쓰던 표준 라이브러리 동작(JSON 읽기, 쓰기, `float`, 경로, `which`)을 같은 결과로 내는 도구. 스킬과 함께 내보낼 수 있도록 폴더 안에 둔다 |
| `driver/admin.ts` | `doctor`, `install` |
| `driver/backends/index.ts` | 백엔드 목록과 선택 규칙 |
| `driver/backends/base.ts` | 백엔드 공통 계약 |
| `driver/backends/ego.ts`, `orca.ts`, `agent_browser.ts`, `cmux.ts` | 백엔드 하나씩 |
| `browser.config.example.json` | 설정 예시 |
| `tests/` | `node:test` 함수 테스트와 대표 CLI 대조. 동기 가짜는 같은 본문을 함수로 평가하고 비동기 ego 스크립트는 실제 자식으로 실행한다. 가짜 백엔드와 임시 폴더만 쓰고 실제 브라우저를 열지 않는다. `fixtures/` 는 옛 구현이 낸 스크립트, 도움말, 진단 출력이다. Node 내장 `node:test` 만 쓰므로 스킬이 놓인 저장소의 테스트 실행 명령에 이 폴더의 `*.spec.ts` 를 넘겨 돌린다 |

진입점만 실행 파일이다(`#!/usr/bin/env node`). 심링크로 불려도 Node 가 모듈 경로를 실체로 풀어 옆의 `driver` 폴더를 찾는다.
드라이버는 browser 스킬과 함께 내보낸다. 폴더 밖을 import 하지 않는다.

## 부르는 쪽

드라이버 탐색 순서는 [browser 스킬](../SKILL.md#2-준비)을 따른다.

전역에서 부르려면 심볼릭 링크를 만든다. `git pull` 만으로 최신이 반영된다.

```bash
node browser_driver.ts install
```

같은 이름의 실제 파일이 있으면 `.bak.{pid}` 로 옮긴 뒤 링크를 건다.

## 설정 파일

경로는 `config-path` 가 한 줄로 낸다. 종료 코드는 늘 0 이다. 쓸 파일을 정하지 못하면 빈 줄을 내고, 설정 없이 자동 감지로 돈다.
경로를 정하는 곳은 `driver/config.ts` 하나이고, `show-preview.ts` 도 이 명령으로 같은 파일을 읽는다.

1. 환경변수 `BROWSER_CONFIG`
2. 본체가 플러그인 설치 캐시 안에 있으면 그 플러그인의 데이터 폴더에 있는 `browser.config.json`. 파일이 없어도 이 경로를 낸다
3. 본체가 설치 캐시 밖에 있으면 Claude 설정 폴더의 `plugins/data/*/browser.config.json`. 파일이 정확히 하나일 때만 쓴다

2번의 판정은 `driver/config.ts` 의 실체 경로가 `<루트>/plugins/cache/<마켓플레이스>/<플러그인>/<버전>/skills/browser/browser-driver/driver/config.ts` 꼴인지 본다.
맞으면 데이터 폴더는 `<루트>/plugins/data/<플러그인>-<마켓플레이스>/` 다. 이 이름 규칙은 Claude Code 2.1.286 에서 실측했다.
Codex 설치본(`<CODEX_HOME>/plugins/cache/…`)은 `<CODEX_HOME>/config.toml` 이 파일로 있고 데이터 폴더가 없다.
이때는 Claude Code 와 같은 설정을 쓰도록 `<Claude 설정 폴더>/plugins/data/<플러그인>-<마켓플레이스>/` 를 본다.
Claude 설정 폴더는 `CLAUDE_CONFIG_DIR` 가 비어 있지 않으면 그 값이고, 아니면 `~/.claude` 다 (Codex 0.159.3 에서 실측).
저장소 체크아웃을 직접 부르거나 그 체크아웃에 연결된 `~/.claude/scripts/` 링크로 부르면 3번에서 찾는다.
후보가 없거나 둘 이상이면 어느 것도 고르지 않는다. 둘 이상일 때는 후보 목록과 `BROWSER_CONFIG` 지정 안내를 stderr 에 경고로 낸다.
예전 버전이 읽던 `~/.claude/browser.config.json` 은 읽지 않는다. 고른 파일이 없는데 이 파일이 있으면 옮기는 명령을 stderr 에 경고로 낸다.
캐시 안에서 실행할 때는 해당 플러그인의 데이터 파일이 없어도 다른 플러그인의 설정을 찾지 않는다.
읽기만 하고 폴더를 만들거나 파일을 옮기지 않는다. 데이터 폴더는 설치만으로는 생기지 않으므로 `install` 이 `mkdir -p` 를 먼저 안내한다.

`doctor` 는 선택한 설정 경로와 판정 이유를 함께 낸다.
고른 백엔드가 모르는 이름이거나 설치돼 있지 않으면 이유를 적고 종료 코드 2 로 끝난다. 이때는 `open` 같은 조작도 2 로 거절된다.

설정 파일이 JSON 이 아니거나, UTF-8 이 아니거나, 최상위가 객체가 아니면 설정을 읽는 명령은 종료 코드 2 로 끝난다. `help` 는 그래도 나온다.

`BROWSER_EGO_PURPOSE` 를 요청했는데 설정 파일이나 `egoProfiles` 가 없으면 찾아본 경로와 복구 명령을 오류에 담는다.
`egoProfiles` 가 있는 실제 파일을 `BROWSER_CONFIG` 로 지정한다. 아래 경로는 실제 파일 경로로 바꾼다.

```bash
export BROWSER_CONFIG="/실제/설정/browser.config.json"
```

## 백엔드 선택

1. 환경변수 `BROWSER_DRIVER`
2. 설정 파일의 `driver` (경로는 위 "설정 파일")
3. 자동 감지. 순서와 그 이유는 `driver/backends/index.ts` 의 `DETECT_ORDER` 가 소유한다

**용도가 갈리면 부르는 쪽이 백엔드를 고정한다.** 자동 감지는 쓸 수 있는 것을 고르는 규칙이고
그 호출에 알맞은 것을 고르는 규칙이 아니다.
사람이 읽을 화면을 띄우는 쪽은 `orca` 처럼 IDE 안의 탭을 만들고 `worktree` 를 다루는 백엔드가,
사람이 보지 않는 자동화는 `ego` 가 맞다.
`ego` 는 사용자가 로그인해 둔 프로필의 세션을 그대로 쓰므로 SSO 와 로그인이 필요한 주소에서 다른 백엔드가 못 여는 화면을 연다.
그래서 예시 설정의 `driver` 도 `ego` 이고, 설치돼 있지 않으면 `doctor` 와 오류 문구가 ego lite(`https://lite.ego.app/`)를 권한다.
`content-preview` 의 `show-preview.ts` 가 그 값을 설정 파일의 `previewDriver` 로 읽는다.

## 백엔드마다 갈리는 것

**`agent-browser` 는 더 이상 관리하지 않는다.** 아래 동작 차이는 참고용이고 새로 고치지 않는다. ego lite(`https://lite.ego.app/`)를 쓴다.

**핸들의 의미가 다르다.** `orca` 는 탭의 page id 를, `agent-browser` 는 세션 이름을,
`ego` 는 `<spaceId>:<pageLabel>` 을 돌려준다.
드라이버는 이 값을 그대로 넘기기만 하므로 어느 쪽이든 같이 동작한다.
빈 핸들은 백엔드를 부르지 않고 종료 코드 2 로 거절한다. `open` 이 실패하면 `PAGE=$(...)` 이 빈 값이 되고,
그대로 넘기면 백엔드가 탭을 정하지 않은 호출로 읽어 다른 탭을 조작할 수 있다.

`orca` 가 `open` 의 응답에 빈 핸들을 주면 드라이버는 그 값으로 기다리거나 닫지 않고 종료 코드 1 로 끝낸다.

**`open` 이 실패하면 그 호출이 만든 탭을 닫는다.** `ego`, `orca`, `cmux` 에서 그렇다. 부르는 쪽은 핸들을 받지 못해 스스로 닫을 수 없다.
닫지 못한 탭은 stderr 에 핸들을 알린다. ego 가 응답하지 않아 프로세스째 끝난 때는 핸들을 알 수 없으므로 `pages` 로 찾는다.

로드가 끝나지 않는 화면을 열어 두고 조작하려면 `open about:blank` 로 핸들을 받은 뒤 `nav` 로 보낸다.
`nav` 는 실패해도 탭을 닫지 않는다.

**`js` 의 반환값은 드라이버가 같은 형식으로 맞춘다.**
문자열은 따옴표 없이, 객체와 배열은 여백 없는 JSON 으로 낸다.
`agent-browser` 의 `eval` 은 값을 JSON 으로 인코딩해 내므로 드라이버가 한 겹 벗긴다.
그대로 흘리면 `JSON.stringify` 결과를 파싱하는 소비자가 따옴표에서 깨진다 (실측).
`ego` 의 `evaluate` 는 `undefined` 를 `null` 로 바꿔 내보내 그 둘을 구분할 수 없으므로,
드라이버가 표현식을 페이지 안에서 한 겹 감싸 어느 쪽인지를 따로 받는다 (실측).
`agent-browser` 는 `undefined` 에 `null` 을 낸다.

**`js` 는 ego 에서 코드 모양에 따라 두 방식으로 돈다.**
표현식으로 읽히면 위와 같이 값을 낸다.
`a; b` 처럼 표현식이 아니면 간접 `eval` 로 돌려 마지막 문장의 값을 낸다. 이 방식에서는 `await` 를 쓸 수 없다.
판정은 페이지가 아니라 ego 의 Node 에서 `AsyncFunction` 으로 문법만 본다. 페이지에서 먼저 돌려 보고 되풀이하면 부수효과가 두 번 난다.
긴 스크립트는 `jsfile <핸들> <경로>` 로 파일째 넘긴다. 셸 인용을 피할 수 있다.

**`js --timeout <ms>` 는 ego 만 지킨다.** ego 의 `page.evaluate` 에는 시간 제한 옵션이 없고 15초에 실패한다 (실측).
`--timeout` 을 주면 페이지 안에서 실행만 시작해 두고 `waitForFunction` 으로 그 시간까지 결과를 기다린다.
시간이 지나도 페이지 안의 실행은 멈추지 않는다.
다른 백엔드는 옵션을 받아 놓고 무시하지 않고 종료 코드 2 로 거절한다.

**ego 프로세스도 대기 시간을 제한한다.** 내부 대기 API 가 응답하지 않으면 명령의 대기 시간에 5초를 더한 뒤 실행한 `ego-browser nodejs` 자식만 종료하고 실패로 끝낸다.
대기 시간을 받지 않는 명령은 30초, `js` 의 기본 대기는 15초로 계산한다. 대기 시간이 0 이하이면 프로세스에는 30초를 적용한다.
브라우저와 다른 호출의 프로세스는 종료하지 않는다. 페이지 안의 실행은 계속될 수 있으므로 작업이 끝나면 같은 공간에서 `reset` 을 부른다.

**`click`, `drag`, `hover` 는 ego 의 `page.mouse` 로 보내는 실제 입력이다.**
`js` 의 합성 이벤트는 `setPointerCapture` 에서 실패하고 자동 재생 제한에도 걸린다.
좌표는 뷰포트 기준 CSS 픽셀이다. `drag` 는 눌러서 10단계로 옮긴 뒤 놓는다.
다른 백엔드는 대응 명령을 확인하지 못해 종료 코드 2 로 거절한다.

파일 전달 명령의 백엔드별 지원 범위는 아래와 같다.

| 백엔드 | 파일 선택 칸에 넣기 (`upload`) | 좌표에 끌어다 놓기 (`drop-file`) |
| --- | --- | --- |
| ego | 지원 | 지원 |
| orca | 지원 | 미지원 |
| agent-browser (더 이상 관리하지 않음) | 지원 | 미지원 |
| cmux | 지원 (`set-input-files` 를 제공하는 버전) | 미지원 |

**`orca` 와 `cmux` 가 성공하면서 stderr 에 쓴 경고는 반환값에 섞지 않는다.** 값을 내는 명령은 그 경고를 드라이버의 stderr 로 전한다.

**ego 의 업데이트 알림(`[ego-browser:notice]`)은 반환값에서 떼어 stderr 로 보낸다.**
ego 는 그 줄을 반환값 뒤에 줄바꿈 없이 붙이므로 그대로 두면 `grep -v` 로 알림을 빼려다 결과까지 잃는다.
ego 0.6.5 부터는 page 를 쓴 스크립트의 출력 뒤에 공간 상태 줄(`[12 "browser-driver/Default" ready: p1 ...]`)도 줄바꿈 없이 붙인다 (실측).

그래서 스크립트는 반환값 앞뒤를 표식으로 막고, 끝 표식 뒤에 붙은 글은 무엇이든 stderr 로 보낸다. page 를 쓰는 명령마다 stderr 에 이 줄이 하나 더 나올 수 있다.

끝 표식이 없으면 출력이 중간에 끊긴 것으로 보고 종료 코드 1 로 끝난다. 일부만 온 값을 성공으로 내지 않는다.
표식에는 실행마다 무작위 값을 붙인다. 반환값과 탭 제목은 웹 페이지가 정하므로 페이지가 표식을 흉내 내 값을 자르지 못하게 하려는 것이다.

**`close` 뒤의 동작이 다르다.** `agent-browser` 는 핸들이 죽지 않아 다음 명령이 새 브라우저를 띄우고,
`orca` 와 `ego` 는 없는 탭이라고 실패한다 (실측).

**`charset` 을 선언하지 않은 `file://` 문서를 `cmux` 는 UTF-8 로 추정하지 않는다.** `orca` 는 추정한다 (실측).

## 백엔드별 규칙

**`orca` 와 `agent-browser` 는 실패해도 종료 코드가 0 이다.** 드라이버가 이것을 1 로 바꾸므로
백엔드를 직접 부르지 않는다. 직접 부르면 오류가 드러나지 않는다.
`ego` 와 `cmux` 는 종료 코드로 알린다.

`orca`

- `orca wait --load` 는 이미 로드된 페이지에서도 항상 시간이 초과되어 드라이버가 쓰지 않는다.
- `click`, `fill`, `select` 는 CSS 선택자가 아니라 화면 요소 참조를 받는다. 동적 폼과 화면에 나타나지 않는 요소, 다른 요소에 가려진 화면은 `js` 로 직접 조작한다.
- 탭은 셸의 작업 디렉토리가 속한 워크트리에 만들어진다. 아래 "탭이 열리는 워크트리" 를 본다.

`ego`

- 탭은 `browser-driver/<프로필 id>` 라는 TaskSpace 에 모인다. `open` 을 여러 번 불러도 같은
  프로필의 호출은 같은 공간에 page 만 늘어난다. 새 공간의 `p1` 은 빈 페이지라 첫 `open` 이
  그것을 쓰고, 그 뒤의 `open` 이 `p2`, `p3` 을 만든다.
- 이미 있던 공간의 빈 page 는 다시 쓰지 않는다. 다른 호출이 `about:blank` 로 열었거나 주소를 옮기는 중일 수 있다.
  새 공간의 첫 `open` 이 실패하면 `p1` 은 닫지 않고 핸들만 알린다. 에이전트 page 를 모두 닫으면 공간이 사용자에게 넘어가기 때문이다.
- 공간이 아직 없을 때 `open` 두 개를 동시에 부르면 둘 다 `p1` 을 받을 수 있다. 첫 `open` 이 핸들을 낸 뒤 다음 `open` 을 부른다.
- 작업마다 공간을 나누려면 `BROWSER_EGO_SPACE` 에 기준 이름을 준다.
  `open`, `pages`, `reset` 은 그 이름과 번호를 붙인 공간에서 에이전트가 가진 공간을 고른다.
  이름이 똑같은 공간이 먼저이고, 번호는 드라이버가 붙이는 ` #2` 꼴만 인정한다. `양식 등록 #2 후속` 은 다른 작업의 공간으로 본다.
  변수의 앞뒤 공백은 제거한다. 변수가 없거나 빈 문자열이면 기존 이름을 쓰고,
  공백뿐이거나 줄바꿈이 든 값은 종료 코드 2로 거절한다.

  ```sh
  export BROWSER_EGO_SPACE='양식 등록'
  PAGE=$("$B" open 'https://example.com')
  "$B" pages
  "$B" reset
  ```

  작업이 끝나면 같은 이름으로 `reset` 을 불러 공간까지 닫는다.

  프로필은 기존 해석 순서를 따른다. 공간을 나눠도 같은 프로필의 로그인 세션은 함께 쓴다.
  사용자 지정 이름은 `profileId` 가 고른 프로필과 일치하는 공간만 다시 쓴다.
  `profileId` 를 알리지 않는 런타임에서는 호출마다 새 공간이 생길 수 있고,
  `pages` 와 `reset` 은 그런 공간을 대상으로 삼지 못한다.
  이미 받은 핸들은 환경 변수를 바꿔도 핸들의 공간 id 를 그대로 쓴다.
- 사용자가 브라우저에서 그 공간의 제어권을 가져가면 그 공간의 모든 호출이 거절된다 (실측).
  이름만으로 공간을 잡으면 그 뒤로 계속 거절되므로, `open` 은 에이전트가 가진 공간만 골라
  다시 쓰고 없으면 `browser-driver/Profile 2 #2` 처럼 번호를 붙여 새로 만든다.
  이미 받은 핸들로는 되살릴 수 없다. `open` 을 다시 부른다.
- 응답하지 않는 page 가 공간에 남아 있어도 `open` 은 막히지 않는다. 빈 page 를 다시 쓰려고
  훑을 때 `task.tabs()` 가 돌려주는 url 만 보고, 훑기가 실패하면 새 page 를 만든다.
  page 마다 `page.evaluate` 를 부르는 방식으로 바꾸지 않는다. 멈춘 page 하나가 있으면
  목적지 주소와 무관하게 `page.evaluate timed out after 15000ms` 로 끝난다.
  멈춘 page 자체는 브라우저에서 닫거나 새로고침해야 사라진다.
- page 수에는 공간마다 한도가 있고, 그 한도는 발급한 label 번호가 아니라 살아 있는
  page 수로 센다 (실측). `close` 로 닫으면 다시 열 수 있다. 한도에 차면 `open` 이
  무엇을 해야 하는지 첫 줄에 적고 종료 코드 1 로 끝난다.
- 한도에 차서 `open` 이 막히면 핸들을 새로 얻을 길이 없으므로 `pages` 로 무엇이 열렸는지 보고
  `close` 로 골라 닫는다. 이름 준 공간이면 `reset` 으로 에이전트가 연 page 를 한 번에 닫을 수도 있다.
  `pages` 는 핸들을 프로필 단위로 내고, 둘 다 ego 전용이다. `pages` 와 `reset` 은 핸들 대신 프로필을 받고,
  프로필을 적지 않으면 `open` 과 같은 규칙으로 고른다.

  ```sh
  "$B" pages Default          # 29:p2<TAB>agent<TAB>https://...
  "$B" close 29:p2            # 골라 닫는다
  BROWSER_EGO_SPACE='양식 등록' "$B" reset Default   # 에이전트가 연 것을 닫고 공간도 닫는다
  ```

  **`reset` 은 `BROWSER_EGO_SPACE` 로 이름 준 공간에서만 돈다.** 기본 공간(`browser-driver/<프로필 id>`)은
  같은 프로필의 모든 호출자가 나눠 쓰므로, 거기서 reset 하면 다른 호출자의 탭까지 닫는다 (실측 5건).
  변수가 없거나 빈 문자열이거나 기본 공간의 이름(`browser-driver/…`)이면 아무것도 닫지 않고 종료 코드 2 로 거절한다.
  기본 공간을 비워야 하면 `pages` 로 핸들을 보고 `close` 로 골라 닫는다. 기본 공간을 한 번에 비우는 옵션은 두지 않는다.

  `reset` 은 `openedBy` 가 `agent` 인 page 를 닫고 공간까지 닫는다. 사용자가 연 탭과 ego 가
  소유를 판정하지 못한 page 가 있으면 그것은 남고, 공간도 남는다. 남아도 종료 코드는 0 이고
  닫았는지 남겼는지는 stderr 의 마지막 줄이 알린다.

  `reset` 은 공간 하나만 닫는다. 이름은 같은데 다른 프로필로 연 공간과, 같은 프로필에 함께 남은
  `작업 #2` 같은 공간은 닫지 않고, 남았다는 것과 닫는 명령을 stderr 에 알린다.
  `open` 에 준 `BROWSER_EGO_PROFILE` 이나 `BROWSER_EGO_PURPOSE` 를 `reset` 에도 붙인다.

  **공간은 page 를 하나씩 닫아서가 아니라 `task.finish({ keep })` 한 번으로 닫는다.**
  에이전트 page 를 먼저 다 닫으면 ego 가 빈 탭을 하나 다시 만들어 두고 공간의 소유를 사용자로
  넘긴다. 그러면 `finish` 가 `closedSpace: false` 로 끝나 빈 공간이 목록에 남고, 에이전트는 그것을
  다시 닫을 수 없다 (실측). `finish` 는 관리 중인 page 를 스스로 닫고 사용자 탭은 지킨다.
  소유를 판정하지 못한 page 는 `keep` 에 넣어 남긴다.

  **남은 공간은 `spaces` 로 찾아 `reset --space-id <id>` 로 하나씩 닫는다.**
  끝에 `reset` 을 부르지 못하고 끝난 작업이 공간을 남기는 경우다.

  ```sh
  "$B" spaces '<접두>'          # 47<TAB>양식 등록<TAB>2   (id, 이름, 탭 수)
  "$B" reset --space-id 47      # BROWSER_EGO_SPACE 없이도 그 공간만 닫는다
  ```

  `spaces` 는 에이전트가 가진 공간(`ownership` 이 `agent`)만 낸다. 접두를 주면 그 이름으로 시작하는
  공간만 낸다. 모든 프로필의 공간을 함께 내므로 다른 에이전트의 공간도 보인다. 이름을 보고
  자기 것만 닫는다. 사용자가 제어권을 가져간 공간은 목록에 나오지 않고,
  `--space-id` 로도 닫지 않고 종료 코드 2 로 거절한다. 기본 공간(`browser-driver/…`)도 id 로 닫지 않는다.
  `--space-id` 는 프로필 인자와 함께 줄 수 없다.

  **에이전트가 열어 사람이 이어서 쓰고 있는 page 는 닫힌다.** `openedBy` 만으로는
  그것을 구분하지 못한다. 사람이 보던 화면도 에이전트가 열었으면 `agent` 로 나온다.
  닫은 주소는 출력에 남지만 입력 중이던 폼은 잃는다.
  무엇이 닫힐지는 `pages` 의 `openedBy` 열로 먼저 본다.
- `console` 과 `errors` 는 대응 API 가 없어 종료 코드 2 로 거절한다.
  `page.events()` 는 버퍼를 비우는 프로토콜 이벤트 배열이라 콘솔 로그 버퍼가 아니다.
- 조건 대기는 폴링이 아니라 ego 의 `waitForFunction` 과 `waitForLoadState` 를 그대로 쓴다.
- 실패를 종료 코드 1 로 알린다. 다만 브라우저 서비스에 붙지 못하면 종료 코드 0 으로 끝난다 (실측).
  그래서 드라이버는 모든 명령이 끝에 남기는 표식이 있는지도 본다. 표식이 없으면 실패로 판정한다.

`agent-browser` (더 이상 관리하지 않음)

- 더 이상 관리하지 않는다. 코드는 남겨 두고 동작도 그대로지만 고장이 나도 고치지 않는다. ego lite(`https://lite.ego.app/`)를 쓴다.
  고른 백엔드가 되면 stderr 에 경고 한 줄을 내고, `doctor` 의 백엔드 줄에도 같은 표시가 붙는다.
- SSO 가 필요한 시스템은 설정에 `cdpPort` 를 적어야 한다. 상세는 `doctor` 가 낸다.
- 조건 대기 명령이 없어서 드라이버가 `eval` 안의 폴링으로 대신한다.

`cmux`

- 소켓 접근이 기본으로 cmux 안에서 시작된 프로세스에만 허용된다
  (`automation.socketControlMode` 기본값 `cmuxOnly`). 밖에서 부르면 `Access denied` 로 끝난다.
  cmux 터미널에서 에이전트를 돌리거나, `~/.config/cmux/cmux.json` 에서 그 값을 `password` 로 두고
  `socketPassword` 를 적는다. `doctor` 가 지금 붙는지 판정한다.
- 실패를 종료 코드로 정확히 알리는 유일한 백엔드다. 그래서 드라이버가 출력 표식을 보지 않는다.

`worktree` 명령은 `orca` 에만 있다. 나머지는 종료 코드 2 로 거절한다.

## 로그인 세션과 프로필

`ego` 백엔드에서만 해당한다.

**로그인 세션의 경계는 TaskSpace 가 아니라 브라우저 프로필이다.**
`example.com` 에 쿠키와 `localStorage` 를 심고 다른 곳에서 읽어 확인했다 (실측).

| 읽는 곳 | 쿠키 | localStorage |
| --- | --- | --- |
| 같은 프로필의 다른 TaskSpace | 보인다 | 보인다 |
| 다른 프로필의 TaskSpace | 빈 문자열 | `null` |

사용자가 직접 열어 둔 탭도 같은 프로필의 쿠키 저장소를 함께 쓴다.
그래서 공간을 여러 개로 나눠도 세션은 나뉘지 않는다.
개인 작업과 회사 자동화를 나누는 수단은 프로필이다.

### 해석 순서

쓸 프로필은 넷을 이 순서로 봐서 정한다.

| 순서 | 무엇 | 예 |
| --- | --- | --- |
| 1 | `BROWSER_EGO_PROFILE` | 프로필 id 나 이름을 직접 준다 |
| 2 | `BROWSER_EGO_PURPOSE` | 설정의 `egoProfiles` 에서 그 키를 찾는다 |
| 3 | 설정의 `egoProfiles.default` | 호출자가 아무것도 주지 않았을 때의 값 |
| 4 | ego 의 `isDefault` | 셋 다 없을 때만 여기로 떨어진다 |

```bash
BROWSER_EGO_PROFILE="Profile 2" "$B" open "https://example.com"
BROWSER_EGO_PURPOSE=personal    "$B" open "https://example.com"
```

용도 이름을 두는 자리가 2번이다. 프로필 id 는 머신마다 다르므로 호출자가 그것을
알아야 하면 스킬 본문에 못 박을 수 없다. 설정이 id 를 들고, 호출자는 용도만 적는다.

```json
"egoProfiles": {
  "default": "Profile 2",
  "work": "Profile 2",
  "personal": "Default"
}
```

`open` 은 정해진 프로필과 실제 공간 이름을 표준 오류로 한 줄 알린다. 4번으로 떨어졌을 때만 문구가 경고로 바뀌어,
지정을 빠뜨린 호출이 출력에서 눈에 띈다.

- `프로필: Default (<개인 프로필 이름>) — BROWSER_EGO_PURPOSE=personal → egoProfiles.personal; 공간: 양식 등록`
- `경고: 프로필을 정하지 않아 ego 의 기본 프로필로 돈다 (Profile 2 / <회사 프로필 이름>); 공간: browser-driver/Profile 2`

`doctor` 도 프로필 판정과 공간의 기준 이름을 각각 한 줄 낸다. 돌리기 전에 어디로 갈지 여기서 본다.
프로필 이름으로 지정했거나 ego 기본 프로필에 맡긴 경우에는 브라우저 조회 없이 id 를 알 수 없어,
기본 공간 이름을 `browser-driver/<해석된 프로필 id>` 로 표시한다.

- 프로필 id 와 이름을 모두 받는다. `profiles()` 의 `id` 와 `name` 을 그 순서로 대조한다.
- 없는 프로필을 주면 쓸 수 있는 목록을 붙여 종료 코드 1 로 끝난다.
  `BROWSER_EGO_PURPOSE` 에 설정에 없는 용도를 주면 쓸 수 있는 용도를 붙여 종료 코드 2 로 끝난다.
- `pages` 와 `reset` 은 인자로 받은 프로필을 이 순서보다 앞에 둔다.
- 프로필은 공간을 만들 때 정해지고 나중에 바꿀 수 없다. 이미 받은 핸들의 프로필을
  바꾸려면 `open` 을 다시 부른다.

**id 는 어느 계정인지 말하지 않는다.** ego 의 `Default` 가 개인 계정이고 `Profile 2` 가
회사 계정인 머신이 있다. id 만 보고 `Default` 를 기본으로 읽으면 반대를 고를 수 있다.
어느 쪽이 무엇인지는 `ego-browser import list` 의 메일 주소와 `profiles()` 의 이름을 대조해 정한다.

프로필 전체를 지우는 CDP 명령은 프로필 단위로 미친다.
그 상세는 `ego-browser` 스킬의 `references/clearing-state.md` 가 소유한다.

## 탭이 열리는 워크트리

`orca` 백엔드에서만 해당한다.

`open` 은 셸의 작업 디렉토리가 속한 워크트리에 탭을 만든다.
조사하느라 다른 저장소로 옮긴 뒤 미리보기를 열면, 사용자가 보고 있는 워크트리가 아닌 곳에 탭이 생긴다.
`orca tab list` 도 현재 워크트리의 탭만 보여주므로 그 탭은 목록에서도 사라진다.
사용자에게는 탭이 보이지 않는 것으로만 드러난다 (실측).

`--worktree active` 로는 막지 못한다. `active` 역시 작업 디렉토리를 따라간다 (실측).

사람이 볼 화면을 띄울 때는 `ORCA_WORKTREE` 로 워크트리를 고정한다.
값은 orca 의 셀렉터 표기를 그대로 쓴다.

```bash
ORCA_WORKTREE="path:$HOME/projects/MyRepo" "$B" open "file:///tmp/preview.html"
```

`open` 은 어느 워크트리에 열렸는지 표준 오류로 한 줄 알린다.
기존 탭을 다시 쓰기 전에는 `worktree` 로 대조한다.

## 새 백엔드 추가

`driver/backends/` 에 파일 하나를 더한다.
`base.ts` 의 `Backend` 를 상속하고 `index.ts` 의 `BACKENDS` 에 등록한다.

- 실패를 종료 코드로 알리지 않는 CLI 라면 출력에서 실패 표식을 찾아 `DriverError` 를 던진다.
  종료 코드로 알리는 CLI 라면 `run` 에 `checkExit: true` 를 준다.
- 조건 대기 명령이 없으면 `waitExpression` 으로 만든 폴링 표현식을 `eval` 에 넘긴다.
  그 백엔드에 대기 API 가 있으면 폴링으로 대신하지 말고 그것을 쓴다.
- `js` 의 반환값은 `shell.ts` 의 `jsValue` 를 거쳐 낸다. 백엔드마다 형식이 갈리면
  같은 표현식이 다른 바이트로 나온다.
