---
name: plan
description: |
  사용자가 확인한 기능 스펙과 기술 설계로 PR 하나의 구현 계획(phase, 변경 파일, 검증 명령)을 만든다.
  "계획 세워줘", "task 파일 만들어줘", "PR 로 나눠줘", "리팩토링 계획" 요청에 쓴다.
  "이 기능 설계해 보자" 처럼 동작을 정하는 일은 spec, 구조와 경계는 technical-design, 구현은 implementation 이 맡는다.
metadata:
  version: "0.32.0"
---
# plan

**목표: 확인한 기능 스펙을 지금 구현할 PR 하나의 실행 계획으로 만든다. 구현자는 이 대화를 보지 못해도 계획만 읽고 실행한다.**

- **사용자에게 제품 결정을 묻지 않는다.** 사용자 동작, 권한, 데이터 보존, 외부 계약, 운영에 관련되는 새 결정이 나오면 spec 으로 돌려보내고 멈춘다.
  새 의존 추가처럼 되돌리기 어려운 기술 선택과 비어 있는 구조 결정은 technical-design 으로 돌려보낸다. 결정이 나면 1단계부터 이어서 한다.
- PR 순서와 단위는 스펙이 정한 대로 따른다. 크기 때문에 더 나눌 때만 어디서 자를지 묻는다.
- 인수 조건은 spec, 구조와 검증 전략은 technical-design 이 소유한다. 계획은 순서, 변경 파일, 검증 명령을 소유한다.

## 워크플로우 개요

| 단계 | 이름 | 통과 조건 | reference |
| --- | --- | --- | --- |
| 1 | 입력과 설정 | `check_feature.ts` 종료 코드가 0 이다(스펙 없는 계획은 범위가 한 문장으로 정해졌다). 레포 설정을 읽었다 | [`monorepo.md`](references/monorepo.md) |
| 2 | 코드 대조 | phase 에 인용할 식별자, 호출 경계, 스키마를 실제 정의에서 읽었다 | |
| 3 | PR 범위 | 이번 PR 의 요구사항 ID 와 `pr_scope` 가 정해졌고, 뒤 PR 은 `deferred` 에 목표와 선행 조건만 있다 | [`plan-size.md`](references/plan-size.md) |
| 4 | task 작성 | 양식으로 index, phase, 인수 검증 계획을 썼고, 이 PR 이 바꾸는 책임 문서의 변경이 작업에 들어 있다 | [`task-create.md`](references/task-create.md) |
| 5 | 검사와 critic | 새 기능은 `--require-verification` 검사와 critic 의 검토를 통과했다 | [위임 계약](../implementation/references/team-spawn.md) |
| 6 | 인계 | 스펙·설계·계획·인수 검증 계획의 경로, 요구사항 ID, 검사와 critic 결과를 이 스킬을 부른 쪽에 넘겼다 | |

## 1. 입력과 설정

단계 사이에 넘기는 것은 [기능 문서와 단계 인계](../spec/references/feature-docs.md)가, 검증 명령과 작업 공간, docs/tasks 경로를 찾는 법은 [레포 설정 탐색](references/monorepo.md)이 정한다.

```bash
# cwd: 대상 저장소 루트. $SKILL_DIR 은 plan 번들, $SPEC 과 $DESIGN 은 저장소 루트 기준 경로(작은 변경은 $DESIGN 도 스펙 경로)
node "$SKILL_DIR/scripts/check_feature.ts" "$SPEC" --design "$DESIGN"
```

종료 코드가 0 이 아니면 계획을 쓰지 않는다. 확인 줄이 없거나 결정 표가 닫히지 않은 스펙은 spec 으로, 설계가 없으면 technical-design 으로 돌려보낸다.
저장소의 기본 브랜치에 이미 있는 스펙이면 이번에 바뀐 행만 실패로 보고, 전부터 있던 행의 형식 위반은 경고한다. PR 의 기준 브랜치가 다르면 `--base <기준 브랜치>` 를 더한다.

**스펙 없는 계획**: 기능 루프를 쓰지 않는 긴 작업(정리, 이전, 리팩터링)을 세션이 끊겨도 이어받게 계획서로 남길 때만 쓴다. 동작이나 설계를 정해야 하는 요청이면 spec 을 먼저 부른다.
범위는 사용자 요청이나 지시서가 정한다. `spec`, `requirements` 필드 없이 4단계부터 같은 규칙으로 쓴다.

## 2. 코드 대조

`docs/` 와 맞는 것만으로는 모자라고 코드와도 맞아야 한다. 구현자가 어긋남을 찾으면 계획을 다시 고쳐야 한다.
재사용하는 모듈의 부수 효과(남기는 로그, 드는 비용)도 그 파일에서 확인해 범위 안이나 밖에 적는다.

## 3. PR 범위

[plan 크기](references/plan-size.md)에 맞춰 이번 PR 의 요구사항을 고른다. API, 데이터, 테스트를 함께 완성하는 동작 단위로 자른다.
스펙의 모든 요구사항을 한 PR 에 넣을 필요는 없다. 뒤 PR 의 phase 는 미리 쓰지 않는다.

## 4. task 작성

[task 작성 규칙](references/task-create.md)을 따르고 [index](templates/index.json), [phase](templates/phase.md), [인수 검증 계획](templates/verification-plan.md) 양식을 실제 값으로 바꾼다.

이번 PR 이 바꾸는 공통 문서([바뀐 사실과 맞출 문서](../spec/references/project-docs.md#바뀐-사실과-맞출-문서))와 ADR 만 갱신하고, 기능 설계가 소유한 내용을 전역 문서에 다시 적지 않는다.
도메인 규칙이 바뀌면 도메인 문서와 출력 계약 수정, 규칙별 확인 사례를 작업에 넣는다([문서 소유권의 「단계별 책임」](../spec/references/document-ownership.md#단계별-책임)).
장기 결정이 있으면 ADR 과 현재 원본의 갱신, 확인 사례를 같은 PR 의 작업으로 묶는다([결정 기록의 단계별 책임](../spec/references/document-ownership.md#결정-기록의-단계별-책임)).

## 5. 검사와 critic

```bash
# $PLAN 과 $TASKS_DIR 은 task 작성 규칙의 「기능 계획 경로」 가 정한다
node "$SKILL_DIR/scripts/verify_task.ts" "$PLAN" --tasks-dir "$TASKS_DIR" --require-verification
```

PR 하나짜리 기능도 인수 검증 계획을 남긴다. 기능 없는 작업과 기존 계획의 재개에는 `--require-verification` 을 뺀다.
저장소마다 다른 검사 값은 [계획 검사의 저장소별 규칙](references/monorepo.md#계획-검사의-저장소별-규칙)에 있다.

통과하면 스펙, 설계, plan 을 함께 주고 critic 의 검토를 받는다.
에이전트 타입은 이 스킬을 제공한 플러그인 이름에 `:critic` 을 붙인 값이다. 그 에이전트가 없으면 [팀원 위임 계약](../implementation/references/team-spawn.md)의 대체 경로를 쓴다.
계획 결함만 여기서 고친다.

## 6. 인계

계획서가 통과한 것은 구현 완료가 아니다. implementation 이 구현하고 verify 가 인수 검증한다.
