# orch 상태 파일의 새 위치와 경로 사용처

[기술 설계](design.md)의 근거다. 2026-12-23 커밋 `402a1f6ba` 의 코드에서 찾았다.
파일 위치의 원본은 `skills/orch/scripts/lib/state-folders.ts` 의 표다. 이 문서는 설계 때의 기록이고, PR 1 을 구현하면서 그 뒤에 생긴 파일과 달라진 처리를 고쳤다.

## 파일별 새 위치

| 폴더 | 파일 |
| --- | --- |
| `loop/` | `loop.json`, `loop.lock`, `loop-runs/`, `loop-runs.lock`, `loop.log`, `handover.err`, `takeover.json`, `takeover.lock`, `main-open.json`, `main-open.lock`, `run-rebind.lock`, `movement.json`, `hooks/`, `hooks.jsonl`, `config-reference.json` |
| `workers/` | `launched-workers/`, `resume/`, `relaunch-hold/`, `relaunch-lock/`, `work-assignments.json`, `work-assignments.lock`, `continue-stops.json`, `stall-retries.json`, `verify-worktrees/`, `dispatch-links.jsonl` |
| `merge/` | `merge-queue.lock`, `queue-turn/`(남은 after-queue 기록 `after-queue.json` 도 여기 있다), `queue-join/`, `auto-merge.json`, `auto-merge/`, `bot-prs.json`, `bot-prs/`, `external-prs.json`, `pr-claims/`, `finish-started/`, `finish-rerun/`, `merged-at/`, `merged-prs.json`, `gate-waits/`, `gate-activity/`, `bot-review-requests/`, `review-requests.json`, `review-outage.json`, `refresh.json`, `hook-update-limit.json`, `verifications/`, `verification-holds.json`, `migration-reservations.json`, `migration-reservations.lock`, `adr-reservations.json` |
| `notices/` | `merged-notified.json`, `notify-conflicts.json`, `queue-dropped.json`, `queue-stuck.json`, `board-stale-notified.json`, `test-times-notified.json`, `approval-expired.json`, `finish-missing.json`, `questions-seen.json`, `questions-closed.json`, `notice-digest/`, `done-seen/`, `unanswered/`, `decision-pending/`, `address-notice.json`, `takeover-notice.json`, `verification-notices.json`, `wait-important-lost.json` |
| `board/` | `approvals.json`, `board-follow.json`, `board-tidy.json`, `board-unmatched.json`, `board-checks.json`, `issues.json`, `task-links.json`, `fix-drafts.json`, `spec-cards.json`, `followups.json`, `requests/`, `handoffs/`, `relay/`, `distribute.json` |
| `notes/` | `night-log.json`, `night-log-hook/`, `board-tidy-hook/`, `knowledge.json`, `knowledge-harvest.json`, `compact/`, `feedback-board-cache.json`, `from-workers-moves.json`, `from-workers-moved` |
| `records/` | `launch-history.jsonl`, `routing-log.jsonl`, `routing-log.lock`, `routing-corrections.json`, `routing-closed.json`, `test-times.jsonl`, `test-times-skipped.json`, `remote-runs.jsonl`, `local-checks.jsonl`, `limit-cycles.json`, `limit-stops.jsonl`, `account-switches.jsonl`, `step-launches.jsonl`, `codex-token-factor.json`, `common-rules/` |
| `gh/` | 안의 배치를 그대로 옮긴다 |

`dispatch-links.jsonl` 은 스펙을 쓸 때 빠졌던 파일이다. worker 를 이어 띄울 때 바뀐 dispatch 를 적으므로 `workers/` 에 둔다.
표의 이름 뒤에 `.` 과 글자가 붙은 파일은 원래 파일을 따라간다. `hooks.jsonl.1`, `approvals.json.lock`, `board-unmatched.json.notify.lock` 이 그 예다.

없애는 파일은 아래와 같다.

| 구분 | 파일 |
| --- | --- |
| 쓰는 코드가 없어 휴지통으로 옮긴다 | `review-fallback/`, `review-fallback.json`, `board-decisions.json`, `wait/`, `no-wait/`, 저장소의 `heavy-slot/` |
| 내용을 넘겨받은 뒤 휴지통으로 옮긴다 | `loop-events/`, `loop-events.jsonl`, `step-ready.json` |

