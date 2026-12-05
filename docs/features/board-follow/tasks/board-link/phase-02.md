# Phase 02. 기준 브랜치 머지 PR 연결, 연결 기록, 진입점

**Execution profile**: standard

## 목표

상주 루프가 틱마다 기준 브랜치의 새 머지를 찾아 기능 항목에 연결하고, 애매하면 한 번 알린다.
`orch board follow [--dry-run] [--since <커밋>]` 와 `orch board ignore <항목> <PR>` 를 더한다.

**범위 외**: 사건 목록(phase 3). 반영 알림 `BOARD-AUTO` 는 #800 의 `lib/board-auto-notice.ts` 가 보드 기록에서 이미 만들므로 새로 만들지 않는다.

## 컨텍스트

**요구사항**: REQ5, REQ7

**근거 문서**: `docs/features/board-follow/design.md` 의 "다른 세션 PR 연결" "실패와 일관성"

- 기록 파일의 잠금과 rename 은 `skills/orch/scripts/lib/board-unmatched.ts` 의 `access` 를 따른다. 경로는 `pathOf('state', repo)/board-follow.json`.
- git 은 `lib/git.ts` 의 `git`, `defaultBase`, `mainCheckout`. gh 는 `lib/gh.ts` 의 `ghJson`(공유 캐시).
- 보드 쓰기는 `scriptCommand(BOARD_BIN, [...args, '--file', board])` 를 `lib/proc.ts` 의 `run` 으로 부른다. 줄 지문 불일치(종료 코드 1, stderr 의 `줄이 바뀌어`)면 다음 틱에 다시 판정한다.
- 알림은 `lib/run-notice.ts` 의 `sendNotice('BOARD-LINK-HOLD', pr, text, run)`.
- 루프 보드 단계 `skills/orch/scripts/loop/steps/board.ts` 는 board-sync 가 0 으로 끝난 뒤 `notifyUnmatched`, `notifyAuto` 를 부른다. board-follow 는 그 사이(notifyAuto 앞)에 돈다.
- board-sync 가 맡는 PR: `merged-pr`, `auto-undone`, `hasFeaturePr`(lib/feature-advance.ts), worker 줄 브랜치와 head 브랜치 같음, `finish-<PR>.pid` 살아 있음(`pidFileAlive`), 요청 항목(`deliveryRequestItems`).

## 의도 메모

- 처음 돌 때는 지금 끝을 커서로 두어 옛 머지를 한꺼번에 붙이지 않는다.
- 커밋을 합친 머지는 부모가 하나라 커밋 파일이 비고 본문 줄로만 찾는다.
- 연결 대상은 `feature` 칸이 그 폴더이고 `feature-repo` 가 주 checkout 이고 status 가 doing, wait 인 항목뿐이다.
- dry-run 은 보드와 기록을 쓰지 않고 판정 줄만 낸다. 커서도 옮기지 않는다.

- 시각은 `Date.parse` 로 비교한다. 보드의 `createdAt` 은 `+09:00` 꼴, gh 의 `mergedAt` 은 `Z` 꼴이다.
- 같은 폴더 항목이 둘 이상인 보류의 알림은 PR 마다 한 번이고, 보내면 후보 모두의 기록에 시각을 적는다. 후보가 하나로 줄면 다시 판정한다.
- 줄 지문 불일치가 아닌 보드 거절(예: 끝낼 단계가 없다)은 같은 PR 이 뒤 머지를 막지 않게 `held refused` 로 두고 한 번 알린다.
- held 나 pending 의 PR 이 `merged-pr` 에 생기면(코디네이터가 직접 붙였다) `linked`, `auto-undone` 에 생기면 `ignored` 로 바꾼다.
- `follow` 는 Run 문맥이 필요해 board-edit 목록이 아닌 별도 행(context repo, run)이고, `ignore` 는 board-edit 목록에 둔다.

## 작업 항목

### 1. `skills/orch/scripts/lib/board-follow-state.ts` 신규

`{ cursor, since, prs }` 읽기와 갱신(`readFollowState`, `updateFollowState(repo, fn)`), 잠금 없는 읽기(훅용). 깨진 파일은 쓰지 않고 오류를 낸다.

### 2. `skills/orch/scripts/board/board-follow.ts` 신규

