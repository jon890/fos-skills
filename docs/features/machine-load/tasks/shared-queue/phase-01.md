# Phase 01. 맥 상태 판단 모듈과 머신 설정

**Execution profile**: standard

## 목표

검사 대기열과 뒤 PR 의 worker 띄우기가 함께 쓸 맥 상태 판단(열림과 닫힘)과 안전 상한 설정을 만든다.

**범위 외**: 대기열이 이 모듈을 부르는 일(phase 02), worker 띄우기(PR2).

## 컨텍스트

**요구사항**: REQ2(안전 상한 설정), REQ4(닫힘 판단과 이유), REQ7(검사 쪽 2분 간격의 기반)

**근거 문서**: `docs/features/machine-load/spec.md` 의 "맥 상태 판단" 절, `docs/features/machine-load/design.md` 의 "맥 상태" 와 "머신 설정" 절

- 머신 폴더는 `skills/orch/scripts/lib/machine.ts` 의 `machineDir()`(`ORCH_MACHINE_DIR`, 기본 `~/.cache/orch`)다.
- 잠금은 `skills/orch/scripts/slot/heavy-slot.ts` 의 `LOCK_HELPER` 와 `locked()` 가 perl flock 으로 잡는다. 이것을 `lib/flock.ts` 로 옮겨 heavy-slot 과 새 모듈이 함께 쓴다. 동작과 오류 문구는 그대로 둔다.
- 메모리 free 는 `slot/mem-gate.ts` 의 `memory_pressure` 파싱과 같은 값이다. mem-gate 는 import 하면 바로 main 이 도는 파일이라, 읽기 함수를 `lib/memory.ts` 로 빼고 mem-gate 가 그것을 부른다.
- 저장소 설정의 검사표는 `core/config.ts` 의 `SECTIONS` 와 키 목록, 읽기는 `lib/config.ts`, CLI 는 `config/orch-config.ts` 다.

## 의도 메모

- CPU 여유는 `os.cpus()` 누적 시간 차이로 잰다. `ps` 합은 짧은 프로세스를 세지 않아 틀린다(2026-12-06 코디네이터 측정 정정). `top` 은 느리다.
- 기준값(열림 CPU 30%, 메모리 35%, 닫힘 CPU 15%)은 사용자가 정한 상수다. 설정 키로 열지 않고 테스트용 환경 변수 `ORCH_CAPACITY_OPEN_CPU`, `ORCH_CAPACITY_CLOSE_CPU`, `ORCH_CAPACITY_MEM` 만 받는다.
- 보조 지표(load)는 사용자 답을 기다린다. 이 phase 는 load 를 판단에 쓰지 않고 로그에만 남긴다. 답이 "load 큰 배수를 더함" 이면 `decide()` 의 닫힘 조건 한 줄과 테스트 둘을 더한다.

## 작업 항목

### 1. `skills/orch/scripts/lib/flock.ts`

heavy-slot 의 `LOCK_HELPER` 와 잠금 함수를 `locked<T>(lockFile, fn, stop?: LockStop)` 로 옮긴다. `LockStop` 은 `{ stopped, add, remove, error }` 로, heavy-slot 이 자기 `stopSignal`, `wakers`, `Stopped` 를 넘긴다. 오류 문구의 파일 이름은 잠금 파일 이름(`queue.lock`)을 쓴다. heavy-slot 에는 이것을 감싸는 `locked(lockFile, fn)` 만 남긴다.

### 2. `skills/orch/scripts/lib/memory.ts`

`readMemory(platform = process.platform): { freePct: number; swapMb: number } | null` 를 둔다. darwin 은 `memory_pressure` 와 `sysctl -n vm.swapusage` 를 지금 mem-gate 와 같은 정규식으로 읽는다. 그 밖은 `os.freemem()` 을 `os.totalmem()` 으로 나눈 백분율과 swap 0 이다. 읽지 못하면 null. mem-gate 는 `readMemory('darwin')` 으로 불러 Linux CI 에서도 가짜 `memory_pressure` 를 읽는 지금 동작과 출력, 종료 코드를 그대로 둔다.

### 3. `skills/orch/scripts/lib/machine-config.ts` 와 `core/config.ts`

- 저장소 설정 검사표(`core/config-schema.ts`, zod)는 건드리지 않는다. 머신 설정은 키가 둘뿐이라 새 파일 `core/machine-config.ts` 에 `MACHINE_SECTIONS`, `CAPACITY_KEYS`, `DEFAULT_SLOT_MAX`(4), `DEFAULT_WORKER_MAX`(10), `machineKnown(names)`, `machineProblems(raw): string[]` 를 둔다. 값은 양의 안전한 정수다.
- `lib/machine-config.ts`: `machineConfigPath()`(`ORCH_MACHINE_CONFIG`, 기본 `~/.config/orch/config.json`), `loadMachineConfig(file)`, `slotMax()`, `workerMax()`. 파일이 없으면 기본값, 깨졌거나 검사에 걸리면 `ConfigError`.
- `config/orch-config.ts`: 옵션 `--machine` 을 동작 뒤 어디에나 받는다(`orch config set capacity.slot_max 2 --machine`). 있으면 `requireMigrated` 와 저장소 검사표를 거치지 않고 `runMachine` 으로 간다. 쓰기는 `updateConfig(<파일의 폴더>, change, { file })` 로 머신 파일에만 한다. `--json` 없이 준 숫자 글자(`^\d+$`)는 숫자로 읽는다. `--repo` 와 함께 주면 사용법 오류(2)다. 상주 루프 재시작 안내는 내지 않는다.

