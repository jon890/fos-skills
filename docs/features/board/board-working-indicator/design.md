# 보드 작업 중 표시 기술 설계

확정한 동작은 [스펙](spec.md)을 따른다. 왼쪽 시안처럼 제목과 해당 줄에 `작업 중`을 붙이고, 해당 줄 옆에 터미널로 이동하는 단추를 둔다. 마지막 활동 시각은 접힌 보기에서도 워커 줄 끝에 보인다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 현재 일하는 워커 또는 머지 큐가 직접 처리하는 PR이 연결된 항목 제목에 `작업 중`을 그린다 |
| REQ2 | 항목에 저장된 연결을 따라 미완료 단계와 PR 줄별로 활동을 모은다. 줄을 하나로 특정할 수 없으면 제목에만 그린다 |
| REQ3 | 미답변 질문과 확인된 대기를 먼저 적용한다. 워커와 큐를 새로 조회할 때마다 각 신호를 교체한다 |
| REQ4 | 살아 있는 터미널의 Orca 핸들을 워커 줄에서 사용한다. 단계나 PR 줄에 연결된 활동 주체가 워커 한 명뿐일 때 그 단추를 함께 그린다 |
| REQ5 | 글자 `작업 중`을 항상 표시한다. 움직임은 지원하는 화면에서 장식에만 적용한다 |
| REQ6 | 같은 터미널 핸들의 마지막 출력 시각을 보드 시계와 비교해 워커 줄 끝에 표시한다 |

## 책임과 경계

