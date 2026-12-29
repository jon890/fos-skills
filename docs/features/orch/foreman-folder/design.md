# foreman 작업 폴더 기술 설계

자료가 나뉘지 않게 폴더 이름을 한 번 바꿔 옮긴다. 상태 파일을 옮길 때 만든 [진행 기록, 사용 표시, 표지 파일](../state-layout/design.md)을 다시 쓴다. "새 버전" 은 이동 코드(`lib/layout/folder-move.ts`)가 든 플러그인이다. PR 2 의 버전은 두 이름을 읽지만 보드를 고칠 때 사용 표시를 남기지 않아, 함께 돌면 쓰기를 잃을 수 있다.

## 요구사항 연결

| ID | 해결 방법 |
| --- | --- |
| REQ1 | 경로 모듈 하나가 폴더 이름을 정한다. 이동을 켠 컴퓨터에서는 새 저장소가 `.foreman` 으로 시작한다 |
| REQ2 | 상주 루프가 틱마다 조건을 보고 옮긴다. 하루가 지나면 새 worker 를 대기열에 둔다 |
| REQ3 | `.orch` 자리에 표지 파일을 둔다. 옛 버전의 쓰기는 `ENOTDIR` 나 `EEXIST` 로 실패한다 |
| REQ4 | 다음 명령이 이어서 끝내고, 명령 하나로 되돌린다 |
| REQ5 | 추적 파일은 있는 쪽에서 읽고, PR 을 받은 뒤에만 옮긴다 |
| REQ6 | 옛 번들이 경로로 부르는 파일만 `skills/orch` 에 남겨 새 폴더로 넘긴다 |

## 책임과 경계

| 맡는 것 | 모듈 |
| --- | --- |
| 폴더 판단, 최상위 폴더 만들기 | [`folder-place.ts`](../../../../skills/orch/scripts/lib/folder-place.ts). 보드와 훅도 쓴다 |
| 옛 경로를 지금 경로로 바꾸기 | [`folder-paths.ts`](../../../../skills/orch/scripts/lib/folder-paths.ts) |
| 이동, 이어 하기, 되돌리기 | [`folder-move.ts`](../../../../skills/orch/scripts/lib/layout/folder-move.ts). 잠금은 `state-move.ts` 와 함께 쓴다 |
| 이동 조건 | [`folder-check.ts`](../../../../skills/orch/scripts/lib/layout/folder-check.ts). 잠금과 큐 확인은 `move-check.ts` 와 함께 쓴다 |
| 보드와 대기 목록의 사용 표시 | [`usage-mark.ts`](../../../../skills/orch/scripts/lib/usage-mark.ts) |
| 이동 중 옛 버전이 만든 기록 | [`late-records.ts`](../../../../skills/orch/scripts/lib/cleanup/late-records.ts) |
| 루프 없는 저장소와 홈 | [`orphan-repos.ts`](../../../../skills/orch/scripts/lib/cleanup/orphan-repos.ts) 의 머신 잠금만 함께 쓴다. 대상은 `.orch` 가 있는 등록 저장소 전부다 |

다른 코드가 두 폴더 이름을 글자로 적거나 작업 폴더 안의 폴더를 `mkdir -p` 로 만들면 구조 검사가 막는다.

## 인터페이스와 데이터

### 폴더 판단

`.foreman/store-gate/root.json` 을 이동 표시라고 부른다. 위에서부터 처음 맞는 줄을 따른다. "도구의 자료" 는 추적하지 않는 보드, 상태, 대기 목록이다.

| `.orch` | `.foreman` | 판단 |
| --- | --- | --- |
| 진행 기록이 한쪽에 있다 | | 기다린다. 옮기던 프로세스가 죽었으면 이어서 끝낸다 |
| 폴더 | 이동 표시와 도구의 자료가 없음 | 옛 위치. 추적 파일 PR 만 받은 때도 여기다 |
| 표지 파일, 없음, 추적 파일만 있는 폴더 | 이동 표시 있음 | 새 위치. 추적 폴더는 옛 브랜치를 꺼낸 때다 |
| 없음 | 없거나 추적 파일만 있는 폴더 | 새 저장소. 이동을 켰으면 이동 표시부터 쓰고 새 위치, 아니면 옛 위치 |
| 없음 | 다른 도구의 파일이나 폴더 | 옛 위치로 시작하고, 폴더를 처음 만들 때 한 번 알린다 |
| 그 밖 | | 조회, 쓰기, 정리를 막고 두 경로와 이유를 알린다. 빈 기록으로 읽지 않는다 |

추적 파일은 두 폴더 가운데 있는 쪽에서 읽고 그 자리에 쓴다. 같은 이름이 양쪽에 있으면 막는다. 표지가 없으면 다시 만든다. 다른 도구의 `.foreman` 이 `.orch` 폴더와 함께 있으면 옛 위치를 쓴다.

