# foreman 작업 폴더 기술 설계

자료가 나뉘지 않게 폴더 이름을 한 번 바꿔 옮긴다. 상태 파일을 옮길 때 만든 [진행 기록, 사용 표시, 표지 파일](../state-layout/design.md)을 다시 쓴다. "새 버전" 은 두 이름을 읽는 PR 2 이후의 플러그인이다.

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
| 폴더 판단, 옛 경로를 지금 경로로 바꾸기 | `lib/paths.ts` 옆의 새 모듈. 보드와 훅도 쓴다 |
| 이동, 이어 하기, 되돌리기 | `lib/state-move.ts` 옆의 새 모듈 |
| 이동 조건과 잠금 | [`move-check.ts`](../../../../skills/orch/scripts/lib/layout/move-check.ts) 를 넓힌다 |
| 루프 없는 저장소와 홈 | [`orphan-repos.ts`](../../../../skills/orch/scripts/lib/cleanup/orphan-repos.ts) 의 머신 잠금만 함께 쓴다. 대상은 `.orch` 가 있는 등록 저장소 전부다 |

다른 코드가 `.orch` 라는 글자로 경로를 만들면 구조 검사가 막는다.

## 인터페이스와 데이터

### 폴더 판단

`.foreman/store-gate/root.json` 을 이동 표시라고 부른다. 위에서부터 처음 맞는 줄을 따른다. "도구의 자료" 는 추적하지 않는 보드, 상태, 대기 목록이다.

| `.orch` | `.foreman` | 판단 |
| --- | --- | --- |
| 진행 기록이 한쪽에 있다 | | 기다린다. 옮기던 프로세스가 죽었으면 이어서 끝낸다 |
| 폴더 | 이동 표시와 도구의 자료가 없음 | 옛 위치. 추적 파일 PR 만 받은 때도 여기다 |
| 표지 파일, 없음, 추적 파일만 있는 폴더 | 이동 표시 있음 | 새 위치. 추적 폴더는 옛 브랜치를 꺼낸 때다 |
| 없음 | 없거나 추적 파일만 있는 폴더 | 새 저장소. 이동을 켰으면 이동 표시부터 쓰고 새 위치, 아니면 옛 위치 |
| 없음 | 다른 도구의 파일이나 폴더 | 옛 위치로 시작하고 알린다 |
| 그 밖 | | 조회, 쓰기, 정리를 막고 두 경로와 이유를 알린다. 빈 기록으로 읽지 않는다 |

추적 파일은 두 폴더 가운데 있는 쪽에서 읽고 그 자리에 쓴다. 같은 이름이 양쪽에 있으면 막는다. 표지가 없으면 다시 만든다.

표지는 `info/exclude` 의 `/.orch` 줄로 무시한다. `/.orch/` 는 폴더에만 맞는다.

**워크트리에는 이 표와 표지를 쓰지 않는다.** 이름은 주 checkout 을 따른다. 다만 `worker-specs` 나 `scratch` 가 다른 이름의 폴더에만 있으면 거기서 읽고 쓴다. 양쪽에 있으면 합치지 않고 남긴다.

### 이동과 겹친 읽기와 쓰기

사용 표시를 두는 `store-gate` 도 함께 움직인다. 지금 규칙에 셋을 더한다.

- 기다릴 때마다, 표시를 만든 직후, 표시를 만들지 못했을 때 폴더를 다시 판단한다. 달라졌으면 지금 자리의 표시를 지우고 처음부터 한다. 권한이 없어 표시 없이 읽었으면 읽은 뒤에도 본다.
- 최상위 폴더는 새 저장소를 시작하는 함수만 만든다.
- 상태 파일의 손잡이는 저장소만 기억하고 폴더 이름은 쓸 때마다 본다.

루프는 다른 저장소의 보드와 대기 목록도 자기 프로세스에서 고친다. 이때도 사용 표시를 남기고 경로를 다시 구한다.

### 이동 앞뒤의 경로

