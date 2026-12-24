# Phase 01. 루프가 없다는 확인과 머신 잠금

**Execution profile**: deep

## 목표

다른 저장소에 루프가 없는지, 이 명령을 머신 잠금을 쥔 루프가 불렀는지 확인하는 함수를 만든다. 뒤 phase 의 정리 명령과 루프 단계가 같은 함수를 쓴다.

**범위 외**: 정리 명령의 옵션, 알림, 루프 단계.

## 컨텍스트

`loop/lifecycle.ts` 의 `lockHolder`, `takeLock` 안의 회수 규칙이 "루프가 있다" 의 기준이다. lib 는 `loop/` 를 import 하지 못하므로 이 규칙을 `lib/coordinator/loop-lock.ts` 로 옮기고 lifecycle 이 가져다 쓴다. 동작은 바꾸지 않는다.

**요구사항**: REQ8

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md` 의 "루프 없는 저장소", DECISION10

## 의도 메모

- `loop.json` 이 있는데 읽지 못하면 `readLoop` 는 null 이라 "없음" 과 구분되지 않는다. 파일 글을 따로 읽어 있는 것으로 본다.
- `ORCH_DIR` 로 다른 폴더를 쓰는 루프는 상태 파일에 보이지 않아 프로세스 목록의 `--repo` 로 찾는다.

## 작업 항목

### 1. `loop-lock.ts` 로 잠금 규칙을 옮긴다

`lockHolder`, `lockPid`, `tryLoopLock`(한 번 시도), `releaseLock` 을 둔다. 기다리며 다시 해 보는 것은 lifecycle 에 남긴다.

### 2. `orphan-repos.ts` 에 확인 함수를 둔다

- `loopPresent(repo)`: 루프가 있거나 확인하지 못하면 이유, 없으면 null
- `otherRepoProblem(repo)`: 조상 프로세스가 머신 잠금(`orphan-repos.lock`)을 쥔 루프가 아니면 이유, 맞으면 `skipReason` 의 결과
- `skipReason(repo)`: 옛 위치, 상태나 설정 읽기 실패, `origin/HEAD` 없음, 루프 있음

`main-guard-context.ts` 의 `loopAncestor` 를 내보내고 `identity` 를 생략할 수 있게 한다.

### 3. `orphan-repos.spec.ts`

`loop.json` 없음, 죽은 pid, 깨진 `loop.json`, 응답만 없는 루프 프로세스, 잠금만 쥔 루프, 다른 폴더를 쓰는 루프, `ps` 실패, 잠금을 쥔 조상이 아닌 호출자를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/lib/cleanup/orphan-repos.spec.ts skills/orch/scripts/loop/orch-loop-process.spec.ts skills/orch/scripts/loop/orch-loop-process-race.spec.ts skills/orch/scripts/loop/orch-loop-process-start.spec.ts skills/orch/scripts/loop/orch-loop-process-stop.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/coordinator/loop-lock.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/orphan-repos.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/orphan-repos.spec.ts` | 신규 |
| `skills/orch/scripts/lib/coordinator/main-guard-context.ts` | 수정 |
| `skills/orch/scripts/loop/lifecycle.ts` | 수정 |
| `skills/orch/scripts/loop/orch-loop-process-race.spec.ts` | 수정 |
| `skills/orch/tests/cli/state-layouts.spec.ts` | 수정 |
| `skills/orch/tests/helpers/loop-host.ts` | 수정 |
| `skills/orch/tests/fixtures/process-table.ts` | 신규 |