표지는 `info/exclude` 의 `/.orch` 줄로 무시한다. `/.orch/` 는 폴더에만 맞는다.

**워크트리에는 이 표와 표지를 쓰지 않는다.** 이름은 주 checkout 을 따른다. 다만 `worker-specs` 나 `scratch` 가 다른 이름의 폴더에만 있으면 거기서 읽고 쓴다. 양쪽에 있으면 합치지 않고 남긴다.

### 이동과 겹친 읽기와 쓰기

사용 표시를 두는 `store-gate` 도 함께 움직인다. 지금 규칙에 셋을 더한다.

- 기다릴 때마다, 표시를 만든 직후, 표시를 만들지 못했을 때 폴더를 다시 판단한다. 달라졌으면 지금 자리의 표시를 지우고 처음부터 한다. 권한이 없어 표시 없이 읽었으면 읽은 뒤에도 본다.
- 최상위 폴더는 새 저장소를 시작하는 함수만 만든다.
- 상태 파일의 손잡이는 저장소만 기억하고 폴더 이름은 쓸 때마다 본다.

한 프로세스는 멈춘 이동을 한 번만 한도까지 기다린다. 여러 저장소를 훑는 코드는 기다리지 않고, 폴더를 정하지 못한 저장소를 건너뛰며 한 줄로 알린다. 찾던 메인이나 클라우드를 맡은 루프, 대표 후보가 나머지에 없으면 "없다" 대신 "모른다" 로 답한다. 없다고 하면 메인 세션을 하나 더 띄우거나 후보를 기각한다. 컴퓨터 전체의 클라우드 동시 수만은 그 저장소의 기록을 찾지 못하면 시작을 거절한다. 저장소를 폴더째 지웠으면 세지 않는다.

루프는 다른 저장소의 보드와 대기 목록도 자기 프로세스에서 고친다. 이때도 사용 표시를 남기고 경로를 다시 구한다.

다른 저장소의 파일은 경로를 구한 뒤 읽기 전에 폴더가 옮겨질 수 있다. 그때 나오는 `ENOENT` 나 `ENOTDIR` 를 파일이 없는 것으로 보지 않는다.

- 읽기만 하면(보드, 설정, 대기 목록) 지금 자리를 다시 구해 읽는다. 지금 자리에도 없을 때만 없는 것이다. Bash 훅은 설정을 다시 읽어도 열리지 않으면 명령을 막는다. 끊긴 설정 링크도 마찬가지다.
- 읽은 결과로 다른 기록을 지우거나 고치면 읽기와 고치기를 한 사용 표시 안에서 한다. 대기 목록을 읽고 컴퓨터 공용 등록부를 고치는 일이 그렇다. 등록부의 줄을 잃으면 다른 루프가 그 요청을 찾지 못한다.
- 설정은 파일이 없어도 링크가 있으면 설정 오류다. 읽기와 링크 확인을 같은 자리에서 한다. 없으면 지금 자리를 다시 정하고, 자리가 달라졌거나 그사이 파일이 돌아왔으면 둘 다 다시 한다. 추적하는 설정은 옮기는 동안 없어졌다가 같은 자리로 돌아온다. 옛 자리의 링크를 보고 설정이 없다고 하면 기본 보드에 쓴다.
- 틱 동안 쥐는 잠금(대기 목록 재시도)은 놓을 때 지금 자리에서 푼다. 옮기기가 멈춰 풀지 못했으면 그 틱의 프로세스가 끝난 뒤 다음 틱이나 다른 루프가 회수한다. 틱마다 프로세스가 새로 뜬다. 프로세스가 끝나지 않고 대기 처리를 다시 부르면, 처리를 시작하기 전에 `ORCH_DIR` 과 상관없이 그 잠금의 지금 자리에서 푼다. 아직 옮기는 중이면 기다리지 않고 남겨 둔다. 살아 있는 프로세스가 쥔 잠금은 다른 프로세스가 회수하지 않는다.

`orch paths folder` 는 옮기는 중인지 답하는 명령이라 진입점이 설정을 읽지 않는다. 읽으면 이동이 끝나기를 기다리다 답하지 못한다.

### 이동 앞뒤의 경로

