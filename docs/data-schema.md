# 저장 모델

이 저장소는 데이터베이스를 쓰지 않는다. 이 문서는 orch 가 저장소와 주고받는 파일 계약을 모은다.
`.orch/` 폴더 구조는 `orch paths --help` 가, 설정 키는 `orch config show --all` 이, 명령의 동작은 `orch` 의 도움말이 설명한다.
이벤트 핸들러와 실행 환경을 이렇게 정한 이유는 [ADR-009](adr/009-orch-event-handlers.md)와 [ADR-025](adr/025-script-runtime-typescript.md)에 있다.

## 관리 원칙

저장 파일의 형식은 그 파일을 쓰는 코드 옆의 `<이름>.schema.ts` 하나가 정의한다. 이 문서는 어떤 파일이 있고 어디서 정의하는지 찾는 목차만 맡는다.

- **문서에 필드를 적지 않는다.** 필드의 뜻은 타입의 필드 옆 주석에, 지우는 때는 `STORED.cleanup` 에 적는다.
- **새 형식은 이 순서로 추가한다.**
  1. 파일을 쓰는 코드 옆에 `<이름>.schema.ts` 를 만들고 세 가지를 내보낸다. `STORED`(경로, 담는 것 한 문장, 지우는 때), 저장되는 모양 그대로의 타입, 읽은 값을 그 타입으로 바꾸는 함수다.
  2. 읽고 쓰는 코드는 타입과 함수를 이 파일에서 import 한다. orch 상태 파일이면 이름을 `skills/orch/scripts/lib/state-folders.ts` 의 `STATE_FOLDERS` 에 더한다.
  3. `node scripts/docs/render-schema-index.ts` 로 아래 목차를 다시 만들어 함께 커밋한다.
- **`STORED` 의 경로는 목차에만 쓰고, 여는 자리는 `skills/orch/scripts/lib/state-layout.ts` 가 정한다.** 파일을 여는 코드는 `STORED` 를 import 하지 않고 `stateFile` 을 쓴다.
- **schema 파일은 파일을 읽거나 쓰지 않고 `zod` 를 import 하지 않는다.** 의존 설치가 실패한 머신에서도 상태를 읽는 명령이 돌아야 한다.
- **아래 절의 옛 표에 있는 형식을 고칠 때는 그 형식을 schema 파일로 옮긴다.** 표의 행을 지우고, `scripts/repo-checks/stored-schemas-backlog.json` 에 있으면 그 줄도 지운다. 이 목록에는 새 이름을 더하지 않고, 폴더의 줄을 모두 지워도 폴더 이름과 대괄호 줄은 남긴다. 형식이 여럿인 폴더를 일부만 옮기면 폴더 줄을 남은 파일의 줄(`<폴더>/<파일>`)로 바꾼다.

`scripts/repo-checks/stored-schemas.spec.ts` 가 목차와 빠진 형식을 검사한다.

## 저장 파일 목차

