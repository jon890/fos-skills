# Phase 02. 맥 공용 대기열의 방식, 허용량, 무게, 자리 보유 알림

**Execution profile**: standard

## 목표

`orch slot heavy` 가 기본으로 맥 공용 대기열에 줄을 서고, 맥 상태와 안전 상한으로 자리를 늘리고 줄이며, 무거운 명령은 무게만큼 자리를 쓰게 한다.

**범위 외**: 낮은 등급 실행과 부른 쪽 감시(phase 03), 문서(phase 04).

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ4, REQ7(검사 쪽), REQ15

**근거 문서**: `docs/features/machine-load/spec.md`, `docs/features/machine-load/design.md` 의 "검사 대기열(PR1)" 절과 DECISION4, DECISION7, DECISION8, DECISION9

- 지금 구조: `slot/heavy-slot.ts` 의 `Queue`(register, claim, cleanup), `waitAndRun`, `main`(설정 읽기, 자리 수 결정, 폴더 결정).
- 맥 상태는 phase 01 의 `lib/machine-capacity.ts` 의 `observe()`(Promise), 안전 상한은 `lib/machine-config.ts` 의 `slotMax()` 다.
- 자리 보유 알림은 `loop/steps/heavy-slot.ts` 의 `checkHeavySlot` 이 `lib/heavy-hold.ts` 의 `overHeld(dir, ...)` 로 한다.
- 무게는 저장소 설정 `heavy.weights` 다. `core/config.ts` 의 `HEAVY_KEYS` 에 `weights` 를 더하고 `core/heavy.ts` 의 `compileHeavy` 가 검사한다. 저장소 설정 검사표(`core/config-schema.ts`)의 heavy 행은 `HEAVY_KEYS` 마다 `compileHeavy` 를 부르므로 따로 고치지 않는다.

## 의도 메모

- 고정 자리 수 방식(다른 폴더를 준 호출)은 `claim(): Promise<boolean>` 과 지금 규칙을 그대로 둔다. 맥 상태 방식은 새 메서드 `claimMachine(observed, override)` 로 나눠, 기존 `Queue` 단위 테스트가 바뀌지 않게 한다.
- 맥 상태와 2분 간격을 테스트에서 바꾸는 값: `ORCH_CAPACITY_FORCE`(phase 01), `HEAVY_RAISE_SEC`(늘리기 간격, 기본 120), `HEAVY_STATE_WAIT`(넘기기까지, 기본 1800).

## 작업 항목

### 1. 폴더와 방식 (`main`, `parse`)

- 폴더: `--slot-dir`, `HEAVY_SLOT_DIR`, 없으면 `join(machineDir(), 'heavy-slot')`. 실경로가 맥 공용 폴더와 같으면 맥 상태 방식, 다르면 고정 자리 수 방식이다.
- 고정 방식: 표준 오류에 `heavy-slot: 맥 공용 대기열이 아닌 <폴더> 를 쓴다` 를 내고, 자리 수는 `--slots`, `HEAVY_SLOTS`, 기본 3 이다. 저장소 `heavy.slots` 는 읽지 않는다.
- 맥 상태 방식: `--slots`, `HEAVY_SLOTS`, `heavy.slots` 가 있으면 `heavy-slot: 경고: 맥 공용 대기열은 자리 수를 맥 상태와 안전 상한으로 정한다. <출처> 값 <n> 은 쓰지 않는다` 를 내고 쓰지 않는다.
- 옛 저장소 폴더 확인(`requireMigrated(cwd, 'heavy-slot', ...)`)은 부르지 않는다. 기본 폴더가 저장소 밖으로 옮겨 가 옛 폴더를 읽지 않는다.

### 2. 허용량 (`Queue`)

