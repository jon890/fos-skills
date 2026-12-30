// 사용: merge_queue.ts [옵션] PR[:머지 전 명령] ...
// 같은 저장소의 다른 큐가 실행 중이면 `QUEUE-WAIT` 를 내고 끝날 때까지 기다린다. 신호를 받으면 대기를 끝낸다.
// 기다리는 동안 PR 하나짜리 큐는 도는 큐에 PR 을 넘겨 먼저 머지되게 한다(아래 「넘김」).
//
// 받은 순서대로 PR 을 하나씩 머지한다. 조건에 못 미친 PR 은 이유를 찍고 큐에서 빼고 다음 PR 로 간다(아래 「보류」).
// 끝에 뺀 PR 이 있으면 종료 코드 1 이다. --stop-on-hold 면 첫 보류에서 멈춘다.
// base 와 충돌하는 PR 도 빼고 다음 PR 로 간다(아래 「충돌」). 묶음(--chain) 안에서는 앞 PR 이 빠지면 뒤 PR 도 뺀다.
// 차례 PR 이 첫 체크나 update-branch 뒤 체크를 기다려야 하면 그동안 겹치지 않고 준비된 뒤 PR 을 먼저 머지한다(아래 「앞지르기」).
// PR 마다 하는 일:
//   1. 이미 MERGED 면 건너뛴다. OPEN 이 아니면 멈춘다. Draft 면 머지하지 않는다.
//      Draft 는 `GATE-HOLD <이유>` 를 내고 STOP 으로 멈춘다. 실제 머지 직전에도 Draft 인지 다시 확인한다.
//      독립 검증 기록(lib/verification/store.ts)이 있으면 통과가 지금 HEAD 와 base 에서 유효할 때만 머지한다. 막히면 Draft 와 같은 줄을 낸다.
//      queue.verification_carry_over 를 켠 저장소는 base 가 PR 과 같은 파일을 바꿨어도 PR 이 더하고 뺀 줄이 그대로면 앞 통과를 이어 쓴다.
//      겹친 변경이 HEAD 에 없으면 --require-up-to-date 가 없어도 2 에서 base 를 합치고, 새 HEAD 의 CI 가 통과해야 머지한다. 머지하면 `VERIFICATION-CARRIED <PR> <이유>` 를 낸다.
//      머지 직전에 PR 의 base 가 바뀌었거나 검증 기록이 바뀌었으면 다시 판정한다. 기록은 잠근 채 머지해 그 사이의 등록을 놓치지 않는다
//   2. 첫 체크와 모든 필수 체크가 나타나고 끝날 때까지 기다린다(--check-timeout 분까지).
//      차례를 처음 볼 때 체크가 하나도 없고 필수 체크 이름도 없으면 기다리지 않고 `PR 에 CI 체크가 하나도 없다` 로 바로 멈춘다(머지 전 검사와 같은 판정).
//      CI 가 없는 저장소는 queue.allow_no_checks 를 켠다. update-branch 로 HEAD 를 바꾼 뒤에는 새 HEAD 의 CI 가 붙기를 기다린다.
//      진행 중인 체크 없이 --missing-timeout 분 동안 체크가 나타나지 않으면 먼저 멈춘다.
//      기다리는 동안 1분마다 `CHECK-WAIT <PR> <분>분째 <무엇>을 기다린다` 를 낸다. 짧은 출력에도 남는다
//      체크가 끝나면 새 체크가 붙는지 60초 뒤 다시 본다. 차례가 왔을 때 이미 모두 끝나 있었고 마지막 체크가 끝난 지
//      60초가 지났으면 그 대기를 건너뛴다(`<PR> 체크가 60초 넘게 전에 끝나 있어 다시 보는 대기를 건너뛴다`)
//      --require-up-to-date 이면 PR 이 base 최신을 품는지 보고, 아니면 base 를 merge 한 뒤 2 를 다시 한다
//      (--up-to-date-when overlap 이면 base 최신을 품지 않아도 단위가 겹치지 않으면 merge 없이 3 으로 간다. risky 면 위험하지 않은 PR 이 그렇다)
//   3. 체크 대기 뒤에 실패, 진행 중, 미등장 체크를 다시 본다. 미해결 리뷰 스레드, 설정한 리뷰 판정, 통합 테스트 기록(설정했을 때) 누락이 있으면 멈춘다.
//      진행 중이거나 현재 HEAD 에 요청한 봇 리뷰만 남았으면 gate --wait 와 같은 한도까지 기다린 뒤 다시 판정한다.
//      봇이 연 PR 에 현재 HEAD 의 요청도 영수증도 없으면 멈추기 전에 request_comment 댓글을 한 번 달고 같은 한도까지 기다린다.
//      PR 본문의 기능 완료 근거 블록은 보지 않는다. 충돌(mergeable 이 CONFLICTING)이면 큐에서 뺀다.
//      mergeable 이 UNKNOWN 이면 몇 번 다시 묻는다. 체크 대기를 넘지 못해도(실패, 시간 초과) 이 조건을 모두 보고, 걸린 이유를
//      `; ` 로 이어 STOP 줄 하나와 worker 에게 보내는 이유 하나에 낸다. 판정은 steps/gate.ts 의 gateReasons 이고 `orch queue gate`(gate.ts)가 같은 함수를 쓴다.
//      --declined-bot PR번호:지적ID:RunID:질문ID 는 코디네이터가 반영하지 않기로 답한 지적 하나를 지정한다.
//      --review-cap-ack <이유> 는 재리뷰 회차가 상한에 닿았거나 넘었을 때 상한 판정과 지금 HEAD 영수증 요구를 건너뛴다. 이유는 머지 기록에 남고 빈 이유는 사용법 오류다.
//      --allow-local PR번호:상태값:이유 는 코디네이터가 확인한 로컬 변경 하나를 넘긴다. 로컬이 더 바뀌면 다시 막는다.
//      이유는 머지 기록에 남는다. worker 와 상주 루프는 쓸 수 없다(lib/pr/local-work.ts).
//      이 조건은 겹침 판정, 합친 사본 검사, before-merge 보다 먼저 본다
//      --allow-fail 로 준 체크의 실패는 세지 않고 경고 줄만 찍는다
//   3-1. --stop-on-overlap 이나 hooks/verify-merged.ts 가 있으면, PR 이 바꾼 파일과 PR 이 갈라진 뒤 base 에서 바뀐 파일이
//      겹치는지 본다. 겹치면 --stop-on-overlap 은 겹친 파일을 찍고 멈추고, verify-merged 핸들러는 base 와 합친
//      임시 사본에서 그 명령을 돌려 0 일 때만 이어 간다. 체크는 PR 기준으로 돌아 같은 파일을 고친 base 와 합친
//      상태는 아무도 검사하지 않았기 때문이다. 겹치지 않으면 그대로 이어 간다.
//      --verify-merged-when 으로 겹치지 않아도 검사하게 하고, --docs-glob 에 맞는 문서 PR 은 검사 없이 머지한다.
//      판정한 뒤 base 가 움직이면 2 부터 다시 판정하고, 다섯 번을 넘으면 보류한다
//   4. before-merge 이벤트를 내고, 그 PR 에 붙인 `PR:명령` 이 있으면 그 뒤에 돌린다. 거부나 실패면 멈춘다(DB 백업 같은 것).
//      같은 HEAD 에는 한 번만 돈다. base 가 움직여 다시 판정해도 HEAD 가 같으면 다시 내지 않는다.
//      핸들러가 base 합치기를 요청하면(종료 코드 11) `PR:명령` 을 돌리지 않고 base 를 합친 뒤 2 부터 다시 한다(아래 「이벤트」 의 before-merge)
//   5. 체크를 보기 전에 읽어 둔 HEAD 와 지금 PR HEAD, 원격 브랜치 HEAD 가 모두 같은지 본다.
//      체크와 리뷰를 다시 읽어 그 사이에 push 되거나 요청한 리뷰가 확인 없이 머지되는 것을 막는다.
//      2 부터 여기까지 검사하는 사이 HEAD 가 바뀌었어도, 새 커밋이 모두 base 만 합친 merge 커밋이고 git 이 자동으로 합친 결과와 내용이 같으면
//      (다른 맥의 상주 루프 최신화 같은 큐 밖의 update-branch) 떨어뜨리지 않고 `<PR> 기준 브랜치만 합친 HEAD <새> 에서 검사를 이어 간다(검사하던 HEAD <옛>)`
//      를 찍고 새 HEAD 로 2 부터 다시 한다. 체크가 아직 없어도 붙기를 기다린다. PR 마다 5번까지 이어 가고 그 뒤에는 보류한다.
//      다른 커밋(합치면서 내용을 바꾼 merge 포함)이 섞였으면 `검사 중 HEAD 가 바뀌었다` 로 보류하고 정리 전에도 다시 판정하지 않는다(아래 「보류」).
//      앞지르기 시도에서는 새 CI 를 기다리지 않고 제 차례에 다시 본다
//   6. 처음 읽은 HEAD 로 --match-head-commit 머지하고 MERGED 를 확인한 뒤 원격을 fetch 하고 원격 브랜치를 지운다.
//      조회가 실패해 MERGED 인지 읽지 못하면 머지되지 않은 것으로 보지 않고 읽을 때까지 다시 확인하고, 5분마다 경과 시간을 알린다.
//      원격 브랜치는 머지한 HEAD 그대로일 때만 지운다(--force-with-lease). 머지한 뒤 올라온 커밋이 있으면 남기고 그 커밋을 경고로 낸다.
//      fork PR, 정리 명령이 지키는 브랜치(release/*, develop 처럼 오래 쓰는 브랜치, 저장소의 기본 브랜치), --keep-branch 면 지우지 않는다. 그 브랜치를 base 로 둔 열린 PR 이 모두 내 PR 이면
//      (작성자 목록은 lib/github/gh.ts 의 ownAuthors) 각각 `gh pr edit <n> --base <머지한 PR 의 base>` 로 옮긴 뒤 지운다.
//      다른 사람의 PR 이 하나라도 있거나, 조회나 옮기기가 하나라도 실패하면 지우지 않는다
//   7. after-merge 이벤트를 낸다. 실패하면 HOOK-FAIL 줄만 남기고 다음 PR 로 간다
//
// 이벤트: <orch 루트>/hooks/<이벤트>.ts 핸들러를 lib/coordinator/events.ts 의 fire 로 부른다. 입력 필드는 lib/coordinator/events.ts 머리 주석의 「이벤트별 필드」 다.
//   before-merge   4 의 자리. 거부면 `STOP <PR> HOOK-REJECT`, 실패와 시간 초과면 `STOP <PR> HOOK-FAIL`.
//                  base 합치기 요청(11, `HOOK-UPDATE before-merge <이유>`)이면 큐 설정(--require-up-to-date, --stop-on-hold)과 관계없이
//                  `<PR> before-merge 가 base 합치기를 요청했다(<횟수>/3)` 를 찍고 base 를 한 번 합쳐(update-branch. 계약 머리 자동 합치기와 충돌 처리는
//                  최신화와 같다) 새 HEAD 의 체크를 기다린다. 체크가 아직 없어도 붙기를 기다리고, 앞지르기를 허용한 큐에서도 대기를 미루지 않는다.
//                  새 HEAD 에서 before-merge 가 다시 난다. 큐 실행 하나에서 PR 마다 3번까지 따르고, 넷째 요청이면 `HOOK-UPDATE-LIMIT <PR> <HEAD>` 를 찍고
//                  state/hook-update-limit.json(lib/queue/hook-update-limit.ts)에 그 HEAD 를 남긴 뒤 `STOP <PR> HOOK-UPDATE 한도(3번)를 넘었다: <이유>` 다.
//                  상주 루프는 그 HEAD 를 다시 자동 머지하지 않는다. 그 PR 을 머지하면 기록에서 지운다.
//                  base 보다 뒤처지지 않았으면 합치지 않고 `STOP <PR> 합치기 요청을 받았지만 base(<브랜치>) 보다 뒤처지지 않았다: <이유>` 다.
//                  앞지르기 시도에서 요청을 받으면 앞지르지 않고(`<PR> 앞지르지 않는다: 훅이 base 합치기를 요청했다`) 제 차례에 다시 본다
//   verify-merged  합친 사본 검사의 자리. 작업 디렉터리는 사본이다. 거부, 실패, 시간 초과는 검사 실패와 같은 STOP 이다.
//                  hooks/verify-merged.ts 가 있으면 겹침 판정을 켠다
//   after-merge    7 의 자리
//   after-queue    큐가 끝난 자리. 머지한 PR 의 base 마다 한 번 낸다. 실패와 시간 초과면 HOOK-FAIL 줄에 더해 `AFTER-MERGED-FAILED <종료 코드|timeout>` 이다
//                  내기 전에 주 checkout 이 기준 브랜치에 있으면 origin 을 받아 fast-forward 해, 방금 머지한 스크립트로 돌게 한다(steps/finish.ts 의 syncBaseForHook).
//                  맞추지 못하면(로컬에만 있는 커밋, 받을 파일과 겹치는 작업 중 변경, fetch 실패) 핸들러를 부르지 않고
//                  `HOOK-FAIL after-queue base-stale` 과 `AFTER-MERGED-FAILED base-stale` 이다. 주 checkout 이 다른 브랜치면 맞추지 않고 지금처럼 부른다
//                  머지한 뒤 돌리지 못하고 큐가 끝나면 state/queue-turn/after-queue.json(steps/pending.ts)에 남아 다음 큐가 제 끝에서 이어 한다.
//                  핸들러가 도는 중에 끝났으면 두 번 돌지 않게 다음 큐가 경고만 내고 종료 코드 3 으로 끝난다.
//                  쌓인 PR 처럼 base 브랜치도 이 큐가 머지해 없어졌으면, 그 브랜치를 머지한 base 의 묶음에 넣어 함께 넘긴다
//   config.json 이 깨졌거나 삭제한 설정 키가 있거나, pipeline.authors 의 타입이나
//   큐가 낼 이벤트의 hooks.timeouts 값이 틀리면 첫 머지 전에 사용법 오류로 끝난다.
//   큐 도중에 설정 오류가 나면(핸들러 파일을 그 사이에 더했다 같은 것) 그 자리에서 멈추고 종료 코드 2 다.
//   이번 실행에서 머지한 PR 이 있으면 그 전에 after-queue만 돌리고 정리(cleanup-sweep)는 부르지 않는다.
//   보류로 멈출 때, 큐 끝의 after-queue 가 설정 오류를 낼 때와 같은 규칙이다
//
// 보류: 조건에 못 미친 PR 은 `STOP <PR> <이유>` 를 찍고 큐에서 뺀다. 기본은 다음 PR 로 가고(`<PR> 보류. 다음 PR 로 간다`),
//   --stop-on-hold 면 그 자리에서 앞서 머지한 PR 의 after-queue 만 돌리고 1 로 끝난다. 뺀 PR 과 이유는 차례 기록의 held 에 남는다.
//   기본 모드에서는 미해결 스레드로 뺀 PR 과, 읽지 않은 커밋 없이 HEAD 만 바뀌어 뺀 PR 만 정리 전에 한 번 다시 판정한다. before-merge 의 합치기 요청 한도 보류는 다시 판정하지 않는다.
//   큐를 걸 때 확인한 HEAD 뒤에 worker 나 사람의 커밋이 더해진 PR 은 어느 길로 다시 읽어도 머지하지 않는다(steps/read-head.ts).
//   보류 글에 더해진 커밋의 짧은 번호와 제목을 적는다. 새 커밋을 읽고 다시 건다. 설계는 docs/features/merge/unread-commits/design.md 에 있다.
//   재판정의 CI 대기 합계는 PR 마다 최대 5분(--check-timeout 이 더 짧으면 그 값)이고, 실패한 체크 등 다른 보류는 다시 보지 않는다.
//   worker 가 고쳐야 하는 보류(통합 테스트 기록 누락, 미해결 리뷰 스레드, 합친 사본 검사 실패. 이유가 여럿이면 모두 한 번에)는 그 PR 브랜치의 살아 있는 worker 에게
//   PR 을 머지 큐에서 뺀 이유와 준비 보고 방법을 보낸다(lib/pr/tell-worker.ts). Run 은 --sweep-arg 로 준 --run(`--run=값` 도 같고 여럿이면 마지막 값)이고,
//   Run 이나 worker 가 없으면 `<PR> worker 에게 알리지 않…` 줄만 찍는다. 체크 실패와 충돌은 보내지 않는다. 상주 루프의 CI 감시와
//   충돌 처리가 그 worker 에게 이미 보낸다. worker 가 있는데 보내지 못했으면(한도 화면이나 선택 창, 전송 실패) 큐가 다시 보내지 않고
//   held 의 이유 끝에 `<dispatch> 에 보내지 못했다(…). 이 이유를 worker 에게 대신 전한다` 를 붙인다. 상주 루프가 그 이유를 QUEUE-DROPPED 로 코디네이터에게 보낸다.
//   보내기가 시간을 넘기면 갔을 수도 있어 `<dispatch> 에 갔는지 모른다(시간 초과). worker 화면을 확인한 뒤 필요할 때만 전한다` 를 붙인다
//
// 한도 대기: GitHub API 한도로 조회나 머지 요청이 거절되면 PR 을 빼지 않고 기다린다(steps/limit.ts). 한도가 아닌 조회 실패는 위 「보류」 그대로다.
//   `API-WAIT <PR> GitHub API 한도(<자원>)로 <무엇>하지 못했다. <월-일 시:분> 까지 기다린다(<횟수>/3)` 를 내고 풀리는 시각까지 잔다. 여러 큐가 한꺼번에 다시 시작하지 않게 풀린 뒤 45초 안에서 흩는다.
//   시각을 모르거나 풀린 뒤에도 거절되면 60초, 120초, 240초로 늘린다. 한 번은 1시간을 넘지 않는다. 다 기다리면 `API-RESUME <PR> ...` 를 낸다.
//   REST 와 GraphQL 이 모두 막혔으면 먼저 풀리는 쪽까지 기다린다. 늦은 쪽이 풀리기 전에 다시 거절된 것은 횟수로 세지 않는다. 처음 기다린 때부터 1시간까지만 그렇게 한다.
//   CI 를 기다리며 되풀이하는 확인은 자동 조회라 다른 서비스의 GitHub 몫을 남기려고 쉴 수 있다(lib/github/gh-counters.ts). GitHub 이 거절한 것이 아니므로 쉬는 시각까지 기다리고 횟수로 세지 않는다.
//   그 뒤 PR 을 다시 읽어 1 부터 판정한다. 기다리기 전의 판정은 쓰지 않는다. 다만 before-merge 와 `PR:명령` 을 이미 마쳤으면
//   HEAD 와 base 이름이 같은 동안 다시 내지 않는다(steps/model.ts 의 commandsDone). 앞지르기에서 제 차례로 돌아온 PR 과 정리 전 재판정도 같다.
//   그 사이 HEAD 가 바뀌었으면 base 만 합친 것일 때만 이어 가고, 새 커밋이 섞였으면 STOP 으로 뺀다. 이 보류는 정리 전에 다시 판정하지 않는다.
//   머지를 요청한 뒤면 상태부터 확인한다. MERGED 면 머지 뒤 처리로 가고, 거절된 요청이고 아직 OPEN 이면 처음부터 다시 판정한다. 확인 없이 다시 요청하지 않는다.
//   머지 요청이 받아들여졌으면 결과를 확인할 때까지 기다리고, 3번마다 경고를 낸다.
//   그 밖에는 한 PR 에서 3번 기다려도 거절되면 STOP 으로 뺀다. 그 뒤 한도 없이 끝난 판정이 나오기 전까지 다음 PR 은 기다리지 않고 뺀다.
//   기다리기 전에 뒤 PR 을 한 번 차례로 보고 아래 「앞지르기」 의 조건을 채운 PR 을 먼저 머지한다. --stop-on-hold 면 하지 않고, 최신화 방식은 가리지 않는다.
//   PR, 체크, 충돌은 REST 로 읽으므로 GraphQL 한도가 바닥나도 뒤 PR 을 판정할 수 있다. 필요한 값을 읽지 못한 PR 은 머지하지 않는다.
//   이때는 머지 전 명령(before-merge, `PR:명령`)이 있는 PR 을 머지하지 않는다. 머지 요청은 GraphQL 이라 거절될 수 있기 때문이다.
//   이때는 머지하지 않고 지나온 앞 PR 과 겹치는 PR 도 머지하지 않는다. 바꾼 파일을 읽지 못한 앞 PR 과는 겹친 것으로 본다.
//   앞지르기 시도는 기다리지 않고 제 차례에 다시 본다. 큐 시작 때의 마이그레이션 파일 조회도 기다렸다 다시 읽고, 끝내 못 읽으면 종료 코드 2 다.
//   기다리는 동안 이 저장소의 큐 잠금은 그대로 쥔다. 다른 저장소의 큐는 잠금이 달라 막지 않는다.
//   기다리다 큐가 끝나면 차례 기록의 waiting 으로 남은 PR 을 상주 루프가 QUEUE-DROPPED 로 알린다. 자동 머지를 켠 저장소는 루프가 그 PR 을 다시 건다
//
// 앞지르기: --require-up-to-date 와 --up-to-date-when overlap 이고 --stop-on-hold 가 아닐 때만 한다. 차례 PR 이 차례를 처음 볼 때 체크를
//   기다려야 하거나, update-branch 로 base 를 합쳐 체크를 다시 기다려야 하면, 기다리기 전에 그 뒤의 PR 을 차례로 보고 아래를 모두 채우는 PR 을 먼저 머지한다.
//   먼저 열린 PR 공유 목록으로 도는 중이거나 Draft 인 뒤 PR 을 뺀다(steps/checks.ts 의 notWorthTrying). 첫 체크 대기에서는 남는 PR 이 없으면 미루지 않는다.
//   두 대기마다 한 번씩만 본다. 기다리는 도중에 준비된 뒤 PR 은 다음 기회나 제 차례에 머지한다.
//   before-merge 를 이미 낸 HEAD 와 before-merge 의 합치기 요청으로 합친 HEAD 의 대기는 미루지 않는다.
//   묶음(--chain)에 들지 않았다. 필수 체크가 지금 모두 통과했고 마지막 체크가 끝난 지 60초가 지났다. base 최신화가 필요 없다.
//   차례 PR 이 갈라진 뒤 바꾼 파일과 겹치지 않는다. 이름 변경은 --no-renames 로 옛 경로까지 본다(core/overlap.ts 의 judge. 읽지 못하면 겹친 것으로 본다).
//   채우지 못한 PR 이나 봇 리뷰 대기가 필요한 PR 은 `<PR> 앞지르지 않는다: <이유>` 를 찍고 제 차례에 다시 본다.
//   채운 PR 은 보통 차례와 같은 확인을 거쳐 머지한다. 머지 전 조건(독립 검증, 로컬 변경, 스레드 같은 것)에 걸리면 보류 기록과 알림 없이 제 차례에 다시 본다.
//   HEAD 가 같으면 그때까지 다시 시도하지 않는다. base 최신화나 차례 PR 과의 겹침에 걸린 PR 은 HEAD, base, 앞 PR 목록이 그대로인 동안만 건너뛴다.
//   base 나 앞 PR 목록만 바뀌었으면 PR 을 다시 읽지 않고 git 으로 같은 판정을 다시 하고, 풀렸을 때 처음부터 본다(steps/overlap.ts 의 blockedStill).
//   머지 전 명령(before-merge 나 `PR:명령`)을 실제로 낸 HEAD 가 그 뒤에 걸리면 명령이 두 번 돌지 않게 보류한다. 봇 리뷰가 그사이 시작된 때도 같다.
//   before-merge 와 `PR:명령` 의 거부나 실패는 지금처럼 보류한다.
//   그 뒤 `<PR> 차례로 돌아와 체크를 기다린다` 를 찍고 차례 PR 로 돌아온다. 앞질러 머지한 PR 은 차례 PR 과 겹치지 않으므로
//   돌아온 차례 PR 은 다시 최신화하지 않는다. 겹치는 PR 을 앞질러 머지하면 차례 PR 이 다시 뒤처져 방금 돌린 CI 가 쓸모없어진다
//
// 넘김: merge-with-finish.ts 가 띄운 큐는 ORCH_QUEUE_JOIN_DIR 의 넘김(steps/join.ts)을 본다. 상주 루프가 큐를 건 뒤 준비된 PR 을
//   `merge-with-finish.ts --join <pid>` 로 넘겼거나, 직접 건 큐가 아래 「큐 시작」 의 잠금을 기다리며 제 PR 을 넘긴 것이다. 큐가 --stop-on-hold 가 아니고 --up-to-date-when always 나 risky 로 최신화하지 않을 때만 받는다.
//   차례 PR 의 체크를 기다리는 동안(update-branch 뒤 포함) 기다리는 넘김이 있으면 대기를 미루고 넘긴 PR 을 위 「앞지르기」 와 같은 조건으로 본다.
//   before-merge 를 이미 낸 HEAD 와 before-merge 의 합치기 요청으로 합친 HEAD 의 대기는 미루지 않는다.
//   체크를 다시 보기까지 자는 동안에도 5초마다 넘김 파일만 보고(GitHub 를 조회하지 않는다), 새 넘김이 있으면 바로 깨어난다(steps/checks.ts 의 JOIN_LOOK_SEC).
//   돌아온 차례 PR 은 체크를 바로 다시 읽지 않고, 남은 간격에서 앞지르기에 쓴 시간을 뺀 만큼 잔다. 남은 간격이 없으면 새 넘김이 있어도 체크부터 읽는다.
//   한꺼번에 온 넘김은 하나를 처리할 때마다 조회 시각을 보고, 지났으면 남은 것을 대기로 두고 돌아온다(steps/checks.ts 의 pausedWaitDue).
//   대기 한도와 필수 체크가 나타나지 않은 시간은 그 대기에서 실제로 잔 초로 센다.
//   모두 통과를 읽은 뒤 새 체크를 기다리는 60초와 봇 리뷰 대기에는 넘김을 보지 않는다.
//   더해 넘긴 PR 의 지금 HEAD 가 넘길 때 판정한 HEAD 와 같고, 넘긴 Run 이 큐의 --run(정리 인자)과 같고, 큐에 이미 든 PR 이 아니고,
//   넘긴 프로세스(그 PR 의 실행권을 쥔다)가 살아 있어야 한다. 머지 직전 확인(위 5, 6)은 보통 차례와 같다.
//   필수 체크가 모두 통과했지만 끝난 지 60초가 지나지 않은 넘김은 결과를 적지 않고, 60초가 지난 뒤의 체크 대기에서 다시 본다.
//   결과는 넘김에 적고(merged, declined, held) `<PR> 넘겨받은 PR 을 차례 PR <번호> 보다 먼저 머지했다` 나 `<PR> 앞지르지 않는다: <이유>` 를 찍는다.
//   머지한 넘긴 PR 은 after-queue 와 정리에 든다. 머지하지 못한 넘긴 PR 은 큐의 보류 목록과 종료 코드에 들지 않는다.
//   큐가 끝날 때 아직 기다리는 넘김은 `큐가 끝났다` 로 받지 않은 것으로 적는다. 체크를 기다리지 않는 큐에 PR 을 덧붙이지 않는 이유는 docs/features/merge/merge-readiness/flow.md 의 「도는 큐에 PR 을 넘기는 이유」 에 있다
//   직접 건 큐가 넘기는 조건과 순서는 steps/handover.ts 머리 주석이 소유한다. 넘긴 쪽의 출력은 짧은 출력에도 남는다.
//     JOIN-WAIT <PR> pid <pid> ...    도는 큐에 넘겼다. 결과나 잠금을 기다린다
//     JOIN-MERGED <PR> ...            도는 큐가 먼저 머지했다. `QUEUE-DONE` 과 0 으로 끝난다(after-merge 가 실패했으면 3). after-queue 와 정리는 도는 큐가 한다
//     JOIN-HELD <PR> ...              도는 큐가 머지 확인에서 멈췄다. 이어서 STOP 이나 CONFLICT 줄과 QUEUE-HELD 를 내고 1 로 끝난다
//     JOIN-DECLINED <PR> <이유>...    받지 않았거나 도는 큐가 끝났다. 잠금을 기다렸다가 이 큐가 처리한다
//     QUEUE-WAIT 도는 큐에 넘기지 않고 기다린다: <이유>   넘길 수 없는 호출이나 큐다
//
// 체크 확인 간격: 진행 중인 체크를 다시 보기까지 --poll-min-sec(기본 60)에서 시작해 두 배씩 늘리고 --poll-max-sec(기본 300)에서 멈춘다.
//   --ci-expected-sec 를 주면 지금 도는 체크 가운데 가장 먼저 시작한 것에서 그 초가 지나는 시각을 넘겨 자지 않고, 그 뒤로는 --poll-min-sec 마다 본다.
//   CI 가 끝난 뒤 다음 확인까지 최대 간격만큼 늦게 알아채지 않게 하려는 것이다(lib/github/gh-budget.ts 의 queuePollSeconds)
//   진행 중인 체크가 있고, 그것과 아직 나타나지 않은 필수 체크를 더해 2개 이하면 위 간격 사이에 20초마다 REST 로 본다(steps/checks.ts 의 NEAR_DONE_SEC, restDone).
//   모두 통과로 끝났으면 60초 뒤 체크 전체를 캐시 없이 한 번 읽어 판정한다. 이 조회가 새 체크가 붙는지 다시 보는 조회를 겸한다.
//   20초마다 본 결과로는 머지하지 않는다. 남은 GitHub 한도가 낮으면 이 간격도 함께 늘어난다. 머지 전 검사(gate --wait)는 20초마다 보지 않는다
//
// 차례 기록: 큐를 도는 동안 <orch 루트>/state/queue-turn/<pid>.json 에 남은 PR, 차례 PR, 단계, 단계 시작 시각을 적는다.
//   정리 인자에 --run 이 있으면 그 Run 도 적는다. 세션 마무리가 바뀐 설정이 아니라 실행 당시 Run 으로 큐의 소유를 판정하게 하려는 것이다.
//   형식은 lib/queue/queue-turn.schema.ts, 단계 이름은 lib/queue/queue-turn.ts 가 소유한다. 상주 루프가 읽어, 큐 때문에 자동 머지를 미룬 틱에 큐가 무엇을 기다리는지
//   로그에 남기고(AUTO-MERGE-HELD), 차례 PR 은 미리 최신화하지 않는다. 차례 PR 의 HEAD 가 큐 밖에서 바뀌면 그 PR 이 STOP 으로 멈추기 때문이다.
//   큐가 끝나거나 신호로 끝나면 단계를 `끝` 으로 남긴다. 지우는 것은 상주 루프다. 쓰지 못해도 머지는 이어 가고 첫 실패만 stderr 에 경고한다
//
// 충돌: update-branch 가 충돌로 실패하거나 mergeable 이 CONFLICTING 인 PR 은 `CONFLICT <PR> <이유>` 를 찍고 큐에서 뺀다.
//   --stop-on-hold 여도 다음 PR 로 간다. 충돌한 PR 하나 때문에 머지할 수 있는 뒤 PR 이 함께 멈추지 않게 하기 위해서다.
//   정리 인자의 --run(`--run=값` 도 같다)으로 지정한 Run 에 QUEUE-CONFLICT 메시지를 보낸다. Run 이 없으면 로그에만 남긴다.
//   그 PR 의 worker 에게 base 를 합치라고 보내는 일은 상주 루프의 충돌 처리와 notify-conflicts.ts 가 한다(pr-conflict).
//   충돌로 뺀 PR 은 큐 끝에 `QUEUE-CONFLICT 번호...` 로 다시 모으고 `QUEUE-HELD` 에도 든다. 종료 코드는 1 이다.
//   update-branch 의 다른 실패(검사한 HEAD 와 다르다 같은 것)는 지금처럼 멈춘다
// 묶음: `--chain 101,102,103` 은 앞 PR 이 먼저 머지돼야 하는 PR 들이다(마이그레이션 순서 같은 것). 묶음 안 앞 PR 이 머지되지 않고
//   빠지면(충돌, 보류, 묶음으로 뺌) 뒤 PR 은 `SKIP <PR> 묶음의 앞 PR <번호> 가 머지되지 않았다` 를 찍고 머지하지 않는다.
//   묶음 밖의 PR 은 이어 머지한다. 묶음의 PR 은 큐에 있어야 하고 큐의 순서와 같은 순서로 적는다. PR 하나는 묶음 하나에만 든다
//
// 묶어서 머지하기: `--batch 101 102 103` 은 겹치지 않는 PR 을 네 개까지 임시 브랜치에 합쳐 묶음 PR 하나의 CI 로 함께 머지한다. 위의 --chain 묶음과 다르다.
//   고르는 규칙과 못 묶는 PR 의 줄(BATCH-REJECT, BATCH-ALONE, BATCH-OFF)은 `orch queue batch-check` 와 같고, 순서와 되풀이는 steps/batch.ts, 이유는 docs/features/merge/batch-merge/design.md 에 있다.
//   위 PR 마다 하는 일 가운데 CI 대기, 충돌, 합친 사본 검사는 묶음 PR 에 하고, 나머지 조건과 before-merge, after-merge, 브랜치 정리는 원래 PR 마다 한다. --method 와 상관없이 머지 커밋으로 머지한다.
//     BATCH-START <묶음 id> <PR...> / <PR...>   맡은 PR 과 검사할 순서
//     BATCH-PR <묶음 id> #<번호> 로 PR ...       묶음 PR 을 열었다
//     BATCH-MERGED <묶음 id> #<번호> 로 PR ...   함께 머지했다. 이어서 PR 마다 MERGED 가 나온다
//     BATCH-SPLIT <묶음 id> <PR...> | <PR...>    묶음 PR 이 통과하지 못해 반으로 나눴다. 앞 칸부터 검사한다
//     STOP <PR> 묶음 <묶음 id> 에서 뺐다: ...     그 PR 을 뺐다. 보류와 같은 알림이 간다
//     BATCH-OPEN <PR> ...                        머지하고 10분이 지나도 열려 있다. 코디네이터에게도 보낸다
//   머지를 요청한 뒤 꺼진 묶음은 다음에 도는 아무 머지 큐나 시작할 때 마저 한다(steps/batch-after.ts). 묶음 기록이 없으면 하는 일이 없다
//   그 전에 꺼진 묶음은 `--batch-resume <묶음 id>` 로 이어 간다(steps/batch-resume.ts). 상주 루프가 꺼진 묶음마다 이 명령을 한 번 알린다(BATCH-LOST)
//     BATCH-RESUME <묶음 id> <PR...> / <PR...>  이어 가는 묶음과 검사할 순서. 앞 칸이 검사하던 묶음일 수 있다
//     적어 둔 커밋의 묶음 PR 이 열려 있고 구성 PR 이 그대로면 그 CI 를 이어서 기다린다. 아니면 바뀐 PR 을 빼고 다시 묶는다
//
// origin 은 PR 이 속한 저장소를 가리켜야 한다. fork 를 origin 으로 둔 체크아웃에서는 HEAD 대조가 STOP 으로 끝난다.
//
// 옵션
//   옵션은 이름을 다 적어 `--옵션 값` 으로 준다. 옛 merge_queue.py 와 같이 고유 접두로 줄여 쓰거나 `--옵션=값` 으로 붙여 쓸 수 없다.
//   값은 `-` 로 시작해도 값으로 읽는다. 빈 값은 사용법 오류다. 값을 받는 옵션 목록은 core/queue-options.ts 가 소유한다
//   --repo DIR            대상 저장소 경로. 기본은 현재 디렉터리. gh 호스트와 저장소는 이 저장소의 origin 이 정한다.
//                         gh 의 owner/name 이 아니라 로컬 경로다. git 작업 트리 안의 디렉터리가 아니면 사용법 오류다(lib/git.ts 의 repoArgProblem)
//                         `gh pr` 는 origin 으로 호스트를 찾지만 `gh api` 는 찾지 않고 기본 호스트(보통 github.com)로 간다.
//                         그래서 `gh api` 에는 PR URL 의 호스트(`gh pr` 가 origin 으로 정한 값)를 --hostname 으로 넘긴다.
//                         GH_HOST 환경 변수는 보지 않는다. 전역 GH_HOST 가 다른 호스트를 가리켜도 `gh pr` 와 같은 호스트로 간다
//   PR:명령              그 PR 의 before-merge 핸들러 다음에 시간 제한 없이 bash -c 로 실행한다.
//   --last-of-task PR     그 PR 이 task 의 마지막 PR 이다. before-merge 입력의 last_of_task 가 true 다. 여러 번 준다.
//                         큐에 없는 번호면 사용법 오류다
//   --read-head PR:SHA    부른 쪽이 확인한 그 PR 의 HEAD(40자리). 큐가 읽은 HEAD 대신 처음 확인한 HEAD 로 쓴다. 그 뒤 새 커밋이 있으면 뺀다. 상주 루프가 준다.
//                         여러 번 준다. 주지 않은 PR 은 큐를 걸 때 원격에서 읽는다
//   --method M            merge | squash | rebase. 기본 merge
//   --threads-cmd CMD     미해결 스레드 수를 정수로 내는 명령. 기본은 형제 스킬 pr-review 의 review_threads.ts
//   --check-timeout MIN   체크 대기 한도(분). 기본 60
//   --missing-timeout MIN 진행 중인 체크 없이 첫 체크나 필수 체크가 나타나기를 기다리는 시간(분). 기본 5, 0 이면 끈다.
//                         필수 체크가 빠졌으면 멈출 때 빠진 이름과 PR 에 붙은 체크 이름을 함께 찍는다.
//                         기본값은 workflow 가 늦게 시작해도 놓치지 않을 만큼 잡았다. push 뒤 체크가 붙기까지 보통 1분 안이고 대기열이 길어도 몇 분이다
//   --required A,B,C      나타나야 하는 필수 체크 이름. 없으면 저장소 규칙(rules/branches/BASE 의
//                         required_status_checks)에서 읽는다. 둘 다 비면 목록이 비었다는 경고를 찍고
//                         지금 있는 체크만 기다린다(예전 동작). 규칙 조회가 실패하면 멈춘다.
//                         예전 방식의 브랜치 보호 규칙은 규칙 조회에 나오지 않으므로 이 옵션으로 준다.
//                         무료 플랜의 비공개 저장소는 규칙 API 가 403(플랜 제한)을 내는데, 이때는 경고를 찍고 목록을 빈 것으로 다룬다.
//                         인증, 네트워크, 404 는 멈춘다
//   --required-check NAME 필수 체크 이름 하나를 쉼표로 나누지 않고 받는다. 여러 번 줄 수 있고 --required 와 함께 쓰면 이어 붙는다.
//                         GitHub Actions 의 job 이름에는 `Lint, Test & Build` 처럼 쉼표가 흔하다.
//                         `--required "Lint, Test & Build"` 는 `Lint` 와 ` Test & Build` 두 이름으로 나뉘어, 생기지 않는 체크를 기다리게 된다
//   --allow-fail A,B      실패해도 멈추지 않을 비필수 체크 이름. 실패한 체크마다 `경고: PR 실패를 허용한 체크 이름` 을
//                         찍고 머지한다. 코드와 무관한 이유(사용량 한도, 외부 장애)로 실패했고 그 대신 할 검증을
//                         끝냈을 때만 쓴다. 진행 중인 체크는 이 옵션과 상관없이 끝날 때까지 기다린다.
//                         필수 체크(--required 나 저장소 규칙)에 든 이름은 허용할 수 없다
//   --allow-fail-check NAME  --allow-fail 의 이름 하나를 쉼표로 나누지 않고 받는다. 여러 번 줄 수 있다
//   --require-up-to-date  머지 전에 PR 이 base 최신을 품지 않으면 update-branch 로 base 를 merge 하고
//                         필수 체크를 다시 기다린 뒤 머지한다. 확인한 base 커밋을 머지 직전에 대조해, 그 사이 base 가 움직였으면 다시 판정한다. 기본은 끔. 필수 체크 목록이 있어야 켤 수 있다
//   --up-to-date-when W   --require-up-to-date 가 base 를 merge 하는 때. always(기본, 뒤처졌으면 늘), overlap, risky.
//                         risky 는 queue.verification_carry_over 의 reverify_paths 나 reverify_labels 에 맞는 PR 만 최신화한다(lib/queue/risky-update.ts)
//                         overlap 은 PR 이 바꾼 단위와 PR 이 갈라진 뒤 base 에 들어온 변경의 단위가 겹치지 않으면
//                         최신화와 CI 재대기 없이 머지한다. 판정은 PR 차례마다 하고 `<PR> 판정: 바로 머지` 나
//                         `<PR> 판정: 갱신 필요(이유)` 한 줄을 찍는다. 판정은 overlap_units.ts 가 소유한다.
//                         단위는 --unit-prefix 아래 폴더 하나이고 그 밖의 파일은 경로 자체다. --shared-paths 에 맞는 파일과
//                         --docs-glob 에 맞는 문서 파일은 각각 겹친 것으로 보거나 세지 않는다.
//                         판정하지 못하면 갱신 필요로 다룬다. --require-up-to-date 가 있어야 한다.
//                         판정은 한 번으로 끝나지 않는다. 갱신하고 CI 를 기다리는 사이나, 바로 머지로 판정한 뒤 머지 직전에
//                         base 가 또 움직이면 다시 판정한다. 갱신을 마친 PR 은 새로 들어온 변경(PR 의 새 merge-base 기준)만 보고,
//                         갱신하지 않은 PR 은 처음 갈라진 뒤 base 의 변경을 모두 다시 본다.
//                         겹치지 않으면 다시 갱신하지 않고 머지하고, 겹칠 때만 또 갱신한다. PR HEAD 는 --match-head-commit 으로 계속 지킨다.
//                         다시 판정하는 횟수는 PR 하나에 5번까지이고 넘으면 `STOP <PR> 다시 판정을 5번 했는데도 base(<브랜치>) 가 계속 움직인다` 로 멈춘다
//                         GitHub 의 「브랜치를 최신으로 유지」 보호 규칙이 켜진 저장소는 머지가 거부되므로 쓰지 않는다
//   --shared-paths RE     overlap 에서 어느 쪽에 있든 겹친 것으로 보는 공용 경로의 정규식(Python 정규식, re.search 라 경로 어디든 맞는다).
//                         모든 모듈에 영향을 주는 경로(공용 모듈, 루트 빌드 파일, 계약, CI 설정)를 적는다
//   --shared-group N=RE   overlap 에서 PR 과 base 가 그 묶음의 파일을 둘 다 바꿨을 때만 겹친 것으로 보는 공용 묶음. 여러 번 줄 수 있다.
//                         이름은 영문, 숫자, _, - 이고 정규식은 --shared-paths 와 같다. 한쪽만 바꾼 것은 base push CI 가 머지 뒤에 잡는다는 전제다
//   --unit-prefix P       overlap 에서 폴더 하나를 단위로 보는 접두. 기본 modules/
//   --unit-group A,B      overlap 에서 한 단위로 세는 단위 묶음. 여러 번 줄 수 있다. 계약 파일 없이 서로의 응답 모양에
//                         기대는 모듈 쌍(화면 모듈과 그 BFF)은 폴더가 달라도 묶음 안 어느 쪽이 바뀌든 겹친 것으로 본다
//   --stop-on-overlap     PR 의 바뀐 파일이 PR 기준 이후 base 에서 바뀐 파일과 겹치면 `STOP PR 겹침: 파일...` 로 멈춘다.
//                         판정한 뒤 base 가 움직이면 다시 판정하고, 다섯 번을 넘으면 보류한다
//   --verify-merged-when W  합친 사본 검사를 언제 할지. overlap(기본, 겹칠 때만), code(문서만 바꾼 PR 이 아니면 늘),
//                         always(모든 PR). 파일이 겹치지 않아도 합쳐서 깨질 수 있다(두 PR 이 각자 통과했지만 합치니
//                         같은 상한을 함께 넘었다). code 와 always 는 hooks/verify-merged.ts 가 있어야 한다
//   --docs-glob G1,G2     문서 파일의 glob. PR 이 바꾼 파일이 모두 이것에 맞으면 overlap 과 code 에서 합친 사본 검사 없이
//                         머지한다. 충돌은 mergeable 로 이미 걸렀다. case 패턴이라 `*` 가 `/` 도 넘는다
//                         (예: --docs-glob 'docs/*,*.md'). 여러 번 주면 이어 붙인다.
//                         hooks/verify-merged.ts, hooks/after-queue.ts, --update-docs-on-overlap 가운데 하나와 함께 쓴다
//   --update-docs-on-overlap  문서 PR 의 파일이 base 와 겹치면 GitHub mergeStateStatus 가 CLEAN 일 때 base 를 합치고
//                         필수 CI 를 다시 기다린다. --docs-glob 과 필수 체크 목록이 필요하다. --stop-on-overlap 과도 쓴다
//   --copy-dir DIR        임시 사본을 둘 폴더. 기본은 TMPDIR(없으면 /tmp). 상대경로는 --repo 기준이다.
//                         저장소 hook 이 워크트리 위치를 막으면 오버레이가 허용된 폴더를 준다.
//                         링크를 푼 실경로로 바꿔 쓴다. macOS 의 TMPDIR(/var/folders/...)는 /var 가 /private/var 를
//                         가리키는 링크라, 실경로를 요구하는 검사가 사본 경로를 거부한다. 검사 명령의 TMPDIR 도 실경로로 준다
//                         사본 이름은 merge-queue-pr<PR>-<pid> 다. 시작할 때 이 폴더에서 pid 가 죽은 사본을 지운다.
//                         SIGTERM 이나 SIGINT 로 끝나면 사본을 지우지만, KILL 로 끝나면 사본이 남기 때문이다
//   --stop-on-hold        한 PR 이 조건에 못 미치면 STOP 줄을 찍고 그 자리에서 멈춘다(옛 기본). 정리는 부르지 않는다.
//                         기본은 STOP 줄을 찍은 뒤 다음 PR 로 가고, 끝에 `QUEUE-HELD 번호...` 를 찍고 정리를 부른 뒤 종료 코드 1 로 끝난다
//   --continue-on-hold    기본과 같다. 옛 호출을 위해 받는다
//   --batch               넘긴 PR 을 묶어 머지한다(위 「묶어서 머지하기」). queue.batch 를 켠 저장소의 주 checkout 에서만 된다. 아니면 2 다.
//                         `PR:명령`, --chain, --stop-on-hold 와 함께 쓰지 못한다
//   --batch-resume ID     꺼진 묶음을 이어 간다. PR 은 묶음 기록에서 읽어 함께 주지 않는다. 그 묶음을 처리하는 큐가 살아 있거나 기록이 없거나 이미 끝났으면 2 다
//   --poll-min-sec N, --poll-max-sec N, --ci-expected-sec N  위 「체크 확인 간격」. 1 이상의 정수(초)다
//   (설정) SKIPPED 체크  기본은 GitHub 처럼 SKIPPED 를 통과로 본다. queue.block_skipped_required 를 켜면 필수 체크의 SKIPPED 를 막는다.
//                         queue.required_rules 가 라벨과 바뀐 경로로 더한 필수 체크는 설정과 상관없이 SKIPPED 도 막는다(core/checks.ts 의 requiredFor)
//   --sweep-arg ARG       머지가 끝난 뒤 부르는 cleanup-sweep.ts 에 넘길 인자. 하나씩 준다
//                         (예: --sweep-arg --run --sweep-arg run_x --sweep-arg --specs-dir --sweep-arg .orch/specs)
//   --no-sweep            머지 뒤 cleanup-sweep.ts --apply 를 부르지 않는다
//
// after-queue 까지 끝나면 차례 기록을 끝내고 큐 잠금을 푼다. 그 뒤 머지한 PR 과 이미 MERGED 인 PR 의 base 마다
// (이 큐가 머지해 없어진 브랜치는 빼고) cleanup-sweep.ts --apply 로 머지된 worktree, 브랜치, 터미널, 지시서를 정리한다.
// 정리가 실패해도 머지 결과는 바뀌지 않으므로 경고만 찍고 종료 코드는 0 이다.
// CLEANUP_SWEEP 환경 변수로 정리 스크립트 경로를, GH 로 gh 실행 파일을 바꾼다.
// 정리 스크립트는 확장자로 인터프리터를 고른다(lib/proc.ts 의 scriptCommand). 겹침 판정은 overlap_units.ts 의 overlapVerdict 를 함수로 부른다.
//
// PR 조회: PR 상태, Draft, HEAD, 본문, 충돌, 체크는 REST 로 읽고(steps/rest.ts), 읽지 못한 값만 GraphQL 로 읽는다.
// REST 의 체크에는 GitHub 가 체크 롤업에서 빼는 실행(Copilot 리뷰 같은 것)도 있다. 그런 체크 때문에 막히거나 필수 체크가 그런 실행에만 있을 때 롤업을 GraphQL 로 읽어 맞춰 본다.
// 통과는 REST 전체나 그 판정에서 방금 읽은 롤업에 막는 것이 없을 때만 난다.
// 계산 중이거나 모르는 값, 다 읽지 못한 체크 목록은 통과로 보지 않는다. 한 판정에서 읽은 값은 HEAD 와 함께 넘기고 HEAD 가 바뀌면 버린다.
// 머지 직전의 체크, HEAD, Draft 는 늘 새로 읽는다. GraphQL 의 PR 조회(gh pr view)가 실패하면 MERGE_QUEUE_GH_RETRIES 번(기본 3)까지 MERGE_QUEUE_GH_RETRY_SECONDS 초(기본 10)
// 간격으로 다시 부른다. 일시 실패로 CI 를 통과한 PR 이 「체크 조회 실패」 로 보류되지 않게 하기 위해서다.
//
// 닫힌 출력: `| head -1` 처럼 읽는 쪽이 먼저 닫혀도 남은 출력만 버리고 큐를 끝까지 돌려 원래 종료 코드를 낸다(outliveReaders).
// 머지 전 명령과 정리처럼 출력을 물려받던 자식은 닫힌 파이프를 직접 쥐지 않게 큐가 출력을 받아 다시 쓴다(relayChild).
//
// 신호: SIGTERM 이나 SIGINT 를 받으면 진행 중인 자식(`PR:명령`, --threads-cmd, 정리, 이벤트의 핸들러)에 TERM 을 보내고,
// 2초 뒤에도 살아 있으면 KILL 을 보낸다. 핸들러는 프로세스 그룹 전체에 보낸다(lib/proc.ts 의 stopChildren).
// 그 뒤 사본을 지우고 128 + 신호 번호로 끝난다. 그 사이에는 새 자식을 띄우지 않고, 머지와 base 합치기, base 옮기기,
// 원격 브랜치 삭제도 하지 않는다. git, gh 처럼 동기로 부르는 호출(머지 포함) 중에 받은 신호는 그 호출이 끝난 뒤 처리된다.
// `PR:명령`, --threads-cmd, 정리는 새 그룹(detached) 없이 띄우므로 TERM 과 KILL 이 그 자식에게만 간다. 복합 명령
// (`a; b`, 파이프)이 띄운 손자 프로세스는 남을 수 있다. 옛 명령은 이 자식도 끊지 않고 끝났다.
// 쓰는 gh 호출(머지, update-branch, base 옮기기)과 원격 브랜치 삭제는 옛 명령처럼 시간 제한이 없다. 읽는 gh 호출은 60초다.
//
// 머지 전 명령(`PR:명령`)과 --threads-cmd 는 bash -c 로 돈다. 환경 변수 PR(번호), BRANCH(head 브랜치),
// OWNER, REPO, GH_HOST(위 --hostname 과 같은 값)를 받는다.
// 예: merge_queue.ts 101 102:'./bin/backup-db.sh orders "pr-$PR"' 103
//
// 짧은 출력(진입점의 orch queue run, 또는 merge-with-finish 가 이어 준 신호, lib/output.ts): 시각 붙은 진행 줄 대신 `MERGED <PR>` 을 내고,
// 봇 리뷰를 기다리는 동안 1분마다 `REVIEW-WAIT <PR> <분>분째 봇 리뷰를 기다린다(<이유>)` 를 남긴다.
// 머지 실패는 gh 의 마지막 줄을 붙인 `STOP <PR> 머지 실패: <그 줄>`, `경고:` 줄은 `WARN <내용>` 이다. 정리(cleanup-sweep)에 신호를 넘긴다.
// 상주 루프는 이 명령을 경로로 불러 지금 출력 그대로 읽는다.
//
// 종료 코드: 0 모두 머지(또는 이미 MERGED), 1 어느 PR 에서 멈춤(기본은 보류한 PR 이 있음. 충돌이나 묶음으로 뺀 PR 이 있음.
//           3 보다 우선한다),
//           2 사용법 오류(설정 파일 오류, 삭제한 옵션, 큐에 없는 --last-of-task 포함),
//           3 모두 머지했지만 after-merge 나 after-queue가 하나라도 실패하거나 시간을 넘겼다,
//           4 같은 PR 을 다른 머지 큐가 이미 맡았다(QUEUE-DUP). 1 은 실행권을 확인하지 못했다(QUEUE-CLAIM-FAIL)는 뜻이기도 하다,
//           143 SIGTERM 을 받았다, 130 SIGINT 를 받았다
//
// PR 실행권: 큐를 시작하기 전에 PR 마다 머지 큐 실행권(lib/queue/pr-claim.ts 의 queue)을 잡는다. 같은 PR 을 다른 머지 큐가 맡고 있으면
//   `QUEUE-DUP <PR> 이미 진행 중이다: pid <pid> <시작 시각> <명령과 Run>` 을 내고 4 로, 쥔 쪽이 살아 있는지 읽지 못하면 `QUEUE-CLAIM-FAIL <이유>` 와 1 로 끝난다.
//   둘 다 아무것도 머지하지 않고, 아래 큐 잠금을 기다리지도 않는다. 같은 PR 을 든 큐가 기다렸다가 앞 큐 뒤에 그 PR 을 다시 판정하지 않게 하려는 것이다.
//   merge-with-finish.ts 가 띄웠으면 ORCH_QUEUE_CLAIM_TOKEN 으로 받은 부모의 실행권을 제 것으로 읽고, 놓는 것은 부모다. 직접 부른 큐는 스스로 잡고 끝날 때 놓는다.
//   보류, 충돌, 묶음으로 큐에서 뺀 PR 의 실행권은 그 자리에서 놓는다(정리 전에 다시 판정할 PR 은 그 판정 뒤). 이 큐는 그 PR 을 다시 보지 않으므로,
//   보류를 푼 PR 을 큐가 도는 중에 다시 걸면 새 큐가 아래 잠금을 기다렸다가 이 큐 뒤에 돈다
//   다른 PR 을 든 큐끼리는 지금처럼 아래 잠금으로 차례를 기다린다
// 큐 시작: 같은 저장소의 state/merge-queue.lock 을 wx 로 잡는다. 다른 큐가 돌면 `QUEUE-WAIT` 를 내고 그 큐가 끝날 때까지 기다린다(steps/setup.ts 의 lockQueue).
//   기다리는 동안 위 「넘김」 대로 도는 큐에 PR 을 넘긴다. 도는 큐가 그 PR 을 끝냈으면 잠금을 잡지 않고 끝난다.
//   ps 가 실패해 잠금 주인이나 프로세스 목록을 읽지 못하면 다음 차례에 다시 본다. 이어서 6번 실패하면 QUEUE-CHECK-FAILED 와 2 로 끝난다.
//   정상 종료와 SIGTERM/SIGINT 에 잠금을 풀고, 죽은 pid 나 시작 시각·명령줄이 달라진 pid 의 잠금은 다음 실행이 회수한다. 워크트리도 주 checkout 의 잠금을 쓴다.
//   migrations 설정이 있으면 queueOrder 로 낮은 번호부터 정렬하고 자동 --chain 을 만든다. 수동 묶음도 함께 지키되 모순되면 코드 2 다.
//   순서가 바뀌면 QUEUE-ORDER <번호...>: <이유> 를 낸다. 설정이 없으면 입력 순서를 유지한다.
//   gate 와 머지 직전에 새 origin/<base> 의 최고 번호를 judgeMigrations 로 확인한다. 최고 이하이면 --again 안내와 함께 worker 에게 보류를 보낸다.
//   queue.integration_tests 가 있으면 바뀐 모듈의 통합 테스트 기록을 같은 판정(steps/gate.ts)으로 보고, 없으면 worker 에게 보류를 보낸다.
//   생략 줄로 넘긴 모듈은 머지 전에 `경고: <PR> 통합 테스트 생략 <모듈>: <이유>` 를 낸다.
//
// MERGE_QUEUE_SLEEP_SCALE 는 모든 대기 시간에 곱할 배율이다(기본 1). tests 가 0 으로 둔다.

