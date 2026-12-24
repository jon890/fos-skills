---
name: implementation
description: |
  plan 이 만든 계획을 구현하고 개발 테스트 결과를 넘긴다.
  "task 실행해줘", "phase 실행", "agent team 으로 빌드", "implementation" 요청에 쓴다.
  기능 계획의 독립 리뷰와 인수 검증은 verify 가 맡고, PR 과 머지는 이 스킬을 부른 쪽이 정한다. 스펙 없는 계획은 리뷰와 PR 까지 맡는다.
metadata:
  version: "0.12.0"
---
# implementation

**목표: 계획한 요구사항을 구현하고 개발 검증 증거와 함께 verify 에 넘긴다.**

`index.json` 에 `spec` 필드가 없는 계획과 task 없이 리뷰부터 도는 요청은 [스펙 없는 계획 절차](references/no-spec-workflow.md)로 이어 간다. 계획이 없는 새 기능은 plan 으로 돌린다.
기준 브랜치, 검증 명령, 작업 공간 규칙은 [레포 설정 탐색](../plan/references/monorepo.md)으로 찾고, 단계 사이에 넘기는 것은 [단계 인계](../spec/references/feature-docs.md)를 따른다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 사전 확인 | 중복 실행이 없고, 계획 브랜치의 분리된 작업 공간이 있다 | `scripts/plan_precheck.ts` |
| 2 | 읽기와 실행 방식 | 스펙, 설계, phase 를 읽었고 직접 구현할지 맡길지 정했다 | [`team-spawn.md`](references/team-spawn.md), [`role-executor.md`](references/role-executor.md), [`executor-routing.md`](references/executor-routing.md) |
| 3 | phase 구현 | phase 마다 테스트가 통과했고, `verify_task.ts --staged` 종료 코드가 0 이며, 한 커밋으로 끝났다 | |
| 4 | 누적 개발 검증 | 누적 변경에 저장소의 개발 검증 명령 종료 코드가 0 이다 | |
| 5 | 인계 | 아래 인계 블록의 항목이 모두 채워졌다 | |

막히면 돌려보낸다. 요구사항 문제와 새 사용자 결정은 spec, 구조 문제는 technical-design, 계획 결함은 plan 이다.

## 1. 사전 확인

```bash
# cwd: 대상 작업 공간 루트. $SKILL_DIR 은 implementation 번들, $PLAN_SKILL_DIR 은 형제 plan 번들($SKILL_DIR/../plan)
# $PLAN 은 계획 디렉터리 이름, $TASKS_DIR 은 인계된 계획 전체 경로의 부모(새 기능은 <기능 폴더>/tasks)
node "$SKILL_DIR/scripts/plan_precheck.ts" "$PLAN" --repo "$REPO" --base "$BASE_BRANCH" --branch "$BRANCH" --tasks-dir "$TASKS_DIR" --docs-dir "$DOCS_DIR" --json
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" "$PLAN" --tasks-dir "$TASKS_DIR"
```

일부 phase 가 이미 구현됐거나 verify 에서 돌아온 작업이면 첫 명령에 `--resume`, 둘째 명령에 `--audit` 를 붙인다.
기존 커밋과 `current_phase` 를 대조해 남은 phase 나 지적받은 부분만 이어 간다. 완료, 중단, 삭제된 계획은 재개하지 않는다.

## 2. 읽기와 실행 방식

**기본은 이 세션이 직접 구현한다(사용자 결정 2026-12-22).** [executor 계약](references/role-executor.md)의 구현 범위, 테스트, 중단 조건을 그대로 따른다.
아래 가운데 하나일 때만 하위 에이전트(executor)에게 phase 를 맡기고, 그때 [팀원 위임 계약](references/team-spawn.md)을 읽는다.