이 맥의 저장소들에는 사용자가 상태 폴더에 둔 설정과 지침의 사본도 있다. `config-before-claude-review.json`, `overlay-before-codex-optional.md` 같은 이름이고 `unknown/` 으로 간다. 2026-12-24 에 다시 대조했을 때 표에 없는 이름은 이런 사본뿐이었다.

## 경로를 만드는 곳

아래 명령으로 찾았다. 결과는 100개 파일의 151줄이다. PR 1 뒤에는 `lib/state-layout.spec.ts` 의 검사가 새 사용처를 막는다.

```bash
git grep -nE '(pathOf|ensure)\("(state|heavy-slot|hooks-state)"|NAMES\.state|NAMES\["hooks-state"\]|orchDir\(repo\), "state|"state", "(gh|loop-runs)"' \
  -- skills extensions scripts ':!*.spec.ts' ':!*/tests/*'
```

이 명령이 못 찾는 꼴이 있는지는 두 가지로 확인했다. `orchDir(` 와 `NAMES` 를 쓰는 줄을 모두 읽었고, `/state/` 와 `stateDir` 이 든 줄을 모두 읽었다. 상태 폴더 경로를 인자로 받는 파일은 표 뒤에 따로 적었다.
`skills/` 로 시작하지 않는 경로는 `skills/orch/` 기준이다.

