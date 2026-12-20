# Orca 메시지로 기다리기

저장소마다 `orch loop start` 로 상주 루프를 등록한 뒤 턴을 끝낸다. 루프는 저장소의 메인 코디네이터 하나가 맡는다. 막히거나 넘겨받는 경우는 [`requests.md`](requests.md) 를 따른다. worker 질문·보고와 루프 알림은 Orca 가 코디네이터를 깨운다. 별도 대기 프로세스는 두지 않는다.

## 메시지가 오면

`STEP-READY auto`·`STEP-READY ask` 를 받았거나 `worker_done`·머지·배포 알림으로 깨어났을 때 그 보드 항목의 다음 단계가 `[auto]` 나 `[ask]` 면 [`replying.md` 「다음 단계 이어 가기」](replying.md#다음-단계-이어-가기)를 따른다.

제목이 `APPROVED <id>`·`REVISE <id>` 이거나 payload `source` 가 `board-approval` 인 메시지는 [`replying.md` 「보드 승인」](replying.md#보드-승인)을 따른다.

사용자와 대화 중에 깨어나면 **사용자 답을 먼저 하고 깨운 메시지는 답에 덧붙이거나 다음 턴에 처리한다. 결정 질문이면 사용자에게 같이 묻는다.** 사용자 입력 시각으로 알림을 미루지 않는다.
Orca 가 check 명령을 지정한 깨움은 그 명령으로 읽는다. orch 감시 스크립트는 `check --peek` 또는 `check --all` 만 쓰고 메일을 읽음 처리하지 않는다.
`worker_done` 만으로 완료로 보지 않고 [완료 검증](verification.md)에 따라 PR 의 MERGED 와 근거를 확인한다.

## 루프 알림

루프는 등록된 Run 에 status 메시지를 보낸다. subject 첫 낱말은 알림 종류이고 payload 의 source 는 orch-loop 다. 알림 종류의 원본은 그 알림을 내는 `scripts/loop/steps/` 의 단계 파일과 `scripts/loop/lifecycle.ts` 다.

gh 가 GitHub 에 연결하지 못하면 루프는 `loop.log` 에 그 틱의 `LOOP-GH-OFFLINE` 을 한 줄 남긴다.
같은 틱의 나머지 gh 호출은 건너뛰고 질문 확인과 로컬 정리는 계속한다. 다음 틱에서 다시 연결을 시도한다.
Draft 의 CI 도 감시하고 같은 HEAD 의 통과와 실패 이벤트를 보낸다. 봇 리뷰 요청을 설정했으면 Draft 의 리뷰도 요청한다. 같은 HEAD 의 CI 를 통과한 Draft PR 이 있으면 worker 를 머지 대기로 본다.

CI 실패, 충돌, 멈춤과 조회 실패는 기존 중복 억제 규칙을 따른다. 보내지 못하면 NOTICE-FAIL 을 기록하고 다음 틱에서 다시 시도한다. Run 없는 옛 루프는 로그에만 남긴다.
Draft 와 Ready PR 에서 검사 실패는 같은 알림 절차를 따른다. 옛 `queue.hold_check` 설정은 `orch doctor` 가 삭제 명령을 안내한다.
리뷰 체크가 리뷰 계정의 사용 한도로 실패하면 고칠 실패가 아니라 worker 에게 보내지 않는다. `CI-FAILED` 에 한도 실패와 초기화 시각만 적는다. 판정은 [`overlay.md`](overlay.md) 의 리뷰 체크 한도와 같다.
한도는 리뷰 계정 전체의 장애라, 같은 초기화 시각의 한도를 알린 지 12시간 안이면 다른 PR 이나 새 HEAD 의 같은 실패는 다시 알리지 않고 `loop.log` 에 `CI-QUOTA` 만 남긴다(`state/review-outage.json`).
DONE-SUSPECT 는 준비 근거 없는 완료 보고, WORKER-LOST 는 끊긴 worker 를 뜻한다. 완료·끊김 이벤트와 보드 PR 연결도 루프가 맡는다. 첫 루프 틱은 지난 완료 보고를 알리지 않는다. WORKER-LOST 도 그 Run 의 기록이 없으면 이미 끊긴 dispatch 를 알리지 않고 기록만 남긴다. 기록이 있는 뒤부터, task 가 끝나지 않은 dispatch 가 새로 끊기면 그 틱에 바로 보낸다. 같은 틱에 여러 건이면 본문 하나에 모은다.
Claude Code 의 Bash 훅은 worker 가 맡은 PR 이 열려 있으면 `worker_done` 호출을 먼저 막는다. 훅을 읽지 않는 실행 환경에서는 루프가 아래 규칙으로 처리한다.
`--no-pr`, `review` 행, 독립된 `머지하지 않는다` 지시로 띄운 dispatch 는 `completion: none` 을 기록해 준비 보고가 없어도 DONE-SUSPECT 에서 뺀다. 「머지는 사람이 한다」 처럼 사람에게 머지를 맡기는 독립 문장이나 허락 줄의 문장도 같은 기록을 남긴다. 허락 줄의 `PR 은 열지 않는다` 나 독립된 `커밋·PR 없음` 줄처럼 PR 을 열지 않는 지시서도 같은 기록을 남겨, 정리가 지시서를 휴지통으로 옮긴 뒤에도 그 값으로 분류한다. 문장 앞 목록 기호와 번호는 허용하며, 배경 속 인용·코드 예시·「머지는 코디네이터가 한다」 는 제외 근거가 아니다. 완료 기준 절에 `준비됨` 보고를 요구하면 행과 지시의 자동 제외보다 그 요구를 우선한다. 정리 뒤에도 영구 이력의 같은 값을 쓴다.
PR 없는 완료 보고는 허락 줄에 PR 을 열지 않는다는 문장(`PR 은 열지 않는다`, `스펙만으로 PR 을 열지 않는다`, `PR 없음`)이 있거나 다른 저장소에서 작업을 띄운 경우에만 준비 상태 없이 인정하며, worker_done 첫 줄은 `완료:`여야 한다. 완료 기준에 `MERGED`가 없다는 사실만으로 PR 없는 일로 보지 않는다. PR 을 여는 일의 `완료:` 보고에는 `orch worker report --ready` 로 보낸 준비 보고가 필요하다. 이전에 보낸 status 나 question 형식의 준비 보고도 읽는다.
제외 기록이 없는 옛 리뷰 dispatch 는 지시서나 첫 status 의 `판정:` 줄로 알아보고, 앞서 보낸 결과 status 가 있어야 정상 완료로 본다. 지시서는 띄우기 기록이 지워진 뒤에도 영구 이력으로 찾는다.
**PR 이 열린 채 온 `worker_done`(준비 근거가 없거나, 준비됨 뒤에도 PR 이 OPEN)은 DONE-SUSPECT 로 알리기 전에 루프가 그 worker 에게 되돌린다.** dispatch 는 이미 completed 로 닫혀 `send` 는 `ENDED`, `resume` 은 `RESUME-FAIL` 이 되므로, 루프가 `lib/worker/continue-worker.ts` 로 지시서와 「PR #N 이 아직 열려 있다. 머지될 때까지 맡는다」 를 후속 지시(`send-to-worker --spec --note`)로 보낸다. Orca 가 끝난 dispatch 에 후속 Task 를 열어 같은 워크트리에서 새 dispatch 로 이어진다. 이어 맡으면 DONE-RETURNED 하나만 알리고 DONE-SUSPECT 는 보내지 않는다. 조건은 아래와 같다.
- 지시서(띄우기 기록, 없으면 영구 이력)의 브랜치에 열린 PR 이 있다. 리뷰 worker, `completion: none` dispatch, `outcome failed` 보고는 대상이 아니다
- 사람에게 머지를 맡겼으면 worker 에게 되돌리지 않는다. 완료 기준이 요구한 준비 보고가 없으면 DONE-SUSPECT 만 보낸다
- dispatch 가 살아 있지 않다
- 같은 PR 은 한 번만 되돌린다. 이어 맡은 worker 가 또 일찍 끝내면 그때는 DONE-SUSPECT 로 알린다
- 이어 맡은 worker 의 근거 없는 완료 보고라도 그 브랜치에 열린 PR 이 없고, 처음 띄운 dispatch 뒤에 머지된 PR 이 있으면 알리지 않는다. 처음 띄운 dispatch 는 영구 이력의 `retry_of` 로 찾는다. 되돌리는 사이에 머지되면 머지 시각이 새 dispatch 보다 앞서기 때문이다
- 이어 맡기지 못하면 이유와 `orch worker continue --dispatch <id>` 를 DONE-SUSPECT 에 적는다. 같은 명령을 코디네이터가 직접 불러도 된다

**PR 을 열기 전에 온 근거 없는 `worker_done` 도 루프가 같은 워크트리의 worker 에게 한 번 되돌린다(사용자 결정 2026-12-05).** 브랜치에 열린 PR 도, 띄운 뒤 머지된 PR 도 없을 때다. 후속 지시는 "앞서 보낸 worker_done 은 취소한다. 아직 PR 이 없다" 로 시작해 지시서의 남은 일을 이어 하게 하고, DONE-RETURNED 를 알린다. 대상에서 빼는 dispatch 는 위 목록과 같고, 허락 줄이 PR 을 열지 않는다고 정한 지시서도 뺀다. 보고 첫 줄이 `완료:` 가 아니어서 근거 없는 완료가 됐을 뿐이기 때문이다.
- 같은 브랜치의 PR 없는 단계는 한 번만 되돌린다. 두 번째는 이유와 `orch worker continue --dispatch <id>` 를 DONE-SUSPECT 에 적는다
- 되돌린 worker 가 PR 을 연 뒤 또 일찍 끝내면 위의 열린 PR 규칙으로 한 번 더 되돌린다

DONE-SUSPECT 는 `state/done-seen/<Run>.json` 의 `suspects`(dispatch 목록), 되돌린 기록은 같은 파일의 `returned`(dispatch 와 `pr:<번호>`, PR 없이 되돌렸으면 `branch:<브랜치>`), WORKER-LOST 는 `state/wait-important-lost.json` 의 `<Run>.<dispatch>` 가 보낸 기록이다. Run 키가 아직 없으면 이미 끊긴 dispatch 를 `history` 로만 적고 보내지 않는다. 루프를 다시 띄워도 이 파일이 남아 같은 dispatch 의 알림을 한 번만 보낸다. 끝난 task(`completed`, `failed`, `abandoned`, `canceled`, `cancelled`)와 해제된 dispatch(`released`, `dispatch_inactive`, 터미널이나 소유가 released)는 보내지 않는다.
UNANSWERED 는 600초 넘게 남은 기술 질문 id 묶음이다. 같은 묶음은 다시 보내지 않고 질문이 추가되거나 해결되면 다시 확인한다.
끝나거나 해제된 dispatch, 끝난 Task, `dispatch_inactive` 로 닫은 질문은 제외한다. Orca 의 전달 실패 알림(id 가 `msg_undelivered_` 또는 `msg_followup_` 로 시작하거나 제목이 `Mail did not reach the finished worker` 인 메일)도 그 dispatch 가 끝났거나 해제됐으면 답할 질문이 아니라 제외한다. `orch doctor` 의 UNANSWERED 도 같다. Task 상태를 읽지 못하면 경고 한 줄을 남기고 질문을 유지한다.
승인이나 거절로 답한 권한 요청(같은 승인 번호의 결과 status 가 답함이나 만료)도 제외한다. 결과를 읽지 못하면 경고 한 줄을 남기고 요청을 유지한다.
다른 맥에서 온 질문은 답해도 이쪽에서 알 수 없어, 답한 뒤 `orch question close <질문 id> --reason <이유>` 로 닫는다. UNANSWERED 본문이 그 질문마다 이 명령을 안내한다.
질문을 보낸 터미널이 사라진 질문(계정 전환이나 한도로 worker 가 새 터미널에서 다시 떴다)은 답(reply)이 `terminal_not_found` 로 실패한다. 답할 곳이 없으면 같은 명령으로 닫는다. 질문 알림 줄과 UNANSWERED 본문이 그 질문마다 이 명령을 안내한다.

### 사용 한도에 걸린 worker 의 경보

루프가 사용 한도 화면을 보면 `WORKER-LIMITED` 를 한 번 보내고, 머신 한도 기록에 그 dispatch 를 적는다.
그 기록이 있는 동안 같은 dispatch 의 Orca 멈춤 경보(「Worker hit its usage limit」 같은 escalation)는 질문으로 세지 않아 재알림과 UNANSWERED 에 들지 않는다.
경보에 답하면 답이 worker 를 깨우고, 한도에 다시 걸린 worker 가 새 경보를 내기 때문이다. 뺀 경보는 `loop.log` 에 `LIMIT-SKIP <id> dispatch=<id> until=<시각>` 으로 한 번 남는다.
경보 payload 의 `resetsAt` 이 지나거나 `orch worker limit-clear <제공자>` 로 기록을 지우면 다시 질문으로 센다. `resetsAt` 을 모르면 `until=limit-clear` 이고 기록이 24시간 뒤 만료될 때까지 뺀다. 따로 닫는 명령은 없다.

### 일시 중지한 worker

`orch worker pause` 로 멈춘 worker 에게는 「다음 단계를 이어서 하라」 와 「계속 진행해」 를 보내지 않고, 오래 움직이지 않아도 `WORKER-IDLE` 로 알리지 않는다. 프로세스가 끝난 것(exited), 모델 오류(`WORKER-STALLED`), 사용 한도(`WORKER-LIMITED`)는 그대로 알린다.
멈춘 worker 가 머지 전에 `worker_done` 을 보내면 되돌리지 않고 DONE-SUSPECT 에 일시 중지 이유를 적는다. 멈추고 푸는 절차는 [`replying.md` 「일시 중지와 재개」](replying.md#일시-중지와-재개)를 따른다.

### 바로 보내는 알림과 모아 보내는 알림

`STEP-READY` 는 그 틱에 바로 보낸다. 받으면 [`replying.md` 「다음 단계 이어 가기」](replying.md#다음-단계-이어-가기)를 따른다. 코디네이터가 무언가 해야 하는 알림만 그 틱에 바로 보낸다. 안내성이거나 다음 틱에 풀리는 알림은 `loop.log` 에 남기고 Run 메시지는 모아 DIGEST 하나로 보낸다. 원본은 `scripts/lib/coordinator/notice-digest.ts` 이다.

`IDLE-ITEM <항목> <다음 단계>` 는 doing 항목에 worker 도 띄우기 대기도 없는 상태가 30분 이어졌을 때 주 Run 에 바로 보낸다. 첫 미완료 단계가 `[wait]` 나 `[ask]` 면 건너뛴다.
받으면 `orch board show <항목>` 과 `orch worker wait-list` 로 지금 단계와 대기열을 확인한다. 같은 단계에 붙은 worker 나 열린 PR 도 확인한 뒤 worker 차례이면 같은 턴에 띄운다. 사건을 기다려야 하면 `orch board step <항목> <번호> wait "<조건>"` 으로 이유를 남기고, 승인이 필요하면 단계를 `[ask]` 로 바꿔 [보드 승인](replying.md#보드-승인)을 따른다. 다음 단계까지 끝났으면 보드 상태를 맞춘다.

| 방식 | kind |
|---|---|
| 바로 | STEP-READY, WAIT-EVENT(사건 대기 줄이 풀렸다. 그 항목의 다음 단계를 본다), WAIT-EVENT-ERROR(사건 확인이 실패했다. 같은 줄의 같은 실패는 한 번만), CI-FAILED, QUEUE-CONFLICT, CONFLICT-*, WORKER-LOST, UNANSWERED, WORKER-STALLED, WORKER-IDLE(idle 은 다음 단계를 이어서 하라는 말을 한 번 보낸 뒤에도 그대로일 때. exited 는 바로. 답하지 않은 질문이 있으면 그 말을 보내지 않는다), DONE-SUSPECT, DONE-RETURNED(머지 전 완료 보고를 worker 에게 되돌렸다는 알림. 코디네이터는 그 worker 를 완료로 보지 않는다), LOOP-DEAD 류, LOOP-UPDATE-FAIL, DECISION-PENDING, HEAVY-SLOT-HELD, FINISH-MISSING, BOARD-UNMATCHED, QUEUE-DROPPED(머지 큐가 뺀 PR 번호와 이유. 같은 PR 의 같은 이유는 한 번만), TEST-TIMES-SLOW(느린 테스트 보드 항목 `test-speed-slow` 를 만들거나 다시 열었다. 항목의 다음 단계를 정한다), NIGHT-LOG(06시 뒤 처리하지 않은 밤사이 기록이 있다. 날짜마다 한 번. `orch night morning` 을 돌리고 [`night-log.md`](night-log.md) 대로 보고한다), DISK-LOW(홈 폴더 여유가 machine.disk_free_gb 아래다. machine-cleanup 을 돌린다. 24시간에 한 번), EXTERNAL-PR-PUSHED, EXTERNAL-PR-REPLY(`pipeline.watch_authors` 로 감시하는 외부 PR 에 새 head 커밋이나 PR 작성자의 답글이 생겼다. PR 을 읽고 리뷰나 답을 정한다. 머지와 정리 대상은 아니다). 표에 없는 kind 도 바로 보낸다 |
| 모음 | WATCH-ERROR, LEGACY-NOTICE, STAGE-STALLED, LOOP-RESTARTED, TEST-TIMES-WEEKLY(주 1회 느린 테스트 상위 10개와 마지막 로컬 전체 실행. 사용자에게 보드와 함께 보인다), LOOP-UPDATED, BOARD-AUTO, LAUNCH-WAIT-STARTED, LAUNCH-WAIT-LONG, LIMIT-CHECK, NETWORK-DOWN, NETWORK-UP, APPROVAL-EXPIRED(눌린 뒤 확인 단계 없이 기한이 지나 정리가 닫은 승인 카드. 아직 필요하면 카드를 다시 올린다) |

테스트 시간 알림은 설정 `test_times.workflow` 가 있는 저장소에서만 온다. 지금 기록과 판단은 `orch test-times top`, `orch test-times check` 로 미리 본다. 규칙은 `scripts/lib/records/test-times.ts` 머리 주석이 소유한다.
모은 알림은 `state/notice-digest/<Run>.json` 에 쌓고 `pipeline.digest_sec`(기본 1800초)마다 DIGEST 하나로 보낸다. 모을 것이 없으면 보내지 않는다. 묶음에 LOOP-UPDATED 가 있으면 DIGEST 본문 맨 위 줄이 사람이 칠 `/reload-plugins` 안내이고, LOOP-UPDATED 는 여러 건이어도 한 줄로 묶는다.
쌓인 것이 LOOP-UPDATED 뿐이면 주기가 지나도 보내지 않고 들고 있는다. 들고 있던 것은 다른 종류가 섞인 다음 DIGEST, 바로 보내는 다음 알림의 끝 줄, 세션 시작 때 보는 `orch status` 의 `LOOP-UPDATED-HELD` 줄에 보인다. 같은 이유의 WATCH-ERROR 가 연속 세 번째 틱이면 바로 한 번 보낸다. 부모의 틱 실패(`tick`)도 같고, 본문 앞에 저장소 루트 폴더 이름을 쓰며 원인 줄을 담는다.
GitHub 연결 장애는 주 Run 에 호스트별로 `NETWORK-DOWN <호스트>` 를 한 번 모은다. 장애가 이어지는 동안 같은 호스트의 연결 오류는 루프 로그에 남긴다. 장애를 겪은 틱 종류에서 그 호스트의 응답을 다시 받으면 `NETWORK-UP <호스트>` 를 한 번 모은다.
정리(cleanup) 실패 가운데 그동안 Mac 이 잠든 것(벽시계가 단조 시계보다 1분 넘게 더 갔다)은 WATCH-ERROR 대신 loop.log 의 `WATCH-SLEPT` 줄로만 남긴다. 다음 회차가 성공하면 알리지 않고, 다음 회차도 실패하면 WATCH-ERROR 로 알린다. 잠자기가 아닌 시간 초과는 그때 돌던 정리 단계 이름을 이유에 붙인다.

한 Run 에 저장소마다 루프가 등록돼 있으면 같은 알림이 루프 수만큼 오지 않게, 보내기 전에 머신 폴더의 `run-notices/<Run>/<해시>` 를 본다. 다른 저장소의 루프가 10분 안에 같은 Run, kind, 본문을 보냈으면 보내지 않는다(`lib/coordinator/notice-transport.ts`). 완료 보고 확인은 이 저장소가 띄우지 않은 dispatch 의 PR 조회가 실패하면 건너뛴다. 띄운 저장소의 루프가 맡는다.

## 압축 뒤에 이어서 진행하기

Claude Code 가 대화 문맥을 압축하면 `SessionStart` 훅이 현재 Run 의 코디네이터 터미널에서 「압축 직후 orch 상태」 목록을 보여 준다. 주 checkout 의 보드에서 진행·대기 항목을 읽고, 같은 Run 의 `UNANSWERED` 대상과 열린 보드 승인을 함께 보여 준다. 훅은 메일을 소비하지 않는다.

`orch board show <항목>` 으로 단계와 대기 조건을 다시 읽고 PR, worker, 답변 상태를 확인한다. 「개 더」가 표시되면 그 줄에 나온 명령으로 나머지를 확인한다. 목록이 비어 있으면 `orch board list` 와 `orch status` 로 이어갈 일을 찾는다.

## 새 사용자 결정을 놓치지 않기

사용자 결정은 decision-pending 이벤트가 맡는다. 저장소 핸들러가 있으면 그것만 부르고, 없으면 기본 핸들러가 Run 에 질문 절차를 요청한다. 같은 결정은 다시 묻지 않으며 실패 재시도는 `scripts/lib/coordinator/decisions.ts` 가 소유한다.
기본 핸들러도 터미널에 글을 직접 넣지 않는다. 코디네이터는 [답하고 지시 보내기](replying.md)에 따라 사용자에게 묻고 원래 질문에 답한다.

## 상태 확인과 옛 명령

압축·계정 전환 뒤 `orch status` 와 `orch doctor --run` 으로 루프가 살아 있는지 확인한다. LOOP-DEAD 는 루프를 다시 시작하라는 뜻이다. 다시 시작한 루프는 앞서 멈춘 시간을 LOOP-RESTARTED 로 알린다.
같은 Run 을 `orca orchestration run-use` 로 새 코디네이터 터미널에 묶고 `orch loop start` 를 부르면, 옛 터미널에서 돌던 루프를 새 터미널로 다시 띄운다. 성공하면 `LOOP-RESTARTED-HANDLE <옛 핸들> → <새 핸들>` 이 나온다. 옛 터미널의 코디네이터가 일하는 중(화면이 작업 중이거나 30분 안에 출력했다)이면 옮기지 않고 `LOOP-REPLACE-HELD <옛 핸들> <이유>` 와 Run 을 앞 터미널에 되돌리는 `LOOP-REBIND` 명령을 낸다. 같은 Run 에 코디네이터가 둘이면 질문이 갈려 유실과 중복 답이 생긴다. 그 세션은 코디네이터를 맡지 않고 `LOOP-REBIND` 명령으로 되돌린다. 사용자가 넘겨받기를 확인했을 때만 `--take-over --confirmed "<사용자 답>"` 으로 옮긴다. 옮길 때는 옛 터미널에 `LOOP-HANDLE-MOVED` 를 먼저 보낸다. 터미널 기록이 없는 옛 루프는 `orch loop stop` 뒤 `orch loop start` 로 다시 띄운다.
세션을 끝낼 때는 `orch session wrapup` 을 부른다. 끝난 워크트리와 브랜치를 정리하고, 이 Run 에 남은 worker, 머지 큐, 머지 뒤 마무리가 없을 때만 이 Run 의 루프를 끈다. 다른 Run 의 루프와 Orca 메시지 깨움은 그대로 둔다.
`[오늘 끝낸 일]` 출력은 그대로 둔다. 사용자에게 어떻게 보일지는 [`user-report.md`](user-report.md) 의 「세션 마무리」 가 정한다.
마무리 명령의 루프 상태와 종료 코드를 받아 둔다. 대화에서 아직 적지 않은 지식은 `orch knowledge add --criteria-checked` 로 기록하고, 적을 것이 없다면 보고에 남긴다. 바로 `orch knowledge bundle` 을 부른다.
`KNOWLEDGE-BUNDLE` 이 나올 때만 [지식 후보 절차](knowledge-candidates.md#아침-묶음)대로 HTML 미리보기를 만들고 승인 카드를 등록하거나 갱신한다. 사용자가 승인한 뒤에만 보낸다.
후보가 없거나 보류만 있거나 내용이 같으면 카드 안내 없이 넘어간다. 준비나 등록이 실패하면 이유를 따로 보고하고, 앞서 받은 루프 상태와 종료 코드를 그대로 쓴다.
루프 상태가 `BUSY`(종료 코드 3)이면 남은 일 목록을 사용자에게 보이고, 기다렸다 다시 부를지 강제로 끌지 묻는다. 묻는 형식은 [`user-report.md`](user-report.md) 의 「결정 질문」 을 따른다. 사용자가 강제 종료를 고른 뒤에만 `--force` 를 붙인다. `--force` 는 루프만 끄고 worker 는 멈추지 않는다. 줄 꼴과 종료 코드는 `docs/data-schema.md` 의 "세션 마무리 출력" 절이 소유한다.
WAITER-LEFT 는 옛 대기 프로세스가 남았다는 뜻이다. 출력의 pid 를 확인하고 안내한 kill 명령으로 직접 끝낸다. 스크립트는 자동 종료하지 않는다.
`orch wait` 와 하위 명령, 옛 NEXT_WAIT, `orch worker nudge` 는 RETIRED 한 줄과 종료 코드 2 로 끝난다. worker 메시지는 `orch worker send`, 화면 조회는 `orch worker screen <터미널>` 을 쓴다. 보고 없이 턴을 끝낸 worker(「Worker stopped without reporting」)는 PR 이 없어도 `orch worker continue --dispatch <id>` 로 이어 가게 한다(규칙은 [`replying.md`](replying.md) 의 후속 지시 절). PR 없는 작업은 띄울 때 `orch worker launch --no-pr` 로 기록한다.

## 플러그인을 갱신한 뒤

상주 루프는 틱 사이에 옛 번들을 알아채면 이 저장소의 머지 큐와 마무리가 끝날 때까지 최대 60분 기다린 뒤 새 설치본으로 다시 뜬다. 틱이 설정 오류로 실패하면 바로 다시 뜬다. 성공하면 등록된 Run 마다 `LOOP-UPDATED` 를 DIGEST 로 모으고, 실패하면 `LOOP-UPDATE-FAIL` 을 바로 보내며 옛 루프가 계속 돈다. 전송 실패는 로그에만 남기고 다시 보내지 않는다.
실패 이유 뒤에 새 루프 stderr 의 마지막 줄이 있으면 붙고, 없으면 종료 코드만 남는다.
`LOOP-UPDATE-FAIL` 을 받았을 때와 이 기능 전 번들로 뜬 루프는 그 Run 의 코디네이터 세션에서 `orch loop stop` 뒤 `orch loop start` 로 다시 띄운다. `orch loop status` 의 `bundle=` 로 버전을 확인한다. start 만 부르면 옛 루프에 합류할 수 있다.
다른 Run 의 루프는 멈추지 않는다. `orch loop stop` 은 부른 세션의 Run 이 그 루프의 Run 과 다르면 `LOOP-STOP-FOREIGN` 으로 거부하고 `LOOP-STOP-NOTIFY` 줄에 그 Run 의 코디네이터에게 알리는 명령(등록이 없는 옛 루프나 Run 없는 세션이면 `orca orchestration send`)을 보여 준다. doctor 의 `LOOP-STALE` 도 다른 Run 의 세션에는 그 알리는 명령만 보여 준다. `--force` 는 사용자가 직접 멈추라고 했을 때만 쓴다.
새 설치본이 망가져 `orch loop stop` 도 실행되지 않으면, orch 상태 폴더의 `state/loop.json` 에서 옛 루프 pid 를 읽고 `ps -p` 에 그 pid 를 줘서 해당 루프인지 확인한 뒤 `kill -TERM` 에 같은 pid 를 줘서 멈춘다. 설치본을 복구한 뒤 다시 시작한다.
루프 밖에서 직접 부른 스크립트의 `STALE-BUNDLE` 경고는 그대로다.
다시 시작한 루프는 옛 파일에 남은 읽지 않은 알림을 정리 단계에서 Run 메시지로 전달한다. 앞 루프에서 등록을 뺀 Run 은 재시작 알림이 거절돼도 한 번만 시도하고, 지금 등록된 Run 의 일시 실패는 다음 틱에 재시도한다.

## 못 맞춘 머지 알림

`BOARD-UNMATCHED <항목> PR #<번호>` 는 머지를 가리키는 줄이 없어 남은 단계를 끝내지 못했다는 뜻이다. 보드 동기화나 마무리가 기록한 뒤 다음 틱 안에 주 Run 으로 바로 보낸다. 배포를 기다리는 마무리는 보드에 반영한 뒤부터 센다. 같은 항목·PR 은 성공한 전송을 저장해 루프를 다시 띄워도 한 번만 알린다. 전송 실패나 주 Run 없음은 다음 틱에 다시 본다.

옛 단계 항목은 끝냈어야 할 줄에 `orch board step <항목> <번호> text "<줄 전체>" --on "<PR> merge"` 로 꼬리표를 붙인다. 그런 줄이 없으면 `orch board add-step <항목> "<PR 이 한 일>" --on "<PR> merge"` 로 더한다. 줄 본문은 80자 안이라(「줄 규칙」, [`board.md`](board.md)) 80자 넘는 옛 줄은 줄여서 보낸다. 다음 동기화가 그 줄을 끝내면 기록을 지운다. `stages` 가 있는 마일스톤 항목에는 꼬리표를 붙이지 않는다. 사건 줄이 지워졌는지 확인하고 남은 단계를 직접 끝낸다.

항목이 없어지거나 끝나지 않은 단계가 없어져도 기록을 지운다. 다른 PR 의 꼬리표 완료는 이 PR 의 기록을 지우지 않는다.
