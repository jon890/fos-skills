# Phase 02. 끊긴 worker 알림에 남은 프로세스를 붙인다

**Execution profile**: standard

## 목표

상주 루프가 `WORKER-LOST` 를 보낼 때 그 워크트리를 작업 폴더로 둔 부모 없는 프로세스의 PID, 명령줄, `kill <pid>` 를 함께 낸다. 루프는 끄지 않는다.

**범위 외**: 프로세스를 실제로 끄는 일(정리 도구의 `--kill-holders` 가 맡는다).

## 컨텍스트

**요구사항**: REQ9

**근거 문서**: `docs/features/machine-load/spec.md`, `docs/features/machine-load/design.md` 의 "남은 프로세스 알림(PR3)"

- 지시서가 적은 `loop/steps/stalled.ts` 는 없다. `WORKER-LOST` 는 `skills/orch/scripts/lib/lost-workers.ts` 의 `watchLost` 가 보낸다.
- 워크트리 경로는 worker 행의 `resource.worktreeId`(`<id>::<경로>`)에서 읽는다(`lib/workers.ts` 의 `workerFor` 와 같은 꼴).
- 실경로 비교는 `lib/fs.ts` 의 `real`, `inside` 를 쓴다(`lib/process.ts` 의 `cwdHolders` 와 같다).

## 의도 메모

- 설계대로 `ps -axo pid=,ppid=,command=` 로 부모가 1 인 것만 고르고 그 pid 만 `lsof -a -d cwd -Fpn -p` 로 본다. 모든 프로세스의 lsof 는 느리다.
- 조회에 실패하면 알림을 막지 않고 "남은 프로세스 조회 실패" 를 붙인다.

## 작업 항목

### 1. lib/orphans.ts (신규)

`orphansAt(dir, host)` 가 `{ ok, orphans: { pid, command, cwd }[] }` 를 낸다. `orphanNote(found)` 가 알림에 붙일 글을 만든다. `ps`, `lsof` 는 `PS`, `LSOF` 환경 변수로 바꿀 수 있다.

### 2. lib/lost-workers.ts

`watchLost` 의 알림 본문에 행의 워크트리에서 찾은 `orphanNote` 를 붙인다.

### 3. 테스트

`skills/orch/tests/orphans.spec.ts`: 주입한 ps, lsof 출력으로 부모 1 과 워크트리 아래만 고르는지, 실제로 부모를 잃은 `sleep` 을 찾는지, 조회 실패 문구를 본다. `skills/orch/tests/lost-workers.spec.ts` 에 알림 본문에 PID 와 `kill` 이 붙는 사례를 더한다.

## 검증

```bash
node --test skills/orch/tests/orphans.spec.ts skills/orch/tests/lost-workers.spec.ts
node scripts/run-tests.ts --changed
```

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ9 | 임시 폴더에서 부모를 잃은 `sleep`, 가짜 orca CLI 의 끊긴 행 | `orphans.spec.ts`, `lost-workers.spec.ts` 실행 | 알림 본문에 그 PID, 명령줄, `kill <pid>` 가 있고 프로세스는 살아 있다 | 로컬 임시 폴더, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ10 | `process_exited` 로 닫힌 행, PR 없음, 앞선 커밋 0 | `cleanup-keep-lost.spec.ts` 실행 | 워크트리가 디스크에 남고 `남김` 줄이 나온다 | 임시 git 저장소, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ10 | 테스트 감사 시나리오 1: 끊긴(terminal_missing) 검증 worker 의 깨끗한 detached 워크트리, HEAD 가 원격에 있음 | `cleanup-keep-lost.spec.ts` 실행 | 워크트리와 verify 브랜치가 남는다 | 임시 git 저장소, 가짜 orca CLI | worker | 없음 | PR 전 |
| REQ10 | 테스트 감사 시나리오 2: PR 없음, 앞선 커밋 0, 가장 최근 dispatch 끊김 | `cleanup-keep-lost.spec.ts` 실행 | 워크트리와 브랜치가 남고 반납하지 않는다 | 임시 git 저장소, 가짜 orca CLI | worker | 없음 | PR 전 |

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/orphans.ts` | 신규 |
| `skills/orch/scripts/lib/lost-workers.ts` | 수정 |
| `skills/orch/tests/orphans.spec.ts` | 신규 |
| `skills/orch/tests/lost-workers.spec.ts` | 수정 |
| `skills/orch/changes/lost-worker-orphans.minor.md` | 신규 |