| 파일 | 줄 | 쓰는 이름 | 새 폴더 |
| --- | --- | --- | --- |
| `hooks/night-log-morning.ts` | 1 | `night-log-hook` | `notes/` |
| `hooks/run-unbound.ts` | 1 | `run-rebind.lock` | `loop/` |
| `scripts/cleanup/legacy-notices.ts` | 1 | `wait`, `no-wait`, `loop-events`, `loop-events.jsonl` | 없앰 |
| `scripts/cleanup/steps/state.ts` | 1 | `launched-workers`, `auto-merge.json`, `auto-merge`, `bot-prs`, `finish-started`, `merged-at`, `verifications`, `relay`, `night-log-hook`, `gh` | `workers/`, `merge/`, `board/`, `notes/`, `gh/` |
| `scripts/doctor/gh-usage.ts` | 1 | `gh` | `gh/` |
| `scripts/lib/advance/followups.ts` | 1 | `hooks`, `followups.json` | `loop/`, `board/` |
| `scripts/lib/advance/movement.ts` | 1 | `movement.json`, `hooks` | `loop/` |
| `scripts/lib/advance/step-checks.ts` | 1 | `board-checks.json` | `board/` |
| `scripts/lib/advance/step-launches.ts` | 2 | `step-launches.jsonl` | `records/` |
| `scripts/lib/advance/step-ready.ts` | 1 | `step-ready.json` | 없앰 |
| `scripts/lib/board-queries/board-merge-queue.ts` | 1 | `loop.log`, `queue-turn`, `auto-merge.json` | `loop/`, `merge/` |
| `scripts/lib/board-queries/board-worker-marks.ts` | 1 | `movement.json` | `loop/` |
| `scripts/lib/board/approvals.ts` | 2 | `approvals.json` | `board/` |
| `scripts/lib/board/board-follow-state.ts` | 1 | `board-follow.json` | `board/` |
| `scripts/lib/board/board-stale.ts` | 1 | `board-stale-notified.json` | `notices/` |
| `scripts/lib/board/board-unmatched.ts` | 1 | `hooks`, `board-unmatched.json` | `loop/`, `board/` |
| `scripts/lib/board/dispatch-links.ts` | 2 | `dispatch-links.jsonl` | `workers/` |
| `scripts/lib/board/fix-hold.ts` | 1 | `fix-drafts.json` | `board/` |
| `scripts/lib/board/issues.ts` | 1 | `issues.json` | `board/` |
| `scripts/lib/board/task-links.ts` | 1 | `task-links.json` | `board/` |
| `scripts/lib/cleanup/legacy-handoff.ts` | 3 | `from-workers-moves.json`, `from-workers-moved` | `notes/` |
| `scripts/lib/cleanup/verify-records.ts` | 2 | `verify-worktrees` | `workers/` |
| `scripts/lib/config-reference-stamp.ts` | 2 | `config-reference.json` | `loop/` |
| `scripts/lib/coordinator/decisions.ts` | 1 | `decision-pending` | `notices/` |
| `scripts/lib/coordinator/events.ts` | 2 | `hooks`, `hooks.jsonl`, `decision-pending`, `gh` | `loop/`, `notices/`, `gh/` |
| `scripts/lib/coordinator/loop.ts` | 5 | `loop.json`, `loop.lock`, `loop-runs`, `loop-runs.lock` | `loop/` |
| `scripts/lib/coordinator/main-guard-context.ts` | 1 | `launched-workers` | `workers/` |
| `scripts/lib/coordinator/main-guard.ts` | 1 | `launched-workers` | `workers/` |
| `scripts/lib/coordinator/notice-digest.ts` | 2 | `notice-digest` | `notices/` |
| `scripts/lib/coordinator/open-main.ts` | 3 | `main-open.json`, `main-open.lock` | `loop/` |
| `scripts/lib/coordinator/requests.ts` | 1 | `hooks`, `requests` | `loop/`, `board/` |
| `scripts/lib/distribution/address-notice.ts` | 2 | `address-notice.json` | `notices/` |
| `scripts/lib/distribution/distribute.ts` | 2 | `distribute.json` | `board/` |
| `scripts/lib/distribution/handoff-records.ts` | 1 | `handoffs` | `board/` |
| `scripts/lib/distribution/relay-records.ts` | 1 | `relay` | `board/` |
| `scripts/lib/github/gh-budget.ts` | 1 | `gh` | `gh/` |
| `scripts/lib/launch/launch-history.ts` | 3 | `launch-history.jsonl` | `records/` |
| `scripts/lib/launch/launched.ts` | 4 | `launched-workers` | `workers/` |
| `scripts/lib/launch/relaunch-hold.ts` | 4 | `relaunch-hold`, `relaunch-lock` | `workers/` |
| `scripts/lib/launch/work-assignment.ts` | 2 | `work-assignments.json`, `work-assignments.lock` | `workers/` |
| `scripts/lib/pr/conflicts.ts` | 1 | `notify-conflicts.json` | `notices/` |
| `scripts/lib/pr/feature-evidence.ts` | 1 | `launched-workers` | `workers/` |
| `scripts/lib/pr/pr-lookup.ts` | 2 | `merged-prs.json` | `merge/` |
| `scripts/lib/pr/reservations.ts` | 1 | `migration-reservations.json`, `migration-reservations.lock`, `adr-reservations.json` | `merge/` |
| `scripts/lib/queue/finish-claim.ts` | 1 | `finish-rerun` | `merge/` |
| `scripts/lib/queue/finish-marks.ts` | 3 | `finish-started`, `merged-at` | `merge/` |
| `scripts/lib/queue/gate-activity.ts` | 1 | `gate-activity` | `merge/` |
| `scripts/lib/queue/hook-update-limit.ts` | 1 | `hook-update-limit.json` | `merge/` |
| `scripts/lib/queue/pr-claim.ts` | 1 | `pr-claims` | `merge/` |
| `scripts/lib/queue/queue-turn.ts` | 1 | `queue-turn` | `merge/` |
| `scripts/lib/queue/refresh.ts` | 1 | `refresh.json` | `merge/` |
| `scripts/lib/records/feedback-loop.ts` | 2 | `feedback-board-cache.json` | `notes/` |
| `scripts/lib/records/knowledge-due.ts` | 1 | `knowledge.json` | `notes/` |
| `scripts/lib/records/knowledge-harvest.ts` | 2 | `knowledge-harvest.json`, `compact` | `notes/` |
| `scripts/lib/records/knowledge-state.ts` | 1 | `knowledge.json` | `notes/` |
| `scripts/lib/records/night-log.ts` | 1 | `night-log.json` | `notes/` |
| `scripts/lib/records/test-times.ts` | 3 | `test-times-notified.json`, `test-times.jsonl`, `test-times-skipped.json` | `notices/`, `records/` |
| `scripts/lib/review/review-outage.ts` | 1 | `review-outage.json` | `merge/` |
| `scripts/lib/review/review-request.ts` | 1 | `bot-review-requests` | `merge/` |
| `scripts/lib/spec/spec-card-raise.ts` | 1 | `spec-cards.json` | `board/` |
| `scripts/lib/terminal-rebind.ts` | 1 | `loop-runs` | `loop/` |
| `scripts/lib/usage/account-switches.ts` | 2 | `account-switches.jsonl` | `records/` |
| `scripts/lib/usage/closed-prs.ts` | 2 | `routing-closed.json` | `records/` |
| `scripts/lib/usage/codex-token-factor.ts` | 2 | `codex-token-factor.json` | `records/` |
| `scripts/lib/usage/dashboard-data.ts` | 1 | `local-checks.jsonl`, `limit-stops.jsonl` | `records/` |
| `scripts/lib/usage/limit-cycles.ts` | 2 | `limit-cycles.json` | `records/` |
| `scripts/lib/usage/routing-log.ts` | 4 | `routing-log.jsonl`, `routing-log.lock`, `routing-corrections.json` | `records/` |
| `scripts/lib/verification/caller.ts` | 1 | `loop-runs` | `loop/` |
| `scripts/lib/verification/holds.ts` | 1 | `verification-holds.json` | `merge/` |
| `scripts/lib/verification/store.ts` | 2 | `verifications` | `merge/` |
| `scripts/lib/worker/continue-worker.ts` | 2 | `continue-stops.json` | `workers/` |
| `scripts/lib/worker/lost-workers.ts` | 1 | `wait-important-lost.json` | `notices/` |
| `scripts/lib/worker/stall-retry.ts` | 1 | `stall-retries.json` | `workers/` |
| `scripts/loop/completion-watch.ts` | 2 | `launched-workers`, `done-seen` | `workers/`, `notices/` |
| `scripts/loop/lifecycle.ts` | 2 | `loop.log`, `takeover.lock` | `loop/` |
| `scripts/loop/self-update.ts` | 1 | `handover.err` | `loop/` |
| `scripts/loop/steps/auto-merge.ts` | 2 | `auto-merge.json`, `auto-merge` | `merge/` |
| `scripts/loop/steps/bot-prs.ts` | 2 | `bot-prs.json`, `bot-prs` | `merge/` |
| `scripts/loop/steps/cleanup.ts` | 2 | `approval-expired.json`, `finish-missing.json` | `notices/` |
| `scripts/loop/steps/external-prs.ts` | 1 | `external-prs.json` | `merge/` |
| `scripts/loop/steps/heavy-slot.ts` | 1 | `heavy-slot` | 없앰 |
| `scripts/loop/steps/merged.ts` | 1 | `merged-notified.json` | `notices/` |
| `scripts/loop/steps/movement.ts` | 1 | `movement.json` | `loop/` |
| `scripts/loop/steps/questions.ts` | 2 | `questions-seen.json`, `questions-closed.json` | `notices/` |
| `scripts/loop/steps/queue-turns.ts` | 2 | `queue-turn`, `queue-dropped.json`, `queue-stuck.json` | `merge/`, `notices/` |
| `scripts/loop/steps/review-request.ts` | 1 | `review-requests.json` | `merge/` |
| `scripts/loop/steps/stalls.ts` | 1 | `limit-stops.jsonl` | `records/` |
| `scripts/loop/steps/unanswered.ts` | 1 | `unanswered` | `notices/` |
| `scripts/loop/takeover.ts` | 2 | `takeover.json`, `takeover-notice.json` | `loop/`, `notices/` |
| `scripts/queue/gate.ts` | 1 | `gate-waits` | `merge/` |
| `scripts/queue/merge-with-finish.ts` | 2 | `queue-join` | `merge/` |
| `scripts/queue/queue-stop.ts` | 1 | `merge-queue.lock` | `merge/` |
| `scripts/queue/steps/setup.ts` | 1 | `hooks`, `merge-queue.lock` | `loop/`, `merge/` |
| `scripts/routing/routing-report.ts` | 1 | `routing-log.jsonl` | `records/` |
| `scripts/routing/routing-tasks.ts` | 1 | `routing-log.jsonl` | `records/` |
| `scripts/session/remaining.ts` | 1 | `auto-merge.json` | `merge/` |
| `scripts/session/report.ts` | 1 | `hooks`, `merged-at` | `loop/`, `merge/` |
| `scripts/slot/heavy-slot.ts` | 1 | `local-checks.jsonl`, `heavy-slot` | `records/`, 없앰 |
| `scripts/slot/remote-run.ts` | 1 | `remote-runs.jsonl` | `records/` |
| `scripts/spec/common-migrate.ts` | 1 | `common-rules` | `records/` |
| `scripts/worker/resume-worker.ts` | 1 | `resume` | `workers/` |