import { guardWrite } from "../lib/coordinator/main-guard.ts"
import { spawn } from "node:child_process"
import type { ChildProcess, StdioOptions } from "node:child_process"
import { closeSync, existsSync, fstatSync, openSync, realpathSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { leaveAutomatic } from "../lib/github/gh-caller.ts"
import { renderHelp } from "../lib/help/format.ts"
import { MERGE_NEXT, RUN } from "../lib/help/queue.ts"
import { nextAction, withNext } from "../lib/help/next.ts"
import { killGraceMs } from "../lib/env.ts"
import { repoArgProblem } from "../lib/git.ts"
import { allowLocalProblem } from "../lib/pr/local-work.ts"
import { claimPrs, refusal, releaseClaim } from "../lib/queue/pr-claim.ts"
import type { Claim } from "../lib/queue/pr-claim.ts"
import { childEnv, inheritCode, run, signalCode, spawnFailure, stopChildren, trackChild, withRun, withRunInherit } from "../lib/proc.ts"
import type { InheritRunner } from "../lib/proc.ts"
import { TURN_PHASES } from "../lib/queue/queue-turn.ts"
import { batchEntryProblem, BATCH_FINISH_ENV, readFinishArgs } from "../lib/queue/batch-entry.ts"
import { confirmBatches, settleBatches } from "./steps/batch-after.ts"
import { resumeTarget, takeBatch } from "./steps/batch-resume.ts"
import { runBatch } from "./steps/batch.ts"
import { afterQueue, stopOnConfig, sweep } from "./steps/finish.ts"
import { finishJoined } from "./steps/handover.ts"
import { closeJoins, JOIN_DIR_ENV } from "./steps/join.ts"
import type { JoinEntry } from "./steps/queue-join.schema.ts"
import type { StepContext } from "./steps/model.ts"
import { StepState, Usage } from "./steps/model.ts"
import { parseArgs, runArg } from "./steps/options.ts"
import { reportPending, resumePending } from "./steps/pending.ts"
import { endTurn, turn } from "./steps/pr.ts"
import { out } from "./steps/runtime.ts"
import { selectQueue } from "./steps/select.ts"
import { dropCopy, setup, unlockQueue } from "./steps/setup.ts"

const SCRIPT = fileURLToPath(import.meta.url)
const stepContext: StepContext = { script: SCRIPT, here: dirname(SCRIPT), sleepScale: 1 }

async function runQueue(stepContext: StepContext, state: StepState): Promise<{ code: number; sweep: boolean }> {
  // 머지를 요청한 뒤 꺼진 묶음은 --batch 를 쓰지 않은 큐도 마저 한다(steps/batch-after.ts)
  const batches = await confirmBatches(stepContext, state)
  await resumePending(stepContext, state)
  await settleBatches(stepContext, state, batches)
  const selected = state.o.batch || state.o.batchResume !== undefined ? await runBatch(stepContext, state) : await selectQueue(stepContext, state)
  Object.assign(state, selected.changes)
  if (selected.kind === "config") return { code: await stopOnConfig(stepContext, state, selected.error), sweep: false }
  turn(stepContext, state, TURN_PHASES.after, null)
  if (selected.kind === "done") {
    if (state.conflicted.length > 0) out(`QUEUE-CONFLICT ${state.conflicted.join(" ")}`)
    out(state.held.length > 0 ? `QUEUE-HELD ${state.held.join(" ")}` : "QUEUE-DONE")
  }
  // 보류로 멈춰도 앞에서 머지한 PR 의 머지 뒤 명령은 돌린다.
  const after = await afterQueue(stepContext, state)
  Object.assign(state, after.changes)
  if (after.kind === "config") throw after.error
  if (selected.kind === "held") return { code: 1, sweep: false }
  const code = state.held.length > 0 ? 1 : state.afterFailed || state.notifyFailed ? 3 : 0
  return { code, sweep: state.o.sweep }
}

let active: { queue: StepState; claims: Claim[] } | null = null

function releaseQueue(queue: StepState, signal: NodeJS.Signals | null): void {
  closeJoins(queue, signal ? `큐가 ${signal} 로 끝났다` : "큐가 끝났다")
  queue.joinDir = ""
  if (signal) reportPending(queue)
  dropCopy(stepContext, queue)
  endTurn(stepContext, queue)
  queue.turnPath = null
  unlockQueue(queue)
}

// 동기 자식 실행(spawnSync) 중에는 신호 처리기가 돌지 않는다. 오래 걸리는 사용자 명령과 대기는 비동기로 부르므로
// 그동안 받은 신호는 바로 처리되고, 짧은 git, gh 조회 중에 받은 것은 그 호출이 끝난 뒤 처리된다.
// 진행 중인 자식을 끊은 뒤에 끝낸다. 그냥 끝내면 핸들러의 프로세스 그룹(detached)과 bash -c 자식이 남는다
let exiting = false

// 진입점이 SIGTERM, SIGINT 에 건다
function onSignal(signal: NodeJS.Signals): void {
  if (exiting) return
  exiting = true
  void finishActiveQueue(signal, stopChildren, (code) => void relaysDone().then(() => process.exit(code)))
}

export function finishActiveQueue(signal: NodeJS.Signals, stop: typeof stopChildren, exit: (code: number) => void): Promise<void> {
  // 핸들러가 신호로 끊기면 큐 본문이 아래 처리보다 먼저 끝난다. 본문도 신호를 받은 것을 알게 먼저 적는다
  const current = active
  if (current) current.queue.stopped = signal
  return finishSignal(
    signal,
    stop,
    () => {
      if (current) {
        releaseQueue(current.queue, signal)
        dropClaims(current.claims)
      }
    },
    exit,
  )
}

export function finishSignal(signal: NodeJS.Signals, stop: (signal: NodeJS.Signals) => Promise<void>, cleanup: () => void, exit: (code: number) => void): Promise<void> {
  return stop(signal).finally(() => {
    cleanup()
    exit(signalCode(signal))
  })
}

// CLI 는 main 을 한 번만 부른다. active 는 이 실행의 신호 처리에 쓴다.
export function main(argv: string[], runner?: typeof run): Promise<number> {
  return runner ? withRun(runner, () => mainImpl(argv)) : mainImpl(argv)
}

function dropClaims(claims: Claim[]): void {
  for (const claim of claims.splice(0)) releaseClaim(claim)
}

async function mainImpl(argv: string[]): Promise<number> {
  const claims: Claim[] = []
  try {
    return await claimedMain(argv, claims)
  } finally {
    dropClaims(claims)
    if (active?.claims === claims) active = null
  }
}

async function claimedMain(argv: string[], claims: Claim[]): Promise<number> {
  let queue: StepState
  let joined: JoinEntry | null = null
  try {
    const scale = process.env.MERGE_QUEUE_SLEEP_SCALE ?? "1"
    stepContext.sleepScale = Number(scale)
    // 옛 명령은 float() 로 읽지 못하면 시작하지 못했다. 빈 값을 0 으로 읽으면 모든 대기가 사라져 체크 대기가 바로 끝난다
    if (!scale.trim() || !Number.isFinite(stepContext.sleepScale) || stepContext.sleepScale < 0) throw new Usage(`MERGE_QUEUE_SLEEP_SCALE 는 0 이상의 수다: ${scale}`)
    const opts = parseArgs(argv)
    const repoProblem = repoArgProblem(opts.repo)
    if (repoProblem) throw new Usage(repoProblem)
    if (opts.batch || opts.batchResume !== undefined) {
      const refused = batchEntryProblem(opts.repo, process.cwd(), loadConfig(opts.repo))
      if (refused) throw new Usage(refused)
    }
    if (opts.batchResume !== undefined) {
      const target = resumeTarget(opts.repo, opts.batchResume)
      if (!target.ok) throw new Usage(target.why)
      Object.assign(opts, { items: target.items, readHeads: target.readHeads })
    }
    const mainGuard = guardWrite(opts.repo, "queue run", opts.notMain, { prs: opts.items.map((item) => item.split(":")[0]) })
    if (mainGuard.code !== 0) return mainGuard.code
    const localProblem = opts.allowLocal.length > 0 ? await allowLocalProblem(opts.repo) : null
    if (localProblem) throw new Usage(localProblem)
    if (mainGuard.ownerRun) {
      const scoped: string[] = []
      for (let i = 0; i < opts.sweepArgs.length; i++) {
        if (opts.sweepArgs[i] === "--run") {
          i++
          continue
        }
        if (!opts.sweepArgs[i].startsWith("--run=")) scoped.push(opts.sweepArgs[i])
      }
      opts.sweepArgs = [...scoped, "--run", mainGuard.ownerRun]
    }
    if (opts.notMain !== undefined) opts.sweepArgs.push("--not-main", opts.notMain)
    // 머리 주석의 「PR 실행권」. 자식 명령이 물려받지 않게 환경에서 지운다
    const inherit = process.env.ORCH_QUEUE_CLAIM_TOKEN
    delete process.env.ORCH_QUEUE_CLAIM_TOKEN
    const run = runArg(opts.sweepArgs)
    const claimed = claimPrs(
      opts.repo,
      "queue",
      opts.items.map((item) => item.split(":")[0]),
      { inherit, note: `queue run${run ? ` run=${run}` : ""}` },
    )
    if (claimed.kind !== "ok") {
      const refused = refusal(claimed)
      for (const line of refused.lines) out(line)
      return refused.code
    }
    claims.push(...claimed.claims)
    if (opts.batchResume !== undefined) {
      const refused = takeBatch(opts.repo, opts.batchResume, opts.sweepArgs)
      if (refused) throw new Usage(refused)
    }
    queue = new StepState(opts)
    // 머리 주석의 「넘김」. 자식 명령이 물려받지 않게 환경에서 지운다
    queue.joinDir = process.env[JOIN_DIR_ENV] ?? ""
    delete process.env[JOIN_DIR_ENV]
    if (opts.batch) queue.finishArgs = readFinishArgs(process.env[BATCH_FINISH_ENV])
    delete process.env[BATCH_FINISH_ENV]
    queue.claimTokens = [...new Set([inherit, ...claims.map((claim) => claim.token)].filter((t): t is string => Boolean(t)))]
    active = { queue, claims }
    const prepared = await setup(stepContext, queue)
    Object.assign(queue, prepared.changes)
    if (prepared.kind === "error") throw prepared.error
    if (prepared.kind === "joined") joined = prepared.entry
    // 래퍼가 시작 전 거절과 머지 도중 설정 오류를 구분한다. 파일은 래퍼가 임시 폴더에서 만들고 지운다.
    if (process.env.MERGE_QUEUE_ACCEPTED_FILE) writeFileSync(process.env.MERGE_QUEUE_ACCEPTED_FILE, "1")
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`${e.message}\n`)
      return 2
    }
    if (!(e instanceof Usage)) throw e
    if (e.message) process.stderr.write(`${withNext(e.message, nextAction(e.message, MERGE_NEXT) ?? "`orch queue run --help` 로 옵션을 확인한다")}\n`)
    else out(renderHelp(RUN))
    return !e.message && argv.some((a) => a === "--help" || a === "-h") ? 0 : 2
  }
  let result: Awaited<ReturnType<typeof runQueue>>
  try {
    if (joined) return finishJoined(stepContext, queue, joined)
    result = await runQueue(stepContext, queue)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    process.stderr.write(`${e.message}\n`)
    return 2
  } finally {
    releaseQueue(queue, queue.stopped)
  }
  if (result.sweep) await sweep(stepContext, queue)
  return result.code
}

