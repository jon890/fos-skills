# 상주 루프의 자동 머지 흐름

`queue.auto_merge` 를 켜면 상주 루프가 머지할 수 있는 PR 을 골라 머지 큐에 건다([ADR-016](../../../adr/016-orch-auto-merge.md)).
틱마다 CI 감시 뒤, 충돌 처리 앞에 한 번 돈다.
체크는 CI 감시가 남긴 기록이 아니라 그 틱에 조회한 결과로 판단한다.

| 알고 싶은 것 | 볼 곳 |
| --- | --- |
| PR 하나가 준비됐는지의 조건과 대기 문구 | `skills/orch/scripts/core/merge-readiness.ts` 의 조건 표([ADR-037](../../../adr/037-orch-merge-readiness.md)) |
| 대상, 순서, 알림 문구 | `skills/orch/scripts/loop/steps/auto-merge.ts` 머리 주석 |
| 설정 키의 뜻 | `orch config show --all <절.키>` |

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    T[틱: CI 감시 뒤] --> E{queue.auto_merge}
    E -->|false| X[건너뜀]
    E -->|true| Q{루프가 건 큐}
    Q -->|끝남| END[AUTO-MERGE-END 알림, 기록 비움]
    Q -->|도는 중| J[새 큐를 걸지 않음. 새로 준비된 같은 Run 의 PR 을 그 큐에 넘김]
    END --> P
    Q -->|없음| P{같은 저장소의 머지 큐 프로세스}
    P -->|있음| X
    P -->|없음| C[등록된 Run 의 지시서 브랜치에 든 내 열린 PR]
    C --> R{"조건 표(light) 통과"}
    R -->|아니오| W[AUTO-MERGE-WAIT 를 로그에 남김]
    R -->|예| M{마이그레이션}
    M -->|번호가 겹치거나 base 이하| CL[MIGRATION-CLASH 알림, 걸지 않음]
    M -->|더 낮은 번호의 PR 이나 예약이 큐 밖에 있음| B[기다림. 길어지면 MIGRATION-BLOCKED]
    M -->|백업 규칙 없음| WE[WATCH-ERROR auto-merge, 걸지 않음]
    M -->|없음이나 통과| O[준비된 순서로 정렬. 같은 모듈은 번호 순으로 --chain]
    O --> L[첫 PR 의 Run 의 PR 만 merge-with-finish 로 실행]
    L --> A[AUTO-MERGE 알림, 건 HEAD 를 기록]
    class T,C,O,L step
    class E,Q,P,R,M ask
    class J,END,A good
    class X,W,CL,B,WE stop
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef ask fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef good fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef stop fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

## worker 가 로컬에서 고치는 중인 PR

PR 브랜치를 연 워크트리에 PR 에 없는 커밋이나 커밋하지 않은 변경이 있으면 걸지 않고 `AUTO-MERGE-LOCAL-WORK` 를 한 번 알린다.
변경이 push 되거나 없어지면 알림 기록을 지우고 다시 건다. 루프는 이 조건을 스스로 넘기지 않는다.

이런 PR 의 원격 브랜치에는 기준 브랜치도 합치지 않는다. 합치면 worker 의 다음 push 가 거절된다.

| 합치는 자리 | 로컬 변경이 있거나 그 상태를 읽지 못할 때 |
| --- | --- |
| 상주 루프의 최신화 | `REFRESH-WAIT` 를 로그에 남기고 다음 틱에 다시 본다 |
| 머지 큐의 차례 | 합치기 바로 앞에서 다시 보고 그 PR 을 보류한다. 코디네이터가 `--allow-local` 로 넘긴 상태는 합친다 |
| 충돌 처리의 계약 파일 자동 합치기 | 합치지 않고 worker 에게 충돌을 알린다. 알릴 worker 가 없으면 다음 틱에 다시 본다 |

## 다른 큐가 돌고 있을 때

- **루프가 건 큐가 돌고 있다.** 새 큐를 걸지 않고, 준비된 PR 을 그 큐에 넘긴다([ADR-020](../../../adr/020-orch-loop-refresh.md)).
  - 그 큐와 같은 Run 의 PR 만 넘긴다.
  - 마이그레이션을 더한 PR 은 번호 순서를 다시 맞춰야 해서 넘기지 않고 큐가 끝나기를 기다린다.
  - 큐는 차례 PR 의 체크를 기다리는 동안, 넘겨받은 PR 이 겹치지 않으면 먼저 머지한다.