### 상태 폴더 경로를 인자로 받는 곳

위 명령에 걸리지 않는다. PR 1 이 인자를 없애고 이름마다 구간에서 경로를 받게 바꾼다.

| 파일 | 넘기는 쪽 | 쓰는 이름 |
| --- | --- | --- |
| `scripts/cleanup/steps/finished-state.ts` | `scripts/cleanup/steps/state.ts` | `bot-review-requests`, `gate-waits`, `loop-runs`, `resume`, `compact`, `pr-claims`, `requests/closing`, `relaunch-hold`, `notice-digest`, `done-seen`, `unanswered`, `decision-pending`, 빈 폴더 정리의 `queue-turn`, `queue-join`, `loop-events`, `hooks` |
| `scripts/queue/steps/join.ts` | `scripts/queue/merge-with-finish.ts` | `queue-join` |
| `scripts/lib/board-queries/board-merge-queue.ts` 의 `readView` | 같은 파일 | `queue-turn`, `auto-merge.json` |

### 경로를 프로세스 안에 기억하는 곳

| 자리 | 기억하는 것 | 바꾸는 방법 |
| --- | --- | --- |
| `scripts/loop/lifecycle.ts` | 시작할 때 정한 `loop.log` 와 `loop.lock` 의 경로 | 쓸 때마다 다시 구한다 |
| `scripts/lib/github/gh-budget.ts` | `gh/` 의 경로 | 기억을 없앤다 |
| `scripts/lib/board-queries/board-approval-view.ts`(보드 창이 부른다) | 승인 파일의 경로 | 있던 파일이 없어지면 바로 다시 묻는다. 처음부터 없으면 열두 번 읽을 때 한 번 묻는다 |

