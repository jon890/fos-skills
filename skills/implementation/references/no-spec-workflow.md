# 스펙 없는 계획 절차

`spec` 필드가 없는 계획과 task 없이 리뷰부터 도는 요청에서만 읽는다. 스펙이 있는 기능 계획에는 적용하지 않는다.

- 구현한 코드가 계획과 같고, `docs/` 에 적힌 결정과 어긋나지 않아야 한다.
- plan 하나는 PR 하나다. PR 하나에 들어가지 않으면([크기 기준](../../plan/references/plan-size.md)) 구현 전에 plan 을 나누게 돌려보낸다. 코디네이터가 띄운 worker 도 그 PR 이 머지되면 끝낸다.
- 결정 결과를 되돌리는 비용이 크거나, 사용자 의도에 따라 달라지거나, plan 범위를 벗어나면 선택지와 장단점을 붙여 사용자에게 묻는다.

team-lead 는 이 절차를 도는 세션이다. 구현, phase 단위 커밋, 검토 결과의 분류, PR 생성을 한다. 구현을 맡기는 경우는 [implementation 의 「읽기와 실행 방식」](../SKILL.md#2-읽기와-실행-방식)이 정한다. 검토는 [위임 계약](team-spawn.md)에 따라 팀원에게 맡긴다.
검토 팀원의 에이전트 타입, 없을 때의 대체 경로, 오버레이가 정한 타입도 그 계약을 따른다. 판정 기준과 회신 형식은 에이전트 파일 본문이 가진다.

| 팀원 | 시점 | 검사 대상 | 판정 | 기준 |
| --- | --- | --- | --- | --- |
| **critic** | 구현 전 한 번 | plan 의 모든 phase | `APPROVE` / `REVISE` | `agents/critic.md` |
| **executor** | 구현을 맡길 때 phase 마다 | 배정받은 phase 하나 | 완료 보고 | [`role-executor.md`](role-executor.md) |
| **code-reviewer** | 모든 phase 뒤 한 번 | 누적 diff 와 `tasks/` | `PASS` / `FIX_NEEDED` | `agents/code-reviewer.md` |
| **docs-verifier** | 모든 phase 뒤 한 번 | 누적 diff 와 `docs/` | `PASS` / `UPDATE_NEEDED` / `VIOLATION` | `agents/verifier.md` |

## 레포 설정

아래 값을 [레포 설정 탐색](../../plan/references/monorepo.md)으로 찾는다. 어디에도 없으면 사용자에게 확인한다.

| 설정 값 | 쓰는 단계 |
| --- | --- |
| 통합 검증 명령 (lint, 타입 검사, 테스트, 빌드) | 6 |
| 기준 브랜치 (사전 검사, 리뷰, PR에 같은 값 사용) | 1, 2, 5, 6 |
| 브랜치 이름 형식, 작업 공간을 만들고 정리하는 방법, 의존성 설치와 환경 파일 준비 | 1, 2, 6 |
| 역할에 쓸 전용 에이전트 이름 | 3, 4, 5 |
| `index.json` 필드와 phase 파일 규격의 레포 변형 | 3 |
| 반복 함정 목록 경로 (기본값 `docs/pitfalls/`). 읽기만 하고 새로 쓰지 않는다 | 3, 5, 6 |
| docs 경로와 tasks 경로 (기본값 `docs/`, `tasks/`) | 1, 3, 5, 6 |
| 커밋 컨벤션, 반복될 실패를 규칙으로 넣을 위치 | 4, 6 |
| 계획서 보존 여부 ([계획 수명 규칙](../../plan/references/plan-lifecycle.md)) | 6 |

## 실행 절차

| 단계 | 이름 | 통과 조건 |
| --- | --- | --- |
| 1 | 재실행 확인 | `plan_precheck.ts` 종료 코드 0, 또는 발견 사항에 대한 사용자 확정 |
| 2 | 작업 공간 준비 | 작업 공간이 plan 브랜치 위에 있고, main 워킹 디렉터리와 분리됐고, 팀원에게 줄 절대경로가 있다 |
| 3 | 계획 검토 | critic 이 `APPROVE` 와 phase 별 실행 형태를 함께 회신했다 |
| 4 | phase 구현 | 모든 phase 가 커밋됐다 |
| 5 | 코드 리뷰와 문서 정합성 검토 | code-reviewer 와 docs-verifier 가 둘 다 `PASS` 다 |
| 6 | 통합 검증과 PR | [마감](step-finish.md)의 확인이 모두 끝났고, 계획 수명 규칙에 맞춘 PR 이 있고, `pr_mergeable.ts` 가 0 으로 끝났고, 도는 팀원이 없다 |

### 1. 재실행 확인

```bash
# cwd: 대상 저장소 root. $SKILL_DIR 은 implementation 번들. 레포 설정에 기준 브랜치가 없으면 --base 를 뺀다
node "$SKILL_DIR/scripts/plan_precheck.ts" "$PLAN" --repo "$REPO" --base "$BASE_BRANCH" \
  --tasks-dir "${TASKS_DIR:-tasks}" --docs-dir "${DOCS_DIR:-docs}" --json
```

| 종료 코드 | 대응 |
| --- | --- |
| 0 | 2단계로 간다. `notes` 에 로컬에만 있는 브랜치가 나오면 그 브랜치에서 이어 가고 PR 때 push 한다 |
| 1 | 발견 사항을 사용자에게 보여주고, 이어서 할지 새로 시작할지 확정받는다. 지운 계획서로 나오면 이미 구현된 plan 이다 |
| 2 | 출력한 원인(`gh` 인증 실패, `index.json` 부재 등)을 해소하고 다시 돌린다 |

- 결과의 `branch.base` 를 이후 단계와 검토자에게 전달한다.
- 브랜치 이름이 task 디렉터리 이름과 다르면 `--branch` 로 넘긴다. 코디네이터가 브랜치와 작업 공간을 미리 만들어 뒀으면 그 브랜치를 plan 브랜치로 쓰고 같은 옵션으로 넘긴다.
- 모노레포에서 루트 `docs/` 도 기획 문서로 쓰면 `--docs-dir` 를 한 번 더 준다.

### 2. 작업 공간 준비

만드는 방법은 오버레이가 소유한다. 이미 만들어진 작업 공간에서 시작했으면 그대로 쓴다.
plan 브랜치가 원격 기준 브랜치보다 뒤처졌으면 묻지 않고 [마감의 「기준 브랜치 확인」](step-finish.md#기준-브랜치-확인)대로 갱신한다. 충돌에서 사용자에게 물을 것도 그 절이 정한다(사용자 결정 2026-12-22).

### 3. 계획 검토

critic 을 띄우기 전에 계획서 형식을 검사하고 위반을 고친다. `$PLAN_SKILL_DIR` 은 형제 plan 번들(`$SKILL_DIR/../plan`)이다.
앞 phase 를 이미 구현한 plan 을 이어서 하면 `--audit` 를 붙인다. `--audit` 는 남은 phase 의 변경 파일이 실제로 있는지도 보지 않으므로 `current_phase` 부터의 경로는 직접 대조한다.

```bash
# cwd: plan 작업 공간(worktree) root
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" "$PLAN" --tasks-dir "${TASKS_DIR:-tasks}"
```

이 스킬을 제공한 플러그인 이름에 `:critic` 을 붙인 타입으로 스폰하고 task 파일 절대경로와 반복 함정 목록 경로를 준다.
**plan 의 모든 phase 를 한 번에 넘긴다.** 회신에 실행 형태가 없으면 다시 요청한다.

| 발견 | 처리 |
| --- | --- |
| 계획을 고쳐야 한다 | `REVISE` 로 되돌린다 |
| 구현하며 챙기면 된다 | `critic minor notes` 로 적어 그 phase 를 구현할 때 반영한다 |
| 이번 plan 밖이다 | 마감 단계 보고에 합친다 |

`APPROVE` 를 받으면 [실행 등급](executor-routing.md)의 규모 표에서 plan 규모를 한 번 정한다.

### 4. phase 구현

`index.json` 의 `current_phase` 부터 순서대로 돈다. 나란히 돌리는 조건은 [실행 등급](executor-routing.md#phase-를-나란히-돌리는-조건)에 있다.

- 직접 구현하면 [executor 계약](role-executor.md)의 구현 범위, 테스트, 중단 조건을 따른다. phase 마다 그 회신 형식의 검증과 특이사항을 적어 두었다가 code-reviewer 와 마감 보고에 넘긴다.
- 맡기면 이름은 `executor-p{N}`, 등급은 [실행 등급](executor-routing.md)으로 정한다. phase 파일 절대경로, 실행 형태, `critic minor notes` 를 넘기고, 그 executor 는 리뷰 판정까지 남겨 두고 재사용한다.
- team-lead 가 아래 「커밋 전 대조」 를 통과한 그 phase 의 파일만 커밋한다.
- phase 「검증」 절에 push, 배포, 원격 접속이 필요한 명령이 있으면 실행하지 않고(맡겼으면 executor 에게 그렇게 적고), 선행 조건과 시점을 붙여 [원격 검증 목록](../../plan/references/task-create.md#원격-검증-목록)에 더한다. 6단계에서 다룬다.
- phase 자체를 고쳐야 하는 실패면 3단계로 돌아간다.

#### 커밋 전 대조

해당 phase 의 경로만 stage 하고 대조한다. executor 가 `git mv` 를 staged 로 남겼으면 나머지 경로만 더한다.

```bash
# cwd: plan 작업 공간(worktree) root
node "$PLAN_SKILL_DIR/scripts/verify_task.ts" --staged "$PHASE_FILE"
```

계획의 파일 목록에 없는 파일이 나오면, phase 목표 안의 파일은 목록 표에 더하고 커밋 메시지에 밝힌다. 목표 밖이면 3단계로 돌아간다.
변경 파일 목록의 작성 규칙은 [plan 의 「변경 파일 작성」](../../plan/references/task-create.md#변경-파일-작성)을 따른다.

### 5. 코드 리뷰와 문서 정합성 검토

**모든 phase 가 끝난 뒤에 code-reviewer 와 docs-verifier 를 병렬로 스폰한다.** 타입은 이 스킬을 제공한 플러그인 이름에 `:code-reviewer` 와 `:verifier` 를 붙인 값이다.
기준 브랜치를 함께 주고, code-reviewer 에게는 반복 함정 목록 경로를, docs-verifier 에게는 오버레이가 추가한 문서 경로를 더 준다. **의도한 설계를 미리 알려주지 않는다.**

| 판정 | 누가 고치나 |
| --- | --- |
| `FIX_NEEDED`, `VIOLATION` | 그 phase 를 구현한 쪽. 맡겼던 executor 를 재개할 수 없으면 team-lead 가 고친다 |
| `UPDATE_NEEDED` | team-lead 가 docs 를 고친다 |

- 이 단계의 수정은 **검토 반영 커밋 하나로 묶고** phase 커밋과 구분되게 메시지에 밝힌다.
- code-reviewer 회신의 「team-lead 가 정할 것」 가운데 고치지 않기로 한 것은 6단계 보고에 남긴다.
- **반영한 뒤에는 바뀐 파일과 영향을 받는 판정 축만 다시 본다.** 재검토 요청에는 어느 파일의 어느 줄이 어떻게 바뀌었는지 담고, 회신에 재평가 범위를 남긴다.

같은 지적이 반복되거나 phase 의 「Blocked 조건」 에 걸렸으면 절차를 멈추고 사용자에게 넘긴다. 반복은 계획이 틀렸다는 신호다.

```text
PHASE_BLOCKED: <phase NN 또는 단계 이름>
반복된 지적: <무엇이 몇 번 같게 돌아왔는지>
지금까지 한 것: <커밋된 phase 와 반영한 수정>
필요한 결정: <사용자가 정해야 하는 것>
```

### 6. 통합 검증과 PR

[마감](step-finish.md)을 읽고 수행한다.

## task 없이 리뷰부터 도는 경로

PR 하나로 끝나는 작은 일에서 `tasks/` 를 만들지 않고, 지시서나 ADR 을 계획 입력(`$PLAN_INPUT`, 절대경로)으로 받아 부른 쪽이 구현한 뒤의 검토와 PR 만 맡는다.
PR 이 둘 이상이거나 세션 재시작, 계정 전환을 넘길 수 있는 일이면 쓰지 않고 `plan` 으로 `tasks/` 를 만든다. 다음 실행자가 계획과 phase 커밋으로 이어받아야 하기 때문이다.

1. 위 2단계의 요구를 채운 작업 공간에 구현이 커밋돼 있는지 본다. 위 1, 3, 4단계는 돌지 않는다.
2. 위 5단계를 돈다. code-reviewer 에게 phase 파일 대신 `$PLAN_INPUT` 을 넘기고, 발견의 phase 자리에는 `-` 를 쓴다. `FIX_NEEDED` 와 `VIOLATION` 은 team-lead 가 고친다.
3. 위 6단계를 돈다. [마감](step-finish.md)의 「원격 검증 목록」 과 「커밋 검토와 계획서 삭제」 는 건너뛴다.
