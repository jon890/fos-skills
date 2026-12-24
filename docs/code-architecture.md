# 코드 구조

이 저장소의 스킬은 Claude Code 플러그인 `fos-skills` 로 설치한다([README 「설치와 갱신」](../README.md#설치와-갱신)).
이 문서는 플러그인 배포의 구조와 orch 의 코어와 핸들러 경계를 소유한다.
기능 개발은 orch 의 기능 루프(`orch spec --help`)가 연결하고 문서 소유권은 [기능 문서 계약](../skills/spec/references/feature-docs.md)이 소유한다. 스킬 각각의 절차는 그 스킬의 `SKILL.md` 가 소유한다.

## 범위

| 구분 | 대상 |
| --- | --- |
| 플러그인에 담는다 | `.claude-plugin/plugin.json` 의 `skills` 배열에 등록한 스킬 |
| 팀에도 내보내는 원본 | `export-only-skills/` 의 `content-preview` 는 스킬로 등록한다. `korean-check` 는 검사기 폴더이며 스킬로 등록하지 않는다([ADR-052](adr/052-korean-check-folder-without-skill.md)) |
| 플러그인과 함께 복사되지만 스킬이 아니다 | `modules/`, `types/`, `scripts/`, `githooks/`, `docs/` |
| 플러그인이 싣는 훅 | `skills/orch/hooks/hooks.json` 의 orch 훅과 `export-only-skills/korean-check/hooks/hooks.json` 의 PostToolUse 편집 훅(`korean-style-check.ts --hook`). `plugin.json` 의 `hooks` 배열이 가리킨다([ADR-005](adr/005-plugin-hooks-under-skill.md)) |
| 플러그인에 등록하는 검토 에이전트 | 플러그인 루트 `agents/` 의 Markdown. `.claude-plugin/plugin.json` 의 `agents` 배열이 가리킨다. Codex 매니페스트에는 두지 않는다 |
| 플러그인이 싣는 mod | `extensions/work-board/hooks/hooks.json` 의 hooks 모듈. 작업 현황 창 `/board` 를 그린다. `hooks` 배열이 가리킨다([ADR-006](adr/006-work-board-in-plugin.md)) |
| Codex 가 싣는 것 | `.codex-plugin/plugin.json` 에 스킬과 완료 보고 검사 훅을 등록한다. mod 는 Claude Code 에서 읽는다([ADR-007](adr/007-codex-manifest-without-hooks.md)) |
| 플러그인이 설치하지 않는다 | `~/.claude/rules/` 의 규칙 파일, `~/.claude/scripts/` 의 링크 |

플러그인은 통째로 설치된다. 스킬을 골라 설치하는 방법은 두지 않는다.

## 디렉터리 배치

| 경로 | 책임 |
| --- | --- |
| `.claude-plugin/`, `.codex-plugin/` | 저장소 루트를 배포하는 하네스별 매니페스트 |
| `agents/` | Claude Code 검토 에이전트. 도구 제한과 목표, 판정, 회신 형식을 파일 본문에 둔다. 타입이 없으면 머리말을 뺀 본문을 일반 하위 에이전트에 넘긴다 |
| `skills/<이름>/` | 설치 스킬과 그 스킬의 references, templates, scripts, hooks, tests |
| `export-only-skills/<이름>/` | 팀 내보내기 원본. 플러그인 스킬로도 등록한다 |
| `extensions/work-board/` | 보드 확장 기능과 그 전용 훅, 명령, 테스트 |
| `types/` | 확장 기능이 타입 검사에 쓰는 선언 |
| `modules/` | 여러 영역의 테스트와 코드가 함께 쓰는 공용 모듈. 스킬이 아니다. 팀 저장소로 내보내지 않는다 |
| `modules/kit/` | 옛 Python 명령과 같은 글자를 내는 실행용 helper(argparse 꼴 옵션 펼치기, `str.splitlines` 같은 Python 꼴)와 진입 파일이 함께 쓰는 코드(직접 실행됐는지 확인하는 `is-main.ts`, 출력과 자식 실행을 맡는 `io.ts`, 임시 파일에 쓰고 이름을 바꾸는 `atomic-write.ts`, 마크다운 코드 블록을 가르는 `code-fence.ts`, 옵션과 위치 인자를 argparse 처럼 읽는 `cli.ts`). 바로 import 하는 곳과 복사본을 두는 곳은 아래 "저장소 실행 규칙" 절의 import 범위가 정한다(설계 [`features/repo/node-runtime/design.md`](features/repo/node-runtime/design.md) "공통 꼴 모듈 kit") |
| `modules/work-board/` | orch 와 work-board 가 사용하는 보드 항목의 형식, 줄 지문, 기본 파일 위치, 보드 저장소(`store.ts`)와 보드 동작(`ops.ts`) |
| `modules/file-lock.ts` | 보드와 orch 상태 파일에서 함께 쓰는 파일 잠금 |
| `modules/testkit/` | 테스트용 helper. 이 저장소의 테스트만 쓴다 |
| `scripts/` | 이 저장소의 설치, 검사, 내보내기, 버전 관리. 맨 위에는 `run-tests.ts` 만 두고, 나머지는 목적별 폴더(`test-runner/`, `release/`, `team-export/`, `repo-checks/`, `docs/`, `lib/`)에 둔다 |
| `githooks/` | Git pre-commit, commit-msg 와 post-commit. 확장자 없는 node 진입이 같은 이름의 `.ts` 본체를 부른다. 훅을 거는 `install.ts` 도 여기 있다. Claude 훅이 아님 |
| `docs/` | 이 저장소의 책임 문서와 결정 이력. 새 흐름은 `docs/features/<영역>/<기능>/flow.md` 에 쓰고 목차인 [`flow.md`](flow.md) 에 한 줄을 더한다 |

배치의 결정은 [ADR-021](adr/021-skill-directory-layout.md)이 소유한다. 스킬별 자산은 소유 스킬과 함께 이동한다.
`skills/` 자동 탐색에 내보내기 전용 원본이 섞이지 않게 별도 루트로 둔다. 두 매니페스트의 설치 스킬 목록은 계속 일치시킨다.
`modules/` 는 옛 test-speed 스펙의 DECISION7 이 정했다. 지금 [test-speed 스펙](features/repo/test-speed/spec.md)이 그 스펙을 덮어써서, 그 결정은 커밋 6c5a85d2 바로 앞 버전(`git show 6c5a85d2^:docs/features/test-speed/spec.md`)에 있다.

### 기능 문서의 영역

기능 문서는 `docs/features/<영역>/<기능>/` 에 둔다. 두 영역에 걸치면 그 기능이 바꾸는 동작이 속한 쪽에 두고, 새 영역은 사용자와 정한다.

| 영역 | 담는 것 |
| --- | --- |
| `board` | 보드 화면과 명령, 공부 패널 |
| `routing` | worker 모델 선택과 사용 한도 |
| `merge` | 리뷰, 머지 전 검사, 머지 큐, 배포 뒤 확인 |
| `knowledge` | 지식 후보와 스킬 피드백 |
| `orch` | 루프, 코디네이터, 설정, 여러 맥처럼 위 네 영역에 들지 않는 orch 동작 |
| `repo` | 플러그인 설치와 버전, 테스트, orch 가 아닌 스킬 |

## 매니페스트

마켓플레이스 이름과 플러그인 소스는 [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) 에서 확인한다. 같은 저장소에서 플러그인을 설치하므로 `source` 는 저장소 루트인 `./` 다.

등록한 스킬의 정확한 목록은 `.claude-plugin/plugin.json` 과 `.codex-plugin/plugin.json` 이 소유한다.
검토 에이전트 목록은 Claude 매니페스트의 `agents` 배열이 소유한다. Codex 매니페스트에는 에이전트 배열을 두지 않는다.
이 문서에 배열 사본을 두지 않는다. 두 매니페스트의 일치는 `scripts/repo-checks/plugin-manifest.spec.ts` 가 확인한다.

`skills` 배열과 `agents` 배열은 이름순으로 둔다. 스킬이나 에이전트를 더하거나 이름을 바꾸면 해당 배열을 함께 고친다.
`export-only-skills/content-preview` 도 배열에 등록한다. `export-only-skills/korean-check` 는 `SKILL.md` 가 없어 등록하지 않는다([ADR-052](adr/052-korean-check-folder-without-skill.md)).
`version` 은 main 머지마다 workflow 가 올린다. 버전 등급의 근거는 [ADR-038](adr/038-pre-release-versions.md) 에 있다.

## 모듈 책임

| 경로 | 책임 | 읽거나 부르는 쪽 |
| --- | --- | --- |
| `.claude-plugin/marketplace.json` | 마켓플레이스 이름과 플러그인 소스 | `claude plugin marketplace add` |
| `.claude-plugin/plugin.json` | 플러그인 이름, version, 담을 스킬과 검토 에이전트의 경로 | `claude plugin install`, 세션 시작 |
| `scripts/release/bump-plugin-version.ts` | main 트리의 변경 이력 조각을 적용해 스킬 버전을 올리고, push 범위의 스킬 CHANGELOG 와 조각으로 플러그인 version 과 `.claude-plugin/CHANGELOG.md` 를 올린다 | `.github/workflows/plugin-version.yml` |
| `scripts/release/skill_changes.ts` | 변경 이력 조각(`<스킬>/changes/<슬러그>.<등급>.md`)의 형식 검사, 머지 순서 정렬, 스킬 버전과 CHANGELOG 절 적용 | `scripts/release/check-skill-docs.ts`, `scripts/release/bump-plugin-version.ts` |
| `skills/orch/hooks/` | Claude Code 실행 훅. `hooks.json` 이 `<이름>.ts` 를 PATH 의 node 로 부르고, Codex 용 등록은 `codex-hooks.json` 이 맡는다. Bash 호출 전에는 진입점 `bash-gate.ts` 하나만 뜨고, `lib/bash-rules.ts` 의 목록에서 그 명령에 걸릴 수 있는 규칙만 골라 돌린다. 무엇을 거부하는지와 판정은 각 파일 머리 주석이 소유한다 | 세션 시작, 압축 직전, 사용자 입력, Bash 호출 전, 워크트리를 만들 때, 응답이 끝날 때, 스펙 확인을 묻는 AskUserQuestion 앞 |
| `skills/orch/githooks/dispatch.mjs` | worker 워크트리에 거는 git 훅 본체. `scripts/lib/launch/commit-check.ts` 가 워크트리의 git 관리 폴더에 복사해 건다. 동작과 종료 코드는 머리 주석이 소유한다. Claude 훅이 아니다([ADR-036](adr/036-worker-commit-korean-check.md)) | worker 워크트리의 git |
| `<스킬>/SKILL.md` | 그 스킬의 절차. 자기 스크립트를 `$SKILL_DIR` 로 부른다 | Claude |
| `extensions/work-board/bin/board.ts` | 보드 편집 명령. orch 명령은 이 파일을 띄우지 않고 `modules/work-board/` 의 보드 저장소 함수를 부른다 | 코디네이터, 사람 |
| `skills/plan/scripts/adr-docs.ts` | 문서 링크와 ADR 검사, ADR 색인 생성. 검사 항목, 옵션, 출력 줄, 종료 코드는 머리 주석이 소유한다 | spec, technical-design, pr-review, docs-audit 의 검사 단계, `skills/plan/tests/adr-docs.spec.ts` |
| `skills/plan/scripts/{verify_task,check_feature,run_doc_checks,overlay_paths,plan_number,pr_size}.ts` | 계획서 검사, 스펙, 설계 형식 검사, 레포 설정의 문서 검사 명령 실행, 하위 프로젝트 판정과 오버레이 탐색 순서, plan 번호 계산, PR 크기 계산. 옵션, 출력 줄, 종료 코드는 각 머리 주석이 소유한다 | plan, spec, technical-design, implementation, docs-audit, docs-consolidate, pr-review 의 단계, `skills/plan/tests/` |
| `skills/browser/browser-driver/` | 브라우저 백엔드 중립 계층. 팀 저장소에는 `browser` 스킬과 함께 실린다. 명령 목록은 `help` 가, 백엔드 규칙은 그 폴더의 `README.md` 가 소유한다 | `skills/browser/SKILL.md`, `export-only-skills/content-preview/scripts/show-preview.ts`, `skills/presentation/scripts/check-deck.ts` |
| `scripts/run-tests.ts` | 저장소의 검증 명령. 사용법과 종료 코드는 머리 주석이 소유한다 | 사람, worker, CI |
| `scripts/repo-checks/runtime-policy.ts` | 남은 Python, 셸 파일과 허용 진입을 정책 파일과 대조한다. 출력 줄과 종료 코드는 머리 주석이 소유한다 | `scripts/repo-checks/runtime-policy.spec.ts`, CI, worker |
| `scripts/repo-checks/runtime-policy.json` | TypeScript 이행 상태의 원본 | `scripts/repo-checks/runtime-policy.ts` |
| `scripts/repo-checks/public-names.ts` | 예시가 아닌 메일 주소, 토큰 모양, 실제 홈 폴더 경로를 형식으로 찾는다. 허용 기준과 종료 코드는 머리 주석이 소유한다 | `scripts/repo-checks/public-names.spec.ts`, CI, worker |
| `scripts/repo-checks/plugin-manifest.spec.ts` | 스킬 원본 디렉터리와 `skills` 배열이 일치하는지, `version` 이 X.Y.Z 이고 마켓플레이스와 Codex 매니페스트에는 없는지 확인한다 | 사람, 구현 검증 |
| `scripts/repo-checks/test-plugin-install.ts` | 격리된 `CLAUDE_CONFIG_DIR` 에 설치해 스킬 인식과 캐시 안의 경로 참조를 확인한다 | 사람, 구현 검증 |
| `scripts/team-export/export-to-team.ts` | 공용 스킬을 팀 저장소로 내보낸다. 검토 에이전트 본문은 그 에이전트를 부르는 스킬의 `references/review-agents/<이름>.md` 로 함께 넣는다. 플러그인 설치는 저장소 루트 `agents/` 를 읽고, 팀 사본은 스킬 안의 사본을 읽는다. 플러그인 배포와 무관하게 그대로 동작한다. 인자는 스크립트 머리 주석이 소유한다 | 사람, `githooks/post-commit` |
| `scripts/team-export/export-lists.ts` | `export-to-team.ts` 의 내보내는 목록을 그 파일의 글에서 읽는다 | `githooks/post-commit.ts`, `scripts/team-export/exported-imports.spec.ts` |

## 스킬 사이의 경로 참조

설치하면 저장소 루트가 `~/.claude/plugins/cache/fos-skills/fos-skills/<version>/` 로 복사된다.
스킬 디렉터리는 캐시 안에서도 서로 형제다. 공용 도구도 소유 스킬 폴더 안에 있어 같은 루트 아래에서 풀린다.

| 참조 | 플러그인 설치에서의 동작 |
| --- | --- |
| 스킬 본문의 `$SKILL_DIR` | 스킬을 로드할 때 붙는 `Base directory for this skill` 줄의 값이다. 캐시 안의 스킬 디렉터리를 가리킨다 |
| 스킬 문서의 `../export-only-skills/korean-check` 같은 형제 경로 | 캐시 안에서 그대로 풀린다 |
| `implementation`, `pr-review`, `spec`, `technical-design`, `docs-audit` 의 `$PLAN_SKILL_DIR` | 자기 번들의 형제 디렉터리 `plan` 이다. 값은 `$SKILL_DIR/../plan` 이다 |
| `skills/orch/scripts/lib/launch/commit-check.ts` 가 복사하는 `korean-check` | 자기 번들의 형제 폴더 `export-only-skills/korean-check` 의 `scripts/` 와 `references/` 다. import 하지 않고 worker 워크트리의 훅 폴더에 복사한다. 캐시에서도 같은 상대 경로다 |
| `export-only-skills/content-preview/scripts/style-check.ts` 가 `korean-check` 를 찾는 순서 | `KOREAN_CHECK` 환경 변수, 형제 디렉터리, `~/.claude/skills/korean-check` 순이다. 캐시에서는 형제 디렉터리에서 찾는다 |
| `export-only-skills/content-preview/scripts/show-preview.ts` 가 드라이버를 찾는 순서 | `BROWSER_DRIVER_PATH`, 위로 올라가며 찾은 `skills/browser/browser-driver/` 또는 기존 팀 사본의 `tools/browser-driver/`, `~/.claude/scripts/browser-driver` 순이다. 캐시에서는 루트의 `skills/browser/browser-driver/` 에서 찾는다 |
| `skills/browser/SKILL.md` 가 드라이버를 찾는 순서 | `BROWSER_DRIVER_PATH`, 플러그인 루트 `bin` 폴더의 `browser-driver`(팀 저장소 사본에만 있다), `$SKILL_DIR/browser-driver/`, `~/.claude/scripts/browser-driver` 순이다. 드라이버가 스킬 폴더 안에 있어 캐시에서도 같은 상대 경로다 |
| `skills/harness-cleanup/scripts/check_references.ts` 의 설치된 스킬 이름 수집 | `~/.claude/plugins` 아래에서 `SKILL.md` 를 가진 디렉터리 이름을 모은다. 스킬이 `skills/` 아래에 있지 않아도 찾는다 |

루트 `bin/` 에는 orch 실행기 `orch` 하나만 둔다. 설치 기록에서 번들을 골라 `skills/orch/bin/orch.ts` 에 넘기기만 한다. 번들 고르기의 원본은 `skills/orch/scripts/lib/install-record.ts` 이고, 실행기 머리 주석이 그 사본임을 적는다. `browser-driver` 명령은 팀 저장소의 플러그인이 PATH 에 추가한다. docker 래퍼의 원본은 루트가 아니라 `skills/orch/bin/docker-label` 에 두고 `orch doctor install-cli` 가 `~/.local/bin/docker` 로 복사한다. 근거는 [ADR-004](adr/004-no-plugin-bin.md) 와 [자원 회수 설계](features/orch/resource-reclaim/design.md) 가 소유한다.

스킬 문서에서 다른 스킬의 경로를 구할 때는 `$SKILL_DIR` 을 쓴다.
훅 설정 파일인 `hooks.json` 에서는 `${CLAUDE_PLUGIN_ROOT}` 로 훅 경로를 찾는다.

## 저장소 밖에서 이 저장소를 가리키는 경로

캐시 경로에는 version 이 들어 있어 갱신할 때마다 바뀐다.
저장소 밖의 파일이 스킬 안의 파일을 가리켜야 하면 **로컬 체크아웃 경로**를 쓴다.

| 저장소 밖의 것 | 가리키는 곳 | 플러그인으로 옮긴 뒤 |
| --- | --- | --- |
| `~/.claude/scripts/korean-style-check.py`, `check-readability.py` 링크 | korean-check 3.0.0 에서 옛 이름 진입을 지웠다. 루트 `package.json` 의 `"type": "module"` 아래에서 확장자 `.py` 는 실행되지 않는다. 새 링크는 `.ts` 이름이다(`export-only-skills/korean-check/scripts/*.ts`) | 링크와 훅 설정을 `.ts` 이름으로 바꾼다 |
| `~/.claude/scripts/browser-driver` 링크 | 새로 거는 링크는 체크아웃의 `skills/browser/browser-driver/browser_driver.ts` 이다. 옛 `tools/browser-driver/browser_driver.py` 진입은 browser 3.0.0 에서 지웠다 | 옛 링크는 `install` 로 다시 건다 |
| `~/.claude/rules/korean-core.md` 링크 | 체크아웃의 `export-only-skills/korean-check/references/korean-core.md` | 그대로 둔다. 모든 세션이 읽으므로 핵심만 둔다. 금지어 표는 검사기가 읽는다 |
| `~/.claude/settings.json` 의 `PostToolUse` 훅 | `~/.claude/scripts/` 의 링크 | 플러그인이 같은 편집 훅을 걸므로 지운다. 두면 같은 알림이 두 번 온다 |

링크가 체크아웃을 가리키므로 훅과 규칙은 체크아웃의 현재 내용을 읽는다.
설치된 스킬은 main 에 push 한 내용을 읽는다. push 하기 전에는 두 내용이 다를 수 있다.

## 이름과 겹침

플러그인 스킬은 `fos-skills:plan` 처럼 불린다.
`~/.claude/skills/plan` 같은 같은 이름의 링크와 함께 두면 둘 다 목록에 뜨고 어느 쪽도 다른 쪽을 가리지 않는다.

이 플러그인은 `content-preview` 의 원본을 `skills` 배열에 등록한다([ADR-052](adr/052-korean-check-folder-without-skill.md)). 팀 플러그인도 설치하면 이 스킬과 `browser` 가 접두사만 다르게 두 번 보인다.

- 사본은 `scripts/team-export/export-to-team.ts` 가 원본과 같은 내용으로 유지한다.
- 팀 양식 스킬은 자기 플러그인 안의 사본을 상대 경로로 읽는다. 이 플러그인의 유무와 무관하다.
- 팀 플러그인은 이 플러그인에 기대지 않는다. 두 플러그인을 함께 켜는 사람은 두 저장소를 모두 쓰는 한 명이다.

## 팀 저장소 내보내기

내보내기는 `skills/<이름>` 또는 `export-only-skills/<이름>` 원본을 팀의 `skills/<이름>`에 복사한다.
`githooks/post-commit`은 두 원본 루트의 변경에서 스킬 이름을 읽는다. 옛 커밋의 루트 배치도 내보낼 수 있다. 상대 참조는 팀 배치에 맞춰 바꾼다.
팀 저장소의 `skills/<이름>` 이 상대 링크면 내보내기는 링크가 가리키는 본체를 읽고 쓴다.
`browser` 는 `browser-driver` 를 포함한 스킬 폴더 전체를 팀의 `skills/browser` 로 내보낸다.
팀 저장소에서 이 링크는 팀 플러그인의 `skills/browser/` 를 가리킨다. 링크가 아직 없으면 읽기 전용 검사는 빠진 파일을 "없음" 으로 표시한다.

`.claude-plugin/` 은 내보내는 대상이 아니다. 스킬 디렉터리 밖에 있어 내보내기가 읽지 않는다.

## 검증

| 명령 | 확인하는 것 |
| --- | --- |
| `node scripts/run-tests.ts` | 저장소의 모든 node 테스트와 tsc |
| `node scripts/repo-checks/runtime-policy.ts --pending` | 허용 목록 밖의 새 Python, 셸 파일과 JS 진입이 없다. 영역마다 남은 파일 수를 낸다 |
| `node scripts/run-tests.ts scripts/repo-checks scripts/team-export` | 스킬 원본 디렉터리와 두 매니페스트의 `skills` 배열이 일치한다. `version` 은 `.claude-plugin/plugin.json` 에 있고 플러그인 CHANGELOG 의 첫 버전과 같다. 마켓플레이스의 소스가 `./` 다. `export-to-team.spec.ts` 가 `export-to-team.ts` 의 인자 처리와 `--source-ref` 를 임시 저장소로 확인한다 |
| `node scripts/repo-checks/test-plugin-install.ts` | 격리된 설정 폴더에서 `.claude-plugin/plugin.json` 의 `skills` 에 등록한 스킬이 모두 인식된다. 캐시에 원본이 남고 형제 참조와 도구 탐색이 된다 |

설치 테스트는 `claude plugin validate . --json` 이 오류와 경고 없이 통과하는지 확인한다.

## 한국어 편집 훅

플러그인은 `export-only-skills/korean-check/hooks/hooks.json` 으로 `korean-style-check.ts --hook` 을 `PostToolUse` 에 건다. 설치만으로 `.md` 편집 직후 한국어 검사가 켜진다.
배치는 [ADR-005](adr/005-plugin-hooks-under-skill.md) 를 따른다. 훅은 편집을 막지 않고 바꾼 줄의 발견만 알린다. 알리는 범위는 `korean-style-check.ts` 의 머리 주석이 갖는다.

## 저장소 실행 규칙

저장소의 스크립트, 검사기, git 훅, 테스트가 따르는 규칙이다. 고른 이유는 [ADR-025](adr/025-script-runtime-typescript.md) 가 소유한다.

| 항목 | 규칙 |
| --- | --- |
| Node 버전 | 24 이상. 고른 이유는 [ADR-011](adr/011-node-24-minimum.md) 이 소유한다. 값의 원본은 `scripts/repo-checks/runtime-policy.json` 의 `min_node` 이고, 진입이 줄 머리에 적은 `const MIN_NODE = [a, b]` 를 저장소 검사가 그 값과 대조한다 |
| 언어 | TypeScript. Python, 셸 파일을 두지 않는다. JS 는 `scripts/repo-checks/runtime-policy.json` 의 `entry_js` 와 `legacy` 에 적은 진입만 둔다. TypeScript 로 옮기지 못한 파일과 그 이유는 같은 파일의 `pending` 이 갖는다 |
| 문법 | 타입 제거가 지우는 문법만 쓴다. `enum`, `namespace`, 생성자 매개변수 속성을 쓰지 않는다. 상대 import 에 `.ts` 를 적고, 타입만 가져오면 `import type` 이다 |
| 의존 | 의존은 루트 `package.json` 에 정확한 버전으로 두고 `package-lock.json` 을 커밋한다. `node_modules` 는 커밋하지 않는다. 사용자 머신은 Claude Code 가 설치하고 체크아웃, 워크트리, CI 는 `npm ci` 로 설치한다. bare import 는 `scripts/repo-checks/runtime-policy.json` 의 `bare_imports` 짝에서만 쓴다([ADR-030](adr/030-plugin-npm-dependencies.md)) |
| import 범위 | 팀 저장소로 내보내는 스킬(`export-to-team.ts` 의 `SHARED_SKILLS`)과 홈서버로 보내는 `machine-cleanup` 은 자기 폴더, Node 내장 모듈, `bare_imports` 에 적은 의존만 import 한다. 받는 쪽에 폴더 밖의 파일이 없다. 공통 코드는 `scripts/kit/` 복사본을 쓴다. 그 밖의 플러그인 스킬은 `modules/` 도 바로 import 하고 복사본을 두지 않는다. `scripts/team-export/exported-imports.spec.ts` 가 막는다 |
| 호출 꼴 | 문서는 `node "$SKILL_DIR/scripts/<이름>.ts"` 로 부른다 |
| 테스트 | `node:test` 의 `*.spec.ts` 를 대상 스크립트 바로 옆(`scripts/release/bump-plugin-version.spec.ts`)이나 `tests/` 아래 둔다. 루트 `scripts/` 와 `githooks/` 는 스크립트 옆에 둔다. 돌리는 명령은 `node scripts/run-tests.ts` 이고 묶음 찾기는 그 머리 주석이 소유한다. `*.test.ts` 는 `claude plugin test .` 가 고르므로 쓰지 않는다 |
| 주석 | 한국어로 쓴다. 함정에는 이유 주석을 단다. 머리 주석이 사용법, 옵션, 종료 코드를 소유하고 문서는 그것을 옮겨 적지 않는다. orch 명령은 사용법, 옵션, 종료 코드를 `--help` 가 소유한다(아래 "orch 문서가 소유하는 것") |
| 저장소 검사 | `node scripts/repo-checks/runtime-policy.ts`. 허용 목록 밖의 새 Python, 셸 파일과 JS 진입을 파일 이름과 함께 낸다. `scripts/repo-checks/runtime-policy.spec.ts` 가 테스트로 돌린다 |

## orch 코어와 핸들러

이 절은 orch 개편 뒤의 구조다([ADR-009](adr/009-orch-event-handlers.md), [ADR-040](adr/040-orch-typescript-runtime.md)).
머지 순서 파일(`state/order.json`), 뒤처진 draft 의 base 합치기(`pipeline.update_behind_drafts`), 문서 PR 바로 머지, 배포 묶기, `ci-missing` 은 아직 구현하지 않았다. 뒤처진 PR 의 base 합치기는 `pipeline.refresh_slots`([ADR-020](adr/020-orch-loop-refresh.md)), 머지할 수 있는 PR 을 머지 큐에 거는 자동 머지는 `queue.auto_merge`([ADR-016](adr/016-orch-auto-merge.md))로 켠다.
이 문서의 그 부분은 설계이고, 지금 동작은 `skills/orch/SKILL.md` 와 `orch` 의 도움말이 소유한다.
이벤트의 시점은 [orch 이벤트 흐름](features/orch/orch-events/flow.md), 핸들러 입력은 [data-schema.md](data-schema.md) 가, 설정 키는 `skills/orch/scripts/core/config-keys.ts` 와 `config-details.ts` 가 소유한다.

### 사용자 결정 (2026-10-24)

| 항목 | 결정 |
| --- | --- |
| 확장 방식 | 단계마다 이벤트를 내고, 저장소 고유 정리와 그 저장소에 필요한 일은 저장소의 핸들러가 맡는다 |
| 스크립트 언어 | 기존 Python 과 sh 스크립트 전부를 TypeScript 로 한 차례에 옮긴다. 모듈 단위의 단계적 전환은 하지 않는다 |
| 진행 순서 | 설계 문서를 먼저 합의하고 구현한다 |
| handoff 산출물 정리 | 묻지 않고 `--apply` 로 휴지통 폴더에 옮긴다. 지우지 않으므로 되살릴 수 있다 |
| 옛 `.py` 명령 경로 | `orch doctor` 가 저장소 설정과 문서의 옛 호출을 찾아 새 명령을 안내한다 |
| 핸들러 언어 | `.orch/hooks/<이벤트>.ts` 만 받는다. 다른 언어는 그 핸들러가 자식 프로세스로 부른다 |
| 충돌한 PR | 그 PR 을 만든 기존 worker 가 푼다. worker 터미널은 `worker_done` 뒤에도 그 PR 이 머지되거나 닫힐 때까지 남기고, 충돌이 나면 같은 worker 에게 후속 지시서를 보낸다. 이어 받지 못하면 새 worker 를 띄우지 않고 코디네이터에게 알린다. 새 worker 자동 띄우기 설정은 두지 않는다. 로컬 자원을 아끼기 위해서다. 머지 뒤에는 그 터미널을 바로 정리한다. 처음 답(설정으로 자동 띄우기)을 같은 날 바꿨다 |
| 사용자 결정 질문 | worker 와 코디네이터가 사용자에게 묻는 결정은 첫 줄 `결정: <무엇을 정하는지>` 와 배경, 선택지별 결과, 권장안과 이유를 갖춘다. 보드는 결정 필요 항목마다 그 첫 줄과 권장안을 보인다. 코디네이터는 사용자가 정할 질문에 대신 답하지 않고 권장안을 보여 사용자가 고르게 한다 |
| 터미널 직접 입력 금지 hook | 대상이 변수이거나 orca 조회가 실패하면 막는다. `send-to-worker` 를 안내한다 |
| 상주 루프의 자동 진행 | 코어에 두되 `pipeline.enabled` 를 켠 저장소에서만 돈다. 원격 브랜치 정리와 미답변 질문 알림은 늘 돈다 |
| 상주 루프의 자동 머지 (2026-10-27) | 머지할 수 있는 PR 은 코디네이터에게 말하지 않아도 머지된다. `pipeline.enabled` 가 아니라 `queue.auto_merge` 로 켠다. Flyway out-of-order 는 켜지 않는다 |
| 핸들러의 `orca`, `gh` | 가드 shim 으로 감싼다 |

### 배치

orch 의 값 판정은 `scripts/core/`, 외부 조회와 기록은 `scripts/lib/` 와 명령 파일이 맡는다.
core 는 core 안의 상대 모듈, 허용한 내장 모듈, 경계 검사의 목록에 적은 `modules/` 의 순수 파일과 `config-schema.ts` 의 `zod` 만 가져온다. 기존 lib 경로는 호환 재수출로 남는다.
[ADR-028](adr/028-orch-core-layer.md)이 선택 이유를, [경계 검사](../skills/orch/tests/structure/core-boundary.spec.ts)가 허용 의존과 외부 상태 접근 금지를 소유한다.

```
skills/orch/scripts/<명령 묶음>/  사용자 명령. 묶음과 스크립트 경로는 lib/commands.ts 가 정한다
skills/orch/scripts/loop/         상주 루프의 진입, 생명 주기와 틱 단계
skills/orch/scripts/core/         입력값을 받아 결과를 정하는 순수 로직
skills/orch/scripts/lib/          Git, GitHub, 파일, 프로세스 등 외부 상태를 다루는 공용 코드
skills/orch/hooks/                Claude Code 실행 훅
skills/orch/githooks/             worker 워크트리용 Git 훅
skills/orch/tests/                구조 검사, 진입점 테스트, 도우미와 테스트 데이터
```

스크립트 하나를 확인하는 테스트는 그 스크립트 옆에 `<이름>.spec.ts` 로 둔다. 자리 규칙은 [기여 안내](contributing.md)의 orch 테스트 자리 절이 소유한다.

파일별 책임은 파일 맨 위 설명을 따른다. 옛 Python 출력과 호환되는 규칙은 [`lib/py.ts`](../skills/orch/scripts/lib/py.ts)에 있다.

`lib/` 는 목적별 하위 폴더로 나눈다. 한 가지 일을 고칠 때 볼 파일이 한 폴더에 모이게 하려는 것이다.

| 폴더 | 담는 것 |
| --- | --- |
| `lib/` 맨 위 | 모든 명령 묶음이 쓰는 실행 기반(인자, 출력, 프로세스, 파일, 경로, 설정, git 과 Orca 호출, 설치 기록, 잠금). 하위 폴더를 import 하지 않는다 |
| `github/` | GitHub 호출 한 벌. 다른 폴더는 포트(`github()`)와 포트 밖 호출(`outside()`)로만 GitHub 를 부른다([ADR-046](adr/046-github-port-boundary.md)). 맨 위와 `github/` 밖의 하위 폴더를 import 하지 않는다 |
| `board/` | 보드 파일과 항목, 승인, 이슈, 업무 도구 연결 |
| `advance/` | 보드 단계의 자동 진행(다음 단계 판정, 멈춤 찾기, 배포 뒤 확인, 사건 대기) |
| `pr/` | PR 상태 판정(머지 준비, 충돌, 바뀐 파일, 마지막 PR, 번호 예약) |
| `queue/` | 머지 큐의 실행 기록(차례, 잠금, 실행권, 로그, 마무리 표시) |
| `review/` | 리뷰 요청과 리뷰 worker |
| `spec/` | 지시서 읽기와 검사 |
| `launch/` | worker 띄우기 준비와 띄운 기록 |
| `accounts/` | 계정, 사용 한도, 모델 |
| `usage/` | 토큰, 라우팅 관측 기록, 대시보드 자료 |
| `worker/` | 떠 있는 worker 의 상태 판정 |
| `coordinator/` | 메인 코디네이터와 Run, 루프 상태, 알림, 질문, 이벤트 핸들러 |
| `distribution/` | 인스턴스 사이 분배와 인계 |
| `machine/` | 이 머신의 설정과 여유 |
| `records/` | 지식, 공부, 개선 후보, 밤사이 기록, 테스트 시간 기록 |
| `cleanup/` | 정리 대상 판정 |
| `setup/` | 초기 설정과 설정 참고 파일 |
| `help/` | 명령의 `--help` 문구와 출력 끝 `다음:` 줄 |

- `lib/commands.ts`, `lib/install-record.ts`, `lib/config-reference-stamp.ts` 는 다른 버전의 실행기와 진입점이 이 경로로 찾으므로 맨 위에서 옮기지 않는다.
- `approval-cmd/`, `guard/`, `multi-mac/` 는 훅과 `runtime-policy.json` 이, `board-queries/` 는 work-board 확장이 폴더 경로로 쓰므로 자리를 바꾸지 않는다.
- 맨 위의 `orca.ts` 는 예외로 `multi-mac/orca-direct.ts` 를 import 한다. orch 코드가 부르는 `orca` 를 두 맥 경계의 래퍼 프로세스 없이 같은 규칙으로 판정하고 진짜 `orca` 를 바로 띄우게 등록하는 자리다.
- 맨 위에 둘 파일 목록과 두 import 규칙은 [경계 검사](../skills/orch/tests/structure/core-boundary.spec.ts)가 막는다. 나머지 하위 폴더끼리는 서로 import 해도 되고, 파일 단위 순환만 같은 검사가 막는다.
- 이름이 명령 묶음 폴더와 같은 파일(`lib/board/board-events.ts`)은 문서에서 `lib/` 를 붙여 가리킨다.

`skills/orch/scripts/` 의 명령은 외부 조회, 기록에 `lib/`, 값 판정에 `core/` 를 import 한다. core 는 실행 모듈을 import 하지 않는다. 다른 명령의 기능이 필요하면 그 파일이 내보낸 함수를 import 하거나 자식 프로세스로 부른다.
`modules/work-board/` 의 `path.ts` 와 `item.ts` 는 보드 파일의 기본 위치와 항목 형식, 줄 지문을 정의한다. orch 와 보드 편집 명령이 두 파일을 참조한다.
`store.ts` 는 보드 파일을 읽고 잠금 안에서 동작 목록을 한 번에 저장하는 보드 저장소이고, `ops.ts` 는 메모리 보드에 동작을 적용한다. 보드 파일을 쓰는 코드는 `store.ts` 하나다. 경계는 [`features/board/board-store/design.md`](features/board/board-store/design.md) 에 있다.
`modules/file-lock.ts` 는 대상 파일 옆의 잠금 파일을 관리한다. 보드 편집 명령과 orch 상태 파일 쓰기에서 같은 잠금 규칙을 쓴다.
orch 명령은 보드 편집 명령을 띄우지 않고 `store.ts` 의 함수를 부른다. work-board 의 조회 명령은 worker, 머지 큐, 승인 대기 등의 상태를 읽을 때 orch 모듈을 참조한다.

### 실행 규칙

저장소 전체 규칙은 "저장소 실행 규칙" 이 소유한다. 아래는 orch 만의 규칙이다.

| 항목 | 규칙 |
| --- | --- |
| Node 버전 판정 | 버전은 CommonJS 실행기 `bin/orch` 에서 본다. 저장소 검사가 이 값을 `scripts/repo-checks/runtime-policy.json` 의 `min_node` 와 대조한다. 낮으면 TypeScript 를 부르지 않고 `NODE-TOO-OLD` 줄을 낸다. `.ts` 안에서는 판정하지 않는다. 낮은 node 는 `.ts` 를 읽지 못해 `ERR_UNKNOWN_FILE_EXTENSION` 으로 죽어 그 판정에 이르지 못한다 |
| 실행 | `orch <묶음> <동작>`. PATH 의 실행기 `bin/orch`(또는 `~/.local/bin/orch` 사본)가 설치 기록에서 번들을 골라 그 번들의 진입점 `skills/orch/bin/orch.ts` 에 넘기고, 진입점이 명령 표 `scripts/lib/commands.ts` 로 스크립트와 인자를 풀어 `node --disable-warning=ExperimentalWarning` 으로 실행한다. 타입 제거 실험 경고가 hook 출력과 명령 출력에 섞이지 않게 한다. 번들 고르기의 원본은 `scripts/lib/install-record.ts`, 넘기기와 문맥 채우기는 진입점 머리 주석이 소유한다. 스크립트끼리는 진입점을 거치지 않고 파일 경로로 직접 부른다. 진입점은 자식에게 짧은 출력 신호 `ORCH_OUTPUT=short` 를 넘기고(`--full` 이면 넘기지 않는다), 스크립트는 `scripts/lib/output.ts` 로 판정 줄만 낸다. 경로로 직접 부른 스크립트는 지금 출력 그대로다 |
| 오류 출력 | 조회 실패처럼 코디네이터가 알아야 하는 것은 stdout 에 대문자 접두 줄(`WATCH-ERROR`, `HOOK-FAIL`)로 낸다. 하네스는 stderr 를 알림으로 보내지 않는다 |

### 코어와 저장소의 경계

저장소 로컬 스크립트가 대신하던 기능을 아래처럼 나눈다. 일반 기능은 코어로, 저장소 고유 값은 설정과 핸들러로 간다.

| 기능 | 코어 | 저장소 |
| --- | --- | --- |
| 상주 루프와 주기 실행 | `orch-loop.ts` 의 틱 | `tick.ts`, `pipeline.tick_sec` |
| 마이그레이션 번호 예약 | `reserve-migration.ts`, `lib/pr/reservations.ts` | `migrations.dirs` |
| ADR 번호 예약 | `orch queue reserve --kind adr`, `lib/pr/reservations.ts` | `adr.dirs` |
| 자동 머지 | 루프의 틱(판정은 `core/merge-readiness.ts` 의 조건 표, 순서와 마이그레이션은 `core/auto-merge.ts`) | `queue.auto_merge`, `queue.auto_review`, `migrations.*`, GitHub PR의 Draft 상태 |
| 바로 머지 판정 | 머지 큐의 단위 겹침 판정 | `queue.*` |
| 문서 PR 바로 머지 | 루프 | `pipeline.docs_merge`, `queue.docs_glob` |
| 원격 브랜치 삭제, 쌓인 PR 의 base 옮기기 | `after-merge` 코어 동작, 틱 | 없음 |
| 배포를 간격으로 묶기 | `after-queue` 묶기 | `pipeline.after_queue_interval_sec`, `after-queue.ts` |
| 로컬 검증 뒤 머지 | 합친 사본 만들기와 HEAD 대조 | `verify-merged.ts` |
| 충돌 판정 | `lib/git.ts` 의 merge-tree 한 벌. 사용처는 `lib/pr/conflicts.ts` 머리 주석이 소유한다 | 없음 |
| 충돌한 PR | 기존 worker 에게 base 를 합치라는 지시. 끝난 dispatch 는 남은 터미널에 후속 지시서로 이어 쓴다. 이어 쓰지 못하면 알림 | 없음 |
| 뒤처진 ready PR 미리 최신화 | 틱의 최신화(`lib/queue/refresh.ts`), 머지 큐의 차례 기록(`lib/queue/queue-turn.ts`) | `pipeline.refresh_slots`, `pipeline.refresh_worker_paths`, `queue.*` |
| 멈춘 PR 알림 | 틱의 `loop/steps/stuck-prs.ts`(이유와 다시 보낼지 판정은 `core/stuck-prs.ts`). 알리기만 하고 PR 을 바꾸지 않는다 | 없음 |
| 질문 감시 | 루프의 틱과 `orch-loop.ts` | `worker-question.ts` |
| 무거운 검사 대기열 | `heavy-slot.ts` | `heavy.*` 분류 정규식과 `wait_idle` |
| 큐 옵션 | `queue` 절 | 검증 본문은 `verify-merged.ts` |
| Run id | `finish.run` 한 곳과 명령줄 `--run` | 로컬 스크립트에 박지 않는다 |

### 공통 안전 장치

| 장치 | 위치 | 판정 |
| --- | --- | --- |
| worker 터미널 직접 입력 금지 | PreToolUse hook, 가드 shim | PreToolUse hook 은 대상이 worker 터미널이면 거부한다. 대상이 변수이거나 조회가 실패해도 거부한다. 가드 shim 은 핸들러의 `orca terminal send` 를 대상과 무관하게 거부한다. 핸들러는 worker 에게 쓸 일이 없고, 보내는 일은 `send-to-worker` 가 한다 |
| 다른 사람 PR 제외 | `lib/github/gh.ts` | 루프, 원격 브랜치 정리, 충돌 알림, ready 전환은 `pipeline.authors` 의 PR 만 본다 |
| 머지와 base 합치기는 코어만 | 가드 shim, `lib/github/gh.ts` | 핸들러의 코어 전용 머지와 base 합치기 호출을 거부한다. 거부 목록은 `lib/guard/guard.ts` 머리 주석이 소유한다. 가드의 책임은 실수 방지에 한정된다. 코어는 머지 차례가 온 PR 과 `pipeline.refresh_slots` 의 최신화 대상인 ready PR 에 base 를 합친다 |
| 무거운 검사 대기열 | `heavy-slot.ts` | 같은 PC 의 무거운 검사를 자리 수로 제한한다 |
| 지시서 삭제 | `lib/spec/spec.ts` 한 경로 | 살아 있는 dispatch 의 지시서와, 그 목록을 읽지 못한 실행에서는 옮기지 않는다. 나머지는 휴지통으로 옮긴다 |

### orch 문서가 소유하는 것

| 문서 | 소유하는 것 | 두지 않는 것 |
| --- | --- | --- |
| `skills/orch/SKILL.md` | 단계, 끝나는 조건, 사용자에게 물을 것, 하지 않을 것 | 옵션 설명, 스크립트 동작 |
| `skills/orch/templates/hook.ts`, `overlay.md`, `repo-script.md` | 저장소가 복사해 채우는 양식과 안내 주석. 이벤트를 고르는 법과 핸들러 예시, 오버레이에 적을 것 | 입력 필드 표. `lib/coordinator/events.ts` 머리 주석이 소유한다 |
| `--help`(원본 `scripts/lib/help/`) | 용도 한 줄, 사용법, 옵션의 뜻과 기본값, 종료 코드, 묶음마다의 안내(승인 순서, Run 고르기, 저장소 설정), 용어 | 내부 동작 |
| 명령 출력 | 판정 줄과, 이어서 할 일이 있으면 `다음: <할 일>`(`scripts/lib/help/next.ts`) | 사용법 전체 |
| `skills/orch/scripts/core/model-table.ts` | 모델의 행과 후보, 등급, 한도 대체, 단가의 값과 근거, 고치는 법. `orch routing models` 가 보여 준다 | 모델을 고르는 규칙. `orch routing models --help` 가 소유한다 |
| 스크립트 머리 주석 | 판정과 내부 동작. 도움말을 옮기지 않은 묶음은 사용법, 옵션, 종료 코드도 | 다른 스크립트의 동작, 도움말의 사본 |
| `skills/orch/templates/independent-review.md` | worker 가 준비됨 전에 독립 리뷰를 돌리는 순서, 리뷰어에게 줄 글, PR 본문의 절 | 돌릴지와 재리뷰 기준. `spec-common.md` 가 소유한다 |
| `skills/orch/templates/spec-common.md` | 모든 worker 에게 같은 규칙의 유일한 원본. 저장소에 복사하지 않고 띄울 때 `lib/spec/common-document.ts` 가 합친다. `{{...}}` 는 `worker.common` 설정으로 채우는 값만 | Run 마다 바뀌는 값, 허락. 허락은 지시서 머리의 `permissions` 가 소유한다(옛 줄 형식은 `허락:` 줄) |
| 저장소의 `.orch/specs/spec-common.md` | 그 저장소만의 규칙과, 이름을 적어 바꿔 쓴 공통 규칙 | 공통 규칙의 사본, 값 |
| 저장소의 `.orch/overlay.md`, `config.json`, `hooks/` | 저장소 고유 값과 일 | 코어 규칙의 사본 |

한 저장소의 명령 이름, CI job 이름, 배포 스크립트는 공용 스킬에 두지 않는다. 예시가 필요하면 `example.com` 과 일반 이름으로 쓴다.