| 경로가 적힌 곳 | 이동 뒤 |
| --- | --- |
| 다른 저장소의 보드를 가리키는 설정 | 읽을 때 바꾼다 |
| git 이 추적하는 설정 | `.foreman` 에서 읽고, 안의 경로는 읽을 때 바꾼다 |
| 대기 목록, 띄우기와 클라우드 기록, Run 등록, 승인 카드의 미리보기 | 읽을 때 바꾼다. 기록은 고치지 않는다 |
| 보드나 지시서 경로를 키로 쓰는 기록 | 키는 늘 `.orch` 꼴로 적고 비교에만 쓴다. 파일을 열거나 있는지 볼 때는 지금 경로로 바꾼다 |
| 지시서와 첨부 안의 절대 경로 | worker 사본을 만들 때 바꾼다 |
| 세션이 `orch` 에 넘긴 옛 경로 | 진입점(`fillContext`)이 경로뿐인 인자를 바꾼다. 문장은 그대로 둔다 |
| 열린 승인 카드의 `command`, `then`, `thenRun` | 사용자가 승인한 글자라 그대로 보인다. `orch` 명령의 경로는 실행할 때 진입점이 바꾸고, 다른 명령은 아래 줄과 같다. 새 경로로 고쳐 부르면 승인한 글자와 달라 다시 승인을 묻는다 |
| 에이전트가 직접 여는 옛 경로 | 실패한다. 알림이 새 경로를 알린다 |

**바꾸기는 양쪽으로 한다.** 경로가 가리키는 저장소의 지금 위치에 맞춰, 저장소마다 이동 순서가 달라도 된다. 저장된 칸이 가리키는 다른 저장소를 판단하지 못하면 기다리지 않고 그 칸만 적힌 대로 둔다. 던지거나 기다리면 이 저장소의 기록 전체를 읽지 못한다. 그 파일을 열 때는 이름이 바뀌기 전후의 두 자리에서 먼저 읽고, 둘 다 없을 때만 기다린다. 옮기지 않은 저장소에 있는 다른 도구의 `.foreman` 파일도 적힌 대로 둔다.

추적하지 않는 설정의 글자는 이동 뒤 루프가 고친다. `ORCH_DIR` 로 정한 다른 위치와 링크인 `.orch` 는 옮기지 않는다. `ORCH_DIR` 이 기본 위치를 적은 것이면 끝의 `/` 나 링크를 거친 경로여도 기본 위치로 본다. 옮겨진 다른 저장소의 옛 폴더나 되돌린 다른 저장소의 `.foreman` 을 가리키면 지금 자리를 알리고 멈춘다. 옮기지 않은 채 `ORCH_DIR=.foreman` 을 쓰던 저장소는 `ORCH_DIR` 을 보지 않는 보드와 정리 명령이 막힌다. 이동 표시가 없어 다른 도구의 자료와 구분하지 못한다.

폴더 안의 상대 경로(`store/...`)는 폴더와 함께 움직인다. 그 값은 아래 표의 행이 아니다.