- [나란히 돌리는 조건](references/executor-routing.md#phase-를-나란히-돌리는-조건)을 채운 phase 들을 동시에 돌린다.
- 읽고 고칠 양이 커서 이 세션의 대화에 다 담기지 않는다.
- 사용자가 이 세션과 다른 모델이나 등급을 지정했다. 지정한 대로 띄운다.

직접 구현할 때도 [실행 형태](references/executor-routing.md#1-실행-형태를-판정한다)를 판정한다. `HIGH_RISK` phase 인데 이 세션의 모델이 `deep` 등급이 아니면 위험을 한 줄로 알린다.

executor 는 플러그인 에이전트 타입이 없다. `oh-my-claudecode:executor` 를 고르지 않는다. [executor 계약](references/role-executor.md)을 넘기고 등급은 [실행 등급](references/executor-routing.md)으로 정한다.
plan 의 critic 결과를 실행 형태의 근거로 쓴다. 없으면 구현 전에 plan 에서 검토하게 한다.

## 3. phase 구현

phase 는 기본으로 순서대로 실행하고, team-lead 가 변경 파일을 대조해 phase 마다 커밋 하나로 끝낸다.
버그 수정은 증상을 재현하는 테스트가 수정 전에 실패하고 수정 후에 통과하는지 확인한다.

```bash
# $PHASE_FILE 은 phase 파일의 절대경로나 저장소 루트 기준 경로다. 저장소 밖 계획은 절대경로로 준다
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" --staged "$PHASE_FILE"
```

- 다음 phase 번호를 `current_phase` 에 적어 같은 커밋에 넣는다. 마지막 phase 뒤에는 값을 그대로 두고 인계에 구현 완료를 적는다. `completed` 표시와 계획서 정리는 이 스킬을 부른 쪽이 맡는다.
- 이 검사는 앞 커밋을 합쳐 보지 않는다. 계획 메타데이터만 고친 커밋이 통과한 것은 phase 구현 완료가 아니다.
- 도메인 규칙이 바뀌면 코드, 프롬프트, 설정, 평가 사례와 같은 PR 에서 도메인 문서와 출력 계약을 고친다([문서 소유권의 「단계별 책임」](../spec/references/document-ownership.md#단계별-책임)).
- ADR 이 필요한 변경은 합의한 기록과 현재 원본을 함께 반영한다([결정 기록의 단계별 책임](../spec/references/document-ownership.md#결정-기록의-단계별-책임)).
- `docs/features/**/{spec,design}.md` 를 고쳤으면 커밋 전에 `node "$PLAN_SKILL_DIR/scripts/check_feature.ts" "$SPEC" --design "$DESIGN" --base "$BASE"` 를 통과시킨다. `$BASE` 는 PR 의 기준 브랜치(보통 `origin/main`)다.
  설계가 없으면 `--design` 을 빼고, 설계가 스펙 안에 있으면 두 인자에 같은 경로를 준다.

## 4. 누적 개발 검증

누적 변경에 저장소의 개발 검증 명령을 실행하고, 실패는 여기서 고친다.
[바뀐 사실과 맞출 문서](../spec/references/project-docs.md#바뀐-사실과-맞출-문서)를 대조해 빠진 문서를 고치고, 문서 검사를 통과시킨다. `PR 밖 위반:` 아래 줄은 고치지 않는다.

```bash
node "$PLAN_SKILL_DIR/scripts/adr-docs.ts" check --changed-since "$BASE"
```

push, 원격 접속이나 배포가 필요한 명령은 [verify 의 완료 기준](../verify/SKILL.md#완료-기준)으로 실행 시점과 기대값을 대조해 인계한다. 실행하지 않은 검증은 미실행으로 기록한다.

## 5. 인계

남은 executor 를 정리하고 아래를 이 스킬을 부른 쪽에 보낸다. 작업 공간과 계획서는 verify 가 쓸 수 있게 남긴다. 계획의 보존과 삭제는 [계획 수명 규칙](../plan/references/plan-lifecycle.md)이 소유한다.

```text
완료: 구현과 개발 검증 (기능 인수 완료는 아님)
스펙 / 기술 설계: <경로>
plan / 인수 검증 계획: <경로>, 요구사항: <ID 목록>
작업 공간: <절대경로>
기준 브랜치 / 검증 커밋: <값>
변경 파일: <목록>
개발 검증: <명령과 결과>
원격 검증과 남은 것: <선행 조건, 명령, 기대값 또는 없음>
저장소 규칙 후보: <일반화한 규칙 한 줄과 제안하는 넣을 곳> | 없음
다음: verify
```

- 저장소 규칙 후보의 기준은 [`step-finish.md`](references/step-finish.md) 의 「반복될 실패를 후보로 적는다」 가 소유한다.
- 직접 구현했는지 하위 에이전트에게 맡겼는지 함께 보고한다. 독립 검토를 실행하지 못한 것을 자기 점검으로 통과 처리하지 않는다.
- 실패하면 이유와 돌아갈 단계를 회신한다.
- 코디네이터가 띄운 worker 는 이 결과를 중간 진행으로 보내고 검증, PR, 머지까지 코디네이터의 지시를 따른다.