### 구간보다 오래 쥐는 잠금

| 잠금 | 옮기기와의 관계 |
| --- | --- |
| `loop.lock`, `loop-runs.lock`, `takeover.lock`, `merge-queue.lock` | 옮기는 쪽이 먼저 잡는다 |
| `pr-claims/` 의 큐와 마무리 실행권, `hooks/<이벤트>.lock`, `resume/<dispatch>/lock` | 진행 기록을 만든 뒤 다시 보고, 살아 있으면 물러난다 |
| `relaunch-lock/`, `main-open.lock`, `run-rebind.lock`, `requests/closing/`, `board-unmatched.json.notify.lock`, `board-tidy.json.lock` | 위와 같다 |
| `gh/lock` | 물러나지 않는다. 쥔 채 옮겨지고, 쥔 쪽이 풀 때 경로를 다시 구한다 |
| `requests/seq.json.lock`, `requests/R<번호>.json.lock`, `night-log.json.lock`, `fix-drafts.json.lock`, `followups.json.lock` | 위와 같다. 쥔 동안 Orca 나 GitHub 를 부른다 |
| `handoffs/.lock` | 물러나지 않는다. `flock` 으로 쥐어 파일을 옮겨도 풀리지 않는다 |

구현하면서 구간 안에 네트워크 호출이 남는 잠금을 찾으면 이 표에 더한다.
놓을 때 구간을 열지 못한 잠금은 프로세스가 기억했다가 다음 구간을 열 때 먼저 놓는다(`StateFile` 의 `release`). 그대로 두면 살아 있는 pid 가 잠금에 남아 아무도 회수하지 못한다. 구간 안에서 Orca 를 부르는 예외는 하나다. 이어 띄우기(`worker/resume-worker.ts`)가 앞 실행이 남긴 낡은 잠금을 회수할 때 터미널 목록을 읽는다. 그 조회가 5초를 넘으면 옮기는 쪽이 물러난다. 쥔 채 옮겨지는 잠금은 `lib/fs.ts` 의 `withLongStateLock` 이나 `lib/owner-lock.ts` 로 쥔다.

### 문자열로 직접 만드는 곳