| 경로가 적힌 곳 | 이동 뒤 |
| --- | --- |
| 다른 저장소의 보드를 가리키는 설정 | 읽을 때 바꾼다 |
| git 이 추적하는 설정 | `.foreman` 에서 읽고, 안의 경로는 읽을 때 바꾼다 |
| 대기 목록, 띄우기와 클라우드 기록, Run 등록, 승인 카드의 미리보기 | 읽을 때 바꾼다. 기록은 고치지 않는다 |
| 보드나 지시서 경로를 키로 쓰는 기록 | 키는 늘 `.orch` 꼴로 적고 비교에만 쓴다. 파일을 열거나 있는지 볼 때는 지금 경로로 바꾼다 |
| 지시서와 첨부 안의 절대 경로 | worker 사본을 만들 때 바꾼다 |
| 세션이 `orch` 에 넘긴 옛 경로 | 진입점이 경로뿐인 인자를 바꾼다 |
| 에이전트가 직접 여는 옛 경로 | 실패한다. 알림이 새 경로를 알린다 |

**바꾸기는 양쪽으로 한다.** 경로가 가리키는 저장소의 지금 위치에 맞춰, 저장소마다 이동 순서가 달라도 된다.

추적하지 않는 설정의 글자는 이동 뒤 루프가 고친다. 저장된 경로와 키의 목록은 PR 1 이 만든다. `ORCH_DIR` 로 정한 다른 위치와 링크인 `.orch` 는 옮기지 않는다.

폴더 안의 상대 경로(`store/...`)는 폴더와 함께 움직인다. 그 값은 아래 표의 행이 아니다.

| 파일 | 필드 | 절대 경로인지 | 키인지 | 쓰는 함수 | 읽는 함수 |
| --- | --- | --- | --- | --- | --- |
| `board-file.ts` | `finish.board` | 둘 다 | 아니오 | `updateConfig` | `boardPath` |
| `cleanup-settings.ts`, `handoff-cleanup.ts` | `cleanup.board` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings`, `boardPath` |
| `config-keys.ts` | `finish.specs_dir` | 둘 다 | 아니오 | `updateConfig` | `context` |
| `config-keys.ts` | `cleanup.orch_dir` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings` |
| `config-keys.ts` | `cleanup.previews` | 둘 다 | 아니오 | `updateConfig` | `cleanupSettings` |
| `launch-wait-row.ts` | `LaunchRequest.spec` | 예 | 아니오 | `deferLaunch` | `launchWaits` |
| `cloud-sessions.schema.ts` | `CloudRecord.spec` | 예 | 아니오 | `newCloudRecord` | `cloudRecords` |
| `cloud-active.schema.ts` | `CloudActive.root` | 예 | 아니오 | `noteActive` | `untrackedClouds` |
| `approvals.schema.ts` | `Preview.path` | 예 | 아니오 | `keepPreview`, `htmlPreview`, `saveCardPreview` | `cardRoot` |
| `approvals.schema.ts` | `source.path` | 예 | 아니오 | `htmlPreview` | `intactSha` |
| `step-ready.schema.ts`, `step-ready.ts` | `boards`. `boardKey` 는 파일이 있으면 `realpathSync`, 없으면 `resolve` | 예 | 예 | `withBoardNotices` | `withBoardNotices` |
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
| `followups.schema.ts` | `finish_args` | 보드와 지시서만 | 아니오 | 지금 쓰는 함수 없음 | `restartFinish`, `boardOptionsOf` |
| `launch-history.schema.ts` | `first_input.plan[].path` | 아니오 | 아니오 | 지금 쓰는 함수 없음 | `restoreFirstInput` |
| `work-assignments.schema.ts` | `InputSize.sources.plan[].path` | 아니오 | 아니오 | `measureInput` | `workAssignments` |
| `batches.schema.ts` | `members[].finishArgs` | pid 파일만 | 아니오 | `finishBaseArgs`, `openBatch` | `keepFinish` |
| `queue-join.schema.ts` | `JoinEntry.reply` | 예 | 아니오 | `reply` | `settleJoin` |
| `hooks-log.schema.ts` | `HookLogLine.handler` | 작업 폴더만 | 아니오 | `fire` | 지금 쓰는 함수 없음 |
| `from-workers-moves.schema.ts` | `Move.from` | 예 | 아니오 | `migrateLegacyHandoff` | `legacyHandoffRefusal` |
| `from-workers-moves.schema.ts` | `Move.to` | 작업 폴더와 휴지통 | 아니오 | `migrateLegacyHandoff` | `pruneMoves`, `legacyHandoffRefusal` |

`finish.board` 와 `cleanup.board` 는 상대 경로일 수도 있다. `boardPath` 가 `finish.board` 를 읽고, `cleanupSettings` 가 `cleanup.board` 를 읽어 `handoff-cleanup.ts` 의 `main` 이 `boardPath` 에 넘긴다.

