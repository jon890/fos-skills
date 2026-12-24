# 맥 전체 부하 묶기 기술 설계

스펙: [spec.md](spec.md)

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 무거운 검사 대기열의 기본 폴더를 저장소의 orch 루트에서 머신 폴더(`lib/machine.ts` 의 `machineDir()` 아래 `heavy-slot/`)로 옮긴다. 상주 루프의 자리 보유 확인도 같은 폴더를 읽되 자기 저장소의 검사만 알린다 |
| REQ2 | 대기열 폴더에 "허용량" 상태 파일을 두고, 자리를 잡을 때 맥 상태(새 모듈 `lib/machine-capacity.ts`)와 안전 상한(머신 설정 `capacity.slot_max`, 기본 4)으로 허용량을 늘리고 줄인다. 저장소의 `heavy.slots` 는 읽되 쓰지 않고 경고한다 |
| REQ3 | 검사 명령을 `taskpolicy -c utility` 로 감싸 띄운다(스펙 DECISION6, 설계 DECISION3) |
| REQ4 | 대기열 맨 앞 검사는 맥 상태가 닫힘이면 자리를 잡지 않고 이유를 낸다. 맨 앞에서 맥 상태 때문에만 기다린 시간이 30분이면 CPU 기준만 넘긴다. 자기 줄에 도는 검사가 없고 까닭이 CPU 면 기다리지 않는다(규칙 6). 메모리 대기(`mem-gate`)는 그대로 자리를 잡은 뒤 돈다 |
| REQ15 | 저장소 설정 `heavy.weights` 로 명령 정규식마다 자리 수를 정한다. 등록에 무게를 적고 허용량을 무게 합으로 센다. `heavy.exclusive` 는 그대로다 |
| REQ5 | 명령 세션 안의 지킴이가 heavy-slot 과의 파이프가 닫히면 그룹을 끈다. heavy-slot 은 가장 가까운 에이전트 조상을 감시하고 HUP 도 받아 그룹을 끄고 반납한다 |
| REQ6 | PR2. `launch-worker` 와 `resume-worker` 가 띄우기 전에 맥 전체 worker 수(`orca orchestration worker-list` 의 모든 Run 에서 에이전트가 살아 있는 행)와 메모리 free 를 본다. CPU 여유는 머신 설정 `capacity.launch_cpu` 가 있을 때만 본다(DECISION13). 안전 상한은 머신 설정 `capacity.worker_max`(기본 10) |
| REQ7 | 검사 허용량과 worker 띄우기가 각자 "마지막으로 늘린 시각" 을 머신 폴더에 두고 2분 안에는 늘리지 않는다 |
| REQ8 | PR2. 띄우지 못한 지시서를 저장소 orch 루트의 대기 목록에 등록하고 `LAUNCH-QUEUED` 를 낸다. 상주 루프의 새 단계가 메모리 여유가 있을 때 맨 앞을 같은 인자로 띄우고 주 Run 에 알린다. 30분 넘게 뜨지 못한 항목은 한 번 알린다 |
| REQ9 | PR3. 루프가 끊긴 worker 를 알릴 때(`WORKER-LOST`) 그 워크트리를 작업 폴더로 둔 부모 없는 프로세스를 찾아 PID, 명령줄, `kill <pid>` 를 붙인다 |
| REQ10 | PR3. `lib/worker-state.ts` 의 실패 이유 분류에서 `process_exited` 를 오류에서 빼고 끊김(lost)으로 본다. 정리 도구의 남김 규칙은 그대로 따른다 |
| REQ11 | PR4. heavy-slot 이 저장소 설정 `remote` 절의 대상 명령이면 원격 실행기로 보낸다. 묶어 보내고 원격 임시 폴더에서 돈 뒤 지우는 방식은 machine-cleanup 의 `remote.ts` 를 따른다 |
| REQ12 | PR4. `remote.commands` 정규식에 맞고 `heavy.local_only`(macOS 전용 분류)에 맞지 않는 명령만 원격 대상이다. `remote` 절이 없으면 원격 경로를 타지 않는다 |
| REQ13 | PR4. 원격 실행기의 종료 코드로 "원격이 안 됨"(접속 255, 준비 실패 전용 코드)과 검사 결과를 나눈다. 안 됨이면 처음 순서로 맥 대기열에 선다. 메모리 부족 거절(75)이면 기다리는 동안 원격을 다시 시도한다(DECISION14) |
| REQ14 | PR4. `orch doctor` 와 무거운 검사 안내(`orch slot --help`)가 원격 대상 저장소의 준비 목록(node 버전, lockfile 설치 명령, 비밀값 필요 여부, 별칭)을 낸다 |
| REQ16 | PR4. 원격 호스트는 실행 직전에 저장소 설정을 다시 읽은 `remote.host` 하나뿐이다. 옵션과 환경 변수로 바꾸는 경로를 만들지 않는다 |
| REQ17 | PR4. 저장소 orch 루트 `state/remote-runs.jsonl` 에 시도마다 한 줄을 더한다. 별칭이 가리키는 실제 호스트는 `ssh -G <별칭>` 의 hostname 으로 적는다(접속하지 않는다) |
| REQ18 | PR4. 머신 폴더 `remote-slot/<실제 호스트>/`(별칭을 `ssh -G` 로 푼 hostname)에 같은 대기열 구조를 두고 자리 수를 `remote.slots`(기본 2)로 고정한다. 맥 상태는 보지 않는다 |

