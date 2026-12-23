# orch 상태 파일을 용도별 폴더로 나눈다

확인: 2026-12-23

## 목표

상태 파일의 폴더 이름만 보고 무엇에 쓰는 파일인지 안다.
옮기는 동안에도, 옮긴 뒤 옛 버전이 돌아도 기록이 사라지거나 두 곳으로 나뉘지 않는다.

## 범위

`.orch/state/` 의 파일을 새 폴더 `.orch/store/` 아래의 용도별 폴더로 옮긴다.

| 폴더 | 담는 것 |
| --- | --- |
| `loop/` | 상주 루프와 코디네이터 터미널의 상태, 이벤트 핸들러의 잠금과 로그 |
| `workers/` | worker 를 띄우고 다시 띄우는 기록 |
| `merge/` | 머지 큐, 머지 전 검사, 마무리, 번호 예약 |
| `notices/` | 이미 알린 것의 표시 |
| `board/` | 승인, 요청, 인계, 이슈처럼 보드 항목에 딸린 기록 |
| `notes/` | 밤사이 기록, 지식 후보, 개선 후보의 처리 진행 |
| `records/` | 지우지 않는 통계의 원본과 보관본 |
| `gh/` | GitHub 조회 캐시와 호출 기록 |

상태 파일의 보존 기간, `.orch/` 바로 아래의 다른 폴더, 저장소가 함께 쓰는 머신 폴더는 바꾸지 않는다.

## 요구사항과 인수 조건

| ID | 요구사항 | 관측할 인수 조건 |
| --- | --- | --- |
| REQ1 | 상태 파일이 용도별 폴더에 있다 | 옮긴 뒤 `.orch/store/` 바로 아래에는 위 표의 폴더만 있다. 모르는 이름의 파일과 폴더, 넘겨받지 못한 옛 알림이 있을 때만 `unknown/` 을 더 만들어 그대로 옮기고 알린다 |
| REQ2 | 옮기면서 기록을 잃지 않는다 | 없앤 파일과 로그 경로를 고친 기록을 빼고 앞뒤의 파일 수와 크기가 같다. `records/` 는 줄 수도, 경로를 고친 기록은 항목 수도 같다. 그 수를 결과로 남긴다. 다르면 옛 위치로 되돌리고 알리며, 명령은 옛 위치로 계속 돈다 |
| REQ3 | 옮기기 전에는 옛 버전과 새 버전이 같은 파일을 쓴다 | 함께 돌려도 기록은 옛 위치에만 쌓이고, 머지 큐와 상주 루프는 저장소마다 하나만 돈다 |
| REQ4 | 옮긴 뒤에는 옛 버전이 두 번째 기록을 만들지 못한다 | 옛 버전의 쓰기와 잠금 잡기는 실패하고, 옛 위치에 새 상태 파일이 생기지 않는다 |
| REQ5 | 옮기는 도중 멈춰도 이어서 끝낸다 | 어느 단계에서 죽여도 다음 orch 명령이 이어서 옮기고 결과가 같다. 옮기는 동안 다른 명령은 기다린다 |
| REQ6 | 되돌릴 수 있다 | 되돌리면 옮긴 뒤에 쌓인 기록까지 옛 위치에 있고 옛 버전이 그대로 읽는다. 기록에 적힌 로그 경로도 실제 파일을 가리킨다. 다시 켜기 전에는 자동으로 옮기지 않는다 |
| REQ7 | 저장소와 맥마다 따로 옮긴다 | 한 저장소가 아직 옮기지 못해도 다른 저장소와 다른 맥은 정상으로 돈다 |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 옮기는 때 | 옛 버전을 쓸 수 있는 세션이 없고 머지 큐와 마무리가 쉴 때 상주 루프가 자동으로 옮긴다. 24시간 넘게 못 옮기면 다시 열어야 할 세션을 하루 한 번 알린다 | 사용자 2026-12-23 | 저장소와 맥이 여럿이라 사람이 부르면 빠뜨리기 쉽고, 며칠 늦어도 된다 |
| DECISION2 | 옮긴 뒤 옛 위치 | 옛 버전이 쓰지 못하게 막는다. 새 폴더는 `.orch/store` 이고, `.orch/state` 자리에는 옮겼다고 적은 파일 하나를 둔다 | 사용자 2026-12-23 | 옛 버전은 폴더가 없으면 새로 만들어 쓴다. 기록을 조용히 잃는 것보다 눈에 보이게 실패하는 편이 안전하다 |
| DECISION3 | 되돌리는 방법 | 되돌리는 명령을 둔다. 다시 켤 때까지 자동으로 옮기지 않는다 | 사용자 2026-12-23 | 사람이 파일을 하나씩 옮기다 잃는 일을 막는다 |
| DECISION4 | 작은 파일 합치기 | 합치지 않고, 쓰는 코드가 없는 파일만 없앤다 | 사용자 2026-12-23 | 합쳐서 줄어드는 파일은 몇 개뿐인데 옛 배치와 새 배치의 형식이 달라진다 |
| DECISION5 | PR 단위와 순서 | PR 둘. 두 위치를 모두 아는 버전을 먼저 내고, 옮기기와 되돌리기, 쓰지 않는 파일 없애기를 나중에 낸다 | 코디네이터 대리 2026-12-23 | 첫 PR 의 버전이 안전하게 되돌아갈 지점이 된다 |

## 도메인 규칙 변경

도메인 규칙 변경 없음: 상태 파일의 자리는 orch 의 데이터 문서가 원본이다.

## 설계로 넘길 것

파일별 새 위치다. 잠금 파일(`<파일>.lock`)과 `.1` 로 돌린 로그는 원래 파일을 따라간다.