### 4. `skills/orch/scripts/lib/machine-capacity.ts`

- 순수 함수: `cpuIdlePct(older, newer)`, `decide(prev, input, now, limits)`. `input` 은 `{ cpuIdlePct, memFreePct, windowSec, lastSampleAgeSec }`, 결과는 `{ open, reason: 'cpu' | 'memory' | null }`.
  - 이전 상태가 없거나 마지막 표본이 120초보다 오래됐으면 이전 상태를 닫힘으로 본다.
  - 닫힘에서 열림: `windowSec` 가 60 이상이고 CPU 여유 30 이상이고 메모리 free 35 이상.
  - 열림에서 닫힘: CPU 여유 15 미만(reason `cpu`)이거나 메모리 free 35 미만(reason `memory`).
  - 그 밖은 이전 상태를 유지한다. 닫힘의 reason 은 메모리를 먼저 본다(메모리 35 미만이면 `memory`, 아니면 CPU 30 미만이면 `cpu`, 둘 다 아니면 이전 reason). 메모리로 닫혔을 때 30분 넘기기가 건너뛰지 않게 하려는 것이다.
- 입출력 함수 `observe(now = Date.now(), deps): Promise<Observed>`. 테스트용으로 `ORCH_CAPACITY_FORCE`(`open`, `cpu`, `memory`)가 있으면 재지 않고 그 상태를 낸다. `{ open, reason, cpuIdlePct, memFreePct, load1 }` 를 낸다.
  - `capacity/lock` 아래에서 `samples.json` 을 읽어 부팅 시각이 다른 것과 180초 지난 것을 버리고 새 표본을 더한다. 표본이 하나뿐이면 잠금을 풀고 1초 뒤 다시 잰다.
  - `state.json` 을 `decide` 결과로 갱신하고 `log.jsonl` 에 한 줄을 더한다. 하루 지난 줄은 1시간에 한 번 지운다.
  - 파일이 깨졌으면 지우고 닫힘에서 시작한다.
- 테스트 주입: `deps` 로 `dir`, `cpuTimes`, `memory`, `boot`, `load`, `sleep` 을 바꿀 수 있다.

### 5. 테스트 `skills/orch/tests/machine-capacity.spec.ts`, `skills/orch/tests/machine-config.spec.ts`

- `decide`: 닫힘에서 열림(60초 창 필요, 30초 창은 열지 않음), 열림 유지(CPU 20%), 열림에서 닫힘(CPU 10%, 메모리 30%), 둘 다 모자라면 reason `memory`, 닫힘 유지(CPU 20%), 낡은 열림(마지막 표본 3분 전)은 닫힘에서 다시 판단.
- `observe`: 임시 `dir` 에서 표본 누적, 부팅 시각이 바뀐 표본 버림, 깨진 `state.json` 회복, 로그 줄.
- `orch config set capacity.slot_max 2 --machine` 뒤 `get` 이 2, 잘못된 값(0, 문자열) 거절, `--machine --repo` 사용법 오류. `ORCH_MACHINE_CONFIG` 를 임시 파일로 준다.
- 기존 `mem-gate.spec.ts`, `heavy-slot.spec.ts` 가 그대로 통과한다.

## 검증

```bash
node --test skills/orch/tests/machine-capacity.spec.ts skills/orch/tests/machine-config.spec.ts skills/orch/tests/mem-gate.spec.ts
node --test skills/orch/tests/heavy-slot.spec.ts skills/orch/tests/orch-config.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-docs.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/flock.ts` | 신규 |
| `skills/orch/scripts/lib/memory.ts` | 신규 |
| `skills/orch/scripts/lib/machine-config.ts` | 신규 |
| `skills/orch/scripts/lib/machine-capacity.ts` | 신규 |
| `skills/orch/scripts/core/machine-config.ts` | 신규 |
| `skills/orch/scripts/config/orch-config.ts` | 수정 |
| `skills/orch/scripts/slot/heavy-slot.ts` | 수정 (잠금 import 만) |
| `skills/orch/scripts/slot/mem-gate.ts` | 수정 |
| `skills/orch/tests/machine-capacity.spec.ts` | 신규 |
| `skills/orch/tests/machine-config.spec.ts` | 신규 |
