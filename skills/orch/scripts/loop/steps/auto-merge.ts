// 자동 머지(이유는 docs/features/merge/merge-readiness/flow.md): queue.auto_merge 가 true 이고 열린 PR 을 읽은 틱에만 돈다. PR 하나의 판정은 core/merge-readiness.ts 의 조건 표가 소유하고,
//     이 단계는 읽기, 기록, 띄우기만 한다. 큐는 저장소에 하나만 둔다. 두 큐가 같은 base 를 움직이면 서로의 최신화 판정이 무효가 된다.
//     큐를 건 뒤의 판정(필수 체크, 스레드, mergeable)은 머지 큐가 다시 한다. 여기 판정은 멈출 큐를 걸지 않으려는 앞 단계다.
//     업무의 마지막 PR 표시(!, ~)는 붙이지 않는다. 마무리가 판정한다(lib/pr/last-pr.ts, 이유는 docs/features/merge/last-pr/flow.md).
//     기록은 state/auto-merge.json 이다(형식은 auto-merge.schema.ts). 없거나 깨졌으면 빈 기록이고,
//     단계가 끝날 때 옆 파일에 쓰고 rename 한다. 쓰지 못하면 로그에 남기고, 단계가 예외 없이 끝났으면 오류 이유로 낸다. 큐 로그는 state/auto-merge/<YYYYMMDDTHHMMSSZ>.log 다. queue 폴더에 두면 틱의 정리(cleanup.ts)가
//     끝난 로그를 휴지통으로 옮겨(lib/queue/queue-logs.ts) 끝 줄을 읽기 전에 사라진다.
//     1. 기록에서 이번 틱의 내 열린 PR 이 아닌 PR 의 ready, blocked, localWork 항목과 tried, clashes 의 `<PR>@…` 키를 지운다.
//        오래된 로그는 정기 정리(cleanup/steps/state.ts)에서 휴지통으로 옮긴다.
//     2. PS -Ao pid=,command= 를 읽는다. 0 이 아니면 `프로세스 목록을 읽지 못했다` 로 단계를 끝낸다.
//        queue 기록의 pid 줄이 없거나 그 명령줄에 `merge-with-finish.` 가 없으면 끝난 큐다. pid 를 다른 프로세스가 다시 받았을 수 있어
//        살아 있는지만으로 보지 않는다. 끝 줄은 로그에서 QUEUE-DONE, QUEUE-HELD 로 시작하는 마지막 줄, 없으면 `STOP ` 으로 시작하는
//        마지막 줄, 그것도 없으면 `끝 줄 없음` 이다. 머지 큐는 끝 줄 뒤에 after-queue 와 정리 출력을 같은 로그에 이어 쓰므로 마지막 줄이 끝 줄이 아니다.
//        merge-with-finish 가 큐를 걸기 전에 끝나면(사용법 오류, 마무리를 띄우지 못함) 끝 줄은 `끝 줄 없음` 이고 이유는 로그에 있다.
//        AUTO-MERGE-END(pr null, text `<끝 줄> log=<로그>`. 로그를 읽지 못하면 끝 줄 자리에 `로그 없음`)를 기록의 run 으로 쓰고 기록을 비운다.
//        큐가 실행권을 잡지 못해 아무것도 걸지 않고 끝났으면(로그에 QUEUE-DUP 나 QUEUE-CLAIM-FAIL 줄이 있다. lib/queue/pr-claim.ts) 끝 줄은 그 마지막 줄이고,
//        그때 건 PR 의 tried 를 모두 지워 다음 틱이 다시 판정한다. QUEUE-DUP 줄에 나온 PR 도 지운다. 그 PR 을 쥔 큐도 다른 PR 에서 막혀
//        물러났을 수 있어, 아무도 맡지 않은 PR 이 `이미 건 HEAD` 로 남는다(PR 558, PR 568 리뷰). 쥔 큐가 도는 동안에는 아래 큐 확인이 다시 걸기를 막는다
//        큐가 GitHub API 한도를 기다리다 끝났으면(로그의 마지막 API-WAIT 뒤에 API-RESUME 이 없다. lib/queue/limit-wait.ts) 그 전에 STOP, CONFLICT, SKIP 으로 뺀 PR 을 빼고
//        tried 를 지워 다음 틱이 다시 판정한다. 이미 머지된 PR 은 열린 PR 이 아니라 다시 걸리지 않는다
//        아직 돌면 이 틱에는 새 큐를 걸지 않고 AUTO-MERGE-HELD 줄을 쓴 뒤 아래 「넘김」 만 한다. 이 저장소의 다른 머지 큐만 돌아도 걸지 않는다. 이 저장소의 큐인지는 lib/queue/queue-process.ts 의 repoQueues 가 정한다
//        (명령줄의 --repo 가 같은 주 checkout 이거나 이 저장소에 그 pid 의 차례 기록이 있다). 다른 저장소의 큐와 테스트 프로세스(`node --test`,
//        테스트 파일 경로가 든 명령줄)는 이 판정에 들지 않는다. 머신 전체를 보던 때 다른 저장소의 큐와 테스트 실행이 자동 머지를 몇십 분씩 막았다
//        걸지 않은 틱에는 큐가 무엇을 기다리는지 로그에 한 줄씩 쓴다. 명령줄에 `merge_queue.` 가 든 프로세스의 차례 기록(lib/queue/queue-turn.ts)마다
//        `AUTO-MERGE-HELD pid <pid> #<차례 PR> <단계> <분>분 남은 #a #b` 이고, 차례 기록이 하나도 없으면 이 저장소의 큐 프로세스마다
//        `AUTO-MERGE-HELD pid <pid> 차례 기록 없음: <명령줄 앞 160자>` 다. 코디네이터가 따로 건 큐가 자동 머지를 막을 때 무엇을 기다리는지
//        loop.log 로 알게 하려는 것이다. Run 메시지로는 보내지 않는다. 도는 큐에 PR 을 덧붙이지 않는 이유는 docs/features/merge/merge-readiness/flow.md 의 「도는 큐에 PR 을 넘기는 이유」 에 있다
//        넘긴 PR(joins)마다 그 pid 의 명령줄에 `merge-with-finish.` 가 없으면 끝난 넘김이다. 끝 줄은 로그에서 JOIN-, QUEUE-DUP, QUEUE-CLAIM-FAIL 로
//        시작하는 마지막 줄(없으면 `끝 줄 없음`, 로그를 읽지 못하면 `로그 없음`)이고, AUTO-MERGE-END(pr 그 PR, text `<끝 줄> log=<로그>`)를 그 넘김의 Run 으로 쓰고 항목을 지운다.
//        끝 줄이 JOIN-MERGED 가 아니면 넘길 때 둔 tried 를 지워 다음 틱이 다시 판정한다. 큐가 받지 않았거나 큐가 끝난 PR 은 새 큐로 건다.
//        넘김은 큐를 확인하기 전에 본다. 큐가 끝난 틱에 그 큐에 넘긴 PR 을 같은 틱에 다시 판정하게 하려는 것이다
//     3. 대상: Run id 와 지시서 폴더가 둘 다 있는 Run 의 지시서(lib/pr/last-pr.ts 의 specFiles)의 `브랜치:` 줄에 든 내 열린 PR 이다.
//        상대 맥 설정이 있으면 이 맥이 맡은 PR 만 판정한다.
//        묶음 기록에 적힌 HEAD(lib/queue/batch-guard.ts)면 걸지 않고 `AUTO-MERGE-WAIT #<PR> 묶음 <id> 에 적힌 HEAD 다` 를 쓴다. 묶음을 처리하는 큐가 머지하기 때문이다.
//        묶음 기록을 읽지 못하면 어느 PR 이 묶였는지 몰라 어떤 PR 도 걸지 않고 그 까닭을 오류 이유로 둔다. 큐를 띄우거나 넘기기 직전에 한 번 더 본다.
//        같은 브랜치는 앞 Run 의 것이다. Run id 가 없는 칸은 큐의 --run 과 알림의 Run 을 정할 수 없어 보지 않는다.
//        보드 파일이 있으면 한 번 읽는다. 읽지 못하면 `보드를 읽지 못했다: <이유>` 로 걸지 않는다. 연결된 이슈를 확인하기 위해서다.
//        판정은 lib/pr/merge-readiness.ts 의 checkReadiness(light, auto, stopAtFirst, skip: migration)다. 조건, 순서, 대기 문구는
//        core/merge-readiness.ts 의 조건 표가 소유한다. 처음 걸린 이유의 wait 로 `AUTO-MERGE-WAIT #<PR> <wait>` 를 로그에만 쓰고 넘어간다.
//        머지 큐가 before-merge 의 base 합치기 요청 한도로 보류한 PR(state/hook-update-limit.json, lib/queue/hook-update-limit.ts)은 기록의 HEAD 가
//        이번 틱의 HEAD 와 같으면 걸지 않고 `AUTO-MERGE-WAIT #<PR> base 합치기 요청 한도로 보류한 HEAD` 를 쓴다(조건 표의 attempted).
//        큐가 합칠 때마다 HEAD 가 바뀌어 tried 만으로는 막지 못한다. 그 브랜치에 새 커밋이 push 되어 HEAD 가 다르면 다시 판정한다.
//        머지 큐가 독립 검증이나 로컬 변경 때문에 뺀 PR(state/verification-holds.json, lib/verification/holds.ts)은 같은 HEAD 라도 그 이유가 풀리면 다시 건다.
//        큐가 뺀 시각이 tried 보다 뒤이고 tried 에서 10분이 지났을 때만이다. 다른 이유로만 멈춘 HEAD 는 이 기록이 없어 다시 걸지 않는다.
//        머지 큐가 읽지 않은 커밋 때문에 뺀 PR(state/unread-holds.json, lib/queue/unread-hold.ts)은 지금 HEAD 를 확인한 봇 영수증이나 리뷰 체크 성공이 있을 때만 건다.
//        앞 커밋의 리뷰와 건너뛴 리뷰 체크를 인정하지 않는다. 사람이 다시 건 큐가 시작하면 기록이 지워져 보통 규칙으로 돌아간다.
//        이 단계가 넘기는 값(known)은 아래다. 그 밖의 값(봇 영수증)은 checkReadiness 가 읽는다.
//        - 체크: 이번 틱의 롤업(OwnPr.rollup)을 CI 감시가 읽은 필수 체크 이름(ciNames)으로 판단한다(core/checks.ts 의 currentChecks).
//          CI 감시의 기록(ci)은 보지 않는다. 그 PR 의 base 규칙을 읽지 못했으면 `CI 규칙을 읽지 못했다`, 이번 틱에 이름이 없으면 `CI 없음` 이다.
//        - 보드 항목: 위에서 한 번 읽은 목록.
//        - 미해결 스레드: THREADS_CMD(없으면 defaultThreadsCmd)를 GitHub 포트의 unresolvedThreads 로 저장소 폴더에서 THREADS_TIMEOUT_MS 안에 돌린다.
//          캐시를 끄는 환경 변수와 남길 몫(GH-RESERVED)은 포트가 맡는다. 숫자가 아니거나 0 이 아니게 끝나면 조회 실패다.
//          몫 때문에 쉰 것은 errors.ts 가 알리지 않고, 다른 실패와 함께면 그 알림에 넣지 않고 로그에만 AUTO-MERGE-WAIT 로 쓴다.
//        - 리뷰 체크와 마이그레이션 파일: gh pr view --json statusCheckRollup,files,headRefOid 한 번(캐시 없음)을 나눠 쓴다.
//          읽은 headRefOid 를 두 값에 붙여, 틱이 읽은 HEAD 와 다르면 `HEAD 가 바뀌었다` 로 기다린다.
//          그 조회의 files 는 4 의 마이그레이션 판정에 쓴다. files 가 100개 이상이면 lib/pr/pr-files.ts 가 REST 로 다시 읽는다.
//          REST 가 3000개에서 잘리면 같은 함수가 git diff 로 전체를 읽는다. 구하지 못하면 잘린 목록으로 그 PR 을 넘긴다.
//          다시 읽지 못하면 그 문구를 오류 이유로 남기고 그 PR 은 넘어간다.
//        리뷰 판정 규칙은 core/auto-merge.ts 머리 주석의 「judgeReview」 가 소유한다. 리뷰 댓글의 문구는 보지 않는다.
//        회차가 상한을 넘으면 `REVIEW-CAP-EXCEEDED #<PR> <회차>/<상한>` 도 남긴다.
//        재리뷰 규칙은 pr-review 의 references/finish.md 「재리뷰」를 따른다. 앞 리뷰와 새 HEAD 의 영수증은 머지 전 검사와 같은 조건 표로 판정한다.
//        영수증도 리뷰 체크 성공도 없어 멈추면(review-missing) unreviewed[<PR>@<HEAD>] 가 없을 때만 AUTO-MERGE-NO-REVIEW 를 그 PR 지시서의 Run 으로 쓰고 기록한다.
//        text 는 `HEAD <앞 8자리> 에 <없는 것>이 없다. 봇 영수증이나 리뷰 체크가 이 HEAD 에 생기면 다음 틱이 건다` 다.
//        리뷰가 결과 없이 실패한 PR 을 코디네이터가 알게 하려는 것이다.
//        이 PC 의 워크트리에 PR 에 없는 변경이 있어 멈추면(local-work) localWork[<PR>] 이 없을 때만 AUTO-MERGE-LOCAL-WORK 를 그 PR 지시서의 Run 으로 쓰고 기록한다.
//        변경이 없어진 것을 읽으면 기록을 지운다. 루프는 이 변경을 스스로 넘기지 않는다.
//        통과하면 리뷰 판정의 근거를 둔다. 앞 커밋의 봇 리뷰를 인정했으면 근거에 그 커밋과 `앞 리뷰 인정(재리뷰할 지적 없음)` 이 붙는다.
//        리뷰 설정이 없으면 기능 PR 인지와 관계없이 어떤 PR 도 걸지 않고 기다린다(조건 표의 review-config). 이 조건은 스레드 명령과 PR 조회 앞에서 본다
//        스레드 명령이나 gh 조회가 실패하면(wait 가 없는 조회 실패) 그 읽기가 만든 문구를 오류 이유로 남기고 그 PR 은 넘어간다.
//        마무리(finish-<PR>.pid)가 살아 있는지는 보지 않는다. 마무리는 머지를 180분까지 기다려 큐가 그 PR 을 보류한 뒤에도 살아 있다.
//        merge-with-finish 는 도는 마무리를 그대로 쓰므로 다시 걸어도 마무리가 겹치지 않는다.
//        통과한 PR 은 ready[<PR>] 에 {head, at} 를 둔다. 같은 HEAD 면 at 을 그대로 둔다. at 이 큐 순서의 준비 시각이다
//     4. 마이그레이션: 준비된 PR 이 더한 파일(lib/pr/reservations.ts 의 addedPaths. changeType 이 ADDED, RENAMED, COPIED 이거나 없는 행)에
//        migrationOf 가 있으면, 마이그레이션 번호 예약(lib/pr/reservations.ts 의 readReservations. 잠금 없이 읽는다)과
//        PR 의 base 마다 git fetch(ref 잠금 충돌이면 lib/pr/merge-readiness.ts 의 retryRefLock 이 다시 한다)와
//        모듈 폴더마다 git ls-tree -r --name-only refs/remotes/origin/<base> 로 base 의 번호를(따옴표로 감싼 한글 경로는 되돌려 읽는다),
//        gh pr list --state open --limit 200 --json number,headRefName,baseRefName,files 로 같은 base 의 열린 PR 의 번호와
//        브랜치마다의 열린 PR 번호를 읽는다. 한 PR 의 files 가 100개 이상이면 3 과 같은 다시 읽기를 한다.
//        다시 읽은 목록이 3000개에서 잘리면 git diff 로 전체를 읽는다. 구하지 못하면 잘린 목록으로 걸지 않는다.
//        예약과 브랜치마다의 번호는 base 에 묶이지 않아 모든 base 에 같은 값을 쓴다.
//        실패하면 오류 이유(예약은 `마이그레이션 예약을 읽지 못했다: <이유>`)로 남기고 마이그레이션이 있는 PR 은 이 틱에 걸지 않는다.
//        잘린 파일 목록을 다시 읽지 못한 것도 같다. 뒤 파일의 번호를 놓친 채 높은 번호 PR 을 걸지 않으려는 것이다.
//        형식이 틀린 예약 항목이 있으면(readReservations 의 skipped) `마이그레이션 예약 <n> 개의 형식이 틀렸다. reserve-migration.ts --prune 으로 뺀다`,
//        열린 PR 조회가 200 줄 이상이면 `열린 PR 이 200 개 이상이라 마이그레이션 목록이 잘렸을 수 있다` 로 같게 다룬다. 버린 예약이나 잘린 PR 의 번호를 놓친 채 높은 번호 PR 을 걸지 않으려는 것이다.
//        예약 가운데 그 PR 브랜치의 것과, 예약한 브랜치의 열린 PR 이 같은 (모듈, 번호)를 이미 더한 것은 뺀다(lib/pr/auto-merge.ts 의 reservedFor).
//        judgeMigrations 의 clash 가 있으면 걸지 않는다. 이유는 `<모듈> <label>: <이유>` 를 `; ` 로 이은 것이고, clashes[<PR>@<HEAD>] 와
//        다를 때만 MIGRATION-CLASH(pr 그 PR, text 그 이유)를 그 PR 지시서의 Run 으로 쓴다.
//        lower 가운데 걸 후보(clash 가 없는 준비된 PR)에 없는 PR 이나 예약이 있으면 걸지 않는다. 예약은 걸 후보에 들 수 없어 늘 기다린다.
//        blocked[<PR>] 에 {head, since, fired} 를 둔다(같은 HEAD 면 since 를 둔다). 막는 쪽 이름은 PR 이면 `#<PR> <label>`, 예약이면
//        `<브랜치> 의 예약 <label>` 이다. since 에서 migrations.blocked_after_sec 가 지났고 fired 가 아니면 MIGRATION-BLOCKED(pr 기다리는 PR, text
//        `<모듈> <label> 이 <막는 쪽> 을 <분>분 기다린다. 막는 쪽 worker 가 reserve-migration.ts --again 으로 번호를 다시 받는다.
//        막는 브랜치를 버렸으면 지운 뒤 reserve-migration.ts --prune`)를 쓰고 fired 를 둔다. 아니면 `AUTO-MERGE-WAIT #<PR> <모듈> <label> 이
//        <막는 쪽> 을 기다린다` 를 로그에 쓴다.
//        막힘이 풀린 PR 과 이번 틱의 걸 후보가 아닌 PR 의 항목은 지운다. 기다리던 PR 이 준비에서 빠졌다 같은 HEAD 로 돌아와도
//        옛 since 로 바로 알리지 않게 한다. migrations.before 에 그 모듈의 명령이 없으면(beforeCommand)
//        `#<PR> 의 모듈 <모듈> 에 migrations.before 규칙이 없다` 로 걸지 않는다.
//        migrations.out_of_order 가 true 면 base 와 같은 번호, 다른 PR 이나 예약과 같은 번호만 clash 이고 lower 가 없어 기다리지 않는다.
//        이 PR 이 지우거나 옮긴 base 파일은 비교에서 빼고, 옮기기만 한 번호는 예약, 다른 PR 과도 비교하지 않는다(judgeMigrations). 같은 번호가 base 에 있을 때만 pulls files 로 그 경로를 읽고,
//        읽지 못하면 MIGRATION-CLASH 대신 오류 이유로 내고 그 PR 을 걸지 않는다. 5 도 번호로 순서를 바꾸거나 묶지 않는다
//     5. 순서: queueOrder 로 정하고 첫 PR 의 Run 의 PR 만 남긴다. 빠진 PR 이 lower 인 PR 도 빼고, 남는 집합이 바뀌지 않을 때까지
//        queueOrder 부터 되풀이한다. 되풀이로 빠진 PR 은 blocked 에 두지 않고 다음 틱에 다시 본다. 묶음은 남은 PR 로 줄이고 둘 미만이면 뺀다
//     6. 띄우기: 직전에 2 의 프로세스 목록을 한 번 더 읽어, 도는 큐가 있으면 띄우지 않고 2 와 같은 AUTO-MERGE-HELD 줄을 쓴다. 판정하는 사이 코디네이터가 큐를 걸었을 수 있다.
//        MERGE_WITH_FINISH --repo <repo> --run <Run> --continue-on-hold [--read-head <PR>:<판정한 HEAD>]... [--chain a,b]... [--sweep-arg <값>]... <PR>[:<머지 전 명령>]... 를
//        작업 디렉터리 repo, stdin 무시, stdout 과 stderr 는 큐 로그로 분리(detached, unref)해 띄운다. --sweep-arg 는 queue.sweep_args 가
//        목록일 때 sweepArgs 로 --run 을 큐의 Run 으로 맞춘 항목이다. 머지 전 명령은 beforeCommand 의 명령이다.
//        띄웠으면 queue 기록에 {pid, log, run, prs, at}, tried[<PR>@<HEAD>] 에 지금 시각을 두고, 건 PR 마다
//        `AUTO-MERGE-BASIS #<PR> HEAD <앞 8자리> <3 의 근거>` 를 로그에 쓴 뒤 AUTO-MERGE(pr null,
//        text `#<a> #<b> run=<Run> log=<로그>`)를 그 Run 으로 쓰고 같은 줄을 로그에도 쓴다. 어느 판정으로 걸었는지 나중에 로그로 확인하려는 것이다.
//     넘김: 루프가 건 큐(queue 기록)가 아직 돌면 3 의 판정을 그 큐의 Run 의 PR 가운데 그 큐에 들지 않았고 넘기지 않은 PR 에만 하고,
//        통과한 PR 가운데 마이그레이션을 더하지 않은 것을 그 큐에 넘긴다(같은 문서의 「도는 큐에 PR 을 넘기는 이유」). 마이그레이션을 더한 PR 은 묶음과 번호 순서(migrations.out_of_order 면 다른 PR 이나 예약과 같은 번호인지)와 머지 전 명령을 다시 정해야 해
//        `AUTO-MERGE-WAIT #<PR> 마이그레이션을 더해 도는 큐에 넘기지 않는다` 를 쓰고 큐가 끝나기를 기다린다. 4, 5 는 하지 않는다.
//        넘기기 직전에 프로세스 목록을 다시 읽어 그 큐가 끝났으면 넘기지 않는다. 준비 시각 순서로 PR 마다
//        MERGE_WITH_FINISH --repo <repo> --run <큐의 Run> --join <큐 pid> --join-head <HEAD> <PR> 를 6 과 같이 띄운다(로그는 state/auto-merge/<시각>-join-<PR>.log).
//        띄웠으면 joins 에 {pid, log, run, pr, head, at}, tried[<PR>@<HEAD>] 에 그 시각을 두고, AUTO-MERGE-BASIS 줄과 AUTO-MERGE(pr null,
//        text `#<PR> run=<Run> log=<로그> join=<큐 pid>`)를 6 과 같이 쓴다. 큐는 차례 PR 의 체크를 기다리는 동안 넘긴 PR 을 앞지르기 조건으로만 머지한다
//        (merge_queue.ts 머리 주석의 「넘김」). 같은 PR 을 두 번 걸지 않는 것은 tried, joins, 큐의 prs 와 머지 큐 실행권(lib/queue/pr-claim.ts)이 함께 막는다
//     오류 이유는 `; ` 로 이어 errors 의 auto-merge 에 둔다(errors.ts 머리 주석의 「오류 줄 억제」). 바꿀 수 있는 명령은 orch-loop.ts 머리 주석의 「환경 변수」 의
//     MERGE_WITH_FINISH, THREADS_CMD, PS 다.