## 책임과 경계

맥 상태 판단은 새 모듈 `skills/orch/scripts/lib/machine-capacity.ts` 하나가 소유한다. 검사 대기열(PR1)과 worker 띄우기(PR2)가 이 모듈만 부른다.
검사 대기열은 열림과 닫힘을 쓰고, worker 띄우기는 같은 측정값으로 `launchBlock` 이 따로 판단한다(DECISION13).
판단 지표와 기준값, 열림과 닫힘 상태, 2분 간격의 시각이 이 모듈과 그 상태 파일에 있다. 두 사용처가 지표를 따로 재지 않는다.

- 상태 파일은 머신 폴더 `capacity/` 아래에 둔다. 머신 폴더는 잃어도 되는 값만 두는 곳이고, 이 상태도 지워지면 닫힘에서 다시 시작할 뿐이다.
- 안전 상한은 사용자가 정하는 값이라 캐시가 아닌 머신 설정 파일에 둔다. 위치는 `~/.config/orch/config.json`(환경 변수 `ORCH_MACHINE_CONFIG` 로 바꾼다)이다. 읽기는 `lib/config.ts` 옆의 `lib/machine-config.ts` 가 맡고, 쓰기는 `orch config set --machine` 이 맡는다.
- 검사 대기열(`slot/heavy-slot.ts`)은 지금처럼 대기열 등록과 순서, 같은 워크트리 규칙, 명령 실행을 소유한다. 허용량 계산만 새 모듈에 묻는다.
- 원격 실행(PR4)은 `slot/remote-run.ts` 로 나눈다. heavy-slot 은 원격 대상인지 판단하고 실행기를 부르기만 한다.

의존 방향은 `slot/heavy-slot.ts` 와 `worker/launch-worker.ts` 가 `lib/machine-capacity.ts` 를 부르고, 그 모듈은 `lib/machine.ts`, `lib/machine-config.ts`, `slot/mem-gate.ts` 의 메모리 읽기 함수만 부른다.
새 서비스나 상주 프로세스는 만들지 않는다. 맥 상태는 부르는 쪽이 필요할 때 표본을 더한다.

## 인터페이스와 데이터

### 맥 상태(`lib/machine-capacity.ts`)

