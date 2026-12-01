# 무거운 검사 대기열

여러 worker 가 같은 PC 에서 빌드나 전체 검사를 돌릴 때 `heavy-slot.ts` 로 감싼다.
먼저 등록한 작업이 먼저 들어가고, `exclusive` 로 분류한 검사(전체 CI, 브라우저 검사 같은 것)는 모든 자리가 빌 때 혼자 실행한다. 분류가 맞지 않는 전체 검사는 `--exclusive` 로 지정한다.

```bash
orch slot heavy -- ./bin/build.sh
orch slot heavy --exclusive -- ./bin/ci.sh
```

어떤 명령이 혼자 실행할지(`exclusive`), 자리 하나를 쓸지(`normal`), 대기열을 거치지 않을지(`light`)는 저장소의 `.orch/config.json` 의 `heavy` 절이 정한다.
설정이 없으면 모든 명령이 자리 하나를 쓴다(`normal`). 가벼운 명령도 자리를 기다리지만, 잘못 분류해 전체 검사를 동시에 돌리는 것보다 안전하다.
코디네이터가 다음처럼 설정한다. 정규식은 저장소 명령에 맞게 바꾼다.

```bash
orch config set heavy.exclusive '["local-ci", "playwright", "browser"]' heavy.light '["^(git|ls|cat|true|test)(\\s|$)"]' --json
```

동시에 실행할 일반 검사 수는 `orch config set heavy.slots 2 --json` 처럼 저장소 설정에 둔다. 설정은 양의 정수를 받는다.
자리 수는 `--slots`, `HEAVY_SLOTS`, `heavy.slots`, 기본값 3 순으로 적용한다.
호출에 지정한 값이 저장소 설정과 다르면 실제로 쓴 값을 표준 오류에 알린다.
같은 대기열의 호출은 자리 수를 맞춘다. 자리 수를 바꿀 때는 실행 중인 검사가 끝날 때까지 기다린다.

`heavy.wait_idle` 은 이미지 빌드처럼 대기열 밖에서 도는 무거운 프로세스가 끝날 때까지 자리를 잡지 않고 기다리게 한다.
분류 규칙의 차례, `wait_idle` 의 시간 초과, 자리 수, 대기열 폴더, 환경 변수, 메모리 대기와 종료 코드는 `heavy-slot.ts` 머리 주석이 소유한다.

**자리를 오래 쥔 검사는 상주 루프가 알린다.** 자리를 잡은 시각을 등록에 남기고, 상한(기본 30분, `HEAVY_HOLD_MAX` 초)을 넘기면 루프가 `HEAVY-SLOT-HELD` 로 코디네이터를 깨운다.
루프는 알리기만 하고 프로세스를 끊지 않는다. 알림의 명령줄과 그 pid 의 워크트리로 어느 worker 의 검사인지 찾고, 그 worker 에게 끝났는지 묻거나 사용자에게 끊을지 묻는다.
루프가 대기열 폴더를 찾는 규칙은 `loop/steps/heavy-slot.ts` 머리 주석의 「자리 보유 확인」 이 소유한다. 저장소 스크립트가 `HEAVY_SLOT_DIR` 로 다른 폴더를 쓰면 루프에도 같은 값을 준다.

저장소마다 대기열 폴더를 달리하면 서로 제한하지 않는다. PC 전체 사용량을 제한하려면 여러 저장소에서 같은 폴더를 쓴다.
다른 폴더를 쓰는 옛 대기열은 여기서 제한하지 않는다. 대기열 밖에서 실행한 명령은 `wait_idle` 에 적은 것만 기다린다.
기본 폴더는 주 checkout 기준이라 다른 워크트리에서도 같은 대기열을 쓴다.