// 이 파일이 직접 실행된 진입인가. 링크 경로나 /var 와 /private/var 처럼 다른 경로로 불러도 실체 경로로 비교한다
export function directRun(entry: string | undefined, flag: boolean | undefined): boolean {
  return Boolean(flag || (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)))
}

type Output = { on(event: "error", listener: (error: NodeJS.ErrnoException) => void): unknown; removeAllListeners(event: "error"): unknown }

// 닫힌 파이프의 fd 를 /dev/null 로 바꾼다. 그대로 두면 그 뒤에 출력을 물려받는 자식이 SIGPIPE 나 EPIPE 로 죽는다.
// Node 에는 dup2 가 없다. 닫은 직후 여는 파일이 가장 작은 빈 번호를 받는 것을 쓴다
export function toNull(fd: number): void {
  closeSync(fd)
  openSync("/dev/null", "w")
}

// 읽는 쪽이 stdout 이나 stderr 를 먼저 닫아도 이 프로세스를 끝내지 않는다. 진입점만 부른다(merge-with-finish.ts 도 쓴다).
// orch 진입점이 --import 로 넣은 lib/stdout-pipe.ts 는 EPIPE 에 process.exit(0) 을 불러 남은 PR 과 finally 를 건너뛰므로 그 처리기를 뗀다
export function outliveReaders(
  outputs: [Output, number][] = [
    [process.stdout, 1],
    [process.stderr, 2],
  ],
  discard: (fd: number) => void = toNull,
): void {
  for (const [stream, fd] of outputs) {
    let discarded = false
    stream.removeAllListeners("error")
    stream.on("error", (error) => {
      if (error.code !== "EPIPE") throw error
      // 밀린 쓰기마다 오류가 온다. 두 번 바꾸지 않는다
      if (discarded) return
      discarded = true
      discard(fd)
    })
  }
}

