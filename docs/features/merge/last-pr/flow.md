# 마지막 PR 판정 흐름

업무 하나를 PR 여러 개로 나누면, 마지막 PR 이 머지됐을 때만 업무를 완료한다.
머지 큐는 PR 마다 마무리(`finish-pr`)를 함께 건다. 마무리는 배포를 확인한 뒤 이 PR 이 마지막인지 정한다([ADR-014](../../../adr/014-orch-auto-last-pr.md)).

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    Q[merge-with-finish PR 목록] --> F[PR 마다 finish-pr 시작]
    Q --> MQ[merge_queue 차례대로]
    MQ -->|base 와 충돌| CF[CONFLICT 로 빼고 QUEUE-CONFLICT 알림]
    CF --> CH{묶음 안 뒤 PR}
    CH -->|예| SK[SKIP]
    CH -->|아니오| MQ
    MQ -->|머지| F2[finish-pr: 머지 확인, worker 정리, 배포 확인]
    F --> F2
    F2 --> J{표시}
    J -->|PR!| L[마지막]
    J -->|PR~| M[중간]
    J -->|없음| A{업무 번호, 남은 PR, 남은 지시서}
    A -->|남은 것 없음| L
    A -->|남은 것 있음| M
    A -->|판정 못 함| M
    L --> LD[지시서를 휴지통으로 옮김, after-deploy last_of_task=true, 남은 단계가 없으면 보드 done]
    M --> MD[지시서 유지, after-deploy last_of_task=false, 보드의 merged-pr 에 PR 번호를 적음]
    class Q,F,MQ,F2 step
    class CH,J,A ask
    class L,LD,M,MD good
    class CF,SK stop
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef ask fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef good fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef stop fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

## 표시가 없을 때

`PR!` 는 마지막, `PR~` 는 중간이라고 사람이 정한 표시다. 표시가 없으면 아래를 모두 만족할 때 마지막으로 본다.

- PR 제목, 브랜치 이름, 보드 항목 가운데 하나에서 업무 번호를 찾았다.
- 같은 업무의 다른 열린 PR 이 없다.
- 같은 업무의 남은 지시서가 없다. 지시서 폴더를 설정하지 않았으면 이 조건은 보지 않는다.

정확한 조건은 `skills/orch/scripts/lib/pr/last-pr.ts` 머리 주석에 있다.
표시를 언제 붙이는지는 [머지와 정리의 「마지막 PR 판정」](../../../../skills/orch/references/cleanup.md#마지막-pr-판정)에 있다.

## 판정하지 못했을 때

- 업무 번호 규칙이 없거나 GitHub 조회가 실패하면 판정하지 못한다. 이때는 중간 PR 로 본다.
- 업무를 일찍 완료하면 되돌리기 어려워서다.
- 다만 열린 PR, 작업 중인 worker, 남은 일이 모두 없고 모든 단계가 끝났으면 보드 항목은 닫는다. GitHub 조회 실패는 여기서 뺀다.

## 배포와 요청

- 배포가 실패하거나 시간을 넘겨도 판정하고 `after-deploy` 를 낸다. 보드 항목은 끝내지 않는다.
- 다른 저장소에서 받은 요청의 항목을 닫으면 요청도 끝내고 보낸 쪽에 알린다.
- 항목이 아직 열려 있으면 `REQUEST-OPEN` 을 낸다. 코디네이터가 결과를 확인한 뒤 요청을 닫는다.
- 보드 동기화도 머지를 본 틱에 같은 조건으로 확인한다.
