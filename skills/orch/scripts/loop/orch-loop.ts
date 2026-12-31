// 저장소마다 하나 도는 상주 루프다. 저장소의 메인 코디네이터 Run 이 맡는다(lifecycle.ts 머리 주석의 「메인」, 「Run」). 틱마다 질문 확인, 정리(원격 브랜치 포함), 보드 동기화, CI 감시와 알림, tick 이벤트, 자동 머지, 충돌 PR 처리를 한다.
// 코디네이터를 깨워야 하는 일은 그 Run 에 Orca status 메시지로 보낸다. 전송은 lib/coordinator/run-notice.ts 가 맡는다.
// 루프는 상태로만 판정한다. 루프가 없던 동안 생긴 일은 다음 틱이 다시 보므로, 죽으면 다시 띄우기만 하면 된다.
// 상태 파일의 읽기, 생존 판정과 Run 등록은 lib/coordinator/loop.ts 가 소유한다. loop.json 의 형식은 core/loop.schema.ts 가 정한다.
//
// 사용법:
//     orch-loop.ts --repo DIR [--run ID] [--specs-dir DIR] (--start [--take-over [--confirmed TEXT]] | --stop [--all] [--force] | --status | --foreground) [--once]
//     orch-loop.ts --repo DIR [--run ID] [--specs-dir DIR] --tick --tick-number N [--fast | --slow]      (내부용. 부모가 띄운다)
//
//     --repo         대상 저장소. 주 checkout 으로 바꿔 쓴다
//     --run          루프에 등록하거나 뺄 Run. 없으면 config.json 의 finish.run 이다
//     --specs-dir    그 Run 의 정리에 넘길 지시서 폴더. 없으면 finish.specs_dir 이고, 둘 다 없으면 넘기지 않는다. 등록 파일에 적는다
//     --start        Run 이 있으면 먼저 이 프로세스가 그 Run 을 조회할 수 있는지 본다(lifecycle.ts 머리 주석의 「명의」). consumer_fenced 면 띄우지도
//                    합류하지도 않고 LOOP-START-FENCED <Run> <묶인 Run> 과 `안내: …` 한 줄, 5 다.
//                    터미널이 어떤 Run 에도 묶이지 않았으면(run-current 가 비었다) LOOP-START-UNBOUND <Run> 과 LOOP-REBIND 복구 명령, 5 다.
//                    --run 이 없어도 루프가 맡은 Run 이 있고 메인이 없는데 터미널이 묶이지 않았으면 같다. Orca 에 Run 이 없으면 새 Run 을 안내한다.
//                    메인이 있으면 이 검사를 지나 아래 흐름이다(lifecycle.ts 머리 주석의 「메인」).
//                    그다음 --run 이 아직 등록되지 않았으면 메인을 판정한다(lifecycle.ts 머리 주석의 「메인」, takeover.ts 머리 주석).
//                    메인이 다른 Run 이면 MAIN-EXISTS <Run> terminal=<터미널> 과 요청 명령을 담은 `안내: …` 한 줄, 6 이다.
//                    --take-over 만 주면 TAKEOVER-CONFIRM <Run> terminal=<터미널> 과 `안내: …` 한 줄, 6 이다. --confirmed 를 함께 주면 넘겨받는다.
//                    메인이 없으면(등록된 Run 가운데 에이전트가 실행 중인 코디네이터 터미널이 없다) 넘겨받는다. 판정하지 못하면 MAIN-UNKNOWN <이유> 와 1.
//                    MAIN-EXISTS 뒤에는 MAIN-REQUEST <요청 명령> 과 TAKEOVER-WITH <넘겨받기 명령> 판정 줄이, TAKEOVER-CONFIRM 뒤에는 TAKEOVER-WITH 줄이 따른다.
//                    넘겨받기는 도는 루프를 멈추고 이 Run 을 등록한 뒤 앞 Run 등록을 지우고 MAIN-TAKEN <Run> from=<앞 Run 목록>, REQUEST-OPEN <번호> <상태> <제목> 줄을 낸다.
//                    그다음 아래처럼 띄우고, LOOP-STARTED 뒤에 WORKER-MOVED, WORKER-NOT-MOVED, WORKER-OTHER-REPO, WORKER-MOVE-FAIL, WORKER-LIST-FAIL 줄을 낸다.
//                    루프를 띄우거나 합류하기 전에 orch 가 기록한 낡은 워크트리 소켓을 현재 SSH_AUTH_SOCK 으로 갱신한다(lib/launch/ssh-agent.ts).
//                    그다음 등록한다(lib/coordinator/loop.ts 의 registerRun). 살아 있는 루프가 없으면 자기 자신을 --foreground 로
//                    분리해(detached, stdio ignore) 띄우고, 자식이 loop.json 에 자기 pid 를 쓸 때까지 30초(ORCH_LOOP_START_WAIT_SEC)까지 기다린다.
//                    하네스의 백그라운드 명령이 아니라 시간 한도에 묶이지 않는다.
//                    LOOP-STARTED <pid> run=<Run id 또는 -> 와 0. 그 안에 쓰지 않으면 자식을 끝내고 LOOP-START-FAIL <이유> 와 1.
//                    등록 잠금(lifecycle.ts 머리 주석의 「등록 잠금」)을 한도 안에 얻지 못하면 LOOP-RUNS-BUSY <잠금 경로> 와 1.
//                    합류하려던 루프가 등록 직전에 끝나면 처음부터 한 번 더 보고, 두 번째도 그러면 LOOP-START-FAIL 과 1.
//                    run 이 - 면(Run 없이 띄웠다) 뒤에 LOOP-NO-RUN 과 Run 을 만들고 묶는 다음 명령을 한 줄로 낸다. LOOP-RUNNING run=- 도 같다.
//                    살아 있는 루프가 없을 때의 등록은 registered_at 을 지금으로 새로 쓴다(lifecycle.ts 머리 주석의 「Run」).
//                    자식이 4(다른 --start 가 띄운 루프가 먼저 잠금을 쥐었다)로 끝나면 그 루프가 살아 있는지 다시 보고, 있으면 아래 합류와 같다.
//                    살아 있는 루프가 있으면 보통 합류한다. 그 Run 이 아직 등록되지 않았으면 등록하고 LOOP-JOINED <pid> run=<Run id> 와 0.
//                    다만 그 루프의 묶인 Run(loop.json 의 bound_run)이 이 Run 과 다르거나 bound_run 이 없으면(명의를 읽지 못한 루프)
//                    등록하지 않고 LOOP-START-FENCED <Run> <묶인 Run 또는 unknown> loop 와 `안내: …` 한 줄, 5 다. 막 뜨는 루프는 loop.json 을
//                    쓸 때까지 같은 한도로 기다려 판정한다
//                    그 루프가 막 뜨는 중(loop.json 의 pid 가 아직 그 루프의 것이 아니다)이면 이미 등록된 Run 이어도 registered_at 을
//                    새로 쓴다. 뜨는 루프가 앞 루프의 alive_at 이전 등록을 지울 때 이 Run 을 지우지 않게 하려는 것이다.
//                    살아 있는 루프 없이 시작한 --start 가 이미 있던 등록을 새로 썼으면, 그사이 다른 세션이 띄운 루프를 만나도 합류로 보고
//                    LOOP-JOINED 와 0 이다(lifecycle.ts 머리 주석의 「Run」).
//                    이미 등록됐거나 Run 이 없으면 LOOP-RUNNING <pid> run=<Run id> 와 4.
//                    같은 Run 의 현재 코디네이터 터미널이 루프를 띄운 터미널과 다르면 등록을 유지한 채 다시 띄우고 0.
//                    짧은 출력에도 LOOP-STARTED 뒤에 LOOP-RESTARTED-HANDLE <옛 핸들> → <새 핸들> 을 낸다.
//                    옛 핸들의 코디네이터가 일하는 중이면(loop/takeover.ts 의 coordinatorActivity) 다시 띄우지 않고 LOOP-REPLACE-HELD <옛 핸들> <이유>,
//                    LOOP-REBIND <앞 터미널로 되돌리는 run-use>, TAKEOVER-WITH 와 6 이다. --take-over --confirmed 를 주면 그래도 옮긴다.
//                    옮길 때 옛 터미널이 살아 있으면 먼저 LOOP-HANDLE-MOVED 를 보낸다. 실패하면 NOTICE-FAIL LOOP-HANDLE-MOVED 줄을 내고 옮긴다.
//                    짧은 출력(진입점의 orch loop …, lib/output.ts)은 `안내:` 줄을 내지 않는다
//                    0, 4, 6 으로 끝날 때 이 터미널이 연 세션으로 기록돼 있으면 그 기록을 지운다. 정리 실패는 종료 코드를 바꾸지 않는다.
//     --stop         --run 을 주면 그 Run 의 등록만 지운다. 다른 Run 이 남으면 루프를 멈추지 않고
//                    LOOP-LEFT <pid> run=<Run id> runs=<남은 Run 목록> 와 0, 등록돼 있지 않았으면 LOOP-NOT-REGISTERED run=<Run id> 와 0.
//                    LOOP-LEFT 의 pid 는 도는 루프가 없으면 - 다.
//                    옛 알림 파일은 --stop 에서 건드리지 않고 cleanup/legacy-notices.ts 가 전달한 뒤 휴지통으로 옮긴다.
//                    --run 이 없고 finish.run 도 없으면 등록된 Run 이 하나라도 있을 때 멈추지 않고 LOOP-STOP-SHARED <pid> runs=<목록> 와 1 이다.
//                    등록이 하나여도 다른 세션의 Run 일 수 있어, 다른 세션의 루프를 끊지 않으려는 것이다. --all 을 주면 모두 지우고 멈춘다.
//                    등록은 있는데 도는 루프가 없으면 등록을 남기고 LOOP-NOT-RUNNING 과 0 이다. 막 띄운 루프가 아직 잠금을 쥐지 않았을 수 있다.
//                    Run 대조: --run 의 Run 이 등록돼 있거나 --all 의 등록이 하나라도 있으면,
//                    부른 세션의 Run(lib/coordinator/main-guard.ts 의 callerRun, run-current)이 그 Run 들과 모두 같을 때만 멈춘다.
//                    다르거나 세션이 Run 에 묶이지 않았거나 읽지 못하면 등록도 지우지 않고 LOOP-STOP-FOREIGN <pid> runs=<목록> caller=<Run, - 또는 unknown>,
//                    LOOP-STOP-NOTIFY <그 Run 의 코디네이터에게 알리는 명령(lib/coordinator/run-guidance.ts 의 ownerNotice)> 과 `안내: …` 한 줄, 5 다.
//                    다른 세션이 doctor 안내를 복사해 --all 로 남의 루프를 멈추고 등록까지 지운 일이 있었다(2026-11-27).
//                    --force 를 주면 대조하지 않는다. 사람이 일부러 멈출 때만 쓴다. 등록이 하나도 없는 루프는 대조하지 않고 멈춘다.
//                    등록을 뺀 뒤 신호를 보내기 직전에 등록을 다시 본다(--all 도 같고 --force 를 준 --all 은 보지 않는다).
//                    다른 세션이 합류했으면 멈추지 않고 LOOP-LEFT <pid> run=<Run id> runs=<목록> 와 0 이다. --all 이 뺀 등록이 없었으면 run 은 - 다.
//                    남은 Run 이 없으면 아래처럼 루프 프로세스를 멈춘다.
//                    loop.json 의 pid 에 TERM 을 보내고 20초까지 끝나기를 기다린다. LOOP-STOPPED <pid> 와 0,
//                    루프가 없으면 LOOP-NOT-RUNNING 과 0, 20초 뒤에도 살아 있으면 LOOP-STOP-TIMEOUT <pid> 와 1.
//                    pid 가 살아 있어도 그 명령줄에 orch-loop 가 없으면 루프가 아니다. 죽은 루프의 pid 를 다른 프로세스가 다시 받았을 수 있다.
//                    ps 로 판정할 수 없으면(lib/coordinator/loop.ts 의 isLoopProcess 가 null) 신호를 보내지 않고 LOOP-STOP-UNKNOWN <pid> <이유> 와 1.
//                    루프가 아닌 프로세스에 TERM 을 보내지 않으려는 것이다
//                    --run 의 등록 해제부터 루프가 끝날 때까지 등록 잠금을 쥔다. 한도 안에 얻지 못하면 등록도 루프도 건드리지 않고 LOOP-STOP-BUSY <잠금 경로> 와 1.
//                    판정은 lifecycle.ts 의 stopRun 이 줄 없이 결과 타입(RunStopResult)으로 돌려주고, --stop 은 그 값을 위 줄과 종료 코드로 바꾼다.
//     --status       LOOP-ALIVE <pid> run=<…> last_tick=<…> alive_at=<…> bundle=<버전 또는 -> 와 0, LOOP-DEAD <repo> <이유> 와 1. 판정은 lib/coordinator/loop.ts 의 loopStatus
//     --foreground   지금 프로세스에서 틱을 돈다. --start 의 자식과 테스트가 쓴다. 신호를 받으면 진행 중인 틱 자식을 끝내고(lifecycle.ts 머리 주석의 「틱 자식」)
//                    128 + 신호 번호. --repo 폴더가 사라지면 LOOP-REPO-GONE <repo> 를 내고 143 으로 끝난다. 상태 폴더를 다시 만들지 않는다
//                    (lifecycle.ts 머리 주석의 「대상 폴더」)
//     --once         --foreground 와 함께 틱 한 번만 돌고 0 으로 끝난다
//     --all          --stop 과 함께, --run 없이 준다. 등록된 Run 을 모두 지우고 루프를 멈춘다. 등록이 모두 부른 세션의 Run 이어야 한다(위 「Run 대조」)
//     --force        --stop 과 함께. 「Run 대조」 를 하지 않는다. 사람이 일부러 남의 루프를 멈출 때만 준다
//     --take-over    --start 와 함께. 메인이 살아 있어도 넘겨받는다. --confirmed 가 없으면 넘겨받지 않는다
//     --confirmed    --take-over 와 함께. 사용자가 넘겨받기를 확인한 답. 앞 메인에게 가는 MAIN-TAKEN 알림에 그대로 담는다
//     --tick, --tick-number N
//                    틱 하나를 돌고 끝난다. --foreground 의 부모가 틱마다 띄운다. N 은 1 부터다.
//                    stdout 마지막 줄에 {"tick_at": <ISO 8601 UTC>, "errors": {<출처>: <이유 또는 null>}, "open_prs": <번호 목록 또는 null>,
//                    "ci": {<PR 번호>: {"head": <SHA>, "state": <passed, failed, pending>}}, "stalls": {<dispatch>: <멈춤 항목>}} 을 내고 0.
//                    열린 PR 을 읽지 못한 틱은 ci 가 없고, 멈춤 확인이 예외로 끝난 틱은 stalls 가 없다. 멈춤 항목은 steps/stalls.ts 머리 주석의 「멈춤 확인」 이다
//     --fast, --slow --tick 과 함께. 아래 「느린 단계」 의 빠른 틱과 느린 틱이다. 둘 다 없으면 「틱」 의 단계를 모두 돈다
//     옵션은 고유 접두로 줄여 쓸 수 있다(lib/args.ts)
//
// 파일: 이 파일은 인자를 읽어 모드를 고르고, --tick 이면 단계를 차례로 불러 결과 줄을 낸다. 나머지는 아래 파일이 소유한다.
//     lifecycle.ts       --start, --stop, --status, --foreground. 「한 저장소에 하나」, 「명의」, 「Run」, 「틱 자식」, 「생존 타이머」, 「loop.json」
//     steps/context.ts   설정 읽기와 단계가 주고받는 값. 「설정」, 「틱의 Run」
//     steps/errors.ts    오류 이유 기록과 알림. 「오류 줄 억제」
//     steps/shared.ts    로그와 worker 찾기. 「로그」, 「알림의 Run」, 「worker 찾기」
//     steps/<단계>.ts    아래 「틱」 의 단계 하나씩
//
// 틱: --tick 은 아래 단계를 순서대로 부른다. 단계마다의 일과 알림은 그 단계 파일 머리 주석이 소유한다.
//     1. 질문 확인. steps/questions.ts
//     1-1. 메인 멈춤 알림. steps/main-stuck.ts. 메인이 허락 화면이나 질문 화면에 멈추면 뒤 단계가 오래 걸려도 늦지 않게 앞에 둔다
//     2. 열린 PR 조회. steps/prs.ts
//     3. 보드 동기화(워크트리 정리 전). steps/board.ts. 이어서 사용자 결정 알림. steps/decisions.ts
//     3-1. 사건 대기. steps/wait-events.ts. 보드 동기화가 시각 대기를 푼 같은 틱에 사건 대기 줄을 본다
//     3-2. 업무 주소 채우기. steps/task-links.ts
//     3-3. 기능 이슈 동기화. steps/issues.ts. 이슈 만들기, 띄울 때 준비한 이슈의 보드 연결, 닫기
//     4. 정리. steps/cleanup.ts
//     4-0. 루프가 꺼진 다른 저장소의 주인 없는 워크트리와 브랜치. steps/orphan-repos.ts
//     4-1. 대화 기록 회수. steps/session-reclaim.ts
//     4-2. 클라우드 PR 찾기. steps/cloud-prs.ts. 첫 CI 결과를 클라우드 알림에 맡기게 CI 감시 앞에 둔다
//     5. CI 감시. steps/ci.ts
//     5-0. 클라우드 작업 알림. steps/cloud-notices.ts. 시작, 첫 CI 결과, 기한 지남을 알린다. 열린 PR 을 읽지 못한 틱은 시작만 알린다
//     5-0a. 담당 저장소의 클라우드 작업 추적. steps/cloud-covered.ts. 저장소마다 자기 PR 목록과 CI 판정을 따로 읽는다. 클라우드 작업이 없는 저장소에서는 GitHub 를 부르지 않는다
//     5-1. 머지 알림. steps/merged.ts
//     5-3. 믿는 봇의 리뷰 요청. steps/review-request.ts
//     5-4. 이어 띄운 worker 의 같은 세션 확인. steps/resume-twins.ts. 닫은 worker 를 멈춤으로 알리지 않게 멈춤 확인 앞에 둔다
//     6. 멈춤 확인. steps/stalls.ts
//     6-0. Codex 주간 상한. steps/codex-cap.ts. 상한에 이르면 일하는 Codex worker 를 다른 제공자로 바꾼다. 멈춤 확인이 읽은 화면을 쓴다
//     6-1. 움직임 확인. steps/movement.ts
//     6-2a. 배포 뒤 확인. steps/step-checks.ts. 통과로 끝난 단계의 다음 단계 알림이 같은 틱에 나가게 다음 단계 알림 바로 앞에 둔다
//     6-2b. PR 줄의 자동 상태. steps/pr-rows.ts. 보드 PR 줄에 걸린 열린 PR 의 CI, 리뷰 판정과 결정 대기를 줄에 적는다. 차례 알림이 그 결과를 보게 바로 앞에 둔다
//     6-2. 다음 단계 알림. steps/step-ready.ts
//     7. tick 이벤트. steps/tick-event.ts
//     7-1. 독립 검증. steps/verification.ts. 빠진 등록과 중단된 담당자를 적고 막힌 PR 을 알린다. 등록하지 못한 PR 을 자동 머지가 걸지 않게 바로 앞에 둔다
//     8. 자동 머지. steps/auto-merge.ts
//     8-0. 봇 PR. steps/bot-prs.ts. queue.bot_prs 에 맞는 오래 열린 봇 PR 을 머지 큐에 넣는다. 자동 머지가 먼저 큐를 걸게 그 뒤에 둔다
//     8-0a. 외부 PR 감시. steps/external-prs.ts. pipeline.watch_authors 에 맞는 외부 PR 의 새 커밋과 작성자 답글을 알린다
//     8-1. 큐 기록. steps/queue-turns.ts
//     8-1a. 묶음 알림. steps/batch-notices.ts. 처리하던 큐가 꺼진 묶음과 보내지 못한 이유를 알린다. 큐 기록이 같은 이유를 이미 보냈는지 보게 바로 뒤에 둔다
//     9. 충돌 처리. steps/conflicts.ts. 끝난 dispatch 에 이어 쓰면 65분까지 걸려 마지막에 둔다. 밀리는 것은 다음 틱뿐이다
//     9-1. 최신화. steps/refresh.ts. 충돌 처리가 받은 base 와 PR HEAD 를 쓰므로 그 뒤에 둔다
//     9-1a. 공통 지침 조각의 갱신 PR. steps/fragment-pr.ts. pipeline.fragment_prs 가 true 일 때만 낡은 사본을 맞추는 PR 을 열거나 갱신한다. push 와 PR 쓰기가 앞 단계를 늦추지 않게 PR 단계 뒤에 둔다
//     9-1b. 상한 때문에 할 일을 받지 못한 Codex worker 바꾸기. steps/codex-cap-refused.ts. 앞 단계들이 보내다 거절된 worker 를 모아 보므로 그 뒤에 둔다
//     9-2. 멈춘 PR 알림. steps/stuck-prs.ts. 앞 단계들이 읽은 CI, 스레드, 검증, 큐와 충돌을 모아 보므로 그 뒤에 둔다
//     10. 자리 보유와 메모리 대기 확인. steps/heavy-slot.ts
//     10-1. 디스크 알림. steps/disk-notice.ts
//     10-2. 출근 모드 정리. steps/work-mode.ts. 꺼질 시각이 지났으면 상태 파일을 지우고 메인마다 한 번 알린다
//     11. 미답변 질문 확인. steps/unanswered.ts
//     12. 모아 보내기와 완료 보고·끊긴 worker 확인. steps/reports.ts
//     13. 답 없는 요청 알림. steps/requests.ts
//     14. 배포 뒤 할 일 알림. steps/followups.ts
//     14-1. 밤사이 기록 알림. steps/night-log.ts. 06시 뒤 처리할 밤사이 기록이 있으면 주 Run 에 NIGHT-LOG 를 날짜마다 한 번 보낸다
//     15. worker 띄우기 대기 확인. 빠른 틱과 전체 틱은 열린 PR 조회 직후 부모에게 결과를 보내 이 단계 전에도 대기를 확인한다. steps/launch-queue.ts
//     15-1. 질문 전달과 기다리는 기능 분배. steps/distribute.ts. 원격 인스턴스와 오가는 질문과 인계를 처리하고, 대기 목록 재시도가 띄우지 못하고 남긴 기능을 다른 인스턴스로 넘긴다. GitHub 에 닿지 않는 틱에도 질문 전달만은 한다
//     16. 테스트 시간 기록. steps/test-times.ts. 설정 test_times.workflow 가 있을 때만 30분에 한 번 CI 기록을 모은다
//     17. 한도 주기 기록. steps/limit-cycles.ts. 30분에 한 번 선택 계정의 한도를 읽어 store/records/limit-cycles.json 에 쌓는다
//
// 연결 실패: gh 전송 실패나 실행 시간 초과 뒤에는 같은 틱의 gh 호출을 건너뛴다.
//     보드·정리의 로컬 작업과 질문 확인은 계속한다. LOOP-GH-OFFLINE 을 한 줄 남기고 다음 틱에서 다시 시도한다.
//
// 느린 단계: pipeline.slow_sec 이 있으면 부모는 틱을 둘로 나눠 띄운다(lifecycle.ts 머리 주석의 「틱 자식」).
//     빠른 틱(--fast)은 위 「틱」 에서 3 의 보드 동기화, 3-1, 3-2, 3-3, 4, 4-1 을 빼고 돈다. 머지, CI, 메시지 확인, 사용자 결정 알림이 tick_sec 마다 돈다.
//     사용자 결정 알림은 질문 확인이 읽은 미답변 질문을 쓰므로 빠른 틱에 남긴다.
//     느린 틱(--slow)은 질문 확인 대신 Run 마다 완료 보고만 읽은 뒤(steps/questions.ts 의 loadCompletions) 2, 3 의 보드 동기화, 3-1, 3-2, 3-3, 4, 4-1 만 돈다.
//     1-1 메인 멈춤 알림과 10-1 디스크 알림은 빠른 틱만 돌고 느린 틱은 돌지 않는다.
//     느린 틱의 정리는 worker 목록을 읽지 못해도 오류로 알리지 않는다. 같은 Orca 장애를 빠른 틱의 질문 확인이 알린다.
//     결과 줄에는 tick_at, errors, open_prs 만 담고 부모는 errors 만 합친다. 보드 동기화와 정리가 한 틱에 몇 분씩 걸려
//     빠른 단계를 그만큼 늦추던 것을 막는다. slow_sec 이 없거나 --once 면 지금처럼 한 틱에 모두 돈다
//     단계를 시작하기 전마다 이벤트 루프에 한 번 양보하고, 부모가 사라졌거나 신호를 받아 끝내는 중이면 남은 단계를 시작하지 않는다(lifecycle.ts 머리 주석의 「틱 자식」).
//     단계는 설정과 이번 틱의 Run(StepContext), 앞 단계가 낸 값(StepState)을 받아 바꿀 값과 오류 이유(StepResult)를 돌려준다(steps/context.ts).
//     tick 이 결과를 차례로 합쳐 결과 줄을 낸다. 부모가 결과 줄을 loop.json 에 합치는 규칙은 lifecycle.ts 머리 주석의 「틱 자식」 이다.
//
// 알림 방식: 코디네이터가 할 일이 있는 kind 는 그 틱에 Run 메시지로 바로 보내고, WATCH-ERROR, LEGACY-NOTICE, STAGE-STALLED, LOOP-RESTARTED 는 loop.log 에 남긴 뒤
//     store/notices/notice-digest/<Run>.json 에 모아 pipeline.digest_sec(기본 1800)마다 DIGEST 하나로 보낸다. 같은 WATCH-ERROR 가 연속 세 번째 틱에 바로 보낸다.
//     한 Run 에 여러 저장소의 루프가 있으면 lib/coordinator/run-notice.ts 가 머신 폴더의 run-notices/<Run>/<해시> 로 다른 루프가 보낸 같은 알림을 건너뛴다.
//     어떤 kind 가 어느 쪽인지의 표는 lib/coordinator/notice-digest.ts 가, 알림마다 할 일은 lib/help/notices.ts 가 갖는다. 틱마다 Run 별로 flushDigest 를 부른다.
//
// 환경 변수: ORCA(orca 실행 파일), GH(gh 실행 파일), HEAVY_SLOT_DIR, HEAVY_HOLD_MAX(자리 보유 확인), CLEANUP_SWEEP(정리 명령. 기본은 이 폴더의 cleanup-sweep.ts),
//     BOARD_SYNC(보드 동기화 명령. 기본은 이 폴더의 board-sync.ts), ORCH_LOOP_ALIVE_SEC(생존 타이머 간격),
//     ORCH_LOOP_OLD_TICK_WAIT_SEC(앞 루프가 남긴 틱이 끝나기를 기다리는 한도. 기본 60초),
//     MERGE_WITH_FINISH(자동 머지와 봇 PR 단계가 띄우는 큐 명령. 기본은 이 폴더의 merge-with-finish.ts),
//     THREADS_CMD(미해결 스레드 수를 내는 bash 명령. 환경 변수 OWNER, REPO, PR, GH_HOST 를 받는다. 기본은 머지 큐의 기본 --threads-cmd 와
//     같은 pr-review 의 review_threads.ts), PS(프로세스 목록 명령. 자동 머지, 봇 PR 단계, 최신화가 쓴다. 기본 ps)
//
// 종료 코드:
//     0  성공. --start 가 띄웠다, --stop 이 멈췄거나 루프가 없다, --status 가 살아 있다, --once 와 --tick 이 끝났다
//     1  --start 실패(LOOP-RUNS-BUSY, MAIN-UNKNOWN, TAKEOVER-BUSY, TAKEOVER-FAIL 포함), --stop 이 --run 도 --all 도 없어 멈추지 않음(LOOP-STOP-SHARED), --stop 시간 초과나 루프 프로세스인지 판정하지 못함이나 등록 잠금 대기 초과(LOOP-STOP-BUSY), --status 가 죽었다, 잡지 않은 예외
//     2  사용법 오류와 설정 오류(ConfigError, ORCH_LOOP_ALIVE_SEC 가 양수가 아님)
//     4  살아 있는 루프가 있다(LOOP-RUNNING)
//     5  --start 가 명의 때문에 띄우지도 합류하지도 않았다(LOOP-START-FENCED, LOOP-START-UNBOUND, LOOP-START-OTHER-REPO, LOOP-START-OTHER-COORDINATOR), --stop 이 다른 Run 의 루프라 멈추지 않았다(LOOP-STOP-FOREIGN)
//     6  --start 가 메인이 있어 등록하지 않았다(MAIN-EXISTS, TAKEOVER-CONFIRM), 앞 터미널의 코디네이터가 일하는 중이라 옮기지 않았다(LOOP-REPLACE-HELD)
//     128 + 신호 번호  --foreground 나 --tick 이 신호를 받았다. --tick 의 부모가 사라지면 129(SIGHUP). --repo 폴더가 사라지면 143(SIGTERM)

import { existsSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { ConfigError } from "../lib/config.ts"
import { ghNetworkObservations, ghTickOffline, withGhTick, withGhTickChild } from "../lib/github/gh-tick.ts"
import { reportNetworkChanges } from "../lib/coordinator/notice-digest.ts"
import { withLoopCaller } from "../lib/coordinator/main-guard-context.ts"
import { withGhCaller } from "../lib/github/gh-caller.ts"
import { mainCheckout } from "../lib/git.ts"
import { DEFAULT_ALIVE_SEC } from "../lib/coordinator/loop.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { signalCode, stopping, withRun } from "../lib/proc.ts"
import type { RunOptions, RunResult } from "../lib/proc.ts"
import { setNoticeOwner } from "../lib/coordinator/run-notice.ts"
import { aliveSec, foreground, givenParent, handleSignals, start, status, stop, Usage, watchParent } from "./lifecycle.ts"
import type { ParentGuard, TickRunner } from "./lifecycle.ts"
import { runAutoMerge } from "./steps/auto-merge.ts"
import { runBotPrs } from "./steps/bot-prs.ts"
import { tellBatches } from "./steps/batch-notices.ts"
import { watchExternalPrs } from "./steps/external-prs.ts"
import { syncBoard } from "./steps/board.ts"
import { checkCi } from "./steps/ci.ts"
import { trackCoveredClouds } from "./steps/cloud-covered.ts"
import { notifyClouds } from "./steps/cloud-notices.ts"
import { findCloudPrs } from "./steps/cloud-prs.ts"
import { sweepRuns } from "./steps/cleanup.ts"
import { sweepOtherRepos } from "./steps/orphan-repos.ts"
import { reclaimSessions } from "./steps/session-reclaim.ts"
import { settleConflicts } from "./steps/conflicts.ts"
import { context, initialState, stepContext } from "./steps/context.ts"
import type { Context, StepResult, StepState, TickResult } from "./steps/context.ts"
import { fillTaskLinks } from "./steps/task-links.ts"
import { distributeStep } from "./steps/distribute.ts"
import { syncIssueStep } from "./steps/issues.ts"
import { checkWaitEventLines } from "./steps/wait-events.ts"
import { notifyPendingDecisions } from "./steps/decisions.ts"
import { checkHeavySlot } from "./steps/heavy-slot.ts"
import { notifyDiskLowStep } from "./steps/disk-notice.ts"
import { endWorkMode } from "./steps/work-mode.ts"
import { notifyMainStuck } from "./steps/main-stuck.ts"
import { notifyMerged } from "./steps/merged.ts"
import { checkMovement } from "./steps/movement.ts"
import { openNumbers, readOpenPrs } from "./steps/prs.ts"
import { checkQuestions, loadCompletions } from "./steps/questions.ts"
import { relayQueueTurns } from "./steps/queue-turns.ts"
import { refreshPrs } from "./steps/refresh.ts"
import { syncFragmentPrs } from "./steps/fragment-pr.ts"
import { requestMissingBotReviews } from "./steps/review-request.ts"
import { checkReports } from "./steps/reports.ts"
import { settleResumeTwins } from "./steps/resume-twins.ts"
import { iso, log, oneLine } from "./steps/shared.ts"
import { notifyStepReady } from "./steps/step-ready.ts"
import { notifyStuckPrs } from "./steps/stuck-prs.ts"
import { syncPrRows } from "./steps/pr-rows.ts"
import { runStepChecks } from "./steps/step-checks.ts"
import { checkStalls } from "./steps/stalls.ts"
import { text } from "node:stream/consumers"
import { CHECK, publishPrs, snapshotOf } from "./launch-overlap.ts"
import { withSingleStart } from "../lib/launch/start-channel.ts"
import { launchWaitRoot } from "../lib/launch/launch-queue.ts"
import { checkWaits, checkLaunchQueue } from "./steps/launch-queue.ts"
import { fireTick } from "./steps/tick-event.ts"
import { syncVerifications } from "./steps/verification.ts"
import { checkUnanswered } from "./steps/unanswered.ts"
import { notifyUnacked } from "./steps/requests.ts"
import { notifyOldWorkers } from "./takeover.ts"
import { notifyFollowups } from "./steps/followups.ts"
import { notifyNightLog } from "./steps/night-log.ts"
import { recordTestTimes } from "./steps/test-times.ts"
import { recordCycles } from "./steps/limit-cycles.ts"
import { moveRefusedCodex } from "./steps/codex-cap-refused.ts"
import { enforceCodexCap } from "./steps/codex-cap.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import type { HelpDoc } from "../lib/help/format.ts"
import type { Inspection } from "../lib/pr/inspection.ts"
import { inspectionTick } from "./inspection.ts"
import { LOOP_HELP } from "../lib/help/loop.ts"
import { StateUnavailable } from "../lib/folder-place.ts"

// --help 와 사용법 오류의 도움말. 사람은 `orch loop <동작>` 으로 부르므로 동작마다 그 도움말을 낸다
const HELP: Record<Mode, HelpDoc> = {
  start: LOOP_HELP["loop start"],
  stop: LOOP_HELP["loop stop"],
  status: LOOP_HELP["loop status"],
  foreground: LOOP_HELP["loop run"],
  tick: LOOP_HELP["loop run"],
}
const helpFor = (argv: string[]): HelpDoc => HELP[MODES.find((name) => argv.includes(`--${name}`)) ?? "start"]

const SELF = fileURLToPath(import.meta.url)

const MODES = ["start", "stop", "status", "foreground", "tick"] as const

type Mode = (typeof MODES)[number]

// 틱의 종류. all 은 모든 단계, fast 와 slow 는 머리 주석의 「느린 단계」 다
export type TickKind = "all" | "fast" | "slow"

// 틱을 끝내는 중이라 다음 단계를 시작하지 않는다는 표시
class TickStopped extends Error {}

// 틱 하나. 머리 주석의 「틱」 순서대로 단계를 부르고 결과를 합쳐 결과 줄을 낸다. kind 가 fast 나 slow 면 「느린 단계」 대로 일부만 돈다
async function tick(config: Context, n: number, kind: TickKind, parent: ParentGuard): Promise<number> {
  // 폴더가 없으면 단계를 돌지 않는다. 여기서 프로세스를 끝내면 틱을 같은 프로세스에서 돌리는 테스트 서버까지 죽는다.
  // 부모(--foreground)가 자식 그룹을 끊고 자기는 143 으로 끝난다(lifecycle.ts 머리 주석의 「대상 폴더」).
  if (!existsSync(config.repo)) {
    log(`LOOP-REPO-GONE ${config.repo}`)
    return 0
  }
  const ctx = stepContext(config, n, kind)
  if (process.env[CHECK]) {
    delete process.env[CHECK]
    const id = process.env.ORCH_START_TICK
    if (!id || kind === "slow" || !process.connected) return 1
    const snapshot = snapshotOf(JSON.parse(await text(process.stdin)), id, ctx.repo)
    if (!snapshot || snapshot.root !== launchWaitRoot(ctx.repo) || !(await parent.pause())) return 1
    const branches = snapshot.branches
    const result = await withSingleStart(() =>
      withGhTick(() => withLoopCaller(ctx.repo, ctx.primary ?? ctx.run, () => checkWaits(ctx, branches === null ? null : { count: branches.length, branches: new Set(branches) }))),
    )
    return result.errors?.launchQueue ? 1 : 0
  }
  // gh 호출 기록의 caller 칸에 단계 이름을 남긴다(lib/github/gh-caller.ts). 단계 밖의 호출은 `loop` 이다
  const step = async <T>(name: string, action: () => T): Promise<Awaited<T>> => {
    if (!(await parent.pause())) throw new TickStopped()
    return await withGhCaller(`loop ${name}`, action)
  }
  const ticked = withGhTick(() =>
    withGhCaller("loop", () =>
      withLoopCaller(ctx.repo, ctx.primary ?? ctx.run, async () => {
        const state = initialState()
        const fast = kind !== "slow"
        if (fast) {
          collect(state, await step("checkQuestions", () => checkQuestions(ctx, state)))
          collect(state, await step("notifyMainStuck", () => notifyMainStuck(ctx, state)))
          if (ctx.primary) {
            try {
              const errors = notifyOldWorkers(ctx.repo, ctx.primary)
              for (const error of errors) log(error)
              if (errors.length || typeof ctx.previous?.takeover === "string") state.errors.takeover = errors.join(" | ") || null
            } catch (e) {
              state.errors.takeover = (e as Error).message
              log(`OLD-RUN-READ-FAIL ${ctx.primary} ${state.errors.takeover}`)
            }
          }
        } else loadCompletions(ctx)
        collect(state, await step("readOpenPrs", () => readOpenPrs(ctx, state)))
        if (fast) publishPrs(ctx.repo, state.prs)
        const slow = kind !== "fast"
        if (slow) collect(state, await step("syncBoard", () => withGhTickChild(() => syncBoard(ctx, state))))
        // 결정 알림은 질문 확인이 읽은 미답변 질문(state.pending)을 쓰므로 질문 확인이 도는 틱에 함께 돈다
        if (fast) collect(state, await step("notifyPendingDecisions", () => notifyPendingDecisions(ctx, state)))
        if (slow) {
          collect(state, await step("checkWaitEventLines", () => checkWaitEventLines(ctx, state)))
          collect(state, await step("fillTaskLinks", () => fillTaskLinks(ctx, state)))
          collect(state, await step("syncIssueStep", () => withGhTickChild(() => syncIssueStep(ctx, state))))
          collect(state, await step("sweepRuns", () => withGhTickChild(() => sweepRuns(ctx, state))))
          collect(state, await step("sweepOtherRepos", () => sweepOtherRepos(ctx, state)))
          collect(state, await step("reclaimSessions", () => reclaimSessions(ctx, state)))
        }
        const reportNetwork = () => {
          if (ghTickOffline()) log(`LOOP-GH-OFFLINE ${kind} ${n}`)
          if (!ctx.primary) return
          try {
            reportNetworkChanges(ctx.repo, ctx.primary, kind, ghNetworkObservations())
          } catch (e) {
            log(`orch-loop: 네트워크 알림 상태를 기록하지 못했다: ${oneLine(e)}`)
          }
        }
        if (!fast) {
          const partial: TickResult = { tick_at: iso(), errors: state.errors, open_prs: openNumbers(state.prs) }
          reportNetwork()
          process.stdout.write(`${JSON.stringify(partial)}\n`)
          return 0
        }
        // 이미 읽은 PR 과 설정으로 CI 를 판정할 수 있다. 필요한 gh 조회만 실행기에서 막는다.
        collect(state, await step("findCloudPrs", () => findCloudPrs(ctx, state)))
        collect(state, await step("checkCi", () => checkCi(ctx, state)))
        collect(state, await step("notifyClouds", () => notifyClouds(ctx, state)))
        collect(state, await step("trackCoveredClouds", () => trackCoveredClouds(ctx, state)))
        // 연결이 끊긴 틱에도 부른다. 앞 틱의 ci 에서 빠진 PR 을 WAITING 으로 적어 두지 않으면 다음 틱은 그 PR 을 모른다
        collect(state, await step("notifyMerged", () => notifyMerged(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("requestMissingBotReviews", () => requestMissingBotReviews(ctx, state)))
        collect(state, await step("settleResumeTwins", () => settleResumeTwins(ctx, state)))
        collect(state, await step("checkStalls", () => checkStalls(ctx, state)))
        collect(state, await step("enforceCodexCap", () => enforceCodexCap(ctx, state)))
        collect(state, await step("checkMovement", () => checkMovement(ctx, state)))
        collect(state, await step("runStepChecks", () => runStepChecks(ctx, state)))
        // PR 줄의 자동 상태는 CI 감시가 읽은 필수 체크 이름을 쓰고, 차례 알림이 그 결과를 본다
        if (!ghTickOffline()) collect(state, await step("syncPrRows", () => syncPrRows(ctx, state)))
        collect(state, await step("notifyStepReady", () => notifyStepReady(ctx, state)))
        collect(state, await step("fireTick", () => fireTick(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("syncVerifications", () => syncVerifications(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("runAutoMerge", () => runAutoMerge(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("runBotPrs", () => runBotPrs(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("watchExternalPrs", () => watchExternalPrs(ctx, state)))
        collect(state, await step("relayQueueTurns", () => relayQueueTurns(ctx, state)))
        collect(state, await step("tellBatches", () => tellBatches(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("settleConflicts", () => settleConflicts(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("refreshPrs", () => refreshPrs(ctx, state)))
        if (!ghTickOffline()) collect(state, await step("syncFragmentPrs", () => syncFragmentPrs(ctx, state)))
        collect(state, await step("moveRefusedCodex", () => moveRefusedCodex(ctx, state)))
        collect(state, await step("notifyStuckPrs", () => notifyStuckPrs(ctx, state)))
        collect(state, await step("checkHeavySlot", () => checkHeavySlot(ctx, state)))
        collect(state, await step("notifyDiskLowStep", () => notifyDiskLowStep(ctx, state)))
        collect(state, await step("endWorkMode", () => endWorkMode(ctx, state)))
        collect(state, await step("checkUnanswered", () => checkUnanswered(ctx, state)))
        collect(state, await step("checkReports", () => checkReports(ctx, state)))
        collect(state, await step("notifyUnacked", () => notifyUnacked(ctx, state)))
        collect(state, await step("notifyFollowups", () => notifyFollowups(ctx, state)))
        collect(state, await step("notifyNightLog", () => notifyNightLog(ctx, state)))
        collect(state, await step("checkLaunchQueue", () => checkLaunchQueue(ctx, state)))
        collect(state, await step("distributeStep", () => distributeStep(ctx, state)))
        collect(state, await step("recordTestTimes", () => recordTestTimes(ctx, state)))
        collect(state, await step("recordCycles", () => recordCycles(ctx, state)))
        const { errors, ci, stalls } = state
        const result: TickResult = { tick_at: iso(), errors, open_prs: openNumbers(state.prs), ...(ci ? { ci } : {}), ...(stalls ? { stalls } : {}) }
        reportNetwork()
        process.stdout.write(`${JSON.stringify(result)}\n`)
        return 0
      }),
    ),
  )
  try {
    return await ticked
  } catch (e) {
    if (!(e instanceof TickStopped)) throw e
    // 끝내기(lifecycle.ts 의 shutDown)가 이미 돌고 있다. 그쪽이 프로세스를 끝낸다
    return signalCode(stopping() ?? "SIGHUP")
  }
}

// 단계 결과를 합친다. 오류 이유는 출처마다 덧쓰고 나머지 칸은 통째로 바꾼다
function collect(state: StepState, result: StepResult): void {
  const { errors, ...rest } = result
  Object.assign(state.errors, errors)
  Object.assign(state, rest)
}

// 실행 범위만 주입한다. 기본 진입점과 자식 실행은 실제 CLI 그대로다.
// tickRunner 는 --foreground 가 틱 자식을 돌리는 방법이다. 테스트 진입점만 준다(lifecycle.ts 의 TickRunner)
export function main(argv: string[], runner?: (argv: string[], opts?: RunOptions) => RunResult, entrypoint = SELF, tickRunner?: TickRunner, inspection?: Inspection): Promise<number> {
  return runner ? withRun(runner, () => executeMain(argv, entrypoint, tickRunner, inspection)) : executeMain(argv, entrypoint, tickRunner, inspection)
}

async function executeMain(argv: string[], entrypoint: string, tickRunner?: TickRunner, inspection?: Inspection): Promise<number> {
  let values
  let mode: Mode
  let tickNumber = 0
  let interval = DEFAULT_ALIVE_SEC
  try {
    const options = {
      repo: { type: "string" },
      run: { type: "string" },
      "specs-dir": { type: "string" },
      start: { type: "boolean", default: false },
      stop: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "take-over": { type: "boolean", default: false },
      confirmed: { type: "string" },
      status: { type: "boolean", default: false },
      foreground: { type: "boolean", default: false },
      once: { type: "boolean", default: false },
      tick: { type: "boolean", default: false },
      "tick-number": { type: "string" },
      fast: { type: "boolean", default: false },
      slow: { type: "boolean", default: false },
      help: { type: "boolean", short: "h" },
    } as const
    values = parseArgs({ args: expandArgs(argv, options), options }).values
    if (values.help) {
      process.stdout.write(`${renderHelp(helpFor(argv))}\n`)
      return 0
    }
    const chosen = MODES.filter((name) => values[name])
    if (chosen.length !== 1) throw new Usage("--start, --stop, --status, --foreground, --tick 가운데 하나만 준다")
    mode = chosen[0]
    if (!values.repo) throw new Usage("--repo 가 필요하다")
    if (values.once && mode !== "foreground") throw new Usage("--once 는 --foreground 와 함께 준다")
    if (values.all && (mode !== "stop" || values.run)) throw new Usage("--all 은 --run 없이 --stop 과 함께 준다")
    if (values.force && mode !== "stop") throw new Usage("--force 는 --stop 과 함께 준다")
    if (values["take-over"] && mode !== "start") throw new Usage("--take-over 는 --start 와 함께 준다")
    if (values.confirmed !== undefined && !values["take-over"]) throw new Usage("--confirmed 는 --take-over 와 함께 준다")
    if (values.confirmed !== undefined && !values.confirmed.trim()) throw new Usage("--confirmed 에 사용자 답을 준다")
    if ((mode === "tick") !== (values["tick-number"] !== undefined)) throw new Usage("--tick 과 --tick-number 는 함께 준다")
    if ((values.fast || values.slow) && mode !== "tick") throw new Usage("--fast 와 --slow 는 --tick 과 함께 준다")
    if (values.fast && values.slow) throw new Usage("--fast 와 --slow 는 함께 줄 수 없다")
    if (mode === "tick") {
      const raw = values["tick-number"] as string
      if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Usage(`--tick-number 는 1 이상의 정수다: ${raw}`)
      tickNumber = Number(raw)
    }
    if (mode === "foreground") interval = aliveSec()
    // 루프가 띄우는 명령이 띄운 세션의 값(ORCH_SESSION_CWD)을 지금 세션의 것으로 읽지 않게 한다(lib/cleanup/ownership.ts 의 sessionBase).
    // 그 값을 지우면 두 맥 경계의 확인이 느슨해지므로 지우지 않는다
    if (mode === "foreground" || mode === "tick") process.env.ORCH_FROM_LOOP = "1"
  } catch (e) {
    process.stderr.write(`${usageError(helpFor(argv), `orch-loop: ${(e as Error).message}`)}\n`)
    return 2
  }
  const repo = mainCheckout(resolve(values.repo as string))
  if (inspection) {
    if (mode !== "tick") return 2
    return inspectionTick(repo, inspection, context(repo, values.run, values["specs-dir"]).allowNoChecks)
  }
  if (mode === "stop") {
    let run = (values.run as string | undefined) || null
    if (!run && !values.all) {
      try {
        run = context(repo, undefined, undefined).run
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e
        process.stderr.write(`orch-loop: ${e.message}\n`)
        return 2
      }
    }
    return stop(repo, run, values.all as boolean, values.force as boolean)
  }
  if (mode === "status") return status(repo)

  let ctx: Context
  try {
    ctx = context(repo, values.run, values["specs-dir"])
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`orch-loop: ${e.message}\n`)
    return 2
  }
  setNoticeOwner(ctx.repo)
  if (mode === "start") return start(ctx, entrypoint, { takeOver: values["take-over"] as boolean, confirmed: (values.confirmed as string | undefined)?.trim() ?? null })
  handleSignals()
  if (mode === "tick") {
    // 회사 저장소의 판정이 읽은 원격은 이 틱 안에서만 다시 쓴다
    return withRepoReads(() => tick(ctx, tickNumber, values.slow ? "slow" : values.fast ? "fast" : "all", watchParent(undefined, givenParent() ?? undefined)))
  }
  return foreground(ctx, values.once as boolean, interval, entrypoint, tickRunner)
}

export function reportError(e: unknown): void {
  // 짧은 출력은 판정 줄만 내고, 로그는 막힌 폴더 안에 있다. 이유 없이 1 로 끝나지 않게 화면에 낸다
  if (e instanceof StateUnavailable) process.stderr.write(`orch-loop: ${e.message}\n`)
  log(`orch-loop: ${(e as Error)?.stack ?? String(e)}`)
  process.exitCode = 1
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === SELF)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, reportError)
}
