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

`store/` 로 시작하는 경로는 orch 루트의 상태 파일이다. 폴더마다 절을 나눈다. "그 밖의 파일" 의 경로도 orch 루트 기준이고, `.orch/board.json` 만 Git 작업 트리 기준이다. 옛 배치의 자리는 [orch 루트에 더하는 파일](#orch-루트에-더하는-파일)의 설명을 따른다.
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
| `store/workers/branch-writes/<브랜치 식별자>.json` | 브랜치별 담당, 인계와 배정별 PR 생성 결과, 보낸 요청의 처리 상태를 기록한다. | [`write-record.schema.ts`](../skills/orch/scripts/lib/pr/write-record.schema.ts) |
| `store/workers/cloud-sessions.json` | 클라우드 작업의 제공자, 상태, PR과 알림, Claude 세션 주소와 추가 지시, Codex 실행 결과와 답의 설명, PR 생성 시도, 인계를 기록한다. | [`cloud-sessions.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-sessions.schema.ts) |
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
| `store/workers/temp-lifecycle-started` | 작업별 임시 폴더를 처음 발급할 때 등록부 유실을 알아볼 빈 표지를 만든다. | [`temp-lifecycle-started.schema.ts`](../skills/orch/scripts/lib/cleanup/temp-lifecycle-started.schema.ts) |
| `store/workers/temp-lifecycle/registry.json` | 작업별 임시 폴더의 발급과 소유, 실물 표식, 사용과 예약 세대, 정리할 항목의 신원과 해시, 보관할 Git 객체, 삭제 순서와 다음 위치, 완료 상태와 계정 배정 번호, 보류 사유, 재확인 시점, 알림 성공 여부를 기록한다. | [`temp-lifecycle.schema.ts`](../skills/orch/scripts/lib/cleanup/temp-lifecycle.schema.ts) |
| `store/workers/temp-worktrees/<이름>.json` | `orch worktree temp-add` 로 만든 임시 워크트리를 누가 무엇에 쓰려고 어느 커밋으로 만들었고 언제 끝나는지 적는다. | [`temp-worktrees.schema.ts`](../skills/orch/scripts/lib/cleanup/temp-worktrees.schema.ts) |
| `store/workers/verify-worktrees/<이름>.json` | 검증 하위 에이전트가 `orch worktree verify-add` 로 만든 워크트리를 누가 언제 어느 커밋으로 만들었는지 적는다. | [`verify-worktrees.schema.ts`](../skills/orch/scripts/lib/cleanup/verify-worktrees.schema.ts) |
| `store/workers/work-assignments.json` | 저장소 안의 작업마다 최초 배정과 당시 크기, 그 작업을 맡은 Orca Task 와 dispatch 를 배열로 보존한다. | [`work-assignments.schema.ts`](../skills/orch/scripts/lib/launch/work-assignments.schema.ts) |

### `merge/` 머지 큐와 PR 추적

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/merge/adr-reservations.json` | 브랜치마다 예약한 ADR 번호를 적어 두 worker 가 같은 번호로 문서를 만들지 않게 한다. | [`adr-reservations.schema.ts`](../skills/orch/scripts/lib/pr/adr-reservations.schema.ts) |
| `store/merge/auto-merge.json` | 상주 루프의 자동 머지가 PR 마다 준비를 본 시각, 이미 걸거나 알린 것, 지금 도는 큐와 그 큐에 넘긴 PR 을 적는다. | [`auto-merge.schema.ts`](../skills/orch/scripts/loop/steps/auto-merge.schema.ts) |
| `store/merge/auto-merge/<YYYYMMDDTHHMMSSZ>.log` | 자동 머지 단계가 띄운 `merge-with-finish` 의 출력이다. | [`auto-merge-log.schema.ts`](../skills/orch/scripts/loop/steps/auto-merge-log.schema.ts) |
| `store/merge/batches/<묶음 id>.json` | 여러 PR 을 한 번의 CI 로 머지하려고 맡긴 PR 들의 HEAD, 남은 검사 순서, 지금 묶음의 단계와 남은 뒤처리를 적는다. | [`batches.schema.ts`](../skills/orch/scripts/core/batches.schema.ts) |
| `store/merge/bot-prs.json` | 상주 루프가 머지 큐에 넣은 봇 PR 과 그 큐의 결과를 적어 같은 HEAD 를 다시 넣거나 두 번 알리지 않게 한다. | [`bot-prs.schema.ts`](../skills/orch/scripts/loop/steps/bot-prs.schema.ts) |
| `store/merge/bot-prs/<YYYYMMDDTHHMMSSZ>.log` | 봇 PR 단계가 띄운 `merge-with-finish` 의 출력이다. | [`bot-prs-log.schema.ts`](../skills/orch/scripts/loop/steps/bot-prs-log.schema.ts) |
| `store/merge/bot-review-requests/<키>` | PR 마다 봇 리뷰를 마지막으로 요청한 HEAD 를 적어 댓글 조회가 늦어도 같은 HEAD 에 두 번 요청하지 않게 한다. | [`bot-review-requests.schema.ts`](../skills/orch/scripts/lib/review/bot-review-requests.schema.ts) |
| `store/merge/external-prs.json` | 감시하는 외부 기여자의 PR 마다 마지막으로 알린 커밋과 답글을 적어 새 커밋과 새 답글만 알리게 한다. | [`external-prs.schema.ts`](../skills/orch/scripts/loop/steps/external-prs.schema.ts) |
| `store/merge/finish-rerun/<PR>` | 도는 머지 뒤 마무리에게 끝날 때 한 번 더 돌라고 청하는 빈 표지다. | [`finish-rerun.schema.ts`](../skills/orch/scripts/lib/queue/finish-rerun.schema.ts) |
| `store/merge/finish-started/<PR>` | 그 PR 의 머지 뒤 마무리가 돈 적이 있다는 표시다. | [`finish-started.schema.ts`](../skills/orch/scripts/lib/queue/finish-started.schema.ts) |
| `store/merge/finish-wait/<PR>` | 큐가 머지를 기다리는 동안 시작 파일을 가리킨다. | [`finish-wait.schema.ts`](../skills/orch/scripts/lib/queue/finish-wait.schema.ts) |
| `store/merge/gate-activity/<pid>.json` | 머지 전 검사(`orch queue gate --wait`)가 지금 CI 나 리뷰를 기다리는 터미널을 적어 보드가 그 worker 를 작업 중이 아니라 대기로 보이게 한다. | [`gate-activity.schema.ts`](../skills/orch/scripts/lib/queue/gate-activity.schema.ts) |
| `store/merge/gate-waits/<키>.json` | 머지 전 검사(`orch queue gate --wait`)가 한 번의 대기 한도에서 멈췄을 때 그때까지 기다린 시간을 적어, 다시 부른 검사가 같은 HEAD 의 대기를 이어 가게 한다. | [`gate-waits.schema.ts`](../skills/orch/scripts/queue/steps/gate-waits.schema.ts) |
| `store/merge/hook-update-limit.json` | before-merge 핸들러의 base 합치기 요청이 한도를 넘어 머지 큐가 보류한 PR 을 적어, 상주 루프가 같은 HEAD 를 다시 걸거나 최신화하지 않게 한다. | [`hook-update-limit.schema.ts`](../skills/orch/scripts/lib/queue/hook-update-limit.schema.ts) |
| `store/merge/landed-commits.json` | 기준 브랜치의 커밋을 넣은 PR 과 그 PR 의 커밋을 만든 GitHub 계정을 적어, 같은 커밋을 GitHub 에 다시 묻지 않게 한다. | [`landed-commits.schema.ts`](../skills/orch/scripts/lib/verification/landed-commits.schema.ts) |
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
| `store/merge/routing-retry/<PR>.json` | 머지 뒤 마무리의 시작 시각과 회차를 적고, 단일 로컬 배정의 종료 확인 뒤 GitHub 한도로 빠진 이력의 재시도 근거를 남긴다. | [`routing-retry.schema.ts`](../skills/orch/scripts/lib/queue/routing-retry.schema.ts) |
| `store/merge/unread-holds.json` | 처음 확인한 뒤 올라온 커밋을 아무도 읽지 않아 머지 큐가 보류한 PR 을 적어, 그 HEAD 의 리뷰가 생기거나 사람이 다시 걸 때까지 상주 루프가 걸지 않게 한다. | [`unread-hold.schema.ts`](../skills/orch/scripts/lib/queue/unread-hold.schema.ts) |
| `store/merge/verification-holds.json` | 머지 큐가 독립 검증이나 로컬에서 고치는 중인 변경 때문에 뺀 PR 을 적어 이유가 풀리면 자동 머지가 같은 HEAD 를 다시 걸게 한다. | [`verification-holds.schema.ts`](../skills/orch/scripts/lib/verification/verification-holds.schema.ts) |
| `store/merge/verifications/<키>.json` | 독립 검증의 요청, 담당자, 결과와 머지 시도를 HEAD 브랜치마다 일어난 순서대로 적는다. | [`verifications.schema.ts`](../skills/orch/scripts/core/verifications.schema.ts) |

### `notices/` 이미 알린 것의 표시

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/notices/address-notice.json` | 코디네이터 터미널이 바뀐 것을 어느 상대 인스턴스에 알렸는지 적어 같은 터미널을 두 번 알리지 않게 한다. | [`address-notice.schema.ts`](../skills/orch/scripts/lib/distribution/address-notice.schema.ts) |
| `store/notices/approval-expired.json` | 상주 루프가 `APPROVAL-EXPIRED` 알림을 이미 보낸 승인 카드를 적어 같은 카드를 두 번 알리지 않게 한다. | [`approval-expired.schema.ts`](../skills/orch/scripts/loop/steps/approval-expired.schema.ts) |
| `store/notices/board-stale-notified.json` | 보드 동기화가 `갱신 필요` 로 이미 알린 단계를 적어 같은 항목, 단계, PR, 글을 동기화마다 다시 알리지 않게 한다. | [`board-stale-notified.schema.ts`](../skills/orch/scripts/lib/board/board-stale-notified.schema.ts) |
| `store/notices/decision-pending/<Run>.json` | 사용자 결정 가운데 코디네이터에게 이미 알린 것과 실패한 알림을 다시 낼 시각을 Run 마다 적는다. | [`decision-pending.schema.ts`](../skills/orch/scripts/lib/coordinator/decision-pending.schema.ts) |
| `store/notices/decision-pending/panel-replies/<질문 해시>.json` | 작업보드에서 원래 반장에게 보낸 답변의 발송 번호와 수신 여부를 질문별로 적는다. | [`panel-replies.schema.ts`](../skills/orch/scripts/lib/coordinator/panel-replies.schema.ts) |
| `store/notices/done-seen/<Run>.json` | 상주 루프가 Run 마다 이미 처리한 완료 보고와, 그 보고로 알리거나 worker 에게 되돌린 dispatch 를 적는다. | [`done-seen.schema.ts`](../skills/orch/scripts/loop/done-seen.schema.ts) |
| `store/notices/finish-missing.json` | 머지 뒤 마무리가 빠졌다고 `FINISH-MISSING` 으로 이미 알린 PR 을 적어 같은 PR 을 두 번 알리지 않게 한다. | [`finish-missing.schema.ts`](../skills/orch/scripts/loop/steps/finish-missing.schema.ts) |
| `store/notices/merged-notified.json` | 열린 PR 목록에서 사라진 내 PR 마다 worker 에게 머지를 알린 결과와, 머지한 뒤 같은 브랜치에 올라온 커밋을 알린 결과를 적어 다시 알리지 않게 한다. | [`merged-notified.schema.ts`](../skills/orch/scripts/loop/steps/merged-notified.schema.ts) |
| `store/notices/notice-digest/<Run>.json` | 바로 보내지 않는 루프 알림을 Run 마다 모아 두었다가 주기마다 `DIGEST` 하나로 보내는 대기 목록이다. | [`notice-digest.schema.ts`](../skills/orch/scripts/lib/coordinator/notice-digest.schema.ts) |
| `store/notices/notice-digest/<Run>.network.json` | GitHub 조회가 연결 장애로 실패하고 있는 호스트를 적어 `NETWORK-DOWN` 과 `NETWORK-UP` 을 장애마다 한 번만 알리게 한다. | [`network-outages.schema.ts`](../skills/orch/scripts/lib/coordinator/network-outages.schema.ts) |
| `store/notices/notify-conflicts.json` | base 와 충돌한다고 이미 알린 PR 을 HEAD 와 충돌 파일마다 적어 같은 충돌을 두 번 알리지 않게 한다. | [`notify-conflicts.schema.ts`](../skills/orch/scripts/lib/pr/notify-conflicts.schema.ts) |
| `store/notices/orphan-removed.json` | 루프가 꺼진 저장소에서 다른 저장소의 루프가 지운 것 가운데, 그 저장소의 메인 코디네이터에게 아직 알리지 못한 것을 적는다. | [`orphan-removed.schema.ts`](../skills/orch/scripts/lib/cleanup/orphan-removed.schema.ts) |
| `store/notices/orphans.json` | 주인 없이 남은 워크트리와 브랜치, 임시 워크트리마다 판정과, 처음 본 시각, 알린 시각, 지울 예정 시각을 적고, 남김 표시마다 표시한 때와 알린 시각을 적는다. | [`orphans.schema.ts`](../skills/orch/scripts/lib/cleanup/orphans.schema.ts) |
| `store/notices/orphans.lock` | 루프와 수동 정리가 `orphans.json` 을 동시에 쓰지 않게 하는 잠금이다. | [`orphans-lock.schema.ts`](../skills/orch/scripts/lib/cleanup/orphans-lock.schema.ts) |
| `store/notices/questions-closed.json` | dispatch 가 끝나 답할 곳이 없는 질문을 판정 근거와 함께 적어 다시 알리지 않게 한다. | [`questions-closed.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-closed.schema.ts) |
| `store/notices/questions-seen.json` | worker 의 질문을 코디네이터에게 마지막으로 알린 시각을 적어, 답이 없을 때만 정한 간격으로 다시 알리게 한다. | [`questions-seen.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-seen.schema.ts) |
| `store/notices/queue-dropped.json` | 머지 큐가 뺀 PR 가운데 루프 로그에 옮기고 `QUEUE-DROPPED` 로 알린 것을 적어 같은 이유를 두 번 알리지 않게 한다. | [`queue-dropped.schema.ts`](../skills/orch/scripts/loop/steps/queue-dropped.schema.ts) |
| `store/notices/queue-stuck.json` | 상주 루프가 `QUEUE-STUCK` 으로 이미 알린 멈춘 머지 큐를 적어 같은 멈춤을 두 번 알리지 않게 한다. | [`queue-stuck.schema.ts`](../skills/orch/scripts/loop/steps/queue-stuck.schema.ts) |
| `store/notices/remote-branches-notified.json` | 오래 남은 원격 브랜치에서 마지막으로 알린 끝 커밋을 이름별로 적는다. | [`remote-branches-notified.schema.ts`](../skills/orch/scripts/lib/cleanup/remote-branches-notified.schema.ts) |
| `store/notices/stuck-prs.json` | 상주 루프가 `STUCK-PRS` 로 이미 알린 멈춘 PR 을 적어 루프가 다시 떠도 같은 PR 을 같은 이유로 다시 알리지 않게 한다. | [`stuck-prs.schema.ts`](../skills/orch/scripts/core/stuck-prs.schema.ts) |
| `store/notices/takeover-notice.json` | 메인을 넘겨받은 뒤 옛 Run 에 남은 worker 를 `OLD-RUN-WORKER` 로 마지막으로 알린 내용의 지문을 적어 같은 목록을 두 번 알리지 않게 한다. | [`takeover-notice.schema.ts`](../skills/orch/scripts/loop/takeover-notice.schema.ts) |
| `store/notices/test-times-notified.json` | 테스트 시간 기록이 CI 를 마지막으로 조회한 시각과 알림을 보낸 시각, 아직 보내지 못한 알림을 적는다. | [`test-times-notified.schema.ts`](../skills/orch/scripts/lib/records/test-times-notified.schema.ts) |
| `store/notices/unanswered/<Run>.json` | 오래 답하지 않은 기술 질문의 묶음을 Run 마다 적어 묶음이 바뀔 때만 `UNANSWERED` 를 알리게 한다. | [`unanswered.schema.ts`](../skills/orch/scripts/loop/steps/unanswered.schema.ts) |
| `store/notices/verification-notices.json` | 상주 루프가 보낸 독립 검증 보류 알림과 선택 알림을 적어 같은 알림을 다시 보내지 않게 한다. | [`verification-notices.schema.ts`](../skills/orch/scripts/loop/steps/verification-notices.schema.ts) |
| `store/notices/wait-important-lost.json` | 끊긴 worker 의 dispatch 가운데 이미 알렸거나 알리지 않기로 한 것을 적어 `WORKER-LOST` 를 두 번 보내지 않게 한다. | [`wait-important-lost.schema.ts`](../skills/orch/scripts/lib/worker/wait-important-lost.schema.ts) |

### `board/` 보드, 요청, 인계

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `store/board/approvals.json` | 사용자의 승인을 기다리는 카드와 끝난 카드의 이력을 적는다. | [`approvals.schema.ts`](../skills/orch/scripts/core/approvals.schema.ts) |
| `store/board/board-checks.json` | 보드 단계에 붙인 배포 뒤 확인마다 배포를 본 시각과 마지막 실행 결과, 알림과 통과 여부를 적는다. | [`board-checks.schema.ts`](../skills/orch/scripts/lib/advance/board-checks.schema.ts) |
| `store/board/board-follow.json` | 다른 세션이 머지한 PR 을 보드 항목에 연결할지 판정한 결과를 항목과 PR 마다 적는다. | [`board-follow.schema.ts`](../skills/orch/scripts/lib/board/board-follow.schema.ts) |
| `store/board/board-tidy.json` | 아침 보드 정리가 합치고 닫은 항목의 전후 사본과 사용자에게 보인 묶음 제안을 적는다. | [`board-tidy.schema.ts`](../skills/orch/scripts/lib/board/board-tidy.schema.ts) |
| `store/board/board-unmatched.json` | 머지됐지만 보드 단계에 맞추지 못한 PR 과, 단계가 기다리는데 머지 없이 닫혔거나 머지됐는데 wait 표시를 떼지 못한 PR 을 항목마다 적고 알린 시각을 남긴다. | [`board-unmatched.schema.ts`](../skills/orch/scripts/lib/board/board-unmatched.schema.ts) |
| `store/board/distribute.json` | 상주 루프의 분배 단계가 저장소마다 기억하는 마지막으로 알린 설정 문제와 맞춘 넘김 장부를 적는다. | [`distribute.schema.ts`](../skills/orch/scripts/lib/distribution/distribute.schema.ts) |
| `store/board/fix-drafts.json` | `orch worker send --fix-pr` 가 수정이 끝날 때까지 Draft 로 둔 PR 을 적는다. | [`fix-drafts.schema.ts`](../skills/orch/scripts/lib/board/fix-drafts.schema.ts) |
| `store/board/followups.json` | 옛 마무리가 옮긴 기능 PR 의 배포 뒤 할 일과 배포 확인, 알림, 끝남을 적는다. | [`followups.schema.ts`](../skills/orch/scripts/core/followups.schema.ts) |
| `store/board/handoffs/<인계 번호>.json` | 맥 사이에 보내거나 받은 인계 하나의 상태와 상대, 브랜치, 다시 보내기와 가져오기 시각을 적는다. | [`handoff.schema.ts`](../skills/orch/scripts/lib/distribution/handoff.schema.ts) |
| `store/board/handoffs/noticed.json` | 거절했지만 읽은 것으로 적지 않은 인계, 질문 전달, 주소 변경 메시지 가운데 이미 알린 것의 id 를 적는다. | [`handoff-noticed.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-noticed.schema.ts) |
| `store/board/handoffs/seen.json` | `orch board handoff --sync` 가 처리를 끝낸 인계 메시지와 질문 전달 메시지의 id 를 적는다. | [`handoff-seen.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-seen.schema.ts) |
| `store/board/issue-compare.json` | 이슈의 끝나는 조건과 머지된 PR 을 대조하라고 메인 세션에 보낸 자료와, 코드의 검사를 통과한 답을 적는다. | [`issue-compare.schema.ts`](../skills/orch/scripts/lib/board/issue-compare.schema.ts) |
| `store/board/issue-conditions.json` | 이슈의 조건으로 닫기를 시작해도 된다는 사용자의 첫 답과, 이슈 본문의 체크를 넣고 뺀 기록, 덮은 글을 되살린 개정, 고치는 동안 단 짧은 맡음 댓글을 적는다. | [`issue-check.schema.ts`](../skills/orch/scripts/lib/board/issue-check.schema.ts) |
| `store/board/issues.json` | 보드 항목과 GitHub 이슈의 연결, 이슈를 닫은 기록, 이슈 기능을 켜기 전부터 있던 항목을 적는다. | [`issues.schema.ts`](../skills/orch/scripts/lib/board/issues.schema.ts) |
| `store/board/refresh-summary.json` | 마지막 보드 새로 고침이나 대조 답이 끝난 때와 바꾼 수, 확인할 것의 수, 실패 이유를 적는다. | [`refresh-summary.schema.ts`](../skills/orch/scripts/lib/board/refresh-summary.schema.ts) |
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
| `store/records/orphan-history.jsonl` | 주인 없는 워크트리와 브랜치 가운데 지운 것과, 지울 예정이었다가 주인이 생기거나 내용이 바뀐 것, 조건이 차서 남김 표시를 푼 것을 한 줄씩 덧붙인다. | [`orphan-history.schema.ts`](../skills/orch/scripts/lib/cleanup/orphan-history.schema.ts) |
| `store/records/remote-branches-history.jsonl` | 삭제한 원격 브랜치의 이름과 끝 커밋, 복원 명령을 한 줄씩 덧붙인다. | [`remote-branches-history.schema.ts`](../skills/orch/scripts/lib/cleanup/remote-branches-history.schema.ts) |
| `store/records/remote-runs.jsonl` | 무거운 검사를 원격 호스트로 보낸 시도를 한 줄씩 덧붙인다. | [`remote-runs.schema.ts`](../skills/orch/scripts/slot/remote-runs.schema.ts) |
| `store/records/routing-closed.json` | 처리 기록 훑기가 실행과 브랜치마다 읽은 닫힌 PR 목록을 기억한다. | [`routing-closed.schema.ts`](../skills/orch/scripts/lib/usage/routing-closed.schema.ts) |
| `store/records/routing-corrections.json` | 한 번 읽은 후속 PR 의 수정이나 되돌림 커밋 글을 PR 번호마다 적어 다시 읽지 않게 한다. | [`routing-corrections.schema.ts`](../skills/orch/scripts/lib/usage/routing-corrections.schema.ts) |
| `store/records/routing-log.jsonl` | worker 와 클라우드 세션이 만든 PR 이 머지되거나 닫힐 때 실행, 리뷰, 토큰, 대기 시간의 실측을 한 줄씩 적는다. | [`routing-log.schema.ts`](../skills/orch/scripts/lib/usage/routing-log.schema.ts) |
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
| `~/.cache/orch/board-auto-notified.json` | 보드 항목에 자동으로 반영한 일을 알린 기록을 적어 같은 반영을 한 번만 알리게 한다. | [`board-auto-notified.schema.ts`](../skills/orch/scripts/lib/board/board-auto-notified.schema.ts) |
| `~/.cache/orch/board-refresh/<보드 해시>/<저장소 해시>/round.json` | 같은 보드와 저장소에서 진행 중인 동기화 단계나 끝난 회차의 요약, 미확인 대상과 마지막 확인 시각을 공유한다. | [`refresh-round.schema.ts`](../skills/orch/scripts/lib/board/refresh-round.schema.ts) |
| `~/.cache/orch/board-refresh/<보드 해시>/<저장소 해시>/state.json` | 저장 보드별 마지막 조회와 남은 페이지, 외부 업무 상태, 후보별 전달 결과, 이슈의 조건으로 닫을 목록을 기록한다. | [`refresh-state.schema.ts`](../skills/orch/scripts/lib/board/refresh-state.schema.ts) |
| `~/.cache/orch/capacity/last.json` | 3초 안에 다시 부른 쪽이 재지 않고 쓰는 직전 맥 상태 판단이다. | [`capacity-last.schema.ts`](../skills/orch/scripts/lib/machine/capacity-last.schema.ts) |
| `~/.cache/orch/capacity/lock` | 맥 상태 판단의 파일을 한 프로세스만 고치게 하는 잠금이다. | [`capacity-lock.schema.ts`](../skills/orch/scripts/lib/machine/capacity-lock.schema.ts) |
| `~/.cache/orch/capacity/log-pruned` | 맥 상태 판단 기록 `log.jsonl` 을 마지막으로 정리한 시각이다. | [`capacity-log-pruned.schema.ts`](../skills/orch/scripts/lib/machine/capacity-log-pruned.schema.ts) |
| `~/.cache/orch/capacity/log.jsonl` | 맥 상태를 판단할 때마다 CPU 여유, 메모리 free 와 그 값이 나온 계정 한도, 1분 load, 상태를 한 줄씩 남긴 기록이다. | [`capacity-log.schema.ts`](../skills/orch/scripts/lib/machine/capacity-log.schema.ts) |
| `~/.cache/orch/capacity/samples.json` | 맥 상태를 판단할 때 CPU 여유를 세는 최근 3분의 CPU 누적 시간 표본이다. | [`capacity-samples.schema.ts`](../skills/orch/scripts/lib/machine/capacity-samples.schema.ts) |
| `~/.cache/orch/capacity/state.json` | 이 맥이 새 검사를 받을 수 있는지(열림과 닫힘) 마지막으로 판단한 상태다. | [`capacity-state.schema.ts`](../skills/orch/scripts/lib/machine/capacity-state.schema.ts) |
| `~/.cache/orch/cloud/active/<해시>.json` | 동시 수에 셀 클라우드 작업이 있는 orch 루트 하나를 적어, 이 맥의 모든 저장소가 그 수를 함께 센다. | [`cloud-active.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-active.schema.ts) |
| `~/.cache/orch/cloud/codex-result-reasons/<저장소 해시>/<작업 번호>.log` | Codex 중단과 결정 요청의 사유에서 환경 값과 식별자를 가린 뒤 최대 512자로 줄여 맥에만 남기고 알림과 cloud-list 는 120자까지 보인다. | [`codex-result-reason.schema.ts`](../skills/orch/scripts/lib/cloud/codex-result-reason.schema.ts) |
| `~/.cache/orch/cloud/codex-start-errors/<저장소 해시>.log` | Codex가 스레드 생성 신호 없이 끝났을 때의 짧은 stderr를 맥에만 보관한다. | [`codex-start-error.schema.ts`](../skills/orch/scripts/lib/cloud/codex-start-error.schema.ts) |
| `~/.cache/orch/cloud/codex/<저장소 해시>/<작업 번호>.json` | 맥에만 Codex 스레드 식별자를 두고 저장소의 Codex 작업이 모두 끝나면 다음 동기화에서 폴더째 지운다. | [`codex-thread.schema.ts`](../skills/orch/scripts/lib/cloud/codex-thread.schema.ts) |
| `~/.cache/orch/cloud/jobs/<작업 id>.json` | 클라우드 세션을 시작하는 스크립트에 넘기는 실행 폴더, 계정 폴더, claude 인자다. | [`cloud-job.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-job.schema.ts) |
| `~/.cache/orch/cloud/launch.lock` | 이 맥의 모든 저장소가 클라우드 동시 수를 세고 자리를 잡는 일을 한 번에 하나씩 하게 하는 잠금이다. | [`cloud-launch-lock.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-launch-lock.schema.ts) |
| `~/.cache/orch/cloud/limits.json` | 클라우드용 계정의 사용 한도를 마지막으로 읽은 값이라, Orca 가 그 계정의 값을 잊었을 때 대신 쓴다. | [`cloud-limits.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-limits.schema.ts) |
| `~/.cache/orch/cloud/repos/<소유자>__<저장소>/` | 클라우드 세션을 시작하고 도는 세션에 글을 보낼 때 claude 를 부르는 저장소 복사본이다. | [`cloud-repos.schema.ts`](../skills/orch/scripts/lib/cloud/cloud-repos.schema.ts) |
| `~/.cache/orch/codex-cap.json` | 마지막으로 읽은 Codex 주간 사용량과, 설정 상한(`limits.codex_weekly`)을 두고 보낸 알림을 적어 이 컴퓨터의 루프와 명령이 함께 쓴다. | [`codex-cap.schema.ts`](../skills/orch/scripts/lib/accounts/codex-cap.schema.ts) |
| `~/.cache/orch/codex-latest.json` | `orch doctor` 가 GitHub 에서 읽은 Codex CLI 최신 버전을 적어 스킬을 열 때마다 네트워크를 부르지 않게 한다. | [`codex-latest.schema.ts`](../skills/orch/scripts/doctor/codex-latest.schema.ts) |
| `~/.cache/orch/disk-notice.json` | 디스크 알림을 보낸 시각과 컨테이너 디스크 회수 상태를 머신 공용으로 기록한다. | [`disk-notice.schema.ts`](../skills/orch/scripts/loop/steps/disk-notice.schema.ts) |
| `~/.cache/orch/distribute/ledger.json` | 이 맥이 다른 인스턴스로 넘겨 두고 끝나지 않은 기능을 적어 인스턴스마다의 상한을 모든 저장소가 함께 센다. | [`handoff-ledger.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-ledger.schema.ts) |
| `~/.cache/orch/distribute/lock` | 넘김 장부를 한 번에 한 프로세스만 고치게 하는 잠금이다. | [`handoff-ledger-lock.schema.ts`](../skills/orch/scripts/lib/distribution/handoff-ledger-lock.schema.ts) |
| `~/.cache/orch/folder-ignored-sessions.json` | 작업 폴더를 옮길 때 옛 버전으로 세지 않기로 한 세션의 pid 와 시작 시각을 적는다. | [`folder-ignored.schema.ts`](../skills/orch/scripts/lib/layout/folder-ignored.schema.ts) |
| `~/.cache/orch/folder-repos.json` | Orca 에 등록하지 않았어도 작업 폴더를 옮길 저장소의 주 checkout 경로를 적는다. | [`folder-repos.schema.ts`](../skills/orch/scripts/lib/layout/folder-repos.schema.ts) |
| `~/.cache/orch/github/budget-headers.json` | 실제 조회의 응답 헤더로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 5분 동안 나눠 쓰게 한다. | [`gh-budget-headers.schema.ts`](../skills/orch/scripts/lib/github/gh-budget-headers.schema.ts) |
| `~/.cache/orch/github/budget.json` | `gh api rate_limit` 로 읽은 남은 GitHub 한도를 이 머신의 orch 프로세스가 1분 동안 나눠 쓰게 한다. | [`gh-budget.schema.ts`](../skills/orch/scripts/lib/github/gh-budget.schema.ts) |
| `~/.cache/orch/github/counters.json` | GitHub 응답 헤더로 배운 한도 카운터마다의 사용 수와, 어느 조회가 어느 카운터에 드는지와, 몫을 남기려고 쉬게 한 조회에 알려 준 시각을 적어 이 머신의 orch 프로세스가 함께 쓴다. | [`gh-counters.schema.ts`](../skills/orch/scripts/lib/github/gh-counters.schema.ts) |
| `~/.cache/orch/github/rate-limit.json` | GitHub API 한도 초과를 적어, 풀릴 때까지 이 머신의 모든 저장소에서 같은 인증 주체, 호스트, 자원의 gh 호출을 건너뛰게 한다. | [`gh-rate-limit-machine.schema.ts`](../skills/orch/scripts/lib/github/gh-rate-limit-machine.schema.ts) |
| `~/.cache/orch/github/refresh-<호스트>.json` | 같은 호스트를 쓰는 저장소의 보드 새로 고침이 공유하는 호출 예약과 대기 순서를 기록한다. | [`refresh-budget.schema.ts`](../skills/orch/scripts/lib/github/refresh-budget.schema.ts) |
| `~/.cache/orch/heavy-slot/<pid>.json` | 모든 저장소가 함께 쓰는 맥 공용 무거운 검사 대기열에 선 검사 하나의 등록이다. | [`slot-entry.schema.ts`](../skills/orch/scripts/slot/slot-entry.schema.ts) |
| `~/.cache/orch/heavy-slot/allowance.state` | 맥 공용 무거운 검사 대기열이 지금 동시에 돌려도 된다고 보는 무게 합과 마지막으로 늘린 시각이다. | [`slot-allowance.schema.ts`](../skills/orch/scripts/slot/slot-allowance.schema.ts) |
| `~/.cache/orch/heavy-slot/queue.lock` | 맥 공용 무거운 검사 대기열의 등록, 자리 잡기, 반납을 한 번에 하나씩 하게 하는 잠금이다. | [`slot-lock.schema.ts`](../skills/orch/scripts/slot/slot-lock.schema.ts) |
| `~/.cache/orch/limit-cleared.json` | `orch worker limit-clear <제공자>` 를 부른 마지막 시각이라, 풀리는 시각을 모르는 Codex 크레딧 소진 가운데 이 시각까지의 기록을 새 띄우기가 풀린 것으로 본다. | [`limit-cleared.schema.ts`](../skills/orch/scripts/lib/worker/limit-cleared.schema.ts) |
| `~/.cache/orch/main-window.json` | 메인 세션이 허락 화면이나 질문 화면에서 멈췄다고 알린 곳을 적어 같은 멈춤을 다시 알리지 않게 한다. | [`main-stuck.schema.ts`](../skills/orch/scripts/loop/steps/main-stuck.schema.ts) |
| `~/.cache/orch/model-watch.json` | 루프가 하루 한 번 읽은 Codex 모델 목록과 새 모델, 모델 표의 낡은 행을 저장소마다 어디까지 알렸는지 적는다. | [`model-watch.schema.ts`](../skills/orch/scripts/loop/model-watch.schema.ts) |
| `~/.cache/orch/orca-rejected-flags.json` | Orca 가 모른다고 거절한 orch 의 호출을 명령과 옵션마다 한 줄씩 적어 `orch doctor` 가 알리게 한다. | [`orca-rejected-flags.schema.ts`](../skills/orch/scripts/lib/orca-rejected-flags.schema.ts) |
| `~/.cache/orch/orphan-repos.json` | 루프가 꺼진 다른 저장소의 주인 없는 것을 대신 볼 때 저장소마다 마지막으로 본 시각을 적어 오래 못 본 순서로 보게 한다. | [`orphan-repos.schema.ts`](../skills/orch/scripts/lib/cleanup/orphan-repos.schema.ts) |
| `~/.cache/orch/orphan-repos.lock` | 루프가 꺼진 다른 저장소를 대신 보는 루프를 머신에 하나로 두는 잠금이다. | [`orphan-repos-lock.schema.ts`](../skills/orch/scripts/lib/cleanup/orphan-repos-lock.schema.ts) |
| `~/.cache/orch/questions-closed/<해시>.json` | 루프가 확인한 질문 하나의 종료 근거라, 이 머신의 모든 저장소가 그 질문을 미답변에서 뺀다. | [`questions-closed-shared.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-closed-shared.schema.ts) |
| `~/.cache/orch/questions-dismissed.json` | 더 답을 기다리지 않기로 해 닫은 질문과 그 이유다. | [`questions-dismissed.schema.ts`](../skills/orch/scripts/lib/coordinator/questions-dismissed.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/<pid>.json` | 원격 호스트로 보낼 검사가 그 호스트의 대기열에 선 등록이다. | [`remote-slot-entry.schema.ts`](../skills/orch/scripts/slot/remote-slot-entry.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/queue.lock` | 원격 호스트 하나의 대기열 등록, 자리 잡기, 반납과 재시도 시각을 한 번에 하나씩 고치게 하는 잠금이다. | [`remote-slot-lock.schema.ts`](../skills/orch/scripts/slot/remote-slot-lock.schema.ts) |
| `~/.cache/orch/remote-slot/<호스트>/retry.state` | 메모리 부족으로 거절된 검사를 그 원격 호스트에 다시 보낼 수 있는 시각이다. | [`remote-slot-retry.schema.ts`](../skills/orch/scripts/slot/remote-slot-retry.schema.ts) |
| `~/.cache/orch/repo-visibility.json` | 저장소마다 GitHub 공개 여부를 기억해 비공개 낱말 검사가 커밋마다 다시 묻지 않게 한다. | [`repo-visibility.schema.ts`](../skills/orch/scripts/lib/repo-visibility.schema.ts) |
| `~/.cache/orch/routing-backfill.json` | 지난 클라우드 PR 의 처리 기록을 채운 저장소와 시각을 적어, 이 컴퓨터의 여러 저장소가 같은 때 채우지 않고 차례로 채우게 한다. | [`backfill-turn.schema.ts`](../skills/orch/scripts/lib/usage/backfill-turn.schema.ts) |
| `~/.cache/orch/routing-policy.json` | 모델 표의 행마다 하루 한 번 다시 계산한 후보 순위, 배정 비율, 기본 후보와 그 변경 이력을 적는다. | [`routing-policy.schema.ts`](../skills/orch/scripts/lib/usage/routing-policy.schema.ts) |
| `~/.cache/orch/send-hook-cache.json` | worker 터미널 send 훅이 worker 가 아니라고 정한 에이전트 터미널과 그 시각이다. | [`send-hook-cache.schema.ts`](../skills/orch/scripts/lib/worker/send-hook-cache.schema.ts) |
| `~/.cache/orch/session-reclaim.json` | 사라진 orch 워크트리의 대화 기록 회수를 마지막으로 끝낸 시각을 기록 폴더와 `ORCH_DIR` 마다 적어, 조건이 같은 루프끼리 하루 한 번만 훑게 한다. | [`session-reclaim.schema.ts`](../skills/orch/scripts/loop/steps/session-reclaim.schema.ts) |
| `~/.cache/orch/session-reclaim.lock` | 사라진 orch 워크트리의 대화 기록을 지우는 루프를 머신에 하나로 두는 잠금이다. | [`session-reclaim-lock.schema.ts`](../skills/orch/scripts/loop/steps/session-reclaim-lock.schema.ts) |
| `~/.cache/orch/session-versions/<pid>.json` | 도는 세션과 상주 루프가 쓰는 플러그인 버전과, 작업 폴더의 이동을 아는지다. | [`session-version.schema.ts`](../skills/orch/scripts/lib/machine/session-version.schema.ts) |
| `~/.cache/orch/step-ready.json` | 다음 단계라고 이미 알린 보드 단계를 보드마다 적어 같은 단계를 한 번만 알리게 한다. | [`step-ready.schema.ts`](../skills/orch/scripts/lib/advance/step-ready.schema.ts) |
| `~/.cache/orch/wait-events.json` | 사건 대기 줄의 확인이 실패했다고 이미 알린 것을 보드마다 적어 같은 줄의 같은 실패를 한 번만 알리게 한다. | [`wait-events.schema.ts`](../skills/orch/scripts/lib/advance/wait-events.schema.ts) |
| `~/.cache/orch/work-mode.json` | 출근 모드를 켠 시각, 꺼질 시각, 켠 저장소를 적고 모든 저장소의 루프와 띄우기가 읽는다. | [`work-mode.schema.ts`](../skills/orch/scripts/lib/machine/work-mode.schema.ts) |
| `~/.cache/orch/worker-holds/<해시>.json` | `orch worker send` 가 전달한 대기 조건이라, 있는 동안 루프가 그 worker 에게 재촉을 보내지 않는다. | [`worker-hold.schema.ts`](../skills/orch/scripts/lib/advance/worker-hold.schema.ts) |
| `~/.cache/orch/worker-launch/allowance.json` | 이 맥이 worker 수를 마지막으로 늘린 시각과 그때의 수다. | [`worker-launch-allowance.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-allowance.schema.ts) |
| `~/.cache/orch/worker-launch/launch.lock` | 모든 저장소가 worker 를 띄울 자리를 한 번에 하나씩 확인하게 하는 잠금이다. | [`worker-launch-lock.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-lock.schema.ts) |
| `~/.cache/orch/worker-launch/start-<uuid>.json` | 띄우는 중이라 Orca 목록에 아직 없는 worker 의 자리 예약이다. | [`worker-launch-start.schema.ts`](../skills/orch/scripts/lib/machine/worker-launch-start.schema.ts) |
| `~/.cache/orch/worker-launch/waiting/<저장소 해시>.json` | worker 띄우기 차례를 아직 못 받은 가장 이른 요청 또는 대기 저장소를 찾는 기록이다. | [`launch-turn.schema.ts`](../skills/orch/scripts/lib/machine/launch-turn.schema.ts) |
| `~/.cache/orch/worker-limited.json` | worker 의 사용 한도를 마지막으로 기록한 시각과 Run, 제공자마다의 한도 확인 기록이다. | [`worker-limited.schema.ts`](../skills/orch/scripts/lib/worker/worker-limited.schema.ts) |
| `~/.cache/orch/worker-lists/<해시>.json` | Run 하나의 worker 목록을 끝까지 읽은 기억이라, 상주 루프의 틱과 살아 있는 worker 만 보는 명령이 끝난 기록을 다시 읽지 않게 한다. | [`worker-lists.schema.ts`](../skills/orch/scripts/lib/worker/worker-lists.schema.ts) |
| `~/.cache/orch/worker-pauses/<해시>.json` | `orch worker pause` 로 멈춘 worker 의 표시라, 있는 동안 루프가 그 worker 를 다시 움직이지 않는다. | [`pause.schema.ts`](../skills/orch/scripts/lib/worker/pause.schema.ts) |
| `~/.cache/orch/worker-terminals/<해시>.claim` | worker 터미널 목록을 지금 만들고 있는 세션의 표시다. | [`worker-terminals-claim.schema.ts`](../skills/orch/scripts/lib/board-queries/worker-terminals-claim.schema.ts) |
| `~/.cache/orch/worker-terminals/<해시>.json` | 이 맥의 모든 worker 터미널 handle 이고, 보드 창들이 자기가 worker 인지 다시 볼 때 함께 쓴다. | [`worker-terminals.schema.ts`](../skills/orch/scripts/lib/board-queries/worker-terminals.schema.ts) |

### 그 밖의 파일

| 경로 | 담는 것 | 형식 |
| --- | --- | --- |
| `.orch/board.json` | 작업 현황 보드의 항목마다 상태, 단계 줄, PR, 맡은 worker 를 적는다. | [`board.schema.ts`](../modules/work-board/board.schema.ts) |
| `<공용 git 폴더>/worktrees/<이름>/orch-keep-until.json` | `orch cleanup keep` 으로 건 남김 표시의 풀리는 조건이나 끝이 없다는 것과, 그것이 어느 잠금 파일의 것인지 적는다. | [`keep-records.schema.ts`](../skills/orch/scripts/lib/cleanup/keep-records.schema.ts) |
| `config.reference.jsonc` | 활성 설정 키의 기본값과 설명을 주석과 함께 적은 참고 파일이다. | [`config-reference-file.schema.ts`](../skills/orch/scripts/lib/config-reference-file.schema.ts) |
| `data/knowledge-public-repo/store.json` | 받은 공개 지식 후보마다의 결과, 묶음마다의 원고와 게시 PR, 요청마다의 회신 여부를 적는다. | [`knowledge-public-store.schema.ts`](../skills/orch/scripts/lib/records/knowledge-public-store.schema.ts) |
| `feedback/<slug>.md` | 스킬과 도구의 개선 후보 하나를 근거, 판단, 상태와 함께 적는다. | [`feedback.schema.ts`](../skills/orch/scripts/lib/records/feedback.schema.ts) |
| `knowledge/<적은 날>-<해시>.md` | 맥락 문서에 넣을 지식 후보 하나를 주제, 상태, 출처가 붙은 사실과 함께 적는다. | [`knowledge.schema.ts`](../skills/orch/scripts/core/knowledge.schema.ts) |
| `night-log/<YYYY-MM-DD>.md` | 사용자가 없는 밤에 대신 정한 결정, 처리한 알림과 막힘, 아침에 물을 것을 날짜마다 적는다. | [`night-record.schema.ts`](../skills/orch/scripts/lib/records/night-record.schema.ts) |
| `peer-boundary.json` | orch 루트에 두는, 두 맥 협업과 분배에서 이 저장소가 등록한 상대 목록이다. | [`repo-peers.schema.ts`](../skills/orch/scripts/lib/distribution/repo-peers.schema.ts) |
| `previews/night-log-<YYYY-MM-DD>/summary-<해시 12자>.json` | 밤사이 보고서에 담은 기록과 그 시간에 머지한 PR 번호를 적어, 기록을 옮긴 뒤에도 보고서를 다시 그린다. | [`night-brief.schema.ts`](../skills/orch/scripts/lib/records/night-brief.schema.ts) |
| `queue/launch-wait.json#waitBoard` | 대기 목록의 항목이 보드에 올린 작업과 바꾼 칸을 적어, 시작하지 않고 끝나면 그 일만 되돌리게 한다. | [`wait-board.schema.ts`](../skills/orch/scripts/lib/cloud/wait-board.schema.ts) |
| `queue/open-pr-starts.json` | 열린 PR 상한에서 자리를 받았지만 아직 띄운 기록을 남기지 않은 새 작업을 적는다. | [`open-pr-starts.schema.ts`](../skills/orch/scripts/lib/launch/open-pr-starts.schema.ts) |
| `state` | 상태 파일을 옮긴 저장소의 표지로, 옛 버전이 같은 자리에 폴더를 다시 만들지 못하게 막는다. | [`state-marker.schema.ts`](../skills/orch/scripts/lib/state-marker.schema.ts) |
| `store-gate/<pid>-<시작 시각>-<무작위>` | 상태, 보드, 대기 목록을 쓰는 명령이 도는 동안 상태나 작업 폴더를 옮기지 못하게 하는 사용 표시다. | [`state-section-mark.schema.ts`](../skills/orch/scripts/lib/state-section-mark.schema.ts) |
| `store-gate/folder-ask.json` | 작업 폴더를 옮기거나 되돌려 달라고 상주 루프에 맡긴 일과, 아직 하지 못한 이유를 적는다. | [`folder-ask.schema.ts`](../skills/orch/scripts/lib/layout/folder-ask.schema.ts) |
| `store-gate/folder-hold.json` | 작업 폴더를 되돌린 뒤 이 저장소를 스스로 옮기지 않게 보류한 시각을 적는다. | [`folder-hold.schema.ts`](../skills/orch/scripts/lib/layout/folder-hold.schema.ts) |
| `store-gate/folder-last.json` | 작업 폴더의 이름을 바꾸거나 되돌린 마지막 결과를 적고, 상주 루프가 알렸는지 표시한다. | [`folder-last.schema.ts`](../skills/orch/scripts/lib/layout/folder-last.schema.ts) |
| `store-gate/folder-move.json` | 작업 폴더의 이름을 바꾸거나 되돌리는 일의 진행을 적어, 도중에 죽어도 다음 명령이 이어서 끝내거나 물러나게 한다. | [`folder-move.schema.ts`](../skills/orch/scripts/lib/layout/folder-move.schema.ts) |
| `store-gate/folder-wait.json` | 작업 폴더의 자동 이동을 처음 시도한 시각과 마지막 확인 시각, 새 worker 대기를 알렸는지 적는다. | [`folder-wait.schema.ts`](../skills/orch/scripts/lib/layout/folder-wait.schema.ts) |
| `store-gate/hold.json` | 상태를 되돌린 뒤 자동 옮기기를 끈 시각과 이유를 적는다. | [`state-move-hold.schema.ts`](../skills/orch/scripts/lib/state-move-hold.schema.ts) |
| `store-gate/last.json` | 상태를 옮기거나 되돌린 마지막 결과와, 옮기지 못하고 있는 이유를 적는다. | [`state-move-last.schema.ts`](../skills/orch/scripts/lib/state-move-last.schema.ts) |
| `store-gate/move.json` | 상태를 옮기거나 되돌리는 일의 진행을 적어, 도중에 죽어도 다음 프로세스가 이어서 끝내게 한다. | [`state-move.schema.ts`](../skills/orch/scripts/lib/state-move.schema.ts) |
| `store-gate/mover.lock` | 상태나 작업 폴더를 옮기는 프로세스가 하나만 돌게 하는 잠금이다. | [`state-mover-lock.schema.ts`](../skills/orch/scripts/lib/state-mover-lock.schema.ts) |
| `store-gate/root.json` | 작업 폴더를 `.foreman` 으로 옮긴 저장소라는 이동 표시이고, 없으면 `.foreman` 을 다른 도구의 폴더로 본다. | [`folder-mark.schema.ts`](../skills/orch/scripts/lib/layout/folder-mark.schema.ts) |
| `store/unknown/` | 상태를 옮길 때 orch 가 모르던 이름, 받을 Run 을 모르는 옛 알림, 그사이 옛 버전이 다시 만든 파일을 그대로 둔다. | [`state-unknown.schema.ts`](../skills/orch/scripts/lib/state-unknown.schema.ts) |
| `study/<slug>.md` | 사용자가 나중에 공부하거나 글로 쓸 후보 하나를 상태와 함께 적는다. | [`study.schema.ts`](../skills/orch/scripts/lib/records/study.schema.ts) |
| `~/.config/orch/config.json` | 이 맥 하나의 검사와 worker 상한, 사람 없는 인스턴스 여부, 클라우드 세션, 기능 분배, 출근 모드를 정하는 머신 설정이다. | [`machine-config.schema.ts`](../skills/orch/scripts/lib/machine/machine-config.schema.ts) |
| `~/.config/orch/docker-created/<dispatch>.json` | docker 래퍼가 그 dispatch 의 워크트리에서 만든 Docker 자원을 적어 정리가 회수할 근거로 쓴다. | [`docker-index.schema.ts`](../skills/orch/scripts/lib/cleanup/docker-index.schema.ts) |
| `~/.config/orch/peer-boundary.json` | 이 맥이 다른 맥과 협업할 때 허용하는 상대, 저장소, 코디네이터 주소를 정하는 머신 정책이다. | [`machine-policy.schema.ts`](../skills/orch/scripts/lib/distribution/machine-policy.schema.ts) |
| `~/.config/orch/private-words.txt` | 공개 저장소에 들어가면 안 되는 낱말을 사용자가 한 줄에 하나씩 적는다. | [`private-words.schema.ts`](../skills/orch/scripts/lib/private-words.schema.ts) |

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

`grok usage --json` 에서 한도를 얻지 못했을 때 결제 API 에서 읽는 값과 요청 방법은 [`grok-limits.ts`](../skills/orch/scripts/lib/accounts/grok-limits.ts) 의 머리 주석이 정의한다.

## 사용자 결정 질문 형식

worker 와 코디네이터가 사용자에게 묻는 결정 질문의 본문 형식은 [`decision-blocks.ts`](../skills/orch/scripts/core/decision-blocks.ts) 의 머리 주석이, 보내는 옵션과 답 대조는 [`worker-ask.ts`](../skills/orch/scripts/worker/worker-ask.ts) 의 머리 주석이 정의한다.

## config.json 에 더하는 절

절과 키, 타입, 짝 조건, 기본값의 원본은 코드다. `orch config show --all <절|절.키>` 로 본다. 정의는 `skills/orch/scripts/core/config-keys.ts` 와 `config-details.ts`, 값 검사는 `config-schema.ts` 에 있다. 이 문서에 키 표를 두지 않는다.
값을 바꾸고 지우는 법은 `orch config --help`, 처음 채우는 법은 `orch init --help` 에 있다.

읽고 거절하는 규칙, `config.json.lock` 잠금, 지운 키는 `skills/orch/scripts/lib/config.ts` 머리 주석이 정한다. 기본값을 담은 `.orch/config.reference.jsonc` 는 `skills/orch/scripts/lib/setup/config-reference.ts` 가 만든다.

## 받는 메인 조회 결과

`orch request receiver --json` 이 내는 JSON 의 칸은 [`orch-request.ts`](../skills/orch/scripts/request/orch-request.ts) 의 `receiver` 주석이 정의한다.

## 요청 응답

`orch request` 의 연동 JSON 은 [`requests.ts`](../skills/orch/scripts/lib/coordinator/requests.ts) 의 `RequestResponse` 가, 실패의 형식과 오류 코드는 [`orch-request.ts`](../skills/orch/scripts/request/orch-request.ts) 의 `RequestFailure` 주석이 정의한다.

## 보드 파일

보드 파일 `.orch/board.json` 의 위치와 항목의 칸은 [`board.schema.ts`](../modules/work-board/board.schema.ts) 가 정의한다.

## 보드 항목의 worker 줄

항목의 `workers` 칸에 든 줄은 [`board.schema.ts`](../modules/work-board/board.schema.ts) 의 `Worker` 가 정의한다.

## 세션 마무리 출력

`orch session wrapup` 의 출력 묶음, 루프 상태, 종료 코드는 [`session-wrapup.ts`](../skills/orch/scripts/session/session-wrapup.ts) 의 머리 주석이, 보고 묶음의 줄은 [`report.ts`](../skills/orch/scripts/session/report.ts) 의 머리 주석이 정의한다.

## orch 루트에 더하는 파일

이 표에는 아직 schema 파일로 옮기지 않은 파일만 적는다.
`store/<폴더>/<이름>` 은 상태 파일이다. 이름마다의 폴더는 `skills/orch/scripts/lib/state-folders.ts` 의 `STATE_FOLDERS` 가 정한다.
상주 루프가 옮기기 전의 저장소와 되돌린 저장소에서는 같은 파일이 `state/<이름>` 에 있다. 지금 경로는 `orch paths state/<이름>` 으로 보고, 저장소가 어느 쪽인지는 `orch paths layout` 으로 본다.

| 경로 | 담는 것 | 지우는 때 |
| --- | --- | --- |
| `queue/launch-wait.json` | 저장소의 worker 띄우기 대기 목록. 칸은 [worker 띄우기 대기 목록의 칸](#worker-띄우기-대기-목록의-칸)에 있다 | 상주 루프가 결과를 알린 뒤 뺀다. 대기 중이거나 결과 알림만 남은 항목은 `orch worker wait-drop <id>` 로 뺀다 |

### worker 띄우기 대기 목록의 칸

`queue/launch-wait.json` 의 인자와 등록 순서, 알림 결과는 [worker 대기 목록 설계](features/orch/machine-load/design.md#worker-대기-목록pr2) 를 따른다. 클라우드 칸의 타입은 [`launch-wait-row.ts`](../skills/orch/scripts/lib/launch/launch-wait-row.ts) 가, 뜻은 [`launch-queue.ts`](../skills/orch/scripts/lib/launch/launch-queue.ts) 의 머리 주석이, 보드에 올린 일을 적는 칸은 [`wait-board.schema.ts`](../skills/orch/scripts/lib/cloud/wait-board.schema.ts) 가 정의한다.

분배와 검증이 읽는 칸:

- `item`: 띄우기가 찾은 보드 항목 id
- `stage`: 지시서의 첫 기능 단계
- `distributeNote`: 넘기지 못한 이유
- `verification`: 검증 지시서를 등록한 번호. 없으면 항목의 id 가 번호다. 옛 기록에는 없다

`retry` 는 시작 전에 잠깐의 문제로 거절된 항목에 있다. 옛 기록에는 없고, 옛 버전은 이 칸을 무시하고 바로 다시 시도한다.

- `count`: 다시 시도한 횟수
- `at`: 다음 시각(ms)
- `reason`: 이유
- `reset`: 초기화 시각을 기다려 횟수로 세지 않았다는 표시
- `limitResetAt`: 맥 계정의 사용 한도일 때의 초기화 시각(ms). 이 한도는 먼저 풀릴 수 있어 `at` 이 15분 뒤를 넘지 않는다

`held` 는 같은 지시서의 후속 지시가 worker 에게 갔는지 몰라 붙잡은 항목에 있다. 옛 기록에는 없고, 옛 버전은 이 칸을 무시하고 띄운다.

- `at`: 붙잡은 시각(ms)
- `reason`: 이유

작업 폴더를 옮길 때 쓰는 `folderNew`는 처음 등록할 때 새 worker였는지를 나타낸다. 재시도할 때 인자가 달라져도 이 값을 쓴다. 옛 항목은 `newWork`와 인자에서 판단한다.

열린 PR 상한(설정 `pipeline.max_open_prs`)을 보는 새 작업의 칸:

- `newWork`: PR 을 열면 `pr`, 열지 않으면 `no-pr`
- `prHold`: 상한에 걸린 이유
- `openPrAck`: 이번 한 번만 넘긴 이유

### 열린 PR 상한이 세는 작업

설정 `pipeline.max_open_prs` 가 세는 작업과 상한을 보지 않는 띄우기는 [`open-pr-limit.ts`](../skills/orch/scripts/core/open-pr-limit.ts) 의 머리 주석이 정의해요.

### 작업 최초 배정과 종료 PR 관측

최초 배정은 [`work-assignments.schema.ts`](../skills/orch/scripts/lib/launch/work-assignments.schema.ts), 띄우기 이력과 실제 실행 조합은 [`launch-history.schema.ts`](../skills/orch/scripts/lib/launch/launch-history.schema.ts) 와 [`launched-workers.schema.ts`](../skills/orch/scripts/lib/launch/launched-workers.schema.ts), 종료 PR 의 관측은 [`routing-log.schema.ts`](../skills/orch/scripts/lib/usage/routing-log.schema.ts) 와 [`routing-corrections.schema.ts`](../skills/orch/scripts/lib/usage/routing-corrections.schema.ts), 이를 함께 보여 주는 `GET /api/tasks/log` 의 응답은 [`dashboard-data.ts`](../skills/orch/scripts/lib/usage/dashboard-data.ts) 의 `taskLogJson` 주석이 정의해요.

## 머신 폴더에 두는 파일

저장소가 아니라 이 머신의 orch 상태다. 루트는 `ORCH_MACHINE_DIR`, 없으면 `~/.cache/orch` 다(`skills/orch/scripts/lib/machine/machine.ts`).
터미널 handle 과 메시지 id 는 Orca 전체에서 하나라 저장소마다 나누지 않는다. 지워지면 예전 동작으로 돌아갈 뿐인 값만 둔다.

파일마다의 형식과 지우는 때는 [머신 폴더 목차](#cacheorch-머신-폴더)의 schema 파일이 정의한다.

루프 알림은 Orca 의 Run 메일함이 소유한다. `source: orch-loop`, `kind`, `pr` payload 로 구분한다. 종류는 알림을 내는 `skills/orch/scripts/loop/steps/` 의 단계 파일과 `loop/lifecycle.ts`, `loop/model-watch.ts` 가, 전송 실패 처리는 `lib/coordinator/notice-transport.ts` 가 소유한다.
루프가 이미 처리한 완료 보고와 알린 질문의 기록은 [`notices/` 목차](#notices-이미-알린-것의-표시)의 schema 파일이 정의한다. PR 없는 작업은 띄우기 기록의 `completion: "none"` 으로 구분한다.

## 사용자 설정 파일

저장소에도 머신 폴더에도 두지 않고 사용자가 직접 관리하는 파일이다. `~/.config/orch/` 에 두고 어느 저장소에도 커밋하지 않는다. 형식과 키의 뜻은 [목차](#그-밖의-파일)의 schema 파일이 정한다.

`docker-created/` 만 orch 가 쓰는 기록이다. 지워도 되는 값만 두는 머신 폴더(`~/.cache/orch`)와 달리 잃으면 회수 근거가 사라지는 값이라 여기 둔다.
