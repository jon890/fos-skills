# Phase 01. 미반영 사건 조회와 압축 훅의 사건 절

**Execution profile**: standard

## 목표

보드에 반영되지 않은 머지, worker 보고, 배포 사건을 한 함수로 모아 압축 훅과 `orch board events` 가 함께 보인다.

**범위 외**: `board-follow.json` 연결 기록 읽기, `auto-undone` 칸, 확인(`checks`)이 붙은 단계 빼기. PR 2 와 PR 3 이 맡는다. 이 PR 에서 두 칸은 아직 없으므로 읽지 않는다.

## 컨텍스트

**요구사항**: REQ1, REQ2, REQ3, REQ4

**근거 문서**: `docs/features/board-follow/spec.md`, `docs/features/board-follow/design.md`

- 단계 목록은 `modules/work-board/item.ts` 의 `stepSource` 와 `extensions/work-board/hooks/register.js` 의 `parseStep` 으로 직접 계산한다. 훅이 `board.ts steps` 자식을 항목마다 띄우지 않게 하려는 것이다.
- PR 번호가 적힌 단계는 `core/board.ts` 의 `prSteps`, 사건 꼬리표는 `event-tags.js` 의 `parseEventTag`, 배포 단계는 `stageTag`, 마일스톤 단계는 `core/milestones.ts` 의 `prStages` 를 쓴다.
- board-sync 와 같이 뺀다. 다른 저장소 worker 줄(`boardOwnership` 의 `foreignWorktrees`), `feature-repo` 가 이 저장소가 아닌 항목, 보드를 나눠 쓸 때 `ownItems` 밖 항목, 요청 항목(`deliveryRequestItems`)과 마무리 pid(`queue/finish-<PR>.pid`)가 살아 있는 PR 이다.
- worker 보고는 부르는 쪽(훅, `board/board-events.ts`)이 `completionMessages(run)` 을 넘기고, lib 은 `successReports` 로 outcome succeeded 만 읽는다. lib 이 loop 를 import 하지 않게 하려는 것이다. 메일을 읽지 못하면 보고 사건만 뺀다. 머지 상태는 `gh pr list --state merged --limit 100 --json number,mergedAt,mergeCommit` 한 번(gh 공유 캐시)과 목록에 없는 번호의 `gh pr view` 다.
- 배포는 `lib/followups.ts` 의 `followupsFile` 과 `core/followups.ts` 의 `parseFollowups`(깨진 파일을 옮기는 `loadFollowups` 는 쓰지 않는다), `deployedNow` 와 `lib/milestones.ts` 의 `boardSettings(repo).deploy` 를 쓴다.

## 의도 메모

- 판정 로직(`collectEvents`)은 입출력을 인자로 받는 함수로 두고, 실제 조회를 묶는 `unreflectedEvents(repo, { run, deadline })` 가 부른다. 테스트가 가짜 입력으로 사건 셋을 바로 만든다.
- 시간 예산은 `deadline`(시각)으로 받고, 외부 조회 앞마다 넘었으면 던진다. 훅은 따로 띄운 자식(`--collect-events`)을 4초로 끊는다.
- 고칠 명령: 머지와 PR 없는 보고, 배포 단계는 `orch board step <id> <번호> done`, 끝나지 않은 배포 뒤 할 일은 `orch followup done <PR>`, 작업 중으로 남은 worker 줄은 `orch loop status` 다. worker 줄을 끝내는 orch 명령이 없고 루프가 살아 있으면 다음 틱이 끝낸다.
- `hooks.md` 는 orch 이벤트 핸들러 문서라 압축 훅 설명을 두지 않는다. 시간 예산은 훅 머리 주석이, 사건 절의 뜻은 `board.md` 가 갖는다.

## 작업 항목

### 1. `skills/orch/scripts/lib/board-events.ts` 신규

`BoardEvent = { item, kind: 'merge'|'report'|'deploy', pr?, dispatch?, at, text, fix }`, `collectEvents(items, deps)`, `unreflectedEvents(repo, { run, deadline })`, `eventLines(events, limit)` 를 둔다.
- 머지: doing, wait 항목의 열린 단계 가운데 진행 표시와 꼬리표가 없는 줄의 PR 번호(board-sync 의 갱신 필요 알림과 같다), 사건 꼬리표(`pr`, `merge`), 마일스톤 `pr`/`merge` 단계, worker 줄 `feature-steps` 가 가리키는 PR 이 머지됐고 `merged-pr` 에 없다.
- worker 보고: 성공한 `worker_done` 의 dispatch 줄이 `working` 이거나, PR 없는 줄(`feature-report: pending` 또는 `보고 받기(worker_done)` 단계)의 단계가 열렸다. PR 있는 줄의 열린 단계는 세지 않는다.
- 배포: 배포를 확인한 배포 뒤 할 일의 보드 단계(`배포 뒤 확인 (PR N)` 줄이나 `followup-N` 항목)가 열렸거나, 열린 `[deploy]` 단계(꼬리표 `deploy` 포함)의 PR 머지 커밋이 배포 성공이다.
- 최근 순 정렬, 넘치면 `N개 더, \`orch board events\``.