import { blocksCodexPr, cloudRecords } from "../../lib/cloud/records.ts"
import { closeSync, openSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { currentChecks } from "../../core/checks.ts"
import { isObject } from "../../core/json.ts"
import type { Fact, Facts } from "../../core/merge-readiness.ts"
import { beforeCommand, judgeMigrations, migrationOf, migrationsOf, needsVacated, queueOrder, reservedFor, sweepArgs, VACATED_UNREAD, watchedDirs } from "../../lib/pr/auto-merge.ts"
import type { Migration, MigrationJudgement, OpenMigrations, ReservedMigrations } from "../../lib/pr/auto-merge.ts"
import type { BoardItem } from "../../lib/board/board.ts"
import { orchWord, scriptPath } from "../../lib/commands.ts"
import { GhRateLimit } from "../../lib/github/gh.ts"
import { reservedOnly } from "../../lib/github/gh-rate-limit.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import type { Got } from "../../lib/github/port.ts"
import { ghTickOffline, recordGhNetworkResult } from "../../lib/github/gh-tick.ts"
import { batchHold } from "../../lib/queue/batch-guard.ts"
import { readHookUpdateLimits, updateLimited } from "../../lib/queue/hook-update-limit.ts"
import { readUnreadHolds, reviewableHeads } from "../../lib/queue/unread-hold.ts"
import type { UnreadHolds } from "../../lib/queue/unread-hold.schema.ts"
import { readVerificationHolds, releasedForRetry } from "../../lib/verification/holds.ts"
import type { VerificationHolds } from "../../lib/verification/verification-holds.schema.ts"
import type { HookUpdateLimits } from "../../lib/queue/hook-update-limit.schema.ts"
import { git } from "../../lib/git.ts"
import { unquoteGit } from "../../cleanup/steps/shared.ts"
import { baseRefspec, checkReadiness, defaultThreadsCmd, readReadinessBoard, readVacatedPaths, retryRefLock } from "../../lib/pr/merge-readiness.ts"
import type { PrTarget } from "../../lib/pr/merge-readiness.ts"
import { specTargets } from "../../lib/pr/spec-targets.ts"
import { makeParent } from "../../lib/paths.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { stateFile, type StateFile } from "../../lib/state-layout.ts"
import { launchProtectedQueue } from "../../lib/pr/guarded-port.ts"
import { candidateHold, protectedRuntime } from "../../lib/pr/guarded-write.ts"
import { launchDetached, scriptCommand } from "../../lib/proc.ts"
import { endedInLimitWait } from "../../lib/queue/limit-wait.ts"
import { turnLine } from "../../lib/queue/queue-turn.ts"
import { repoQueues } from "../../lib/queue/queue-process.ts"
import { completePullFiles } from "../../lib/pr/pr-files.ts"
import { addedPaths, readReservations } from "../../lib/pr/reservations.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { parseAutoMerge, type AutoMergeState, type JoinRecord, type QueueRecord } from "./auto-merge.schema.ts"
import type { Context, StepContext, StepResult, StepState } from "./context.ts"
import { reporter } from "./errors.ts"
import { processes, queueTurns } from "./queue-turns.ts"
import type { Proc } from "./queue-turns.ts"
import { iso, lines, log, oneLine } from "./shared.ts"
import type { OwnPr, TickRun } from "./shared.ts"
import { livePathOr } from "../../lib/folder-paths.ts"

// 진입 파일(orch-loop.ts)이 있는 loop 폴더. 기본 스레드 명령(lib/pr/merge-readiness.ts 의 defaultThreadsCmd)의 경로를 잇는 데 쓴다
const LOOP_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

// AUTO-MERGE-HELD 줄에 옮기는 명령줄의 앞 글자 수
const HELD_COMMAND_CHARS = 160

// 스레드 명령의 시간 제한. 멈춘 명령이 틱을 붙잡지 않게 한다
const THREADS_TIMEOUT_MS = 60_000

// 마이그레이션을 보는 열린 PR 조회의 최대 줄 수. 이만큼 오면 잘렸을 수 있다(머리 주석의 「자동 머지」 4)
const MIGRATION_PR_LIMIT = 200

// 판정을 통과한 PR. run 은 그 PR 지시서의 Run 이다
// basis 는 리뷰 판정의 통과 근거다. 큐를 걸 때 AUTO-MERGE-BASIS 줄로 로그에 남긴다
type Candidate = { pr: OwnPr; run: string; migrations: Migration[]; basis: string }

function autoMergeFile(repo: string): StateFile {
  return stateFile(repo, "auto-merge.json")
}

// 띄울 큐의 표준 출력을 쓸 로그. 큐가 이어 쓰는 동안에는 상태를 옮기지 않는다
function openQueueLog(repo: string, suffix = ""): { log: string; fd: number } {
  const file = stateFile(repo, "auto-merge", `${iso().replace(/[-:]/g, "").replace(/\.\d+/, "")}${suffix}.log`)
  const fd = file.write((path) => {
    makeParent(path, repo)
    return openSync(path, "a")
  })
  return { log: String(file), fd }
}

// 파일이 없거나 깨졌으면 빈 기록이다
function readAutoMerge(file: StateFile): AutoMergeState {
  const state = parseAutoMerge(jsonOf(file))
  if (state.queue) state.queue.log = livePathOr(state.queue.log)
  for (const record of state.joins) record.log = livePathOr(record.log)
  return state
}

// 이번 틱의 내 열린 PR 이 아닌 PR 의 항목을 지운다(머리 주석의 「자동 머지」 1)
function pruneAutoMerge(state: AutoMergeState, open: Set<string>): void {
  for (const map of [state.ready, state.blocked, state.localWork]) for (const key of Object.keys(map)) if (!open.has(key)) delete map[key]
  for (const map of [state.tried, state.clashes, state.unreviewed]) {
    for (const key of Object.keys(map)) {
      const at = key.indexOf("@")
      if (at < 0 || !open.has(key.slice(0, at))) delete map[key]
    }
  }
}

function queueRunning(repo: string, list: Proc[]): boolean {
  return repoQueues(list, repo).length > 0
}

// 도는 큐 때문에 이 틱의 자동 머지를 미룬다. 큐가 무엇을 기다리는지 로그에 한 줄씩 남긴다(머리 주석의 「자동 머지」 2)
function logHeld(repo: string, list: Proc[]): void {
  const turns = queueTurns(repo, list)
  if (turns.length > 0) {
    for (const turn of turns) log(`AUTO-MERGE-HELD ${turnLine(turn, Date.now())}`)
    return
  }
  for (const p of repoQueues(list, repo)) {
    log(`AUTO-MERGE-HELD pid ${p.pid} 차례 기록 없음: ${p.command.slice(0, HELD_COMMAND_CHARS)}`)
  }
}

// 끝난 큐 로그의 끝 줄(머리 주석의 「자동 머지」 2)
export function queueEndLine(file: string): string {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return "로그 없음"
  }
  const rows = text.split(/\r?\n/)
  return (
    rows.findLast((line) => line.startsWith("QUEUE-DONE") || line.startsWith("QUEUE-HELD")) ??
    rows.findLast((line) => line.startsWith("STOP ")) ??
    rows.findLast((line) => NOT_ADMITTED.test(line)) ??
    "끝 줄 없음"
  )
}

