# Phase 03. 판정과 수집

**Execution profile**: standard

## 목표

대상 하나가 주인 있음, 표시, 알림 대상, 남김(사용 중이나 모름), 지울 대상 가운데 무엇인지 정한다. 확인에 실패하면 지울 대상이 되지 않는다.

**범위 외**: 기록과 알림(phase 4, 5).

## 컨텍스트

설계의 "삭제 조건" 표와 우선순위가 규칙을 소유한다. 다시 쓰는 것: `lib/cleanup/ownership.ts` 의 `blocker`, `lib/cleanup/idle-shells.ts`, `cleanup/steps/processes.ts`, `cleanup/steps/prs.ts` 의 `prCandidates`, `prList`, `lib/launch/launch-queue.ts` 의 `launchWaits`, `lib/launch/relaunch-hold.ts`, `lib/cleanup/docker.ts`.

**요구사항**: REQ3

**근거 문서**: `docs/features/orch/orphan-cleanup/spec.md`, `docs/features/orch/orphan-cleanup/design.md`

## 의도 메모

- 판정 함수는 조회하지 않고 확인 결과만 받는다. 조합을 직접 테스트하기 위해서다.
- `blocker` 와 `cwdHolders` 는 확인 실패를 통과로 내던 자리를 고친다. 기존 삭제는 더 보수적으로만 바뀐다.

## 작업 항목

### 1. `lib/cleanup/orphan-judge.ts`

확인마다 `pass`, `block`, `unknown`. 우선순위는 설계의 네 줄이다.

### 2. `cleanup/steps/orphan-collect.ts`

대상 목록(브랜치 워크트리, 워크트리 없는 로컬 브랜치)과 확인 값, 지문, 알림에 쓸 값을 모은다.

### 3. 확인 실패를 통과로 내던 자리

`lib/worker/worker-state.ts` 에 남김 행을 모두 내는 새 함수(지금의 `heldDispatch` 는 첫 행만 낸다), `lib/cleanup/ownership.ts` 의 터미널 `--limit 10000` 과 `truncated`, `lib/process.ts` 의 `cwdHolders`, `lib/advance/followups.ts` 의 옮기지 않는 읽기, `lib/cleanup/docker.ts` 에 새 판정 전용 확인(볼륨 붙은 멈춘 컨테이너, compose 파일이 있는데 데몬이 꺼진 경우. 기존 `dockerWorktreeBlocker` 의 동작은 바꾸지 않는다), `cleanup/steps/prs.ts` 의 `baseRefName`(머지 캐시는 쓰지 않고 `prList` 로 읽는다. 값이 없으면 `모름`).

새 수집은 기존 정리의 느슨한 조회(`cleanup/steps/terminals.ts` 의 `liveTerminals`, `processes.ts` 의 `REAL_HOST.holderCwds`)를 쓰지 않는다. 터미널은 `--limit 10000` 과 `truncated`, 목록 필드를 확인하고, 프로세스는 실패를 내는 `cwdHolders` 와 `ps` 종료 코드를 확인한다. worker 행은 `ctx.workers`(한 Run)가 아니라 `args.allWorkers` 다.

### 4. 테스트

`lib/cleanup/orphan-judge.spec.ts` 는 조합, `cleanup/steps/orphan-collect.spec.ts` 는 설계의 "확인할 예외" 가운데 REQ1, REQ3, REQ5, REQ6 의 막는 조건을 지울 대상이 아닌지로 확인한다.

## 검증

```bash
node --test skills/orch/scripts/lib/cleanup/orphan-judge.spec.ts skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts
node --test skills/orch/scripts/lib/cleanup/ownership.spec.ts skills/orch/scripts/lib/cleanup/docker.spec.ts skills/orch/scripts/lib/process.spec.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/lib/cleanup/orphan-judge.ts skills/orch/scripts/lib/cleanup/orphan-judge.spec.ts skills/orch/scripts/cleanup/steps/orphan-collect.ts skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts skills/orch/scripts/lib/worker/worker-state.ts skills/orch/scripts/lib/cleanup/ownership.ts skills/orch/scripts/lib/process.ts skills/orch/scripts/lib/advance/followups.ts skills/orch/scripts/lib/cleanup/docker.ts skills/orch/scripts/cleanup/steps/prs.ts skills/orch/scripts/cleanup/steps/processes.ts skills/orch/tests/fixtures/orphan-git.ts
node scripts/run-tests.ts --tsc-only
node scripts/run-tests.ts --changed
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/cleanup/orphan-judge.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/orphan-judge.spec.ts` | 신규 |
| `skills/orch/scripts/cleanup/steps/orphan-collect.ts` | 신규 |
| `skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts` | 신규 |
| `skills/orch/scripts/lib/worker/worker-state.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/ownership.ts` | 수정 |
| `skills/orch/scripts/lib/process.ts` | 수정 |
| `skills/orch/scripts/lib/advance/followups.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/docker.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/prs.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/processes.ts` | 수정 |
| `skills/orch/tests/fixtures/orphan-git.ts` | 수정 |
