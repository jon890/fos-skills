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

`lib/worker/worker-state.ts` 의 `heldDispatches`, `lib/cleanup/ownership.ts` 의 터미널 `--limit 10000` 과 `truncated`, `lib/process.ts` 의 `cwdHolders`, `lib/advance/followups.ts` 의 옮기지 않는 읽기, `lib/cleanup/docker.ts` 의 볼륨 붙은 멈춘 컨테이너와 compose 데몬 확인, `cleanup/steps/prs.ts` 의 `baseRefName`.

### 4. 테스트

`lib/cleanup/orphan-judge.spec.ts` 는 조합, `cleanup/steps/orphan-collect.spec.ts` 는 설계의 "확인할 예외" 가운데 REQ1, REQ3, REQ5, REQ6 의 막는 조건을 지울 대상이 아닌지로 확인한다.

## 검증

```bash
node --test skills/orch/scripts/lib/cleanup/orphan-judge.spec.ts skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts
node --test skills/orch/scripts/lib/cleanup/ownership.spec.ts skills/orch/scripts/lib/cleanup/docker.spec.ts skills/orch/scripts/lib/process.spec.ts
npx -y oxfmt@0.82.0 --check skills/orch/scripts/lib/cleanup/orphan-judge.ts skills/orch/scripts/lib/cleanup/orphan-judge.spec.ts skills/orch/scripts/cleanup/steps/orphan-collect.ts skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts skills/orch/scripts/lib/worker/worker-state.ts skills/orch/scripts/lib/cleanup/ownership.ts skills/orch/scripts/lib/process.ts skills/orch/scripts/lib/advance/followups.ts skills/orch/scripts/lib/cleanup/docker.ts skills/orch/scripts/cleanup/steps/prs.ts skills/orch/scripts/cleanup/steps/processes.ts skills/orch/tests/fixtures/orphan-git.ts
node scripts/run-tests.ts --tsc-only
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
