# Task 생성 가이드

검증 명령과 레이어 구조, `docs/` 와 `tasks/` 의 실제 경로는 레포 설정이 정한다. 찾는 순서는 [`monorepo.md`](monorepo.md) 에 있다.

**phase 는 이 대화를 전혀 보지 못한 구현자가 읽는다.** 「여기서 정한 대로」 처럼 대화에 기대는 표현을 남기지 않는다.
인수 조건(스펙 없는 계획이면 사용자의 원래 요청과 성공 기준)은 phase 를 실행한 뒤 관측할 결과로, 반복 함정은 작업 항목으로 옮긴다.
설계의 검증 전략에 `확인할 예외` 가 있으면 이번 PR 이 맡은 요구사항 번호의 줄을 모두 phase 의 테스트나 인수 검증 계획에 배정한다.

반복 함정 목록은 레포 설정이 지정한 경로, 지정이 없으면 `docs/pitfalls/` 다. 둘 다 없으면 건너뛴다.
이 스킬은 그 목록에 새로 쓰지 않는다. 항목을 저장소 규칙으로 옮기는 일은 `docs-consolidate` 가 [`rule-placement.md`](rule-placement.md) 에 따라 한다.

## 다른 저장소의 스펙

스펙이 다른 저장소에 있으면 `spec` 칸과 `check_feature.ts` 의 스펙 인자에 `<저장소 이름>:<경로>@<커밋 SHA>` 를 적는다. `design` 칸도 같은 꼴을 받는다.
예: `"spec": "fos-assistant:docs/features/budget-sync/spec.md@3f2a9c1"`. 저장소는 주 checkout 과 같은 폴더에 있는 그 이름의 폴더다.

스펙을 gitignore 폴더로 복사해 그 경로를 적지 않는다. 커밋되지 않은 경로라 다른 worker 가 재현하지 못한다.

## 기능 계획 경로

새 기능은 `<스펙의 부모>/tasks/<목적이 드러나는 이름>/` 아래 index 와 phase 를 만든다. 전역 번호는 쓰지 않는다.
예: `docs/features/job-cancel/tasks/cancel-api/`. `name` 은 `cancel-api`, 브랜치는 `feat/job-cancel-cancel-api` 처럼 기능과 계획을 함께 넣는다.
명령에는 `PLAN=cancel-api`, `TASKS_DIR=docs/features/job-cancel/tasks` 를 전달한다. 인계에는 저장소 상대경로인 계획 전체 경로를 남긴다.

- 명시한 기존 계획 경로나 오버레이 경로는 그대로 쓴다. 기존 계획의 위치와 ID 를 일괄로 바꾸지 않는다.
- worker 는 자기 계획 폴더만 갱신한다. 기능 전체 진행용 index 는 만들지 않는다.
- 계획 폴더는 PR 을 머지하기 전에 지운다. 자리와 검사 명령은 [`plan-lifecycle.md`](plan-lifecycle.md) 의 「계획 폴더의 자리와 머지 전 검사」 가 정한다.

## 기존 계획과 기능 없는 작업의 번호

**새 기능 계획에는 쓰지 않는다.** 기능에 속하지 않는 작업(이전, 정리)과 기존 배치의 계획은 `tasks/{접두사}plan{N}-<kebab-slug>/` 아래에 만든다.
접두사, tasks 경로, 이름 형식은 레포 설정이 정하고, 지정이 없으면 접두사 없이 `tasks/` 다.

번호는 로컬 `tasks/` 만 보고 정하지 않는다. 머지되지 않은 브랜치와 지운 계획서가 쓴 번호도 다시 쓰지 않으므로 스크립트가 낸 마지막 줄의 번호를 쓴다.

```bash
# cwd: 타깃 레포 root. 옵션은 접두사가 있으면 --prefix, 이름이 plan{N} 형식이 아니면 --name-regex 하나만 준다
node "$SKILL_DIR/scripts/plan_number.ts" --tasks-dir tasks --prefix fe-
node "$SKILL_DIR/scripts/plan_number.ts" --tasks-dir tasks --name-regex 'area-(\d{3})-'
```