// 큐의 출력(1, 2)이 파이프인지와 둘이 같은 파이프인지(`2>&1`)
export type Piped = { out: boolean; err: boolean; same: boolean }

function pipedOutputs(): Piped {
  const [out, err] = [1, 2].map((fd) => {
    const stat = fstatSync(fd)
    return { piped: stat.isFIFO() || stat.isSocket(), id: `${stat.dev}:${stat.ino}` }
  })
  return { out: out.piped, err: err.piped, same: out.piped && err.piped && out.id === err.id }
}

// 자식에게 진짜 파이프를 주는 명령줄. Node 의 "pipe" 는 소켓이라 자식이 Linux 에서 /dev/stdout, /dev/stderr 를 열지 못한다.
// 그래서 bash 가 cat 으로 가는 파이프를 만들고 같은 pid 로 명령을 이어받는다. 큐의 두 출력이 같은 파이프면 자식도 한 파이프를 써서 쓴 순서를 지킨다.
// 옮기는 쪽은 명령이 신호를 받고 마지막으로 쓰는 줄까지 옮기게 신호를 무시한다. 큐가 끝나 쓸 곳이 없어지면 나머지를 읽어서 버린다.
// 그러지 않으면 명령이 남긴 백그라운드 작업이 큐가 끝난 뒤 다음 줄을 쓰다 SIGPIPE 로 죽는다. 그 작업이 끝나면 옮기는 쪽도 끝난다
export function relayArgv(argv: string[], piped: Piped): string[] {
  const cat = "trap '' HUP INT TERM PIPE; cat 2>/dev/null; exec cat >/dev/null 2>&1"
  const out = piped.out ? ` > >(${cat})` : ""
  const err = piped.same ? " 2>&1" : piped.err ? ` 2> >(exec >&2; ${cat})` : ""
  return ["bash", "-c", `exec "$@"${out}${err}`, "bash", ...argv]
}