- 표본: `os.cpus()` 의 코어별 누적 시간 합(user, nice, sys, idle, irq), 시각, 부팅 시각(`Date.now()` 에서 `os.uptime()` 을 뺀 값을 초 단위로 내린 것). `os.cpus()` 는 macOS 커널 집계(host_processor_info)를 읽어 `top` 과 같은 출처다. `ps` 의 %CPU 합은 짧은 프로세스를 세지 않아 쓰지 않는다. 2026-12-06 에 같은 시간대의 `top` 과 비교해 노는 비율이 3~4%p 안에서 맞았다.
- 저장: `capacity/samples.json`([형식](../../../../skills/orch/scripts/lib/machine/capacity-samples.schema.ts))에 최근 3분 표본을 둔다. 쓰기는 `capacity/lock` 잠금 아래에서 한다(heavy-slot 의 `locked` 를 `lib/flock.ts` 로 옮겨 함께 쓴다). 부팅 시각이 지금과 다른 표본은 버린다.
- CPU 여유: 가장 새 표본과 60초 이상 앞선 표본 가운데 가장 새 것의 차이로 센다. 그런 표본이 없으면 가장 오래된 표본과 비교하되, 이 짧은 창으로는 닫힘으로만 바꾸고 열림으로는 바꾸지 않는다. 남은 표본이 없으면(부르는 간격이 3분을 넘거나 첫 호출) 잠금 밖에서 5초씩 두 번 재고, 두 측정의 낮은 여유를 60초 창 대신 써서 열림도 판단한다. 상주 루프처럼 몇 분 간격으로만 불러도 한가한 맥이 열리게 하려는 것이다. 이때 `log.jsonl` 줄에 `shortCheck: true` 를 남긴다.
- 메모리 free: macOS 는 `mem-gate.ts` 가 쓰는 `memory_pressure` 의 free percentage(한 번 0.01초)를 읽는 함수를 내보내 함께 쓴다. Linux 는 `/proc/meminfo` 의 `MemAvailable / MemTotal` 과 자기 cgroup 부터 루트까지의 메모리 상한에 남은 비율(비울 수 있는 파일 캐시는 쓴 양에서 뺀다) 가운데 가장 작은 값을 쓴다([여러 인스턴스 설계 DECISION14](../instance-distribution/design.md#결정)). 그 밖의 플랫폼과 `/proc/meminfo` 를 읽지 못한 Linux 는 `os.freemem()` 을 `os.totalmem()` 으로 나눠 센다.
- 상태: `capacity/state.json`([형식](../../../../skills/orch/scripts/lib/machine/capacity-state.schema.ts)). 스펙의 "맥 상태 판단" 규칙으로 바꾼다. 파일이 없거나, 마지막 표본이 2분보다 오래됐으면 닫힘에서 다시 시작한다. 낡은 열림을 이어 가지 않게 하려는 것이다.
- 기준값은 환경 변수(`ORCH_CAPACITY_*`), 머신 설정, 기본값 순서로 읽는다(`lib/machine/capacity-limits.ts`).
- 판단할 때마다 `capacity/log.jsonl`([형식](../../../../skills/orch/scripts/lib/machine/capacity-log.schema.ts))에 한 줄을 더하고 하루 지난 줄은 지운다. load 는 판단에 쓰지 않고 기준을 다시 정할 근거로만 남긴다.

내보내는 함수:

| 함수 | 뜻 |
| --- | --- |
| `observe(now)` | 표본을 더하고 상태를 갱신한 뒤 `{ open, cpuIdlePct, memFreePct, reason }` 를 낸다. 자기 잠금만 잡는다 |
| `launchBlock(observed)` | worker 를 띄우지 못하는 이유를 낸다. 띄울 수 있으면 null 이다. 메모리 free 와 `capacity.launch_cpu` 만 보고 열림과 닫힘은 보지 않는다 |

2분 간격의 시각은 이 모듈이 갖지 않는다. 검사 쪽은 대기열의 `allowance.state`, worker 쪽(PR2)은 worker 띄우기 잠금 아래의 파일이 갖는다. 서로 다른 잠금이 한 파일을 고치지 않게 하려는 것이다.

### 검사 대기열(PR1)

- 기본 폴더: `machineDir()/heavy-slot`. 이 폴더를 쓰는 대기열만 맥 상태 방식으로 돈다.
- 고정 자리 수 방식: `--slot-dir` 이나 `HEAVY_SLOT_DIR` 로 다른 폴더를 주면 지금처럼 돈다. 자리 수는 `--slots`, `HEAVY_SLOTS`, 기본 3 순이고 맥 상태와 허용량 파일을 쓰지 않는다. 이때 `heavy-slot: 맥 공용 대기열이 아닌 <폴더> 를 쓴다` 를 낸다(스펙 DECISION14). 기존 테스트는 폴더만 주므로 지금 동작 그대로 돈다. 저장소 설정의 `heavy.slots` 는 어느 방식에서도 쓰지 않는다.
- 맥 상태 방식에서 `--slots`, `HEAVY_SLOTS`, `heavy.slots` 를 받으면 쓰지 않고 `heavy-slot: 경고: 맥 공용 대기열은 자리 수를 맥 상태와 안전 상한으로 정한다. <출처> 값 <n> 은 쓰지 않는다` 를 낸다(스펙 DECISION32).
- 등록 행에 `weight`(정수, 기본 1)를 더한다. 옛 행의 `slots` 칸은 읽기 호환으로 남기고, 서로 다른 `slots` 값을 거절하던 검사는 고정 자리 수 방식에서만 한다.
- 맥 상태는 `queue.lock` 을 잡기 전에 `observe()` 로 읽고 그 결과를 자리 잡기에 넘긴다. 대기열 잠금 안에서 표본을 기다리지 않는다.
- 허용량: 대기열 폴더의 `allowance.state`([형식](../../../../skills/orch/scripts/slot/slot-allowance.schema.ts))의 `capacity` 와 `raisedAt`. `queue.lock` 아래에서만 읽고 쓴다. 아래에서 "앞 무게" 는 잡힌 무게 합과 내 앞에 기다리는 무게 합을 더한 값이고, "한도" 는 `capacity` 와 `slot_max` 가운데 작은 값이다. 자리를 잡는 규칙:
  1. 지금처럼 exclusive 와 같은 워크트리 규칙을 먼저 본다.
  2. 맥 상태가 닫힘이면 `capacity` 를 잡힌 무게 합으로 낮추고 잡지 않는다(예외는 6). 이유 `heavy-slot: 맥이 바쁘다(CPU 여유 <n>%, 메모리 free <n>%)` 를 낸다.
  3. 열림이고 앞 무게에 내 무게를 더한 값이 한도 이하면 잡는다. 반납된 자리를 이어받는 경우다. 2분 간격을 보지 않는다.
  4. 열림이고 넘치면, 내가 맨 앞이고 `raisedAt` 에서 2분이 지났고 잡힌 무게 합에 내 무게를 더한 값이 `slot_max` 이하일 때 `capacity` 를 그 합으로 올리고 `raisedAt` 을 적은 뒤 잡는다. 아니면 기다린다. 맨 앞만 늘릴 수 있어 뒤의 가벼운 검사가 무거운 검사를 앞지르지 않는다.
  5. exclusive 는 잡힌 것이 없고 3 이나 4 를 채울 때 잡는다. 무게는 `slot_max` 로 센다.
  6. 자기 줄에 잡힌 것이 없고 닫힌 까닭이 `cpu` 면 맨 앞은 2 와 4 의 간격을 기다리지 않고 바로 잡고, `capacity` 를 그 무게로 다시 쓴다. 그 밖에 맨 앞에서 2 로만 막혔고 닫힌 까닭이 `cpu` 인 시간이 30분(`HEAVY_STATE_WAIT`, 기본 1800초)이면 2 를 건너뛰고 4 로 간다. `heavy-slot: 맥 상태 대기가 30분을 넘어 CPU 기준을 넘긴다` 를 낸다. 메모리로 닫혔으면 넘기지 않고 계속 기다린다(스펙 DECISION31).
  7. 반납할 때 기다리는 등록이 없으면 `capacity` 를 남은 잡힌 무게와 방금 반납한 무게의 합으로 낮추고, 그 자리를 2분(`warmUntil`) 동안 남긴다. 그 안에 온 검사는 이어받기라 기다리지 않는다. 기한이 지나면 잡힌 무게 합으로 낮춘다. 한 worker 가 검사를 차례로 돌릴 때 매번 2분을 기다리지 않으면서, 한가한 동안 높은 허용량이 남아 나중에 한꺼번에 들어가지 않게 한다.
  8. 같은 워크트리 규칙으로만 막힌 앞 검사는 맨 앞과 앞 무게에서 뺀다. 그 검사가 다른 저장소 검사의 늘리기를 막지 않게 한다.
  9. 등록의 `lane` 은 `short`(기본) 나 `long`(`--long`, `heavy.long`)이다. 맨 앞과 앞 무게는 자기 줄에서 세고, `capacity` 와 `slot_max` 는 두 줄이 함께 쓴다. exclusive 와 같은 워크트리 규칙은 두 줄을 합친 등록 순서로 본다. 다른 줄의 맨 앞에 양보하는 조건과 줄을 모르는 옛 버전 등록의 처리는 `heavy-slot.ts` 머리 주석이 소유한다(스펙 REQ19, DECISION38).
- 무게: `heavy.weights` 는 `{ "<정규식>": <양의 정수> }` 다. 조각 하나라도 맞으면 그 값들 가운데 가장 큰 값을 쓴다. `slot_max` 보다 크면 `slot_max` 로 줄이고 경고한다.
- 낮은 등급 실행: 명령 경로를 먼저 풀어 없으면 127, 실행할 수 없으면 126 을 heavy-slot 이 직접 낸다. 그 뒤 `taskpolicy <등급 인자>` 를 앞에 붙여 띄운다. `taskpolicy` 는 없는 명령에 66 을 내기 때문이다. macOS 가 아니거나 `taskpolicy` 가 없으면 붙이지 않는다. 등급 인자는 DECISION3 이 정한다. Linux 는 `nice` 가 PATH 에 있으면 `nice -n 10` 을 붙인다([여러 인스턴스 설계 DECISION14](../instance-distribution/design.md#결정)).
- 부른 쪽 감시는 두 겹으로 막는다.
  - 지킴이: 명령을 떼어 낸 세션의 첫 프로세스로 perl 지킴이를 띄우고, 지킴이가 명령을 자식으로 띄운다. 지킴이는 heavy-slot 과 표준 입력 파이프로 이어지고, 파이프가 닫히면(heavy-slot 이 SIGKILL 을 포함해 어떤 이유로든 죽으면) 자기 그룹에 TERM, 유예 뒤 KILL 을 보낸다. 대기열 잠금 도우미의 표준 입력 닫힘 방식과 같다.
  - 조상 감시: 시작할 때 `ps -axo pid=,ppid=,command=` 한 번으로 조상을 따라가 가장 가까운 에이전트 프로세스(실행 파일 이름이 `claude` 나 `codex` 이거나, node 의 첫 인자 경로에 `claude-code` 나 `@openai/codex` 가 든 것)를 적는다. 없으면 orch 진입점(`orch.ts`)과 그 런처 위의 첫 프로세스를 적는다. `HEAVY_POLL` 마다 `process.kill(pid, 0)` 으로 보고, 사라졌으면 지금의 신호 처리와 같은 절차로 명령 그룹을 끄고 반납한 뒤 `heavy-slot: 부른 쪽(<pid>)이 사라져 끝낸다` 를 내고 129 로 끝낸다.
  - 신호: 지금의 INT, TERM 에 HUP 을 더한다. 터미널이 닫혀 orch 진입점이 HUP 을 넘겨도 명령 그룹을 끄고 반납한다.

### 머신 설정

| 키 | 값 | 기본 | 뜻 |
| --- | --- | --- | --- |
| `capacity.slot_max` | 양의 정수 | 4 | 맥 공용 검사 대기열의 안전 상한(PR1) |
| `capacity.worker_max` | 양의 정수 | 10. 머신 설정 `machine.unattended` 가 참이면 3 | 맥 전체 worker 안전 상한(PR2) |
| `capacity.open_cpu`, `capacity.close_cpu` | 0 이상 100 이하의 수 | 30, 15 | CPU 여유 열림과 닫힘 기준. 환경 변수, 이 키, 기본값 순서로 읽는다. 닫힘이 열림 이상이면 설정 오류다 |
| `capacity.min_mem` | 5 이상 100 이하의 수 | 35 | 검사 대기열, worker 띄우기, 메모리 대기가 함께 쓰는 메모리 free 최소 비율(%). 환경 변수, 이 키, 기본값 순서로 읽는다 |
| `capacity.launch_cpu` | 0 이상 100 이하의 수 | 없음 | worker 띄우기가 기다리는 최소 CPU 여유. 없으면 CPU 를 보지 않는다 |
| `capacity.grow_interval_sec` | 양의 정수 | 120 | 맥 전체 worker 증원 간격(초) |

`orch config` 에 `--machine` 을 더해 이 파일을 읽고 쓴다. 저장소 설정과 같은 검사표 방식(`core/config.ts` 의 `SECTIONS`)으로 `MACHINE_SECTIONS` 를 둔다.
형식과 키의 뜻은 `lib/machine/machine-config.schema.ts` 가 갖는다.

### 저장소 설정 변경

| 절 | 키 | 변경 |
| --- | --- | --- |
| `heavy` | `weights` | 새 키(PR1) |
| `heavy` | `slots` | 고정 자리 수 대기열에서만 쓴다. 맥 공용 대기열에서는 경고하고 무시한다(PR1) |
| `heavy` | `local_only` | 새 키(PR4). 원격으로 보내지 않을 명령 정규식 |
| `remote` | `host`, `commands`, `when`, `slots`, `node`, `secrets` | 새 절(PR4). `when` 은 `always`(기본) 나 `busy`. `node`, `secrets` 는 준비 목록(REQ14)에 쓴다 |

### worker 대기 목록(PR2)

저장소 orch 루트의 `queue/launch-wait.json` 에 요청 인자와 작업 폴더, 등록 시각을 보존한다. 요청의 Run 을 알면 `run` 에 적는다. 뜨지 못한 마지막 이유는 `lastTry` 에, 코디네이터에게 알릴 결과는 `outcome` 에 남긴다. 재시도 때는 프로세스 ID 와 시작 정보를 기록해 재사용된 PID 를 구분한다.
`launch-worker` 와 `resume-worker` 는 들일 수 없으면 등록하고 `LAUNCH-QUEUED <id>` 를 낸 뒤 종료 코드 0 으로 끝난다. 코디네이터는 `orch worker wait-list`, `orch worker wait-drop <id>` 로 보고 뺀다.
상주 루프의 `loop/steps/launch-queue.ts` 가 맨 앞 요청부터 그 Run 의 코디네이터 터미널로 같은 인자를 넘긴다. 잠금 경쟁과 증원 간격은 같은 틱의 시간 한도 안에서 다시 시도한다. 메모리가 모자라거나 상한에 이르거나 다른 저장소에 양보하면 다음 틱까지 기다린다. 코디네이터 터미널을 확인하지 못하면 용량만 확인하고, 자리가 있을 때 `LAUNCH-WAIT-READY` 로 직접 띄울 명령을 보낸다. 알림을 보낸 뒤 항목을 빼고, 전송이 실패하면 결과를 보존해 알림만 다시 보낸다.
정리는 아직 시작 결과가 없는 대기 항목의 지시서와 이어 쓰기로 한 워크트리를 보존한다.

머신 폴더의 `worker-launch/` 아래 잠금에서 전체 Run 의 worker 수에 미반영 시작 기록을 더한다. 증원 예약(`start-*.json`, [형식](../../../../skills/orch/scripts/lib/machine/worker-launch-start.schema.ts))의 시각을 간격에 반영하되, Orca 가 시작 전에 확실히 거절하면 예약과 함께 그 시각을 버린다. 시작 기록을 정리할 때 가장 최근에 늘린 수와 시각을 `allowance.json`([형식](../../../../skills/orch/scripts/lib/machine/worker-launch-allowance.schema.ts))에 옮긴다. 시작 결과가 불명확하면 잠시 자리를 남겨 같은 자리를 두 번 주는 일을 막는다.
일반 띄우기는 잠금 전에 등록 순서를 확인해 다른 저장소에 양보한다. Orca 목록을 읽는 동안 등록 순서가 바뀔 수 있어 자리를 예약하기 전에 다시 확인한다. 같은 앞 요청이 맥 공용 잠금을 `TURN_BUSY_MS` 동안 계속 얻지 못하면 뒤 요청도 시도할 수 있다. 메모리가 모자라 대기 중인 요청에는 기존 순서를 적용한다.
`--terminal` 대상이 살아 있는 로컬 worker 목록에 있으면 이미 센 자리를 이어 쓴다. 새 자리를 잡지 않으므로 맥 전체 띄우기 잠금을 기다리지 않는다.
사용 한도로 멈춘 살아 있는 worker 를 재개할 때는 메모리 여유가 있으면 옛 에이전트의 자리를 예약한다. 옛 터미널을 닫은 뒤 새 에이전트를 시작하며, 그사이 다른 요청이 이 자리를 잡지 못한다.

### 남은 프로세스 알림(PR3)

`ps -axo pid=,ppid=,command=` 로 부모가 1 인 프로세스를 고르고, 그 pid 들만 `lsof -a -d cwd -Fpn -p <목록>` 으로 작업 폴더를 읽어 워크트리 아래인 것을 고른다. 루프는 끄지 않고 `WORKER-LOST` 알림 글에 붙인다.

REQ10 의 `process_exited` 는 행만으로 사람이나 코디네이터가 터미널을 닫은 것과 구분하지 못한다(cleanup-keep-lost 설계의 실측 74건 가운데 68건이 `Terminal closed by operator request`).
그래서 정리 도구는 PR 이 MERGED 인 경로에서는 `process_exited` 를 남기지 않는다. 보드가 머지 뒤 `process_exited` 를 done 으로 보는 기준(`core/board-workers.ts` 의 `exitedAfterMerge`)과 같다.
머지 전 경로는 남기고, 하루가 지나면 doctor 의 `KEPT-LOST` 가 알린다. 브랜치 없는 워크트리(검증, 리뷰)도 같은 규칙으로 남긴다.

### 원격 실행(PR4)

`slot/remote-run.ts` 가 git 추적 파일과 무시되지 않은 미추적 파일(`git ls-files -co --exclude-standard`)을 tar 로 묶어 `ssh -o BatchMode=yes -T <별칭>` 의 표준 입력으로 보낸다. 원격 셸 본문은 표준 입력이 tar 라 `sh -c` 인자로 준다.
원격 스크립트는 `mktemp -d` 에 풀고 trap 으로 지운다. 의존성은 `~/.cache/orch-remote/deps/<lockfile sha256>` 에 설치해 두고 링크로 쓴다. 하위 폴더의 의존성은 [remote.deps](../instance-distribution/design.md#무거운-검사-원격-실행-넓히기pr1) 가 정한다. 준비 단계 실패는 종료 코드 70, 접속 실패는 255 로 "원격이 안 됨" 이다. 시작 표시 없이 75 로 끝나면 원격 입구가 메모리가 모자라 거절한 것이고, 맥 대기열로 돌아와 기다리면서 원격을 다시 시도한다.
끝 표시(DECISION11)에는 실행마다 만든 난수를 넣어 검사 출력이 표시를 흉내 내지 못하게 한다. 표시 줄은 화면에 내지 않는다.
명령이 끝까지 돌면 그 종료 코드를 그대로 돌려주고, 출력 끝에 `heavy-slot: 원격 <별칭>(<hostname>)에서 돌았다` 를 낸다.

heavy-slot 은 부른 시각의 순서 번호를 먼저 잡고, 원격이 안 되면 그 번호로 맥 대기열에 등록한다(REQ13). 접속 실패, 준비 실패, 도는 중 끊김, 설정 바뀜이면 다시 보내지 않는다.
메모리 부족으로 거절된 검사는 맥 자리를 잡지 못할 때마다 원격 재시도 시각이 됐는지 본다. 됐으면 원격 자리를 잡고 맥 등록을 뺀 뒤 설정을 다시 확인하고 보낸다. 다시 거절되면 처음 번호로 맥 대기열에 선다.
한 프로세스가 맥 자리와 원격 자리를 차례로만 잡으므로 검사는 한쪽에서만 시작한다. 보내는 동안 맥 자리가 나면 뒤의 검사가 쓴다.
재시도 시각은 `remote-slot/<실제 호스트>/retry.state`([형식](../../../../skills/orch/scripts/slot/remote-slot-retry.schema.ts)) 하나를 모든 검사가 함께 쓴다. 자리 잡기와 같은 잠금에서 고쳐 함께 거절된 검사 가운데 하나만 보낸다.
맥에 Gradle 을 시작할 Java 가 없으면 맥 대기열에 서지 않고 30분(`HEAVY_STATE_WAIT`)까지 원격만 다시 시도한 뒤 Java 오류로 끝난다. `when: busy` 면 맥이 열렸을 때 바로 끝난다.
`when: busy` 는 맥 대기열에 선 채 맥 상태를 볼 때마다 닫혔으면 등록을 빼고 원격으로 간다.
설정은 `ORCH_DIR` 를 보지 않는 기본 orch 루트에서 읽는다. 환경 변수로 다른 설정 파일을 가리켜 호스트를 바꾸는 길을 막는다(REQ16).
`remote.node` 와 `remote.secrets` 는 REQ14 준비 목록을 위해 둔다. `node` 는 원격 준비 단계에서도 확인하고, `secrets` 는 이름만 적어 doctor 가 목록에 낸다.

## 실패와 일관성

- 표본, 상태, 허용량 파일은 잠금 아래에서 읽고 쓴다. 파일이 깨졌으면 지우고 닫힘, 허용량 0 에서 다시 시작한다. 잘못 열리는 쪽보다 늦게 열리는 쪽이 안전하다.
- 대기열 폴더를 옮기는 날에는 옛 저장소 폴더에 등록이 남은 검사와 새 폴더의 검사가 서로를 모른다. 옛 등록은 그 검사가 끝나면 사라지므로 옮기는 작업을 두지 않는다. 다만 상주 루프의 자리 보유 확인은 두 폴더를 함께 읽어 오래 쥔 옛 등록도 알린다(한 버전 동안). 맥 공용 폴더에서는 등록의 워크트리가 그 루프 저장소의 워크트리인 것만 알린다. 다른 저장소의 검사는 그 저장소 루프가 알린다.
- 고정 자리 수 방식(다른 폴더를 준 호출)은 맥 상태와 허용량 파일을 쓰지 않아 지금 테스트의 동작이 그대로다. 테스트 공통 환경에 `ORCH_MACHINE_DIR` 를 임시 폴더로 넣어 실제 `~/.cache/orch` 에 쓰지 않는다. 맥 상태 방식의 테스트는 맥 상태를 주입한다.
- 부른 쪽 감시는 자기 그룹만 끈다. 다른 프로세스를 끄지 않는다(공통 규칙의 "자기가 띄운 PID 로만 끈다").
- 원격 실행은 연결이 끊기면 255 로 끝나 맥으로 되돌아온다. 이미 원격에서 돈 부분은 trap 이 지운다. 연결이 끊겨 trap 이 돌지 못한 임시 폴더는 다음 원격 실행이 하루 지난 `orch-remote-*` 폴더를 지워 회수한다.
- 배포 순서: PR1 은 heavy-slot 과 루프를 함께 바꾼다. 플러그인 갱신 뒤 상주 루프를 다시 띄워야 루프가 새 폴더를 읽는다. PR 본문과 CHANGELOG 조각에 적는다.

## 검증 전략

- 맥 상태 모듈: 표본과 시각을 주입하는 순수 함수로 열림과 닫힘 전이, 둘 사이의 유지, 메모리로 닫힘, 파일 없음, 깨진 파일, 2분 간격을 단위 테스트한다.
- 검사 대기열: 지금 `heavy-slot.spec.ts` 처럼 임시 폴더와 가짜 `alive` 로 허용량 규칙 1~6, 무게, 고정 자리 수 호환, 경고 문구를 테스트한다. 맥 상태는 주입한다.
- 부른 쪽 감시: `orch slot heavy` 진입점을 거쳐 `sleep` 을 돌리고, heavy-slot 에 HUP 과 KILL 을 보내는 두 경우와 감시하는 조상(테스트가 띄운 가짜 에이전트 프로세스)을 끄는 경우에 명령이 끝나고 등록이 지워지는지 본다.
- 낮은 등급: 실제 `taskpolicy` 를 붙였는지는 명령줄 조립 함수로 보고, 없는 명령과 실행할 수 없는 파일이 127, 126 으로 끝나는 지금 테스트를 그대로 통과시킨다. 등급 선택의 근거는 아래 실측이다. 등급에 따른 사용자 앱 응답성은 측정하지 않았다.
- 실측(2026-12-06, load 80 대, CPU 여유 20% 안팎): `heavy-slot.spec.ts` 한 파일이 그냥 70초, `taskpolicy -b` 로는 9분이 넘어도 끝나지 않아 멈췄다. `taskpolicy -c utility` 로는 80초(load 107), 이어서 잰 `nice -n 10` 은 493초에 테스트 시간 초과로 실패했고, 다시 잰 그냥 실행은 83초(load 99)였다.
- 머지 뒤 확인: 두 저장소(fos-skills 와 다른 저장소 하나)에서 `orch slot heavy -- sleep 30` 을 함께 불러 같은 대기열에 줄을 서는지 본다. 이 확인은 코디네이터 쪽 실제 맥에서 한다.

## 다른 기능의 규칙 변경

- [cleanup-keep-lost 스펙](../cleanup-keep-lost/spec.md): PR3 에서 REQ4 의 "오류로 끝난 failed" 에서 `process_exited` 가 빠진다는 한 줄을 그 스펙 범위 절에 더한다. 코드 원본은 `lib/worker-state.ts` 머리 주석의 "failed 의 이유" 다.
- 무거운 검사 안내(`orch slot --help`): PR1 에서 맥 공용 대기열, 맥 상태, 무게, 부른 쪽 감시를 반영한다. "저장소마다 대기열 폴더를 달리하면 서로 제한하지 않는다" 문단은 테스트용 고정 자리 수 대기열 설명으로 바꾼다.
- `docs/data-schema.md`: PR1 에서 `heavy.weights` 행과 `heavy.slots` 의 뜻, "머신 설정" 절을 더한다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 맥 상태를 재는 방법 | `os.cpus()` 누적 시간의 표본 차이와 `memory_pressure` 의 free | 작성자 | `top` 은 한 번에 수 초가 걸리고 프로세스를 띄운다. 2026-12-06 에 `top` 과 비교해 맞았다. 메모리는 기존 mem-gate 와 같은 값을 써야 두 기준이 어긋나지 않는다 |
| DECISION2 | 안전 상한의 자리 | 머신 설정 파일 `~/.config/orch/config.json` 과 `orch config --machine` | 작성자 | 저장소 설정은 저장소마다 달라 맥 전체 값을 둘 수 없다. 머신 폴더(`~/.cache/orch`)는 잃어도 되는 값만 두는 곳이라 사용자 값에 맞지 않는다 |
| DECISION3 | 낮은 등급의 실제 인자 | `taskpolicy -c utility`. 명령과 자식이 utility 등급으로 돈다 | 사용자 2026-12-06 | 스펙 DECISION6. 2026-12-06 실측에서 `-b`(background)는 바쁜 맥에서 검사를 사실상 멈췄고, utility 는 그냥 돌린 것과 비슷한 시간에 끝났다. worker 셸은 이미 utility 라 사람이 터미널에서 부른 검사를 같은 등급으로 맞추는 효과다 |
| DECISION4 | 허용량 모델 | 대기열 폴더의 허용량 하나를 열림이면 맨 앞 검사만 2분 간격으로 늘리고, 닫힘이면 잡힌 무게 합으로 낮춘다(예외는 규칙 6). 기다림 없이 반납한 자리는 2분 동안 남긴 뒤 낮춘다. 앞에 기다리는 무게도 센다 | 작성자 | 스펙의 "수를 늘리는 들임에만 2분" 과 "반납된 자리 이어받기는 기다리지 않음" 을 함께 채운다. 앞 무게를 세지 않으면 가벼운 검사가 무거운 검사를 계속 앞지른다(설계 검토 2026-12-06). 반납 즉시 낮추면 한 worker 의 차례 검사가 매번 2분을 기다렸다(코드 리뷰 2026-12-06) |
| DECISION5 | 부른 쪽의 판단 | 명령 세션의 지킴이(heavy-slot 이 죽으면 그룹을 끈다)와 가장 가까운 에이전트 조상 감시, HUP 처리 | 작성자 | 스펙 DECISION15. heavy-slot 안의 감시만으로는 heavy-slot 이 HUP 이나 KILL 로 먼저 죽을 때 떼어 낸 검사가 남는다(설계 검토 2026-12-06). 바로 위 부모는 orch 진입점이라 감시해도 뜻이 없다 |
| DECISION6 | 맥 상태 기준값을 설정으로 열지 | 열지 않는다. 테스트용 환경 변수만 둔다 | 작성자 | 기준값은 사용자가 정했다. 안전 상한만 스펙이 설정으로 바꾸게 했다 |
| DECISION7 | 옛 저장소별 대기열의 이전 | 옮기지 않는다. 루프가 한 버전 동안 두 폴더를 함께 읽는다 | 작성자 | 등록은 검사가 끝나면 사라진다. 옮기는 동안 생기는 잠금 문제를 만들 까닭이 없다 |
| DECISION8 | 맥 상태 방식과 고정 자리 수 방식의 경계 | 맥 공용 기본 폴더만 맥 상태 방식이다. 다른 폴더를 준 호출은 지금의 고정 자리 수 방식이다 | 작성자 | 스펙 DECISION14, DECISION32. 기존 테스트와 진단 호출이 폴더만 주고 돌던 동작을 바꾸지 않는다 |
| DECISION9 | 2분 간격 시각의 자리 | 검사는 `allowance.state`(대기열 잠금), worker 는 worker 띄우기 잠금 아래 파일 | 작성자 | 한 파일을 두 잠금이 고치면 한쪽 시각이 덮인다(설계 검토 2026-12-06) |
| DECISION10 | PR2 의 띄우기 경쟁 | 맥 전체 잠금 하나 아래에서 확인, 띄우기 시작 기록, 늘린 시각 기록을 한다. 방금 띄워 아직 worker 목록에 안 보이는 것은 그 기록으로 센다. worker 수는 `run-list` 로 모든 Run 을 돌아 센다 | 작성자 | 띄우기 둘이 동시에 통과하지 않게 한다. 범위 없는 worker-list 가 모든 Run 을 낸다는 보장이 없다(설계 검토 2026-12-06) |
| DECISION11 | PR4 의 원격 결과 구분 | 원격 스크립트가 명령을 시작할 때와 끝날 때 표시 줄(`orch-remote: start`, `orch-remote: exit <코드>`)을 낸다. 끝 표시가 있으면 그 코드가 검사 결과이고, 없으면 원격이 안 된 것이다 | 작성자 | 종료 코드만으로는 검사 자체가 255 나 70 으로 끝난 경우와 겹친다(설계 검토 2026-12-06) |
| DECISION12 | PR4 의 같은 호스트 자리 수 | 저장소마다 값이 다르면 기다리는 등록 가운데 가장 작은 값을 쓰고 경고한다 | 작성자 | 사용자가 저장소 설정에서 바꾸게 정했다. 작은 쪽을 따라야 그 호스트를 덜 쓰려는 저장소의 뜻이 지켜진다 |
| DECISION13 | 띄우기 판단의 자리와 CPU 설정 칸 | `machine-capacity.ts` 의 `launchBlock` 하나를 `reserveWorker` 와 루프의 띄우기 단계가 함께 쓴다. 되돌리는 칸은 `capacity.launch_cpu` 하나이고 그때 잰 여유와 바로 비교한다 | 작성자 | 스펙 DECISION39. 두 곳이 따로 판단하면 한쪽만 CPU 를 기다릴 수 있다. 맥 상태의 까닭(`reason`)으로 정하면 CPU 로 닫힌 상태와 메모리 부족이 섞여, 잰 메모리 값을 직접 본다. 검사 대기열이 쓰는 열림과 닫힘의 계산은 바꾸지 않는다 |
| DECISION14 | 메모리 부족으로 거절된 검사의 재시도 간격 | 원격 호스트마다 1분에 한 검사. 거절될 때마다 1분 뒤로 민다. 설정으로 열지 않는다 | 작성자 | 거절도 워크트리를 묶어 보내기 시작한 뒤에 온다. 2026-12-24 이 저장소의 묶음은 31.5MB, 묶는 데 0.36초였다. 방금 시작한 검사가 메모리를 쓰기 전에 다음 검사가 들어가는 일도 막는다. 원격 대기열에 계속 서게 하면 처음 온 검사가 거절된 검사 뒤에서 기다리므로, 보낼 때만 자리를 잡는다 |