| 파일 | 필드 | 절대 경로인지 | 키인지 | 쓰는 함수 | 읽는 함수 |
| --- | --- | --- | --- | --- | --- |
| `board-file.ts` | `finish.board` | 둘 다 | 아니오 | `updateConfig` | `boardPath` |
| `cleanup-settings.ts`, `handoff-cleanup.ts` | `cleanup.board` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings`, `boardPath` |
| `config-keys.ts` | `finish.specs_dir` | 둘 다 | 아니오 | `updateConfig` | `context` |
| `config-keys.ts` | `cleanup.orch_dir` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings` |
| `config-keys.ts` | `cleanup.previews` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings` |
| `launch-wait-row.ts` | `LaunchRequest.spec` | 예 | 아니오 | `deferLaunch` | `launchWaits` |
| `launch-wait-row.ts` | `LaunchRequest.args` | 받은 경로 인자 | 아니오 | `deferLaunch` | `launchWaits` |
| `launch-wait-row.ts` | `LaunchRequest.originRoot` | 예 | 아니오 | `launchWaitRequest` | `launchWaits` |
| `launch-turn.schema.ts` | `Waiting.root`. 파일 이름은 이 경로의 해시 | 예 | 둘 다 | `publishWaiting` | `waitingRepositories` |
| `cloud-sessions.schema.ts` | `CloudRecord.spec` | 예 | 아니오 | `newCloudRecord` | `cloudRecords` |
| `cloud-active.schema.ts` | `CloudActive.root` | 예 | 아니오 | `noteActive` | `untrackedClouds` |
| `gate.ts` | `active/` 의 파일 이름. orch 루트의 해시 | 예 | 예 | `noteActive` | `countActive` |
| `refresh-state.ts` | `board-refresh/` 의 폴더 이름. 보드 실경로의 해시 | 예 | 예 | `refreshStore` | `refreshStore` |
| `board-auto-notified.schema.ts` | `<보드>#<항목>` | 예 | 예 | `notifyAuto` | `notifyAuto` |
| `board-checks.schema.ts` | `checks` 의 열쇠. `<보드>#` 로 시작한다 | 예 | 예 | `boardKey` | `boardKey` |
| `wait-events.schema.ts` | `WaitEventRecords.boards` | 예 | 예 | `checkWaitEvents` | `checkWaitEvents`, `remapWaitEventNotices` |
| `issues.schema.ts` | `["spec", ...]` 열쇠의 지시서 | 예 | 예 | `prepareIssue` | `prepareIssue` |
| Orca 의 작업 글 | "원본 지시서 경로(정리용)" | 예 | 아니오 | `workerSpecLine` | `specPaths` |
| `approvals.schema.ts` | `Preview.path` | 예 | 아니오 | `keepPreview`, `htmlPreview`, `saveCardPreview` | `cardRoot` |
| `approvals.schema.ts` | `source.path` | 예 | 아니오 | `htmlPreview` | `intactSha` |
| `step-ready.schema.ts`, `step-ready.ts` | `boards`, `released`. `boardKey` 는 파일이 있으면 `realpathSync`, 없으면 `resolve` | 예 | 예 | `withBoardNotices`, `recordReleased`, `pruneReleased` | `withBoardNotices`, `readReleased` |
| `worker-spec-copy.ts` | `copyWorkerSpec` | 예 | 아니오 | `copyWorkerSpec` | `copyWorkerSpec` |
| `launched-workers.schema.ts` | `spec` | 예 | 아니오 | `recordLaunch` | `readLaunch` |
| `launched-workers.schema.ts` | `undelivered.spec` | 예 | 아니오 | `saveUndelivered` | `readLaunch` |
| `work-assignments.schema.ts` | `WorkAssignment.spec` | 아니오 | 예 | `claimAssignment` | `claimAssignment`, `recoverAssignment`, `executeMain` |
| `work-assignments.schema.ts` | `InputSize.sources.spec.path` | 아니오 | 아니오 | `measureInput` | `workAssignments` |
| `verifications.schema.ts` | `RequestEvent.key` | spec 출처만 | 예 | `registerFrom` | `requestsOf` |
| `verifications.schema.ts` | `ChoiceEvent.spec.path` | 예 | 아니오 | `registerSpecChoice` | `eventProblem` |
| `launch-history.schema.ts` | `LaunchHistory.spec` | 예 | 아니오 | `recordHistory` | `launchHistory`, `launchedBefore`, `claimAssignment` |
| `launch-history.schema.ts` | `first_input.spec` | 아니오 | 아니오 | 지금 쓰는 함수 없음 | `restoreFirstInput` |
| `relaunch-hold.schema.ts` | `RelaunchHold.spec` | 예 | 아니오 | `holdRelaunch` | `parseRelaunchHold` |
| `loop-runs.schema.ts` | `RunEntry.specs_dir` | 둘 다 | 아니오 | `fillContext`, `context`, `registerRun` | `registeredRuns`, `tickRuns` |
| `auto-merge.schema.ts` | `queue.log` | 예 | 아니오 | `openQueueLog`, `autoMergeStep` | `queueEndLine`, `forgetUndecided`, `readView`, `activeAutoLog` |
| `auto-merge.schema.ts` | `joins[].log` | 예 | 아니오 | `openQueueLog`, `joinRunning` | `joinEndLine`, `endJoins` |
| `bot-prs.schema.ts` | `entries[].log` | 예 | 아니오 | `botPrStep` | `settle`, `announce` |
| `followups.schema.ts` | `pid_file` | 예 | 아니오 | 지금 쓰는 함수 없음 | `restartFinish` |
| `followups.schema.ts` | `finish_args` | 받은 경로 인자 | 아니오 | 지금 쓰는 함수 없음 | `restartFinish`, `boardOptionsOf` |
| `launch-history.schema.ts` | `first_input.plan[].path` | 아니오 | 아니오 | 지금 쓰는 함수 없음 | `restoreFirstInput` |
| `work-assignments.schema.ts` | `InputSize.sources.plan[].path` | 아니오 | 아니오 | `measureInput` | `workAssignments` |
| `batches.schema.ts` | `members[].finishArgs` | pid 파일과 받은 경로 인자 | 아니오 | `finishBaseArgs`, `openBatch` | `keepFinish` |
| `queue-join.schema.ts` | `JoinEntry.reply` | 예 | 아니오 | `reply` | `settleJoin` |
| `hooks-log.schema.ts` | `HookLogLine.handler` | 작업 폴더만 | 아니오 | `fire` | 지금 쓰는 함수 없음 |
| `night-log.schema.ts` | `Progress.lastReport` | 예 | 아니오 | `nightStep` | `brief` |
| `from-workers-moves.schema.ts` | `Move.from` | 예 | 아니오 | `migrateLegacyHandoff` | `readMoves`, `legacyHandoffRefusal` |
| `from-workers-moves.schema.ts` | `Move.to` | 작업 폴더와 휴지통 | 아니오 | `migrateLegacyHandoff` | `readMoves`, `pruneMoves`, `legacyHandoffRefusal` |

