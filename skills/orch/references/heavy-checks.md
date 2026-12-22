# 무거운 검사 대기열

여러 worker 가 같은 PC 에서 빌드나 전체 검사를 돌릴 때 `heavy-slot.ts` 로 감싼다.
먼저 등록한 작업이 먼저 들어가고, `exclusive` 로 분류한 검사(전체 CI, 브라우저 검사 같은 것)는 모든 자리가 빌 때 혼자 실행한다. 분류가 맞지 않는 전체 검사는 `--exclusive` 로 지정한다.

```bash
orch slot heavy -- ./bin/build.sh
orch slot heavy --exclusive -- ./bin/ci.sh
```

**대기열은 맥 하나에 하나다.** 기본 폴더는 저장소 밖 머신 폴더(`~/.cache/orch/heavy-slot`)라 모든 저장소와 워크트리의 검사가 같은 줄에 선다.
fos-assistant 의 Gradle 과 fos-skills 의 전체 테스트가 서로를 알고 함께 묶인다. 근거는 [맥 전체 부하 스펙](../../../docs/features/machine-load/spec.md)이다.
이 저장소에서 `node scripts/run-tests.ts --changed` 를 부르면 먼저 [기여 안내](../../../docs/contributing.md#테스트)의 우선 실행 조건을 확인한다. 조건에 들면 대기열을 건너뛰고 직접 관련된 테스트와 타입 검사를 돌린다. 고른 검사를 모두 실행하는 경우에는 전체 테스트, 플러그인 검사, 테스트 파일 20개 이상일 때 스스로 대기열을 거친다.

## 자리 수

동시에 도는 검사 수는 고정값이 아니라 맥 상태로 늘고 준다.

- 맥에 여유가 있으면(최근 1분 CPU 30% 이상이 놀고 메모리 free 35% 이상) 줄 맨 앞의 검사가 자리를 하나 늘려 들어간다. 늘린 뒤 2분 동안은 더 늘리지 않는다.
- 맥이 바쁘면(CPU 여유 15% 아래나 메모리 free 35% 아래) 새 검사가 `heavy-slot: 맥이 바쁘다(...)` 를 내고 기다린다. 이미 도는 검사는 끄지 않는다.
- CPU 때문에 30분을 기다린 맨 앞 검사는 CPU 기준을 넘기고 들어간다. 메모리 때문이면 계속 기다린다.
- 자리를 기다리는 동안 1분마다 `heavy-slot: <n>분째 차례를 기다린다(앞 <m>개, <이유>)` 를 다시 낸다. 대기가 도구의 시간 제한을 넘을 수 있으니 백그라운드로 띄우고, 결과를 기다리는 명령을 이어서 부른다. worker 는 결과를 받기 전에 턴을 끝내지 않는다. 끝내면 보고 없이 멈춘 것으로 처리된다.
- 맥 상태와 관계없이 동시에 도는 검사의 무게 합은 안전 상한(기본 4)을 넘지 않는다. 안전 상한은 이 맥 하나의 설정이다.

```bash
orch config set capacity.slot_max 3 --machine
```

CPU 여유 기준(열림 30, 닫힘 15)과 worker 를 늘리는 간격(기본 120초)도 이 맥의 설정으로 바꾼다. 사양이 큰 맥에서 다른 프로세스가 CPU 를 늘 점유하면 기본 기준에 걸려 대기열이 오래 멈춘다.
닫힘 기준은 열림 기준보다 작아야 한다. 환경 변수 `ORCH_CAPACITY_OPEN_CPU`, `ORCH_CAPACITY_CLOSE_CPU` 는 설정보다 앞선다.

```bash
orch config set capacity.open_cpu 20 capacity.close_cpu 10 --machine
orch config set capacity.grow_interval_sec 60 --machine
```

여러 저장소가 worker 띄우기를 기다리면 등록 시각이 이른 요청이 먼저 뜬다. 나중에 등록한 저장소는 맥 공용 잠금을 잡기 전에 양보한다.
앞 요청이 맥 상태가 아닌 이유로 뜨지 못했거나 10분 넘게 다시 시도되지 않으면 뒤 요청도 시도할 수 있다. 앞 요청이 맥 공용 잠금을 일정 시간 계속 얻지 못했을 때도 같다. 기준 시간은 `lib/machine/launch-turn.ts` 가 정한다. 양보 이유와 30분 대기 알림에는 막는 요청의 저장소, id, 마지막 이유가 나온다.
맥이 열려 있으면 상주 루프가 한 틱에 여러 건을 등록 순서대로 띄운다. 잠금 경쟁에 걸리면 잠시 뒤, 증원 간격에 걸리면 남은 시간 뒤에 같은 틱에서 다시 시도한다. 맥이 닫히거나 상한에 이르면 다음 틱까지 기다린다.

판단 규칙과 기록 파일은 `lib/machine/machine-capacity.ts` 머리 주석이 소유한다. 저장소 설정의 `heavy.slots`, `--slots`, `HEAVY_SLOTS` 는 맥 공용 대기열에서 경고하고 쓰지 않는다.
맥에서 돈 실행은 끝날 때 그 저장소의 `state/local-checks.jsonl` 에 실행 시간, 기다린 시간, 종료 코드를 한 줄 남긴다. 로컬 대시보드의 토큰 절약 진단이 읽는다.
자리가 남아도 같은 Git 워크트리의 검사는 하나씩 실행한다. 하위 폴더에서 호출해도 같은 워크트리로 센다.

## 분류와 무게

어떤 명령이 혼자 실행할지(`exclusive`), 자리를 쓸지(`normal`), 대기열을 거치지 않을지(`light`)는 저장소의 `.orch/config.json` 의 `heavy` 절이 정한다.
설정이 없으면 모든 명령이 자리 하나를 쓴다(`normal`). 가벼운 명령도 자리를 기다리지만, 잘못 분류해 전체 검사를 동시에 돌리는 것보다 안전하다.
무거운 명령은 `heavy.weights` 로 자리를 여러 개 쓰게 한다. 정규식은 저장소 명령에 맞게 바꾼다.

```bash
orch config set heavy.exclusive '["local-ci", "playwright", "browser"]' heavy.light '["^(git|ls|cat|true|test)(\\s|$)"]' --json
orch config set heavy.weights '{"gradlew": 2}' --json
```

`heavy.wait_idle` 은 이미지 빌드처럼 대기열 밖에서 도는 무거운 프로세스가 끝날 때까지 자리를 잡지 않고 기다리게 한다.
분류 규칙의 차례, 허용량 규칙, `wait_idle` 의 시간 초과, 환경 변수, 메모리 대기와 종료 코드는 `heavy-slot.ts` 머리 주석이 소유한다.

로컬 대기열에 들어가기 전에 `gradle` 과 `gradlew` 직접 호출은 같은 작업 폴더와 환경에서 `java -version` 을 실행한다. `env JAVA_HOME=… ./gradlew` 처럼 앞에 준 환경 변수도 적용한다. `JAVA_HOME` 이 비어 있으면 PATH 에서 Java 를 찾는다. Java 를 실행할 수 없으면 대기열에 등록하지 않고 끝낸다. 데몬과 빌드 도구가 요구하는 Java 버전은 Gradle 이 검사한다.

## 큰 이미지 빌드

여러 저장소의 worker 는 Docker VM 하나를 함께 쓴다. CUDA 이미지처럼 큰 빌드가 겹치면 VM 디스크가 차거나 컴파일이 메모리 부족으로 죽으므로(종료 코드 137) `orch slot docker` 로 감싼다.

```bash
orch slot docker -- docker build -t "$IMAGE" .
orch slot docker --min-disk 40 --min-mem 6 -- ./bin/build-image.sh
```

- 자리는 이 머신에 하나라 먼저 온 빌드가 끝나야 다음 빌드가 시작한다. 위의 무거운 검사 자리와는 따로 센다.
- 차례가 오면 대기열 밖에서 도는 다른 빌드가 있는지와 VM 의 디스크, 메모리 여유를 확인한다. 기본 기준은 디스크 20GB, 메모리 2GB 다. 빌드가 쓸 크기를 알면 `--min-disk` 와 `--min-mem` 으로 올린다.
- 모자라면 최대 30분(`--wait` 초) 기다리고, 그래도 모자라면 빌드를 시작하지 않고 남은 여유와 필요한 여유를 내며 124 로 끝난다. 자기 작업이 만든 이미지만 지우고 다시 부른다. 다른 작업의 이미지는 지우지 않고 코디네이터에게 알린다.
- 빌드를 시작한 뒤의 사용량은 막지 않는다. 컴파일 작업 수는 빌드 인자로 줄인다.

확인 방법은 `docker-gate.ts`, 옵션과 종료 코드는 `docker-slot.ts` 머리 주석이 소유한다.

## 실행 등급과 남은 검사

대기열이 돌리는 검사는 macOS 의 utility 등급으로 돈다. worker 셸은 이미 이 등급이라, 사람이 터미널에서 부른 검사도 같은 등급으로 맞춘다.
검사는 지킴이 프로세스 아래에서 돈다. heavy-slot 이 강제로 끝나거나, 부른 에이전트(Claude, Codex)가 사라지거나, 터미널이 닫혀 HUP 을 받으면 검사를 끝내고 자리를 반납한다(종료 코드 129). 끊긴 worker 의 검사가 부모 없이 남지 않게 하려는 것이다.

## 원격 실행

저장소 설정에 `remote` 절을 두면 대상 명령을 그 저장소의 원격 호스트에서 돌려 맥 부하를 나눈다. 절이 없으면 원격으로 가지 않는다.
호스트는 `remote.host` 의 ssh 별칭 하나뿐이다. 호출 옵션이나 환경 변수로 바꾸지 못하고, 되돌아가는 곳은 늘 맥이다. 회사 저장소에는 회사 장비의 별칭만 적는다.

```bash
orch config set remote.host '"homeserver"' remote.commands '["run-tests\\.ts"]' --json
orch config set heavy.local_only '["test:visual"]' --json
```

- 워크트리(추적 파일과 무시되지 않은 새 파일)를 묶어 보내고 원격 임시 폴더에서 돌린 뒤 지운다. 원격에는 lockfile 별 의존성 캐시만 남는다.
- 기본은 맥이 한가해도 원격이다. `remote.when` 을 `busy` 로 두면 맥 상태가 닫혔을 때만 보낸다.
- 원격 검사는 맥 대기열의 자리를 쓰지 않고 호스트마다 자리(`remote.slots`, 기본 2)를 따로 센다. 차면 `heavy-slot: 원격 <별칭> 차례를 기다린다` 를 낸다.
- 끝나면 출력 끝에 `heavy-slot: 원격 <별칭>(<호스트>)에서 돌았다` 가 나오고, 종료 코드는 원격 검사의 것이다. 검사가 실패하면 맥에서 다시 돌리지 않는다.
- 접속, 전송, node 버전, 의존성 설치, JDK, 브라우저 준비가 실패하거나 도는 중 연결이 끊기면 이유를 내고 맥 대기열에서 처음 부른 순서로 돈다.
- `remote.jdk`(예: `"21"`)를 두면 원격 `java -version` 의 주 버전이 같아야 한다. `JAVA_HOME` 이 있으면 그 java 를, 없으면 PATH 의 java 를 본다.
- 워크트리 루트에 `gradlew` 가 있으면 Gradle 저장소로 본다. 원격은 빌드 설정 파일 해시별 `~/.cache/orch-remote/gradle/<해시>` 를 `GRADLE_USER_HOME` 으로 쓴다. 14일 쓰지 않은 해시 폴더는 원격 검사마다 준비 맨 앞에서 지운다. 데몬은 끄고 JVM 임시 파일은 검사 `TMPDIR` 에 둔다. 사설 저장소 자격 증명은 원격 계정의 `~/.gradle/gradle.properties` 를 링크로 쓰고 맥에서 보내지 않는다. `build/` 는 보내지 않아 원격은 늘 처음부터 빌드하고, 맥은 콘솔 출력과 종료 코드만 받는다.
- `remote.browsers`(예: `["chromium", "chromium-headless-shell"]`)를 두면 의존성의 `playwright-core` 가 정한 리비전 폴더가 원격 브라우저 캐시에 있어야 한다. 캐시는 `PLAYWRIGHT_BROWSERS_PATH`, 없으면 Linux 는 `${XDG_CACHE_HOME:-~/.cache}/ms-playwright` 다. 내려받지 않으므로 준비는 원격 인스턴스를 맡은 저장소에 요청한다.
  - headless 로 도는 Chromium 검사는 Playwright 1.49 부터 `chromium-headless-shell` 을 쓴다. 함께 적지 않으면 준비는 통과하고 검사가 실패로 보고된다.
  - 플랫폼별 리비전(`revisionOverrides`)이 있는 브라우저는 후보 리비전 폴더 가운데 하나만 있어도 준비된 것으로 본다.
- 보내는 명령줄의 맥 node 경로는 원격 PATH 의 `node` 로, 워크트리 안 절대경로는 작업 폴더 기준 상대 경로로 바꾼다. 워크트리 밖 절대경로(예: `--out /var/...`)가 있으면 원격으로 보내지 않고 맥에서 돈다.
- 원격 임시 폴더에는 보낸 파일을 추적하는 git 저장소를 새로 만든다(커밋과 기준 브랜치는 없다). `git ls-files` 를 보는 검사는 맥과 같게 돌고, `run-tests.ts --changed` 는 대기열로 다시 띄울 때 고른 목록을 인자로 넘겨 원격에서도 같은 것을 돈다.
- 원격 검사의 `TMPDIR` 은 끝나면 함께 지우는 원격 임시 폴더다. 원격에서 돈 `run-tests.ts` 가 실패하면 실패한 테스트의 로그를 `원격 로그 <파일>:` 아래에 내므로 맥 출력에서 원인을 본다.
- `heavy.local_only` 에 맞는 macOS 전용 검사(화면 비교처럼 macOS 에서만 같은 결과가 나오는 검사)는 원격 대상이어도 맥에서 돈다.
- 부른 쪽이 `HEAVY_LOCAL=1` 을 주면 원격 대상이어도 맥에서 돈다. `run-tests.ts --changed` 는 플러그인 검사(`claude` 가 필요하다)가 들었거나 `--local` 을 받았을 때 이 값을 준다.

시도마다 `<orch 루트>/state/remote-runs.jsonl` 에 저장소, 별칭, 실제 호스트, 명령, 결과가 남는다.
`orch doctor` 는 별칭이 ssh 설정에 없으면 `REMOTE-ALIAS-MISSING` 을, 원격 인스턴스에 필요한 준비(접속, node, 의존성, 비밀값 이름, JDK, 브라우저, Gradle 캐시)를 `REMOTE-READY` 목록으로 낸다. 그 목록으로 인스턴스를 맡은 저장소의 메인 세션에 준비를 요청한다.

## 자리를 오래 쥔 검사

자리를 잡은 시각을 등록에 남기고, 상한(기본 30분, `HEAVY_HOLD_MAX` 초)을 넘기면 상주 루프가 `HEAVY-SLOT-HELD` 로 코디네이터를 깨운다.
루프는 알리기만 하고 프로세스를 끊지 않는다. 알림의 명령줄과 그 pid 의 워크트리로 어느 worker 의 검사인지 찾고, 그 worker 에게 끝났는지 묻거나 사용자에게 끊을지 묻는다.
맥 공용 폴더의 등록은 그 저장소 워크트리의 검사만 그 저장소 루프가 알린다. 읽는 폴더의 규칙은 `loop/steps/heavy-slot.ts` 머리 주석이 소유한다. 저장소 스크립트가 `HEAVY_SLOT_DIR` 로 다른 폴더를 쓰면 루프에도 같은 값을 준다.

## 테스트용 고정 자리 수 대기열

`--slot-dir` 이나 `HEAVY_SLOT_DIR` 로 다른 폴더를 주면 그 폴더만의 고정 자리 수 대기열로 돈다(`--slots`, `HEAVY_SLOTS`, 기본 3). 맥 상태를 보지 않고 다른 저장소와 묶이지 않는다.
테스트와 진단에만 쓴다. 실제 검사를 이렇게 돌리면 맥 전체 묶음을 벗어난다.
