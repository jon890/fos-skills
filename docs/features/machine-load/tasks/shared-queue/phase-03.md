# Phase 03. 낮은 등급 실행과 부른 쪽 감시

**Execution profile**: standard

## 목표

대기열이 돌리는 검사가 낮은 등급으로 돌고, heavy-slot 이나 그것을 부른 에이전트가 어떤 이유로든 사라지면 검사가 끝나고 자리가 반납되게 한다.

**범위 외**: 끊긴 worker 의 대기열 밖 프로세스 알림(PR3).

## 컨텍스트

**요구사항**: REQ3, REQ5

**근거 문서**: `docs/features/machine-load/spec.md` 의 DECISION6, DECISION15, `docs/features/machine-load/design.md` 의 "검사 대기열(PR1)" 절 낮은 등급과 부른 쪽 감시, DECISION3, DECISION5

- 지금 `runChild` 는 명령을 `detached: true` 로 새 세션에 띄우고 표준 입출력을 물려준다. `onSignal` 은 INT, TERM 만 받아 그룹에 TERM, `killGraceMs()` 뒤 KILL 을 보낸다.
- orch 진입점(`skills/orch/bin/orch.ts`)은 HUP 을 자식에게 넘긴다.
- 2026-12-06 실측: `taskpolicy -c utility` 는 그냥 돌린 것과 비슷한 시간에 끝났고, `-b` 는 바쁜 맥에서 검사를 멈췄다. 사용자 답을 기다리는 중이며 권장은 utility 다.

## 의도 메모

- 지킴이와 heavy-slot 사이의 감시 파이프는 fd 3 으로 둔다. 명령의 표준 입력(fd 0)은 지금처럼 물려준다.
- 등급 인자는 상수 `QOS_ARGS` 하나로 둔다. 사용자 답이 다르면 이 값만 바꾼다.

## 작업 항목

### 1. 명령 경로 확인과 등급 (`runChild` 옆)

- 순수 함수 `launchArgv(argv, platform, taskpolicy: string | null): string[]` 는 darwin 이고 `taskpolicy` 경로가 있으면 `[taskpolicy, ...QOS_ARGS, ...argv]`, 아니면 `argv` 를 낸다.
- 띄우기 전에 `argv[0]` 을 PATH 에서 풀어(`/` 가 있으면 그대로) 없으면 `heavy-slot: command not found: <이름>` 과 127, 실행 권한이 없으면 `heavy-slot: command is not executable: <이름>` 과 126 을 낸다. `taskpolicy` 는 없는 명령에 66 을 내므로 heavy-slot 이 먼저 본다.

### 2. 지킴이

- `GUARD` perl 스크립트: fd 3 을 읽기로 열고, `fork` 로 자식을 만들어 자식이 `exec` 로 명령을 실행한다. fork 한 뒤 부모(지킴이) 쪽에서만 `$SIG{TERM} = 'IGNORE'` 를 건다(fork 전에 걸면 명령이 물려받는다). 지킴이는 fd 3 이 EOF 가 되거나 자식이 끝날 때까지 기다린다. EOF 가 먼저면 자기 그룹(`kill -TERM, -$$`)에 TERM, 유예(첫 인자, 초) 뒤 남았으면 KILL 을 보낸다. 자식이 먼저 끝나면 그 종료 코드(신호면 128+번호)로 끝난다.
- `runChild` 는 `spawn('perl', ['-e', GUARD, String(grace), ...launchArgv(...)], { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], detached: true })` 로 띄우고 fd 3 의 쓰기 끝을 끝까지 쥔다. heavy-slot 이 어떻게 죽어도 커널이 그 끝을 닫는다.
- 신호 처리(`onSignal`)는 지금처럼 그룹에 TERM, KILL 을 보낸다.

### 3. 조상 감시와 HUP