줄마다의 확인은 [`stored-paths.spec.ts`](../../../../skills/orch/scripts/lib/stored-paths.spec.ts) 와 그 머리에 적은 테스트가 한다. 아래는 표만으로 알기 어려운 것이다.

- 설정에서 작업 폴더를 가리킬 수 있는 키는 표의 `finish.*`, `cleanup.*` 다. 설정을 읽는 `loadConfig` 가 한 번에 바꾼다. `finish.repo`, `cleanup.repo`, `knowledge.repo`, `finish.pid_file`, `cleanup.trash` 와 기록의 워크트리, 로그 본문, 대화 기록 경로는 작업 폴더 조각이 없어 행으로 두지 않았다.
- `newCloudRecord` 는 대기 줄을 `row` 로 복사하므로 그 안의 `spec` 과 `args` 도 함께 바꾼다.
- `untrackedClouds` 는 basename 이 두 폴더 이름 가운데 하나인 줄만 작업 폴더로 본다.
- `claimAssignment` 과 `recoverAssignment` 는 저장소 기준 상대 경로인 `WorkAssignment.spec` 으로 같은 작업을 찾는다. `executeMain` 은 지금 지시서 경로를 키와 같은 폴더 형식으로 맞춘 뒤에 비교한다. 이력의 절대 경로와 비교할 때도 키 형식으로 맞춘다.
- `RequestEvent.key` 는 출처가 spec 일 때만 지시서 경로다. 다른 출처의 키는 경로가 아니다.
- `first_input.spec` 과 `first_input.plan[].path` 는 옛 이력에만 있고 `restoreFirstInput` 이 연다.
- `members[].finishArgs` 에는 `--pid-file` 말고도 큐가 받은 `--config` 와 `--finish-arg` 의 값이 든다. 옛 `finish_args` 도 같다.
- `InputSize.sources`, `ChoiceEvent.spec.path`, `HookLogLine.handler` 와 모델 확인 기록의 명령 경로는 다시 여는 함수가 없어 바꾸지 않는다. 사람이 읽는 기록이다.
- 지시서 본문의 절대 경로는 저장 레코드가 아니다. `copyWorkerSpec` 이 사본을 만들 때 바꾼다. 사본의 이름은 키 형식의 해시라 같은 지시서를 다시 보내면 같은 파일에 쓴다.
- 정리 표시에는 `applyMigration` 이 적은 보관한 원본(`stateFile("common-rules")`)의 경로가 있다. 폴더를 옮기면 옛 자리를 가리키므로 `keptOriginal` 이 읽을 때 바꾼다.
- 진입점은 `orch <묶음> <동작>` 형식의 명령만 지난다. 스크립트를 경로로 직접 부르는 옛 형식의 인자는 바꾸지 않는다.

### 명령

**자동 이동은 컴퓨터마다 켜고 기본값은 꺼짐이다.** 그 컴퓨터의 코디네이터가 업무가 비는 때에 머신 설정(`orch config --machine`)으로 켠다. 꺼져 있으면 하루를 세거나 worker 를 막지 않는다.

| `orch paths folder` 뒤의 말 | 하는 일 |
| --- | --- |
| 없음 | 상태와 기다리는 이유를 낸다 |
| `try` | 꺼진 컴퓨터에서도 이 저장소만 옮긴다. 보류도 푼다 |
| `revert`, `enable` | 되돌리고 이 저장소를 보류한다. `enable` 은 보류만 푼다 |
| `scan <폴더>` | Orca 에 없는 저장소를 대상에 더한다. 추적 파일만 있으면 뺀다 |
| `ignore-session <pid>` | 쓰지 않는다고 확인한 세션을 뺀다. 시작 시각이 다르면 무효다 |

`try` 와 `revert` 는 루프가 돌면 `store-gate/folder-ask.json` 으로 루프에 맡기고, 없으면 직접 한다. 폴더의 모양 때문에 옮길 수 없으면 맡기지 않고 거절한다. 부른 명령과 그 부모는 도는 명령으로 세지 않는다.

## 실패와 일관성

### 이동 조건

모두 맞을 때만 옮기고, 아니면 다음 틱에 다시 본다. 확인 범위는 이 컴퓨터다.

