---
name: implementation
description: |
  plan 이 만든 기능 계획을 구현하고 개발 테스트 결과를 넘긴다.
  "task 실행해줘", "phase 실행", "agent team 으로 빌드", "implementation" 요청에 쓴다.
  독립 리뷰와 인수 검증은 verify 가 맡고, 기능 계획의 PR 과 머지와 정리는 이 스킬을 부른 쪽이 정한다.
  스펙 없는 계획은 리뷰와 PR 까지 맡는다.
metadata:
  version: "0.10.20"
---
# implementation

**목표: 계획한 요구사항을 구현하고 개발 검증 증거와 함께 verify 에 넘긴다.**

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 사전 확인 | `plan_precheck.ts` 가 중복 실행을 찾지 못했고, 계획 브랜치의 분리된 작업 공간이 있다. 이어 하는 작업이면 `current_phase` 와 기존 커밋을 대조했다 | `scripts/plan_precheck.ts` |
| 2 | 읽기와 위임 | 스펙·설계·phase 를 읽었고 executor 에게 맡길지 순차로 할지 정했다 | [`team-spawn.md`](references/team-spawn.md), [`role-executor.md`](references/role-executor.md), [`executor-routing.md`](references/executor-routing.md) |
| 3 | phase 구현 | phase 마다 phase 테스트가 통과했고, `verify_task.ts --staged` 종료 코드가 0 이며, 한 커밋으로 끝났다 | |
| 4 | 누적 개발 검증 | 누적 변경에 저장소의 개발 검증 명령 종료 코드가 0 이다 | |
| 5 | 인계 | 아래 인계 블록의 항목이 모두 채워졌다 | |

## 입력과 설정

plan 의 index.json 을 먼저 읽는다. `spec` 필드가 없는 계획과 task 없이 리뷰부터 도는 요청은
[스펙 없는 계획 절차](references/no-spec-workflow.md)로 이어 간다. 새 기능은 plan 으로 돌린다.
기능 계획은 [단계 인계](../spec/references/feature-docs.md), [레포 설정 탐색](../plan/references/monorepo.md)을 읽는다.
기준 브랜치, 검증 명령과 작업 공간 규칙은 설정 탐색으로 얻는다.

## 절차

번호는 위 개요 표의 단계와 같다.

1. `scripts/plan_precheck.ts` 로 중복 실행을 확인하고, 계획 브랜치의 분리된 작업 공간을 준비한다.
   처음 구현할 때는 기본 verify_task 검사를 쓴다. 일부 phase 가 이미 구현됐거나 verify 에서 돌아왔으면
   `--audit` 로 계획을 검사하고 기존 커밋과 `current_phase` 를 대조해 남은 phase 또는 지적받은 부분만 이어 간다.
   완료한 phase 를 처음부터 다시 실행하지 않는다. 각 phase 커밋에 다음 phase 를 `current_phase` 로 기록하고,
   모든 phase 구현 뒤에는 그 값을 유지한 채 인계에 구현 완료를 적는다. 최종 completed/계획서 정리는 이 스킬을 부른 쪽이 맡는다.
2. 스펙·설계와 phase 를 함께 읽는다. [팀원 위임 계약](references/team-spawn.md)에 따라 하위 에이전트가 있으면 executor 에게 phase 를 맡기고, 없으면 주 에이전트가 같은 계약으로 순차 구현한다.
   executor 는 플러그인 에이전트 타입이 없다. `oh-my-claudecode:executor` 를 고르지 않는다.
   [executor 계약](references/role-executor.md)과 [실행 등급](references/executor-routing.md)을 따른다.
   plan 의 critic 결과를 실행 형태의 근거로 받으며, 없으면 구현 전에 plan 에서 검토하게 한다.
