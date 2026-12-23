# 기능 단위 개발 루프

orch 가 전체 루프를 조율한다. 단계별 판단과 산출물은 각 스킬이 소유한다.
입력은 기능 요청 또는 스펙 경로다. `spec 필드` 는 plan 의 `index.json` 에 있는 `spec`(스펙 파일 경로)이다. 이 필드가 없는 기존 plan 은 기존 worker 절차로 이어 간다.

## 루프를 쓸지 정한다

지시서를 쓰기 전에 정하고 프론트매터의 `loop` 에 적는다. 루프의 단계 비용이 PR 하나보다 커지는 것을 막으려는 것이다.

| 루프를 쓴다 | 루프 없이 바로 구현한다 |
| --- | --- |
| 새 사용자 동작, 도메인 판단 의미 변경, 새 외부 계약(API, 저장 구조), 여러 PR 로 나뉘는 기능 | 의미·계약을 유지하는 버그 수정, 정리·삭제, 허용 범위 안의 설정 값 조정, 측정, 오타 수정 |

**새 지시서는 프론트매터의 `loop` 에 아래 값 가운데 하나를 쓴다.** 기존 줄 형식은 오른쪽 예를 `## 할 일` 바로 아래 첫 줄에 쓴다.

| `loop` 값 | 언제 | `launch-worker` 가 막는 경우 | 기존 줄 형식 |
| --- | --- | --- | --- |
| `spec: <경로>` | 사용자가 확인한 스펙이 있다 | 스펙에 확인 줄이 없거나 `loop.stages` 가 빠졌거나 잘못됐다 | `루프를 쓴다(스펙: <경로>)` |
| `new: true` | worker 가 아래 「spec 인터뷰 중계」 대로 시작한다 | `loop.stages` 가 빠졌거나 순서가 맞지 않는다 | `루프를 쓴다(스펙: 새로 쓴다)` |
| `none: <이유>` | 위 표의 오른쪽 열에 해당한다 | 이유가 비었다 | `루프 없이: <이유>` |

```yaml
loop:
  spec: docs/features/run-cancel/spec.md
  stages: technical-design
```

```yaml
loop:
  none: 머지 큐 로그의 오타만 고친다.
```

스펙 경로는 대상 저장소 루트 기준 상대경로나 절대경로다.
**상대경로 스펙은 worker 가 시작할 곳에 있어야 통과한다.** 새 워크트리는 기준 브랜치(`origin/<base>`) 위에 만들어지므로 거기에 커밋돼 있어야 한다. 커밋하지 않은 스펙을 상대경로로 적으면 worker 가 읽지 못한다. 커밋하지 않은 스펙(인터뷰를 마친 임시 스펙)은 절대경로로 적는다.
`--resume-remote` 는 지시서 브랜치의 원격 ref 에서, `--worktree` 로 이어 띄우면 그 워크트리에서 읽는다.
루프 선택 검사는 `spec-lint` 의 `루프` 발견이고 `launch-worker` 가 워크트리를 만들기 전에 종료 코드 5 로 멈춘다. 넘기는 길은 `--lint-ack "<이유>"` 뿐이다. 판정 규칙은 `spec-lint.ts` 머리 주석의 「루프」 가 소유한다.
`kind: review`, `kind: pr` 지시서는 기능 구현이 아니라 보지 않는다. 이미 떠 있는 worker 의 지시서(`--active`)도 보지 않는다.
`--terminal` 로 같은 worker 에게 이어 띄우는 후속 지시서는 새 일이라 본다. 기존 PR 을 마무리하는 후속 지시서에는 `kind: pr`, `pr` 번호와 `loop.none` 의 이유를 적는다.

루프를 건너뛸지는 코디네이터가 위 표로 정하고 이유가 타당한지는 검사하지 않는다. `loop.none` 으로 띄우면 사용자에게 보내는 띄우기 보고에 그 이유를 한 줄로 적는다. 그 한 줄의 자리는 [`user-report.md`](user-report.md) 가 정한다.

루프 없이 가는 일도 구현과 수정 확인, 필요한 독립 검토를 수행하고 PR 본문에 근거를 적는다. 단계 문서의 생략이 검증의 생략은 아니다.
그 일에서도 사용자 동작·권한·데이터 보존을 바꾸는 선택이 생기면 그 결정만 결정 질문 형식으로 묻는다. spec 인터뷰 전체를 돌리지 않는다.
저장소마다 판단이 갈린 실제 예(PR 번호, 업무)는 `.orch/overlay.md` 에 둔다. 기준을 오버레이에 다시 적지 않는다.