- 이 저장소에 살아 있는 worker, 머지 큐, 마무리, 정리와 오래 쥐는 잠금이 없다. 클라우드 작업은 세지 않는다. 클라우드 결과를 받는 잠금(`cloud-sessions.json.codex-<id>.lock`)은 놓을 때 경로를 다시 구하므로 쥔 채 옮겨도 된다.
- 컴퓨터의 모든 세션과 루프가 새 버전이다. 훅과 루프가 남긴 표시로 보고, 아닌 세션을 알린다. 버전 번호가 아니라 이동 코드가 있는지를 적는다. 새 버전 세션은 열려 있어도 된다.
- 이 저장소에서 도는 `orch` 명령과 훅이 없다. 인자의 경로가 이 저장소를 가리켜도 센다. `--repo` 가 없으면 자식과 작업 폴더로 저장소를 찾고, 그래도 모르면 이 저장소로 본다. 경로를 매번 다시 구하는 긴 대기는 예외 목록(`folder-process.ts`)에 두고, 지금은 `orch slot` 뿐이다.
- 주 checkout 이 추적하는 `.orch` 파일이 없다. 있으면 "추적 파일 PR 대기" 이고 하루를 세지 않는다. git 이 추적 목록을 내지 못하면 없는 것으로 보지 않고 물러난다. 되돌릴 때도 같다.
- 주 checkout 의 `.git` 이 폴더다. 서브모듈과 `--separate-git-dir` 저장소는 파일이라 경로를 바꾸는 코드가 워크트리로 본다. 옮기지 않고 하루도 세지 않는다.
- 기다리는 사이 사용자가 맡긴 일을 취소하거나 바꾸지 않았고, 보류하지도 않았다. 진행 기록을 쓴 뒤 다시 본다. 되돌릴 때도 맡긴 일을 본다.

`.foreman` 이 폴더가 아니거나 추적하지 않는 파일이 있으면 알리고 `.orch` 로 계속 돈다. 하루를 세지 않는다. `.DS_Store` 와 빈 폴더는 치운다.

루프 없는 저장소와 홈은 머신 잠금을 쥔 루프가 같은 조건으로 하나씩 옮긴다. 루프가 하나도 없으면 다음에 뜨는 루프가 맡는다.

자동 이동을 켠 컴퓨터에서 처음 시도한 때부터 하루를 센다. [대기 기록](../../../../skills/orch/scripts/lib/layout/folder-wait.schema.ts)에 처음 시도한 시각과 마지막 확인 시각을 적는다. 자동 이동을 끄거나 대상을 보류하거나 폴더를 옮길 수 없는 구조가 되면 기록을 지운다. 기록이나 시각을 읽을 수 없거나 시계가 뒤로 가면 막지 않는다.

하루가 지나면 새 worker 를 대기열에 두고, 루프가 없으면 이유와 함께 거절한다. 저장소마다 한 번 알리고, `orch worker wait-list` 와 `orch paths folder` 에서 기다리는 이유와 이동을 보류하는 명령(`orch paths folder revert`)을 보인다. 이어 띄우기와 클라우드 시작은 막지 않는다. 옮기거나 보류하면 풀린다.

### 이동 단계

진행 기록은 `store-gate/folder-move.json` 이다. 기존 `move.json` 과 나눠 옛 버전이 지우지 않게 한다.

| 단계 | 여기서 멈췄을 때 다음 명령이 하는 일 |
| --- | --- |
| 1. 잠금을 잡고 `.orch` 안에 진행 기록을 쓴다. 사용 표시를 기다리고 조건을 다시 본다 | 진행 기록을 지우고 옛 위치로 돈다 |
| 2. 무시 줄을 더하고, `.foreman` 의 추적 파일을 `.orch` 로 모으고, 이동 표시를 쓴다 | 추적 파일을 돌려놓고 물러난다 |
| 3. `.orch` 를 `.foreman` 으로 바꾼다 | 바뀌었으면 4 로 가고, 아니면 물러난다 |
| 4. 표지 파일을 만들고, 결과를 "알림 전" 으로 적고, 진행 기록을 지운다 | 다시 한다 |

이름을 바꾸기 전에 죽었으면 조건이 맞아도 마저 하지 않는다. 다음 명령은 2초만 쓰는 훅일 수 있고, 그사이 옛 버전이 `.orch` 에서 일을 시작했을 수 있다.

2 와 3 이 실패해도 추적 파일을 돌려놓고 물러난다. 4 의 오류는 이어서 한다. 권한이 없으면 고칠 경로와 되돌리는 명령을 알린다.

표지를 두거나 이름을 되돌릴 자리에 누가 `.orch` 폴더를 만들었으면, 정리가 건드리지 않는 `store-gate/late-<시각>/` 으로 옮기고 다시 한다. 그 경로는 결과에 적어 알리고, 거기 적힌 worker 의 워크트리와 브랜치는 자동 삭제에서 뺀다.

루프는 틱마다 "알림 전" 결과를 한 번 알리고, 자신을 다시 띄운다. 직접 부른 `try` 와 `revert` 는 결과를 화면에 내므로 다시 알리지 않는다.

