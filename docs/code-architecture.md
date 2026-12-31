# 코드 구조

새 파일을 어느 폴더에 둘지, 무엇을 import 할 수 있는지, 어떤 이름을 쓰고 무엇을 옮기면 안 되는지 적는 문서다.
파일이나 스크립트 하나의 역할, 옵션, 동작은 적지 않는다. 그 파일의 머리 주석과 `--help` 가 갖는다. 실행, 검사, 내보내기 방법은 [기여 안내](contributing.md)에 있다.
저장 형식은 [data-schema.md](data-schema.md) 가 맡는다.

## 디렉터리 배치

배치를 이렇게 나눈 이유는 [아래](#이렇게-나눈-이유)에 있다.

| 폴더 | 넣는 것 | 넣지 않는 것 |
| --- | --- | --- |
| `skills/<이름>/` | 설치 스킬 하나와 그 스킬만 쓰는 문서, 스크립트, 훅, 테스트 | 여러 스킬이 import 하는 코드 |
| `export-only-skills/<이름>/` | 팀 저장소에도 내보내는 원본 | 이 플러그인만 쓰는 스킬 |
| `extensions/<이름>/` | 스킬이 아닌 설치 확장 기능과 그 전용 훅, 명령, 테스트 | 스킬 절차 |
| `extensions/orca-work-board/` | Orca 오른쪽 패널의 입력과 초안, 작업 프로세스의 조회와 전송 진입점, 호스트 대역 검사 | 보드 판정과 저장소 경로 결정 |
| `agents/` | Claude Code 검토 에이전트의 본문 | 스킬 절차 |
| `modules/` | 여러 영역이 import 하는 코드. 팀 저장소로 내보내지 않는다 | 한 스킬만 쓰는 코드 |
| `modules/kit/` | 실행 코드가 함께 쓰는 작은 도우미의 원본 | 테스트에서만 쓰는 도우미 |
| `modules/testkit/` | 이 저장소의 테스트만 쓰는 도우미 | 실행 코드가 부르는 함수 |
| `modules/work-board/` | 보드 형식과 저장, 단계와 대기 사유, 담당 이력과 활동, PR 순서와 사용자 결정 판정 | 화면과 명령줄 처리 |
| `types/` | 확장 기능의 타입 검사에 쓰는 선언 | 실행 코드 |
| `scripts/` | 이 저장소를 관리하는 명령. 목적별 하위 폴더에 둔다 | 스킬이 실행 중에 부르는 코드 |
| `scripts/repo-checks/` | 저장소 전체 규칙을 지키는 검사와 그 테스트 | 스킬 하나의 동작 테스트 |
| `scripts/test-runner/` | 테스트를 고르고 나눠 돌리는 코드 | 테스트 대상의 검사 |
| `scripts/pr/` | PR 의 Claude 리뷰를 준비하고 게시하는 코드. 의존 설치 없이 돈다 | PR 을 머지하는 코드. orch 스킬에 둔다 |
| `scripts/release/` | 버전과 변경 이력 | 팀 저장소 내보내기 |
| `scripts/team-export/` | 팀 저장소 내보내기 | 플러그인 배포 |
| `scripts/docs/` | 문서의 그림을 만들고 문서가 적은 명령을 검사하는 코드 | 문서 본문 |
| `scripts/lib/` | 위 `scripts/` 폴더와 `githooks/` 가 함께 쓰는 코드 | 스킬도 쓰는 코드. `modules/` 에 둔다 |
| `githooks/` | 이 저장소의 git 훅 | Claude Code 훅. 소유한 스킬이나 확장의 `hooks/` 에 둔다 |
| `bin/` | PATH 에 올리는 orch 실행기 하나([이유](contributing.md#공용-도구)) | 다른 명령 |
| `.claude-plugin/`, `.codex-plugin/` | 하네스별 매니페스트 | 스킬 원본 |
| `.claude/` | 이 저장소에서만 쓰는 스킬과 오버레이 | 플러그인으로 설치할 스킬 |
| `upstream/` | 팀 저장소의 변경을 반영한 기록 | 코드 |
| `docs/` | 책임 문서, 결정 기록, 기능 문서 | 스킬 사용법. 스킬 README 에 둔다 |

### 새 파일을 둘 자리

위에서부터 처음 맞는 줄을 따른다.

1. 한 스킬이나 확장만 쓰면 그 폴더 안에 둔다. Claude Code 훅의 정의도 같다.
2. 저장소를 관리하는 일이면 `scripts/` 의 목적별 폴더에 둔다. 맨 위에는 `scripts/run-tests.ts` 만 둔다.
3. 둘 이상의 영역이 import 하면 `modules/` 에 둔다. 테스트에서만 쓰면 `modules/testkit/` 이다.
4. 스킬이 아닌 공용 도구는 그 도구를 소유한 스킬 안에 둔다. 다른 스킬은 그 도구를 명령으로 부른다.
5. 문서는 기능 하나의 것이면 `docs/features/<영역>/<기능>/`, [ADR 의 남길 조건](../skills/technical-design/references/adr-rules.md#남길-조건)을 모두 채우는 기술 선택이면 `docs/adr/` 에 둔다. 새 흐름 문서는 목차인 [flow.md](flow.md) 에도 한 줄을 더한다.

테스트는 대상 스크립트 옆이나 그 폴더의 `tests/` 에 둔다. orch 의 자리는 [orch 테스트 자리](contributing.md#orch-테스트-자리)를 따른다.

### 이렇게 나눈 이유

- **플러그인 소스는 저장소 루트다.** 스킬 사본이나 호환 링크를 따로 두면 원본과 설치 경로가 갈라진다. 그 대신 `scripts/`, `docs/` 같은 관리 파일도 설치 캐시에 복사된다.
- **이 저장소가 마켓플레이스와 플러그인을 함께 갖고 이름도 같다.** 다른 저장소의 마켓플레이스에 올리면 그 저장소의 매니페스트가 이 저장소의 배포를 갖게 된다. 플러그인 이름을 `fos` 로 줄이면 저장소, 마켓플레이스, 플러그인의 이름이 서로 달라진다.
- **설치 스킬과 관리 코드를 나눈다.** 루트에 스킬, 도구, 훅, 보드가 같은 층으로 쌓여 구조를 찾기 어려웠다.
- **내보내기 원본은 `skills/` 밖에 둔다.** 처음에는 스킬로 자동 로드되는 것을 피하려는 것이었다. `content-preview` 를 매니페스트에 등록한 뒤에도 내보내기 경로, 형제 참조(`../korean-check`), 개인 링크를 함께 고쳐야 해서 옮기지 않았다.
- **보드는 `extensions/` 에 둔다.** 스킬이 아닌 설치 확장 기능이다. 별도 플러그인으로 나누지 않는 이유는 [ADR-006](adr/006-work-board-in-plugin.md) 에 있다.
- **테스트 공용 도우미는 `modules/testkit/` 하나에 둔다**(사용자 결정 2026-11-05). `scripts/` 는 이름이 너무 넓고 tools 폴더는 없애기로 해 고르지 않았다. 팀 저장소로 내보내지 않으므로 내보내는 스킬의 테스트는 내장 모듈만 쓴다.
- **Claude Code 훅 정의는 소유한 스킬이나 확장 아래에 두고 매니페스트의 `hooks` 가 가리킨다.** `export-only-skills/korean-check` 는 스킬이 아니면서 훅을 갖는 예외다. 루트 `hooks/hooks.json` 은 기본 훅 정의로 읽히고 git 훅과 섞인다. 저장소마다 `.claude/settings.json` 에 넣으면 복사를 빠뜨린 저장소에서 막히지 않는다.
- **훅은 대상이 아닌 명령과 읽지 못한 입력을 출력 없이 통과시킨다.** 플러그인을 켠 모든 세션의 Bash 호출마다 돌기 때문이다.

### 기능 문서의 영역

기능 문서는 `docs/features/<영역>/<기능>/` 에 둔다. 두 영역에 걸치면 그 기능이 바꾸는 동작이 속한 쪽에 두고, 새 영역은 사용자와 정한다.

영역 이름과 그 영역이 담는 것은 [기능 영역 목록](feature-areas.json)이 원본이다. 이 문서와 plan 오버레이에 이름을 다시 적지 않는다.

## 저장소 실행 규칙

저장소의 스크립트, 검사기, git 훅, 테스트가 따르는 규칙이다. 스크립트를 쓰는 법은 [스크립트를 쓸 때](contributing.md#스크립트를-쓸-때)에 있다.

- **언어**: TypeScript 를 Node 의 타입 제거로 바로 실행한다. Python, 셸 파일은 두지 않는다([ADR-025](adr/025-script-runtime-typescript.md)). 최소 Node 버전, 허용한 JS 진입과 옮기지 못한 파일은 [정책 파일](../scripts/repo-checks/runtime-policy.json)이 갖고 [실행 정책 검사](../scripts/repo-checks/runtime-policy.spec.ts)가 막는다.
- **의존**: npm 의존은 루트 `package.json` 에 정확한 버전으로 둔다. 패키지 import 는 정책 파일의 `bare_imports` 에 적은 짝에서만 쓴다([ADR-030](adr/030-plugin-npm-dependencies.md)).

## 의존 방향

### import 범위

- **혼자 놓이는 폴더**: 팀 저장소로 내보내는 스킬(`SHARED_SKILLS`)과 `skills/machine-cleanup/scripts/` 는 자기 폴더, Node 내장 모듈, `bare_imports` 의 의존만 import 한다. 받는 쪽에는 폴더 밖의 파일이 없다. 공통 코드는 `scripts/kit/` 의 복사본을 쓴다.
- **그 밖의 스킬**: 자기 폴더와 `modules/` 만 import 한다. kit 복사본을 두지 않는다.
- **orch 와 보드 확장**: 서로 import 하고 `modules/` 도 쓴다. `modules/work-board/` 도 두 곳의 코드를 import 한다. 보드 파일을 쓰는 일은 `modules/work-board/` 의 저장소 함수로만 한다([ADR-044](adr/044-board-store-transaction.md)).
- **`modules/kit/`**: 자기 폴더와 Node 내장 모듈만 import 한다. 복사본이 혼자 놓이는 폴더에서도 돌아야 한다.
- **다른 스킬의 기능**: import 하지 않고 자식 프로세스로 부른다. orch 는 함께 설치되는 다른 스킬의 함수를 import 하기도 한다.
- **`scripts/`, `githooks/`**: `modules/` 와 스킬의 코드를 import 할 수 있다. 반대로 스킬, 확장, `modules/` 의 실행 코드는 `scripts/` 를 import 하지 않는다.

혼자 놓이는 폴더와 orch 밖의 스킬은 [내보내는 폴더의 import 검사](../scripts/team-export/exported-imports.spec.ts)가 막는다. orch 가 보드 파일을 쓰는 길은 [보드 저장소 경계 검사](../skills/orch/tests/structure/board-store-boundary.spec.ts)가 막는다.
그 밖의 줄은 막는 검사가 없으므로 리뷰에서 본다.

### 경로 참조

- 스킬 문서에서 자기 파일과 다른 스킬의 파일은 `$SKILL_DIR` 기준으로 적는다. 스킬 폴더는 설치 캐시에서도 서로 형제다.
- 훅 설정 파일은 `${CLAUDE_PLUGIN_ROOT}` 로 훅을 찾는다.
- 저장소 밖의 파일이 스킬 안을 가리키면 로컬 체크아웃 경로를 쓴다. 설치 캐시의 경로에는 버전이 들어 있어 갱신마다 바뀐다.

## orch 코어와 핸들러

일반 기능은 orch 코어에, 한 저장소에만 맞는 값과 일은 그 저장소의 `.orch/` 설정과 핸들러에 둔다([ADR-009](adr/009-orch-event-handlers.md)).
한 저장소의 명령 이름, CI job 이름, 배포 스크립트는 공용 스킬에 두지 않는다. 예시가 필요하면 `example.com` 과 일반 이름으로 쓴다.

### 배치

orch 스크립트의 구조다. 경로는 `skills/orch/` 기준이다.

| 폴더 | 넣는 것 | 넣지 않는 것 |
| --- | --- | --- |
| `scripts/<명령 묶음>/` | 사용자 명령 | 여러 묶음이 쓰는 함수. `scripts/lib/` 에 둔다 |
| `scripts/loop/` | 상주 루프의 진입, 생명 주기와 틱 단계 | 다른 명령도 쓰는 판정 |
| `scripts/core/` | 입력값으로 결과를 정하는 순수 로직 | 파일, 프로세스, 환경 변수, 현재 시각을 읽는 코드 |
| `scripts/lib/` | 외부 상태를 읽고 쓰는 공용 코드 | 값만으로 정하는 판정. `scripts/core/` 에 둔다 |
| `bin/` | 번들의 진입점과 PATH 에 복사할 래퍼의 원본 | 명령의 동작 |
| `hooks/` | Claude Code 와 Codex 실행 훅 | git 훅 |
| `githooks/` | worker 워크트리에 거는 git 훅 | 이 저장소의 git 훅 |
| `fragments/` | 여러 저장소의 문서에 똑같이 넣는 문단의 원본 | 저장소마다 다른 값 |
| `templates/` | 저장소가 복사하거나 worker 가 읽는 양식 | 명령 사용법. `scripts/lib/help/` 에 둔다 |
| `tests/` | 대상 스크립트가 하나가 아닌 검사, 도우미, 고정 입력 | 스크립트 하나의 테스트. 그 스크립트 옆에 둔다 |

`scripts/lib/` 는 한 가지 일을 고칠 때 볼 파일이 한 폴더에 모이게 목적별로 나눈다. 맨 위에는 모든 명령 묶음이 쓰는 실행 기반만 둔다.

| `scripts/lib/` 의 폴더 | 넣는 것 |
| --- | --- |
| `accounts/` | 계정, 사용 한도, 모델 |
| `advance/` | 보드 단계의 자동 진행 |
| `approval-cmd/` | 승인 명령을 감싸는 진입 |
| `board/` | 보드 파일과 항목, 승인, 업무 도구 연결 |
| `board-queries/` | 보드 확장과 웹이 공유하는 담당자와 질문 조회. 창 전용 명령은 이곳에서 요청과 답변, 시안 검사를 호출한다. 웹은 조회만 한다 |
| `cleanup/` | 정리 대상 판정 |
| `cloud/` | 클라우드 세션의 시작과 추적 |
| `coordinator/` | 메인 코디네이터와 Run, 알림, 질문, 이벤트 핸들러 |
| `distribution/` | 인스턴스 사이 분배와 인계 |
| `github/` | GitHub 호출 |
| `guard/` | 핸들러가 부르는 명령의 가드 |
| `help/` | 명령의 도움말과 이어서 할 일 안내 |
| `launch/` | worker 띄우기 준비와 띄운 기록 |
| `layout/` | 상태 폴더의 자리를 옮기기 전 확인 |
| `machine/` | 이 머신의 설정과 여유 |
| `multi-mac/` | 여러 맥 사이의 경계 판정 |
| `pr/` | PR 상태 판정과 번호 예약, 브랜치 쓰기 중개와 미결 기록 |
| `queue/` | 머지 큐의 실행 기록과 최신화 |
| `records/` | 지식, 공부, 개선 후보처럼 쌓아 두는 기록 |
| `review/` | 리뷰 요청과 리뷰 worker |
| `setup/` | 초기 설정 |
| `spec/` | 지시서 읽기와 검사 |
| `usage/` | 토큰과 라우팅 관측 기록 |
| `verification/` | 독립 검증의 기록과 등록 |
| `worker/` | 떠 있는 worker 의 상태 판정 |

### orch 의 import 방향

- 명령은 `scripts/lib/` 와 `scripts/core/` 를 import 한다. 다른 명령의 기능은 그 파일이 내보낸 함수나 자식 프로세스로 쓴다.
- `scripts/core/` 는 core 안의 파일과 검사가 허용한 순수 모듈만 import 한다([ADR-028](adr/028-orch-core-layer.md)).
- `scripts/lib/` 맨 위는 하위 폴더를 import 하지 않는다. `github/` 는 다른 하위 폴더를 import 하지 않는다. 나머지 하위 폴더끼리는 import 해도 된다.
- GitHub 는 `github/` 의 포트(`github()`)와 포트 밖 호출(`outside()`)로만 부른다([ADR-046](adr/046-github-port-boundary.md)).
- 파일 사이의 import 는 순환하지 않는다.

첫 줄은 막는 검사가 없다. GitHub 호출은 [포트 검사](../skills/orch/tests/structure/github-port-static.spec.ts)가, 나머지와 `scripts/lib/` 맨 위에 둘 파일은 [경계 검사](../skills/orch/tests/structure/core-boundary.spec.ts)가 막는다. 예외는 각 검사가 이유와 함께 갖는다.

## 이름 규칙

- node 테스트는 `*.spec.ts` 다. `*.test.ts` 는 `claude plugin test .` 가 고르므로 `claude-code/testing` 을 쓰는 확장 테스트에만 쓴다.
- 스킬 폴더 이름이 곧 호출 이름이다. 바꾸면 매니페스트와 [내보내기 목록](contributing.md#스킬을-더할-때)도 함께 고친다.
- `scripts/lib/` 의 폴더 이름이 명령 묶음 폴더와 같으면 문서에서 `lib/` 를 붙여 가리킨다.

### 옮기면 안 되는 자리

아래는 다른 버전의 코드, 설정 파일, 저장소 밖의 링크가 경로로 찾으므로 옮기지 않는다.

- `skills/orch/scripts/`: 실행기가 설치된 번들을 고를 때 이 폴더가 있는지 본다.
- `skills/orch/scripts/lib/commands.ts`, `skills/orch/scripts/lib/install-record.ts`, `skills/orch/scripts/lib/config-reference-stamp.ts`: 다른 버전의 실행기와 진입점이 찾는다.
- `skills/orch/bin/orch.ts`: 실행기 `bin/orch` 와 그 사본이 설치된 번들에서 찾는다.
- `skills/orch/scripts/lib/` 의 `approval-cmd/`, `guard/`, `multi-mac/`: 훅과 실행 정책 파일이 폴더 경로로 쓴다.
- `skills/orch/scripts/lib/board-queries/`: 보드 확장이 폴더 경로로 쓴다.
- `skills/browser/browser-driver/`, `export-only-skills/korean-check/scripts/`, `export-only-skills/korean-check/references/korean-core.md`: 개인이 `~/.claude/` 에 건 링크가 체크아웃의 이 경로를 가리킨다.
- `docs/code-architecture.md`: `docs-audit` 스킬이 이 이름으로 찾는다.

<!-- 문서 양식: code-architecture -->