// 끝난 넘김 로그의 끝 줄(머리 주석의 「자동 머지」 2)
function joinEndLine(file: string): string {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return "로그 없음"
  }
  return text.split(/\r?\n/).findLast((line) => line.startsWith("JOIN-") || NOT_ADMITTED.test(line)) ?? "끝 줄 없음"
}

// 끝난 넘김을 알리고 지운다. 머지하지 못했으면 tried 를 지워 다음 판정에 다시 든다(머리 주석의 「자동 머지」 2).
// 알리지 못한 넘김은 남겨 다음 틱이 다시 알린다
function endJoins(ctx: Context, state: AutoMergeState, list: Proc[]): void {
  const kept: JoinRecord[] = []
  for (const record of state.joins) {
    if (list.some((p) => p.pid === record.pid && p.command.includes("merge-with-finish."))) {
      kept.push(record)
      continue
    }
    const end = joinEndLine(record.log)
    if (!notifyAutoMerge(ctx, "AUTO-MERGE-END", record.pr, `${end} log=${record.log}`, record.run)) {
      kept.push(record)
      continue
    }
    const key = `${record.pr}@${record.head}`
    if (!end.startsWith("JOIN-MERGED") && state.tried[key] === record.at) delete state.tried[key]
  }
  state.joins = kept
}

