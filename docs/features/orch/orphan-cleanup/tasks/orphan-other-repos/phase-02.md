# Phase 02. 다른 저장소의 판정, 기록, 알림

**Execution profile**: deep

## 목표

`cleanup sweep --other-repo --orphans --apply` 가 루프 없는 저장소를 판정해 그 저장소에 기록하고, 남은 작업을 맡을 코디네이터에게 한 번 알린다.

**범위 외**: 어느 저장소를 언제 볼지 정하는 루프 단계. 워크트리, 브랜치, 터미널, 워크트리 등록의 삭제.

## 컨텍스트

`cleanup/steps/orphans.ts` 가 판정과 기록을, `lib/cleanup/orphan-notice.ts` 가 알림을 맡는다. 자기 루프의 동작과 알림 대상은 그대로 둔다.

**요구사항**: REQ8

**근거 문서**: `docs/features/orch/orphan-cleanup/design.md` 의 "루프 없는 저장소", "기록"

## 의도 메모

- 다른 저장소에서는 `git worktree prune` 을 부르지 않는다. 옮긴 저장소의 등록까지 지워진다.
- 안내 명령도 `prune` 대신 등록 하나만 지우는 `git worktree remove` 를 쓴다.
- 삭제가 없어 `after-cleanup`, `--until`, `--at-least-one` 은 만들지 않는다.

## 작업 항목

### 1. 후보가 없으면 `gh` 와 `git fetch` 를 부르지 않는다

`orphan-collect.ts` 가 기준과 `release/*` 만 뺀 로컬 후보를 먼저 고르고, 있을 때만 열린 PR 의 base 를 조회해 뺀다.

### 2. 폴더가 사라진 등록

입력 `missingAsBranch` 를 받으면 폴더가 없는 워크트리의 브랜치를 워크트리 없는 브랜치의 조건으로 판정한다. 전용 폴더 밖이면 알림 대상이다.

폴더가 있던 자리는 항목의 경로로 남기고 기록 키는 `branch:<이름>` 으로 둔다. 대상의 루프가 켜져 등록을 prune 하면 같은 키가 되어 처음 본 시각이 이어진다.

### 3. `--other-repo`, `--notice-run`

`guardWrite` 대신 `otherRepoProblem` 을 쓰고, 거절하면 1 로 끝난다. `orphans.ts` 단계만 돈다. 잠금을 잡은 뒤와 알림을 보내기 전에 루프가 없는지 다시 본다. 정리 주기는 30분으로 넣는다. 기준 브랜치는 대상의 `origin/HEAD` 이고 읽지 못하면 거절한다. `--apply` 가 없어도 루프가 부르지 않으면 거절한다.

### 4. 받을 코디네이터

띄운 Run(메인이 없던 저장소의 기록이고 살아 있을 때), 대상 저장소의 메인이나 `pipeline.main_repos` 로 맡은 메인, `--notice-run` 순서다. 대상 저장소의 메인은 `findMain`, 남은 `loop.json` 의 `bound_run` 과 `run`, 띄우기 기록의 `main_guard.main` 순서로 살아 있는 Run 이다. 본문 첫 줄에 저장소 경로를 적고 `orch worker resume` 에 `--repo` 를 붙인다. 조회에 실패한 대상은 보내지 않고 `notified_at` 도 적지 않는다. Run 마다 하나로 묶고 보낸 것만 바로 저장한다.

### 5. 테스트

`cleanup-sweep-other-repo.spec.ts` 가 위 동작과 삭제 호출이 없는 것을 본다. `orphan-notice.spec.ts` 가 받는 Run 의 순서와 조회 실패, 한 Run 의 전송 실패를 본다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/scripts/cleanup/cleanup-sweep-other-repo.spec.ts skills/orch/scripts/lib/cleanup/orphan-notice.spec.ts skills/orch/scripts/cleanup/cleanup-sweep-orphan-notice.spec.ts skills/orch/scripts/cleanup/steps/orphan-collect.spec.ts skills/orch/scripts/cleanup/discard.spec.ts skills/orch/tests/structure/help-limits.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/cleanup/cleanup-sweep.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/cli.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/shared.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/orphans.ts` | 수정 |
| `skills/orch/scripts/cleanup/steps/orphan-collect.ts` | 수정 |
| `skills/orch/scripts/cleanup/cleanup-sweep-other-repo.spec.ts` | 신규 |
| `skills/orch/scripts/cleanup/cleanup-sweep-orphan-notice.spec.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/orphan-notice.ts` | 수정 |
| `skills/orch/scripts/lib/cleanup/orphan-notice.spec.ts` | 신규 |
| `skills/orch/scripts/lib/cleanup/orphan-repos.ts` | 수정 |
| `skills/orch/tests/fixtures/orca-runs.ts` | 신규 |
| `skills/orch/tests/structure/help-limits.spec.ts` | 수정 |
