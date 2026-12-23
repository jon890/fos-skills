# 마이그레이션과 ADR 번호 예약 흐름

여러 worker 가 같은 번호의 파일을 만들지 않게, 파일을 만들기 전에 번호를 받는다([ADR-017](../../../adr/017-orch-migration-reserve.md)).
worker 는 `orch queue reserve` 를 부른다. ADR 은 `--kind adr` 로 같은 흐름을 탄다.
옵션, 출력, 종료 코드는 `skills/orch/scripts/queue/reserve-migration.ts` 머리 주석에 있다.

```mermaid
---
config:
  look: handDrawn
---
flowchart TD
    W[worker: orch queue reserve] --> Q[잠금 밖에서 base, 열린 PR, 정리할 예약을 조회]
    Q -->|base 나 열린 PR 을 읽지 못함| E[LOOKUP-FAIL, 종료 코드 1, 예약하지 않음]
    Q --> L[예약 잠금 잡기]
    L -->|못 잡음| F[LOCK-TIMEOUT, 종료 코드 4]
    L --> P[예약을 다시 읽고 끝난 예약을 지움]
    P --> S{같은 브랜치와 모듈의 예약}
    S -->|설명이 같고 번호가 유효| R[그 예약을 돌려줌 reused]
    S -->|설명이 같지만 번호가 무효| N2[새 번호 renewed]
    S -->|--again 으로 설명만 바꿈, 번호 유효| K[번호를 유지하고 설명과 경로만 바꿈]
    S -->|--again 으로 설명을 바꿨는데 예약이 여럿| U[후보를 보이고 종료 코드 2]
    S -->|같은 설명의 예약이 없거나 그 밖의 --again| N[가장 큰 번호의 다음 번호. 14자리 시각이면 1초 뒤]
    K --> WR[예약 파일에 쓰고 잠금 풂]
    N --> WR
    N2 --> WR
    R --> O[RESERVED 모듈 번호 경로]
    WR --> O
    class W,Q,L,P step
    class S ask
    class R,K,O,N,N2,WR good
    class E,F,U stop
    classDef step fill:#E8F1FB,stroke:#3B7DD8,stroke-width:1.5px,color:#0B2545
    classDef ask fill:#FFF4E0,stroke:#E09A1A,stroke-width:1.5px,color:#4A3000
    classDef good fill:#E9F7EF,stroke:#2E9E5B,stroke-width:1.5px,color:#0E3B22
    classDef stop fill:#FDECEC,stroke:#D64545,stroke-width:1.5px,color:#4A0F0F
```

## 번호를 다시 부를 때

| 부르는 방법 | 결과 |
| --- | --- |
| 같은 설명으로 다시 부른다 | 같은 번호를 준다. 번호가 이미 쓰였으면 새 번호를 준다 |
| 같은 설명에 `--again` 을 준다 | 새 번호를 준다 |
| 설명을 바꾸고 `--again` 없이 부른다 | 앞 예약을 두고 새 번호를 하나 더 준다 |
| 설명을 바꾸고 `--again` 을 준다 | 번호가 유효하면 설명과 경로만 바꾼다. 아니면 새 번호를 준다 |
| 설명을 바꾸고 `--again` 을 줬는데 예약이 여럿이다 | 바꾸지 않고 후보를 보인다. `--again V13` 처럼 옛 번호를 함께 준다 |

이미 만든 파일의 이름도 바꾸려면 `--rename` 을 함께 준다.

## 예약이 사라지는 때

다음 예약 호출이나 `orch queue reserve prune` 이 끝난 예약을 지운다.

- **PR 이 머지됐다.** 로컬 브랜치가 남아 있어도 지운다. 다른 base 로 머지된 예약이 main 쪽 PR 을 막지 않게 하려는 것이다.
- **브랜치가 원격과 로컬에서 모두 사라졌다.** 지우기 직전에 로컬 브랜치를 한 번 더 확인한다.

아래는 남긴다.

- 브랜치가 없지만 예약한 지 24시간이 지나지 않았다. 아직 브랜치를 만들지 않았을 수 있다.
- PR 이 머지 없이 닫혔고 브랜치가 있다. 다시 열 수 있다.
- 머지가 모두 예약 전의 일이고 브랜치가 있다. 브랜치 이름을 다시 쓴 것이라 옛 PR 은 세지 않는다.
- GitHub 나 원격 조회가 실패했다. 지우면 같은 번호가 다시 나간다.

예약이 남아 있는 동안 같은 모듈의 더 높은 번호 PR 은 자동 머지에서 기다린다.

## 그 밖의 상황

- **두 worker 가 동시에 예약한다.** 잠금이 한 번에 하나만 들여보내 서로 다른 번호를 받는다.
- **열린 PR 이 200개 이상이다.** 목록이 잘렸을 수 있어 예약하지 않고 `LOOKUP-FAIL` 을 낸다.
  - 자동 머지도 마이그레이션이 든 PR 을 그 틱에 걸지 않는다.
- **코디네이터가 띄울 때 번호를 잡는다.** `launch-worker` 가 지시서의 브랜치로 예약하고 지시서에 결과를 적는다.
  - worker 가 같은 모듈과 이름으로 다시 부르면 같은 번호를 받는다.
- **낮은 번호 PR 이 오래 막혀 높은 번호 PR 이 기다린다.** 코디네이터가 `MIGRATION-BLOCKED` 를 받는다.
  - 막는 쪽 worker 에게 `--again` 으로 번호를 다시 받게 한다. 루프는 파일 이름을 바꾸지 않는다.

## ADR 번호

`adr.dirs` 의 폴더마다 번호를 따로 센다. 폴더에 이미 있는 파일 이름의 꼴을 따른다.

| 꼴 | 예 | 받는 값 |
| --- | --- | --- |
| 번호 | `030-<설명>.md`, `ADR-B30-<설명>.md` | base, 열린 PR, 남은 예약에서 가장 큰 번호의 다음 |
| 날짜 | `ADR-YYYYMMDD-<설명>.md` | 결정한 날. `--date YYYY-MM-DD` 로 주고, 없으면 예약한 날의 로컬 날짜 |

- 날짜 꼴은 같은 날의 다른 설명을 허용한다. 같은 날의 같은 설명은 다음 날로 밀지 않고 거부한다.
- ADR 예약은 `state/adr-reservations.json` 에 따로 둔다. 자동 머지가 마이그레이션 번호로 세지 않는다.
- 마이그레이션을 예약할 때는 ADR 예약을 정리하지 않는다. `orch queue reserve prune` 은 둘 다 정리한다.