- `loop/`: `loop.json`, `loop.lock`, `loop-runs/`, `loop-runs.lock`, `loop.log`, `handover.err`, `takeover.json`, `takeover.lock`, `main-open.json`, `main-open.lock`, `run-rebind.lock`, `movement.json`, `hooks/`, `hooks.jsonl`, `config-reference.json`
- `workers/`: `launched-workers/`, `resume/`, `relaunch-hold/`, `relaunch-lock/`, `work-assignments.json`, `work-assignments.lock`, `continue-stops.json`, `stall-retries.json`, `verify-worktrees/`
- `merge/`: `merge-queue.lock`, `queue-turn/`, `queue-join/`, `auto-merge.json`, `auto-merge/`, `bot-prs.json`, `bot-prs/`, `external-prs.json`, `pr-claims/`, `finish-started/`, `finish-rerun/`, `merged-at/`, `merged-prs.json`, `gate-waits/`, `gate-activity/`, `bot-review-requests/`, `review-requests.json`, `review-outage.json`, `refresh.json`, `hook-update-limit.json`, `verifications/`, `verification-holds.json`, `migration-reservations.json`, `migration-reservations.lock`, `adr-reservations.json`
- `notices/`: `merged-notified.json`, `notify-conflicts.json`, `queue-dropped.json`, `queue-stuck.json`, `board-stale-notified.json`, `test-times-notified.json`, `approval-expired.json`, `finish-missing.json`, `questions-seen.json`, `questions-closed.json`, `notice-digest/`, `done-seen/`, `unanswered/`, `decision-pending/`, `address-notice.json`, `takeover-notice.json`, `wait-important-lost.json`
- `board/`: `approvals.json`, `board-follow.json`, `board-unmatched.json`, `board-checks.json`, `issues.json`, `task-links.json`, `fix-drafts.json`, `followups.json`, `requests/`, `handoffs/`, `relay/`, `distribute.json`
- `notes/`: `night-log.json`, `night-log-hook/`, `knowledge.json`, `knowledge-harvest.json`, `compact/`, `feedback-board-cache.json`, `from-workers-moves.json`, `from-workers-moved`
- `records/`: `launch-history.jsonl`, `routing-log.jsonl`, `routing-log.lock`, `routing-corrections.json`, `routing-closed.json`, `test-times.jsonl`, `test-times-skipped.json`, `remote-runs.jsonl`, `local-checks.jsonl`, `limit-cycles.json`, `limit-stops.jsonl`, `account-switches.jsonl`, `step-launches.jsonl`, `codex-token-factor.json`, `common-rules/`
- `gh/`: 안의 배치를 그대로 옮긴다
- 없앰(휴지통): 쓰는 코드가 없는 `review-fallback/`, `review-fallback.json`, `board-decisions.json`, `wait/`, `no-wait/`, 저장소의 `heavy-slot/`. `heavy-slot/` 은 루프가 아직 읽으므로 읽는 코드도 함께 지운다.
- 없앰(내용을 넘겨받은 뒤 휴지통): `loop-events/`, `loop-events.jsonl`, `step-ready.json`. 어느 Run 의 것인지 몰라 넘겨받지 못한 알림이 남으면 옮기기를 미루지 않고 `unknown/` 으로 보내고 알린다.
- 없앤 파일은 앞뒤 수 비교에서 빼고 목록을 결과에 따로 보인다. 되돌리는 명령은 휴지통의 파일을 되살리지 않는다.
- 옛 버전 세션은 그 맥의 모든 저장소에서 찾는다. 다른 저장소의 세션도 요청과 승인을 이 저장소에 쓸 수 있어서다. 버전을 알 수 없는 세션은 옛 버전으로 본다. 그래서 옛 세션 하나가 그 맥의 옮기기를 모두 미룰 수 있다.
- 세션이 아니라 머지 큐나 실패 때문에 24시간을 넘겨도 이유를 하루 한 번 알린다.
- 상주 루프가 없는 저장소는 옛 배치로 계속 돌고, 루프를 켜면 옮긴다. 새 저장소도 옛 배치로 시작해 같은 조건에서 옮긴다.
- 되돌리는 명령은 머지 큐, 마무리, 상주 루프가 돌고 있으면 거절하고 멈출 것을 알린다.
- `remote-runs.jsonl` 은 `ORCH_DIR` 을 쓰는 저장소에서도 기본 `.orch` 에 쌓인다. 그 폴더도 같은 규칙으로 옮긴다.
- 아직 옮기지 않은 저장소도 있으므로, 새 버전은 저장소마다 지금 배치를 확인하고 한 곳만 쓴다. 두 위치를 함께 읽어 합치지 않는다.
- 상주 루프, 머지 큐, 마무리의 잠금은 옮기는 프로세스가 옛 위치에서 먼저 잡은 뒤 폴더째 옮긴다. 잡지 못하면 다음에 다시 시도한다.
- 명령이 옛 배치를 확인한 직후 옮기기가 시작되면 옛 위치에 쓰지 못한다. 그 명령은 배치를 다시 확인해 새 위치에 쓴다.
- 자동 머지와 봇 PR 기록에 적힌 로그의 절대경로는 옮길 때 새 경로로, 되돌릴 때 옛 경로로 바꾼다.
- 새 버전의 명령도 상태 파일의 절대경로를 다른 프로세스에 넘긴 채 돌 수 있다. worker 를 이어 띄우는 중이면 옮기기와 되돌리기를 미룬다. 설계에서 경로를 넘기는 곳을 모두 찾아 같은 규칙을 적용하거나 새 위치에서 찾게 한다.
- 다른 저장소의 보드를 함께 쓰는 저장소는 보드가 있는 저장소의 배치를 따라 승인 파일을 찾는다.