`launchWaitRequest` 가 `LaunchRequest.spec` 을 `realPath` 로 넣고 `deferLaunch` 가 저장한다. `newCloudRecord` 는 그 대기 줄을 `row` 로 복사하므로, 복사본의 `spec` 도 같은 경로다.

`noteActive` 는 `real(orchDir(repo))` 를 적는다. `ORCH_DIR` 이 있으면 그 값의 실제 경로다. 이미 적힌 줄은 끝 슬래시나 링크를 거친 경로일 수 있다. `untrackedClouds` 는 basename 이 폴더 이름인 줄만 작업 폴더로 본다.

`config.json` 에서 작업 폴더를 가리킬 수 있는 키는 위 표의 `finish.board`, `cleanup.board`, `finish.specs_dir`, `cleanup.orch_dir`, `cleanup.previews` 다.

`finish.repo`, `cleanup.repo`, `knowledge.repo` 는 체크아웃이나 다른 저장소다. `finish.pid_file` 은 PID 파일이다. `cleanup.trash` 는 휴지통이다. 그 값은 작업 폴더 조각이 없어 행으로 두지 않았다.

`overlay.md` 는 절차 글이라 경로 키가 없다. `hooks` 절은 `timeouts` 만 있다. `hooks/` 는 이벤트 스크립트라 경로 키가 없다.

`resume-twins` 가 `undelivered.spec` 을 읽는다.

`claimAssignment` 은 지시서 실경로를 저장소 기준 상대 경로로 `WorkAssignment.spec` 에 넣는다. `recoverAssignment` 도 그 값으로 같은 작업을 찾는다.

`executeMain` 은 저장한 상대 경로와 지금 지시서 경로를 키와 같은 폴더 꼴로 맞춘 뒤에 비교한다.

`measureInput` 은 같은 상대 경로를 `input_size.sources.spec.path` 와 `InputSize.sources.plan[].path` 에 넣는다. 그 경로를 다시 여는 함수는 없다.

`registerFrom` 은 출처가 spec 일 때만 지시서 실경로를 `RequestEvent.key` 에 넣는다. 다른 출처의 키는 경로가 아니다. `requestsOf` 가 spec 키로 이미 요청했는지 본다.

`launchedBefore` 는 이력의 `spec` 을 `realPath` 로 풀어 이미 띄웠는지 본다.

`claimAssignment` 은 이력의 절대 경로를 상대 경로로 바꿔 `WorkAssignment.spec` 과 비교한다. 그 비교도 키 꼴로 맞춘다. 파일을 열 때는 지금 폴더로 바꾼다.

`relaunchHoldAt` 은 worktree 로 맞추고, `RelaunchHold.spec` 은 기록에 남는다.

`LaunchHistory.first_input.spec` 과 `first_input.plan[].path` 는 옛 이력에만 있다. 지금 쓰는 함수는 없다. `restoreFirstInput` 이 `readHistorical` 로 그 경로를 연다.

`RunEntry.specs_dir` 는 `fillContext` 가 `pathOf("specs")` 나 주 checkout 기준으로 푼 절대 경로이거나, 인자가 없을 때 `context` 가 그대로 둔 설정 문자열이다.

`queue.log`, `joins[].log`, `entries[].log` 는 `stateFile` 이 만든 절대 경로다. `pid_file` 과 `finish_args` 는 옛 항목에만 있다. `members[].finishArgs` 의 `--pid-file` 은 `pathOf("queue")` 아래이고, 로그 폴더를 지정하면 그 경로가 대신 들어간다.

`JoinEntry.reply` 는 직접 건 큐가 적는다. `reply` 가 `handOverStatePath` 로 만든 `queue-join` 폴더 아래 `reply.json` 의 절대 경로를 넣는다. `settleJoin` 이 그 파일에 결과를 쓴다.

`HookLogLine.handler` 는 `fire` 가 작업 폴더의 `hooks` 파일로 적는다. `decision-pending` 만 그 파일이 없으면 묶음 스크립트 경로가 들어간다. 이 경로를 다시 여는 함수는 없다.

`Move.from` 은 `orchDir` 의 `handoff` 아래 절대 경로다. `Move.to` 는 `pathOf("from-workers")` 아래이거나 휴지통이다. `pruneMoves` 는 `to` 가 있는 항목만 남긴다. `legacyHandoffRefusal` 는 `from` 과 비교한다.