종료 코드 2 와 `--allow-empty` 의 뜻은 스크립트 머리 주석에 있다. `PR 이력을 보지 못했다` 가 나오면 `gh` 인증을 고치고 다시 돌린다.

**plan 브랜치 이름은 `{접두사}plan{N}-{slug}` 나 `plan/{접두사}{N}-{slug}` 로 짓는다.**
squash 머지 뒤에는 git 이력에 계획서가 남지 않아 스크립트가 PR 의 브랜치 이름에서 번호를 읽는다. 다른 형식은 읽지 못한다.

## index.json 스키마

[index 양식](../templates/index.json)을 채운다. 기능 없는 작업은 `spec`, `design`, `requirements`, `verification_plan` 을 생략한다.
`spec` 과 `design` 은 저장소 루트 기준, `verification_plan` 은 계획 폴더 기준 경로다. 각 phase 는 맡은 요구사항 ID 를 `requirements` 와 컨텍스트에 적는다.
`pr_scope`, `deferred`, `size_exception` 은 [`plan-size.md`](plan-size.md) 가 소유한다.

아래 필드는 해당할 때만 쓴다.

| 필드 | 쓰는 때 | 값 |
| --- | --- | --- |
| `plan_commit_requirements` | 계획 단계에서 쓴 ADR 등 문서만으로 충족하는 요구사항이 있다 | `{"REQ2": "docs/adr/choice.md"}`. 그 ID 는 phase 에 배정하지 않아도 되지만 인수 검증 계획에는 넣는다. 검사기는 문서의 존재만 보고, 내용은 critic 과 verify 가 대조한다 |
| `prerequisite_for` | 런타임 올리기처럼 요구사항을 하나도 맡지 않는 선행 PR 이다 | 선행 PR 인 이유 한 문장. `requirements` 를 비우고 `verification_plan` 과 `plan_commit_requirements` 는 쓰지 않는다 |

## 문서 영향과 ADR

**기능의 구조 결정은 technical-design 이 소유한다.** 이 절은 이번 PR 이 전역 문서(흐름, 코드 구조, 데이터 스키마)나 ADR 을 실제로 바꿀 때만 적용한다.
공유 경계나 정책 결정이 열려 있으면 technical-design 으로 돌아가 먼저 해결한다. phase 로 미루지 않는다.

- 없는 문서는 이번 변경이 그 내용을 실제로 소유할 때만 만든다. `docs/code-architecture.md` 를 만들거나 고칠 때는 [예시](examples/code-architecture.md)를 따른다.
- ADR 을 만들거나 대체하면 확정한 결정, 종류, 현재 원본, 문서 변경과 확인 사례를 작업에 넣고, [ADR 규칙](../../technical-design/references/adr-rules.md)의 양식과 검사 명령을 따른다.

### 계획서를 가리키지 않는다

`docs/` 와 코드는 계획서보다 오래 남는다. 계획서는 [계획 수명 규칙](plan-lifecycle.md)에 따라 지우므로, 번호로 가리키면 깨진 참조가 된다.

- **기본은 아무것도 적지 않는다.** 무엇이 언제 왜 바뀌었는지는 git 이력이 추적한다.
- 결정의 근거가 필요하면 ADR 번호, 변경의 이력이 필요하면 PR 번호를 적는다. 시간 순서가 필요하면 날짜를 적는다.
- 커밋 SHA 는 적지 않는다. rebase 와 squash 로 값이 바뀐다.
- 계획서에만 있는 내용은 책임 문서로 옮긴다. 그래야 계획서를 지울 수 있다.

## 인수 검증 계획