| 자리 | 만드는 방법 | PR 1 에서 바꾸는 방법 |
| --- | --- | --- |
| `scripts/lib/github/gh-budget.ts` | `orchDir` 뒤에 `state/gh` 를 붙이고 프로세스 안에 기억한다 | 구간을 쓰고 기억을 없앤다 |
| `scripts/doctor/gh-usage.ts` | `state/gh/logs` 를 붙인다 | 구간을 쓴다 |
| `scripts/lib/terminal-rebind.ts` | git 을 띄우지 않고 주 checkout 을 직접 찾아 `state/loop-runs` 를 붙인다 | 루트만 직접 찾고 배치 판단은 구간에 맡긴다 |
| `scripts/lib/coordinator/events.ts`, `scripts/lib/records/knowledge-harvest.ts`, `scripts/lib/worker/continue-worker.ts`, `scripts/lib/worker/stall-retry.ts` | `NAMES` 의 값을 루트에 붙인다 | 루트를 받는 구간을 쓴다 |
| `scripts/slot/remote-run.ts` | `ORCH_DIR` 을 보지 않고 기본 `.orch` 를 쓴다 | 기본 루트로 구간을 연다 |
| `scripts/slot/heavy-slot.ts` | 상태 폴더가 있을 때만 기록한다 | 배치 판단이 있음과 없음을 함께 알린다 |
| `scripts/loop/steps/movement.ts` | 다른 저장소의 `refresh.json` 을 읽는다 | 그 저장소의 루트로 구간을 연다 |
| `scripts/lib/board/approvals.ts` | 보드가 있는 저장소의 `approvals.json` 을 쓴다 | 그 저장소의 루트로 구간을 연다 |

### orch 코드 밖에서 읽는 곳

| 자리 | 쓰는 방법 | 바꾸는 방법 |
| --- | --- | --- |
| `scripts/lib/board-queries/board-approvals.ts` | 승인 파일의 경로를 한 줄로 낸다. 보드 창(`extensions/work-board/hooks/register.js`)이 그 경로를 받아 세션 동안 기억한다 | 기억한 경로에 파일이 없으면 창이 경로를 다시 묻는다. 그대로 두면 옮긴 뒤 승인 대기가 없는 것처럼 보인다 |
| `extensions/work-board/bin/worker-marks.ts`, `extensions/work-board/bin/github.ts` | orch 의 조회 함수를 import 한다 | 함수 안에서 바뀌므로 그대로 둔다 |
| `templates/model-compare-record.md` | 셸에서 `$(orch paths root)/state/<파일>` 을 읽는다 | PR 2 가 `$(orch paths state/<파일>)` 로 바꾼다. 옮기기 전까지는 지금 꼴도 맞다 |
| `scripts/lib/help/loop.ts`, `scripts/lib/help/queue.ts`, `templates/hook.ts` | 도움말과 주석에 `.orch/state/` 를 적는다 | 위 명령으로 바꿔 적는다. `templates/hook.ts` 는 PR 2 가 고친다 |
| `docs/data-schema.md`, `extensions/work-board/references/behavior.md` | `state/<파일>` 로 적는다 | PR 1 이 이름과 폴더의 표를 가리키는 줄을 더하고, PR 2 가 `docs/data-schema.md` 의 위치를 고친다. `behavior.md` 의 위치는 보드 확장을 고치는 PR 이 맡는다 |
| 저장소의 `.orch/hooks/` 핸들러 | 이 맥의 저장소에는 상태 파일을 직접 읽는 핸들러가 없다 | 필요하면 `orch paths state/<파일>` 을 쓴다 |

## 다른 프로세스에 경로를 넘기는 곳