- Orca가 워커 활동과 터미널을 소유하고, orch가 질문과 큐 차례를 읽는 계약을 소유한다. 워커 조회 경계인 `readBoardWorkers`에서 활동과 터미널 관련 값만 추려 넘긴다. 큐의 현재 차례는 기존 `readBoardMergeQueue`가 넘긴다. [워커 목록 판독](../../../../skills/orch/scripts/lib/board-queries/board-worker-list.ts)의 `isLiveWorker`, `boardWorkers`, `readBoardWorkers`, [큐 조회](../../../../skills/orch/scripts/lib/board-queries/board-merge-queue.ts)의 `readView`, `readBoardMergeQueue`
- 보드는 저장된 연결과 최신 활동을 합쳐 화면 모델을 만든다. `modules/work-board`에는 항목과 줄에 활동을 붙이는 순수 규칙을 두고, `extensions/work-board`에는 조회 일정, 그리기, Orca 전환 호출을 둔다. 현재 `itemView`는 `stepRows`와 `workerRowsFor`를 사용하므로 그 직전에 활동을 계산하고 접힌 보기와 펼친 보기에서 같은 결과를 읽는다. [공유 단계 자료](../../../../modules/work-board/item.ts)의 `adoptsAskStage`, `stepSource`, [현재 항목 렌더링](../../../../extensions/work-board/hooks/register.js)의 `itemView`
- `board.json`의 워커 줄 상태는 배정의 수명을 나타낸다. 현재 활동은 화면의 메모리에 둔다. 배정과 종료는 [워커 줄 계약](../board-item-workers/design.md#인터페이스와-데이터)과 [보드 데이터](../../../data-schema.md#보드-항목의-worker-줄)를 따른다.

## 인터페이스와 데이터

### 워커의 실제 활동

| 원본 | 확인한 값과 설계 |
| --- | --- |
| `orca orchestration worker-list --run <Run> --full --json` | 설치된 Orca 1.4.295에서 `workerState: ready`, `dispatchStatus: dispatched`가 같은 워커들이 `projection.stage.activity: working`과 `done`으로 갈리는 것을 확인했다. 활동은 `projection.evidence.liveStatus: fresh`와 `projection.liveness.verdict: live`가 함께 확인된 `working`만 후보로 사용한다. `lastObservedAt`은 관측 시각이다. 보드 판독기는 `id`, `terminal`, `state`, `worktree`를 넘긴다. 관측이 `fresh`와 `live`이고 활동 값이 있으면 `activity`를, Orca가 호스트를 알려 주면 `host`를 더한다. [워커 목록 판독](../../../../skills/orch/scripts/lib/board-queries/board-worker-list.ts)의 `isLiveWorker`, `boardWorkers`, `readBoardWorkers` |
| 보드의 미답변 질문 조회 | `queryQuestions`가 dispatch와 터미널을 맞춘 `asking` 목록을 낸다. 지금은 멈춤 판정 입력으로만 쓴다. 같은 목록을 화면 모델에 전달해 `답 기다림`을 먼저 판정한다. 턴 종료 자동 알림은 기존 질문 규칙에서 걸러진다. Orca가 신선한 워커 관측에서 사람 입력 대기를 명시한 경우도 같은 글을 쓴다. [질문과 답변 대조](../../../../extensions/work-board/hooks/register.js)의 `queryQuestions`, [실시간 조회](../../../../extensions/work-board/hooks/register.js)의 `loadLive` |
| `orca terminal list --json` | 설치본의 `result.terminals[]`에서 `handle`, `lastOutputAt`의 epoch 밀리초, `connected`, `orphaned`를 확인했다. 기존 워커 조회 주기에 호스트별로 한 번 목록을 읽어 같은 호스트와 정확한 핸들로 연결한다. `lastOutputAt`은 `마지막 활동`에 쓰는 최근 터미널 출력 시각이다. 현재 활성 여부에는 Orca의 워커 활동을 쓴다. 줄의 배정 시각보다 앞선 출력과 유효하지 않은 시각은 생략한다. `worker-show`와 `terminal show`에서도 값을 확인했으며 평상시 조회는 목록으로 묶는다. [터미널 목록 안내](https://github.com/stablyai/orca/blob/main/skill-guides/orca-cli.md#terminals) |

`답 기다림`, 확인된 CI, 리뷰, 머지 차례 대기, Orca의 `working` 순으로 판정한다. 질문을 사용자에게 넘겼다는 수락 답장만 보내면 기존 질문 목록에서는 빠진다. 이 경우 열린 `decision-<질문 id>` 승인 대기를 같은 Run의 원래 질문 ID와 연결해, 질문을 보낸 살아 있는 dispatch에 `답 기다림`을 유지한다. `queryQuestions`가 이미 읽은 질문에서 ID와 dispatch의 짝을 넘기고, `loadApprovals`가 읽은 열린 대기를 사용한다. 기록에서 사라진 질문의 워커는 알 수 없으므로 연결하지 않는다. 사용자 답을 받아 대기를 닫은 뒤에는 최신 Orca 상태로 다시 판정한다. [결정의 수락과 실제 답변](../../../../skills/orch/scripts/lib/coordinator/decisions.ts), [열린 승인 대기](../../../../skills/orch/scripts/lib/board-queries/board-approval-view.ts)의 `openApprovals`

GitHub의 체크가 진행 중이어도 워커가 별도 일을 할 수 있어 PR 상태만으로 워커 대기를 판정하지 않는다. 턴을 끝내고 기다리는 워커는 Orca가 `done`으로 관측한다. 턴을 유지한 채 기다리는 기본 경로인 `orch queue gate --wait`는 orch가 터미널 핸들, PR, 프로세스 식별값으로 현재 대기 구간을 연결한다. 실제 CI와 리뷰 확인 사이의 대기 동안만 기록을 두고, 조회는 같은 터미널과 아직 살아 있는 동일 프로세스의 기록만 인정한다. 기존 `gate-waits` 파일은 다음 실행을 위한 누적 시간이라 대기 판정에 쓸 수 없다. Orca의 `backgroundWait`에는 작업 중인 명령도 표시되므로 그 값만으로 대기라 판정할 수 없다. [대기 재개 기록](../../../../skills/orch/scripts/queue/gate.ts)의 `readCheckpoint`, `checkpointFile`, `saveCheckpoint`, [실행 중 대기 구간](../../../../skills/orch/scripts/queue/gate.ts)의 `waitReviewRuns`, [프로세스 식별값 대조](../../../../skills/orch/scripts/lib/queue/queue-lock.ts)의 `queueLockLive`

### 머지 큐 차례

큐가 `queue-turn/<pid>.json`에 실제 차례 PR과 단계를 쓴다. 현재 보드는 실행 중인 큐의 PR을 `place: turn`으로 표시한다. 활동에는 살아 있는 큐의 직접 기록에서 `pr`이 지정된 `turn`만 사용한다. 그 PR의 체크 대기도 포함한다. 로그에서 첫 PR을 추정하는 호환 경로는 기존 머지 대기 문구에 쓰고, 활동에 필요한 직접 기록 여부는 큐 조회에서 함께 넘긴다. 차례 시작 전과 `끝`에서는 현재 PR을 비운다. 큐 PID가 종료되거나 직접 기록을 확인할 수 없으면 다음 갱신에서 해당 활동을 지운다. [차례 기록](../../../../skills/orch/scripts/lib/queue/queue-turn.ts)의 머리 주석과 `writeTurn`, [큐 로그의 추정](../../../../skills/orch/scripts/lib/board-queries/board-merge-queue.ts)의 `queueRows`, [차례와 대기 표기](../../../../extensions/work-board/hooks/register.js)의 `mergeLine`

### 항목과 줄 연결

- 워커 목록은 기존 `workerRowsFor`가 그리는 줄에 붙인다. 활동과 전환에는 저장된 dispatch를 정확히 맞춘다. dispatch가 없는 옛 줄에서만 워크트리가 같은 살아 있는 워커가 하나일 때 사용한다. 워크트리를 재사용해도 예전 dispatch의 활동이나 단추가 새 워커에 붙지 않는다. [현재 워커 줄 연결](../../../../extensions/work-board/hooks/register.js)의 `workerFor`, `unmappedWorkers`, `workerRowsFor`
- 기능 단계에서는 `feature-steps`, PR 없는 작업에서는 `todo-steps`의 실제 보드 단계 번호를 사용한다. 후보는 같은 항목의 미완료 줄로 제한한다. 연결된 후보가 여러 개라 지금 일을 하는 줄을 특정할 수 없으면 제목에만 활동을 붙인다. PR을 처리하는 큐는 해당 PR의 후속 워커 `stages` 또는 항목 `stages`에서 머지 단계를 찾는다. 옛 형식의 `pr` 단계 발견, 첫 미완료 줄, PR 번호가 들어간 메모만으로 현재 활동을 배정하지 않는다. [기능 단계 연결](../../../../modules/work-board/ops.ts)의 `apply` 가운데 `worker-add` 처리, [PR별 사건 단계](../../../../skills/orch/scripts/core/milestones.ts)의 `hasPrGroup`, `prStages`
- 구조화된 PR 줄이 있으면 저장된 워커 배정으로 워커를, 해당 줄에 연결된 실제 PR 번호로 머지 큐를 찾는다. [PR 줄 스펙](../board-feature-pr-rows/spec.md)의 배정 규칙과 상태가 원본이다. 줄은 [PR 줄 규칙](../../../../modules/work-board/pr-rows.ts)의 `prRowsOf`로 읽고 [보드 창](../../../../extensions/work-board/hooks/register.js)의 `prRowLines`로 그리며, [활동 규칙](../../../../modules/work-board/activity.ts)의 `boardActivity`가 줄에 활동을 붙인다. 기존 형식에서는 항목의 `pr`과 워커 줄의 `pr`에 명시된 PR을 사용한다. 워커가 없는 항목도 `pr`이 현재 차례와 일치하면 제목에 보인다. 구조화된 PR 줄의 활동 표시는 실제 렌더러를 쓰는 [PR 줄 화면 테스트](../../../../extensions/work-board/tests/pr-rows-pane.test.ts)가 확인한다.
- 줄마다 큐와 워커의 활동을 합친다. 앞 PR에 작업 중인 큐가 있고 뒤 PR의 워커가 답을 기다리면 각 줄에 하나씩 표시한다. 같은 줄에 활동과 답변 대기가 함께 있으면 활동과 대기 사실을 함께 남긴다. 활동이 있는 미완료 줄과 `답 기다림` PR 줄은 접힌 보기에도 원래 순서로 포함하고, 남은 단계 수 단추에서 해당 줄을 중복 렌더링하지 않는다. 진행률은 기존 줄 전체를 기준으로 계산한다. [현재 접기](../../../../extensions/work-board/hooks/wait-reasons.js)의 `stepRows`와 [진행률](../../../../extensions/work-board/hooks/register.js)의 `stepSummary`, [접힌 보기 렌더링](../../../../extensions/work-board/hooks/register.js)의 `foldedSteps`

### 화면과 터미널 전환

- 제목, 단계와 PR 줄에는 `작업 중` 글자와 같은 장식을 사용한다. 접힌 보기의 살아 있는 워커 줄에는 필요할 때 `답 기다림`, `터미널 이동`, 상대 시각을 둔다. 단계나 PR 줄에 큐가 관여하거나 활동을 워커 한 명의 터미널로 좁힐 수 없으면 그 줄의 단추를 생략한다. 워커 줄의 단추는 답변 대기 중에도 누를 수 있다. 핸들이 없는 Orca 채팅이나 확인할 수 없는 원격 터미널은 전환 대상이 없다.
- `Button.onPress`가 해당 조회 결과의 호스트와 핸들로 `orca terminal switch --terminal <handle> --json`을 인자 배열로 실행한다. 짝을 이룬 호스트를 명시해야 하는 경우 Orca가 보고한 환경을 사용한다. 클릭 시점의 Orca 응답으로 판정하고 `navigated: true`에서 전환 성공으로 본다. 닫힌 터미널, `ok: false`, `navigated: false`, 제한 시간 초과 또는 잘린 출력은 `$.ui.toast`로 `터미널로 이동하지 못했어요`와 이유를 알리고 조회를 갱신한다. 워크트리의 다른 탭을 대신 열지 않는다. [명령 실행과 오류](../../../../extensions/work-board/hooks/register.js)의 `run`, [기존 실패 알림](../../../../extensions/work-board/hooks/register.js)의 `openPreview`, [Orca 전환 응답](https://github.com/stablyai/orca/blob/main/skill-guides/orca-cli.md#terminals)
- 세션을 시작하거나 플러그인을 다시 불러올 때, 그리고 `/board`를 열 때 `$.env.get`으로 `ORCH_BOARD_REDUCED_MOTION`을 읽는다. 움직임은 마지막에 읽은 설정과 실제 보드를 그리는 `ui.render`의 화면으로 결정한다. 정적 화면이나 설정값이 `1`이면 `● 작업 중`으로 고정한다.
- 작업 중 표시가 그려질 때만 다음 프레임을 예약한다. 모든 표시가 같은 프레임을 쓰고 0.12초마다 `· ✢ ✳ ✶ ✻ ✽ ✻ ✶ ✳ ✢` 순서로 장식을 바꾼다. 프레임마다 화면만 다시 그리고 외부 명령을 부르지 않는다. 창을 닫으면 예약을 취소한다. `답 기다림`은 고정한다. `3분 전` 같은 상대 시각은 기존 보드 갱신 주기에 다시 계산한다.

## 실패와 일관성

- 기존 `loadLive`의 중복 실행 방지와 한 번에 스냅숏을 교체하는 방식에 맞춘다. 워커, 질문, 터미널, 큐는 각자 성공한 최신 조회만 적용한다. 워커나 질문을 읽지 못해 활동을 검증할 수 없으면 워커 움직임을 지운다. 같은 경우에도 확인된 큐 차례는 보인다. 터미널 목록 실패는 시각과 단추에만 영향을 준다. 화면을 다시 열 때와 기존 조회 주기에 같은 경로로 다시 확인한다. [현재 조회 교체](../../../../extensions/work-board/hooks/register.js)의 `loadLive`
- 활동을 지원하지 않는 Orca는 워커 연결과 기존 상태 표시를 계속 사용한다. 누락된 활동을 터미널 출력 시각으로 보충하지 않는다. 새 대기 기록은 보드의 읽기 전용 자료다. 기록 쓰기가 실패해도 Gate 결과에 영향이 없고, 정상 반환 시 지우며 비정상 종료 뒤에는 PID와 프로세스 시작 정보로 무효화한다. 보드 데이터 이관은 필요 없다.

## 검증 전략

| 경계 | 확인할 상황 |
| --- | --- |
| Orch 조회 판독 | 실제 Orca 응답을 본뜬 자료로 같은 `ready`의 작업 중과 종료를 가르고, 오래된 관측과 누락, 미답변 및 응답, Gate 대기 종료, 터미널 재사용을 확인한다. 큐는 직접 확인된 현재 PR, 체크 대기, 대기열, 로그 추정, 큐 종료를 구분한다 |
| 보드 모델 | 워커가 하나인 스펙 단계, 연결이 없어 제목에만 표시되는 워커, 앞 PR 머지 중과 뒤 PR 답변 대기, 서로 다른 줄의 동시 활동을 확인한다. 역할이 다른 워커, 완료했거나 끊긴 줄, 옛 항목에서 새 dispatch가 잘못 붙는 경우도 확인한다 |
| 보드 화면 | 접힌 단계와 워커 줄의 단추가 같은 핸들을 넘기는지, 큐나 여러 워커가 돌 때 단계 단추가 빠지는지 확인한다. Orca 실행 중 터미널로 이동하고, 닫힌 터미널이면 알림을 확인한다. 좁은 화면과 정적 모드에서는 글자와 상대 시각이 계속 읽혀야 한다 |
| 라이브 갱신 | 수락 답장 뒤에도 승인 대기가 열린 동안 `답 기다림`이 유지되는지 확인한다. 사용자 답변과 작업 재개, 그 뒤 종료나 조회 실패를 연속으로 재현한다. 다음 갱신에서 지난 움직임이 사라지고, 다른 출처의 활동이 계속 보이며, 애니메이션 프레임마다 외부 명령이 늘지 않아야 한다 |

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 활동 신호의 원본 | Orca가 관측한 워커 활동과 큐의 직접 차례 기록을 쓴다 | 작성자 | 활성 배정과 실제 작업은 서로 다른 상태다 |
| DECISION2 | 새 활동 정보의 저장 위치 | 활동 표시용 자료는 창의 스냅숏에만 둔다. 살아 있는 Gate가 잠시 남기는 대기 근거는 orch가 소유한다 | 작성자 | 워커 배정과 진행률의 기존 계약을 유지하면서 CI와 리뷰 대기를 구별할 수 있다 |
| DECISION3 | 줄 연결의 근거 | 저장된 단계 번호와 PR 배정을 재사용한다 | 작성자 | 접기 순서와 제목을 바꿔도 워커와 줄의 연결이 바뀌지 않는다 |