// 큐가 실행권을 잡지 못해 아무것도 걸지 않고 끝났을 때 로그에 남는 줄(lib/queue/pr-claim.ts 의 refusal)
const NOT_ADMITTED = /^(QUEUE-DUP|QUEUE-CLAIM-FAIL)\b/

// 걸지 못하고 끝난 큐가 건 PR 의 tried 를 모두 지운다. GitHub API 한도를 기다리다 끝난 큐는 이유를 내고 뺀 PR 만 남긴다(머리 주석의 「자동 머지」 2)
function forgetUndecided(state: AutoMergeState, queue: QueueRecord): void {
  let rows: string[]
  try {
    rows = readFileSync(queue.log, "utf8").split(/\r?\n/)
  } catch {
    return
  }
  const dropped = rows.some((line) => NOT_ADMITTED.test(line)) ? new Set<number>() : endedInLimitWait(rows)
  if (!dropped) return
  for (const n of queue.prs) {
    if (dropped.has(n)) continue
    for (const key of Object.keys(state.tried)) if (key.startsWith(`${n}@`) && state.tried[key] === queue.at) delete state.tried[key]
  }
}

// 더한 파일의 마이그레이션. 더한 파일은 lib/pr/reservations.ts 의 addedPaths 가 고른다(머리 주석의 「자동 머지」 4)
function addedMigrations(files: unknown, dirs: Record<string, string | string[]>): Migration[] {
  const found: Migration[] = []
  for (const path of addedPaths(files)) {
    const migration = migrationOf(path, dirs)
    if (migration) found.push(migration)
  }
  return found
}