- `followTick({ repo, board, run, dryRun, since, send })` 와 CLI `main`.
- 순서: `git fetch -q origin <base>`(실패면 커서 유지하고 끝) → first-parent 커밋 `cursor..origin/<base>` → 새 커밋 있으면 `gh pr list --state merged --base <base> --limit 50 --json number,mergedAt,mergeCommit,headRefName,body` 한 번 → 없는 커밋은 제목의 `Merge pull request #N`, `(#N)` 로 `gh pr view` → 번호 없으면 건너뜀. gh 실패면 커서를 옮기지 않는다.
- PR 마다 `git diff --name-status <M>^1 <M>`, 부모 둘이면 `git log --format= --name-status <M>^1..<M>^2`, spec.md 가 바뀌었으면 `git diff -U0` 와 `git show <M>:<spec>` 으로 `specChange` 를 만들어 `core/feature-link.ts` 에 넘긴다.
- 기록: 항목 생성 전 머지(createdAt, 가장 이른 worker 줄 at, since) 무시. skip 은 `skipped`, hold 는 `held` 로 적고 알림 한 번(`BOARD-LINK-HOLD <id> PR #<N>: <이유>, 무시: orch board ignore <id> <N>`), link 대상은 `pending`.
- 반영: 항목마다 mergedAt 가장 이른 pending 하나를 다시 판정해 `feature-advance ... --auto link:<PR> --if-rev`. 성공 뒤 `linked`. `merged-pr` 에 이미 있으면 `linked` 로 고친다.
- `held` 는 첫 미완료 기능 단계가 기록의 `stage` 와 달라지면 `pending` 으로 돌려 다시 판정한다. 같은 폴더 항목이 둘 이상이면 각 항목에 `held many-items`.
- 출력: `BOARD-FOLLOW <id> PR #<N> link <단계>[ -> <더한 단계>]|held <이유> <판정 단계>/<첫 미완료 기능 단계>|skip` 줄과 끝 줄 `BOARD-FOLLOW-DONE <연결 수>`. 종료 코드 0 성공, 1 실패, 2 사용법.

### 3. 루프와 진입점

- `loop/steps/board.ts`: board-sync 가 0 으로 끝난 뒤에만 `board-follow.ts` 를 자식 프로세스로 부르고(실패는 report 에 남기되 알림은 계속) 그 뒤 `notifyUnmatched`, `notifyAuto`.
- `board/board-edit.ts` 에 `ignore <항목> <PR>` (기록만 `ignored`, 출력 `BOARD-IGNORE <id> PR #<N>`), `lib/commands.ts` 에 `ignore`, `follow` 행.

### 4. `skills/orch/tests/board-follow.spec.ts` 신규

임시 원격과 클론, 가짜 gh(`tests/fixtures/merge-queue-fakes.ts` 의 `writeNodeBin`)로: 첫 틱 커서 설정, 다음 틱 설계 PR 연결과 `[ask] 기능 implementation 1/1` 추가, 계획 만들었다 지운 구현 PR 연결, 같은 PR 두 번 붙이지 않기, 항목 생성 전 머지 무시, 한 틱 한 머지와 머지 순서, 스펙과 설계를 함께 바꾼 PR 의 held 와 한 번 알림, 단계가 바뀐 뒤 다시 판정, ignore 뒤 다시 판정 안 함, worker 브랜치 PR 과 마무리 중 PR 건너뛰기, gh 실패 때 커서 유지, 되돌린 PR 다시 안 붙이기, dry-run 무쓰기, 커밋을 합친 머지의 본문 줄 연결, 스펙보다 먼저 머지된 설계 PR, 항목 둘의 알림 한 번과 후보가 준 뒤 연결, 시간대가 다른 생성 시각. 루프 연결부는 `tests/board-unmatched.spec.ts` 에 board-sync 성공 뒤에만 부르는 사례를 더한다.

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/board-follow.spec.ts skills/orch/tests/board-edit.spec.ts skills/orch/tests/board-unmatched.spec.ts skills/orch/tests/loop-worker-steps.spec.ts skills/orch/tests/board-path-callers.spec.ts skills/orch/tests/docs-contract.spec.ts skills/orch/tests/lib-bundle.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board-follow-state.ts` | 신규 |
| `skills/orch/scripts/board/board-follow.ts` | 신규 |
| `skills/orch/scripts/loop/steps/board.ts` | 수정 |
| `skills/orch/scripts/board/board-edit.ts` | 수정 (ignore) |
| `skills/orch/scripts/lib/commands.ts` | 수정 (follow, ignore 행) |
| `skills/orch/tests/board-follow.spec.ts` | 신규 |
| `skills/orch/tests/board-unmatched.spec.ts` | 수정 (루프 연결부) |
| `skills/orch/scripts/core/feature-link.ts` | 수정 (거절 보류 이유) |
