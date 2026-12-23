# 무거운 검사 대기열

**빌드, 전체 검사, 브라우저 검사처럼 CPU 와 메모리를 크게 쓰는 명령은 `orch slot heavy -- <명령>` 으로 감싼다.**
대기열은 맥 하나에 하나이고 모든 저장소가 함께 쓴다. 줄은 모듈 검사(기본)와 오래 걸리는 일 둘이며, 맥이 바빠도 안전 상한 안에서 줄마다 하나는 돈다. 옵션과 종료 코드는 `orch slot heavy --help` 가 보여 준다.

- 다른 검사와 겹치면 안 되는 전체 CI 는 `--exclusive` 를 주거나 저장소 설정에서 `exclusive` 로 분류한다.
- 로컬 스택 기동처럼 오래 걸리는 일은 `--long` 을 주거나 저장소 설정의 `heavy.long` 에 적는다. 적지 않으면 모듈 검사 줄에 서서 짧은 검사를 막는다.
- 대기가 도구의 시간 제한을 넘을 수 있으니 백그라운드로 띄운다. worker 는 결과를 받기 전에 턴을 끝내지 않는다.
- 이 저장소의 `node scripts/run-tests.ts --changed` 는 필요할 때 스스로 대기열을 거치므로 감싸지 않는다([기여 안내](../../../docs/contributing.md#테스트)).

## 저장소 설정

설정이 없으면 모든 명령이 자리 하나를 쓴다. `.orch/config.json` 의 `heavy` 절로 분류한다. 분류 규칙과 `heavy.wait_idle` 은 `scripts/slot/heavy-slot.ts` 머리 주석이 설명한다.

```bash
orch config set heavy.exclusive '["local-ci", "playwright", "browser"]' heavy.light '["^(git|ls|cat|true|test)(\\s|$)"]' --json
orch config set heavy.weights '{"gradlew": 2}' --json
orch config set heavy.long '["local-stack\\.ts .*up"]' --json
```

이 맥의 자리 상한(`capacity.slot_max`, 기본 4)과 CPU 여유 기준(`capacity.open_cpu`, `capacity.close_cpu`)은 `--machine` 설정이다. CPU 를 늘 점유하는 프로세스가 있는 맥은 기본 기준에 걸려 검사가 줄마다 하나씩만 돈다.

## 원격 실행

저장소 설정에 `remote` 절을 두면 대상 명령을 원격 호스트에서 돌려 맥 부하를 나눈다. 호스트는 `remote.host` 의 ssh 별칭 하나이고 회사 저장소에는 회사 장비의 별칭만 적는다.

```bash
orch config set remote.host '"homeserver"' remote.commands '["run-tests\\.ts"]' --json
orch config set heavy.local_only '["test:visual"]' --json
```

- macOS 에서만 같은 결과가 나오는 검사는 `heavy.local_only` 에 두거나 `HEAVY_LOCAL=1` 로 맥에서 돌린다.
- JDK 와 브라우저가 필요하면 `remote.jdk`, `remote.browsers` 를 둔다. headless Chromium 검사는 `chromium-headless-shell` 도 함께 적는다. 빠지면 준비는 통과하고 검사가 실패한다.
- 원격 준비는 `orch doctor` 의 `REMOTE-READY` 목록으로 인스턴스를 맡은 저장소의 메인 세션에 요청한다.

## 큰 이미지 빌드

여러 저장소의 worker 는 Docker VM 하나를 함께 쓴다. CUDA 이미지처럼 큰 빌드는 겹치면 디스크가 차거나 메모리 부족(종료 코드 137)으로 죽으므로 `orch slot docker -- <빌드 명령>` 으로 감싼다.
빌드가 쓸 크기를 알면 `--min-disk`, `--min-mem` 으로 올린다. 여유가 모자라 124 로 끝나면 자기 작업이 만든 이미지만 지우고 다시 부른다. 다른 작업의 이미지는 지우지 않고 코디네이터에게 알린다.

## 자리를 오래 쥔 검사

상한(기본 30분)을 넘기면 상주 루프가 `HEAVY-SLOT-HELD` 로 알리기만 하고 프로세스를 끊지 않는다.
알림의 명령줄과 pid 의 워크트리로 어느 worker 의 검사인지 찾아, 그 worker 에게 끝났는지 묻거나 사용자에게 끊을지 묻는다.

## 테스트용 고정 자리 수 대기열

`--slot-dir` 이나 `HEAVY_SLOT_DIR` 은 테스트와 진단에만 쓴다. 실제 검사를 이렇게 돌리면 맥 전체 묶음을 벗어난다.