- 생성자 opts 에 `mode`, `weight`, `slotMax`, `raiseMs` 를 더한다. 등록 행에 `weight` 를 적고, `rows()` 는 `weight` 가 없는 옛 행을 1 로 읽는다. 맥 상태 방식 등록의 `slots` 칸은 0 이고, `register` 의 자리 수 불일치 거절은 고정 방식에서만 한다.
- `claimMachine(observed, override): Promise<{ ok: boolean; why?: 'queue' | 'busy'; head: boolean }>` 는 `queue.lock` 아래에서 설계의 규칙 1 부터 6 을 따른다. `allowance.state` 의 `{ capacity, raisedAt }` 은 이 잠금 아래에서만(이름이 `.json` 이 아니어야 등록 목록이 읽지 않는다) 읽고 쓴다. 깨졌으면 `{ capacity: 0, raisedAt: 0 }` 이다.
- `cleanup()` 은 맥 상태 방식이면 등록을 지운 같은 잠금 안에서, 기다리는 등록이 없을 때 `capacity` 를 남은 잡힌 무게 합으로 낮춘다(규칙 7).

### 3. 기다리기 (`waitAndRun`)

- 맥 상태 방식이면 매번 `queue.lock` 밖에서 `observe()` 를 부른 뒤 `claimMachine` 을 부른다.
- `why` 가 `busy` 면 `heavy-slot: 맥이 바쁘다(CPU 여유 <n>%, 메모리 free <n>%)`, `queue` 면 지금의 `heavy-slot: waiting` 을 낸다. 바로 앞에 낸 줄과 같으면 다시 내지 않는다.
- `head` 이고 `busy` 이고 `observed.reason` 이 `cpu` 인 시간만 더하고, `HEAVY_STATE_WAIT` 를 넘으면 `heavy-slot: 맥 상태 대기가 <분>분을 넘어 CPU 기준을 넘긴다` 를 한 번 내고 다음부터 `override` 를 참으로 넘긴다. reason 이 `memory` 인 동안은 더하지 않는다.

### 4. 무게 (`core/heavy.ts`, `core/config.ts`)

- `HEAVY_KEYS` 에 `weights` 를 더한다. `Heavy` 에 `weights: Array<[RegExp, number]>` 를 더하고, `compileHeavy` 는 `heavy.weights` 가 `{ 정규식: 양의 안전한 정수 }` 객체가 아니면 `ConfigError`, 정규식이 틀리면 `badRegex` 를 던진다.
- heavy-slot 에 `weightOf(argv, heavy, slotMax): { weight; warning? }` 를 두고 `parts()` 조각마다 맞는 값 가운데 가장 큰 값, 없으면 1, `slotMax` 보다 크면 `slotMax` 와 경고 문구를 낸다. exclusive 는 무게를 `slotMax` 로 센다.

### 5. 자리 보유 알림 (`loop/steps/heavy-slot.ts`, `lib/heavy-hold.ts`)

- `HEAVY_SLOT_DIR` 이 있으면 지금처럼 그 폴더만 읽는다. 없으면 맥 공용 폴더와 저장소 옛 폴더(`pathOf('heavy-slot', ctx.repo)`) 둘을 읽는다.
- `overHeld(dir, maxSec, now, isAlive, worktrees?)` 에 선택 인자 `worktrees`(실경로 집합)를 더한다. 주면 등록의 `worktree` 가 그 안에 있는 것만 낸다. 루프는 맥 공용 폴더에 `git worktree list --porcelain` 으로 얻은 그 저장소의 워크트리 실경로를 넘긴다.

### 6. 테스트 (`skills/orch/tests/heavy-slot.spec.ts`, `skills/orch/tests/orch-loop.spec.ts`)

