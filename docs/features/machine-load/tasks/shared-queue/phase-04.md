# Phase 04. 문서, 변경 이력, 인수 검증

**Execution profile**: standard

## 목표

바뀐 대기열 동작과 새 설정을 책임 문서에 반영하고, 인수 검증을 실행한다.

**범위 외**: PR2 부터 PR4 의 문서.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ4, REQ5, REQ7, REQ15

**근거 문서**: `docs/features/machine-load/spec.md`, `docs/features/machine-load/design.md` 의 "다른 기능의 규칙 변경" 절

- 대기열 사용법 원본: `skills/orch/references/heavy-checks.md`. 세부 원본: `slot/heavy-slot.ts` 머리 주석(phase 03).
- 설정 표 원본: `docs/data-schema.md` 의 "config.json 에 더하는 절".
- 변경 이력은 `skills/orch/changes/<슬러그>.<등급>.md` 조각으로 남긴다(`docs/contributing.md` 의 "버전과 변경 이력").

## 의도 메모

- 문서에는 동작 규칙의 값(안전 상한 4, 2분, 30분)만 적는다.

## 작업 항목

### 1. `skills/orch/references/heavy-checks.md`

맥 공용 대기열이 기본이라는 것, 자리 수는 맥 상태와 `orch config set capacity.slot_max <n> --machine` 이 정한다는 것, `heavy.weights` 예시, 테스트용 고정 자리 수 방식, 낮은 등급, 부른 쪽이 사라지면 끝난다는 것을 적는다. "저장소마다 대기열 폴더를 달리하면 서로 제한하지 않는다" 문단을 고정 자리 수 방식 설명으로 바꾸고, `heavy.slots` 설정 예시를 지운다.

### 2. `docs/data-schema.md`

`heavy` 절에 `weights` 행을 더하고 `slots` 행을 "읽지 않는다. 남아 있으면 경고" 로 바꾼다. "머신 폴더에 두는 파일" 표에 `heavy-slot/`(등록과 `allowance.state`), `capacity/`(`lock`, `samples.json`, `state.json`, `log.jsonl`, `log-pruned`)를 더한다. 머신 설정 파일(`~/.config/orch/config.json`)은 "사용자 설정 파일" 절에 행으로 넣고, 그 아래에 `capacity.slot_max`, `capacity.worker_max` 키 표를 둔다.

### 3. 변경 이력 조각 `skills/orch/changes/machine-shared-heavy-queue.minor.md`

무엇이 바뀌었고, 플러그인 갱신 뒤 상주 루프를 다시 띄워야 루프가 새 폴더를 읽는다는 것을 적는다.

### 4. 인수 검증 실행

아래 "인수 검증 계획" 의 worker 행을 실행하고 결과를 PR 본문에 적는다.

## 인수 검증 계획