| 넘기는 것 | 받는 쪽 | 옮기기와 겹치지 않는 이유 |
| --- | --- | --- |
| `resume/<dispatch>/` 와 `launch.sh` 경로 | 새 터미널의 실행기와 셸 | 요청을 쓰는 명령이 `resume/<dispatch>/lock` 을 쥔다. 그 pid 가 살아 있으면 미룬다 |
| `ORCH_QUEUE_JOIN_DIR` 의 `queue-join/<pid>/` | 머지 큐 | 경로를 넘기는 `merge-with-finish` 가 큐 실행권을 쥔다. 실행권이 살아 있으면 미룬다. `merge-queue.lock` 은 자식이 나중에 잡아 이것만으로는 모자란다 |
| `auto-merge/`, `bot-prs/` 의 로그 파일 | `merge-with-finish` 의 표준 출력 | 위와 같다. 실행권을 잡기 전과 놓은 뒤는 그 명령의 프로세스가 도는지로 확인한다 |
| 자동 머지와 봇 PR 기록 안의 로그 경로 | 다음 틱의 루프 | 옮길 때 경로를 고친다 |
| `ORCH_MAIN_GUARD_RECEIPT` 의 `launched-workers/not-main/` 파일 | 우회를 물려받는 자식 명령 | PR 1 이 절대경로 옆에 파일 이름을 더해 넘긴다. 새 버전은 이름으로 구간에서 찾고, 이름 칸이 없으면 절대경로의 마지막 이름을 쓴다. 옛 버전은 절대경로를 그대로 쓴다 |
| 이벤트 핸들러의 `hooks/<이벤트>.lock` | 핸들러를 부른 명령 자신 | 잠금을 쥔 pid 가 살아 있으면 미룬다 |
| `handover.err` | 넘겨받는 새 루프의 표준 오류 | 옮기기는 넘겨주기가 없을 때만 한다 |
| 공통 지시서의 정리 표시에 적은 `common-rules/` 원본의 경로 | 그 지시서를 읽는 사람과 다음 정리 | 옮긴 뒤 그 경로는 열리지 않는다. `orch paths state/common-rules` 로 찾는다 |
| Orca 메시지의 `log=<경로>` | 코디네이터 | 앞 메시지의 경로는 옮긴 뒤 열리지 않는다. `orch paths state/<옛 이름>` 으로 찾는다 |

## 다른 작업과 겹칠 파일

PR 1 을 먼저 머지하거나, 먼저 머지된 쪽에 맞춰 PR 1 이 바꾼다.

| 대기 중인 작업 | 겹치는 파일 |
| --- | --- |
| Bash 훅 묶기 | `skills/orch/hooks/` 의 `hooks.json`, `codex-hooks.json`, `bash-gate.ts`, 상태를 쓰는 훅 세 개. 버전 표시도 묶은 훅 안에서 부른다 |
| 검증 기록 | `lib/verification/store.ts`, `lib/verification/holds.ts`, `lib/cleanup/verify-records.ts`, `cleanup/steps/state.ts` |
| 머지 조건 | `queue/gate.ts`, `queue/steps/`, `lib/queue/`, `loop/steps/auto-merge.ts` |
| 피드백 자동 정리 | `lib/records/feedback-loop.ts`, `cleanup/steps/state.ts` |

경로는 `skills/orch/scripts/` 기준이다.

## 실측

2026-12-23 에 이 저장소의 상태 폴더를 임시 폴더로 복사해 쟀다. 옮기기는 설계의 순서를 따른 시제품이고 제품 코드가 아니다.

| 확인한 것 | 결과 |
| --- | --- |
| 지금의 경로 계산(`pathOf`) | 중앙값 28us |
| 배치 판단만 더할 때 | 중앙값 4us |
| 사용 표시를 만들고 지우는 구간 하나 | 중앙값 158-172us, 95번째 백분위 409-509us |
| 파일 308개를 옮기는 시간 | 18.5ms |
| 옮기기 77개 지점과 되돌리기 85개 지점에서 각각 끊고 다시 부르기 | 모두 끊지 않은 결과와 파일 내용이 같다 |
| 프로세스 8개가 쓰는 동안 옮기기와 되돌리기 303번 | 추가한 12,000줄이 모두 남았고 읽고 고쳐 쓴 횟수도 같다. 한 번 쓰는 데 가장 오래 걸린 시간은 236ms |
| 표지 파일이 있는 폴더에서 0.654.0 의 함수 부르기 | 폴더 만들기, 마무리 실행권, 머지 큐 잠금, Run 등록, 파일 잠금이 모두 실패했다. 새 상태 파일은 생기지 않았다 |
| 수정한 지 13일 지난 `store` 폴더에서 0.654.0 의 `orch cleanup handoff` 미리보기 | `store` 를 휴지통 후보로 골랐다. `.orch/.keep` 에 이름을 적으면 고르지 않았다 |
| 표지 파일이 있는 폴더에서 0.654.0 의 읽기 | 승인 목록은 `ENOTDIR` 로 실패하고, 후속 작업 목록과 루프 상태는 오류 없이 빈 결과를 낸다 |

시제품은 잠금 잡기, 수 비교, 로그 경로 고치기, 휴지통, 숨은 `state` 폴더의 처리를 확인하지 않았다. 구현 PR 의 테스트가 확인한다.