// 자식이 끝난 뒤 백그라운드 손자가 출력을 쥐고 있으면 이만큼 조용할 때, 계속 쓰면 최대 이만큼만 기다린다. 그 뒤 출력도 큐가 도는 동안은 옮기고, 큐가 끝난 뒤에는 버린다(relayArgv)
const RELAY_QUIET_MS = 500
const RELAY_MAX_MS = 2_000
const relaying = new Set<Promise<unknown>>()

// 신호로 끝낼 때 자식이 마지막으로 쓴 출력을 마저 옮긴다. 읽는 쪽이 멈춰 있어도 RELAY_MAX_MS 뒤에는 끝낸다
async function relaysDone(): Promise<void> {
  if (relaying.size === 0) return
  await Promise.race([Promise.allSettled(relaying), new Promise((resolve) => setTimeout(resolve, RELAY_MAX_MS))])
}

type Sink = { write(chunk: Buffer | string, done?: () => void): unknown }
type Spawn = (argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: StdioOptions }) => ChildProcess
export type RelayWorld = { piped: () => Piped; spawn: Spawn; stdout: Sink; stderr: Sink }
const relayWorld: RelayWorld = {
  piped: pipedOutputs,
  spawn: (argv, opts) => spawn(argv[0], argv.slice(1), opts),
  stdout: process.stdout,
  stderr: process.stderr,
}