// PR 조회가 돌려준 HEAD. 없으면 빈 문자열이라 판단 대상 HEAD 와 다른 값이 된다
function viewedHead(data: Record<string, unknown>): string {
  return typeof data.headRefOid === "string" ? data.headRefOid : ""
}

function prTarget(repo: string, pr: OwnPr): PrTarget {
  return { repo, number: pr.number, head: pr.head, base: pr.base, branch: pr.branch, host: pr.host, slug: pr.slug, draft: pr.draft }
}

// 판정(머리 주석의 「자동 머지」 3). 조건과 순서는 core/merge-readiness.ts 의 조건 표가 소유하고, 여기서는 틱이 읽은 값과 루프의 읽기 함수를 넘긴다.
// wait 은 AUTO-MERGE-WAIT 의 이유, error 는 오류 이유다. missing 은 봇 영수증도 리뷰 체크 성공도 없어 멈췄다는 뜻이다. AUTO-MERGE-NO-REVIEW 를 낸다
async function judgeTarget(
  ctx: Context,
  pr: OwnPr,
  names: string[] | undefined,
  stale: Set<number>,
  state: AutoMergeState,
  items: BoardItem[],
  limits: HookUpdateLimits,
  holds: VerificationHolds,
  unread: UnreadHolds,
  seen: Map<number, number>,
): Promise<{ wait: string; missing?: boolean; local?: boolean } | { error: string } | { migrations: Migration[]; basis: string }> {
  // 루프의 읽기 함수가 만든 실패 문구. checkReadiness 가 돌려주는 이유는 비공개 낱말을 가린 글이라, 이전 오류와 견줄 때는 이 원문을 쓴다. 내보내는 글은 errors.ts 의 reporter 가 가린다
  let failure: string | null = null
  const failed = (error: string): { ok: false; error: string } => {
    failure = error
    return { ok: false, error }
  }
  const checks: Fact<Facts["checks"]> = stale.has(pr.number)
    ? { ok: false, error: "CI 규칙을 읽지 못했다", wait: "CI 규칙을 읽지 못했다" }
    : names === undefined
      ? { ok: false, error: "CI 없음", wait: "CI 없음" }
      : { ok: true, value: currentChecks(pr.rollup, pr.head) }
  const threads = async (): Promise<Fact<string>> => {
    const unread = `#${pr.number} 의 미해결 스레드를 읽지 못했다`
    const command = process.env.THREADS_CMD || defaultThreadsCmd(LOOP_DIR)
    let got: Got<string>
    try {
      got = await github().pulls.unresolvedThreads({ host: pr.host, slug: pr.slug }, { number: pr.number, branch: pr.branch }, command, { cwd: ctx.repo, timeoutMs: THREADS_TIMEOUT_MS })
    } catch (e) {
      if (!(e instanceof GhRateLimit)) throw e
      return failed(`${unread}: ${oneLine(e)}`)
    }
    const done = got.ok ? { code: 0, stdout: got.value, stderr: "", timedOut: false } : { ...got.failure, timedOut: got.failure.kind === "timeout" }
    recordGhNetworkResult(done, pr.host)
    const count = done.stdout.trim()
    if (done.code !== 0 || !/^\d+$/.test(count)) return failed(`${unread}(종료 코드 ${done.code}): ${oneLine((done.stderr || done.stdout).trim())}`)
    seen.set(pr.number, Number(count))
    return { ok: true, value: String(Number(count)) }
  }
  // 리뷰 체크와 마이그레이션 파일을 캐시 없이 한 번의 조회로 읽는다. 읽은 HEAD 를 값에 붙여 틱의 HEAD 와 다르면 기다린다(REQ6)
  let view: { ok: true; data: Record<string, unknown> } | { ok: false; error: string } | undefined
  const viewed = () => {
    if (view === undefined) {
      const got = jsonResult<unknown>(github().pulls.viewJson(String(pr.number), "statusCheckRollup,files,headRefOid", { cwd: ctx.repo, cache: false }))
      view = got.ok ? { ok: true, data: isObject(got.data) ? got.data : {} } : { ok: false, error: `#${pr.number} 의 리뷰와 파일을 읽지 못했다: ${oneLine(got.error)}` }
    }
    return view
  }
  const reviewRollup = (): Fact<unknown> => {
    const got = viewed()
    return got.ok ? { ok: true, value: got.data.statusCheckRollup, head: viewedHead(got.data) } : failed(got.error)
  }
  const target = prTarget(ctx.repo, pr)
  // 머지 큐가 독립 검증이나 로컬 변경 때문에 뺀 HEAD 는 다시 건다. 아직 막으면 그 조건이 attempted 보다 먼저 걸린다
  const tried = state.tried[`${pr.number}@${pr.head}`]
  const attempted = tried !== undefined && !releasedForRetry(holds, pr.number, pr.head, Date.parse(tried), Date.now())
  const readiness = await checkReadiness(
    target,
    {
      scope: "light",
      auto: { attempted, updateLimited: updateLimited(limits, pr.number, pr.head), unread: reviewableHeads(ctx.repo, unread, pr) },
      stopAtFirst: true,
      skip: ["migration"],
    },
    {
      known: { checks, boardItems: { ok: true, value: items }, threads, reviewRollup },
      required: names ?? [],
      allowNoChecks: ctx.allowNoChecks,
    },
  )
  for (const note of readiness.notes) {
    if (note.startsWith("REVIEW-CAP-EXCEEDED ")) log(note)
  }
  // 앞 조건에서 멈춰 로컬을 읽지 않은 틱은 알린 기록을 그대로 둔다
  const local = readiness.snapshot.facts.localWork
  if (local?.ok && local.value === null) delete state.localWork[String(pr.number)]
  const first = readiness.reasons[0]
  if (first) {
    if (first.wait === undefined) return { error: failure ?? first.text }
    if (first.code === "local-work") return { wait: first.wait, local: true }
    return first.code === "review-missing" ? { wait: first.wait, missing: true } : { wait: first.wait }
  }
  const dirs = watchedDirs(ctx.autoMerge.dirs, ctx.autoMerge.watch)
  const basis = readiness.basis ?? "queue.auto_review 없음"
  if (!view?.ok) return { migrations: addedMigrations(undefined, dirs), basis }
  const completed = completePullFiles(
    ctx.repo,
    {
      number: pr.number,
      files: view.data.files,
      baseRefName: pr.base,
      headRefOid: pr.head,
      headRefName: pr.branch,
    },
    { current: { slug: pr.slug, host: pr.host } },
  )
  if (!completed.ok) return { error: completed.error }
  return { migrations: addedMigrations(completed.files, dirs), basis }
}

