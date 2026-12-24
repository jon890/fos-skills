# 보드 항목 하위 worker 검증 기록

한 보드 항목에 worker 여럿을 붙이는 기능([스펙](spec.md), [설계](design.md))을 요구사항마다 확인한 기록이다. 2026-11-13 과 2026-11-14 에 확인했고, 지금 코드를 다시 검증한 것은 아니다.

- **통과**: PR 을 열기 전에 확인할 수 있는 인수 조건은 PR1(#490)과 PR2(#491) 모두 통과했다.
- **실제 환경에서 확인됨**: 리뷰 줄이 붙고 끝나는 것(PR1)과 창의 worker 줄 묶음(PR2)을 2026-11-14 에 확인했다.
- **남음**: 후속 PR 의 단계를 실제 Orca 에서 끝까지 본 적이 없다. [확인하지 못한 것](#확인하지-못한-것)에 적었다.

개발하며 돌린 테스트 수와 리뷰에서 고친 문제는 [implementation-result.md](implementation-result.md)에 있다. 구현 계획을 적던 폴더는 일이 끝나 지웠고, 거기 있던 검증 계획과 결과를 이 문서로 옮겼다.

## 요구사항별 인수 검증

임시 저장소, 임시 보드, 가짜 `gh`, 가짜 Orca 명령으로 돌렸다. 테스트 파일은 지금 위치로 적었다. 파일 이름만 적은 것은 `skills/orch/scripts/` 아래에 있다.

### PR1 (#490)

| 요구사항 | 절차 | 기대 결과 | 관측 결과 |
| --- | --- | --- | --- |
| REQ1 | 임시 보드에 `worker-add` 로 구현과 후속 줄을 더하고 읽는다. `workers` 없는 옛 항목도 읽는다 | 두 줄이 있고 `worktree` 가 후속 줄을 가리킨다. 옛 항목 출력은 그대로다 | 통과 |
| REQ2 | 열린 구현 항목과 done 항목에 `리뷰 PR:` 지시서와 `보드 항목 id:` 지시서로 붙인다 | 새 항목 없이 리뷰 줄만 는다. 상태, 단계, `worktree` 가 그대로다 | 통과 |
| REQ2, REQ7 | `보드 항목 id:` 와 `리뷰 PR:` 이 함께 있는 리뷰를 끝내고, 대상 PR 을 머지된 것으로 둔다 | 구현 항목이 done 이 되지 않는다 | 통과 |
| REQ3 | 같은 업무 번호의 항목에 다른 워크트리의 후속을 띄운다 | `BOARD-ATTACH <항목> follow` 가 나오고 원래 구현 줄이 남는다 | 통과 |
| REQ5 | `보드 항목: 새로` 지시서로 붙인다. 두 줄을 함께 쓴 지시서를 spec-lint 로 검사한다 | 새 항목이 생긴다. spec-lint 가 종료 코드 1 과 `보드:` 오류를 낸다 | 통과 |
| REQ7 | 끝난 worker 를 넘겨 보드 맞추기를 돌리고, 멈춘 단계를 판정한다 | 아래에 적었다 | 통과 |
| REQ8 | 데이터 스키마, 보드 안내, 지시서 쓰기 문서, 두 지시서 틀을 설계와 대조한다 | 줄 목록, 자동 붙이기, `보드 항목: 새로`, `worker 역할: 검증` 이 적혀 있다 | 통과 |

REQ7 의 기대 결과는 넷이다.

- `worker_done` 을 보낸 줄은 끝남(`done`)이 된다.
- `worker_done` 없이 실패나 중지로 끝난 dispatch 의 줄은 끊김(`lost`)이 된다.
- 워크트리가 사라진 줄도 끊김이 된다.
- 리뷰 줄만 살아 있는 항목은 멈춘 단계로 나오지 않는다.

테스트는 다음 파일에 있다.

- REQ1: `extensions/work-board/tests/board-workers.spec.ts`
- REQ2: `lib/board/board-attach.spec.ts`, `lib/review/review-item.spec.ts`
- REQ3: `worker/launch-worker-review.spec.ts`
- REQ5: `lib/board/board-attach.spec.ts`, `spec/spec-lint.spec.ts`
- REQ7: `core/board-workers.spec.ts`, `loop/steps/board-path-callers.spec.ts`, `board/board-sync.spec.ts`, `lib/advance/movement.spec.ts`

### PR2 (#491)

단계가 PR 과 머지 두 줄이던 때의 기록이다. 지금은 기본 설정에서 후속 worker 가 단계를 하나만 더한다([스펙](spec.md#이-스펙-뒤에-바뀐-것)).

| 요구사항 | 절차 | 기대 결과 | 관측 결과 |
| --- | --- | --- | --- |
| REQ4 | 앞 PR 이 열린 항목에 새 브랜치의 후속을 붙이고, 두 PR 을 연 채 보드 맞추기를 돌린다. 뒤 PR 만 머지한다 | 단계 둘이 늘고 `pr` 에 두 번호가 있다. 뒤 머지 단계만 끝나고 항목은 doing 이다 | 통과 |
| REQ4 | 같은 항목에 리뷰 지시서를 붙인다 | 단계 수가 그대로다 | 통과 |
| REQ4 | done 지점이 배포인 설정에서 앞 PR 을 머지하고, 이어 뒤 PR 을 머지하고 배포를 성공시킨다 | 남은 열린 PR 이 있는 동안 done 이 아니다. 마지막 PR 의 배포가 성공하면 done 이다 | 통과 |
| REQ6 | 작업 중 둘, 끝남 둘, 끊김 하나인 항목을 그린다 | 접힌 보기에 worker 줄 둘, 빨간 끊김 줄, "✓ 끝난 worker 2" 가 있다. 펼친 보기는 다섯 줄이다 | 통과 |
| REQ7 | 리뷰 줄만 작업 중인 항목과, 작업 중 리뷰 줄이 있는 done 항목을 그린다 | 앞 항목에 "worker 없음" 이 없고, done 항목에 그 리뷰 줄이 있다 | 통과 |
| REQ8 | 창 동작 문서, 보드 안내, 데이터 스키마를 설계와 대조한다 | 창의 worker 줄과 동시 PR 단계 규칙이 적혀 있다 | 통과 |

REQ4 의 테스트는 `lib/board/board-attach.spec.ts`, `board/board-sync.spec.ts`, `queue/finish-pr.spec.ts` 에 있다. REQ6 과 REQ7 은 `extensions/work-board/tests/pane.test.ts` 에 있다.

## 실제 Orca 와 상주 루프 확인

PR 을 머지한 뒤 코디네이터가 실제 환경에서 확인하기로 한 것이다.

| 요구사항 | 확인할 것 | 결과 |
| --- | --- | --- |
| REQ2, REQ3, REQ7 (PR1) | 구현 PR 의 리뷰와 검증 worker 를 띄우고, 완료 보고 뒤 루프 한 틱을 기다린다 | 확인됨 |
| REQ6, REQ7 (PR2) | 18.18.0 이상 번들로 연 창에서 항목 아래 worker 줄을 본다 | 확인됨 |
| REQ4 (PR2) | 구현 PR 이 열린 채 후속을 새 브랜치로 띄워 단계가 느는지, 후속만 먼저 머지해 그 단계만 끝나는지 본다 | 남음 |

- **PR1**: #491 의 리뷰와 검증 worker 를 띄우자 새 항목 없이 구현 항목(`board-item-workers-window`)의 줄로 붙었다. 리뷰 worker 의 완료 보고 뒤 다음 틱(2026-11-14 00:58)에 그 줄만 끝남이 되고 구현 항목은 진행 중으로 남았다.
- **PR2 의 창**: 사용자가 그 항목 아래 "✓ 끝난 worker 7" 묶음과 펼친 보기의 7줄을 확인했다.

## 확인하지 못한 것

- **후속 PR 의 흐름을 실제 Orca 에서 끝까지 돌린 확인.** 앞 PR 이 열린 채 후속이 붙어 단계가 늘고, 후속 PR 만 먼저 머지되는 흐름이다. [실제 보드 사본과 가짜 `gh`](implementation-result.md#실제-보드-사본-확인)로만 확인했다.
- **앞 PR 이 아직 연결되지 않은 채 띄운 후속의 실제 빈도.** 이때는 단계를 더하지 않는다([설계](design.md#실패와-일관성)). 실제 Orca 확인에서 이 경우를 만나지 않았다.

## 문서 대조

2026-11-14 에 스펙, 설계, 데이터 스키마, 창 동작 문서를 머지된 두 PR 과 대조했고 어긋난 규칙은 없었다. 여러 기능이 함께 쓸 규칙으로 옮길 것도 없었다.

항목 하나에 worker 줄을 두기로 한 옛 결정 기록은 `git show 330dbf4:docs/adr/033-board-item-worker-rows.md` 로 본다.
