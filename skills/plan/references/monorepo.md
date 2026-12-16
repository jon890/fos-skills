# 레포 설정 탐색과 하위 프로젝트

`plan`, `implementation`, `docs-audit`, `review-fix` 가 레포 설정을 찾는 방법이다.
이 스킬들은 시작할 때 이 문서를 따라 오버레이를 찾고, 자기 스킬 이름만 바꿔 읽는다.

## 명령으로 판정한다

아래 절의 판정과 탐색 순서를 `scripts/overlay_paths.ts` 가 그대로 실행한다.
`$PLAN_SKILL_DIR` 은 plan 번들 경로이고, `$SKILL` 은 부르는 스킬 이름이다.
변경 경로를 알면 인자로 넘기고, plan 이름을 알면 `--plan` 으로 넘긴다.

```bash
# cwd: 대상 저장소 루트
git diff --name-only origin/main...HEAD | node "$PLAN_SKILL_DIR/scripts/overlay_paths.ts" --skill "$SKILL" -
```

| 종료 코드 | 뜻 |
| --- | --- |
| 0 | `targets` 가 대상 하위 프로젝트다. 단일 저장소면 비어 있다. `search` 순서대로 읽는다 |
| 1 | 모노레포인데 대상을 정하지 못했다. 사용자에게 묻고 `--sub` 로 다시 돌린다 |
| 2 | 실행하지 못했다. 저장소 밖이거나 `--sub` 에 오버레이가 없다 |

`docs-consolidate` 도 이 탐색기를 사용한다. 같은 위치에 자기 오버레이가 있으면 그것을 읽고, 없으면 `docs-audit-overlay.md` 를 읽는다.

## 단일 저장소

저장소 루트 하나가 프로젝트 하나인 경우다. 아래 순서로 찾는다.

1. `<repo-root>/.claude/<skill>-overlay.md`
2. 그 저장소의 하네스 지침 파일. `AGENTS.md` 와 `CLAUDE.md` 를 본다
3. 어디에도 없으면 사용자에게 확인한다

하위 프로젝트 오버레이가 하나도 없으면 이 순서만 쓴다.

## 모노레포인지 판정한다

**루트 바로 아래 디렉터리에 오버레이가 하나라도 있으면 모노레포로 본다.**
오버레이가 없으면 단일 저장소다.
오버레이를 가진 디렉터리가 하위 프로젝트다. `frontend/.claude/plan-overlay.md` 가 있으면 `frontend` 가 하위 프로젝트다.

## 작업 대상 하위 프로젝트를 정한다

앞에서 정해지면 뒤를 보지 않는다.

| 순서 | 근거 | 예 |
| --- | --- | --- |
| 1 | 사용자가 지정했다 | "frontend 쪽 계획", `/implementation fe-plan027` 의 접두사 |
| 2 | plan 이름의 접두사가 어느 하위 프로젝트 오버레이의 plan 접두사와 같다 | `fe-plan027-...` 이고 `frontend` 오버레이의 접두사가 `fe-` |
| 3 | 변경 경로가 한 하위 프로젝트 안에만 있다 | PR diff 가 모두 `backend/` 아래다 |
| 4 | cwd 가 한 하위 프로젝트 안이다 | `cd frontend` 한 뒤 호출했다 |
| 5 | 위에서 정해지지 않았다 | 사용자에게 묻는다 |

**변경이 두 하위 프로젝트에 걸치면 하나로 정하지 않는다.**
검증 명령과 규칙을 넣을 위치처럼 경로에 딸린 값은 그 경로의 하위 프로젝트 오버레이에서 각각 읽고 둘 다 실행한다.
plan 접두사처럼 하나만 골라야 하는 값은 사용자에게 묻는다.
`plan` 은 기본으로 하위 프로젝트마다 plan 을 나눈다. 한 PR 에서 두 쪽이 함께 바뀌어야 하면 사용자에게 확인한다.

## 모노레포의 탐색 순서

`$SUB` 는 위에서 정한 하위 프로젝트 디렉터리다.

1. `<repo-root>/$SUB/.claude/<skill>-overlay.md`
2. `<repo-root>/.claude/<skill>-overlay.md`
3. 하네스 지침 파일. `$SUB/AGENTS.md`, `$SUB/CLAUDE.md`, 루트의 `AGENTS.md`, `CLAUDE.md` 순서로 본다
4. 어디에도 없으면 사용자에게 확인한다

**값 하나마다 이 순서로 찾는다.** 하위 프로젝트 오버레이에 검증 명령만 있고 브랜치 규칙이 없으면,
브랜치 규칙은 루트 오버레이나 하네스 지침에서 읽는다.
같은 값이 두 곳에 있으면 앞의 것을 쓴다.