워크트리는 그 뒤 하나씩 `worker-specs` 와 `scratch` 만 옮긴다. 거기서 살아 있거나 띄우는 중인 worker 가 없을 때, 같은 진행 기록으로 저장소의 명령을 멈춰 두고 한다. 워크트리마다 쥐는 띄우기 잠금이 없어서다. 뒤에 시작한 띄우기는 기다리고, 먼저 시작한 띄우기는 프로세스 목록에 보인다. 루프가 틱마다 하고, 기존 워크트리에 띄울 때는 띄우기가 먼저 옮긴다. 실패해도 저장소는 막지 않는다.

### 자동 삭제

[주인 없는 워크트리와 브랜치의 삭제](../orphan-cleanup/design.md)는 유예, 띄우기, 대기 목록, 다시 띄우기 보류의 기록을 근거로 쓴다. 모두 폴더와 함께 움직인다. 유예를 처음부터 다시 세는 것은 받아들인다.

- 진행 기록이 있거나 폴더를 판단하지 못하면 지우지 않는다. 비었다고 읽으면 살아 있는 worker 를 주인 없는 것으로 볼 수 있다. 옮기지 못한 워크트리도 남긴다.
- [버릴 파일 규칙](../../../../skills/orch/scripts/lib/cleanup/disposable.ts)과 워크트리 삭제는 PR 2 부터 두 이름의 `worker-specs` 와 `scratch` 를 안다. 모르면 `.foreman/scratch/build` 같은 worker 출력을 지운다.

### 되돌리기

폴더째 움직여 이동 뒤의 새 기록도 함께 돌아온다. 워크트리는 이동 때처럼 따로 옮긴다.

| 단계 | 여기서 멈췄을 때 다음 명령이 하는 일 |
| --- | --- |
| 1. 보류와 진행 기록을 쓰고 조건을 다시 본다. 물러나면 여기서 쓴 보류도 지운다 | 진행 기록을 지운다. 보류는 남긴다 |
| 2. 표지를 지우고 `.foreman` 을 `.orch` 로 바꾼다 | 바뀌지 않았으면 새로 생긴 `.orch` 폴더를 치우고 다시 한다 |
| 3. 추적 파일을 받은 브랜치의 자리에 두고, 결과를 "알림 전" 으로 적고, 이동 표시와 진행 기록을 지운다 | 다시 한다 |

이름을 바꾸기 전에 실패하면 새 위치를 그대로 쓰고 이유를 알린다. 세션 버전과 `.orch` 의 추적 파일은 보지 않는다. 이름을 바꾼 뒤 추적 목록을 읽지 못하면 끝내지 않고 이유를 알리며, 읽을 수 있게 되면 다음 명령이 끝낸다. 시작할 때 worker, 머지 큐, 마무리가 돌거나 `.orch` 가 옛 브랜치의 폴더이면 이유와 함께 거절한다. PR 2 보다 앞선 버전으로 내려가려면 되돌린 뒤 추적 파일 PR 도 되돌린다.

### 추적 파일의 순서

1. 이 저장소를 쓰는 모든 컴퓨터의 `orch paths folder` 가 옛 버전이 없다고 낸다. 옛 버전은 PR 을 받으면 설정을 찾지 못한다.
2. 담당 코디네이터가 PR 로 파일과 문서의 경로를 옮긴다. 문서와 스크립트는 `orch paths <이름>` 을 쓴다.
3. 주 checkout 이 PR 을 받고, 작업이 끝나면 루프가 옮긴다. 먼저 옮기면 git 이 PR 받기를 거절한다.

### 스킬 폴더 이름

`skills/orch` 에는 넘겨주는 파일만 남긴다. 직접 실행되는 진입점, 루프, 훅은 `skills/foreman` 의 `main` 을 부른다. import 되는 명령 표와 orca, 승인 래퍼는 같은 이름을 다시 내보낸다. `ORCH_SCRIPTS_DIR` 이 옛 폴더면 새 폴더로 읽는다. `SKILL.md` 는 두지 않는다.