`store/` 로 시작하는 경로는 orch 루트의 상태 파일이다. 폴더마다 절을 나눈다. 옛 배치의 자리는 [orch 루트에 더하는 파일](#orch-루트에-더하는-파일)의 설명을 따른다.
아직 옮기지 않은 형식은 아래 절의 표와 그 파일을 쓰는 코드의 머리 주석에 있다.

<!-- stored-schemas:start node scripts/docs/render-schema-index.ts 가 만든다. 직접 고치지 않는다 -->

### `loop/` 상주 루프와 코디네이터 터미널

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/loop/config-reference.json` | 설정 참고 파일의 생성기가 파일을 쓰지 않고 끝난 번들을 적어 명령마다 생성기를 다시 띄우지 않게 한다. | [`config-reference.schema.ts`](../skills/orch/scripts/lib/config-reference.schema.ts) |
| `store/loop/handover.err` | 번들이 바뀌어 새 루프에 넘겨줄 때 새 루프가 시작하며 낸 stderr 를 받는다. | [`handover-err.schema.ts`](../skills/orch/scripts/loop/handover-err.schema.ts) |
| `store/loop/hooks.jsonl` | 이벤트 핸들러의 실행 결과를 한 줄씩 적는다. | [`hooks-log.schema.ts`](../skills/orch/scripts/lib/coordinator/hooks-log.schema.ts) |
| `store/loop/hooks/<이벤트>.lock` | 같은 이벤트의 핸들러가 한 번에 하나만 돌게 하는 잠금이다. | [`hooks-lock.schema.ts`](../skills/orch/scripts/lib/coordinator/hooks-lock.schema.ts) |
| `store/loop/loop-runs/<Run>.json` | 상주 루프에 등록된 Run 하나를 적는다. | [`loop-runs.schema.ts`](../skills/orch/scripts/core/loop-runs.schema.ts) |
| `store/loop/loop.json` | 저장소의 상주 루프 하나가 맡은 Run, 살아 있는 표시, 마지막 틱의 결과를 적는다. | [`loop.schema.ts`](../skills/orch/scripts/core/loop.schema.ts) |
| `store/loop/loop.log` | 상주 루프의 출력을 모두 적는다. | [`loop-log.schema.ts`](../skills/orch/scripts/loop/steps/loop-log.schema.ts) |
| `store/loop/main-open.json` | 승인받아 열고 아직 메인이 되지 않은 터미널을 적는다. | [`main-open.schema.ts`](../skills/orch/scripts/lib/coordinator/main-open.schema.ts) |
| `store/loop/movement.json` | 상주 루프의 움직임 확인이 worker 화면이 마지막으로 바뀐 시각과 이미 알린 멈춤을 적는다. | [`movement.schema.ts`](../skills/orch/scripts/core/movement.schema.ts) |
| `store/loop/takeover.json` | 메인을 넘겨받을 때 아직 옮기지 못한 worker 가 있는 Run 을 적어 `--take-over` 로 다시 옮기게 한다. | [`takeover.schema.ts`](../skills/orch/scripts/loop/takeover.schema.ts) |

### `workers/` worker 띄우기와 이어 띄우기

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/workers/continue-stops.json` | `orch worker continue` 가 보고 없이 턴을 끝낸 worker 에게 이어 하라고 보낸 횟수를 브랜치와 단계마다 적는다. | [`continue-stops.schema.ts`](../skills/orch/scripts/lib/worker/continue-stops.schema.ts) |
| `store/workers/dispatch-links.jsonl` | worker 를 이어 띄우거나 다른 Run 으로 옮겨 dispatch 가 바뀐 기록을 한 줄에 하나씩 적는다. | [`dispatch-links.schema.ts`](../skills/orch/scripts/lib/board/dispatch-links.schema.ts) |
| `store/workers/launched-workers/<dispatch>.json` | 코디네이터가 띄운 worker 의 터미널, 워크트리, 지시서, 실행 설정을 dispatch 마다 적는다. | [`launched-workers.schema.ts`](../skills/orch/scripts/lib/launch/launched-workers.schema.ts) |
| `store/workers/launched-workers/not-main/<UUID>.json` | 메인이 아닌 Run 이 `--not-main` 으로 쓰기 명령을 부른 기록이며 그 명령이 띄운 자식도 이 기록으로 통과한다. | [`not-main.schema.ts`](../skills/orch/scripts/lib/coordinator/not-main.schema.ts) |
| `store/workers/relaunch-hold/<옛 dispatch>.json` | `orch worker relaunch` 가 다시 띄우는 동안 정리가 그 워크트리를 지우지 않게 하는 표시다. | [`relaunch-hold.schema.ts`](../skills/orch/scripts/lib/launch/relaunch-hold.schema.ts) |
| `store/workers/relaunch-lock/<dispatch>.lock` | dispatch 하나에 `orch worker relaunch` 나 후속 지시를 보내는 실행이 하나만 돌게 하는 잠금이다. | [`relaunch-lock.schema.ts`](../skills/orch/scripts/lib/launch/relaunch-lock.schema.ts) |
| `store/workers/resume/<dispatch>/lock` | 끝난 dispatch 의 세션을 다시 여는 일을 한 번에 하나만 하게 하는 잠금이며 이어 띄우기와 후속 지시가 함께 쓴다. | [`resume-lock.schema.ts`](../skills/orch/scripts/lib/launch/resume-lock.schema.ts) |
| `store/workers/resume/<옛 dispatch>/found.json` | 이어 띄우기의 실행기가 새 터미널에서 찾은 세션이나 찾지 못한 이유를 코디네이터에게 알린다. | [`resume-found.schema.ts`](../skills/orch/scripts/lib/launch/resume-found.schema.ts) |
| `store/workers/resume/<옛 dispatch>/go` | 코디네이터가 옛 dispatch 정리를 마친 뒤 실행기에 보내는 출발 신호다. | [`resume-go.schema.ts`](../skills/orch/scripts/lib/launch/resume-go.schema.ts) |
| `store/workers/resume/<옛 dispatch>/launch.sh` | 이어 열 에이전트의 실행 줄이며 새 터미널의 셸이 읽어 그 에이전트가 된다. | [`resume-launch.schema.ts`](../skills/orch/scripts/lib/launch/resume-launch.schema.ts) |
| `store/workers/resume/<옛 dispatch>/request.json` | `orch worker resume` 이 새 터미널의 실행기에 넘기는 요청이며 이어 열 worker 와 실행 설정을 담는다. | [`resume-request.schema.ts`](../skills/orch/scripts/lib/launch/resume-request.schema.ts) |
| `store/workers/resume/launch-fail-<대기 id>/output.log` | 대기 목록에서 띄우다 실패한 실행의 전체 출력이며 실패 알림의 끝에 이 경로를 적는다. | [`launch-fail.schema.ts`](../skills/orch/scripts/loop/steps/launch-fail.schema.ts) |
| `store/workers/stall-retries.json` | `state=error` 로 멈춘 worker 에게 상주 루프가 '계속 진행해' 를 보낸 횟수를 dispatch 마다 적는다. | [`stall-retries.schema.ts`](../skills/orch/scripts/lib/worker/stall-retries.schema.ts) |
| `store/workers/verify-worktrees/<이름>.json` | 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리를 누가 언제 어느 커밋으로 만들었는지 적는다. | [`verify-worktrees.schema.ts`](../skills/orch/scripts/lib/cleanup/verify-worktrees.schema.ts) |
| `store/workers/work-assignments.json` | 저장소 안의 작업마다 최초 배정과 당시 크기, 그 작업을 맡은 Orca Task 와 dispatch 를 배열로 보존한다. | [`work-assignments.schema.ts`](../skills/orch/scripts/lib/launch/work-assignments.schema.ts) |

### `merge/` 머지 큐와 PR 추적

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/merge/adr-reservations.json` | 브랜치마다 예약한 ADR 번호를 적어 두 worker 가 같은 번호로 문서를 만들지 않게 한다. | [`adr-reservations.schema.ts`](../skills/orch/scripts/lib/pr/adr-reservations.schema.ts) |
| `store/merge/auto-merge.json` | 상주 루프의 자동 머지가 PR 마다 준비를 본 시각, 이미 걸거나 알린 것, 지금 도는 큐와 그 큐에 넘긴 PR 을 적는다. | [`auto-merge.schema.ts`](../skills/orch/scripts/loop/steps/auto-merge.schema.ts) |
| `store/merge/auto-merge/<YYYYMMDDTHHMMSSZ>.log` | 자동 머지 단계가 띄운 `merge-with-finish` 의 출력이다. | [`auto-merge-log.schema.ts`](../skills/orch/scripts/loop/steps/auto-merge-log.schema.ts) |
| `store/merge/bot-prs.json` | 상주 루프가 머지 큐에 넣은 봇 PR 과 그 큐의 결과를 적어 같은 HEAD 를 다시 넣거나 두 번 알리지 않게 한다. | [`bot-prs.schema.ts`](../skills/orch/scripts/loop/steps/bot-prs.schema.ts) |
| `store/merge/bot-prs/<YYYYMMDDTHHMMSSZ>.log` | 봇 PR 단계가 띄운 `merge-with-finish` 의 출력이다. | [`bot-prs-log.schema.ts`](../skills/orch/scripts/loop/steps/bot-prs-log.schema.ts) |
| `store/merge/bot-review-requests/<키>` | PR 마다 봇 리뷰를 마지막으로 요청한 HEAD 를 적어 댓글 조회가 늦어도 같은 HEAD 에 두 번 요청하지 않게 한다. | [`bot-review-requests.schema.ts`](../skills/orch/scripts/lib/review/bot-review-requests.schema.ts) |
| `store/merge/external-prs.json` | 감시하는 외부 기여자의 PR 마다 마지막으로 알린 커밋과 답글을 적어 새 커밋과 새 답글만 알리게 한다. | [`external-prs.schema.ts`](../skills/orch/scripts/loop/steps/external-prs.schema.ts) |
| `store/merge/finish-rerun/<PR>` | 도는 머지 뒤 마무리에게 끝날 때 한 번 더 돌라고 청하는 빈 표지다. | [`finish-rerun.schema.ts`](../skills/orch/scripts/lib/queue/finish-rerun.schema.ts) |
| `store/merge/finish-started/<PR>` | 그 PR 의 머지 뒤 마무리가 돈 적이 있다는 표시다. | [`finish-started.schema.ts`](../skills/orch/scripts/lib/queue/finish-started.schema.ts) |
| `store/merge/gate-activity/<pid>.json` | 머지 전 검사(`orch queue gate --wait`)가 지금 CI 나 리뷰를 기다리는 터미널을 적어 보드가 그 worker 를 작업 중이 아니라 대기로 보이게 한다. | [`gate-activity.schema.ts`](../skills/orch/scripts/lib/queue/gate-activity.schema.ts) |
| `store/merge/gate-waits/<키>.json` | 머지 전 검사(`orch queue gate --wait`)가 한 번의 대기 한도에서 멈췄을 때 그때까지 기다린 시간을 적어, 다시 부른 검사가 같은 HEAD 의 대기를 이어 가게 한다. | [`gate-waits.schema.ts`](../skills/orch/scripts/queue/steps/gate-waits.schema.ts) |
| `store/merge/hook-update-limit.json` | before-merge 핸들러의 base 합치기 요청이 한도를 넘어 머지 큐가 보류한 PR 을 적어, 상주 루프가 같은 HEAD 를 다시 걸거나 최신화하지 않게 한다. | [`hook-update-limit.schema.ts`](../skills/orch/scripts/lib/queue/hook-update-limit.schema.ts) |
| `store/merge/merged-at/<PR>` | 머지 뒤 마무리가 그 PR 의 머지를 처음 확인한 시각이다. | [`merged-at.schema.ts`](../skills/orch/scripts/lib/queue/merged-at.schema.ts) |
| `store/merge/merged-prs.json` | 로컬 브랜치마다 머지가 확인된 PR 을 적어 끝 커밋이 그대로인 브랜치를 GitHub 에 다시 조회하지 않게 한다. | [`merged-prs.schema.ts`](../skills/orch/scripts/lib/pr/merged-prs.schema.ts) |
| `store/merge/migration-reservations.json` | 브랜치마다 예약한 마이그레이션 번호를 적어 두 worker 가 같은 번호로 파일을 만들지 않게 한다. | [`migration-reservations.schema.ts`](../skills/orch/scripts/lib/pr/migration-reservations.schema.ts) |
| `store/merge/pr-claims/<종류>-<PR>/owner` | PR 하나의 머지 큐 실행이나 마무리를 지금 맡은 프로세스를 적어 둘이 함께 맡지 않게 한다. | [`pr-claims.schema.ts`](../skills/orch/scripts/lib/queue/pr-claims.schema.ts) |
| `store/merge/queue-join/<merge-with-finish pid>/<PR>.json` | 도는 머지 큐에 넘긴 PR 하나와 그 큐가 적은 결과다. | [`queue-join.schema.ts`](../skills/orch/scripts/queue/steps/queue-join.schema.ts) |
| `store/merge/queue-join/<merge-with-finish pid>/queue.json` | 머지 큐가 제 프로세스와 설정을 소개하는 파일이며, 뒤에 직접 건 큐가 PR 을 넘겨도 되는지 이것으로 정한다. | [`queue-join-host.schema.ts`](../skills/orch/scripts/queue/steps/queue-join-host.schema.ts) |
| `store/merge/queue-join/<merge-with-finish pid>/reply.json` | 이 큐가 다른 도는 큐에 넘긴 PR 의 결과다. | [`queue-join-reply.schema.ts`](../skills/orch/scripts/queue/steps/queue-join-reply.schema.ts) |
| `store/merge/queue-turn/<pid>.json` | 머지 큐 프로세스 하나의 남은 PR, 지금 차례와 단계, 이번 실행에서 뺀 PR 을 적는다. | [`queue-turn.schema.ts`](../skills/orch/scripts/lib/queue/queue-turn.schema.ts) |
| `store/merge/queue-turn/after-queue.json` | 머지했거나 머지를 요청했지만 after-queue 가 끝나지 않은 PR 을 적어, 큐가 멈추거나 죽어도 다음 큐가 이어 하게 한다. | [`after-queue.schema.ts`](../skills/orch/scripts/queue/steps/after-queue.schema.ts) |
| `store/merge/refresh.json` | 상주 루프가 뒤처진 PR 마다 마지막으로 건 최신화를 적어 같은 base 에 두 번 걸지 않고, 아직 CI 가 도는 최신화의 수를 세게 한다. | [`refresh.schema.ts`](../skills/orch/scripts/core/refresh.schema.ts) |
| `store/merge/review-outage.json` | 리뷰 계정의 사용 한도로 리뷰가 실패한 것을 이미 알린 기록이며, 같은 장애로 다른 PR 이 또 실패해도 다시 알리지 않게 한다. | [`review-outage.schema.ts`](../skills/orch/scripts/lib/review/review-outage.schema.ts) |
| `store/merge/review-requests.json` | 상주 루프가 내 열린 PR 마다 봇 리뷰를 언제 확인했고 언제 다시 확인할지 적는다. | [`review-requests.schema.ts`](../skills/orch/scripts/loop/steps/review-requests.schema.ts) |

### `notices/` 이미 알린 것의 표시

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/notices/address-notice.json` | 코디네이터 터미널이 바뀐 것을 어느 상대 인스턴스에 알렸는지 적어 같은 터미널을 두 번 알리지 않게 한다. | [`address-notice.schema.ts`](../skills/orch/scripts/lib/distribution/address-notice.schema.ts) |
| `store/notices/approval-expired.json` | 상주 루프가 `APPROVAL-EXPIRED` 알림을 이미 보낸 승인 카드를 적어 같은 카드를 두 번 알리지 않게 한다. | [`approval-expired.schema.ts`](../skills/orch/scripts/loop/steps/approval-expired.schema.ts) |
| `store/notices/board-stale-notified.json` | 보드 동기화가 `갱신 필요` 로 이미 알린 단계를 적어 같은 항목, 단계, PR, 글을 동기화마다 다시 알리지 않게 한다. | [`board-stale-notified.schema.ts`](../skills/orch/scripts/lib/board/board-stale-notified.schema.ts) |
| `store/notices/decision-pending/<Run>.json` | 사용자 결정 가운데 코디네이터에게 이미 알린 것과 실패한 알림을 다시 낼 시각을 Run 마다 적는다. | [`decision-pending.schema.ts`](../skills/orch/scripts/lib/coordinator/decision-pending.schema.ts) |
| `store/notices/done-seen/<Run>.json` | 상주 루프가 Run 마다 이미 처리한 완료 보고와, 그 보고로 알리거나 worker 에게 되돌린 dispatch 를 적는다. | [`done-seen.schema.ts`](../skills/orch/scripts/loop/done-seen.schema.ts) |
| `store/notices/finish-missing.json` | 머지 뒤 마무리가 빠졌다고 `FINISH-MISSING` 으로 이미 알린 PR 을 적어 같은 PR 을 두 번 알리지 않게 한다. | [`finish-missing.schema.ts`](../skills/orch/scripts/loop/steps/finish-missing.schema.ts) |
| `store/notices/merged-notified.json` | 열린 PR 목록에서 사라진 내 PR 마다 worker 에게 머지를 알린 결과를 적어 같은 PR 을 다시 보지 않게 한다. | [`merged-notified.schema.ts`](../skills/orch/scripts/loop/steps/merged-notified.schema.ts) |
| `store/notices/notice-digest/<Run>.json` | 바로 보내지 않는 루프 알림을 Run 마다 모아 두었다가 주기마다 `DIGEST` 하나로 보내는 대기 목록이다. | [`notice-digest.schema.ts`](../skills/orch/scripts/lib/coordinator/notice-digest.schema.ts) |
| `store/notices/notice-digest/<Run>.network.json` | GitHub 조회가 연결 장애로 실패하고 있는 호스트를 적어 `NETWORK-DOWN` 과 `NETWORK-UP` 을 장애마다 한 번만 알리게 한다. | [`network-outages.schema.ts`](../skills/orch/scripts/lib/coordinator/network-outages.schema.ts) |
| `store/notices/notify-conflicts.json` | base 와 충돌한다고 이미 알린 PR 을 HEAD 와 충돌 파일마다 적어 같은 충돌을 두 번 알리지 않게 한다. | [`notify-conflicts.schema.ts`](../skills/orch/scripts/lib/pr/notify-conflicts.schema.ts) |
| `store/notices/orphans.json` | 주인 없이 남은 워크트리와 브랜치마다 판정과, 처음 본 시각, 알린 시각, 지울 예정 시각을 적는다. | [`orphans.schema.ts`](../skills/orch/scripts/lib/cleanup/orphans.schema.ts) |
| `store/notices/questions-closed.json` | dispatch 가 끝나 답할 곳이 없는 질문을 판정 근거와 함께 적어 다시 알리지 않게 한다. | [`questions-closed.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-closed.schema.ts) |
| `store/notices/questions-seen.json` | worker 의 질문을 코디네이터에게 마지막으로 알린 시각을 적어, 답이 없을 때만 정한 간격으로 다시 알리게 한다. | [`questions-seen.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-seen.schema.ts) |
| `store/notices/queue-dropped.json` | 머지 큐가 뺀 PR 가운데 루프 로그에 옮기고 `QUEUE-DROPPED` 로 알린 것을 적어 같은 이유를 두 번 알리지 않게 한다. | [`queue-dropped.schema.ts`](../skills/orch/scripts/loop/steps/queue-dropped.schema.ts) |
| `store/notices/queue-stuck.json` | 상주 루프가 `QUEUE-STUCK` 으로 이미 알린 멈춘 머지 큐를 적어 같은 멈춤을 두 번 알리지 않게 한다. | [`queue-stuck.schema.ts`](../skills/orch/scripts/loop/steps/queue-stuck.schema.ts) |
| `store/notices/stuck-prs.json` | 상주 루프가 `STUCK-PRS` 로 이미 알린 멈춘 PR 을 적어 루프가 다시 떠도 같은 PR 을 같은 이유로 다시 알리지 않게 한다. | [`stuck-prs.schema.ts`](../skills/orch/scripts/core/stuck-prs.schema.ts) |
| `store/notices/takeover-notice.json` | 메인을 넘겨받은 뒤 옛 Run 에 남은 worker 를 `OLD-RUN-WORKER` 로 마지막으로 알린 내용의 지문을 적어 같은 목록을 두 번 알리지 않게 한다. | [`takeover-notice.schema.ts`](../skills/orch/scripts/loop/takeover-notice.schema.ts) |
| `store/notices/test-times-notified.json` | 테스트 시간 기록이 CI 를 마지막으로 조회한 시각과 알림을 보낸 시각, 아직 보내지 못한 알림을 적는다. | [`test-times-notified.schema.ts`](../skills/orch/scripts/lib/records/test-times-notified.schema.ts) |
| `store/notices/unanswered/<Run>.json` | 오래 답하지 않은 기술 질문의 묶음을 Run 마다 적어 묶음이 바뀔 때만 `UNANSWERED` 를 알리게 한다. | [`unanswered.schema.ts`](../skills/orch/scripts/loop/steps/unanswered.schema.ts) |
| `store/notices/wait-important-lost.json` | 끊긴 worker 의 dispatch 가운데 이미 알렸거나 알리지 않기로 한 것을 적어 `WORKER-LOST` 를 두 번 보내지 않게 한다. | [`wait-important-lost.schema.ts`](../skills/orch/scripts/lib/worker/wait-important-lost.schema.ts) |

### `board/` 보드, 요청, 인계

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/board/approvals.json` | 사용자의 승인을 기다리는 카드와 끝난 카드의 이력을 적는다. | [`approvals.schema.ts`](../skills/orch/scripts/core/approvals.schema.ts) |
| `store/board/board-checks.json` | 보드 단계에 붙인 배포 뒤 확인마다 배포를 본 시각과 마지막 실행 결과, 알림과 통과 여부를 적는다. | [`board-checks.schema.ts`](../skills/orch/scripts/lib/advance/board-checks.schema.ts) |
| `store/board/board-follow.json` | 다른 세션이 머지한 PR 을 보드 항목에 연결할지 판정한 결과를 항목과 PR 마다 적는다. | [`board-follow.schema.ts`](../skills/orch/scripts/lib/board/board-follow.schema.ts) |
| `store/board/board-tidy.json` | 아침 보드 정리가 합치고 닫은 항목의 전후 사본과 사용자에게 보인 묶음 제안을 적는다. | [`board-tidy.schema.ts`](../skills/orch/scripts/lib/board/board-tidy.schema.ts) |
| `store/board/board-unmatched.json` | 머지됐지만 보드 단계에 맞추지 못한 PR 을 항목마다 적고 알린 시각을 남긴다. | [`board-unmatched.schema.ts`](../skills/orch/scripts/lib/board/board-unmatched.schema.ts) |
| `store/board/distribute.json` | 상주 루프의 분배 단계가 저장소마다 기억하는 마지막으로 알린 설정 문제와 맞춘 넘김 장부를 적는다. | [`distribute.schema.ts`](../skills/orch/scripts/lib/distribution/distribute.schema.ts) |
| `store/board/fix-drafts.json` | `orch worker send --fix-pr` 가 수정이 끝날 때까지 Draft 로 바꿔 둔 PR 을 적는다. | [`fix-drafts.schema.ts`](../skills/orch/scripts/lib/board/fix-drafts.schema.ts) |
| `store/board/followups.json` | 옛 마무리가 옮긴 기능 PR 의 배포 뒤 할 일과 배포 확인, 알림, 끝남을 적는다. | [`followups.schema.ts`](../skills/orch/scripts/core/followups.schema.ts) |
| `store/board/handoffs/<인계 번호>.json` | 맥 사이에 보내거나 받은 인계 하나의 상태와 상대, 브랜치, 다시 보내기와 가져오기 시각을 적는다. | [`handoff.schema.ts`](../skills/orch/scripts/lib/distribution/handoff.schema.ts) |
| `store/board/handoffs/noticed.json` | 거절했지만 읽은 것으로 적지 않은 인계, 질문 전달, 주소 변경 메시지 가운데 이미 알린 것의 id 를 적는다. | [`handoff-noticed.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-noticed.schema.ts) |
| `store/board/handoffs/seen.json` | `orch board handoff --sync` 가 처리를 끝낸 인계 메시지와 질문 전달 메시지의 id 를 적는다. | [`handoff-seen.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-seen.schema.ts) |
| `store/board/issues.json` | 보드 항목과 GitHub 이슈의 연결, 이슈를 닫은 기록, 이슈 기능을 켜기 전부터 있던 항목을 적는다. | [`issues.schema.ts`](../skills/orch/scripts/lib/board/issues.schema.ts) |
| `store/board/relay/<질문 번호>.json` | 원격 인스턴스와 맥 사이에 전하는 질문 하나의 본문, 답, 송신 시각을 적는다. | [`relay.schema.ts`](../skills/orch/scripts/lib/distribution/relay.schema.ts) |
| `store/board/relay/notice.json` | 상주 루프가 답하지 않은 질문을 마지막으로 알린 주 Run 을 적는다. | [`relay-notice.schema.ts`](../skills/orch/scripts/lib/distribution/relay-notice.schema.ts) |
| `store/board/requests/R<n>.json` | 이 저장소가 다른 메인에게서 받은 요청 하나의 상태, 답 이력, 범위, 결과를 적는다. | [`request.schema.ts`](../skills/orch/scripts/lib/coordinator/request.schema.ts) |
| `store/board/requests/closed.json` | 정기 정리가 옮긴 끝난 요청의 기록을 보관한다. | [`request-closed.schema.ts`](../skills/orch/scripts/lib/coordinator/request-closed.schema.ts) |
| `store/board/requests/closing/R<n>/` | 요청 하나를 끝내는 중인 프로세스가 쥔 실행권이다. | [`request-closing.schema.ts`](../skills/orch/scripts/lib/coordinator/request-closing.schema.ts) |
| `store/board/requests/seq.json` | 다음에 받을 요청의 번호를 적는다. | [`request-seq.schema.ts`](../skills/orch/scripts/lib/coordinator/request-seq.schema.ts) |
| `store/board/spec-cards.json` | 스펙 승인 카드 훅이 올린 카드마다 올린 때의 스펙 내용과 경로를 적는다. | [`spec-cards.schema.ts`](../skills/orch/scripts/lib/spec/spec-cards.schema.ts) |
| `store/board/task-links.json` | 업무 번호만 있는 보드 항목의 업무 주소를 채우지 못한 기록과 마지막으로 알린 설정 오류를 적는다. | [`task-links.schema.ts`](../skills/orch/scripts/lib/board/task-links.schema.ts) |

### `notes/` 밤사이 기록과 지식 후보

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/notes/board-tidy-hook/<세션 id>` | 아침 안내 훅이 그 세션의 사용자 입력에 보드 정리 안내를 넣었다는 빈 표지로, 수정 시각의 날짜로 하루 한 번을 판정한다. | [`board-tidy-hook.schema.ts`](../skills/orch/scripts/lib/records/board-tidy-hook.schema.ts) |
| `store/notes/compact/<세션 id>.json` | 압축 직전 훅이 남긴 압축 전 대화 기록의 위치와 크기를 적어 압축 직후 지식 점검 안내에 보인다. | [`compact-mark.schema.ts`](../skills/orch/scripts/lib/records/compact-mark.schema.ts) |
| `store/notes/feedback-board-cache.json` | 마지막 `orch feedback collect` 결과 가운데 보낼 알림을 적어 보드의 `f` 개수가 GitHub 조회 없이 센다. | [`feedback-board-cache.schema.ts`](../skills/orch/scripts/lib/records/feedback-board-cache.schema.ts) |
| `store/notes/from-workers-moved` | 옛 `handoff/` 를 한 번 옮겼다는 빈 표지로, 있는데 옛 폴더가 다시 생기면 정리가 경고한다. | [`from-workers-moved.schema.ts`](../skills/orch/scripts/lib/cleanup/from-workers-moved.schema.ts) |
| `store/notes/from-workers-moves.json` | 옛 `handoff/` 에서 옮긴 파일마다 옛 경로와 새 경로를 적어, 옛 경로를 받은 명령이 새 경로를 알린다. | [`from-workers-moves.schema.ts`](../skills/orch/scripts/lib/cleanup/from-workers-moves.schema.ts) |
| `store/notes/knowledge-harvest.json` | `from-workers/knowledge/` 의 지식 파일마다 후보로 옮겼는지와 옮긴 후보 id 를 적는다. | [`knowledge-harvest.schema.ts`](../skills/orch/scripts/lib/records/knowledge-harvest.schema.ts) |
| `store/notes/knowledge.json` | 지식 묶음마다 담은 후보, 승인, 전송과 회신이 어디까지 진행됐는지 적는다. | [`knowledge-state.schema.ts`](../skills/orch/scripts/lib/records/knowledge-state.schema.ts) |
| `store/notes/night-log-hook/<세션 id>` | 아침 안내 훅이 그 세션에 안내를 넣었다는 빈 표지로, 수정 시각의 날짜로 하루 한 번을 판정한다. | [`night-log-hook.schema.ts`](../skills/orch/scripts/lib/records/night-log-hook.schema.ts) |
| `store/notes/night-log.json` | 밤사이 기록의 아침 처리가 어디까지 됐는지와 알린 날짜를 적어, 끊겨도 같은 요약과 질문을 이어 쓴다. | [`night-log.schema.ts`](../skills/orch/scripts/lib/records/night-log.schema.ts) |

### `records/` 지우지 않는 이력과 통계

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/records/account-switches.jsonl` | 이어 띄우기(`orch worker resume`)로 계정이 바뀐 때를 한 줄씩 덧붙인다. | [`account-switches.schema.ts`](../skills/orch/scripts/lib/usage/account-switches.schema.ts) |
| `store/records/codex-token-factor.json` | 옛 Codex 실측 기록의 토큰을 나눌 홈 중복 수를 적는다. | [`codex-token-factor.schema.ts`](../skills/orch/scripts/lib/usage/codex-token-factor.schema.ts) |
| `store/records/common-rules/<시각>-spec-common.md` | `orch spec common-migrate --apply` 가 옮기기 전에 보관한 옛 공통 지시서의 원본이다. | [`common-rules.schema.ts`](../skills/orch/scripts/spec/common-rules.schema.ts) |
| `store/records/launch-history.jsonl` | worker 를 띄울 때마다 한 줄씩 덧붙여 모델을 고른 근거와 실측 기록이 읽는다. | [`launch-history.schema.ts`](../skills/orch/scripts/lib/launch/launch-history.schema.ts) |
| `store/records/limit-cycles.json` | 계정의 한도 판독 값을 초기화 주기마다 최댓값으로 쌓는다. | [`limit-cycles.schema.ts`](../skills/orch/scripts/lib/usage/limit-cycles.schema.ts) |
| `store/records/limit-stops.jsonl` | 상주 루프가 사용 한도 알림(`WORKER-LIMITED`)을 낸 dispatch 를 한 줄씩 덧붙인다. | [`limit-stops.schema.ts`](../skills/orch/scripts/loop/steps/limit-stops.schema.ts) |
| `store/records/local-checks.jsonl` | 무거운 검사 대기열(`orch slot heavy`)이 이 머신에서 돌린 실행을 한 줄씩 덧붙인다. | [`local-checks.schema.ts`](../skills/orch/scripts/slot/local-checks.schema.ts) |
| `store/records/orphan-history.jsonl` | 주인 없는 워크트리와 브랜치 가운데 지운 것과, 지울 예정이었다가 주인이 생기거나 내용이 바뀐 것을 한 줄씩 덧붙인다. | [`orphan-history.schema.ts`](../skills/orch/scripts/lib/cleanup/orphan-history.schema.ts) |
| `store/records/remote-runs.jsonl` | 무거운 검사를 원격 호스트로 보낸 시도를 한 줄씩 덧붙인다. | [`remote-runs.schema.ts`](../skills/orch/scripts/slot/remote-runs.schema.ts) |
| `store/records/routing-closed.json` | 처리 기록 훑기가 실행과 브랜치마다 읽은 닫힌 PR 목록을 기억한다. | [`routing-closed.schema.ts`](../skills/orch/scripts/lib/usage/routing-closed.schema.ts) |
| `store/records/routing-corrections.json` | 한 번 읽은 후속 PR 의 수정이나 되돌림 커밋 글을 PR 번호마다 적어 다시 읽지 않게 한다. | [`routing-corrections.schema.ts`](../skills/orch/scripts/lib/usage/routing-corrections.schema.ts) |
| `store/records/routing-log.jsonl` | worker 가 만든 PR 이 머지되거나 닫힐 때 실행, 리뷰, 토큰, 대기 시간의 실측을 한 줄씩 적는다. | [`routing-log.schema.ts`](../skills/orch/scripts/lib/usage/routing-log.schema.ts) |
| `store/records/step-launches.jsonl` | 자동 진행(`[auto]`) 단계로 띄운 worker 를 한 줄씩 덧붙여 같은 단계를 한 번만 띄우게 한다. | [`step-launches.schema.ts`](../skills/orch/scripts/lib/advance/step-launches.schema.ts) |
| `store/records/test-times-skipped.json` | 끊긴 실행이라 테스트 시간을 기록하지 않고 건너뛴 CI 실행을 적어 다시 내려받지 않게 한다. | [`test-times-skipped.schema.ts`](../skills/orch/scripts/lib/records/test-times-skipped.schema.ts) |
| `store/records/test-times.jsonl` | CI 와 로컬의 전체 테스트 실행 한 번에 걸린 시간을 한 줄씩 적는다. | [`test-times.schema.ts`](../skills/orch/scripts/core/test-times.schema.ts) |

### `gh/` GitHub 조회 캐시와 호출 기록

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/gh/cache/<키>.json` | orch 가 감싼 gh 읽기 조회의 응답과 만료 시각을 적어 같은 조회를 다시 부르지 않게 한다. | [`gh-cache.schema.ts`](../skills/orch/scripts/lib/github/gh-cache.schema.ts) |
| `store/gh/cache/scope-<범위>` | gh 응답 캐시의 범위마다 쓰기가 있을 때 바뀌는 UUID 를 적어, 쓰기 전에 받은 응답을 돌려주지 않게 한다. | [`gh-cache-scope.schema.ts`](../skills/orch/scripts/lib/github/gh-cache-scope.schema.ts) |
| `store/gh/generation` | 저장소의 gh 응답 캐시를 모두 무효로 할 때 바뀌는 UUID 를 적어, 그 전에 받은 응답을 돌려주지 않게 한다. | [`gh-generation.schema.ts`](../skills/orch/scripts/lib/github/gh-generation.schema.ts) |
| `store/gh/logs/<UTC 날짜>.jsonl` | orch 가 감싼 gh 호출마다 명령, 걸린 시간, 캐시 적중, 부른 단계를 한 줄씩 적는다. | [`gh-log.schema.ts`](../skills/orch/scripts/lib/github/gh-log.schema.ts) |
| `store/gh/rate-limit.json` | 이 저장소의 호출이 받은 GitHub API 한도 초과를 계정, 호스트, 자원마다 적어 풀릴 때까지 gh 를 부르지 않게 한다. | [`gh-rate-limit.schema.ts`](../skills/orch/scripts/lib/github/gh-rate-limit.schema.ts) |

### `~/.cache/orch/` 머신 폴더

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `~/.cache/orch/capacity/last.json` | 3초 안에 다시 부른 쪽이 재지 않고 쓰는 직전 맥 상태 판단이다. | [`capacity-last.schema.ts`](../skills/orch/scripts/lib/machine/capacity-last.schema.ts) |
| `~/.cache/orch/capacity/lock` | 맥 상태 판단의 파일을 한 프로세스만 고치게 하는 잠금이다. | [`capacity-lock.schema.ts`](../skills/orch/scripts/lib/machine/capacity-lock.schema.ts) |
| `~/.cache/orch/capacity/log-pruned` | 맥 상태 판단 기록 `log.jsonl` 을 마지막으로 정리한 시각이다. | [`capacity-log-pruned.schema.ts`](../skills/orch/scripts/lib/machine/capacity-log-pruned.schema.ts) |
| `~/.cache/orch/capacity/log.jsonl` | 맥 상태를 판단할 때마다 CPU 여유, 메모리 free, 1분 load, 상태를 한 줄씩 남긴 기록이다. | [`capacity-log.schema.ts`](../skills/orch/scripts/lib/machine/capacity-log.schema.ts) |
| `~/.cache/orch/capacity/samples.json` | 맥 상태를 판단할 때 CPU 여유를 세는 최근 3분의 CPU 누적 시간 표본이다. | [`capacity-samples.schema.ts`](../skills/orch/scripts/lib/machine/capacity-samples.schema.ts) |
| `~/.cache/orch/capacity/state.json` | 이 맥이 새 검사를 받을 수 있는지(열림과 닫힘) 마지막으로 판단한 상태다. | [`capacity-state.schema.ts`](../skills/orch/scripts/lib/machine/capacity-state.schema.ts) |
| `~/.cache/orch/github/budget-headers.json` | 실제 조회의 응답 헤더로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 5분 동안 나눠 쓰게 한다. | [`gh-budget-headers.schema.ts`](../skills/orch/scripts/lib/github/gh-budget-headers.schema.ts) |
| `~/.cache/orch/github/budget.json` | `gh api rate_limit` 로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 1분 동안 나눠 쓰게 한다. | [`gh-budget.schema.ts`](../skills/orch/scripts/lib/github/gh-budget.schema.ts) |
| `~/.cache/orch/github/rate-limit.json` | GitHub API 한도 초과를 적어, 풀릴 때까지 이 머신의 모든 저장소에서 같은 인증 주체, 호스트, 자원의 gh 호출을 건너뛰게 한다. | [`gh-rate-limit-machine.schema.ts`](../skills/orch/scripts/lib/github/gh-rate-limit-machine.schema.ts) |
| `~/.cache/orch/heavy-slot/<pid>.json` | 모든 저장소가 함께 쓰는 맥 공용 무거운 검사 대기열에 선 검사 하나의 등록이다. | [`slot-entry.schema.ts`](../skills/orch/scripts/slot/slot-entry.schema.ts) |
| `~/.cache/orch/heavy-slot/allowance.state` | 맥 공용 무거운 검사 대기열이 지금 동시에 돌려도 된다고 보는 무게 합과 마지막으로 늘린 시각이다. | [`slot-allowance.schema.ts`](../skills/orch/scripts/slot/slot-allowance.schema.ts) |
| `~/.cache/orch/heavy-slot/queue.lock` | 맥 공용 무거운 검사 대기열의 등록, 자리 잡기, 반납을 한 번에 하나씩 하게 하는 잠금이다. | [`slot-lock.schema.ts`](../skills/orch/scripts/slot/slot-lock.schema.ts) |
| `~/.cache/orch/limit-cleared.json` | `orch worker limit-clear <제공자>` 를 부른 마지막 시각이라, 풀리는 시각을 모르는 Codex 크레딧 소진 가운데 이 시각까지의 기록을 새 띄우기가 풀린 것으로 본다. | [`limit-cleared.schema.ts`](../skills/orch/scripts/lib/worker/limit-cleared.schema.ts) |
| `~/.cache/orch/questions-closed/<해시>.json` | 루프가 확인한 질문 하나의 종료 근거라, 이 머신의 모든 저장소가 그 질문을 미답변에서 뺀다. | [`questions-closed-shared.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-closed-shared.schema.ts) |
| `~/.cache/orch/questions-dismissed.json` | 더 답을 기다리지 않기로 해 닫은 질문과 그 이유다. | [`questions-dismissed.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-dismissed.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/<pid>.json` | 원격 호스트로 보낼 검사가 그 호스트의 대기열에 선 등록이다. | [`remote-slot-entry.schema.ts`](../skills/orch/scripts/slot/remote-slot-entry.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/queue.lock` | 원격 호스트 하나의 대기열 등록, 자리 잡기, 반납과 재시도 시각을 한 번에 하나씩 고치게 하는 잠금이다. | [`remote-slot-lock.schema.ts`](../skills/orch/scripts/slot/remote-slot-lock.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/retry.state` | 메모리 부족으로 거절된 검사를 그 원격 호스트에 다시 보낼 수 있는 시각이다. | [`remote-slot-retry.schema.ts`](../skills/orch/scripts/slot/remote-slot-retry.schema.ts) |
| `~/.cache/orch/send-hook-cache.json` | worker 터미널 send 훅이 worker 가 아니라고 정한 에이전트 터미널과 그 시각이다. | [`send-hook-cache.schema.ts`](../skills/orch/scripts/lib/worker/send-hook-cache.schema.ts) |
| `~/.cache/orch/session-versions/<pid>.json` | 도는 세션이 쓰는 플러그인 버전이다. | [`session-version.schema.ts`](../skills/orch/scripts/lib/machine/session-version.schema.ts) |
| `~/.cache/orch/worker-holds/<해시>.json` | `orch worker send` 가 전달한 대기 조건이라, 있는 동안 루프가 그 worker 에게 재촉을 보내지 않는다. | [`worker-hold.schema.ts`](../skills/orch/scripts/lib/advance/worker-hold.schema.ts) |
| `~/.cache/orch/worker-launch/allowance.json` | 이 맥이 worker 수를 마지막으로 늘린 시각과 그때의 수다. | [`worker-launch-allowance.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-allowance.schema.ts) |
| `~/.cache/orch/worker-launch/launch.lock` | 모든 저장소가 worker 를 띄울 자리를 한 번에 하나씩 확인하게 하는 잠금이다. | [`worker-launch-lock.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-lock.schema.ts) |
| `~/.cache/orch/worker-launch/start-<uuid>.json` | 띄우는 중이라 Orca 목록에 아직 없는 worker 의 자리 예약이다. | [`worker-launch-start.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-start.schema.ts) |
| `~/.cache/orch/worker-launch/waiting/<저장소 해시>.json` | 이 저장소에서 worker 띄우기 차례를 아직 못 받은 가장 이른 요청이다. | [`launch-turn.schema.ts`](../skills/orch/scripts/lib/machine/launch-turn.schema.ts) |
| `~/.cache/orch/worker-limited.json` | worker 의 사용 한도를 마지막으로 기록한 시각과 Run, 제공자마다의 한도 확인 기록이다. | [`worker-limited.schema.ts`](../skills/orch/scripts/lib/worker/worker-limited.schema.ts) |
| `~/.cache/orch/worker-lists/<해시>.json` | Run 하나의 worker 목록을 끝까지 읽은 기억이라, 상주 루프의 틱과 살아 있는 worker 만 보는 명령이 끝난 기록을 다시 읽지 않게 한다. | [`worker-lists.schema.ts`](../skills/orch/scripts/lib/worker/worker-lists.schema.ts) |
| `~/.cache/orch/worker-pauses/<해시>.json` | `orch worker pause` 로 멈춘 worker 의 표시라, 있는 동안 루프가 그 worker 를 다시 움직이지 않는다. | [`pause.schema.ts`](../skills/orch/scripts/lib/worker/pause.schema.ts) |
| `~/.cache/orch/worker-terminals/<해시>.claim` | worker 터미널 목록을 지금 만들고 있는 세션의 표시다. | [`worker-terminals-claim.schema.ts`](../skills/orch/scripts/lib/board-queries/worker-terminals-claim.schema.ts) |
| `~/.cache/orch/worker-terminals/<해시>.json` | 이 맥의 모든 worker 터미널 handle 이고, 보드 창들이 자기가 worker 인지 다시 볼 때 함께 쓴다. | [`worker-terminals.schema.ts`](../skills/orch/scripts/lib/board-queries/worker-terminals.schema.ts) |

### 그 밖의 파일

아직 옮긴 형식이 없다.

<!-- stored-schemas:end -->

## orch 이벤트 핸들러 입력

### 위치와 실행

| 항목 | 값 |
| --- | --- |
| 위치 | `<orch 루트>/hooks/<이벤트>.ts`. orch 루트는 `ORCH_DIR` 이 없으면 주 checkout 의 `.orch/` 다 |
| 이벤트당 파일 | 하나다. 한 이벤트에 여러 일을 하려면 그 파일이 모듈을 import 해 순서를 정한다 |
| 실행 | `node --disable-warning=ExperimentalWarning <파일>`. 작업 디렉터리는 주 checkout 이다. `verify-merged` 만 합친 사본이다. 옛 셸 명령 칸은 `ORCH_CHECKOUT` 에서 돈다(`verify-merged` 는 사본) |
| 입력 | stdin 의 JSON 객체 하나 |
| 환경 | `ORCH_EVENT`, `ORCH_REPO`, `ORCH_DIR`, `ORCH_CHECKOUT`. `ORCH_CHECKOUT` 은 이벤트를 낸 명령이 `--repo` 로 받은 경로의 실경로이고, 연결된 워크트리면 그 워크트리다. 옮기는 명령이 만든 핸들러가 옛 명령을 이 경로에서 부른다. `PATH` 앞에 가드 shim 폴더를 두고 `ORCA`, `GH` 도 그 shim 을 가리킨다. `ORCH_REAL_ORCA`, `ORCH_REAL_GH` 는 가드 shim 이 부를 진짜 실행 파일의 절대경로이고, 찾지 못하면 넘기지 않는다. worker 지시는 `orch worker send` 로 보내고 Orca 가 깨운다. `ORCH_BIN` 은 orch 진입점(`skills/orch/bin/orch.ts`)의 절대경로로, 핸들러는 `node "$ORCH_BIN" worker send …` 처럼 새 꼴로 부른다. `ORCH_SCRIPTS` 는 orch `scripts` 폴더의 절대경로다. 다른 저장소 핸들러가 쓰는 계약이라 계속 넘기지만 스크립트는 그 아래 묶음 폴더(`worker/nudge-worker.ts` 꼴)에 있다. 코어 명령은 `ORCH_BIN` 으로 부른다. 가드는 보안 경계가 아니다([멈춘 worker](features/orch/orch-events/flow.md#멈춘-worker)) |
| 출력 | stdout 과 stderr 를 코어 출력에 `[hook <이벤트>] ` 를 붙여 옮긴다. 거부 이유는 stdout 의 마지막 빈 줄 아닌 줄이고, 없으면 `(이유 없음)` 이다 |
| 시간 제한 | 기본 120초. `before-merge`, `verify-merged`, `after-queue`, `after-deploy` 는 1800초. `config.json` 의 `hooks.timeouts.<이벤트>` 로 바꾼다. 넘으면 TERM, 10초 뒤 KILL 이다. 핸들러가 끝난 뒤 출력 파이프를 쥔 프로세스가 남으면 2초 뒤 그룹에 TERM, 다시 2초 뒤 KILL 이고, 판정은 핸들러의 종료 코드로 한다. 핸들러보다 오래 돌 일은 stdout 과 stderr 를 넘기지 않고 띄운다 |
| 동시 실행 | 같은 저장소의 같은 이벤트는 `<orch 루트>/store/loop/hooks/<이벤트>.lock` 을 잡고 하나씩 돈다. 잠금 파일은 배타 생성(`wx`)으로 만들고 pid 를 적는다. 다른 실행이 쥐고 있으면 0.5초 간격으로 다시 보며 그 이벤트의 시간 제한에 15초를 더한 만큼 기다린다. 쥔 쪽은 시간 제한과 KILL 유예 10초 안에 끝나기 때문이다. 넘으면 실패로 보고 `HOOK-FAIL <이벤트> lock` 이다. 같은 이벤트가 셋 이상 겹쳐 앞의 실행들이 시간 제한 가까이 돌면 뒤 실행이 이 실패로 끝나는 것은 의도한 동작이다. 죽은 pid 의 잠금은 고유 이름으로 옮긴 뒤 내용을 대조해 회수한다. 보장 범위와 남긴 경합은 `lib/coordinator/events.ts` 머리 주석의 "잠금" 이 소유한다 |

### 종료 코드

| 코드 | 거부할 수 있는 이벤트 | 나머지 이벤트 |
| --- | --- | --- |
| 0 | 통과 | 성공 |
| 10 | 거부. `HOOK-REJECT` | 실패로 본다 |
| 그 밖, 시간 초과 | 실패. 거부처럼 멈추고 `HOOK-FAIL` | 실패. 코어 동작은 이어 가고 `HOOK-FAIL` |

거부할 수 있는 이벤트는 `before-launch`, `before-merge`, `verify-merged`, `before-cleanup`, `worker-stalled` 다.
`worker-stalled` 에서는 막을 동작이 없어 10 과 그 밖의 코드가 넘김이다. 핸들러가 처리하지 않고, 코어가 그 Run 메일함에 `WORKER-STALLED` 를 쓴다. 로그에는 10 이면 `HOOK-REJECT`, 그 밖이면 `HOOK-FAIL` 이 남는다.
거부를 1 이 아니라 10 으로 둔 것은 의도한 거부와 예외로 죽은 핸들러를 구분하기 위해서다. node 는 잡지 않은 예외에 1 을 낸다.

### 공통 필드와 이벤트별 필드

입력 필드의 표는 `skills/orch/scripts/lib/coordinator/events.ts` 머리 주석이 소유한다. "공통 필드" 와 "이벤트별 필드" 가 그것이다.

5.2.0 전 설정의 환경 변수와 입력 필드 대응이다. `orch doctor migrate-hooks` 가 만드는 핸들러는 이 대응대로 이전 설정의 명령에 환경 변수를 채워 부른다.

| 옛 칸 | 이벤트 | 옛 환경 변수 → 입력 필드 |
| --- | --- | --- |
| `queue.before` | `before-merge` | `PR` → `pr.number`, `BRANCH` → `pr.branch`, `OWNER` → `owner`, `REPO` → `name` |
| `queue.verify_merged` | `verify-merged` | `$1`, `MERGE_COPY` → `copy`, `PR_HEAD` → `pr.head`, `BASE_HEAD` → `base_head`, `CHANGED_FILES` → `changed_files`, `OVERLAP_FILES` → `overlap_files` |
| `queue.after_merged` | `after-queue` | `MERGED_PRS` → `merged_prs`, `CODE_PRS` → `code_prs` |
| `finish.complete_cmd` | `after-deploy` | `{number}` 은 핸들러가 `pr.title` 에서 뽑는다. 정규식은 `finish.task_pattern` 을 옮겨 적고 설정의 그 칸은 남긴다 |

명령줄의 `PR번호:명령` 형식은 그대로 둔다. 그 PR 하나에만 붙이는 일회성 명령이라 핸들러로 옮기지 않는다. `before-merge` 핸들러 다음에 돈다. 입력의 `has_pr_command`는 빈 `PR:`도 true다.
`queue.before`에서 만든 핸들러만 이 값이 true면 기본 명령을 건너뛰어 기존 대체 동작을 지킨다. 수동 핸들러는 항상 실행한다.

## Grok 요금제 한도

`grok usage --json` 에서 유효한 한도를 얻지 못하면 로컬 로그인으로 결제 API 를 조회한다.

| 항목 | 읽는 값 |
| --- | --- |
| 로그인 파일 | `$GROK_HOME/auth.json`. `GROK_HOME` 이 비어 있으면 `~/.grok/auth.json` |
| 로그인 항목 | `https://auth.x.ai` 또는 `https://auth.x.ai::` 로 시작하는 항목의 `key`, `user_id`, `expires_at`. 만료까지 5분 이상 남은 로그인을 사용한다 |
| 결제 API | 기본 주소 `https://cli-chat-proxy.grok.com/v1`. `GROK_CLI_CHAT_PROXY_BASE_URL` 로 바꿀 수 있다 |
| 요청 | `GET /billing?format=credits` 를 먼저 호출한다. 주간 사용률이 없으면 `GET /billing` 을 호출한다. 요청당 10초까지 기다린다 |
| 헤더 | `Authorization: Bearer <key>`, `X-XAI-Token-Auth: xai-grok-cli`, `Accept: application/json`, `x-userid: <user_id>` |
| 주간 사용률 | `config.creditUsagePercent` 를 사용한다. 초기화는 `config.currentPeriod.end`, 없으면 `config.billingPeriodEnd`. 두 사용률이 모두 없으면 응답의 주간 기간이 결제 기간과 일치할 때 0% 로 본다 |
| 월간 사용률 | `config.used.val` 을 양수인 `config.monthlyLimit.val` 로 나눈 백분율. 초기화는 `config.currentPeriod.end`, 없으면 `config.billingPeriodEnd` |

초기화 시각은 epoch 밀리초로 바꾼다. 조회에 실패하거나 HTTP 401 또는 403 을 받으면 `USAGE-UNKNOWN` 에 이유만 남긴다.

## 사용자 결정 질문 형식

worker 가 `worker-ask` 로, 코디네이터가 사용자에게 묻는 결정 질문의 본문 형식이다. 보드가 이 형식을 읽어 결정 필요 항목을 그린다.

```text
결정: <무엇을 정하는지 한 줄>
배경: <왜 지금 정해야 하는지>
선택지:
- <선택지 이름>: <고르면 생기는 결과>
- <선택지 이름>: <고르면 생기는 결과>
권장: <선택지 이름>. <이유>
```

| 규칙 | 값 |
| --- | --- |
| 첫 줄 | `결정:` 으로 시작하고 그 뒤에 제목이 있다. 보드가 이 줄을 항목 제목으로 쓴다. 제목이 비면 보드는 형식이 없는 질문처럼 본문 앞부분을 보인다 |
| 화면 시안 | 사용자에게 보이는 화면이 바뀌는 결정에는 `결정:` 아래에 `종류: 화면` 과 `시안: <HTML 파일 절대경로>` 를 한 줄씩 둔다. `종류: 화면` 이 있는 블록에는 실제 파일을 가리키는 `시안:` 줄이 정확히 하나 있어야 한다. 표지가 없는 블록에는 시안 검사를 적용하지 않는다 |
| 선택지 | `- ` 로 시작하는 줄이 둘 이상이다 |
| 권장 | `권장:` 으로 시작하는 줄이 하나다. 보드가 제목 아래에 이 줄을 보인다 |
| 검사 | `worker-ask --decision` 이 형식을 보고, 어긋나면 묻지 않고 빠진 줄을 알리며 종료 코드 2 로 끝난다 |
| 여러 결정 | `결정:` 줄마다 블록이 나뉜다. 블록마다 위 화면 시안, 선택지와 권장 규칙을 따른다. 보드는 첫 결정 제목에 "외 N개" 를 붙이고 첫 권장안을 보인다. spec 인터뷰가 한 라운드의 결정을 한 질문으로 보낼 때 쓴다. 한 질문에는 4개까지 담는다(사용자에게 묻는 구조화 질문 도구가 한 번에 4개까지라서). 넘으면 `worker-ask` 가 묻지 않고 종료 코드 2 로 끝나며 4개씩 나눠 질문마다 보내게 한다 |
| 답 | 블록이 둘 이상이면 답은 블록 순서대로 `D1=<고른 답>` 한 줄씩이다. `worker-ask` 가 바로 받은 답은 빠진 번호를 stderr 로 알리고, 깨운 뒤 읽은 답은 `--check-answer <답> --question-file <보낸 파일>` 로 대조한다(빠지면 `MISSING D3` 와 종료 코드 2) |
| 긴 본문 | `--question-file <파일>` 로 보낸다. `--question` 과 함께 줄 수 없고, `--decision` 이면 파일 내용의 첫 줄을 검사한다 |
| 형식이 없는 질문 | 기술 질문이나 막힘 보고다. 보드는 지금처럼 본문 앞부분을 보인다 |
| 만료 줄 | 질문에 담은 값이 쓸 수 없게 되는 시각이다. `worker-ask --expires-at <ISO 시각>` 이 본문 끝에 `만료: <UTC ISO 시각>` 한 줄을 붙이고, 지난 시각이면 보내지 않는다. 상주 루프의 질문 알림 줄은 그 시각이 지나면 질문 앞에 `[만료됨]` 을 붙인다. 결정 질문과 형식이 없는 질문 모두에 붙일 수 있다 |

## config.json 에 더하는 절

`.orch/config.json` 은 절마다 객체 하나를 둔다. 모르는 키나 모르는 최상위 절은 사용법 오류다.
절과 키, 타입, 짝 조건, 기본값의 원본은 코드다. `orch config show --all <절|절.키>` 로 본다. 정의는 `skills/orch/scripts/core/config-keys.ts` 와 `config-details.ts`, 값 검사는 `config-schema.ts` 에 있다. 이 문서에 키 표를 두지 않는다.
orch 는 활성 키의 기본값을 담은 `.orch/config.reference.jsonc` 를 만들어 갱신한다. 실제 설정에는 기본값을 바꿀 키만 둔다.

값은 `orch config set`, 삭제는 `orch config unset` 으로 바꾼다(`orch config --help`). `orch config` 로 값을 바꾸거나 doctor 로 설정을 마이그레이션할 때는 `config.json.lock` 을 잡은 상태로 설정을 읽고 저장한다. [공용 파일 잠금 규칙](adr/029-board-write-lock.md)에 따라 저장을 마치면 잠금을 푼다.

`orch init --apply` 는 확인 파일(`orch-init-confirm/1`)에서 사용자가 고른 재정의 값과 공통 지시서의 값(`worker.common`)만 이 파일에 쓴다. 처음 쓰는 저장소에는 정리 표시만 든 공통 지시서 파일도 만든다. 확인 파일은 저장소 밖 임시 폴더에 두고, 채우는 법은 `orch init --help` 에 있다.

옛 `queue.hold_check` 설정이 남으면 `orch doctor` 가 삭제 명령을 안내한다. 해당 검사도 일반 CI 실패 알림을 따른다.

orch 5.2.0은 `queue.before`, `queue.verify_merged`, `queue.after_merged`,
`finish.complete_cmd`와 대응 명령줄 옵션 `--before`, `--verify-merged`,
`--after-merged`, `--complete-cmd`를 받지 않는다. 일반 런타임 명령은 남은 설정을
사용법 오류(종료 코드 2)로 거부하고, `orch-doctor`만 `INVALID-CONFIG`과 종료 코드 1로
알린다. worker와 머지 큐가 끝난 뒤 `orch doctor migrate-hooks --apply` 로 이벤트
핸들러로 옮긴다. `queue.verify_merged_when`과 `finish.task_pattern`은 계속 쓴다.

## 받는 메인 조회 결과

`orch request receiver --to <대상> --repo <송신 저장소> --json` 은 요청을 보내기 전에 받는 메인을 조회한다.
조회 결과는 종료 코드 0과 JSON 한 줄로 돌려준다.

| `state` | 뜻 | 추가 필드 |
| --- | --- | --- |
| `main` | 요청을 받을 메인이 있다 | `run` 은 받는 Run ID다. `via` 는 위임을 맡은 저장소의 절대 경로이며, 대상 저장소의 메인이 받으면 `null` 이다 |
| `none` | 요청을 받을 메인이 없다 | 없음 |
| `unknown` | Orca 조회에 실패해 메인을 판정할 수 없다 | `reason` 은 조회 실패 이유다 |

잘못된 인자나 저장소 경로는 기존 요청 명령과 같은 오류 형식인 `{ "code": "...", "reason": "..." }` 과 0이 아닌 종료 코드로 돌려준다.
`--json` 을 생략하면 `REQUEST-MAIN`, `REQUEST-NO-MAIN`, `REQUEST-MAIN-UNKNOWN` 중 하나로 시작하는 한 줄을 출력한다.

## 요청 응답

`orch request` 의 `send --json`, `get`, `propose-scope`, `answer-scope`, `mark-scope-applied`, `done --json`, `fail --json` 은 표준 출력에 JSON 객체 하나를 쓴다. 경고와 진단은 표준 오류로 나온다.
옵션과 종료 코드는 `orch request <동작> --help` 에, 전송 ID 로 같은 요청을 찾는 규칙은 [요청 설계](features/orch/orch-main-coordinator/design.md#명령-표)에 있다.

| 칸 | 뜻 |
| --- | --- |
| `id`, `delivery_id` | 받는 저장소의 요청 번호와 전송 ID. 전송 ID 없이 보낸 요청은 null 이다 |
| `state`, `reason` | `sent`, `accepted`, `held`, `rejected`, `done`, `failed` 중 현재 상태와 이유 |
| `response_version`, `changed` | 생성, 전달, 보드 반영, 상태, 이유, 범위, 결과가 바뀔 때마다 버전이 오른다. 첫 응답이 3일 수 있으니 이전에 받은 값보다 큰지만 비교한다. 전체 응답의 `changed` 는 true 다. `--after-version` 이 현재 버전과 같으면 `id`, `response_version`, `changed: false` 만 온다 |
| `delivery_state` | 메인 알림이 확인되거나 메인이 답했으면 `delivered`, 아직이면 `pending` |
| `board` | `to` 와 `from` 은 보드 항목 ID 다. 같은 보드를 쓰면 `from` 은 null 이다. `pending` 은 반영을 기다리는 쪽의 목록이다 |
| `result` | `merged_prs` 는 머지된 PR 주소, `deployment` 는 `success`, `not_required`, `unknown` 중 하나, `summary` 는 결과 요약 또는 null 이다. 기록한 결과가 없으면 `result` 가 null 이다. `--result-file` 도 이 꼴이다 |
| `scope_version`, `scope_body` | 현재 범위의 버전과 본문. 처음에는 1 과 최초 본문이다 |
| `scope_proposals` | 범위 변경 제안 목록. 제안마다 `proposal_id`, 기준 `scope_version`, 새 범위 `body`, `decision`(`pending`, `accepted`, `rejected`), `reason` 을 담는다 |
| `issue` | 요청으로 올린 기능 항목의 GitHub 이슈 주소. 이슈가 없으면 칸이 없다 |
| `title`, `body`, `applied_scope_version` | 받는 메인의 `get` 에만 있다. 제목, 최초 본문, 계획에 반영한 범위 버전이다 |

실패하면 `{ "code": "...", "reason": "..." }` 을 돌려주고, 해당 요청이 이미 있으면 `id` 를 더한다.
보내기에서 `id` 가 있는 `REQUEST-SEND-FAIL` 과 `REQUEST-SEND-UNCONFIRMED` 는 기록이 남은 것이다. 같은 전송 ID 로 다시 보내면 기존 번호가 돌아오고, 받는 저장소의 루프가 알림을 다시 보낼 때까지 `delivery_state` 는 `pending` 이다. 보드만 쓰지 못했으면 성공으로 응답하고 `board.pending` 에 남긴다. 알림은 다시 조회하라는 신호로만 쓰고, 최신 `response_version` 을 확인한다.

| `code` | 뜻 |
| --- | --- |
| `REQUEST-USAGE` | 인자나 결과 파일의 칸이 틀렸다. `reason` 에 틀린 칸과 허용 값이 있다 |
| `REQUEST-UNKNOWN` | 없는 번호이거나 최초로 보낸 저장소, Run 과 다르다 |
| `REQUEST-VERSION-MISMATCH` | `--after-version` 이 현재 버전보다 높다 |
| `REQUEST-NO-MAIN`, `REQUEST-SELF` | 받을 메인이 없다. 보낸 Run 이 받는 메인이다 |
| `REQUEST-DELIVERY-CONFLICT` | 같은 전송 ID 로 저장한 제목이나 본문이 다르다. 제목은 공백을 한 칸으로 모으고 본문은 줄바꿈을 통일하고 양끝 공백을 뺀 뒤 비교한다 |
| `REQUEST-SCOPE-VERSION-MISMATCH` | 준 범위 버전이 현재 버전과 다르다. 그 사이 새 범위를 수락했다 |
| `REQUEST-SCOPE-NOT-APPLIED` | 수락한 범위를 계획에 반영했다는 표시가 없다 |
| `REQUEST-WORK-REMAINING` | 연결된 PR, worker, 단계, 후속 작업이 남았거나 보드를 읽지 못했다 |
| `REQUEST-RESULT-REQUIRED` | `done` 에 결과가 없거나, 결과에 머지된 PR 도 요약도 없다 |
| `REQUEST-RESULT-UNCONFIRMED` | 결과의 PR 이나 배포가 기록한 근거와 다르다. `done` 에서 배포가 `unknown` 이거나, 배포가 필요한 저장소의 PR 인데 `success` 가 아니어도 이 코드다 |
| `REQUEST-PR-LOOKUP-FAIL` | PR 의 머지 여부를 조회하지 못했다. 요청은 그대로다 |
| `REQUEST-FINISHING` | 머지 뒤 마무리가 요청을 닫는 중이다 |
| `REQUEST-CLOSED`, `REQUEST-REFUSED` | 이미 끝난 요청이다. 지금 상태가 받지 않는 답이다 |
| `REQUEST-KNOWLEDGE-REQUIRED`, `REQUEST-KNOWLEDGE-UNKNOWN` | `done`, `fail` 에 지식 점검이 빠졌다. 없거나 뺀 지식 후보 ID 다 |
| `REQUEST-SCOPE-CONFLICT`, `REQUEST-SCOPE-UNKNOWN` | 같은 제안 ID 의 내용이나 이미 한 답과 다르다. 없는 제안이다 |
| `REQUEST-MAIN-UNKNOWN`, `REQUEST-REPO-FAIL` | 받는 메인을 판정하지 못했다. 저장소를 찾거나 읽지 못했다 |

## 보드 파일

보드의 기본 위치는 Git 작업 트리의 `.orch/board.json`이다. Git 밖에서 시작한 세션은 `~/.orch/board.json`을 사용한다. 옛 `.omc` 경로의 보드는 읽지 않고, 그 파일만 남았으면 옮길 자리를 알린다. `finish.board`로 명시한 위치가 기본값보다 앞선다. 경로 선택과 이전 방법은 [work-board README](../extensions/work-board/README.md#보드에-항목-적기)와 `orch paths check` 의 출력에 있다.

| 보드 항목의 칸 | 값 |
| --- | --- |
| `priority` | 선택 값. 1부터 `Number.MAX_SAFE_INTEGER`까지의 정수로, 숫자가 작을수록 같은 상태 묶음에서 먼저 보인다. 같은 값이거나 값이 없는 항목끼리는 파일 순서를 따른다. 값을 지우면 이 칸을 생략한다 |
| `feature` | 저장소 기준 기능 폴더 경로. 스펙 PR 에서 기능 폴더를 확인하기 전에는 생략한다 |
| `feature-repo` | 기능 폴더가 속한 저장소의 주 checkout 실경로. `feature` 와 함께 쓴다 |
| `feature-final-pr` | 기능의 마지막 단계를 머지한 PR 번호. 끝난 단계 줄을 정리한 뒤에도 남은 단계가 끝나면 항목을 닫는 데 쓴다 |
| `pr-rows` | 기능 항목의 PR 줄 목록. 설계의 "PR 나눔" 표로 만든다. 줄은 고정 `id`, 표 순번 `number`(표에서 빠진 줄은 `null` 이고 옛 순번은 `was`), `name`, `requirements`, 앞 줄의 id 목록 `after`, 자동 `status` 와 기본 기다림 `wait`, 코디네이터가 적은 `progress`(문구와 적을 때의 상태)와 `wait-note`, 마지막으로 성공한 열린 PR 조회 값 `open`, 결정 대기 `decision`, 걸린 실제 PR 목록 `prs`(`repo`, `number`, `merged`)를 둔다. `set` 으로 쓰지 못한다. 형식은 `extensions/work-board/bin/board.ts` 머리 주석의 "PR 줄" 이 소유한다 |
| `pr-rows-design` | PR 줄에 마지막으로 적용한 설계 PR 의 머지 커밋. 같은 설계를 두 번 적용하지 않고 더 새 설계만 적용하는 데 쓴다 |
| `feature-final-report` | PR 없이 기능의 마지막 단계를 끝낸 worker 의 dispatch id |
| `request-from` | `orch request` 로 받은 요청 항목의 보낸 저장소 이름. 같은 저장소 안의 요청이면 생략한다. 창이 제목 앞 `[<이름> 요청]` 으로 그린다 |
| `request-to` | 보낸 쪽 요청 항목의 받는 저장소 이름. 창이 제목 앞 `[<이름> 에 보낸 요청]` 으로 그린다 |
| `issue` | 항목의 GitHub 이슈 주소(`https://github.com/<owner>/<repo>/issues/<번호>`). 두 맥 협업의 맡음 판정과 인계가 읽는다. 없으면 맡음 확인 없이 지금처럼 동작한다 |
| `claim` | 이슈 판정으로 쓴 맡은 쪽 표시 글(`맡음: <계정> / <맥 이름>`, `넘기는 중: <보내는 맥> → <받는 맥>`, `맡은 쪽 없음`). `orch board claim` 과 인계가 쓰고 창이 `issue` 와 함께 칩으로 그린다. 판정은 `skills/orch/scripts/lib/distribution/claims.ts` 가 소유한다 |
| `handoff` | 끝나지 않은 맥 사이 인계 번호(`ho-<시각>-<글자>`). 보내는 맥은 원본을 내릴 때까지, 받는 맥은 회신할 때까지 둔다. `board.ts del --if-handoff` 가 이 값이 같을 때만 지운다. 기록은 `store/board/handoffs/` |
| `done-reason` | `orch board set <항목> done --reason "<이유>"` 로 끝나지 않은 wait 단계를 남긴 채 완료할 때 적은 이유. 없으면 생략한다. 자동 완료는 이 칸을 쓰지 않는다 |
| `absorbed` | 아침 정리(`orch board tidy`)가 이 항목에 합친 항목의 id 목록. 이 칸이 있으면 PR 머지가 그 PR 의 단계만 끝내고, 지시서에 적힌 옛 id 는 이 항목으로 찾는다. `set` 으로 쓰지 못한다. 규칙은 [아침 보드 정리 설계](features/board/board-morning-tidy/design.md)에 있다 |
| `createdAt` | 항목을 만든 시각. `set` 으로 새 항목을 만들 때와 `worker-add` 가 항목을 만들 때 남긴다. 다른 세션 PR 연결은 이 시각, 없으면 가장 이른 worker 줄의 `at`, 없으면 연결 기록에 남긴 처음 본 시각보다 먼저 머지된 PR 을 기록하지 않는다. 형식은 `extensions/work-board/bin/board.ts` 머리 주석이 소유한다 |
| `auto-undo` | 마지막 자동 반영 하나. `kind` 는 `merge`, `link`, `check` 이고 `pr`, `at`, `before`, `after` 를 둔다. `set` 으로 쓰지 못하고 창에 그리지 않는다. 규칙은 `extensions/work-board/references/behavior.md` 의 자동 반영 기록과 되돌리기 절이 소유한다 |
| `auto-undone` | 되돌린 머지와 연결의 PR 번호 목록. 확인 통과를 되돌린 경우는 넣지 않고, 다시 연 단계의 `checks` 정의를 지운다 |
| `approval-decline-handled` | 보드에 반영한 게시 거절의 `{id, version, closedAt}` 목록이다. `id`는 카드 ID다. 보드 변경과 함께 써서 재시도에서 같은 보드 변경을 건너뛴다. 칸이 없으면 빈 목록으로 본다. 새 거절을 반영할 때 닫힌 시각이 7일을 넘긴 표지를 정리한다 |
| `checks` | 배포 뒤 확인 정의 목록. 항목은 `step`, `run`, `expect`, `pr`, `attachedAt`, `body` 다. `body` 는 붙일 때 단계 글에서 번호를 뺀 것이고 없으면 생략한다. `orch board check` 의 `--command` 가 `run` 에 들어간다. `set` 으로 쓰지 못한다. 실행 상태는 `store/board/board-checks.json` |

## 보드 항목의 worker 줄

항목의 `workers`는 worker 줄 목록이다. 필드가 없는 옛 항목은 대표 칸(`worktree`, `branch`)으로 읽는다. 선택 이유는 [항목 하나에 worker 여럿 설계](features/board/board-item-workers/design.md#결정)에 있다.

| 칸 | 값 |
| --- | --- |
| `role` | `impl`(구현), `follow`(후속), `review`(리뷰), `verify`(검증) |
| `dispatch` | dispatch id 또는 `null` |
| `worktree` | 워크트리 이름. 줄의 열쇠 |
| `branch` | 브랜치 이름 또는 `null` |
| `pr` | PR 번호 또는 `null`. 리뷰, 검증은 대상 PR |
| `todo-steps` | `1=3,2=4`. PR 없는 지시서로 단계를 만든 줄만 갖는다. 지시서 "할 일" 번호와 보드 단계 번호의 짝이고, 루프가 `worker_done` 의 `steps=` 를 단계 번호로 옮길 때 쓴다. 끝난 단계 지우기가 번호를 다시 매기면 함께 바꾼다 |
| `stages` | `merge=M`(기본 "PR 머지" 한 줄) 또는 옛 두 줄 항목의 `pr=N,merge=M`. 앞 PR 이 열린 채 새 브랜치로 붙은 후속 줄만 갖는다. 그 PR 의 단계 번호이고 없으면 칸이 없다. 끝난 단계 지우기(`orch board clear-done`)가 끝난 PR 단계를 지우면 `merge=M` 만 남고, merge 단계까지 지우면 칸을 지운다 |
| `feature-steps` | 이 PR 이 맡은 기능 단계 번호를 쉼표로 이은 값. 끝난 단계를 지우면 남은 번호를 다시 매긴다 |
| `pr-row` | 이 worker 가 배정된 PR 줄의 고정 id. 지시서의 `board.pr_row` 는 설계 표의 번호이며, 띄울 때 그 번호를 PR 줄의 id 로 바꿔 기록한다. 이 worker 가 연 PR 은 그 줄에 걸린다 |
| `pr-row-lost` | 배정된 PR 줄이 새 "PR 나눔" 표에서 없어져 배정이 풀렸다는 표시. 다시 배정하면 지운다 |
| `feature-report` | PR 없이 맡은 기능 단계의 성공 보고 반영 상태. `pending` 은 반영 전이고 `done` 은 반영 후다 |
| `status` | `working`, `done`, `lost`(보고 없이 끊김) |
| `at` | 더하거나 다시 띄운 시각 |
| `endedAt` | 끝난 시각 또는 `null` |

같은 워크트리로 다시 띄우면 기존 줄을 바꾸고 역할은 유지한다. 브랜치는 줄의 값이며 열쇠에 넣지 않는다.
대표 칸은 가장 최근의 작업 중 구현, 후속 줄이다. 그런 줄이 없으면 마지막 값을 두고, 리뷰, 검증 줄은 대표가 되지 않는다. 대상 항목을 못 찾아 새로 만든 리뷰 항목은 기존처럼 리뷰 worker 를 대표로 둔다.

띄우기는 `board.ts worker-add`로 줄을 쓰고, 보드 맞추기는 루프가 넘긴 `--worker-ends`와 사라진 워크트리를 보고 `worker-end`를 부른다. 줄과 대표 칸은 같은 보드 잠금 안에서 바뀐다. 옛 대표 워크트리가 비었으면 옮길 줄을 만들지 않는다. 옛 대표를 처음 옮길 때 이력의 워크트리와 현재 Orca dispatch 가 살아 있는지 확인하고, 끝났으면 끝난 줄로 남긴다. Orca 조회 실패는 모름으로 보고 dispatch 를 작업 중으로 옮겨 다음 동기화에서 확인한다. worker 줄만 바꾸면 `stepAt`과 단계 줄 지문은 그대로다.

## 세션 마무리 출력

`orch session wrapup [--force]`(`skills/orch/scripts/session/session-wrapup.ts`)의 stdout 이다. 코디네이터가 이 줄을 읽어 대화에 보고한다.
판정 기준은 [세션 마무리 설계](features/orch/coordinator-session-wrapup/design.md)가 소유하고, 이 절은 줄 꼴만 정한다.

묶음 제목은 아래 순서로 한 번씩 나온다. 제목 줄은 `[<제목>]` 이고, 항목은 `- ` 로 시작한다.

| 제목 | 항목 |
| --- | --- |
| `남은 일` | 부른 Run 의 루프 종료를 막는 일이다. worker 는 `<Task 또는 dispatch> <워크트리> <사유>` 이고 사유는 `작업 중`, `답 대기`, `입력 대기`, `PR 열림(<브랜치>)` 이다. 큐는 `머지 큐 pid <pid> PR #<번호>`, 마무리는 `머지 뒤 마무리 pid <pid> PR #<번호>` 다. 소유 Run 을 확인하지 못한 큐와 마무리는 뒤에 `Run 을 확인하지 못했다` 가 붙는다 |
| `오류, 끊김 worker` | 루프를 막지 않는 worker 다. 사유는 `오류로 멈춤`, `연결 끊김(<이유>)` 이다 |
| `정리 결과` | `orch cleanup sweep --apply` 상세 출력의 줄마다 `- ` 를 붙인 것이다. 정리가 실패하면 stderr 줄과 `확인 실패: 정리 명령이 종료 코드 <N> 로 끝났다` 가 더 붙는다 |
| `루프 상태` | 항목 하나다. 첫 낱말이 판정이다(아래 표) |
| `보드 대기` | 보드의 `wait` 항목이다. `<항목 id> <제목>` 이고 보드 창과 같은 우선순위 차례다 |
| `외부 대기` | 위 항목의 대기 사유 가운데 외부 답, 회신, 배포를 기다리는 줄이다. `<항목 id> <대기 사유>` 이다. 고르는 규칙은 `extensions/work-board/hooks/wait-reasons.js` 의 `externalWaitReasons` 머리 주석이 소유한다 |
| `승인 대기` | 모든 Run 의 열린 승인 카드다. `<카드 id> <제목>` 이다 |
| `판정할 개선 후보` | 상태가 `후보` 인 개선 후보다. `<저장소 이름> <제목> (<slug>)` 이다. 이 저장소의 읽지 못한 후보 파일은 `확인 실패: <저장소 이름> <이유>` 이고 묶음이 실패다. 다른 저장소의 것은 `읽지 못해 건너뜀: <저장소 이름> <이유>` 이고 실패로 세지 않는다. Orca 저장소 목록을 읽지 못하면 이 저장소의 후보만 읽고 `확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: <이유>` 가 붙는다 |
| `열린 PR` | 보드 창과 같은 한도와 차례의 열린 PR 이다. `#<번호> <제목> (<브랜치>, <머지 판정>)` 이다. 한도만큼 나오면 한도까지만 보였다는 줄이 끝에 붙는다 |
| `지식 점검` | 첫 줄은 `오늘 적힌 지식 후보 <N>건` 이나 `오늘 적힌 지식 후보 없음` 이다. 후보마다 `<주제> [<상태>] (<후보 id>)` 가 이어지고, `from-workers/knowledge/` 에 옮기지 않은 지식 파일마다 `옮기지 않은 지식 파일: <절대경로>` 줄(옮김 기록을 읽지 못하면 `옮기지 않은 지식 파일: 확인 실패: <이유>` 한 줄)이 오고, 끝에 `출처 꼴 예: <예>` 와 `--criteria-checked` 를 붙인 `orch knowledge add` 로 적으라는 안내 줄이 붙는다. 오늘은 한국 시간 06시 경계의 날과 이 머신의 날이고 상태와 적은 쪽을 가리지 않는다. 읽기에 실패하면 첫 줄이 `확인 실패: <이유>` 다 |
| `다른 Run의 남은 일` | 같은 저장소의 다른 Run 의 worker, 큐, 마무리다. 줄 앞에 `Run <Run ID> ` 가 붙는다 |
| `오늘 끝낸 일` | 오늘(한국 시간 06시 경계) 끝낸 일이다. 차례는 보드 항목, PR, 요청이다. 보드에서 `status` 가 `done` 이고 `stepAt` 이 오늘인 항목은 `<항목 id> <제목>` 이다. `stepAt` 이 없거나 시각이 아니면 넣지 않는다. 오늘 머지된 PR 은 `#<번호> <보드 항목 제목>` 이다. 번호는 머지가 확인된 뒤 한 번만 남긴 `store/merge/merged-at/<번호>` 의 시각이 오늘인 파일이고, 제목은 그 번호가 `merged-pr` 이나 `pr` 에 있는 첫 보드 항목이다. GitHub 를 다시 부르지 않는다. 그 파일이 없고 `queue/finish-<번호>.out` 도 없으며 오늘 끝난 항목의 `merged-pr` 이 번호 하나뿐이면 그 번호를 쓴다. 확인 전 로그나 다시 쓴 로그의 수정 시각은 쓰지 않는다. 받은 요청 가운데 완료나 실패 이력의 마지막 시각이 오늘인 것은 `REQ<번호> 「제목」` 이다. 거절은 넣지 않는다. 읽기에 실패하면 `확인 실패: <이유>` 를 더하고 종료 코드는 바꾸지 않는다 |

빈 묶음은 `- 없음`, 읽지 못한 묶음은 `- 확인 실패: <이유>` 다. 제목, 경로, 사유 안의 줄바꿈은 공백으로 바꾼다.

| 루프 상태 첫 낱말 | 뜻 | 종료 코드 |
| --- | --- | --- |
| `STOPPED` | 이 Run 의 마지막 등록을 빼고 루프 프로세스가 끝났다. `pid=<pid>` 가 붙는다 | 0 |
| `LEFT` | 이 Run 의 등록만 뺐다. 다른 Run 때문에 루프는 계속 돈다. `pid=<pid> runs=<남은 Run>` 이 붙는다 | 0 |
| `ABSENT` | 끌 루프가 없다. 다른 Run 의 루프나 Run 없는 루프가 돌면 `pid=<pid> runs=<Run 또는 ->` 가 붙는다 | 0 |
| `BUSY` | 남은 일이 있고 `--force` 가 없어 끄지 않았다 | 3 |
| `UNBOUND` | 루프가 도는데 세션이 Run 에 묶이지 않았다 | 4 |
| `FAILED <이유>` | 조회, 정리, 종료가 실패했거나 큐, 마무리의 소유 Run 을 확인하지 못했다. 루프는 끄지 않았거나 끝났는지 모른다 | 1 |

다른 Run 의 조회 실패나 보고 묶음(`보드 대기` 부터 `열린 PR` 까지)의 읽기 실패처럼 루프 판정과 무관한 실패가 있으면 루프 상태는 실제 상태로 두고 종료 코드만 1 이다. `지식 점검` 묶음과 `오늘 끝낸 일` 묶음의 읽기 실패는 각 묶음 안의 `확인 실패:` 줄로만 알리고 종료 코드를 바꾸지 않는다. 사용법 오류는 stderr 에 쓰고 종료 코드 2 다.

## orch 루트에 더하는 파일

이 표에는 다른 저장소나 보드가 읽는 파일만 적는다.
`store/<폴더>/<이름>` 은 상태 파일이다. 이름마다의 폴더는 `skills/orch/scripts/lib/state-folders.ts` 의 `STATE_FOLDERS` 가 정한다.
상주 루프가 옮기기 전의 저장소와 되돌린 저장소에서는 같은 파일이 `state/<이름>` 에 있다. 지금 경로는 `orch paths state/<이름>` 으로 보고, 저장소가 어느 쪽인지는 `orch paths layout` 으로 본다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `config.reference.jsonc` | 활성 설정 키의 기본값과 설명을 주석과 함께 담은 JSONC. orch 가 설치된 번들로 만들고, 새 번들로 저장소에서 orch 를 처음 부를 때 갱신한다. 머리 줄의 `orch-config-reference stamp=` 표지로 번들을 구분하고, 표지가 없는 같은 이름 파일과 Git 이 추적하는 파일은 보존한다. 저장소의 실제 값은 쓰지 않는다. 만드는 규칙은 `skills/orch/scripts/lib/setup/config-reference.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 orch 실행이 다시 만든다 |
| `queue/launch-wait.json` | 저장소의 worker 띄우기 대기 목록. 인자와 등록 순서, 알림 결과는 [worker 대기 목록 설계](features/orch/machine-load/design.md#worker-대기-목록pr2) 를 따른다. 분배가 읽는 칸 `item`(띄우기가 찾은 보드 항목 id), `stage`(지시서의 첫 기능 단계), `distributeNote`(넘기지 못한 이유), 검증 지시서를 등록한 번호 `verification`(없으면 항목의 id 가 번호다. 옛 기록에는 없다), 클라우드에서 시작할 수 있다는 `cloud` 와 그 상태인 `cloudPending`, `cloudFirst`, `cloudBlocked`, `cloudReturned` 는 `skills/orch/scripts/lib/launch/launch-queue.ts` 머리 주석이 소유한다. 시작 전에 잠깐의 문제로 거절된 항목은 `retry` 에 다시 시도한 횟수 `count`, 다음 시각 `at`(ms), 이유 `reason`, 초기화 시각을 기다려 횟수로 세지 않았다는 `reset`, 맥 계정의 사용 한도일 때의 초기화 시각 `limitResetAt`(ms)을 적는다. 이 한도는 먼저 풀릴 수 있어 `at` 이 15분 뒤를 넘지 않는다. 열린 PR 상한(설정 `pipeline.max_open_prs`)을 보는 새 작업은 `newWork`(PR 을 열면 `pr`, 열지 않으면 `no-pr`), 상한에 걸린 이유 `prHold`, 이번 한 번만 넘긴 이유 `openPrAck` 를 적는다. 옛 기록에는 `retry` 가 없고, 옛 버전은 이 칸을 무시하고 바로 다시 시도한다 | 상주 루프가 결과를 알린 뒤 뺀다. 대기 중이거나 결과 알림만 남은 항목은 `orch worker wait-drop <id>` 로 뺀다 |
| `queue/open-pr-starts.json` | 열린 PR 상한을 켠 저장소에서 자리를 받았지만 아직 띄운 기록을 남기지 않은 새 작업. 줄마다 `branch`, `pid`, `identity`(프로세스의 시작 시각과 명령줄)를 적는다. 세는 범위는 [열린 PR 상한이 세는 작업](#열린-pr-상한이-세는-작업) 을 따른다 | 프로세스가 끝난 줄은 세지 않고, 다음 띄우기가 쓸 때 뺀다 |
| `state` (파일) | 상태 파일을 옮긴 저장소의 표지. 옛 버전이 이 자리에 폴더를 다시 만들지 못하게 막고, 새 위치와 되돌리는 방법을 적어 둔다 | `orch paths layout revert` 가 되돌릴 때. 지우면 다음 명령이 다시 만든다 |
| `store-gate/` | 상태를 옮기는 일과 쓰는 일이 겹치지 않게 하는 파일. 명령마다의 사용 표시, 옮기는 프로세스의 잠금 `mover.lock`, 진행 기록 `move.json`, 마지막 결과와 못 옮긴 이유 `last.json`, 되돌린 뒤 자동 옮기기를 끈 표시 `hold.json`. 형식은 `skills/orch/scripts/lib/state-move.ts` 머리 주석이 소유한다 | 사용 표시와 진행 기록은 일이 끝나면 지운다. `hold.json` 은 `orch paths layout enable` 이 지운다 |
| `store/unknown/` | 옮길 때 orch 가 모르던 이름, 받을 Run 을 모르는 옛 알림, 옮기는 동안 옛 버전이 다시 만든 파일(`late-<시각>/`) | 명령이 지우지 않는다 |
| `store/workers/cloud-sessions.json` | 클라우드 세션에서 도는 작업과 끝난 작업. 작업마다 상태, 지시서, 브랜치, 요청한 모델과 실제 모델, 시각(시작, PR 열림, 끝남), 세션 주소, PR 번호, 보낸 알림을 담는다. 시작 확인에는 선택 칸 네 개를 쓴다. `startSignal` 은 첫 지시로 브랜치를 push 하게 했다는 표시, `startSeenAt` 은 원격에서 그 브랜치를 처음 본 시각, `retry` 는 글을 다시 보낸 횟수(`count`), 마지막 시각(`at`), 결과(`result`), `branchCheckedAt` 은 다시 시도를 다 쓴 작업의 브랜치를 마지막으로 fetch 한 시각이다. 실패한 fetch 도 적는다. `startSignal` 이 없는 옛 기록은 시작을 확인하지 않는다. 형식과 상태는 `skills/orch/scripts/lib/cloud/records.ts` 가 소유하고 다른 모듈은 직접 쓰지 않는다. 세션 주소가 있어 공개하는 글에 옮기지 않는다 | 지우지 않는다. 끝나지 않은 작업은 `orch worker cloud-done --id <id>` 로 끝낸다 |
| `night-log/<YYYY-MM-DD>.md` | 밤사이 기록 하나. 제목 줄 `# 밤사이 기록 <날짜>` 와 세 절 `## 대신 정한 결정`, `## 처리한 알림과 막힘`, `## 아침에 물을 것` 이 이 순서로 있고, 절 안은 `- HH:MM <한 줄 글>` 항목과 빈 줄만 있다. 날짜는 한국 시간 06시로 나누고 시각은 한국 시간이다. `orch night add` 만 쓰고, 쓰기 전에 꼴을 검사해 깨졌으면 쓰지 않는다. 형식은 `skills/orch/scripts/lib/records/night-log.ts` 가 소유한다 | `orch night morning` 이 처리를 마친 뒤 휴지통(`orch-cleanup-<날짜>/night-log/`)으로 옮긴다. 처리 전 기록과 깨진 기록은 정리가 옮기지 않는다 |
| `store/notices/orphans.lock` | 루프와 수동 정리가 `orphans.json` 을 동시에 쓰지 않게 하는 잠금 | 판정이 끝나면 지운다 |
| `store/merge/verifications/<키>.json` | 독립 검증 기록. HEAD 브랜치마다 파일 하나이고 `<키>` 는 브랜치 이름의 SHA-256 앞 32자리다. `{ version: 1, branch, events }` 이며 사건은 끝에만 추가한다. 이미 적은 사건은 비어 있던 PR 번호(`pr: null`)를 채울 때만 고친다. 사건의 종류(`request`, `assign`, `result`, `stopped`, `cancel`, `choice`, `merge`)와 칸은 `skills/orch/scripts/core/verification.ts` 가 소유하고(`assign` 의 `ended: true` 는 끝난 dispatch 의 터미널에 다시 맡겼다는 뜻이고, `merge` 의 `carried` 는 기준 브랜치와 겹쳤지만 앞 통과를 이어 쓴 이유다), 상태는 저장하지 않고 사건에서 계산한다. 파일이 없으면 기록이 없는 것이고, 깨졌거나 읽지 못하면 그 PR 의 머지를 막는다. 쓰기는 `lib/verification/store.ts` 만 하고 `<파일>.lock` 을 잡는다. 머지 큐는 같은 잠금 안에서 기록을 다시 읽고 `merge` 사건을 쓴 뒤 머지한다. 원본을 여기 둔 이유는 [독립 검증 설계](features/merge/verify-before-merge/design.md#결정)의 DECISION15 | 정기 정리가 파일에 든 PR 이 모두 MERGED 이고 기한이 지난 기록을 휴지통으로 옮긴다. 기한은 `merge` 사건만 있으면 `cleanup.state_days`, 검증 사건이 하나라도 있으면 30일이다. 머지 없이 닫은 PR 과 PR 에 연결하지 못한 사건이 있는 기록은 남긴다 |
| `store/merge/verification-holds.json` | 머지 큐가 독립 검증이나 로컬에서 고치는 중인 변경 때문에 뺀 PR. PR 번호에서 `{"head", "at", "reason"}` 로 간다(뺄 때의 HEAD, 시각, 이유). 앞 PR 이 이 이유로 빠져 건너뛴 묶음의 뒤 PR 도 적는다. 상주 루프가 같은 HEAD 를 자동 머지에 다시 걸지 정할 때 읽기만 한다. 없거나 깨졌으면 빈 기록으로 보고 다시 걸지 않는다. 형식은 `lib/verification/holds.ts` 가 소유한다 | 머지 큐가 그 PR 을 머지하면 항목을 지운다. 닫힌 PR 의 항목은 남는다. 항목이 작아 정리 규칙을 두지 않는다 |
| `store/notices/verification-notices.json` | 상주 루프가 보낸 독립 검증 보류 알림과 선택 알림. `sent` 는 `<PR>@<HEAD>@<검증 번호>@<이유 종류>` 에서 `VERIFICATION-HOLD` 를, `<PR>@choice` 에서 `VERIFICATION-CHOICE-MISSING` 을 보낸 시각(ISO)으로 간다. 전송에 성공한 뒤에만 적어, 실패하면 다음 틱이 다시 보낸다. `merged` 는 GitHub 에서 머지된 것을 확인한 앞 PR 번호다. 같은 PR 을 틱마다 다시 조회하지 않는 데 쓴다. `bare` 는 앞 독립 검증을 이어 쓰는 PR 의 HEAD(`<PR>@<HEAD>`)에 체크가 하나도 없는 것을 처음 본 시각이다. 그 HEAD 는 10분 뒤에도 체크가 없을 때만 알린다. 옛 기록에는 없다. 없거나 깨졌으면 빈 기록이고 같은 알림이 한 번 더 간다. 형식은 `loop/steps/verification.ts` 가 소유한다 | 틱이 열려 있지 않은 PR 의 `sent` 와, 더 쓰지 않는 `merged` 를 뺀다 |
| `feedback/<slug>.md` | 스킬 개선 후보 하나. `orch feedback add` 가 만들고 `orch feedback set` 이 상태를 고친다. 칸과 순서는 `skills/orch/scripts/lib/records/feedback.ts` 의 `FIELDS` 가 소유한다. 상태 `보류(이유)` 는 옛 파일에서 읽기만 하고 새로 쓰지 않는다 | `orch feedback notify` 가 반영, 기각 결과를 원래 저장소에 알린 뒤 휴지통(`~/.Trash/orch-feedback/`)으로 옮긴다. 대상이 `이 저장소` 인 후보는 기각했거나 채택한 PR 이 머지됐으면 `orch cleanup sweep` 이 같은 휴지통으로 옮긴다 |
| `peer-boundary.json` | 두 맥 협업과 분배에서 이 저장소가 등록한 상대 목록. 옛 이름 `multi-mac.json` 은 새 이름이 없을 때만 읽는다. `{"version": 1, "peers": [{"id", "environment", "coordinator"}]}`. 상대 하나만 적은 옛 꼴 `"peer": {...}` 는 한 개짜리 목록으로 읽는다. 같은 `id` 를 두 번 적지 않는다. `id` 는 상대 맥의 안정 환경 id, `environment` 는 지금 Orca 환경 이름, `coordinator` 는 상대 코디네이터 주소다. 세 값은 아래 머신 정책 `peer-boundary.json` 의 허용 값에서 고른다. 머신 정책이 `match: "environment"` 로 둔 상대의 `coordinator` 는 그 상대가 보낸 `[orch 주소 변경]` 메시지를 받은 `orch board handoff --sync` 가 새 값으로 바꾼다. 두 맥 경계 훅과 orca 래퍼가 읽는다. 검사는 `skills/orch/scripts/lib/distribution/multi-mac-policy.ts` 가 소유한다 | 코디네이터가 상대를 바꿀 때 고친다. 주소 변경을 받은 `--sync` 는 `coordinator` 만 바꾼다. 명령이 지우지 않는다 |
| `knowledge/<적은 날>-<해시>.md` | 지식 후보 하나. `orch knowledge add` 가 만들거나 같은 후보에 사실 줄을 더하고 `orch knowledge set` 이 상태를 고친다. 형식과 상태 전이는 `core/knowledge.ts` 와 `knowledge/knowledge-candidates.ts` 머리 주석이, 적는 기준은 `orch knowledge add --help` 가 소유한다. 고치는 길은 모두 `knowledge/.lock` 잠금 안에서 쓴다 | 명령이 지우지 않는다 |
| `data/knowledge-public-repo/store.json` | 받는 fos-skills 메인의 공개 지식 처리 기록. 송신 저장소와 후보 id 로 찾는 후보별 결과, 묶음별 원고(버전, 해시, 기준 커밋, 사람 확인, 카드 버전과 미리보기 해시), 게시(브랜치, 커밋, PR, 상태), 요청별 회신 여부를 담는다. 형식과 잠금은 `skills/orch/scripts/lib/records/knowledge-public-store.ts` 머리 주석이 소유한다. 같은 폴더의 `cache.git` 은 검색과 아침 묶음이 원격 기본 브랜치를 받아 두는 bare 저장소다 | 명령이 지우지 않는다. 재전송을 앞 처리로 이어 가려고 종결한 후보도 남긴다 |
| `study/<slug>.md` | 공부 후보 하나. `orch study add` 가 만들고 `orch study set` 이 상태를 고친다. 형식과 상태 전이는 `lib/records/study.ts` 머리 주석이 소유한다. `add`, `set`, `migrate` 는 `study/.lock` 잠금 안에서 읽고 쓴다 | 명령이 지우지 않는다 |

`cloud-sessions.json` 에서 도는 세션에 보내는 지시는 아래 선택 칸을 쓴다. 보낸 글의 본문은 담지 않는다.

- `account`: 세션을 시작한 Orca 계정의 id. 없으면 옛 기록이다
- `order`: 마지막으로 보낸 지시의 종류, 시각, 결과
- `problems`: 문제의 종류(`ci`, `conflict`, `review`)마다 보낸 HEAD, 횟수, 결과. 풀린 것을 보면 지운다
- `passes`: 세션이 고칠 것이 없다고 본 HEAD 와 이유
- `branchHead`: 원격 브랜치의 마지막 커밋과 그것을 처음 본 시각
- `openCheckedAt`: 담당 저장소에서 충돌과 리뷰를 마지막으로 본 시각

### 열린 PR 상한이 세는 작업

설정 `pipeline.max_open_prs` 가 1 이상이면 새 작업을 시작하기 전에 아래 세 가지를 더해 상한과 비교해요. 합이 상한 이상이면 그 작업은 대기 목록에서 기다려요.

- 열린 내 PR. draft 도 세고, 내 PR 의 기준은 설정 `pipeline.authors` 예요.
- 시작했지만 그 브랜치의 PR 이 아직 없는 작업. 브랜치가 같으면 하나로 세요.
  - `queue/open-pr-starts.json` 에 있고 프로세스가 살아 있는 띄우기
  - 띄운 기록이 있고 dispatch 가 살아 있는 worker. PR 을 여는 작업인지는 띄운 기록 `launched-workers/<dispatch>.json` 의 `opens_pr` 로 보고, PR 을 열지 않는 작업, 리뷰, 검증은 빼요. 이 칸이 없는 옛 기록과 후속 지시의 기록은 지시서로 추정해요.
  - 클라우드에서 시작 중이거나 도는 작업
- 먼저 등록해 차례를 기다리는 새 작업. 다시 시도할 시각이 되지 않았거나, 클라우드에서만 시작하는데 지금 시작할 수 없는 항목은 빼요.

수는 대기 목록 잠금 안에서 세요. 맥과 클라우드가 거의 동시에 시작해도 마지막 자리는 하나만 받아요. PR 이 머지된 뒤 정리를 기다리는 worker 는 dispatch 가 끝날 때까지 세요.

아래 띄우기는 상한을 보지 않아요.

- 있는 브랜치나 PR 을 이어 고치는 띄우기: `--resume-remote`, `--worktree`, `--task`, `--retry-of`, `--continued-from`, 기존 터미널에 붙이는 지시, 끊긴 worker 이어 띄우기
- `kind` 가 `work` 가 아닌 지시서
- `--open-pr-ack "<이유>"` 를 준 띄우기. 이유는 띄운 기록과 이력의 `open_pr_ack` 에 남아요.
- 원격 실행 환경에 띄우는 작업. 이 저장소의 대기 목록을 거치지 않아요.

열린 PR 수를 읽지 못하면 막지 않아요.

### 작업 최초 배정과 종료 PR 관측

- 최초 배정 `store/workers/work-assignments.json` 의 형식은 [`work-assignments.schema.ts`](../skills/orch/scripts/lib/launch/work-assignments.schema.ts)가 정의해요.
- 띄우기 이력과 종료 PR의 `work_id`로 최초 배정을 찾아요. 띄우기 이력의 칸은 `skills/orch/scripts/lib/launch/launch-history.schema.ts`가, 실제 실행 조합을 담는 `effective` 의 필드는 [`launched-workers.schema.ts`](../skills/orch/scripts/lib/launch/launched-workers.schema.ts)가 정의해요.
- `GET /api/tasks/log`에 저장소와 작업 카드의 키를 주면 기존 처리 단계와 함께 최초 `allocation`과 시도별 `executions[].selection_changes`를 조회할 수 있어요. 최초 선택과 실제 모델 및 비용을 같은 상세에서 비교할 수 있어요. 진행 중에는 최초 배정 파일을 읽고, 종료 뒤에는 종료 PR에 복사한 값을 읽어요. 배정과 변경 사유는 기록이 있을 때 응답에 포함해요.
- 종료 PR의 관측 기록은 `skills/orch/scripts/lib/usage/routing-log.schema.ts`가, 다시 읽지 않는 후속 PR의 커밋 글은 `skills/orch/scripts/lib/usage/routing-corrections.schema.ts`가 정의해요.

## 머신 폴더에 두는 파일

저장소가 아니라 이 머신의 orch 상태다. 루트는 `ORCH_MACHINE_DIR`, 없으면 `~/.cache/orch` 다(`skills/orch/scripts/lib/machine/machine.ts`).
터미널 handle 과 메시지 id 는 Orca 전체에서 하나라 저장소마다 나누지 않는다. 지워지면 예전 동작으로 돌아갈 뿐인 값만 둔다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `model-watch.json` | 루프의 하루 한 번 모델 감지 기록. `checked_at`(목록을 마지막으로 읽은 시각, ms 또는 null), `baseline`(첫 목록의 기준점 모델 목록 또는 null), `models`(마지막으로 읽은 목록), `found`(기준점 뒤에 나타난 현재 세대 모델), `decided`(보드에서 닫은 새 모델 결정. 모델에서 `{at, via}` 로. via 는 닫힌 항목을 본 보드 경로다. 든 모델은 어느 저장소에도 다시 알리지 않는다), `repos`(저장소 경로에서 `{checked_at, announced, boarded, tables}` 로. `boarded` 는 보드 쓰기에 성공한 모델이다. `tables` 는 `"table-pr"` 를 마지막으로 올린 표 PR `{pr, at, keys}` 로, `"<옛>><새>"` 나 `"skip:<옛>><새>@<effort>"` 를 `{pr, at}` 로). 옆 잠금 파일 안에서 읽고 rename 으로 쓴다. 형식과 판정은 `skills/orch/scripts/loop/model-watch.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 감지가 그때 목록을 기준점으로 새로 잡는다 |
| `routing-policy.json` | 루프의 하루 한 번 배정 스냅샷. `recalculated_at`(성공한 재계산 시각, ms), `account_id`(목록을 읽은 Codex 계정 id, 시스템 기본은 null), `catalog`(후보 `{agent, model, effort}`), `rows`(행마다 `id`, `calculated_at`, `held_reason`, `size_weights`, `period`, `candidates`, `distribution`, `default_candidate`, `previous_default`, `changed_at`, `change_reason`, `history`, `policy_version`, `excluded_mixed`). `excluded_mixed` 는 모델이 섞여 비교에서 뺀 PR 수이고 옛 스냅샷에는 없다. `candidates` 는 `agent`, `model`, `effort`, `ratio`, `rank`, `verdict`, `issues`, `weighted_cost`, `by_size` 다. `distribution` 은 `ready` 또는 `withheld` 다. 옆 잠금 파일 안에서 다시 읽고, 임시 파일에 쓴 뒤 rename 한다. 형식은 `skills/orch/scripts/lib/usage/routing-policy.ts` 머리 주석이 소유한다 | 지우지 않는다. 지우면 다음 성공한 재계산이 새 파일을 만든다 |
| `wait-events.json` | 사건 대기의 실패 알림 기록. `boards` 의 보드 실경로 아래 `"<항목 id>#<줄 글>"` 에서 실패 종류(`unknown-event`, `no-owner`, `exit`, `timeout`, `overflow`, `spawn`, `orphan`)로 간다. 같은 줄의 같은 종류는 한 번만 알린다. 형식은 `skills/orch/scripts/lib/advance/wait-events.ts` 머리 주석이 소유한다 | 틱 자식이 옆 잠금 파일 안에서 읽고 옆 파일에 쓴 뒤 rename 한다. 줄이 끝났거나 글이 바뀌었거나 "아직" 이 나오면 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다 |
| `step-ready.json` | 다음 단계 알림 기록. 보드 파일마다 하나다. `boards` 의 보드 실경로 아래 `notices` 를 두고, 그 항목 id 아래 `step`(사건 꼬리표를 뗀 글), `mark`(auto/ask), `at`(ms), `again`(재알림에 쓴 한도 알림 시각 또는 null)을 둔다. 같은 보드를 보는 여러 저장소의 루프가 이 기록 하나를 나눠 써서 같은 단계를 한 번만 알린다. 보드의 기록이 없으면 그 저장소의 옛 `state/step-ready.json` 을 이어받는다. 형식은 `skills/orch/scripts/lib/advance/step-ready.ts` 머리 주석이 소유한다 | 틱 자식이 옆 잠금 파일 안에서 읽고 옆 파일에 쓴 뒤 rename 한다. 같은 단계는 worker 가 떠도 유지하며 글 변경, 항목 완료 때 지운다. 보드 파일이 없어진 기록은 쓸 때 지운다 |
| `board-auto-notified.json` | 자동 반영 알림을 보낸 기록. 열쇠는 `<보드 실경로>#<항목 id>` 이고 값은 `<종류>:<PR>@<at>` 이다. 적은 값과 다르면 새 반영이다. 보낸 뒤에 적는다. 형식은 `skills/orch/scripts/lib/board/board-auto-notice.ts` 머리 주석이 소유한다 | 보드에 없는 항목의 값은 쓸 때 지운다 |
| `repo-visibility.json` | 저장소마다 기억한 GitHub 공개 여부 `{<공통 git 폴더의 실제 경로>: {visibility, at}}`. visibility 는 `public`, `private`, `unknown`(읽지 못함), at 은 ms 다. 비공개 낱말 검사(worker 훅, 머지 전 검사, doctor)가 쓴다. 옆 파일에 쓴 뒤 rename 한다. 형식과 기한은 `skills/orch/scripts/lib/private-words.ts` 머리 주석이 소유한다 | 지우지 않는다. 읽은 값은 1시간, `unknown` 은 10분이 지나면 다음 조회가 덮는다 |
| `cloud/` | 클라우드 세션 시작에 쓰는 파일. 셀 작업이 있는 orch 루트마다 한 파일인 `active/`, 시작 잠금 `launch.lock`, 시작용 저장소 복사본 `repos/`, 시작 스크립트에 넘기는 작업 파일 `jobs/`, 클라우드용 계정의 한도를 마지막으로 읽은 값 `limits.json`(계정 id `accountId`, 읽은 시각의 밀리초 값 `readAt`, 창마다 사용률과 초기화 시각을 담은 `windows`. 메일과 토큰은 적지 않는다). 규칙은 `skills/orch/scripts/lib/cloud/gate.ts`, `start.ts`, `limit-memory.ts` 가 소유한다 | `active/` 의 파일은 셀 작업이 없으면 루프가 지우고, `jobs/` 의 파일은 시작 스크립트가 읽고 지운다. `limits.json` 은 Orca 가 더 새로운 값을 줄 때마다 바뀌고, 지우면 Orca 가 그 계정의 값을 다시 줄 때까지 기억한 값 없이 판단한다. 폴더를 지우면 루프가 다시 적을 때까지 맥 전체의 수가 적게 세어지고, `orch worker cloud-setup` 을 다시 해야 한다 |
| `distribute/` | 넘김 장부 `ledger.json` 과 잠금 `lock`. 장부는 이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능 목록 `{id, rows: [{instance, repo, item, issue?, handoff?, recordedAt, endedAt?, endReason?}], checkedAt?}` 다. 열쇠는 `repo`(주 checkout 실경로)와 `item` 이고, 인스턴스별 상한을 모든 저장소가 함께 센다. `endReason` 은 `issue-closed`, `returned`, `record-gone` 이다. 형식과 규칙은 `skills/orch/scripts/lib/distribution/handoff-ledger.ts` 머리 주석이 소유한다 | 끝난 줄은 최근 50개만 남긴다. 장부를 잃으면 각 저장소의 상주 루프가 보낸 인계 기록으로 줄을 다시 만든다 |
| `codex-latest.json` | `orch doctor` 가 읽은 Codex CLI 최신 버전 `{version, at}`(ms). `skills/orch/scripts/doctor/codex-version.ts` 가 쓴다 | 12시간이 지나면 다음 doctor 가 다시 읽어 덮는다 |
| `session-reclaim.lock` | 대화 기록 회수 잠금. 잠금을 잡은 루프만 지운다. 값은 없고 잠금 파일만 있다 | 잠금을 놓으면 지운다. 못 잡으면 그 틱은 건너뛴다 |
| `orphan-repos.json` | 루프가 꺼진 다른 저장소를 차례로 본 기록 `{"repos": {<주 checkout 실경로>: {checked_at, skipped?}}}`. `checked_at` 은 판정을 시작한 ISO 시각, `skipped` 는 그때 건너뛴 이유다. 판정과 알린 시각은 그 저장소의 `orphans.json` 에 있다. 형식은 `skills/orch/scripts/lib/cleanup/orphan-repos.ts` 가 소유한다 | Orca 의 저장소 목록에서 빠진 저장소의 항목을 다음 차례에 지운다. 지워도 된다. 지우면 한 번 일찍 다시 본다 |
| `orphan-repos.lock` | 다른 저장소를 보는 루프를 머신에 하나로 두는 잠금. 쥔 루프의 pid 한 줄이다 | 한 차례가 끝나면 지운다. 쥔 루프가 죽었으면 다음에 온 루프가 회수한다 |
| `disk-notice.json` | 디스크 알림을 보낸 시각 `sent_at`(ms). 여유 기준 아래로 떨어진 알림의 24시간 간격에 쓴다 | 지우지 않는다. 지워지면 다음 기준 미달에서 한 번 더 보낸다. 기준 위로 올라도 시각은 남긴다 |

루프 알림은 Orca 의 Run 메일함이 소유한다. `source: orch-loop`, `kind`, `pr` payload 로 구분한다. 종류는 알림을 내는 `skills/orch/scripts/loop/steps/` 의 단계 파일과 `loop/lifecycle.ts`, `loop/model-watch.ts` 가, 전송 실패 처리는 `lib/coordinator/notice-transport.ts` 가 소유한다.
루프가 이미 처리한 완료 보고와 알린 질문의 기록은 [`notices/` 목차](#notices-이미-알린-것의-표시)의 schema 파일이 정의한다. PR 없는 작업은 띄우기 기록의 `completion: "none"` 으로 구분한다.

## 사용자 설정 파일

저장소에도 머신 폴더에도 두지 않고 사용자가 직접 관리하는 파일이다. 어느 저장소에도 커밋하지 않는다.

| 경로 | 담는 것 | 읽는 곳 |
| --- | --- | --- |
| `~/.config/orch/config.json` | 이 맥 하나의 orch 설정(머신 설정). `ORCH_MACHINE_CONFIG` 로 바꾼다. 키는 아래 표이고 `orch config <동작> --machine` 이 읽고 쓴다. 키와 검사는 `skills/orch/scripts/core/machine-config.ts` 가 소유한다 | 맥 공용 검사 대기열(`slot/heavy-slot.ts`), worker 띄우기, 상주 루프의 분배 단계(`lib/distribution/distribute.ts`), 클라우드 세션 시작과 알림(`lib/cloud/gate.ts`, `loop/steps/cloud-notices.ts`). 읽는 쪽은 자기 절만 검사해, `distribute` 절이 틀려도 `capacity` 는 그대로 읽는다. 상주 루프의 대화 기록 회수와 디스크 알림은 `machine.session_keep_days` 와 `machine.disk_free_gb` 만 읽고, 저장소 설정은 읽지 않는다 |
| `~/.config/orch/peer-boundary.json` | 두 맥 협업의 머신 정책. 옛 이름 `multi-mac.json` 은 새 이름이 없을 때만 읽는다. 홈은 `os.userInfo()` 로 정해 `HOME` 이나 작업 디렉터리로 바꾸지 못한다. 키는 아래 "두 맥 머신 정책의 키" 표다 | 두 맥 경계 훅(`skills/orch/hooks/block-cross-mac.ts`), orca 래퍼(`skills/orch/scripts/lib/multi-mac/orca`)와 점검 명령. 테스트는 `ORCH_MULTI_MAC_POLICY` 로 경로를 바꾸고, 훅은 명령 안의 이 대입을 막으며 점검 명령은 이 변수가 있으면 FAIL 을 낸다. 없거나 틀리면 교차 맥 호출을 모두 막는다. 등록하는 순서는 `orch distribute --help`, 판정은 `skills/orch/scripts/lib/distribution/multi-mac-policy.ts` 머리 주석이 소유한다 |
| `~/.config/orch/private-words.txt` | 공개 저장소에 들어가면 안 되는 낱말 목록. 한 줄에 낱말 하나이고 앞뒤 빈칸은 뺀다. 빈 줄과 `#` 로 시작하는 줄은 건너뛴다. 대소문자를 가리지 않는 부분 문자열로 찾는다 | 공개 저장소의 worker 커밋 훅, `orch queue gate` 와 머지 큐, 루프의 보류 이유 가리기, `orch doctor`(없으면 `PRIVATE-WORDS-MISSING`). 머신 정책의 `peers[].devices` 도 같은 검사에 더한다. 목록이 없거나 비었고 장치 이름도 없으면 검사하지 않는다. 동작은 [비공개 낱말 검사 설계](features/merge/private-leak-guard/design.md)가 소유한다 |

`~/.config/orch/` 에는 사용자가 쓰는 설정 말고 orch 가 쓰는 기록도 하나 둔다. 지워도 되는 값만 두는 머신 폴더(`~/.cache/orch`)와 달리, 잃으면 회수 근거가 사라지는 값이다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `docker-created/<dispatch>.json` | docker 래퍼가 그 dispatch 의 워크트리에서 만든 Docker 자원의 생성 인덱스. 머신 설정 파일(`ORCH_MACHINE_CONFIG`, 기본 `~/.config/orch/config.json`)과 같은 폴더 아래다. 필드는 `dispatch`(dispatch id), `repo`(주 checkout 실경로), `worktree`(워크트리 실경로), `daemon`(자원을 만든 Docker 데몬의 ID), `resources.containers`(컨테이너 전체 ID), `resources.images`(이미지 ID), `resources.volumes`(볼륨 이름)다. 같은 값은 한 번만 둔다. 파일 옆 잠금 안에서 다시 읽고, 임시 파일에 쓴 뒤 rename 한다. 래퍼는 docker 가 성공한 뒤에만 더한다. 정리는 지금 데몬의 ID 가 `daemon` 과 같은 인덱스만 회수하고, 다르면 파일을 그대로 둔다. 정리는 이미지를 지울 때 이 ID 와 라벨이 둘 다 있어야 지운다. 형식과 쓰기는 `skills/orch/scripts/lib/cleanup/docker-index.ts`, 회수 판정은 `skills/orch/scripts/lib/cleanup/docker.ts` 머리 주석이 소유한다 | 정리가 지웠거나 이미 없는 자원을 뺀다. 남길 자원이 없고 워크트리도 없으면 파일을 지운다. 삭제가 실패하거나 남은 컨테이너가 쓰는 자원은 남겨 다음 정리가 다시 본다 |

머신 설정의 키:

| 키 | 값 | 기본 | 뜻 |
| --- | --- | --- | --- |
| `capacity.slot_max` | 양의 안전한 정수 | 4 | 맥 공용 검사 대기열의 안전 상한. 맥 상태와 관계없이 동시에 도는 검사의 무게 합이 이 값을 넘지 않는다 |
| `capacity.worker_max` | 양의 안전한 정수 | 10(`machine.unattended` 가 참이면 3) | 맥 전체 worker 의 안전 상한. worker 띄우기(`orch worker launch`, 루프의 띄우기 대기열)가 읽는다 |
| `capacity.open_cpu` | 0 이상 100 이하의 수 | 30 | 닫힌 맥이 열리는 CPU 여유 비율(%). 환경 변수 `ORCH_CAPACITY_OPEN_CPU`, 이 키, 기본값 순서로 읽는다. 최근 1분 동안 노는 CPU 가 이 값 이상이어야 검사 대기열이 열린다. worker 띄우기는 이 값을 보지 않는다 |
| `capacity.close_cpu` | 0 이상 100 이하의 수 | 15 | 열린 맥이 닫히는 CPU 여유 비율(%). 환경 변수 `ORCH_CAPACITY_CLOSE_CPU`, 이 키, 기본값 순서로 읽는다. 열림 기준(`capacity.open_cpu`)보다 작아야 한다. 같거나 크면 `orch config set` 이 거절하고, 파일을 직접 고쳐 그렇게 되면 읽는 쪽이 한 번 알리고 두 기준 모두 기본값을 쓴다. `orch doctor` 는 `INVALID-CONFIG <파일 경로> <이유>` 로 알린다. 한쪽만 적으면 다른 쪽은 기본값으로 비교한다 |
| `capacity.min_mem` | 5 이상 100 이하의 수 | 35 | 검사와 worker 를 시작할 메모리 free 의 최소 비율(%). 환경 변수 `ORCH_CAPACITY_MEM`, 이 키, 기본값 순서로 읽는다. 검사 대기열의 열림과 닫힘, worker 띄우기, 메모리 대기(`orch slot mem`)가 함께 쓴다. 메모리 대기의 `EASY_FREE_PCT` 기본값은 이 값보다 2 높다. 범위를 벗어나면 `orch config set` 이 거절하고, 파일을 직접 고쳐 그렇게 되면 읽는 쪽이 한 번 알리고 기본값을 쓴다 |
| `capacity.launch_cpu` | 0 이상 100 이하의 수 | 없음(CPU 를 보지 않음) | worker 띄우기가 기다리는 최소 CPU 여유 비율(%). 값이 있으면 CPU 여유가 그보다 작을 때 띄우기가 대기 목록에서 기다린다. 없으면 메모리 free, 상한, 증원 간격, 차례만 본다. 검사 대기열은 이 값을 읽지 않는다 |
| `capacity.grow_interval_sec` | 양의 안전한 정수 | 120 | 맥 전체 worker 수를 늘리는 띄우기 하나 뒤 다음 증원까지 기다리는 초. worker 띄우기가 읽는다. 검사 대기열의 증원 간격은 이 키와 관계없이 2분이다 |
| `machine.unattended` | bool | false | 이 머신이 사람이 없는 원격 인스턴스인지. 참이면 `capacity.worker_max` 의 기본값이 3 이고, 코디네이터는 `orch relay --help` 대로 사용자 결정 질문과 확인 요청을 `orch relay ask` 로 그 기능을 넘긴 맥에 전한다. 비공개 낱말 목록이 없으면 질문 전달, 되돌림의 push 와 인계 요약, 이슈 만들기를 하지 않는다. `orch config set machine.unattended true --machine` 으로 적는다 |
| `machine.session_keep_days` | 양의 안전한 정수, 또는 JSON `false` | 14 | 상주 루프가 orch 워크트리 대화 기록을 지우기 전에 두는 보관 일수. `false` 면 지우지 않는다. `0` 은 거절한다 |
| `machine.disk_free_gb` | 0 이상의 유한한 수 | 50 | 홈 폴더 여유 알림 기준(GB, 1024^3). `0` 이면 여유가 음수가 될 수 없어 알림이 나가지 않는다. 음수는 거절한다 |
| `cloud.account` | Orca 의 Claude 계정 id | 없음(클라우드에서 시작하지 않음) | 클라우드 세션을 시작할 계정. 바꾸면 `orch worker cloud-setup` 을 다시 한다 |
| `cloud.max` | 양의 안전한 정수 | 2 | 맥 전체에서 동시에 도는 클라우드 작업 수의 상한 |
| `cloud.waiting_max` | 양의 안전한 정수 | 12 | 시작한 지 10분이 지나지 않아 첫 신호를 기다리는 세션을 쌓아 둘 수. 차면 줄어들 때까지 새로 시작하지 않는다. `cloud.max` 가 더 작으면 그 값이 먼저 막는다 |
| `cloud.weekly_limit` | 0 이상 100 이하의 수 | 80 | 그 계정의 주간 사용량(%)이 이 값을 넘으면 시작하지 않는다 |
| `cloud.deadline_min` | 양의 안전한 정수 | 60 | 시작한 뒤 이 분 안에 PR 이 없으면 `CLOUD-OVERDUE` 로 알린다 |
| `distribute.instances` | `[{"id", "max", "unattended"}]` | 없음(넘기지 않고 받기만 함) | 기다리는 기능을 넘길 인스턴스. 적은 순서가 우선순위다. `id` 는 머신 정책의 `peers[].id`, `max` 는 그 인스턴스로 넘겨 두고 끝나지 않은 기능 수의 상한(양의 안전한 정수, 기본 2)이다. `unattended` 는 쓰지 않는 키다. 적혀 있어도 bool 이면 받고 무시한다. 사람이 없는 인스턴스에도 기능 단계와 관계없이 넘기고, 그 인스턴스의 질문은 맥으로 전해진다. `orch config set distribute.instances '<JSON>' --json --machine` 으로 적는다 |
| `distribute.wait_min` | 양의 안전한 정수 | 10 | 대기 목록에 등록한 때부터 넘기기까지 기다리는 분 |

두 맥 머신 정책의 키:

| 키 | 값 | 뜻 |
| --- | --- | --- |
| `version` | 1 | 형식 버전 |
| `role` | `personal` 이나 `company` | 이 맥의 역할 |
| `owner` | GitHub 소유자 이름 | 이 소유자의 저장소는 비공개여도 협업한다. 다른 소유자의 저장소는 공개일 때만 허용한다 |
| `self` | `{"id", "name"}`, 선택 | 이 맥. `id` 는 상대 맥이 `peers[].id` 로 적는 안정 환경 id, `name` 은 맡음 댓글과 보드에 보일 이름이다. 맡음과 인계에만 쓰고, 없으면 그 명령이 설정 안내를 낸다. 경계 판정은 이 칸을 읽지 않는다 |
| `peers` | `[{"id", "names", "addresses", "devices"}]` | 보호할 상대 맥. `id` 는 안정 환경 id, `names` 는 지금과 예전 Orca 환경 이름, `addresses` 는 원격 셸에서 막을 주소와 호스트 별칭이다. `devices`(선택)는 Orca 가 그 상대에서 온 메시지의 보낸 쪽 뒤에 붙이는 장치 이름 목록이고, `match: "environment"` 규칙의 상대에는 꼭 둔다. 공개 저장소의 비공개 낱말 검사도 이 장치 이름을 낱말로 본다 |
| `repos` | `[{"repo", "peer", "coordinators"}]` 또는 `[{"repo", "peer", "match": "environment"}]` | 허용 저장소. `repo` 는 GitHub `owner/name`, `peer` 는 `peers` 의 `id`, `coordinators` 는 그 저장소에서 보낼 수 있는 상대 코디네이터 주소다. 한 저장소에 상대가 여럿이면 상대마다 한 줄씩 적고, 판정은 `--on` 이 가리키는 상대의 줄로 한다. `coordinators` 대신 `match: "environment"` 를 두면 그 상대를 터미널 주소가 아니라 환경과 장치 이름으로 알아본다. 보낼 때는 `--to` 가 저장소 설정에 지금 적힌 주소인지만 보고, 받을 때는 보낸 쪽 장치가 `devices` 에 있는지 본다. 사람 없이 다시 뜨는 상대(홈서버)에 쓴다. 둘을 함께 두지 않는다 |