## 오버레이가 지정하는 경로 값

아래 값은 스크립트 인자로 넘어가므로 오버레이에 이 이름으로 적는다.
경로는 저장소 루트 기준이다. 적지 않으면 기본값을 쓴다.

| 값 | 기본값 | 예 | 받는 스크립트 인자 |
| --- | --- | --- | --- |
| docs 경로 | `docs/` | `frontend/docs/` | implementation 의 `plan_precheck.ts --docs-dir` |
| tasks 경로 | 새 기능은 `<기능 폴더>/tasks/`, 기존·기능 없는 작업은 `tasks/` | `tasks/` | `plan_number.ts --tasks-dir`, `verify_task.ts --tasks-dir`, implementation 의 `plan_precheck.ts --tasks-dir` |
| plan 접두사 | 없음 | `fe-` | `plan_number.ts --prefix` |
| plan 이름 형식 | `{접두사}plan{N}-` | `area-(\d{3})-` | `plan_number.ts --name-regex` (접두사 대신 준다) |
| ADR 폴더 | `docs/adr` | `` `docs/adr` `modules/*/docs/adr` `` | `adr-docs.ts` 가 직접 읽는다. 인자 `--adr-dir` 이 앞선다 |
| ADR 색인 생성 | 하지 않는다(번호 집합만 맞춘다) | 한다 | `adr-docs.ts` 가 직접 읽는다(한다면 `--index generated`) |
| ADR 대체 배치 | `superseded/` 폴더 | `archive/` 폴더 또는 폴더 없음 | `adr-docs.ts` 가 직접 읽는다(`--archive-dir-name archive` 또는 `--flat`) |

오버레이에는 아래처럼 적는다.

```markdown
## 저장소 배치

| 값 | 값 |
| --- | --- |
| docs 경로 | `frontend/docs/` |
| tasks 경로 | 새 기능은 `<기능 폴더>/tasks/`, 기존·기능 없는 작업은 `tasks/` |
| plan 접두사 | `fe-` |
```

새 기능은 `<기능 폴더>/tasks/<작업 이름>` 을 쓴다. 아래 번호 규칙은 기존 계획과 기능 없는 작업에만 적용한다.

기존 plan 디렉터리 이름은 `{접두사}plan{N}-{slug}` 이다. 접두사가 `fe-` 면 `tasks/fe-plan027-login/` 이 된다.
번호는 접두사마다 따로 센다. `fe-plan027` 과 `be-plan027` 은 다른 계획이다.

phase 파일의 경로는 하위 프로젝트 안의 파일도 저장소 루트 기준으로 적는다.
`src/app.ts` 가 아니라 `frontend/src/app.ts` 다. 커밋 전 대조가 `git diff --cached` 의 루트 기준 경로와 맞추기 때문이다.

### ADR 문서 검사

spec, technical-design, review-fix, docs-audit 는 `$PLAN_SKILL_DIR/scripts/adr-docs.ts` 를 부른다.
판정, 출력 줄, 종료 코드는 그 파일 머리 주석이 소유한다.

- 검사기가 ADR 세 값을 **루트** `.claude/plan-overlay.md` 에서 직접 읽는다. 부르는 쪽은 인자를 만들지 않는다. 검사기가 저장소 전체를 보므로 하위 프로젝트 오버레이에 나눠 적지 않는다.
- 값의 형식이 위 표와 다르면 검사기가 종료 코드 2 로 멈춘다. 오버레이를 고친다.
- `--adr-dir`, `--archive-dir-name`, `--flat`, `--index` 를 주면 그 값이 오버레이보다 앞선다. 오버레이 없이 한 번 다른 폴더를 볼 때만 쓴다.
- `$BASE` 는 작업 지시서의 base 브랜치(`origin/<base>`)다. review-fix 는 그 PR 의 base 브랜치다. 둘 다 없으면 `git symbolic-ref --short refs/remotes/origin/HEAD` 다.

```bash
# cwd: 대상 저장소 루트
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" write-index          # 색인 생성을 켠 저장소에서 ADR 을 바꿨을 때
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
```