// runInherit 의 자식을 띄우고, 파이프로 가는 출력은 받아서 큐가 다시 쓴다. 진입점이 withRunInherit 로 건다.
// 물려주면 읽는 쪽이 이미 닫힌 것을 큐가 모르는 채 자식이 SIGPIPE 로 죽어 정상 PR 을 보류한다(Linux 는 빈 쓰기에 EPIPE 를 내지 않는다).
// 터미널과 파일은 닫힐 읽는 쪽이 없어 그대로 물려준다. 종료 코드, 시간 제한, 신호는 runInherit 와 같다
export function relayChild(argv: string[], opts: Parameters<InheritRunner>[1], world: RelayWorld = relayWorld): ReturnType<InheritRunner> {
  const piped = world.piped()
  const relay = piped.out || piped.err
  const done = new Promise<{ code: number; timedOut: boolean }>((resolve) => {
    let timedOut = false
    let writing = 0
    let lastWrite = 0
    let timer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined
    let quietTimer: NodeJS.Timeout | undefined
    const child = world.spawn(relay ? relayArgv(argv, piped) : argv, {
      cwd: opts.cwd,
      env: childEnv(opts.env),
      stdio: ["inherit", piped.out ? "pipe" : "inherit", piped.err ? "pipe" : "inherit"],
    })
    trackChild(child, false)
    const finish = (code: number) => {
      for (const one of [timer, killTimer, quietTimer]) clearTimeout(one)
      // 손자가 쥔 파이프 때문에 큐가 끝나지 못하는 일이 없게 한다
      for (const source of [child.stdout, child.stderr]) (source as { unref?: () => void } | null)?.unref?.()
      resolve({ code, timedOut })
    }
    // 다 쓸 때까지 더 읽지 않는다. 큰 출력을 메모리에 쌓지 않고 자식이 읽는 쪽의 속도에 맞춰 기다리게 한다
    const pass = (source: ChildProcess["stdout"], sink: Sink) =>
      source?.on("data", (chunk: Buffer) => {
        source.pause()
        writing++
        sink.write(chunk, () => {
          writing--
          lastWrite = Date.now()
          source.resume()
        })
      })
    pass(child.stdout, world.stdout)
    pass(child.stderr, world.stderr)
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return
      world.stderr.write(`${spawnFailure(argv, e, "", "").stderr}\n`)
      finish(e.code === "ENOENT" ? 127 : 1)
    })
    child.on("exit", (status, signal) => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      const code = inheritCode(timedOut, { status, signal })
      if (!relay) return finish(code)
      const exited = Date.now()
      child.once("close", () => finish(code))
      const check = () => {
        const now = Date.now()
        if (writing === 0 && (now - Math.max(exited, lastWrite) >= RELAY_QUIET_MS || now - exited >= RELAY_MAX_MS)) return finish(code)
        quietTimer = setTimeout(check, 50)
      }
      check()
    })
    timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }, killGraceMs())
    }, opts.timeoutMs ?? 60_000)
  })
  relaying.add(done)
  void done.then(() => relaying.delete(done))
  return done
}

if (directRun(process.argv[1], import.meta.main)) {
  outliveReaders()
  process.on("SIGTERM", onSignal)
  process.on("SIGINT", onSignal)
  // 상주 루프가 띄웠어도 이미 시작한 머지다. 자동 조회로 쉬지 않게 한다(lib/github/gh-caller.ts)
  leaveAutomatic("queue run")
  withRunInherit(relayChild, () => main(process.argv.slice(2))).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