### 2. `skills/orch/hooks/compact-board-context.ts` 수정

`--collect-events` 모드와 두 번째 자식을 더하고 두 자식을 함께 기다린다. 사건 자식이 4초 안에 0 으로 끝나 출력이 있을 때만 맨 앞에 붙인다. 기존 자식만 있으면 지금과 같다.

### 3. 새 `skills/orch/scripts/board/board-events.ts`, `skills/orch/scripts/lib/commands.ts` 수정

`orch board events [--json]` 를 더한다. 문맥은 repo, run 이다. board-edit 에 `--run` 을 더하면 다른 보드 동사에도 Run 문맥이 필요해져 따로 둔다. 사건이 없으면 `BOARD-EVENTS-NONE`.

### 4. 문서와 변경 조각

`skills/orch/references/board.md` 에 압축 뒤 사건 절을 더하고 `skills/orch/changes/board-events.minor.md` 를 더한다.

### 5. 테스트

`skills/orch/tests/lib-board-events.spec.ts`(신규), `compact-board-context.spec.ts`, `lib-commands.spec.ts`.

## 인수 검증 계획

| 요구사항 | 준비 조건 | 실행 절차 | 기대 결과 | 실행 환경 | 실행 담당 | 선행 조건 | 시점 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| REQ1 | 머지된 PR 의 단계가 열린 항목, 반영을 마친 항목, done 항목이 든 보드 | 가짜 gh, 가짜 orca CLI 로 압축 훅을 돌린다(`compact-board-context.spec.ts`) | 사건 절이 다른 절보다 먼저 나오고 반영을 마친 사건과 done 항목은 없다 | 임시 저장소와 가짜 CLI | worker | 없음 | PR 전 |
| REQ2 | 머지, worker 보고, 배포 누락을 하나씩 만든 보드와 걸리지 않는 짝 | `lib-board-events.spec.ts` 의 사건별 표본 | 세 줄이 보이고 각 줄에 항목 id, 사건, 고칠 명령이 있다. 머지 전 PR 있는 보고, 배포 전 PR 은 없다 | 가짜 입력 | worker | 없음 | PR 전 |
| REQ3 | 보이는 줄 수보다 많은 누락 | 같은 spec 의 정렬 사례 | 최근 사건부터 보이고 끝 줄이 `N개 더, \`orch board events\`` 다 | 가짜 입력 | worker | 없음 | PR 전 |
| REQ4 | 멈추는 가짜 gh | 훅을 돌리고 보드 파일 내용을 비교 | 기존 절은 보이고 사건 절은 없으며 보드 파일이 같다 | 임시 저장소와 가짜 CLI | worker | 없음 | PR 전 |
| REQ1, REQ2 | 이 저장소의 지금 보드 | `orch board events` 를 실제로 돈다 | 오류 없이 사건 줄이나 `BOARD-EVENTS-NONE` | 주 checkout | worker | 없음 | PR 전 |
| REQ4 | 이 저장소의 지금 보드와 Run | 사건 스크립트를 Run 과 함께 실제로 돌려 걸린 시간을 잰다 | 4초 예산 안에 끝난다 | 주 checkout | worker | 없음 | PR 전 |

## 검증

```bash
node scripts/run-tests.ts skills/orch/tests/lib-board-events.spec.ts skills/orch/tests/compact-board-context.spec.ts skills/orch/tests/lib-commands.spec.ts
node scripts/run-tests.ts --tsc-only
```

## 변경 파일

| 파일 | 변경 |
|---|---|
| `skills/orch/scripts/lib/board-events.ts` | 신규 |
| `skills/orch/hooks/compact-board-context.ts` | 수정 |
| `skills/orch/scripts/board/board-events.ts` | 신규 |
| `skills/orch/scripts/lib/commands.ts` | 수정 |
| `skills/orch/references/board.md` | 수정 |
| `docs/features/board-follow/design.md` | 수정 (hooks.md 행, gh 조회 칸, events 진입점) |
| `skills/orch/changes/board-events.minor.md` | 신규 |
| `skills/orch/tests/lib-board-events.spec.ts` | 신규 |
| `skills/orch/tests/compact-board-context.spec.ts` | 수정 |
| `skills/orch/tests/lib-commands.spec.ts` | 수정 |