// base 마다의 마이그레이션과 같은 base 의 열린 PR 의 번호, 예약, 브랜치마다의 열린 PR 번호(머리 주석의 「자동 머지」 4).
// 예약과 openByBranch 는 base 에 묶이지 않아 모든 base 에 같은 값을 쓴다
export function migrationContext(
  ctx: Pick<Context, "repo" | "autoMerge">,
  bases: string[],
):
  | {
      ok: true
      baseFiles: Map<string, Migration[]>
      others: Map<string, OpenMigrations[]>
      reserved: ReservedMigrations[]
      openByBranch: Map<string, Migration[]>
    }
  | { ok: false; error: string } {
  const dirs = watchedDirs(ctx.autoMerge.dirs, ctx.autoMerge.watch)
  const reserved: ReservedMigrations[] = []
  let read: ReturnType<typeof readReservations>
  try {
    read = readReservations(ctx.repo)
  } catch (e) {
    return { ok: false, error: `마이그레이션 예약을 읽지 못했다: ${oneLine(e)}` }
  }
  // 형식이 틀린 예약을 버린 채 보면 그 번호보다 높은 PR 을 건다
  if (read.skipped > 0) return { ok: false, error: `마이그레이션 예약 ${read.skipped} 개의 형식이 틀렸다. ${orchWord()} queue reserve prune 으로 뺀다` }
  for (const r of read.list) {
    const migration: Migration = { module: r.module, version: r.version, label: r.label, path: r.path }
    const entry = reserved.find((item) => item.branch === r.branch)
    if (entry) entry.migrations.push(migration)
    else reserved.push({ branch: r.branch, migrations: [migration] })
  }
  const baseFiles = new Map<string, Migration[]>()
  for (const base of bases) {
    const fetched = retryRefLock(() => git(ctx.repo, ["fetch", "--quiet", "origin", baseRefspec(base)]))
    if (fetched.code !== 0) return { ok: false, error: `origin ${base} 를 받지 못했다(종료 코드 ${fetched.code}): ${oneLine(fetched.stderr.trim())}` }
    const paths: string[] = []
    for (const dir of new Set(Object.values(dirs).flat())) {
      const listed = git(ctx.repo, ["ls-tree", "-r", "--name-only", `refs/remotes/origin/${base}`, "--", dir])
      if (listed.code !== 0) return { ok: false, error: `origin/${base} 의 ${dir} 를 읽지 못했다(종료 코드 ${listed.code}): ${oneLine(listed.stderr.trim())}` }
      paths.push(...lines(listed.stdout).map(unquoteGit))
    }
    baseFiles.set(base, migrationsOf(paths, dirs))
  }
  const got = jsonResult<unknown>(
    github().pulls.list(
      { state: "open", limit: MIGRATION_PR_LIMIT, fields: "number,headRefName,baseRefName,files" },
      {
        cwd: ctx.repo,
      },
    ),
  )
  if (!got.ok) return { ok: false, error: oneLine(got.error) }
  if (!Array.isArray(got.data)) return { ok: false, error: "열린 PR 의 파일 목록이 목록이 아니다" }
  // 잘린 목록에서 빠진 PR 의 번호를 놓친 채 걸지 않는다
  if (got.data.length >= MIGRATION_PR_LIMIT) return { ok: false, error: `열린 PR 이 ${MIGRATION_PR_LIMIT} 개 이상이라 마이그레이션 목록이 잘렸을 수 있다` }
  const others = new Map<string, OpenMigrations[]>()
  const openByBranch = new Map<string, Migration[]>()
  const slug = { current: null as { slug: string; host: string } | null }
  for (const row of got.data) {
    if (!isObject(row) || !Number.isInteger(row.number) || typeof row.baseRefName !== "string") continue
    const read = completePullFiles(ctx.repo, row, slug)
    if (!read.ok) return read
    const migrations = addedMigrations(read.files, dirs)
    others.set(row.baseRefName, [...(others.get(row.baseRefName) ?? []), { pr: row.number as number, migrations }])
    if (typeof row.headRefName === "string") openByBranch.set(row.headRefName, [...(openByBranch.get(row.headRefName) ?? []), ...migrations])
  }
  return { ok: true, baseFiles, others, reserved, openByBranch }
}

// 자동 머지(머리 주석의 「자동 머지」). 결과는 errors.auto-merge 에 둘 이유다. 기록은 단계가 끝나거나 예외로 끝날 때 쓴다
async function autoMerge(
  ctx: StepContext,
  mine: OwnPr[],
  names: Map<number, string[]> | undefined,
  stale: Set<number>,
  runs: TickRun[],
  gaps: ReadonlyMap<string, string>,
  seen: Map<number, number>,
): Promise<string | null> {
  const file = autoMergeFile(ctx.repo)
  const state = readAutoMerge(file)
  const errors = new Set<string>()
  // 단계가 예외로 끝났으면 쓰기 실패보다 그 예외를 던진다. 예외가 없으면 쓰기 실패를 오류 이유로 낸다
  let failed = true
  try {
    await autoMergeStep(ctx, mine, names, stale, runs, gaps, state, errors, seen)
    failed = false
  } finally {
    try {
      saveText(file, `${JSON.stringify(state, null, 1)}\n`)
    } catch (e) {
      log(`orch-loop: state/auto-merge.json 을 쓰지 못했다: ${oneLine(e)}`)
      if (!failed) errors.add(`auto-merge.json 을 쓰지 못했다: ${oneLine(e)}`)
    }
  }
  // 몫을 남기려고 쉰 것은 고장이 아니다. 다른 실패와 함께 알리면 쉬는 시각이 바뀔 때마다 같은 실패를 다시 알린다
  const broken = [...errors].filter((why) => !reservedOnly(why))
  if (broken.length === 0) return errors.size > 0 ? [...errors].join("; ") : null
  for (const why of errors) if (reservedOnly(why)) log(`AUTO-MERGE-WAIT ${why}`)
  return broken.join("; ")
}