- 공통 환경 `CLEAR` 에 `ORCH_MACHINE_DIR`, `ORCH_MACHINE_CONFIG`, `ORCH_CAPACITY_FORCE`, `HEAVY_STATE_WAIT`, `HEAVY_RAISE_SEC` 를 더하고, 실행 테스트마다 임시 `ORCH_MACHINE_DIR` 와 없는 `ORCH_MACHINE_CONFIG` 를 준다.
- 바뀌는 기존 테스트:
  - "자리 수는 명령 옵션, 환경 변수, 저장소 설정, 기본값 순" 은 "고정 방식은 명령 옵션, 환경 변수, 기본값 순이고 저장소 `heavy.slots` 는 쓰지 않는다" 로 고친다.
  - "저장소의 자리 수가 잘못되면 2" 는 그대로 둔다(`compileHeavy` 가 여전히 값 검사를 한다).
  - "기본 대기열 폴더" 묶음은 "주 checkout 기준" 대신 "맥 공용 폴더(`ORCH_MACHINE_DIR/heavy-slot`)" 를 기대하게 고친다. ORCH_DIR 테스트는 "ORCH_DIR 는 기본 대기열 폴더를 바꾸지 않는다" 로, 옮기기 전 거절 테스트는 "옮기기 전 저장소에서도 기본 폴더(맥 공용)를 쓴다" 로 고친다. 이 묶음은 `ORCH_CAPACITY_FORCE=open` 을 준다.
- 새 테스트:
  - `claimMachine`(맥 상태 직접 주입): 닫힘이면 잡지 않고 `busy`, 열림이고 허용량 안이면 잡음, 맨 앞만 허용량을 늘림, `raiseMs` 안에는 늘리지 않음, 반납된 자리 이어받기는 기다리지 않음, 앞의 무게 3 검사를 뒤의 무게 1 검사가 앞지르지 않음, 기다림이 없을 때 반납하면 허용량이 줄어듦, `slotMax` 를 넘지 않음, exclusive 는 혼자 돎, `override` 면 닫힘이어도 잡음.
  - 실행: 두 임시 저장소에서 `ORCH_CAPACITY_FORCE=open`, `capacity.slot_max` 1 로 `sleep 1` 을 함께 부르면 같은 맥 공용 폴더에 등록되고 하나씩 돈다(REQ1).
  - 실행: `ORCH_CAPACITY_FORCE=cpu HEAVY_STATE_WAIT=1` 은 "맥이 바쁘다" 뒤 넘긴다는 줄을 내고 돌며, `ORCH_CAPACITY_FORCE=memory HEAVY_STATE_WAIT=1` 은 넘기지 않고 기다린다(`HEAVY_POLL=0.2`, 3초 뒤 TERM 으로 끝냄).
  - 실행: 맥 공용 폴더에서 `HEAVY_SLOTS=2` 는 경고 줄을 낸다. 다른 폴더만 주면 고정 방식 줄을 낸다.
  - 무게: `heavy.weights` 가 `{"gradlew": 2}` 인 명령의 등록 `weight` 가 2, 객체가 아니거나 0 이면 2 로 끝남.
  - 루프: 맥 공용 폴더에 다른 저장소 워크트리의 오래 쥔 등록이 있으면 알리지 않고, 자기 저장소 것은 알린다(`overHeld` 의 `worktrees` 인자 단위 테스트).

## 검증

```bash
node --test skills/orch/tests/heavy-slot.spec.ts skills/orch/tests/machine-capacity.spec.ts skills/orch/tests/core-config-schema.spec.ts skills/orch/tests/config-docs.spec.ts
node --test skills/orch/tests/orch-loop.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/slot/heavy-slot.ts` | 수정 |
| `skills/orch/scripts/core/heavy.ts` | 수정 |
| `skills/orch/scripts/core/config.ts` | 수정 (HEAVY_KEYS 에 weights) |
| `skills/orch/scripts/lib/heavy-hold.ts` | 수정 |
| `skills/orch/scripts/loop/steps/heavy-slot.ts` | 수정 |
| `skills/orch/tests/heavy-slot.spec.ts` | 수정 |
| `skills/orch/tests/orch-loop.spec.ts` | 수정 |
