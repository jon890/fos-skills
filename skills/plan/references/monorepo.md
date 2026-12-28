# 레포 설정 탐색과 하위 프로젝트

여러 스킬이 레포 설정(오버레이)을 찾는 방법과, 오버레이에 적을 수 있는 값의 이름과 형식이다. 부르는 스킬은 자기 이름만 바꿔 읽는다.

## 명령으로 판정한다

`$PLAN_SKILL_DIR` 은 plan 번들 경로이고, `$SKILL` 은 부르는 스킬 이름이다. 변경 경로를 알면 인자로, plan 이름을 알면 `--plan` 으로 넘긴다.

```bash
# cwd: 대상 저장소 루트
git diff --name-only origin/main...HEAD | node "$PLAN_SKILL_DIR/scripts/overlay_paths.ts" --skill "$SKILL" -
```

| 종료 코드 | 할 일 |
| --- | --- |
| 0 | 출력의 `search` 순서대로 읽는다. `targets` 가 대상 하위 프로젝트이고, 단일 저장소면 비어 있다 |
| 1 | 모노레포인데 대상을 정하지 못했다. 사용자에게 묻고 `--sub` 로 다시 돌린다 |
| 2 | 저장소 밖이거나 `--sub` 에 오버레이가 없다 |

**값 하나마다 `search` 순서로 찾고 앞의 것을 쓴다.** 하위 프로젝트 오버레이에 검증 명령만 있고 브랜치 규칙이 없으면, 브랜치 규칙은 루트 오버레이나 하네스 지침에서 읽는다.
순서는 하위 프로젝트의 `.claude/<skill>-overlay.md`, 루트의 `.claude/<skill>-overlay.md`, 하네스 지침(`AGENTS.md`, `CLAUDE.md`)이다. 어디에도 없으면 사용자에게 확인한다.
`docs-consolidate` 는 자기 오버레이가 없으면 같은 위치의 `docs-audit-overlay.md` 를 읽는다. `pr-review` 는 폴더마다 옛 이름 `review-fix-overlay.md` 를 `pr-review-overlay.md` 앞에 낸다. 둘 다 있으면 모두 읽는다.

## 작업 대상 하위 프로젝트를 정한다

**루트 바로 아래 디렉터리에 오버레이가 하나라도 있으면 모노레포이고, 오버레이를 가진 디렉터리가 하위 프로젝트다.** 없으면 단일 저장소다.
대상은 사용자의 지정, plan 이름의 접두사, 변경 경로, cwd 순서로 정하고 앞에서 정해지면 뒤를 보지 않는다.

**변경이 두 하위 프로젝트에 걸치면 하나로 정하지 않는다.**
검증 명령처럼 경로에 딸린 값은 각 하위 프로젝트 오버레이에서 읽고 모두 실행한다. plan 접두사처럼 하나만 골라야 하는 값은 사용자에게 묻는다.
`plan` 은 기본으로 하위 프로젝트마다 plan 을 나눈다. 한 PR 에서 두 쪽이 함께 바뀌어야 하면 사용자에게 확인한다.

## 오버레이가 지정하는 경로 값

오버레이의 표에 아래 이름으로 적는다. 경로는 저장소 루트 기준이고, 적지 않으면 기본값을 쓴다.

