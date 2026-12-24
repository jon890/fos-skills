# orch 이벤트 흐름

orch 명령은 worker 띄우기, CI, 머지, 정리 같은 단계마다 이벤트를 낸다.
저장소에 `.orch/hooks/<이벤트>.ts` 가 있으면 그 시점에 실행한다. 없으면 orch 의 기본 동작만 한다([ADR-009](../../../adr/009-orch-event-handlers.md)).

| 알고 싶은 것 | 볼 곳 |
| --- | --- |
| 핸들러를 쓰는 법과 실패 줄 읽기 | [핸들러 양식](../../../../skills/orch/templates/hook.ts) |
| 핸들러가 받는 입력과 종료 코드 | [orch 이벤트 핸들러 입력](../../../data-schema.md#orch-이벤트-핸들러-입력) |
| 기본 동작과 저장소 핸들러의 경계 | [orch 코어와 핸들러](../../../code-architecture.md#orch-코어와-핸들러) |

```mermaid
---
config:
  look: handDrawn
---
%%{init: {"theme":"base","themeVariables":{"fontFamily":"'Noto Sans KR', sans-serif","fontSize":"14px","lineColor":"#7A8594","primaryTextColor":"#1D1F23","edgeLabelBackground":"#FFFFFF","clusterBkg":"#FAFAFA"},"flowchart":{"curve":"basis","nodeSpacing":40,"rankSpacing":60,"padding":14}}}%%
flowchart TD
    subgraph W[worker]
        L[before-launch] --> LA[worker-launched]
        LA --> Q[worker-question]
        LA --> D[worker-done]
        LA --> LO[worker-lost]
        LA --> ST[worker-stalled]
    end
    subgraph P[PR 과 CI]
        OPEN[PR 열기] --> CP[ci-passed]
        OPEN --> CF[ci-failed]
        OPEN --> CO[pr-conflict]
    end
    LA --> OPEN
    subgraph M[머지 큐]
        CP --> BM[before-merge] --> VM[verify-merged] --> AM[after-merge]
        AM --> AQ[after-queue]
        AM --> AD[after-deploy]
    end
    subgraph C[정리]
        AD --> BC[before-cleanup] --> AC[after-cleanup]
    end
    subgraph T[상주 루프]
        TK[tick]
        SR[session-resume]
        DP[decision-pending]
    end
    class L,LA,Q,D,LO,ST c1
    class OPEN,CP,CF,CO c2
    class BM,VM,AM,AQ,AD c3
    class BC,AC c4
    class TK,SR,DP c5
    classDef c1 fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef c2 fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef c3 fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef c4 fill:#F3EAFB,stroke:#8E4EC6,stroke-width:1.5px,color:#2E1145
    classDef c5 fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
    style W fill:#F6FAFE,stroke:#3B7DD8,stroke-dasharray:4 3
    style P fill:#F5FBF7,stroke:#2E9E5B,stroke-dasharray:4 3
    style M fill:#FFFAF0,stroke:#E09A1A,stroke-dasharray:4 3
    style C fill:#FAF5FD,stroke:#8E4EC6,stroke-dasharray:4 3
    style T fill:#FEF6F6,stroke:#D64545,stroke-dasharray:4 3
```

## 이벤트 목록

"거부" 가 예인 이벤트는 핸들러가 다음 동작을 막을 수 있다.
거부할 수 있는 이벤트는 핸들러가 먼저 돌고, 나머지는 기본 동작 뒤에 핸들러가 돈다.

| 이벤트 | 내는 명령 | 시점 | 거부 |
| --- | --- | --- | --- |
| `before-launch` | `launch-worker` | 워크트리를 만든 뒤, worker 를 시작하기 전 | 예 |
| `worker-launched` | `launch-worker`, `send-to-worker` | worker 를 띄운 뒤, 또는 후속 지시를 보낸 뒤 | 아니오 |
| `worker-question` | `orch-loop` | 기술 질문이나 일반 escalation 을 처음 알릴 때와 다시 알릴 때 | 아니오 |
| `decision-pending` | `orch-loop` | 새 사용자 결정 질문이나 보드의 미완료 결정 줄을 찾았을 때 | 아니오 |
| `worker-done` | `orch-loop` | `worker_done` 을 받고 완료 근거를 확인한 뒤 | 아니오 |
| `worker-lost` | `orch-loop` | 끊긴 dispatch 를 처음 알릴 때 | 아니오 |
| `worker-stalled` | `orch-loop` | worker 화면이 같은 상태로 멈춰 있을 때 | 예 |
| `ci-passed` | `orch-loop` | CI 가 통과한 것을 처음 본 때 | 아니오 |
| `ci-failed` | `orch-loop` | 체크 하나가 실패한 것을 처음 본 때 | 아니오 |
| `ci-missing` | 없음 | 이름만 등록돼 있다. 핸들러를 두어도 불리지 않는다 | 아니오 |
| `pr-conflict` | `notify-conflicts`, `orch-loop` | 내 PR 이 base 와 충돌하는 것을 처음 본 때 | 아니오 |
| `before-merge` | `merge_queue` | PR 마다 머지 직전, HEAD 를 고정한 뒤 | 예 |
| `verify-merged` | `merge_queue` | PR 과 base 를 합친 사본을 만든 뒤 | 예 |
| `after-merge` | `merge_queue` | PR 하나가 MERGED 인 것을 확인한 뒤 | 아니오 |
| `after-queue` | `merge_queue` | 머지 큐가 끝나거나 멈춘 뒤 | 아니오 |
| `after-deploy` | `finish-pr` | 배포와 마지막 PR 을 확인한 뒤, 보드 항목을 끝내기 전 | 아니오 |
| `before-cleanup` | `cleanup-sweep` | 워크트리 하나를 지우기 직전. `--apply` 일 때만 | 예 |
| `after-cleanup` | `cleanup-sweep` | 저장소 하나의 정리(`--apply`)가 끝난 뒤 | 아니오 |
| `tick` | `orch-loop` | 루프가 한 번 돌 때마다 등록된 Run 하나에 한 번 | 아니오 |
| `session-resume` | `orch-doctor --run` | 압축이나 재시작 뒤 코디네이터가 doctor 를 부를 때 | 아니오 |

## worker 이벤트

- `before-launch`: 기본 동작은 지시서, 허락 줄, deny 규칙 검사다.
  - 핸들러는 저장소의 동시 worker 상한을 지키거나 준비되지 않은 개발 환경을 거부할 수 있다.
- `worker-launched`: 기본 동작은 worker 의 실행 설정과 배정 기록이다.
  - 핸들러는 개발 서버 접속 설정을 워크트리에 복사할 수 있다.
- `worker-question`: 기본 동작은 로그의 `QUESTION`, `REMINDER` 줄이다. 핸들러는 메신저 알림에 쓸 수 있다.
- `decision-pending`: 기본 동작은 현재 코디네이터에게 사용자에게 물으라고 요청하는 것이다. 핸들러를 두면 기본 전달을 대신한다.
- `worker-done`: 기본 동작은 근거가 부족한 완료 보고를 따로 알리는 것이다.
  - 핸들러는 저장소 고유의 완료 조건을 확인해 결과를 출력에 붙일 수 있다.
- `worker-lost`: 기본 동작은 `WORKER-LOST` 메시지와 상태 기록이다. 핸들러는 runner 호스트의 상태를 확인할 수 있다.

### 멈춘 worker

루프는 등록된 Run 의 살아 있는 worker 화면을 읽는다.
모델 오류(`error`) 화면이 `pipeline.stall_ticks` 의 틱 수만큼 이어지면 `worker-stalled` 를 낸다.

- 입력을 기다리는 화면(`idle`)은 설정으로 켰을 때만 본다.
- 사람이 끊은 화면(`interrupted`)에는 내지 않는다.
- 핸들러가 없으면 `error` 멈춤마다 `pipeline.stall_error_retries` 번까지 "계속 진행해" 를 보낸다.
- 핸들러가 있으면 이 기본 동작은 돌지 않는다. 다시 시도할지와 횟수는 핸들러가 정한다.
- 핸들러가 0 으로 끝난 뒤에도 같은 화면이 그 틱 수만큼 더 이어지면 이벤트를 다시 낸다.
- 핸들러의 거부는 코디네이터에게 넘긴다는 뜻이다.

아래 경우에는 그 Run 에 `WORKER-STALLED` 를 보낸다.

- 핸들러가 넘겼거나 실패했다.
- 핸들러가 없고 다시 시도할 횟수를 다 썼다.
- 핸들러가 없고 `error` 가 아닌 멈춤이다. 다시 시도하지 않고 바로 알린다.
- 핸들러가 없고 일시 중지한 worker 가 `error` 로 멈췄다. "계속 진행해" 를 보내지 않고 바로 알린다.

사용 한도 화면은 이 흐름을 타지 않는다. 루프가 틱 수와 관계없이 한도 멈춤마다 `WORKER-LIMITED` 를 한 번 보낸다. 다시 일하다 또 한도에 걸리면 새로 알린다.
판정 기준은 `skills/orch/scripts/loop/steps/stalls.ts` 머리 주석에 있다.

이렇게 정한 이유는 아래와 같다.

- 사용자 결정 2026-10-26: 코어는 이벤트를 내고 저장소 고유의 일은 핸들러가 맡는다. 스크립트를 늘리지 않고, 개입은 그 Run 이 띄운 worker 에만 한다.
- 사용자 결정 2026-11-17: 모델 오류 멈춤을 다시 진행시키는 일은 코어 기본으로 옮겼다. 저장소마다 같은 핸들러를 복사하게 돼서다. 모델 교체처럼 저장소마다 다른 개입은 핸들러가 정한다.
- `error` 로 보는 것은 에이전트가 오류를 그리는 공통 형식뿐이다. 한도나 용량 초과 같은 문구를 코어 정규식에 쌓으면 에이전트가 바뀔 때마다 코어를 고쳐야 한다. 나머지는 입력의 `lines` 로 핸들러에 넘긴다.
- 같은 멈춤인지는 마지막 메시지 묶음과 오류 줄 수로 본다. 화면 전체를 비교하면 경과 시간이나 진행 표시가 틱마다 바뀌어 멈춤을 세지 못한다.
- 알린 멈춤을 정한 틱 뒤에 다시 알리지 않는다. 코디네이터가 일부러 둔 멈춤도 계속 깨우게 된다.
- 핸들러를 멈춤마다 한 번만 부르지도 않는다. 다시 시도한 worker 가 같은 오류로 끝나면 화면이 앞과 같아 조용히 멈춘 채 남는다.
- 핸들러가 넘길 때 쓰는 새 종료 코드는 두지 않았다. 거부(10)가 이미 핸들러가 처리하지 않는다는 뜻과 이유 줄을 가진다.
- `idle` 을 기본으로 끈 것은 백그라운드 작업이나 긴 빌드를 기다리는 정상 화면과 구분되지 않아서다.

감당할 것은 아래와 같다.

- 틱마다 살아 있는 dispatch 수만큼 화면 조회가 는다.
- 판정은 화면 글자에 기댄다. 에이전트가 오류나 끊김 문구의 꼴을 바꾸면 `core/screen.ts` 를 고친다.
- 핸들러 환경의 가드는 실수를 막는 장치이고 보안 경계가 아니다. `ORCH_REAL_ORCA` 가 보이므로 핸들러가 일부러 부르면 가드를 거치지 않는다.

## PR 과 CI 이벤트

- `ci-passed`: 기본 동작은 현재 HEAD 의 통과 기록이다.
  - `queue.allow_no_checks` 를 켜고 필수 체크 이름이 없는 저장소에서는 체크가 하나도 없는 HEAD 도 통과로 본다.
- `ci-failed`: 그 PR 의 살아 있는 worker 에게 알리고 Run 에 `CI-FAILED` 를 보낸다.
  - 취소만 있거나 리뷰 계정의 사용 한도 때문에 실패했으면 worker 에게 보내지 않는다.
  - 취소만 있는 실패의 `CI-FAILED` 는 바로 보내지 않고 `DIGEST` 로 모아 보낸다.
  - 핸들러는 runner 장애일 때 CI 를 다시 돌릴 수 있다.
- `pr-conflict`: PR 번호, PR HEAD, 충돌 파일이 같으면 한 번만 낸다.
  - 그 PR 을 만든 worker 에게 base 를 합치라고 보낸다. dispatch 가 끝났으면 남은 터미널에 후속 지시서로 이어 쓴다.
  - 이어 쓰지 못하면 `CONFLICT-ORPHAN` 을 보낸다. 새 worker 는 띄우지 않는다.

## 머지와 배포 이벤트

- `before-merge`: 머지 조건을 확인한 뒤에 난다. 핸들러는 DB 마이그레이션 PR 앞에서 백업을 돌릴 수 있다.
- `verify-merged`: `queue.verify_merged_when` 이 맞는 PR 에만 난다.
  - 머지 큐가 사본을 만들고, HEAD 를 대조하고, 끝나면 사본을 지운다. 핸들러는 사본에서 로컬 CI 를 돌릴 수 있다.
- `after-merge`: 원격 브랜치를 지우고, 그 브랜치를 base 로 둔 내 PR 의 base 를 옮긴 뒤에 난다.
- `after-queue`: 하나라도 머지했고 핸들러가 있을 때 난다. 이번 큐에서 머지한 PR 목록을 넘긴다.
  - 머지한 PR 의 base 가 여럿이면 base 마다 한 번씩 불린다.
  - 보류나 큐 도중의 설정 오류로 멈춘 뒤에도 난다.
  - 핸들러는 로컬 배포에 쓸 수 있다. 코드 PR 목록인 `code_prs` 가 비었으면 배포를 건너뛴다.
  - 주 checkout 이 기준 브랜치에 있으면 먼저 origin 에 맞춘다. 맞추지 못하면 핸들러를 부르지 않는다.
- `after-deploy`: 핸들러는 업무의 마지막 PR 일 때 업무를 완료 처리할 수 있다. 판정은 [마지막 PR 판정 흐름](../../merge/last-pr/flow.md)에 있다.
  - 배포 워크플로가 없으면 worker 정리 직후에 난다.
  - `deploy` 가 `failure` 나 `timeout` 이어도 난다. 이때는 보드 항목을 끝내지 않는다.
  - 거부할 수 없지만 보드 항목을 끝내는 기본 동작보다 먼저 난다. 업무 완료를 보드보다 먼저 처리하던 순서를 지키기 위해서다.

## 정리와 루프 이벤트

- `before-cleanup`: 소유와 머지 여부를 확인한 뒤에 난다. 핸들러는 저장소가 남길 워크트리를 거부할 수 있다.
- `after-cleanup`: 지운 것과 남긴 것을 출력한 뒤에 난다. 핸들러는 저장소 캐시 폴더를 정리할 수 있다.
- `tick`: 간격은 `pipeline.tick_sec` 이다. 입력의 `run` 이 그 Run 이고, 주 Run 에서만 `primary` 가 true 다.
  - 저장소가 함께 쓰는 점검은 `primary` 일 때만 한다.
  - 루프가 한 틱에 하는 일의 순서는 `skills/orch/scripts/loop/orch-loop.ts` 머리 주석의 "틱" 에 있다.
- `session-resume`: 루프와 대기가 살아 있는지, 답하지 않은 질문이 있는지 넘긴다. 핸들러는 저장소 상태를 요약할 수 있다.

## 핸들러 결과에 따른 동작

| 상황 | 동작 |
| --- | --- |
| 핸들러 파일이 없다 | 기본 동작만 한다. 기록도 남기지 않는다 |
| 파일 이름이 이벤트 이름과 다르다 | 실행하지 않는다. `orch-doctor` 가 `UNKNOWN-HOOK <파일>` 로 경고한다 |
| 거부할 수 있는 이벤트를 거부한다 | `HOOK-REJECT` 를 내고 그 동작을 하지 않는다. 머지 큐는 그 PR 을 뺀다 |
| 거부할 수 있는 이벤트에서 실패하거나 시간을 넘긴다 | 거부처럼 멈춘다. 원인을 모른 채 머지하거나 지우지 않는다 |
| 나머지 이벤트에서 실패하거나 시간을 넘긴다 | `HOOK-FAIL` 을 기록하고 기본 동작을 이어 간다 |
| 같은 저장소에서 같은 이벤트가 동시에 난다 | 이벤트마다 잠금을 잡아 하나씩 실행한다 |
| worker 를 띄운 저장소가 둘 이상이다 | 그 PR 이나 워크트리가 있는 저장소의 핸들러만 돈다 |

나머지 이벤트의 실패도 아래 명령의 결과에는 남는다.

- 머지 큐는 `after-merge` 나 `after-queue` 가 실패하면 모두 머지했어도 종료 코드 3 으로 끝난다.
- 마무리는 `after-deploy` 가 실패하면 보드 항목을 끝낸 뒤 `FINISH-FAIL` 로 끝난다.
- `decision-pending` 은 다시 시도할 시각을 기록하고 나중에 다시 전달한다.

종료 코드의 정확한 계약은 `skills/orch/scripts/lib/coordinator/events.ts` 머리 주석에 있다.

### before-merge 의 base 합치기 요청

before-merge 핸들러는 종료 코드 11 로 base 를 다시 합쳐 달라고 요청할 수 있다. 다른 이벤트의 11 은 실패다.

1. 머지 큐는 그 PR 을 보류하지 않고 base 를 합친다. 큐의 최신화 설정이나 큐를 건 사람과 관계없이 같다.
2. CI 를 다시 기다린 뒤 before-merge 부터 다시 확인한다.
3. 큐 실행 하나에서 PR 마다 3번까지 따른다. 넷째 요청이면 그 PR 을 보류하고 HEAD 를 `state/hook-update-limit.json` 에 남긴다.

- 상주 루프는 한도로 보류한 HEAD 를 자동 머지하지도 최신화하지도 않는다.
- base 보다 뒤처지지 않았으면 합치지 않고 보류한다. 합칠 때 충돌하면 보통의 충돌처럼 처리한다.

## 놓치기 쉬운 일을 막는 곳

사람이나 코디네이터가 놓치기 쉬운 일을 어느 명령이 대신 처리하는지 적는다.

### 질문과 알림

- **질문이나 보고를 놓친다.** worker 의 메시지는 Orca 가 코디네이터를 직접 깨운다([ADR-027](../../../adr/027-orca-message-wake.md)).
  - 루프는 자기 알림을 Run 에 보내고, 조회 실패는 `WATCH-ERROR` 로 알린다.
- **답하지 않은 질문이 쌓인다.** 루프가 600초를 넘긴 기술 질문 묶음이 바뀔 때 `UNANSWERED` 를 보낸다.
  - 사용자 결정은 `decision-pending` 이 맡는다. 대화 중에도 미루지 않고 전달하고, 실패하면 다시 시도한다.
  - 닫힌 질문은 다시 알리지 않는다.
- **답한 결정과 질문이 보드에 남는다.** 답한 줄을 `board.ts mark` 로 끝내면 줄이 모두 끝난 결정 항목도 끝난다.
  - 답한 질문을 가려내는 기준은 [보드 결정 상자 스펙](../../board/board-decision-box/spec.md#결정-필요-수를-세는-기준)에 있다.

### 상주 루프

- **루프가 죽었거나 멈췄다.** doctor 와 status 가 `LOOP-DEAD` 를 보인다. 코디네이터가 루프를 다시 시작한다.
  - 다음 틱이 상태를 다시 확인하고, 멈췄던 시간은 `LOOP-RESTARTED` 로 알린다.
  - 살아 있는지 보는 기준은 `skills/orch/scripts/lib/coordinator/loop.ts` 머리 주석에 있다.
- **같은 저장소에 루프를 둘 띄운다.** 루프는 저장소마다 하나이고 메인 코디네이터의 Run 이 맡는다([ADR-035](../../../adr/035-orch-main-coordinator.md)).
  - 메인이 있으면 다른 Run 은 등록하지 않는다. `orch request send` 로 요청을 보낸다.
  - 메인이 없으면 Run 에 묶인 세션의 `orch loop start` 가 넘겨받는다.
  - 두 세션이 거의 동시에 시작하면 잠금을 먼저 쥔 쪽이 돌고, 진 쪽은 그 루프에 합류한다.
  - 시작이 막히면 출력 줄 끝의 `다음:` 이 할 일을 알려 준다.
- **다른 세션의 루프를 멈춘다.** `orch loop stop` 은 부른 세션의 Run 과 등록된 Run 을 대조한다.
  - 다른 Run 의 루프면 멈추지도 등록을 지우지도 않는다. 사람이 일부러 멈출 때만 `--force` 를 준다.
  - 자기 Run 만 빼려면 `--run`, 모두 멈추려면 `--all` 을 준다. 마지막 Run 이 빠지면 루프가 끝난다.
- **Run 이 루프에 등록되지 않았다.** doctor 와 status 의 안내를 따라 `orch loop start` 로 등록한다.

`orch loop` 의 출력 줄과 종료 코드는 `skills/orch/scripts/loop/orch-loop.ts` 머리 주석에 있다.

### worker 와 보드

- **머지된 줄 모르는 worker 때문에 워크트리가 남는다.** 마무리가 정리하기 전에 그 worker 에게 머지를 알린다.
  - dispatch 가 끝나기를 `finish.worker_done_timeout` 동안 기다린다.
- **PR 이 열려 있는데 worker 가 끝난다.** 그 worker 의 터미널을 남긴다. 충돌과 리뷰 반영을 같은 worker 가 이어 받는다.
  - PR 이 머지되거나 닫히면 정리가 닫는다.
- **앞 PR 을 정리하는 중에 같은 항목의 다음 worker 를 띄운다.** 보드 단계가 맞을 때까지 대기 목록에 넣는다.
  - 자리를 차지하지 않는다. 대기 목록은 `orch worker wait-list` 로 본다
- **보드 항목의 `pr` 칸이 비어 머지 뒤에도 진행 중으로 남는다.** 띄울 때 같은 워크트리의 항목을 이어 쓴다.
  - 준비됨 보고와 틱이 브랜치로 `pr` 칸을 채운다. 마무리는 빈 항목을 브랜치나 워크트리 이름으로 찾는다.
- **다른 세션이나 사람이 머지한 기능 PR 이 보드 단계에 붙지 않는다.** 루프가 기준 브랜치의 새 머지를 기능 폴더로 찾는다.
  - 첫 미완료 기능 단계와 같으면 붙인다(`orch board --help` 의 "기능 루프 항목").
- **충돌 해결이나 리뷰 반영 worker 가 보드에 새 항목을 만든다.** 이미 있는 PR 의 후속 지시서면 그 PR 의 항목에 한 줄만 남긴다.
  - 충돌 지시서는 PR 마다 하나이고 마무리가 머지 뒤 치운다([이유](../../board/board-item-workers/design.md#기존-항목에-붙이는-이유)).
- **기능 이슈와 보드 상태가 어긋난다.** 루프가 이슈를 만들어 연결하고, 보드 항목의 완료와 삭제를 보고 닫는다.
  - 조건은 [기능 이슈 추적 설계](../issue-tracking/design.md#이슈를-만드는-때)에 있다.
- **마지막 PR 인지 표시하지 않아 업무나 보드가 끝나지 않는다.** 마무리와 보드 동기화가 스스로 확인한다.
  - 순서는 [마지막 PR 판정 흐름](../../merge/last-pr/flow.md)에 있다.
- **연동 요청을 저장한 뒤 알림이나 보드 반영이 실패한다.** 받는 저장소의 루프가 같은 요청 번호로 다시 처리한다.
  - 보낸 쪽은 요청 번호나 전송 ID 로 상태를 조회한다. [요청 응답](../../../data-schema.md#요청-응답)

### 머지와 CI

- **준비된 PR 이 몇 시간씩 머지되지 않는다.** `queue.auto_merge` 를 켜면 루프가 머지할 수 있는 PR 을 큐에 건다.
  - 순서와 마이그레이션 번호 확인은 [상주 루프의 자동 머지 흐름](../../merge/merge-readiness/flow.md)에 있다.
- **충돌한 PR 하나 때문에 뒤 PR 이 머지되지 않는다.** 머지 큐가 그 PR 을 빼고 Run 에 `QUEUE-CONFLICT` 를 보낸다.
  - 순서가 있는 PR 은 `--chain` 으로 묶는다. 앞 PR 이 빠지면 뒤 PR 도 뺀다.
- **맨 앞 PR 이 막혀 뒤 PR 이 모두 기다린다.** 머지 큐가 보류한 PR 을 빼고 다음 PR 로 간다. `--stop-on-hold` 면 멈춘다.
  - 앞 PR 이 CI 를 다시 기다리는 동안에는 겹치지 않고 준비된 뒤 PR 을 먼저 머지한다.
  - 통합 테스트 기록, 리뷰 스레드, 합친 사본 검사 때문에 보류했으면 그 worker 에게 이유를 보낸다. 보내지 못하면 `QUEUE-DROPPED` 로 코디네이터에게 알린다.
- **머지할 때마다 다른 PR 의 CI 가 처음부터 돈다.** base 합치기는 머지 차례가 온 PR 과 최신화 대상 PR 에만 한다.
  - 핸들러의 `gh` 는 `update-branch` 를 거부한다.
- **공용 경로를 고친 PR 이 CI 한 번씩 줄을 선다.** `pipeline.refresh_slots` 를 켜면 루프가 뒤처진 PR 에 base 를 미리 합친다.
  - 동시에 도는 수는 그 값까지다. 머지 큐의 차례 PR 과, 큐의 앞 PR 과 겹치는 PR 은 건드리지 않는다([이유](../../merge/merge-readiness/flow.md#최신화를-미리-거는-이유)).
- **충돌 알림이 두 번 간다.** `notify-conflicts` 와 루프의 충돌 처리가 겹쳐 돌면 같은 충돌을 두 번 보낼 수 있다.
  - `state/notify-conflicts.json` 에 잠금이 없기 때문이다. 차례로 돌면 한 번만 보낸다.

### 정리와 설정

- **원격 브랜치가 쌓인다.** 머지 큐가 머지를 확인한 자리에서 지운다.
  - 틱마다 내 PR 가운데 머지된 것과, 닫혔고 head 커밋이 base 에 들어간 것의 브랜치도 지운다.
  - 그 브랜치를 base 로 둔 다른 사람의 PR 이 있거나 조회나 base 옮기기가 실패하면 남긴다.
  - 남겼으면 `after-merge` 의 `remote_branch_deleted` 가 false 다.
- **정리가 다른 세션의 산출물을 옮긴다.** `--run` 을 주면 그 Run 의 worker 와 Task 가 쓴 것만 정리한다.
  - Run 을 알 수 없는 큐 로그, 폴더, csv 는 사용자가 `--run` 없이 직접 돌릴 때만 옮긴다.
- **`config.json` 에 삭제한 셸 명령 칸이 남았다.** 보통 명령은 종료 코드 2 로 멈추고 `orch-doctor` 는 `INVALID-CONFIG` 로 알린다.
  - worker 와 머지 큐가 끝난 뒤 `orch doctor migrate-hooks --apply` 로 핸들러에 옮긴다.