스키마의 경로, 로그, 인자 칸을 열었다. 체크아웃, 워크트리, 로그 본문, 대화 기록 경로는 작업 폴더를 가리키지 않아 행으로 두지 않았다.

`launched-workers.schema.ts` 의 `worktree` 와 `remote-runs.schema.ts` 의 `worktree` 는 워크트리 경로다. 작업 폴더 조각이 없어 행으로 두지 않았다.

지시서 본문의 절대 경로는 저장 레코드가 아니다. `copyWorkerSpec` 이 사본을 만들 때 바꾼다.

정리 표시의 보관한 원본은 그 바꾸기에 들어가지 않는다. `applyMigration` 이 `stateFile("common-rules")` 경로를 `ownMark` 로 본문에 넣는다. `receivedCommon` 이 `keptOriginal` 로 그 파일을 연다. `docs/features/orch/state-layout/state-paths.md` 는 이 글을 폴더와 함께 고치지 않는다고 적는다. 폴더를 옮기면 그 경로는 옛 자리를 가리킨다.

`orch_paths.ts` 의 `main`, `launch-worker.ts` 의 `launchWaitRequest`, `orch-config.ts` 의 `main` 을 열었다. 경로만인 인자의 폴더 이름을 바꾸는 진입점은 아직 없다.

### 명령

**자동 이동은 컴퓨터마다 켜고 기본값은 꺼짐이다.** 그 컴퓨터의 코디네이터가 업무가 비는 때에 머신 설정(`orch config --machine`)으로 켠다. 꺼져 있으면 하루를 세거나 worker 를 막지 않는다.

| `orch paths folder` 뒤의 말 | 하는 일 |
| --- | --- |
| 없음 | 상태와 기다리는 이유를 낸다 |
| `try` | 꺼진 컴퓨터에서도 이 저장소만 옮긴다. 보류도 푼다 |
| `revert`, `enable` | 되돌리고 이 저장소를 보류한다. `enable` 은 보류만 푼다 |
| `scan <폴더>` | Orca 에 없는 저장소를 대상에 더한다. 추적 파일만 있으면 뺀다 |
| `ignore-session <pid>` | 쓰지 않는다고 확인한 세션을 뺀다. 시작 시각이 다르면 무효다 |

`try` 와 `revert` 는 루프가 돌면 루프에 맡기고, 없으면 직접 한다. 부른 명령과 그 부모는 도는 명령으로 세지 않는다.

## 실패와 일관성

### 이동 조건

모두 맞을 때만 옮기고, 아니면 다음 틱에 다시 본다. 확인 범위는 이 컴퓨터다.

- 이 저장소에 살아 있는 worker, 머지 큐, 마무리, 정리와 오래 쥐는 잠금이 없다. 클라우드 작업은 세지 않는다.
- 컴퓨터의 모든 세션과 루프가 새 버전이다. 훅이 남긴 표시로 보고, 아닌 세션을 알린다. 새 버전 세션은 열려 있어도 된다.
- 이 저장소에서 도는 `orch` 명령과 훅이 없다. `--repo` 가 없으면 자식과 작업 폴더로 저장소를 찾고, 그래도 모르면 이 저장소로 본다. 경로를 매번 다시 구하는 긴 대기는 예외 목록에 둔다.
- 주 checkout 이 추적하는 `.orch` 파일이 없다. 있으면 "추적 파일 PR 대기" 이고 하루를 세지 않는다.

`.foreman` 이 폴더가 아니거나 추적하지 않는 파일이 있으면 알리고 `.orch` 로 계속 돈다. 하루를 세지 않는다. `.DS_Store` 와 빈 폴더는 치운다.

루프 없는 저장소와 홈은 머신 잠금을 쥔 루프가 같은 조건으로 하나씩 옮긴다. 루프가 하나도 없으면 다음에 뜨는 루프가 맡는다.

하루가 지나면 새 worker 를 대기열에 두고, 루프가 없으면 이유와 함께 거절한다. 이어 띄우기와 클라우드 시작은 막지 않는다. 옮기거나 보류하면 풀린다.

### 이동 단계

진행 기록은 `store-gate/folder-move.json` 이다. 기존 `move.json` 과 나눠 옛 버전이 지우지 않게 한다.