| 값 | 기본값 | 예 | 받는 스크립트 인자 |
| --- | --- | --- | --- |
| docs 경로 | `docs/` | `frontend/docs/` | implementation 의 `plan_precheck.ts --docs-dir` |
| tasks 경로 | 새 기능은 `<기능 폴더>/tasks/`, 기존·기능 없는 작업은 `tasks/` | `tasks/` | `plan_number.ts`, `verify_task.ts`, implementation 의 `plan_precheck.ts` 의 `--tasks-dir` |
| plan 접두사 | 없음 | `fe-` | `plan_number.ts --prefix` |
| plan 이름 형식 | `{접두사}plan{N}-` | `area-(\d{3})-` | `plan_number.ts --name-regex` (접두사 대신 준다) |
| ADR 폴더 | `docs/adr` | `` `docs/adr` `modules/*/docs/adr` `` | `adr-docs.ts` 가 직접 읽는다. 인자 `--adr-dir` 이 앞선다 |
| ADR 색인 생성 | 하지 않는다(번호 집합만 맞춘다) | 한다 | `adr-docs.ts` 가 직접 읽는다(한다면 `--index generated`) |
| ADR 대체 배치 | `superseded/` 폴더 | `archive/` 폴더, 폴더 없음, 지운다 | `adr-docs.ts` 가 직접 읽는다(`--archive-dir-name archive`, `--flat`, `--delete`) |
| ADR 폴더 주제 | 없음. 폴더를 가리지 않는다 | `` 이름 `connector-` `connectors/docs/adr` 영역 `board` `modules/board/docs/adr` `` | `adr-docs.ts` 가 직접 읽는다. 형식이 틀리면 종료 코드 2 |
| ADR 개정 방식 | 없음. 개정 이력 줄을 보지 않는다 | 본문을 고친다 | `adr-docs.ts` 가 직접 읽는다. 현행 ADR 의 개정 이력 줄이 위반이 된다 |
| ADR 작성 안내 | 하지 않는다 | 한다 | 작성 훅 `hooks/adr-write.ts` 가 직접 읽는다 |
| 도메인 규칙 자리 | 없음. [남길 조건](../../technical-design/references/adr-rules.md#남길-조건)의 표를 따른다 | 기능 README 의 "정한 규칙" 절 | 작성 훅이 직접 읽고, technical-design 이 결정을 둘 자리로 먼저 쓴다 |
| 기능 폴더 배치 | 없음. 검사하지 않는다 | `` `영역` `` 또는 `` `docs/features` 영역 `` | `adr-docs.ts` 가 직접 읽는다 |
| 기능 영역 | 없음 | `` `board` `merge` `` 또는 `` `docs/feature-areas.json` `` | `adr-docs.ts` 가 직접 읽는다. 형식이 틀리면 종료 코드 2 |
| 기능 폴더 제외 | 없음. 보지 않는다 | `` `INDEX.md` `` | `adr-docs.ts` 가 직접 읽는다. 행이 없으면 보지 않는다 |

```markdown
## 저장소 배치

| 값 | 값 |
| --- | --- |
| docs 경로 | `frontend/docs/` |
| plan 접두사 | `fe-` |
```

plan 접두사와 이름 형식은 기존 계획과 기능 없는 작업에만 쓴다. 접두사가 `fe-` 면 `tasks/fe-plan027-login/` 이 되고, 번호는 접두사마다 따로 센다.
phase 파일의 경로는 하위 프로젝트 안의 파일도 `frontend/src/app.ts` 처럼 저장소 루트 기준으로 적는다. 커밋 전 대조가 `git diff --cached` 의 경로와 맞추기 때문이다.

### ADR 문서 검사

`$PLAN_SKILL_DIR/scripts/adr-docs.ts` 의 판정, 출력 줄, 종료 코드는 그 파일 머리 주석이 소유한다.

- 검사기가 위 표의 ADR 값을 **루트** `.claude/plan-overlay.md` 에서 직접 읽는다. 부르는 쪽은 인자를 만들지 않고, 하위 프로젝트 오버레이에 나눠 적지 않는다.
- `ADR 폴더 주제` 는 규칙마다 `이름` 또는 `영역`, 백틱으로 감싼 글, 백틱으로 감싼 폴더를 공백으로 이어 적는다. 이름 글은 파일 이름에서 번호나 날짜를 뺀 슬러그의 앞부분이다. `012-connector-retry.md` 는 `connector-` 와 맞는다. 맞는 앞부분이 둘이면 더 긴 것을 쓴다. 영역 글은 `영역` 항목을 쉼표로 나눈 값 하나와 같아야 한다. 폴더는 저장소 루트 기준의 구체적 폴더다.
- 주제 폴더는 오버레이의 `ADR 폴더` glob 과 맞아야 한다. `modules/*/docs/adr` 는 `modules/board/docs/adr` 와 맞는다. `*` 가 있는 층은 점으로 시작하는 폴더와 맞지 않는다. 폴더가 아직 없어도 된다. 맞는 glob 이 없으면 종료 코드 2 다.
- 주제 폴더는 오버레이의 `ADR 폴더` 와 맞춘다. 그 행이 없으면 기본 `docs/adr` 과 맞춘다. `--adr-dir` 를 주면 폴더 주제 검사는 하지 않는다.
- 가리키는 폴더가 둘 이상이면 위반으로 알린다. 어느 규칙에도 없는 ADR 은 폴더를 보지 않는다. 칸이 비거나 행이 없으면 검사하지 않는다.
- `ADR 개정 방식` 은 `본문을 고친다` 로 적거나 비운다. 무엇을 개정 이력 줄로 보는지는 검사기 머리 주석의 `ADR_REVISION` 이 정한다.
- 인자(`--adr-dir`, `--archive-dir-name`, `--flat`, `--delete`, `--index`)는 오버레이 없이 한 번 다른 배치를 볼 때만 쓴다.
- `$BASE` 는 작업 지시서의 base 브랜치(`origin/<base>`)다. pr-review 는 그 PR 의 base 브랜치다. 둘 다 없으면 `git symbolic-ref --short refs/remotes/origin/HEAD` 다.

```bash
# cwd: 대상 저장소 루트
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" write-index          # 색인 생성을 켠 저장소에서 ADR 을 바꿨을 때
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" supersede "$OLD_ADR" --by "$NEW_ADR"   # 저장소 루트 기준 옛 ADR 과 새 ADR 경로   # 결정 전체를 대체할 때
```

- `supersede` 가 status, 대체 표시, 폴더 이동, 링크 고침, 색인과 `check` 까지 한다. ADR 대체 배치가 `지운다` 이면 파일을 지우고 링크는 고치지 않는다. 절차는 [ADR 규칙의 대체와 이동](../../technical-design/references/adr-rules.md#대체와-이동)이 소유한다.
- `--changed-since` 는 이 PR 이 고친 제품, 구조, 스키마, 흐름 문서와 용어집, 새 ADR 의 [공통 양식](../../spec/references/project-docs.md#검사)도 본다. 하위 프로젝트의 `docs/` 도 같다.
- `PR 밖 위반:` 아래 줄은 고치지 않는다. 링크 없는 ADR 식별자(`ADR_UNLINKED`)는 후보 경로를 보고 작성자가 링크를 건다.
- 색인 생성을 켠 저장소는 `INDEX.md` 를 직접 고치지 않는다.

### ADR 작성 안내

루트 plan 오버레이에 `ADR 작성 안내` 를 `한다` 로 적은 저장소에서만 Claude Code 의 작성 훅이 일한다. 값은 `한다` 나 `하지 않는다` 이고, 다른 글이면 검사기가 종료 코드 2 로 끝난다.

- 에이전트가 ADR 폴더의 ADR 을 쓰거나 고치면, 그 파일의 검사 위반과 경고를 바로 보인다. 편집은 막지 않는다.
- 기준 브랜치에 없던 ADR 이면 [남길 조건](../../technical-design/references/adr-rules.md#남길-조건)과 다른 자리의 표도 보인다. 같은 세션에서 같은 파일에는 한 번만 보인다.
- 기준 브랜치는 원격의 기본 브랜치다. 알 수 없으면 `origin/main`, `origin/master`, `main`, `master` 가운데 먼저 있는 것을 쓴다.
- `도메인 규칙 자리` 는 업무 규칙을 적을 자리를 한 구절로 적는다. 훅은 적은 글을 그대로 보인다.
- 훅은 넘기기 전 검사를 대신하지 않는다. Codex 와 팀 플러그인에는 이 훅이 없다.

### 기능 폴더 검사

`check` 는 위 표의 기능 폴더 값을 루트 `.claude/plan-overlay.md` 에서 함께 읽는다. 규칙을 나누는 방법과 출력 줄은 `$PLAN_SKILL_DIR/scripts/feature-areas.ts` 머리 주석이 정한다.

- 세 행이 없으면 기능 폴더를 보지 않는다. 기본 자리 `docs/features/<기능>/` 만 쓰는 저장소는 행을 적지 않는다.
- `기능 폴더 배치` 가 `영역` 이면 기능 문서는 `docs/features/<영역>/<기능>/` 에 둔다. `` `app/docs/features` 영역 `` 처럼 폴더를 앞에 적으면 그 폴더가 기능 루트다.
- `기능 영역` 은 배치가 영역일 때 필요하다. 백틱으로 감싼 이름을 나열하거나, `.json` 파일 경로 하나만 적는다. 이름 목록을 문서와 오버레이에 두 번 적지 않으려면 JSON 경로를 쓴다.
- JSON 은 `["board"]`, `{ "areas": ["board"] }`, `{ "areas": [{ "name": "board" }] }`, `{ "areas": { "board": "보드 화면" } }` 가운데 하나다. 이름에 붙은 설명은 읽지 않는다. 파일이 없거나 JSON 이 아니면 종료 코드 2 다.
- `기능 폴더 제외` 는 기능 폴더에 두지 않을 파일이다. 슬래시가 없으면 파일 이름이고, 있으면 저장소 루트 기준 경로다. 행이 없으면 그 파일은 보지 않는다.
- 목록에 없는 영역 폴더, 영역 없이 옛 자리에 둔 기능 폴더와 파일, 제외한 파일이 위반이다. 기능 루트와 목록에 있는 영역 바로 아래의 `README.md` 는 위반이 아니다. `--changed-since` 와 `--scope` 는 다른 위반과 같다. 기준 커밋에 없던 위반은 그 파일을 고치지 않았어도 이번 변경이다.

## 스크립트가 직접 읽는 값

아래 값은 인자로 넘기지 않는다. 스크립트가 위 탐색 순서로 오버레이를 찾아, 표가 어느 절에 있든 첫 칸이 아래 이름인 행을 읽는다.
적지 않으면 그 검사를 하지 않거나 기본값을 쓴다. 모두 plan 오버레이에 두고, 「문서 검사 명령」 만 spec 이나 technical-design 오버레이에 둔다.
읽는 스크립트는 따로 적지 않았으면 `verify_task.ts` 다. 형식의 `<JSON 파일>#<키.키>` 는 저장소의 원본 설정을 가리킨다. 원본이 있으면 숫자를 옮겨 적지 않고 이 형식으로 쓴다.

| 값 | 형식 | 예 | 하는 일 |
| --- | --- | --- | --- |
| PR 변경 파일 상한 | 정수 또는 `<JSON 파일>#<키.키>` | `` `.github/pr-size.json#grades.B.files` `` | 넘으면 경고. 기본 기준 40개 대신 쓰고, 계획 폴더만 빼고 모두 센다 |
| PR 줄 수 상한 | 정수, `<JSON 파일>#<키.키>`, 또는 `<JS·TS 파일>#<상수 이름>` | `` `scripts/pr/pr-size.mjs#MAX_LINES` `` | 운영 코드 추정 줄 수가 넘으면 위반, 80% 를 넘으면 경고. 추정은 [plan 크기](plan-size.md#줄-수-추정)가 정한다 |
| PR 줄 수 운영 코드 | glob 목록 | `` `services/shop/skills/*/SKILL.md` `` | 문서나 테스트로 보일 파일을 운영 코드로 센다 |
| PR 크기 예외 | 저장소의 크기 예외 규칙을 가리키는 링크나 한 문장 | `` [크기 예외](../docs/contributing/pull-request.md#pr-크기) `` | critic 이 읽는다 |
| 파일 길이 상한 | 정수 또는 `<JSON 파일>#<키.키>` | `` `600` `` | `수정` 할 파일이 상한의 95% 이상이면 경고 |
| 파일 길이 대상 | glob 목록 | `` `*.java` `` | 없으면 코드 파일 전부다 |
| 패키지 클래스 상한 | 정수 또는 `<JSON 파일>#<키.키>` | `` `25` `` | 신규 파일을 더한 폴더의 클래스 파일 수가 넘으면 경고. 「패키지 클래스 대상」 과 함께 적는다 |
| 패키지 클래스 대상 | glob 목록 | `` `backend/src/main/java/**/application/*.java` `` | 파일 하나를 클래스 하나로 센다 |
| 문서 검사 명령 | 인라인 코드 하나가 명령 하나 | `` `scripts/verify.sh docs` `` | `run_doc_checks.ts` 가 저장소 루트에서 실행한다. technical-design 은 자기 오버레이에 없으면 spec 오버레이를 읽는다 |
| 생성 파일 | glob 목록 | `` `docs/adr/INDEX.md` `generated/**/*.json` `` | `--staged` 의 범위 밖 위반에서 뺀다 |
| 계약 검증 규칙 | JSON 파일 경로 | `` `.claude/contract-checks.json` `` | 계약 파일을 바꾸는 phase 에 정한 검증 명령이 있는지 본다 |
| 느린 e2e | glob 목록 또는 `없음` | `` `web/browser/**/*.spec.ts` `tests/service_test.py` `` | 마지막이 아닌 phase 의 테스트 실행 대조에서 뺀다 |
| 통합 테스트 표지 | 표지 목록 | `` `@IntegrationTest` `@Tag("integration")` `` | 일반 Gradle `test --tests` 필터가 그 클래스를 골라 0건이 될 수 있으면 경고 |
| 테스트 실행기 | 명령의 접두. 접두 뒤 인자는 실행 범위 경로이고, 없으면 전체 실행이다 | `` `<도구> slot heavy -- node tools/verify/check/local-test-run.ts` `` | 검증 명령이 이 접두와 맞으면 테스트 실행으로 센다 |
| 크기 검사 스크립트 | 스크립트 경로 목록 | `` `scripts/check-plan-size.sh` `` | 출력의 각 줄을 경고로 낸다. 계약은 [크기 검사 스크립트](#크기-검사-스크립트) 가 정한다 |

- 목록은 값마다 인라인 코드로 감싸 나열한다. glob 과 경로는 저장소 루트 기준이다. 「파일 길이 대상」 과 「패키지 클래스 대상」 의 `/` 없는 패턴은 파일 이름에 맞춘다.
- 크기 값(PR 변경 파일, 파일 길이, PR 줄 수, 패키지 클래스, 크기 검사 스크립트)의 오버레이는 변경 경로가 아니라 계획 폴더 이름으로 고른다. `tasks/fe-plan027-login` 은 접두사 `fe-` 로 하위 프로젝트를 정하고, 접두사가 없으면 계획 폴더 경로로 고른다.

### 계획 검사의 저장소별 규칙

**계약 검증 규칙**의 JSON 은 아래 배열이다. `files` 에 맞는 변경 파일이 있으면 같은 phase 의 검증 셸 블록에 `commands` 중 하나가 있어야 한다. 해당하는 규칙은 모두 만족해야 한다.

```json
[
  {
    "files": ["contracts/**/*.yaml"],
    "commands": ["scripts/verify.sh contracts", "scripts/verify.sh backend"]
  }
]
```

**느린 e2e** 의 기본값은 `**/e2e/**/*.spec.*`, `**/e2e/**/*.test.*`, `**/playwright/**/*.spec.*`, `**/playwright/**/*.test.*`, `**/*.e2e.*` 다. 경로로만 구분하고 Playwright 설정은 읽지 않는다.
설정한 목록은 기본값을 대체하고, `없음` 은 기본값을 끈다. 마지막 phase 는 앞에서 미룬 느린 e2e 까지 예외 없이 대조한다.

### 크기 검사 스크립트

저장소의 정적 크기 검사(파일 길이, 메서드 길이, 레코드 칸 수 같은 것)를 계획 단계에서 부르는 자리다. 언어마다 다른 판정은 저장소의 스크립트가 구현한다.
스크립트는 계획 폴더의 phase 와 저장소의 현재 파일을 읽어 상한을 넘을 것만 한 줄씩 낸다.

| 항목 | 계약 |
| --- | --- |
| 호출 | 저장소 루트에서 `node <스크립트> <계획 폴더>`(`.ts`, `.js`, `.mjs`, `.cjs`), 그 외는 `bash <스크립트> <계획 폴더>` 다. 구현 후 검사(`--audit`)에서는 부르지 않는다 |
| 인자 | 저장소 루트 기준 계획 폴더 하나다. 예는 `tasks/plan027-login` 이다 |
| 출력 | 표준 출력의 빈 줄이 아닌 한 줄이 경고 하나다. 계획 검사의 종료 코드는 바꾸지 않는다 |
| 종료 코드 | 0 은 검사를 마쳤다. 그 밖은 마치지 못했다는 경고 한 줄을 더한다 |
| 경로 | 절대 경로와 `..` 는 실행하지 않고 경고한다 |