// Run 에 Orca 메시지로 쓰고 같은 줄을 로그에 쓴다. 쓰지 못하면 false 다. 기록을 남기지 않아 다음 틱이 다시 쓴다
function notifyAutoMerge(ctx: Context, kind: string, pr: number | null, text: string, run: string): boolean {
  log(`${kind} ${pr === null ? "" : `#${pr} `}${text}`)
  try {
    sendNotice(kind, pr, text, run)
    return true
  } catch (e) {
    log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(e)}`)
    return false
  }
}

// 묶음에 든 HEAD 거나 묶음 기록을 읽지 못했으면 참이다. 까닭은 로그나 오류 이유로 남긴다
function batched(ctx: Context, pr: OwnPr, errors: Set<string>): boolean {
  const hold = batchHold(ctx.repo, pr)
  if (hold?.unread) errors.add(hold.reason)
  else if (hold) log(`AUTO-MERGE-WAIT #${pr.number} ${hold.reason}`)
  return hold !== null
}

// 준비된 PR 을 도는 큐에 넘긴다(머리 주석의 「넘김」)
async function joinRunning(ctx: Context, state: AutoMergeState, queue: QueueRecord, ready: Candidate[], errors: Set<string>): Promise<void> {
  for (const c of ready) if (c.migrations.length > 0) log(`AUTO-MERGE-WAIT #${c.pr.number} 마이그레이션을 더해 도는 큐에 넘기지 않는다`)
  const plain = ready
    .filter((c) => c.migrations.length === 0)
    .sort((a, b) => (state.ready[String(a.pr.number)]?.at ?? "").localeCompare(state.ready[String(b.pr.number)]?.at ?? "") || a.pr.number - b.pr.number)
  if (plain.length === 0) return
  // 판정하는 사이 큐가 끝났으면 넘기지 않는다. 다음 틱이 새 큐로 건다
  const again = processes()
  if (!again) {
    errors.add("프로세스 목록을 읽지 못했다")
    return
  }
  if (!again.some((p) => p.pid === queue.pid && p.command.includes("merge-with-finish."))) return
  for (const c of plain) {
    if (batched(ctx, c.pr, errors) || candidateHold(c.pr.number, c.pr.head, c.pr)) continue
    const n = c.pr.number
    const args = ["--repo", ctx.repo, "--run", queue.run, "--join", String(queue.pid), "--join-head", c.pr.head, String(n)]
    const { log: joinLog, fd } = openQueueLog(ctx.repo, `-join-${n}`)
    let launched: Awaited<ReturnType<typeof launchDetached>>
    try {
      launched = launchProtectedQueue([c.pr], args, fd) ?? (await launchDetached(scriptCommand(process.env.MERGE_WITH_FINISH || scriptPath("merge-with-finish"), args), ctx.repo, fd))
    } finally {
      closeSync(fd)
    }
    if (!launched.ok) {
      errors.add(`merge-with-finish 를 띄우지 못했다: ${oneLine(launched.error)}`)
      return
    }
    const at = iso()
    state.joins.push({ pid: launched.pid, log: joinLog, run: queue.run, pr: n, head: c.pr.head, at })
    state.tried[`${n}@${c.pr.head}`] = at
    log(`AUTO-MERGE-BASIS #${n} HEAD ${c.pr.head.slice(0, 8)} ${c.basis}`)
    notifyAutoMerge(ctx, "AUTO-MERGE", null, `#${n} run=${queue.run} log=${joinLog} join=${queue.pid}`, queue.run)
  }
}

async function autoMergeStep(
  ctx: StepContext,
  mine: OwnPr[],
  names: Map<number, string[]> | undefined,
  stale: Set<number>,
  runs: TickRun[],
  gaps: ReadonlyMap<string, string>,
  state: AutoMergeState,
  errors: Set<string>,
  seen: Map<number, number>,
): Promise<void> {
  // 1. 지난 항목
  pruneAutoMerge(state, new Set(mine.map((pr) => String(pr.number))))

  // 2. 앞선 큐와 도는 큐
  const listed = processes()
  if (!listed) {
    errors.add("프로세스 목록을 읽지 못했다")
    return
  }
  endJoins(ctx, state, listed)
  // 루프가 건 큐가 아직 돌면 새로 준비된 PR 을 그 큐에 넘긴다(머리 주석의 「넘김」)
  let joining: QueueRecord | null = null
  if (state.queue) {
    const queue = state.queue
    if (queue.announced === false) {
      if (!notifyAutoMerge(ctx, "AUTO-MERGE", null, `${queue.prs.map((n) => `#${n}`).join(" ")} run=${queue.run} log=${queue.log}`, queue.run)) return
      queue.announced = true
    }
    if (listed.some((p) => p.pid === queue.pid && p.command.includes("merge-with-finish."))) {
      logHeld(ctx.repo, listed)
      joining = queue
    } else {
      if (!notifyAutoMerge(ctx, "AUTO-MERGE-END", null, `${queueEndLine(queue.log)} log=${queue.log}`, queue.run)) return
      forgetUndecided(state, queue)
      state.queue = null
    }
  }
  if (!joining && queueRunning(ctx.repo, listed)) {
    logHeld(ctx.repo, listed)
    return
  }

  // 3. 대상과 판정. 같은 브랜치는 앞 Run 의 지시서가 정한다
  const { targets } = specTargets(ctx.repo, runs)
  // 보드는 틱에 한 번 읽는다. 읽지 못하면 연결된 이슈를 확인할 수 없어 이 틱은 걸지 않는다
  const board = readReadinessBoard(ctx.repo)
  if (!board.ok) {
    errors.add(board.error)
    return
  }
  const clouds = cloudRecords(ctx.repo).filter((row) => row.codex && row.state !== "ended")
  const ready: Candidate[] = []
  // 머지 큐가 base 합치기 요청 한도로 보류한 HEAD(lib/queue/hook-update-limit.ts). 루프는 읽기만 한다
  const limits = readHookUpdateLimits(ctx.repo)
  const holds = readVerificationHolds(ctx.repo)
  const unread = readUnreadHolds(ctx.repo)
  for (const pr of mine) {
    if (clouds.some((row) => blocksCodexPr(row, pr.branch, pr.number))) continue
    const target = targets.get(pr.branch)
    if (!target) continue
    if (ctx.skipPeerPr(pr.number, pr.branch)) continue
    // 넘길 수 있는 PR 만 판정한다. 큐의 Run 이 아니거나 큐에 들었거나 이미 넘긴 PR 은 큐가 끝난 뒤에 본다
    if (joining && (target.run !== joining.run || joining.prs.includes(pr.number) || state.joins.some((j) => j.pr === pr.number))) continue
    const gap = gaps.get(pr.branch)
    if (gap !== undefined) {
      log(`AUTO-MERGE-WAIT #${pr.number} ${gap}`)
      continue
    }
    if (batched(ctx, pr, errors)) continue
    const judged = await judgeTarget(ctx, pr, names?.get(pr.number), stale, state, board.value, limits, holds, unread, seen)
    if ("error" in judged) {
      errors.add(judged.error)
      if (ghTickOffline()) return
      continue
    }
    if ("wait" in judged) {
      log(`AUTO-MERGE-WAIT #${pr.number} ${judged.wait}`)
      const key = `${pr.number}@${pr.head}`
      if (judged.local && !Object.hasOwn(state.localWork, String(pr.number))) {
        const text = `${judged.wait}. 변경이 없어지면 다음 틱이 다시 건다`
        if (notifyAutoMerge(ctx, "AUTO-MERGE-LOCAL-WORK", pr.number, text, target.run)) state.localWork[String(pr.number)] = iso()
      }
      if (judged.missing && !Object.hasOwn(state.unreviewed, key)) {
        const text = `${judged.wait}. 봇 영수증이나 리뷰 체크가 이 HEAD 에 생기면 다음 틱이 건다`
        if (notifyAutoMerge(ctx, "AUTO-MERGE-NO-REVIEW", pr.number, text, target.run)) state.unreviewed[key] = iso()
      }
      continue
    }
    const protection = candidateHold(pr.number, pr.head, pr)
    if (protection) {
      protectedRuntime()?.report(protection)
      continue
    }
    const key = String(pr.number)
    if (state.ready[key]?.head !== pr.head) state.ready[key] = { head: pr.head, at: iso() }
    ready.push({ pr, run: target.run, migrations: judged.migrations, basis: judged.basis })
  }

  if (joining) {
    await joinRunning(ctx, state, joining, ready, errors)
    return
  }

  // 4. 마이그레이션 겹침
  const judgements = new Map<number, MigrationJudgement>()
  let candidates = ready
  const migrating = ready.filter((c) => c.migrations.length > 0)
  if (migrating.length > 0) {
    const read = migrationContext(ctx, [...new Set(migrating.map((c) => c.pr.base))])
    if (!read.ok) {
      errors.add(read.error)
      candidates = ready.filter((c) => c.migrations.length === 0)
    } else {
      for (const c of migrating) {
        const reserved = reservedFor(c.pr.branch, read.reserved, read.openByBranch)
        const base = read.baseFiles.get(c.pr.base) ?? []
        const vacated = ctx.autoMerge.outOfOrder && needsVacated(c.migrations, base) ? readVacatedPaths(prTarget(ctx.repo, c.pr)) : []
        if (vacated === null) {
          errors.add(`#${c.pr.number} ${VACATED_UNREAD}`)
          candidates = candidates.filter((other) => other !== c)
          continue
        }
        judgements.set(c.pr.number, judgeMigrations(c.pr.number, c.migrations, base, read.others.get(c.pr.base) ?? [], reserved, ctx.autoMerge.outOfOrder, vacated))
      }
    }
  }
  const clean: Candidate[] = []
  for (const c of candidates) {
    const clashes = judgements.get(c.pr.number)?.clashes ?? []
    if (clashes.length === 0) {
      clean.push(c)
      continue
    }
    const reason = clashes.map((clash) => `${clash.module} ${clash.label}: ${clash.reason}`).join("; ")
    const key = `${c.pr.number}@${c.pr.head}`
    if (state.clashes[key] === reason) log(`AUTO-MERGE-WAIT #${c.pr.number} 마이그레이션 겹침: ${reason}`)
    else if (notifyAutoMerge(ctx, "MIGRATION-CLASH", c.pr.number, reason, c.run)) state.clashes[key] = reason
  }

  // 걸 후보에 없는 더 낮은 번호의 PR 과 예약. 예약은 PR 이 없어 걸 후보에 들 수 없으므로 늘 기다린다
  const byNumber = new Map(clean.map((c) => [c.pr.number, c]))
  const waitsFor = (c: Candidate, set: Set<number>) => (judgements.get(c.pr.number)?.lower ?? []).filter((lower) => lower.pr === null || !set.has(lower.pr))
  let set = new Set(byNumber.keys())
  const first = new Set(set)
  for (const c of clean) {
    const key = String(c.pr.number)
    const blockers = waitsFor(c, first)
    if (blockers.length === 0) {
      delete state.blocked[key]
      continue
    }
    set.delete(c.pr.number)
    const before = state.blocked[key]
    const entry = before && before.head === c.pr.head ? before : { head: c.pr.head, since: iso(), fired: false }
    state.blocked[key] = entry
    const blocker = blockers[0]
    const holder = blocker.pr === null ? `${blocker.branch} 의 예약 ${blocker.label}` : `#${blocker.pr} ${blocker.label}`
    const waited = Date.now() - Date.parse(entry.since)
    if (!entry.fired && waited > ctx.autoMerge.blockedAfterSec * 1000) {
      const text =
        `${blocker.module} ${blocker.mine} 이 ${holder} 을 ${Math.floor(waited / 60_000)}분 기다린다. ` +
        `막는 쪽 worker 가 ${orchWord()} queue reserve --again 으로 번호를 다시 받는다. 막는 브랜치를 버렸으면 지운 뒤 ${orchWord()} queue reserve prune`
      if (notifyAutoMerge(ctx, "MIGRATION-BLOCKED", c.pr.number, text, c.run)) entry.fired = true
    } else {
      log(`AUTO-MERGE-WAIT #${c.pr.number} ${blocker.module} ${blocker.mine} 이 ${holder} 을 기다린다`)
    }
  }
  // 이번 틱의 걸 후보가 아닌 PR 의 막힘은 지운다. 준비에서 빠졌다 같은 HEAD 로 돌아온 PR 이 옛 since 로 바로 알리지 않게 한다
  for (const key of Object.keys(state.blocked)) if (!byNumber.has(Number(key))) delete state.blocked[key]

  // 머지 전 명령
  const commands = new Map<number, string | null>()
  for (const c of clean) {
    if (!set.has(c.pr.number)) continue
    const got = beforeCommand(
      c.migrations.map((m) => m.module),
      ctx.autoMerge.before,
    )
    if (got.ok) {
      commands.set(c.pr.number, got.command)
    } else {
      errors.add(`#${c.pr.number} 의 모듈 ${got.module} 에 migrations.before 규칙이 없다`)
      set.delete(c.pr.number)
    }
  }

  // 5. 순서. 첫 PR 의 Run 만 남기고, 빠진 PR 을 기다리는 PR 을 뺀다. 남는 집합이 바뀌지 않을 때까지 되풀이한다
  let planned: { order: number[]; chains: number[][] } = { order: [], chains: [] }
  let queueRun = ""
  for (;;) {
    if (set.size === 0) return
    planned = queueOrder(
      [...set].map((n) => ({ pr: n, readyAt: state.ready[String(n)]?.at ?? "", migrations: byNumber.get(n)?.migrations ?? [] })),
      ctx.autoMerge.outOfOrder,
    )
    queueRun = byNumber.get(planned.order[0])?.run ?? ""
    const kept = new Set(planned.order.filter((n) => byNumber.get(n)?.run === queueRun))
    const snapshot = new Set(kept)
    for (const n of snapshot) {
      const c = byNumber.get(n)
      if (c && waitsFor(c, snapshot).length > 0) kept.delete(n)
    }
    if (kept.size === set.size) break
    set = kept
  }
  const order = planned.order
  const chains = planned.chains.map((chain) => chain.filter((n) => set.has(n))).filter((chain) => chain.length >= 2)

  // 6. 띄우기. 판정하는 사이 코디네이터가 큐를 걸었을 수 있어 프로세스 목록을 다시 본다
  const again = processes()
  if (!again) {
    errors.add("프로세스 목록을 읽지 못했다")
    return
  }
  if (queueRunning(ctx.repo, again)) {
    logHeld(ctx.repo, again)
    return
  }
  // 판정하는 사이 묶음에 들었으면 순서와 사슬을 다시 정해야 하므로 이 틱에는 아무것도 걸지 않는다
  if (order.filter((n) => batched(ctx, byNumber.get(n)!.pr, errors)).length > 0) return
  const args = ["--repo", ctx.repo, "--run", queueRun, "--continue-on-hold"]
  // 판정한 HEAD 를 큐가 처음 확인한 HEAD 로 쓴다. 판정한 뒤 올라온 커밋을 큐가 읽은 것으로 치지 않는다
  for (const n of order) args.push("--read-head", `${n}:${byNumber.get(n)?.pr.head}`)
  for (const chain of chains) args.push("--chain", chain.join(","))
  for (const arg of sweepArgs(ctx.sweepArgs, queueRun) ?? []) args.push("--sweep-arg", arg)
  for (const n of order) {
    const command = commands.get(n)
    args.push(command ? `${n}:${command}` : String(n))
  }
  const { log: queueLog, fd } = openQueueLog(ctx.repo)
  let launched: Awaited<ReturnType<typeof launchDetached>>
  try {
    launched =
      launchProtectedQueue(
        order.map((n) => byNumber.get(n)!.pr),
        args,
        fd,
      ) ?? (await launchDetached(scriptCommand(process.env.MERGE_WITH_FINISH || scriptPath("merge-with-finish"), args), ctx.repo, fd))
  } finally {
    closeSync(fd)
  }
  if (!launched.ok) {
    errors.add(`merge-with-finish 를 띄우지 못했다: ${oneLine(launched.error)}`)
    return
  }
  const at = iso()
  state.queue = { pid: launched.pid, log: queueLog, run: queueRun, prs: order, at }
  for (const n of order) state.tried[`${n}@${byNumber.get(n)?.pr.head}`] = at
  for (const n of order) log(`AUTO-MERGE-BASIS #${n} HEAD ${byNumber.get(n)?.pr.head.slice(0, 8)} ${byNumber.get(n)?.basis}`)
  state.queue.announced = notifyAutoMerge(ctx, "AUTO-MERGE", null, `${order.map((n) => `#${n}`).join(" ")} run=${queueRun} log=${queueLog}`, queueRun)
}

export async function runAutoMerge(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { runs } = ctx
  const { prs, ciNames, ciStale, verificationGaps } = state
  const { report, errors } = reporter(ctx)
  const threads = new Map(state.threads)
  // 8. 자동 머지. queue.auto_merge 가 false 거나 열린 PR 을 읽지 못한 틱은 errors.auto-merge 를 그대로 둔다
  // 독립 검증 단계가 어느 PR 에 검증을 맡겼는지 확인하지 못한 틱도 같다. 이유는 그 단계가 errors.verification 으로 낸다
  if (prs.ok && ctx.autoMerge.enabled && verificationGaps === null) log("AUTO-MERGE-WAIT 독립 검증을 맡긴 PR 을 확인하지 못해 이번 틱은 건너뛴다")
  else if (prs.ok && ctx.autoMerge.enabled && verificationGaps) {
    try {
      report("auto-merge", await autoMerge(ctx, prs.mine, ciNames, ciStale, runs, verificationGaps, threads))
    } catch (e) {
      report("auto-merge", oneLine(e))
    }
  }
  return { errors, threads }
}