3. executor 는 구현과 phase 테스트를 실행한다. 버그 수정은 증상을 재현하는 테스트가 수정 전 실패하고 수정 후 통과하는지 확인한다.
   team-lead 는 변경 파일을 대조하고 phase 별로 커밋한다. phase 는 기본 순서대로 실행한다.
   도메인 규칙 변경이 있으면 코드, 프롬프트, 설정, 평가 사례와 같은 PR 에서 도메인 문서와 출력 계약을 고친다([문서 소유권의 「단계별 책임」](../spec/references/document-ownership.md#단계별-책임)).
   ADR 이 필요한 변경은 [결정 기록의 단계별 책임](../spec/references/document-ownership.md#결정-기록의-단계별-책임)에 따라 합의한 기록과 현재 원본을 함께 반영한다. 새 결정은 앞 단계로 반환한다.
4. 누적 변경에 저장소의 개발 검증 명령을 실행한다. 실패는 구현에서 해결하고, 요구사항 문제는 spec, 구조 문제는 technical-design, 계획 결함은 plan 으로 돌린다.
5. 남은 executor 를 종료하고 아래 인계 정보를 이 스킬을 부른 쪽에 보낸다. 작업 공간과 계획서는 verify 가 쓸 수 있게 남긴다.

`$SKILL_DIR` 은 implementation 번들이다. cwd 는 대상 작업 공간 루트다.
`$PLAN_SKILL_DIR` 은 형제 plan 번들이다. 기준 브랜치와 plan 브랜치는 저장소 설정값이다. `$PLAN` 은 계획 디렉터리명이다. `$TASKS_DIR` 은 인계된 계획 전체 경로의 부모다. 새 기능은 `<기능 폴더>/tasks` 이며 명시한 기존 경로도 유지한다.
재개·수정 작업에서는 인계된 같은 계획·브랜치·커밋과 current_phase 를 먼저 대조한다.
첫 명령에 `--resume`, 두 번째 명령에 `--audit` 를 붙인다. 완료·중단·삭제된 계획은 재개하지 않는다.

```bash
node "$SKILL_DIR/scripts/plan_precheck.ts" "$PLAN" --repo "$REPO" --base "$BASE_BRANCH" --branch "$BRANCH" --tasks-dir "$TASKS_DIR" --docs-dir "$DOCS_DIR" --json
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" "$PLAN" --tasks-dir "$TASKS_DIR"
```

phase 커밋 전에는 다음 검사로 해당 phase 의 staged 파일을 대조한다.
다음 `current_phase` 갱신은 같은 커밋에 포함한다. 계획 메타데이터를 변경 파일 표 없이 받는 예외는 `verify_task.ts` 머리 주석이 소유한다.
앞 커밋의 diff 를 합치지 않으므로 phase 구현은 한 커밋으로 끝낸다. 메타데이터만 보완한 커밋의 통과를 phase 구현 완료로 보지 않는다.

```bash
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" --staged "$PHASE_FILE"
```

`$PHASE_FILE` 에는 phase 파일의 절대경로나 저장소 루트 기준 상대경로(예: `docs/features/cancel/tasks/plan3-cancel/phase-01.md`)를 준다.
저장소 밖에 둔 계획은 절대경로로 검사한다. phase 번호만으로는 찾지 않는다.

이번 커밋에서 `docs/features/*/{spec,design}.md` 를 고쳤으면 커밋 전에 기능별로 `node "$PLAN_SKILL_DIR/scripts/check_feature.ts" "$SPEC" --design "$DESIGN" --base "$BASE"` 를 실행한다.
`$BASE` 는 PR 의 기준 브랜치(보통 `origin/main`)다. 기준 브랜치에 이미 있던 행의 형식 위반은 경고로만 나오고, 이번에 더하거나 고친 행의 위반은 실패한다.
설계가 없으면 `--design` 을 빼고, 설계가 스펙 안에 있으면 두 인자에 같은 경로를 준다. 실패하면 해당 문서를 고친다.

push, 원격 접속이나 배포가 필요한 명령은 호출한 개발 절차의 "기능 검증과 완료" 기준으로 실행 시점과 기대값을 대조해 인계한다. 실행하지 않은 검증은 미실행으로 기록한다.

인수 검증 계획은 다음 verify 에 넘긴다. 이 단계에서 계획을 지우지 않는다.
보존·삭제는 [계획 수명 규칙](../plan/references/plan-lifecycle.md)이 소유한다.

## 인계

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

저장소 규칙 후보로 적을 실패의 기준은 [`step-finish.md`](references/step-finish.md) 의 「반복될 실패를 후보로 적는다」 가 소유한다.

## 완료 기준

맡은 요구사항의 구현과 필수 개발 검증이 끝났고 verify 가 같은 변경을 확인할 수 있다.
기능 계획에서는 코드 리뷰, 인수 검증, 공통화, PR 생성, 작업 공간 삭제를 이 단계에 묶지 않는다. 스펙 없는 계획은 [그 절차](references/no-spec-workflow.md)가 리뷰와 PR 까지 맡는다.
실패하면 이유와 돌아갈 단계를 회신한다. 코디네이터의 완료 보고 규칙을 따른다.
하위 에이전트 사용 여부와 실제 위임이나 순차 실행 경로를 보고한다. 독립 검토의 미실행을 자기 점검으로 통과 처리하지 않는다.
코디네이터가 띄운 worker 는 이 결과를 중간 진행으로 보내고 검증·PR·머지까지 코디네이터의 지시를 따른다.