폴더 링크는 [기여 안내](../../../contributing.md#저장소-구조)가 금지한다. PR 6 이 넘겨주는 파일의 예외를 적는다.

이름은 스크립트로 바꾼다. #2020 과 #2026 이 머지되고 `skills/orch` 를 고치는 열린 PR 이 없을 때, 새 worker 를 멈추고 최신 main 에서 돌려 바로 머지한다.

### 지원 종료

셸에 복사한 `orch` 와 docker 래퍼가 찾는 파일은 기한 없이 둔다. 나머지 넘겨주는 파일은 모든 컴퓨터에 이름 변경 전 세션과 루프가 없으면 지운다. 표지 파일과 두 이름 읽기는 남은 저장소가 없고 30일이 지나면 뺀다.

## 검증 전략

테스트는 임시 폴더와 메모리 git 으로, 인수 검증은 복제한 저장소에서 실제 git, 옛 버전, 강제 종료로 한다.

REQ1, REQ3, REQ5 는 판단 표의 줄마다 읽기와 쓰기를 비교한다. REQ2, REQ4 는 조건을 하나씩 어긋나게 하고, 단계마다 멈춘 뒤 파일을 비교한다. REQ6 은 이름 변경 직전 버전의 실행기, 훅, 루프로 새 번들을 부른다.

확인할 예외:

- REQ2: 여러 루프가 한 홈이나 저장소를 보면 하나만 옮긴다.
- REQ2: 추적 파일 PR 을 받기 전에는 하루가 지나도 worker 를 시작하고 다시 띄운다.
- REQ2: 띄우기와 워크트리 이동이 겹쳐도 worker 의 경로가 사라지지 않는다.
- REQ3: 표시를 만들거나 기다리는 사이 폴더 이름이 바뀌어도 새 위치에서 읽고 한 번만 쓴다.
- REQ3: 옮긴 저장소가 둘 이상이어도 서로의 알림 기록을 지우지 않는다.
- REQ3: 이동 전후와 두 폴더가 함께 있을 때 살아 있는 worker 의 워크트리를 지우지 않는다.
- REQ3: 옛 브랜치를 꺼내 생긴 `.orch` 에 옛 버전이 쓴 파일이 있으면 막는다.
- REQ4: 권한 오류로 멈추면 이유를 알리고, 권한을 고치면 이어 한다.
- REQ4: 옮기거나 되돌리다 죽은 뒤 옛 버전이 `.orch` 에 쓰거나 worker 를 시작해도, 새 버전이 기록을 남긴 채 끝낸다. 그 worker 의 워크트리와 브랜치는 자동으로 지우지 않는다.
- REQ4: 되돌린 직후에도 워크트리의 `scratch` 를 읽고 옮긴다.
- REQ5: 워크트리의 `.foreman` 에 새로 만든 추적할 파일은 옮기지 않는다.
- REQ5: 추적 파일을 로컬에서 고쳐 PR 을 받지 못하면 그 파일을 알린다.
- REQ5: PR 을 받은 뒤, 이동 뒤, 되돌린 뒤 `git status` 가 비어 있고 커밋이 늘지 않는다.
- REQ6: 옛 루프가 새 번들로 넘어가고, PATH 의 옛 래퍼도 알아본다.

- PR 5 시작 전 실측: 추적 파일이 없고 다른 저장소가 가리키지 않는 저장소 하나에서 `try`, worker 하나 실행, `revert`, 다시 `try` 를 하고 파일 수를 비교한다.
- PR 6 시작 전 실측: 임시 설정 폴더에 설치해 두 스킬이 하나씩만 보이는지 본다.

## 결정

| ID | 결정 | 답 | 누가 | 근거 |
| --- | --- | --- | --- | --- |
| DECISION1 | 옛 자리에 둘 것 | 링크가 아니라 표지 파일이다 | 작성자 | 표 아래에 적었다 |
| DECISION2 | 이동을 시작하는 때 | 컴퓨터마다 켠다. 모두 끝나면 기본값을 켠다 | 코디네이터 대리 2026-12-28 | 플러그인 갱신만으로 시작하지 않게 한다 |
| DECISION3 | 스킬 폴더를 바꿀 때 | 이동 코드의 PR 뒤다 | 작성자 | 먼저 바꾸면 그 PR 들이 충돌한다 |

링크를 두면 옛 버전(0.817.1)의 쓰기가 성공해 REQ3 과 어긋난다. 링크도 옛 브랜치를 꺼내면 git 이 폴더로 바꾼다. 스펙은 바꾸지 않는다.

## PR 나눔

| 번호 | 이름 | 맡는 요구사항 | 앞 PR |
| --- | --- | --- | --- |
| 1 | 경로를 한 모듈로 모으기 | REQ1 | - |
| 2 | 두 이름 읽기와 경로 바꾸기 | REQ3, REQ5 | 1 |
| 3 | 이동과 되돌리기 명령 | REQ2, REQ4 | 2 |
| 4 | 하루 뒤 새 worker 붙잡기 | REQ2 | 3 |
| 5 | 컴퓨터마다 켜는 자동 이동 | REQ1, REQ2 | 4 |
| 6 | 스킬 폴더 이름 변경 | REQ6 | 5 |
| 7 | 자동 이동의 기본값을 켜짐으로 | REQ1, REQ2 | 5 |

`try` 를 부르거나 이동을 켜기 전에는 동작이 바뀌지 않는다. PR 2 의 버전까지는 내려가도 읽고 쓴다.

추적 파일 PR 은 PR 5 뒤에 저장소마다 연다. PR 5 는 스킬에 "셸 명령은 `orch`" 를 적고, PR 7 은 [저장 모델](../../../data-schema.md) 등 문서의 폴더 이름을 바꾼다.