- 순수 함수 `findWatched(rows, selfPid): { pid: number; label: string } | null`: `ps -axo pid=,ppid=,command=` 행에서 자기 조상을 따라가, 실행 파일 이름(명령줄 첫 낱말의 basename)이 `claude` 나 `codex` 인 것, 또는 첫 낱말이 node 이고 둘째 낱말 경로에 `claude-code` 나 `@openai/codex` 가 든 것 가운데 가장 가까운 것을 고른다. 없으면 조상 가운데 명령줄에 `bin/orch.ts` 가 든 것의 부모를 고른다. 그것도 없으면 null.
- `waitAndRun` 은 시작할 때 한 번 `findWatched` 를 부르고, 기다리는 동안과 실행 중에 `HEAVY_POLL` 마다 `alive(pid)` 를 본다. 사라졌으면 `heavy-slot: 부른 쪽(<label> <pid>)이 사라져 끝낸다` 를 내고, 실행 중이면 그룹에 TERM, 유예 뒤 KILL 을 보낸 뒤 반납하고 129 로 끝낸다. 기다리는 중이면 등록을 지우고 129 로 끝낸다.
- `process.on('SIGHUP', onSignal)` 을 더한다. 종료 코드는 지금 규칙대로 128+1 이다.

### 4. 머리 주석

`slot/heavy-slot.ts` 머리 주석에 맥 상태 방식과 고정 자리 수 방식, 허용량 규칙, 무게, 낮은 등급, 지킴이와 조상 감시, HUP, 새 환경 변수(`ORCH_MACHINE_DIR`, `ORCH_CAPACITY_FORCE`, `HEAVY_STATE_WAIT`, `HEAVY_RAISE_SEC`)와 종료 코드 129 를 적는다. 맥 상태 판단 자체는 `lib/machine-capacity.ts` 머리 주석을 가리킨다.

### 5. 테스트 (`skills/orch/tests/heavy-slot.spec.ts`)

- `launchArgv`: darwin 과 taskpolicy 경로가 있으면 앞에 붙이고, linux 나 경로 없음이면 붙이지 않는다.
- 기존 127, 126 테스트가 그대로 통과한다.
- `findWatched`: 이름이 `claude` 인 조상, `node /x/@anthropic-ai/claude-code/cli.js` 조상, `codex` 조상을 각각 고르고, 에이전트가 없으면 `bin/orch.ts` 의 부모, 그것도 없으면 null.
- 지킴이: 임시 폴더에서 `sleep 30` 을 돌리는 heavy-slot 에 KILL 을 보내면 5초 안에 `sleep` 이 끝난다. `sleep` 의 pid 는 테스트가 명령으로 준 `sh -c 'echo $$ > pidfile; exec sleep 30'` 으로 얻는다. 자기가 띄운 PID 로만 끈다.
- 지킴이 KILL 단계: TERM 을 trap 해 무시하는 명령(`sh -c 'trap "" TERM; echo $$ > pidfile; sleep 30'`)도 heavy-slot 을 KILL 한 뒤 유예(`ORCH_KILL_GRACE_SEC=1`)가 지나면 끝난다.
- HUP: 같은 준비로 heavy-slot 에 HUP 을 보내면 129 로 끝나고 `sleep` 이 끝나며 등록이 사라진다.
- 조상 감시: 테스트가 `bash -c 'exec -a claude bash -c "node <heavy-slot.ts> -- sh -c ...; wait"'` 처럼 명령줄 첫 낱말이 `claude` 인 가짜 에이전트를 띄운다(셸 스크립트의 shebang 은 `ps` 에 `/bin/sh ...` 로 보여 규칙을 테스트하지 못한다). heavy-slot 은 orch 진입점을 거치지 않고 바로 띄워 대체 규칙이 끼어들지 않게 한다. 그 가짜 에이전트를 끄면, `HEAVY_POLL=0.2` 에서 5초 안에 `sleep` 이 끝나고 heavy-slot 이 129 로 끝난다.

## 검증

```bash
node --test skills/orch/tests/heavy-slot.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/slot/heavy-slot.ts` | 수정 |
| `skills/orch/tests/heavy-slot.spec.ts` | 수정 |