- **코디네이터가 건 큐가 돌고 있다.** 걸지 않는다. 무엇을 기다리는지는 로그의 `AUTO-MERGE-HELD` 줄에 남는다.
  - 다른 저장소의 큐와 테스트 프로세스는 세지 않는다.
  - 큐가 끝난 뒤 열려 있는 PR 은 마무리가 기다리는 중이어도 다시 대상이다.
- **루프가 멈췄다.** 큐는 따로 실행한 프로세스라 이어 돈다. 다시 뜬 루프가 큐의 끝을 확인해 `AUTO-MERGE-END` 를 보낸다.

## 큐가 멈춰 PR 이 남았을 때

- 같은 HEAD 는 다시 걸지 않는다. worker 가 push 해 HEAD 가 바뀌면 다시 대상이 된다.
- 코디네이터는 `AUTO-MERGE-END` 의 끝 줄(`QUEUE-HELD`, `STOP`)로 이유를 보고 직접 건다.
- 다른 큐가 먼저 그 PR 을 맡아 시작하지 못한 큐면, 같은 HEAD 라도 다음 틱에 다시 판정한다.

## 리뷰 조건

- 리뷰 설정(`trusted_bots`, `review_checks`)이 없으면 어떤 PR 도 걸지 않는다. 코디네이터의 직접 머지는 막지 않는다.
- 지금 HEAD 에 성공한 리뷰 체크나 믿는 봇의 영수증이 있어야 한다. 없으면 HEAD 마다 한 번 `AUTO-MERGE-NO-REVIEW` 를 보낸다.
- `queue.auto_review.skip_authors` 에 적은 봇의 PR 은 리뷰 체크가 건너뛰어졌어도(`SKIPPED`) 통과한다. 실패, 취소, 도는 중, 체크 없음은 그대로 막고, 실패한 뒤 건너뛴 것도 막는다.
- 다시 리뷰받을 지적이 없으면 앞 커밋의 봇 영수증도 인정한다.
- 리뷰 댓글의 문구로는 정하지 않는다.

설정 방법은 `orch config show --all queue.auto_review` 가 보인다.

## 순서와 마이그레이션

- **PR 이 여러 Run 의 것이다.** 첫 PR 의 Run 것만 건다. 나머지는 그 큐가 끝난 뒤에 건다.
- **번호가 겹친다.** base 의 번호 이하이거나 다른 열린 PR, 다른 브랜치의 예약과 같으면 걸지 않고 `MIGRATION-CLASH` 로 알린다.
- **더 낮은 번호가 아직 머지되지 않았다.** 높은 번호 PR 은 기다린다. PR 이 없는 예약도 같다([ADR-017](../../../adr/017-orch-migration-reserve.md)).
  - `migrations.blocked_after_sec` 를 넘으면 `MIGRATION-BLOCKED` 가 막는 쪽과 재예약 명령을 알린다.
- **낮은 번호 PR 이 이번 큐에서 빠진다.** 그 PR 을 기다리는 같은 모듈의 높은 번호 PR 도 뺀다.

번호를 받는 순서는 [번호 예약 흐름](../migration-reserve/flow.md)에 있다.

## 정보를 읽지 못했을 때

읽지 못한 채로 걸지 않는다.

| 읽지 못한 것 | 그 틱에 걸지 않는 범위 | 알림 |
| --- | --- | --- |
| 열린 PR 목록 | 모든 PR | `WATCH-ERROR prs` |
| 보드 파일 | 모든 PR | `WATCH-ERROR auto-merge` |
| 지시서 폴더나 파일 | 그 지시서로 찾을 PR | 없음 |
| 필수 체크 규칙 | 그 base 의 PR | `WATCH-ERROR ci` |
| PR 의 리뷰, 스레드, 파일 | 그 PR | `WATCH-ERROR auto-merge` |
| 열린 PR 의 마이그레이션 목록, 예약 파일 | 마이그레이션이 든 PR | `WATCH-ERROR auto-merge` |

- 예약 파일에 형식이 틀린 항목이 있어도 마이그레이션이 든 PR 을 걸지 않는다. `orch queue reserve prune` 이 그 항목을 뺀다.
- 옛 `gh` 는 파일을 새로 더했는지 알려 주지 않는다. 이때는 새로 더한 파일로 본다.
  - 기존 마이그레이션을 고친 PR 이 막힐 수 있지만, 겹친 번호를 놓치는 것보다 안전하다.