개발 테스트(phase 01 부터 03)가 주입한 맥 상태로 규칙을 본다. 아래 행은 주입 없이 실제 맥에서 동작과 효과를 본다.

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ4 | 이 워크트리, 임시 `ORCH_MACHINE_DIR` | 대기열을 거치지 않고 `node -e` 한 줄로 `observe()` 를 부르고, 같은 명령 안에서 바로 이어 `/usr/bin/top -l 2 -s 5 -n 0` 의 idle 을 읽는다. 70초 뒤 한 번 더 한다 | 두 번째 판단의 CPU 여유와 top idle 의 차이가 10%p 안이고, 상태가 그 값과 스펙 기준으로 정해진다 | 로컬 macOS | worker | 없음 | PR 전 |
| REQ1 | 임시 `ORCH_MACHINE_DIR`, 임시 git 저장소 둘, `ORCH_CAPACITY_FORCE=open`, `capacity.slot_max` 1 | 두 저장소에서 `orch slot heavy -- sleep 3` 을 함께 부르고 대기열 폴더를 본다 | 등록 둘이 같은 폴더에 생기고 하나씩 돈다 | 로컬 임시 폴더 | worker | 없음 | PR 전 |
| REQ2 | 위 준비, `capacity.slot_max` 2, 저장소 설정 `heavy.slots` 5 | 검사 셋을 함께 부른다 | 동시에 도는 검사가 2 를 넘지 않고 `heavy.slots` 경고 줄이 나온다 | 로컬 임시 폴더 | worker | 없음 | PR 전 |
| REQ3 | macOS | 대기열이 띄운 명령의 명령줄에 `taskpolicy` 와 설계 DECISION3 의 인자가 붙었는지 `ps -o command` 로 본다. `qos_class_self()` 는 같은 셸에서 대기열 없이 돌린 값과 함께 적는다 | `taskpolicy` 와 인자가 붙어 있다. worker 셸은 이미 utility(0x11)라 등급 값만으로는 판단하지 않는다 | 로컬 macOS | worker | 없음 | PR 전 |
| REQ3 | 머지 뒤 플러그인 갱신 | 사용자가 연 일반 터미널에서 `orch slot heavy -- python3 <qos 출력 스크립트>` 와 대기열 없는 같은 명령을 돌려 비교한다 | 대기열을 거친 쪽이 DECISION3 의 등급이다 | 실제 맥, 코디네이터 세션 터미널 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |
| REQ5 | 임시 폴더, 실행 파일 이름이 `claude` 인 가짜 프로그램 | 가짜 프로그램 아래에서 `orch slot heavy -- sh -c 'echo $$ > pid; exec sleep 60'` 을 돌리고 가짜 프로그램을 끈다. 다시 같은 준비로 heavy-slot 에 KILL 을 보낸다 | 두 경우 모두 5초 안에 `sleep` 이 끝나고 등록이 사라진다 | 로컬 macOS | worker | 없음 | PR 전 |
| REQ7 | `ORCH_CAPACITY_FORCE=open`, `HEAVY_RAISE_SEC=3`, `capacity.slot_max` 3 | `sleep 10` 셋을 함께 부르고 자리를 잡은 시각을 등록의 `held_at` 으로 본다 | 하나씩 3초 넘는 간격으로 늘어난다 | 로컬 임시 폴더 | worker | 없음 | PR 전 |
| REQ15 | `heavy.weights` 가 `{"heavy-cmd": 2}`, `capacity.slot_max` 2, `ORCH_CAPACITY_FORCE=open` | 무게 2 명령과 무게 1 명령을 차례로 부른다 | 무게 2 검사가 도는 동안 무게 1 검사는 기다린다 | 로컬 임시 폴더 | worker | 없음 | PR 전 |
| REQ1 | 머지 뒤 플러그인 갱신, 상주 루프 재시작 | 두 저장소의 실제 worker 검사가 맥 공용 폴더에 함께 줄을 서는지 본다 | 두 저장소의 등록이 한 폴더에 보인다 | 실제 맥, 실제 Orca 세션 | 코디네이터 | 머지 뒤 플러그인 갱신과 상주 루프 재시작 | PR 뒤 |
| REQ5 | 머지 뒤 플러그인 갱신 | 전체 테스트를 대기열로 돌리는 worker 의 터미널을 닫는다 | 그 테스트 프로세스가 부모 없이 남지 않는다 | 실제 맥, 실제 Orca 세션 | 코디네이터 | 머지 뒤 플러그인 갱신 | PR 뒤 |

## 검증

```bash
node --test skills/orch/tests/heavy-slot.spec.ts skills/orch/tests/machine-capacity.spec.ts skills/orch/tests/machine-config.spec.ts skills/orch/tests/config-docs.spec.ts
node scripts/check-skill-docs.ts
node export-only-skills/korean-check/scripts/korean-style-check.ts skills/orch/references/heavy-checks.md docs/data-schema.md
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/references/heavy-checks.md` | 수정 |
| `docs/data-schema.md` | 수정 |
| `skills/orch/changes/machine-shared-heavy-queue.minor.md` | 신규 |