[검증 계획 양식](../templates/verification-plan.md)을 구현 전에 채운다. 기본 파일은 `verification-plan.md` 이고, 작은 계획은 한 phase 의 `## 인수 검증 계획` 절에 쓰고 `verification_plan` 이 그 phase 를 가리키게 한다.

- phase 의 검증은 개발 테스트이고, 인수 검증 계획은 verify 가 확인할 동작이다. 이미 테스트가 절차를 표현하면 내용을 복제하지 않고 경로와 명령을 참조한다.
- 이번 PR 의 요구사항마다 사례를 둔다. 요구사항 칸에는 쉼표로 여러 ID 를 적을 수 있다.
- 검증 환경과 시점은 [verify 의 완료 기준](../../verify/SKILL.md#완료-기준)으로 고른다.
- `remote-verification.md` 가 있으면 해당 행을 참조하고 조건과 접속 절차를 두 벌 만들지 않는다.
- 결과는 여기 쓰지 않는다. verify 의 결과 양식으로 PR 에 남긴다.

## phase 파일 작성 규칙

[phase 양식](../templates/phase.md)을 따른다.

**phase 하나는 테스트까지 통과한 커밋 하나로 끝낸다.** 한 사람이 한 번에 끝낼 수 있는 크기로 두고, 그 동작의 테스트를 같은 phase 에서 만들거나 고쳐 「검증」 절에서 실행한다.
클래스 이름만 바꾸는 것처럼 동작이 같아 새 테스트가 필요 없으면 phase 에 `**테스트 예외**: <사유>` 줄을 둔다. 기존 테스트 실행 명령은 그대로 적는다.
여러 phase 에 걸친 이전은 중간 커밋에서도 호출부의 동작이 이전과 같아야 한다.

**「검증」 절에는 작업 공간에서 커밋 전에 끝나는 검증만 둔다.** push, 배포, 원격 접속이 있어야 끝나는 검증은 실패를 고친 커밋이 phase 밖에 생기므로 「원격 검증 목록」 에 모은다.

**느린 e2e 테스트는 마지막 phase 의 「검증」 절에서만 돌린다.** 앞 phase 에는 e2e 가 아닌 그 phase 의 테스트를 두고, 미룬 e2e 실행 명령은 마지막 phase 에 넣는다.
느린 e2e 의 범위는 [레포 설정](monorepo.md#계획-검사의-저장소별-규칙)의 `느린 e2e` 행이 정한다.

### 변경 파일 작성

작업 항목이 바꾸는 파일을 「변경 파일」 표에 모은다. `implementation` 이 커밋 전에 이 표를 staged 파일과 대조한다. 어긋난 행은 검사기가 고칠 방법과 함께 알린다.

- 경로는 저장소 루트 기준이고 `.../` 로 생략하지 않는다. phase 안의 Markdown 링크만 phase 파일 위치 기준이다.
- 종류는 `신규`, `수정`, `삭제` 다. 여러 파일은 glob 으로 적고, 도구가 만드는 파일처럼 신규와 수정이 섞이는 glob 행에는 `신규/수정` 을 쓴다.
- 근거 문서 갱신은 넣는다. 4단계에서 이미 쓴 `docs/` 파일은 계획 커밋에 들어가므로 넣지 않는다.
- 계획 폴더의 `index.json`, `verification-plan.md`, `phase-*.md` 는 넣지 않아도 된다. 도구가 만든 색인은 레포 설정의 `생성 파일` 로 뺄 수 있다.
- 아직 머지되지 않은 다른 계획이 만들 파일을 고쳐야 하면 위반이 나온다. 그 계획이 머지된 뒤 rebase 하면 사라진다.

### 원격 검증 목록

push, 배포, 원격 호스트 접속이 있어야 끝나는 검증은 계획 폴더의 `remote-verification.md` 에 모은다. `index.json` 의 `phases` 에 넣지 않고, 원격 검증이 없으면 만들지 않는다.

```markdown
# 원격 검증

| 선행 조건 | 시점 | 실행 위치 | 명령 | 기대값 |
|---|---|---|---|---|
| 없음 | PR 전 | app | 읽기 전용 배치 비용 측정 절차 | 전체 배치 비용이 기준 이하 |
| 배포 | PR 뒤 | app | 오버레이에서 정한 실제 결제 정산 결과 조회 | 승인 금액과 정산 금액 일치 |
```

- **선행 조건**은 `없음`, `push`, `머지`, `배포` 가운데 하나로 시작한다. 원격 데이터를 읽기만 하는 측정은 이번 코드가 원격에 있을 필요가 없어 `없음` 이다.
- **시점**이 `PR 전` 인 항목은 PR 을 만들기 전에 verify(스펙 없는 계획은 [그 절차](../../implementation/references/no-spec-workflow.md)의 team-lead)가 확인한다.
  원격 상태를 바꾸지 않는 읽기 전용 명령만 둔다. 상태를 바꾸는 확인처럼 사람이 시점을 골라야 하면 `PR 뒤` 로 적는다.
- **명령**에는 절차 이름이나 저장소 스크립트만, **실행 위치**에는 저장소 이름만 적는다. 접속 대상, 서버 경로와 운영 값은 공개 계획서에 옮기지 않는다.

### 검사기와 작성자가 확인할 범위

검사 항목과 고칠 방법은 `verify_task.ts` 의 출력과 머리 주석에 있다. 검사기는 계획에 적힌 명령을 실행하지 않으므로 아래는 작성자가 확인한다.

- 저장소 전체 명령이나 검사 스크립트를 검증에 쓰면, 그 명령이 이 phase 의 테스트를 실제로 고르고 실패를 종료 코드로 내는지 열어 본다.
- 테스트에 필요한 환경값은 phase 마다 전부 적는다. 구현자는 그 phase 만 읽는다.
- 스키마, 테이블, 설정의 개수를 상수로 단언하는 기존 테스트가 이 변경으로 깨지면 변경 파일 표와 작업 항목에 넣는다.
- 시그니처를 바꾸면 하위 클래스와 호출부를 변경 파일에 넣는다. 작업 항목에 `save()` 처럼 호출 형태로 적으면 검사기가 빠진 호출 파일을 경고한다.
- 새로 만드는 설정 키와 멱등 키가 기존 값과 겹치지 않는지 `git grep` 으로 본다. 같으면 서로 덮어쓴다.
- 한국어 문서를 고치면 `node "$KOREAN_CHECK_DIR/scripts/check.ts" --diff "$BASE" -- FILE`, 새로 만들면 `check.ts FILE` 을 검증에 넣는다. `$KOREAN_CHECK_DIR` 은 korean-check 스킬 경로다.
- 검사기가 모르는 대기열 도구로 명령을 감쌌으면(`<도구> slot heavy|mem`, `heavy-slot`, `mem-gate` 는 안다) 환경 변수 `PLAN_COMMAND_WRAPPERS="queue run,throttle"` 처럼 접두를 알려 준다.

## task 를 만든 직후 검사한다

구현 전에 돌려 종료 코드 0 을 확인한다. 새 기능 계획이면 [`SKILL.md`](../SKILL.md) 5단계처럼 `--require-verification` 을 더한다.
구현한 뒤에 계획서를 검사할 때는 `--audit` 를 붙인다. 붙이지 않으면 「신규」 파일이 이미 있어 위반으로 센다.

```bash
# cwd: 타깃 레포 root. $PLAN 은 plan9-db-backup 같은 디렉터리 이름이다
node "$SKILL_DIR/scripts/verify_task.ts" "$PLAN" --tasks-dir "${TASKS_DIR:-tasks}"
```

대조하지 못한 경로와 검증 범위는 보고에 남긴다. 합의한 범위나 결정을 바꿔야 풀리는 위반은 spec 으로 돌려보내고, 스펙 없는 계획이면 선택지를 붙여 사용자에게 묻는다.