단계마다 넘길 것과 다음 단계 조건은 [기능 문서와 단계 인계](../../spec/references/feature-docs.md#인계)가 소유한다. docs-consolidate 뒤는 아래 「worker 와 PR」 과 orch 의 PR·머지·배포·정리 절차다.

문서 충돌은 [문서 소유권](../../spec/references/document-ownership.md)으로, 계획·검증 계획의 보존·삭제와 경로 인계는 [계획 수명 규칙](../../plan/references/plan-lifecycle.md)이 소유한다. 같은 공유 문서를 바꾸는 worker 는 순차 실행하거나 소유자를 하나로 정한다.

## 전이

orch 고유의 전이만 둔다. 발견을 나눠 돌려보내는 차례(spec, technical-design, plan, implementation)는 feature-docs.md 「인계」 가 소유한다.

**spec → technical-design → plan → implementation(verify·docs-consolidate 포함)의 다음 단계 worker 는 앞 단계 PR 이 머지됐거나 사용자가 그 단계의 결정(스펙 확인 등)에 답한 직후, 코디네이터가 다음 지시서를 써서 바로 띄운다.** 다음 worker 를 띄울지 다시 묻지 않는다. 다음 단계에서 새로 정해야 할 사용자 결정이 생기거나 지시서의 허락 범위 밖인 real 쓰기·배포가 필요할 때만 묻는다. 단계별 산출물과 인계 조건은 위 링크를 따른다.

- **결정을 다 닫은 spec 과 technical-design 의 PR 은 사용자가 문서를 다시 읽고 승인하기를 기다리지 않고 머지한다. draft 로 붙잡지 않는다(사용자 결정 2026-11-26).** 사용자는 spec 인터뷰에서 결정에 이미 답했고 스펙 확인도 받았다. 같은 문서의 PR 승인을 한 번 더 기다리면 다음 단계가 그만큼 밀린다. 열린 결정이 남은 문서는 이 규칙의 대상이 아니다. 그 결정을 먼저 [`user-report.md`](user-report.md) 의 「결정 질문」 대로 사용자에게 올린다.
- 환경·권한 때문에 실행하지 못하면 필요한 것을 보고한다. 통과로 취급하지 않는다.
- spec·설계 또는 코드가 바뀌면 영향받는 계획과 검증을 갱신한다. 이전 커밋의 결과를 새 변경에 그대로 쓰지 않는다.
- 문서만 수정하면 verify 의 문서 검토만 다시 받는다.

기능 단계 PR 머지를 반영하면 보드가 다음 차례를 `[ask]` 줄로 남긴다. 검증을 함께 마친 중간 구현 PR 뒤에도 남은 구현 차수가 먼저다. 보드 알림은 코디네이터가 다음 지시서를 쓸 때 참고한다. 자세한 동작은 [기능 항목](board.md#기능-항목)에 있다.

## spec 인터뷰 중계

worker 는 사용자에게 직접 묻지 못한다. worker 쪽 절차는 spec 의 [인터뷰 절차](../../spec/references/interview.md) 「직접 묻지 못할 때」 가, 코디네이터가 답을 보내는 방법은 `orch worker send --help` 가 정한다.
worker 지시서에는 공통 지시서 틀의 `spec-interview` 표지 줄이 있으면 된다. 저장소 오버레이에 같은 규칙을 다시 적지 않는다.

## worker 와 PR

**기능 루프의 단계 하나는 worker 한 번이 맡는다(사용자 결정 2026-12-11).** 단계마다 PR 하나를 열고, 그 지시서의 완료 기준은 PR 하나의 MERGED 다.
한 단계가 PR 여럿으로 나뉘면 PR 마다 새 worker 를 띄운다.
worker 는 다시 worker 를 띄우지 못한다(`nested_worker_depth_exceeded`). 일을 나눠야 하면 worker 에게는 계획서와 워크트리 준비까지만 맡기고, 소계획마다 `ready: <plan> <worktree 절대경로> <지시서 절대경로>` 를 `orch worker report --body` 로 받아 코디네이터가 띄운다.
계획만 만드는 plan 단계는 계획을 `.orch/data/<보드 항목 id>/plan/` 에 두어 머지할 변경이 없으므로 PR 없이 끝난다. 그 지시서는 완료 기준에 `worker_done` 첫 줄을 `완료:` 로 쓴다고 적고, 계획 경로를 보고에 넣는다. 다음 단계 worker 는 위 「전이」 대로 그 보고를 받은 뒤 코디네이터가 새 지시서로 띄운다.
plan 은 고를 수 있는 단계다. 설계 PR 이 머지되면 보드는 `[ask] 기능 implementation 1/1` 줄을 남기고, 계획을 따로 맡길 때만 그 앞에 plan 지시서를 띄운다. plan 보고를 받으면 보드는 plan 줄을 끝내고 구현 줄을 다음 차례로 둔다.
plan 단계만 맡는 지시서가 PR 을 연다고 정하면 `spec-lint` 의 `단계` 발견이 막는다. 보드가 오지 않을 PR 머지를 기다리게 되기 때문이다.

```yaml
---
version: 1
kind: work
branch: "plan/run-cancel-pr1"
common: "/abs/.orch/specs/spec-common.md"
worker: { agent: "claude", model: "<모델>", effort: "medium", row: "design", reason: "<이유>" }
board:
  id: "run-cancel"
loop:
  spec: "docs/features/run-cancel/spec.md"
  stages: "plan"
  plan_handoff: true
permissions: []
---
```

완료 기준에는 `worker_done` 첫 줄을 `완료:` 로 쓰고 계획 경로(`.orch/data/run-cancel/plan/run-cancel-pr1/`)를 적는다고 쓴다. push 하지 않으므로 `paths` 는 적지 않는다.
다음 구현 worker 가 그 계획을 기능 폴더의 `tasks/` 로 가져올 때는 plan 의 `plan_copy.ts` 를 쓴다([계획 수명 규칙](../../plan/references/plan-lifecycle.md#계획-폴더의-자리와-머지-전-검사)).
지시서에는 이번 단계와 전체 차례(`spec → technical-design → plan → implementation → verify → docs-consolidate 후보 추출`)를 적고, 루프 선택은 위 「루프를 쓸지 정한다」 대로 적는다.
implementation 단계는 verify 와 docs-consolidate 후보 추출까지 같은 PR 에서 마친다. 스펙, 설계, 계획이 이미 있으면 필요한 단계부터 시작한다.
implementation 의 구현 완료는 중간 상태다. worker_done 으로 dispatch 를 끝내지 않는다.
PR 전 실행 검증·문서 대조·후보 추출 뒤 PR 생성이 허락됐으면 worker 가 PR 을 열고, 아니라면 코디네이터가 허락 범위에 따라 처리한다.
머지와 작업 공간 정리는 기존 orch 절차가 맡는다. 여러 plan 이면 PR 하나가 머지된 뒤 다음 plan 을 구체화한다.

PR 을 열기 전에 스펙, 설계, 계획의 전체 경로와 인수 검증 절차, 기대값, 요구사항 ID, verify 결과, 검증 커밋, 검증 예외와 공통 후보를 본문에 보존한다. 계획서를 지우기 전에 `index.json` 의 `deferred` 전체도 옮기고, 다음 worker 에게 이 목록과 스펙을 넘겨 다음 plan 을 만들게 한다. 보존과 삭제 규칙은 plan-lifecycle.md 가 소유한다.
설계 PR 에는 계획 폴더를 넣지 않는다. 다음 worker 에게 넘길 계획은 처음부터 `.orch/data/<보드 항목 id>/plan/` 을 가리키고, 다음 지시서에 그 경로를 적는다. 자리와 머지 전 검사는 [plan-lifecycle.md](../../plan/references/plan-lifecycle.md) 의 `계획 폴더의 자리와 머지 전 검사` 가 소유한다.
기준 브랜치 병합·충돌 해결·리뷰 수정으로 코드가 바뀌면 verify 를 다시 거친 뒤 머지한다.

## 기능 검증과 완료

- PR 을 열기 전에 운영과 같은 경계를 거치는 환경에서 필수 인수 검증을 마친다. 기능에 맞게 로컬 실제 스택이나 배포에 쓰는 것과 같은 이미지를 사용한다.
- 실제 동작을 재현하지 못하면 테스트 환경이나 테스트 대역부터 고쳐 다시 검증한다. 필수 검증을 통과한 뒤 PR 을 연다.
- 실제 결제처럼 끝내 재현할 수 없는 확인은 예외로 남길 수 있다. 무엇을 확인해야 하고 왜 PR 전에 재현할 수 없는지 PR 본문에 적는다.
- 마지막 PR 에서 스펙 전체의 요구사항과 통합 동작을 확인한다. 필수 검증을 통과하고 마지막 PR 이 머지되면 기능을 완료한다.
- 저장소의 `.orch/overlay.md` 가 배포 뒤 확인을 켠 경우에만 해당 확인을 [보드 단계](board.md#배포-뒤-확인)로 남긴다. 결과가 통과할 때까지 기능을 미완료로 둔다.

PR 사이의 배포 순서와 머지 뒤 배포 성공 확인은 `orch queue --help` 의 순서를 따른다.

## 공통화 후속

후보는 PR 별 기록에서 읽는다. 공유 후보 목록에 worker 들이 동시에 쓰게 하지 않는다.
관련 기능 묶음을 마쳤거나 사용자가 정리를 요청하면 docs-consolidate 의 공통화 모드로 묶어 맡긴다.
제품 계약 변경이 필요하면 별도 spec 으로 돌린다. 공통화 PR 도 검토·문서 검증을 거쳐 기존 머지 절차를 따른다.

## PR 과 검증 기록

구현 PR 본문의 `기능: docs/features/<기능>/` 줄 규칙은 [implementation 마감](../../implementation/references/step-finish.md#커밋-검토와-계획서-삭제)이 갖는다. 다른 세션에서 머지한 구현 PR 을 보드에 연결하는 근거다([보드의 기능 항목](board.md#기능-항목)).

verify 결과(인수 검증, 문서 대조, 독립 리뷰, 해당하는 검증 예외)는 [verify](../../verify/SKILL.md) 절차대로 PR 본문에 자유 형식으로 적는다.
준비됨 전의 [독립 리뷰](../templates/independent-review.md)는 verify 의 리뷰와 별개다. 대상 저장소면 기능 PR 도 따로 돌려 PR 본문의 독립 리뷰 절에 적는다.
인수 검증과 문서 대조가 통과한 뒤 PR 을 연다. 코드 검토를 PR 자동 리뷰에 맡기면 리뷰를 기다리는 동안 PR 을 열어 둘 수 있다.
자동 리뷰가 생략되거나 실패하면 별도 독립 검토를 받고 실제 결과를 기록한다. 필수 리뷰를 없애지 않는다.

**머지 전 검사는 PR 본문 글로 판정하지 않는다(사용자 결정 2026-11-24).** 본문의 줄 형식 하나로 실제 검증과 상관없이 멈추고, 「통과」 라고 적기만 해도 지났기 때문이다.
머지 전 검사는 이미 있는 사실만 본다. 필수 CI 체크, 설정한 리뷰 조건(리뷰 봇의 헤드 커밋 영수증이나 리뷰 체크. 리뷰 댓글 문구는 보지 않는다), 미해결 리뷰 스레드, 충돌, 통합 테스트 기록, 비공개 낱말이다. 조건 목록은 `scripts/queue/steps/gate.ts` 머리 주석이 소유한다.
코디네이터는 PR 본문의 검증 기록과 연결된 실행 증거를 읽는다. 문구만으로 실제 실행을 증명하지 않는다.

자동 머지는 기능 PR 과 일반 PR 을 나누지 않고 현재 HEAD 의 리뷰 체크 success 나 믿는 봇의 영수증을 요구한다. P0, P1, P2 지적을 고친 커밋은 새 영수증을 기다린다. 앞 영수증을 인정하는 기준은 `orch config show --all queue.auto_review` 를 따른다. `queue.auto_review` 에 `review_checks` 도 `trusted_bots` 도 없으면 루프는 어떤 PR 도 걸지 않고 코디네이터의 수동 검토로 넘긴다.
커스텀 지시서 경로는 `finish.specs_dir` 에 지정한다.

머지 뒤 마무리, 정리, 보드 동기화는 PR 본문의 줄로 막지 않는다.