결정 전체를 대체할 때는 `supersede` 를 쓴다. status, 대체 표시, 보관 폴더 이동, 경로가 같은 링크 고침, 생성을 켠 색인의 재작성, `check` 를 이 명령이 한다. 절차는 [ADR 규칙의 대체와 이동](../../technical-design/references/adr-rules.md#대체와-이동)이 소유한다.

```bash
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" supersede <옛 경로> --by <새 경로>
```

`PR 밖 위반:` 의 뜻과 귀속 규칙은 검사기 머리 주석이 소유한다. 부르는 스킬은 그 아래 줄을 고치지 않는다.
링크 없는 ADR 식별자(`ADR_UNLINKED`)는 후보 경로를 보고 작성자가 링크를 건다. 검사기는 본문을 고치지 않는다.
색인 생성을 켠 저장소는 `INDEX.md` 를 직접 고치지 않고 `write-index` 를 다시 돌린다.

## 스크립트가 직접 읽는 값

아래 값은 인자로 넘기지 않는다. 스크립트가 위 탐색 순서로 오버레이를 찾아 행 이름으로 읽는다.
값을 오버레이에 두면 단계마다 인자를 챙기지 않아도 저장소 검사가 그 단계에서 돈다.
표가 어느 절에 있든 첫 칸이 아래 이름인 행을 읽는다. 적지 않으면 그 검사를 하지 않거나 기본값을 쓴다.

| 값 | 둘 오버레이 | 형식 | 예 | 읽는 스크립트 |
| --- | --- | --- | --- | --- |
| PR 변경 파일 상한 | plan | 정수, 또는 `<JSON 파일>#<키.키>` | `` `.github/pr-size.json#grades.B.files` `` | `verify_task.ts`. 기본 기준 40개 대신 쓴다 |
| 파일 길이 상한 | plan | 정수, 또는 `<JSON 파일>#<키.키>` | `` `600` `` | `verify_task.ts` |
| PR 줄 수 상한 | plan | 정수, `<JSON 파일>#<키.키>`, 또는 `<JS·TS 파일>#<상수 이름>` | `` `scripts/pr/pr-size.mjs#MAX_LINES` `` | `verify_task.ts`. 운영 코드 추정 줄 수와 비교한다 |
| PR 줄 수 운영 코드 | plan | 저장소 루트 기준 glob 을 인라인 코드로 나열한다 | `` `services/shop/skills/*/SKILL.md` `` | `verify_task.ts`. 문서나 테스트로 보일 파일을 운영 코드로 센다 |
| 파일 길이 대상 | plan | 인라인 코드로 적은 glob 목록. `/` 없는 패턴은 파일 이름에 맞춘다 | `` `*.java` `` | `verify_task.ts`. 없으면 코드 파일 전부다 |
| 패키지 클래스 상한 | plan | 정수, 또는 `<JSON 파일>#<키.키>` | `` `25` `` | `verify_task.ts`. 「패키지 클래스 대상」 과 함께 적는다 |
| 패키지 클래스 대상 | plan | 인라인 코드로 적은 glob 목록. `/` 없는 패턴은 파일 이름에 맞춘다 | `` `backend/src/main/java/**/application/*.java` `` | `verify_task.ts`. 없으면 패키지 클래스 수를 보지 않는다 |
| PR 크기 예외 | plan | 저장소의 크기 예외 규칙을 가리키는 링크나 한 문장 | `` [크기 예외](../docs/contributing/pull-request.md#pr-크기) `` | critic 이 읽는다([critic 계약](../../implementation/references/role-critic.md) 7) |
| 문서 검사 명령 | spec 또는 technical-design | 인라인 코드 하나가 명령 하나다. 저장소 루트에서 실행한다 | `` `scripts/verify.sh docs` `` | `run_doc_checks.ts`. technical-design 은 자기 오버레이에 없으면 spec 오버레이를 읽는다 |
| 생성 파일 | plan | 저장소 루트 기준 glob 을 인라인 코드로 나열한다 | `` `docs/adr/INDEX.md` `generated/**/*.json` `` | `verify_task.ts --staged` 의 범위 밖 검사 |
| 계약 검증 규칙 | plan | 저장소 루트 기준 JSON 파일 경로 | `` `.claude/contract-checks.json` `` | `verify_task.ts` 의 phase 검증 명령 검사 |
| 느린 e2e | plan | 저장소 루트 기준 glob 을 인라인 코드로 나열한다 | `` `web/browser/**/*.spec.ts` `tests/service_test.py` `` | `verify_task.ts` 의 중간 phase 테스트 실행 대조. 없으면 아래 기본값을 쓴다 |
| 통합 테스트 표지 | plan | 표지를 인라인 코드로 나열한다 | `` `@IntegrationTest` `` | `verify_task.ts` 의 일반 Gradle test 필터 경고 |
| 테스트 실행기 | plan | 저장소 테스트 실행 명령의 접두를 인라인 코드로 적는다. 접두 뒤 인자는 실행 범위 경로이고, 생략하면 전체 테스트를 실행한다 | `` `<도구> slot heavy -- node tools/verify/check/local-test-run.ts` 뒤의 인자 `` | `verify_task.ts`. 선언된 접두가 phase 의 검증 명령과 일치하면 테스트 실행기로 인정하고 경로 인자로 테스트 범위를 대조한다. 접두가 `node --test` 같은 기본 실행기면 그 실행기의 인자 판정을 쓴다. `--help`, `--dry-run` 은 등록 여부와 관계없이 테스트로 세지 않는다 |
| 크기 검사 스크립트 | plan | 저장소 루트 기준 스크립트 경로를 인라인 코드로 적는다. 인라인 코드 하나가 스크립트 하나다 | `` `scripts/check-plan-size.sh` `` | `verify_task.ts`. 계획 폴더를 인자로 부르고, 표준 출력의 각 줄을 경고로 낸다. 계약은 [크기 검사 스크립트](#크기-검사-스크립트) 가 정한다 |

크기 기준은 원본 설정 파일이 따로 있으면 `<JSON 파일>#<키>` 로 가리킨다. 숫자를 오버레이에 옮겨 적으면 원본만 바뀌었을 때 두 값이 어긋난다.
「PR 변경 파일 상한」 이 있으면 저장소의 크기 측정처럼 계획 폴더만 빼고 변경 파일을 모두 센다.
PR 변경 파일 상한, 파일 길이 상한, PR 줄 수 상한, 패키지 클래스 상한과 함께 읽는 대상 행은 크기 검사 스크립트와 같이 계획 폴더 이름으로 오버레이를 고른다. `tasks/fe-plan027-login` 은 첫 폴더가 아니라 계획 이름의 접두사로 하위 프로젝트를 정한다.
「파일 길이 상한」 은 `수정` 행의 파일이 상한의 95% 이상이면 경고한다. 구현이 줄을 더하면 저장소 검사가 실패하므로, 새 파일로 나눌지 계획에서 정하게 한다.
「패키지 클래스 상한」 은 저장소의 구조 테스트(ArchUnit 의 패키지 클래스 수 규칙 같은 것)가 막는 폴더 하나의 클래스 수다. 「패키지 클래스 대상」 에 맞는 파일 하나를 클래스 하나로 센다. 신규 파일이 들어갈 폴더마다 지금 파일 수에 신규 파일 수를 더하고 삭제 파일 수를 빼서, 상한을 넘으면 경고한다. 파일 수는 클래스 수의 추정이라 위반으로 막지 않는다.
「PR 줄 수 상한」 은 저장소가 PR 의 운영 코드 줄 수(테스트와 문서 제외)를 막는 값이다. 크기 검사 스크립트가 상한을 `const 이름 = 정수` 로 두면 `<JS·TS 파일>#<상수 이름>` 으로 가리킨다. 추정 방식과 결과는 [plan 크기](plan-size.md#줄-수-추정)가 정한다.

```markdown
## 저장소 검사

| 값 | 값 |
| --- | --- |
| PR 변경 파일 상한 | `.github/pr-size.json#grades.B.files` |
| 파일 길이 상한 | `600` |
| 파일 길이 대상 | `*.java` |
| PR 줄 수 상한 | `scripts/pr/pr-size.mjs#MAX_LINES` |
| 문서 검사 명령 | `scripts/verify.sh docs` |
```

### 계획 검사의 저장소별 규칙

plan 오버레이에 필요한 행만 추가한다. `느린 e2e` 는 값이 없으면 아래 기본값을 쓰고, 다른 값은 없으면 해당 검사를 하지 않는다. 하위 프로젝트가 있으면 변경 경로의 오버레이를 먼저 읽으며, glob 과 JSON 안 경로도 저장소 루트 기준이다.

```markdown
| 값 | 값 |
| --- | --- |
| 생성 파일 | `docs/adr/INDEX.md` `generated/**/*.json` |
| 느린 e2e | `web/browser/**/*.spec.ts` `tests/service_test.py` |
| 계약 검증 규칙 | `.claude/contract-checks.json` |
| 통합 테스트 표지 | `@IntegrationTest` `@Tag("integration")` |
```

`계약 검증 규칙` 이 가리키는 JSON 은 아래 배열이다. `files` 에 맞는 변경 파일이 있으면 같은 phase 의 검증 셸 블록에 `commands` 중 하나가 있어야 한다. 명령과 인자를 토큰으로 대조하며, 주석·산문·echo 안의 문자열은 실행 명령으로 세지 않는다. 규칙을 여러 개 적으면 해당하는 규칙을 모두 만족해야 한다.

```json
[
  {
    "files": ["contracts/**/*.yaml"],
    "commands": ["scripts/verify.sh contracts", "scripts/verify.sh backend"]
  }
]
```

`생성 파일` 은 목록에 없는 생성 결과의 범위 밖 위반만 제외한다. 표에 명시한 파일의 변경 종류나 신규 테스트 누락은 면제하지 않는다.
`통합 테스트 표지` 는 기존 Java·Kotlin 파일의 표지를 읽고, 일반 Gradle `test --tests` 필터가 그 클래스를 고르면 0건 실행 가능성을 경고한다. 실제 제외 설정이나 아직 만들지 않은 테스트는 작성자가 확인한다. 검사기는 명령을 실행하지 않는다.

`느린 e2e` 는 마지막이 아닌 phase 에서 작업 항목의 테스트와 실행 명령을 대조할 때만 제외한다. 테스트 작성과 같은 phase 의 다른 테스트 실행은 그대로 필요하다. 마지막 phase 는 예외 없이 대조하며, 앞 phase 에서 실행을 미룬 느린 e2e 도 변경 표에 다시 적었는지와 관계없이 대조한다.
브라우저나 외부 서비스가 필요한 테스트를 경로로 구분하는 기본값은 `**/e2e/**/*.spec.*`, `**/e2e/**/*.test.*`, `**/playwright/**/*.spec.*`, `**/playwright/**/*.test.*`, `**/*.e2e.*` 다. 실제 의존 여부나 Playwright 설정은 읽지 않는다. 다른 폴더나 이름을 쓰면 오버레이에 범위를 적는다.
설정한 목록은 기본값을 대체한다. `| 느린 e2e | 없음 |` 으로 적으면 기본값을 끄고 모든 테스트를 각 phase 에서 대조한다(`없음` 을 인라인 코드로 써도 같다). 하위 프로젝트 값이 루트 값보다 우선하며 모든 glob 은 저장소 루트 기준이다. 실행 대상 테스트인지 구분하는 기존 규칙은 바꾸지 않는다.

`없음` 을 단독으로 쓴 경우를 빼고, 설정 조각에 `/` 나 `*` 가 없으면 잘못 적었을 가능성을 경고한다. 경고가 나도 설정한 목록을 그대로 적용하므로 경로를 확인해 고친다. 같은 설정 조각은 한 번만 경고한다.

### 크기 검사 스크립트

계획 검사가 저장소의 정적 크기 검사(파일 길이, 메서드 길이, 레코드 칸 수 같은 것)를 언어와 상관없이 부르게 하는 자리다. core 는 검사 내용을 알지 못하고, 저장소가 스크립트로 구현한다.
읽을 오버레이는 계획 폴더 이름으로 정한다. `tasks/fe-plan027-login` 의 계획 이름은 `fe-plan027-login` 이고, 그 접두사와 맞는 하위 프로젝트 오버레이를 먼저 읽는다. 접두사가 없으면 계획 폴더 경로로 고른다.

오버레이에는 이렇게 적는다.

```markdown
| 값 | 값 |
| --- | --- |
| 크기 검사 스크립트 | `scripts/check-plan-size.sh` |
```

| 항목 | 계약 |
| --- | --- |
| 호출 | 작업 디렉터리는 저장소 루트다. 확장자가 `.ts`, `.js`, `.mjs`, `.cjs` 이면 `node <스크립트> <계획 폴더>` 이고, 그 외는 `bash <스크립트> <계획 폴더>` 다 |
| 인자 | 저장소 루트 기준 계획 폴더 하나다. 예는 `tasks/plan027-login` 이다 |
| 종료 코드 0 | 검사를 마쳤다. 표준 출력의 빈 줄이 아닌 한 줄이 경고 하나다. 경고가 없으면 출력이 없다 |
| 0 이 아닌 종료 코드 | 검사를 마치지 못했다. 표준 출력의 경고는 그대로 내고, 마치지 못한 사실도 경고 한 줄로 남긴다 |
| 위반 | 만들지 않는다. 계획 검사의 종료 코드는 바꾸지 않는다 |
| 경로 | 절대 경로와 `..` 는 실행하지 않고 경고한다. 파일이 없어도 같다 |
| 구현 후 검사 | `--audit` 에서는 부르지 않는다 |

스크립트는 계획 폴더의 phase 와 저장소의 현재 파일을 읽어 상한을 넘을 항만 한 줄로 낸다. Java 전용 판정은 이 스크립트에 두고 core 에는 넣지 않는다.