| 단계 | 여기서 멈췄을 때 다음 명령이 하는 일 |
| --- | --- |
| 1. 잠금을 잡고 `.orch` 안에 진행 기록을 쓴다. 사용 표시를 기다리고 조건을 다시 본다 | 진행 기록을 지우고 옛 위치로 돈다 |
| 2. 무시 줄을 더하고, `.foreman` 의 추적 파일을 `.orch` 로 모으고, 이동 표시를 쓴다 | 조건을 다시 본다. 맞으면 마저 하고, 아니면 돌려놓고 물러난다 |
| 3. `.orch` 를 `.foreman` 으로 바꾼다 | 바뀌었으면 4 로 가고, 아니면 2 와 같다 |
| 4. 표지 파일을 만들고, 결과를 "알림 전" 으로 적고, 진행 기록을 지운다 | 다시 한다 |

2 와 3 이 실패하면 추적 파일을 돌려놓고 물러난다. 4 의 오류는 이어서 한다. 권한이 없으면 고칠 경로와 되돌리는 명령을 알린다.

표지를 두거나 이름을 되돌릴 자리에 누가 `.orch` 폴더를 만들었으면, 정리가 건드리지 않는 `store-gate/late-<시각>/` 으로 옮기고 다시 한다. 그 경로는 결과에 적어 알리고, 거기 적힌 worker 의 워크트리와 브랜치는 자동 삭제에서 뺀다.

루프는 틱마다 "알림 전" 결과를 한 번 알리고, 자신을 다시 띄운다.

워크트리는 그 뒤 하나씩 `worker-specs` 와 `scratch` 만 옮긴다. 살아 있거나 띄우는 중인 worker 가 없을 때, 띄우기와 같은 잠금을 쥐고 한다. 루프가 틱마다 하고, 띄우기는 자기 것을 먼저 옮긴다. 실패해도 저장소는 막지 않는다.

### 자동 삭제

[주인 없는 워크트리와 브랜치의 삭제](../orphan-cleanup/design.md)는 유예, 띄우기, 대기 목록, 다시 띄우기 보류의 기록을 근거로 쓴다. 모두 폴더와 함께 움직인다. 유예를 처음부터 다시 세는 것은 받아들인다.

- 진행 기록이 있거나 폴더를 판단하지 못하면 지우지 않는다. 비었다고 읽으면 살아 있는 worker 를 주인 없는 것으로 볼 수 있다. 옮기지 못한 워크트리도 남긴다.
- [버릴 파일 규칙](../../../../skills/orch/scripts/lib/cleanup/disposable.ts)과 워크트리 삭제는 PR 2 부터 두 이름의 `worker-specs` 와 `scratch` 를 안다. 모르면 `.foreman/scratch/build` 같은 worker 출력을 지운다.

### 되돌리기

폴더째 움직여 이동 뒤의 새 기록도 함께 돌아온다. 워크트리는 이동 때처럼 따로 옮긴다.

| 단계 | 여기서 멈췄을 때 다음 명령이 하는 일 |
| --- | --- |
| 1. 진행 기록과 보류를 쓰고 조건을 다시 본다 | 진행 기록을 지운다. 보류는 남긴다 |
| 2. 표지를 지우고 `.foreman` 을 `.orch` 로 바꾼다 | 바뀌지 않았으면 새로 생긴 `.orch` 폴더를 치우고 다시 한다 |
| 3. 추적 파일을 받은 브랜치의 자리에 두고, 결과를 "알림 전" 으로 적고, 이동 표시와 진행 기록을 지운다 | 다시 한다 |

세션 버전과 추적 파일은 보지 않는다. 시작할 때 worker, 머지 큐, 마무리가 돌거나 `.orch` 가 옛 브랜치의 폴더이면 이유와 함께 거절한다. PR 2 보다 앞선 버전으로 내려가려면 되돌린 뒤 추적 파일 PR 도 되돌린다.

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

`try` 를 부르거나 이동을 켜기 전에는 동작이 바뀌지 않는다. PR 2 의 버전까지는 내려가도 안전하다. 테스트의 홈 보호도 PR 2 에 넣는다.

추적 파일 PR 은 PR 5 뒤에 저장소마다 연다. PR 5 는 스킬에 "셸 명령은 `orch`" 를 적고, PR 7 은 [저장 모델](../../../data-schema.md) 등 문서의 폴더 이름을 바꾼다.
