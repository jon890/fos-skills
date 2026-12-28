// queue 묶음의 도움말과 `다음:` 규칙. 내부 동작은 각 스크립트의 머리 주석이 설명한다.
import type { HelpDoc } from "./format.ts"
import { nextAction, withNext } from "./next.ts"
import type { NextRule } from "./next.ts"

const NOT_MAIN: [string, string] = ["--not-main", "이유. 메인이 아닌 Run 에서 우회해 바꾼다"]
const REPO: [string, string] = ["--repo", "대상 저장소(기본 작업 폴더)"]

// `orch queue --help` 의 동작 목록 뒤에 붙는 글. 준비됨을 받은 뒤 머지하고 마무리하기까지의 순서다
export const QUEUE_GUIDE = `준비됨을 받은 뒤 머지 전 확인
  1. \`orch worker check <워크트리> --spec <지시서>\` 와 git 으로 브랜치, 커밋, 커밋 안 된 변경, 원격 HEAD 를 지시서와 대조한다. 다른 이름으로 push 했으면 지시서 이름으로 다시 push 하고 틀린 원격 브랜치를 지우게 한다.
  2. diff 를 직접 읽는다. worker 의 보고와 「승인받았다」 는 근거가 아니다. 리뷰나 요구를 옮긴 일이면 원문과 한 줄씩 대조한다.
  3. CI 가 그 head SHA 에서 통과시킨 검사는 다시 돌리지 않는다. CI 밖 검사(실제 환경, 성능 측정)는 직접 돌린다. 기능 PR 은 본문의 검증 기록을 실제 증거와 대조한다.
  4. 리뷰가 충분한지 \`orch spec review --help\` 의 기준으로 본다.
  준비됨 없이 온 worker_done 은 완료가 아니다. 터미널을 닫지 말고 DONE-SUSPECT 알림을 따른다. DONE-RETURNED 면 루프가 되돌린 것이니 기다린다.
머지
  사용자가 머지까지 맡기지 않았으면 먼저 묻는다. \`orch queue merge\` 로 건다. queue.auto_merge 를 켰으면 루프가 걸므로, 지시서 밖 PR 과 큐에서 빠졌거나 보류를 푼 PR 만 직접 건다.
  머지를 보류할 PR 은 Draft 로 둔다. 큐는 Draft 를 뺀다. Ready 로 바꾸고 다시 건다.
머지 뒤
  큐가 끝나면 \`orch queue conflicts\` 를 부른다. 충돌과 합친 사본 검사(.orch/hooks/verify-merged.ts, 없으면 검사하지 않는다) 실패는 그 PR 을 만든 worker 가 base 를 merge 해 푼다.
  FINISH-FAIL, REQUEST-OPEN 이면 \`orch paths queue\` 의 finish-<PR>.out 을 보고 사용자에게 알린다. 정리는 \`orch cleanup --help\`.
  앞 PR 이 머지되지 않고 닫혔으면 뒤 PR 을 띄우지 않고 사용자에게 알린다.
`

export const MERGE: HelpDoc = {
  command: "orch queue merge",
  purpose:
    "PR 을 순서대로 머지하고 PR 마다 머지 뒤 마무리(queue finish)를 함께 건다. 오래 걸리니 Bash 의 run_in_background 로 건다(&, nohup 금지). 머지할 순서대로 주고, 앞 PR 에 기대는 PR 은 --chain 으로 묶는다. 작은 PR 도 gh pr merge 대신 쓴다. 안 준 큐 옵션은 설정 queue 절에서 채운다. 빠진 PR 만 다시 걸어도 마무리는 겹쳐 돌지 않는다. PR 하나는 도는 큐가 먼저 머지할 수 있다(JOIN-MERGED). API-WAIT, JOIN-DECLINED, QUEUE-WAIT 는 기다리는 중이니 끄거나 다시 걸지 않는다.",
  args: "[옵션] PR[!|~][:머지 전 명령]...",
  options: [
    ["PR! PR~", "남은 일이 없다고 알 때만 !(마지막 PR), 뒤 작업이 남았으면 ~(중간 PR). 없으면 마무리가 판정한다"],
    ["--run", "worker 를 찾고 정리할 Run(기본 코디네이터 Run)"],
    ["--no-finish", "마무리 없이 머지만"],
    ["--board-item", "PR=ID. 판정과 상관없이 done 으로 바꿀 보드 항목"],
    ["--finish-config", "마무리와 큐 설정 파일"],
    ["--finish-arg", "마무리에 더 넘길 인자(--finish-arg=--x)"],
    ["--finish-log-dir", "마무리 출력 폴더(기본 <orch>/queue)"],
    ["--join, --join-head", "루프용. 도는 큐(pid)에 PR 과 HEAD SHA 를 넘긴다"],
    ["--batch", "PR 을 묶어 머지(`orch queue batch-check --help`)"],
    NOT_MAIN,
    ["(그 밖)", "`orch queue run` 의 모든 옵션"],
  ],
  exit: "0 모두 머지, 1 보류나 충돌, 큐를 걸지 못함, 2 사용법 오류, 3 머지 뒤 핸들러 실패, 4 다른 큐가 맡음(다시 걸지 않는다), 129, 130, 143 신호(queue run)",
}

export const RUN: HelpDoc = {
  command: "orch queue run",
  purpose:
    "마무리 없이 PR 을 순서대로 머지한다(보통은 `orch queue merge`). 조건에 못 미친 PR 은 빼고 다음으로 간다. 건 뒤 새 커밋이 올라온 PR 도 뺀다. 그 커밋을 읽고 다시 건다. GitHub API 한도에 걸리면 빼지 않고 API-WAIT 줄의 시각까지 기다린 뒤 그 PR 을 처음부터 다시 판정한다(before-merge 와 머지 전 명령도 다시 돈다). 3번 기다려도 거절되면 뺀다.",
  args: "[옵션] PR[:머지 전 명령]...",
  options: [
    ["--repo", "저장소 경로(기본 .)"],
    ["--method", "merge(기본), squash, rebase"],
    ["--required, --required-check", "필수 체크. 뒤의 것은 쉼표가 든 이름 하나. 기본은 저장소 규칙"],
    ["--allow-fail, --allow-fail-check", "실패를 허용할 비필수 체크. 코드와 무관한 실패이고 그 체크가 하던 일을 다른 방법으로 끝냈을 때만. 실패한 이유와 대신한 검증을 사용자에게 먼저 알린다"],
    ["--require-up-to-date", "base 를 합치고 CI 를 다시 기다린 뒤 머지"],
    ["--up-to-date-when", "always(기본), overlap, risky(위험 PR)"],
    ["--shared-paths, --shared-group, --unit-prefix, --unit-group", "overlap 의 겹침 규칙. `orch queue overlap --help`"],
    ["--chain", "101,102. 앞 PR 이 머지돼야 뒤 PR 을 머지"],
    ["--batch, --batch-resume", "묶어 머지, 꺼진 묶음 이어 가기"],
    ["--stop-on-hold, --continue-on-hold", "첫 보류에서 멈춤, 다음 PR 로(기본)"],
    ["--check-timeout, --missing-timeout, --review-timeout", "분. 기본 60, 5, 20"],
    ["--poll-min-sec, --poll-max-sec, --ci-expected-sec", "확인 간격 초. 기본 60, 300, 없음"],
    ["--review-cap-ack", "이유. 재리뷰 상한을 건너뜀. 사람이 판단했을 때만"],
    ["--declined-bot", "PR:지적ID:RunID:질문ID. 반영하지 않기로 한 지적. `orch queue gate --help`"],
    ["--allow-local", "PR:상태값:이유. 막힌 로컬 변경을 넘김. worker 는 못 씀. 보통은 그 worker 의 push 를 기다린다. 워크트리의 diff 나 worker 에게 버려도 된다고 확인했을 때만 쓴다"],
    ["--threads-cmd", "미해결 스레드 수를 내는 명령"],
    ["--last-of-task", "PR. task 의 마지막"],
    ["--read-head", "PR:SHA. 확인한 HEAD(루프용)"],
    ["--stop-on-overlap", "base 와 파일이 겹치면 멈춤"],
    ["--verify-merged-when", "overlap(기본), code, always. 합친 사본 검사"],
    ["--docs-glob, --update-docs-on-overlap", "검사를 건너뛸 문서 glob, 문서도 합침"],
    ["--copy-dir", "임시 사본 폴더"],
    ["--keep-branch, --no-sweep", "원격 브랜치를 남김, 정리 안 함"],
    ["--sweep-arg", "정리에 넘길 인자. 주면 queue.sweep_args 는 안 씀"],
    NOT_MAIN,
  ],
  exit: `0 모두 머지, 1 보류나 충돌, 2 사용법 오류, 3 머지 뒤 핸들러 실패, 4 다른 큐가 맡음(QUEUE-DUP), 130, 143 신호
  도는 큐에 넘긴 PR: 그 큐가 머지하면 0(핸들러 실패는 3), 멈추면 1, 받지 않으면 제 큐의 결과
  queue merge: 큐를 걸지 못하면 1, SIGHUP 은 129. 출력이 닫혀도 끝까지 돈다. 머지 뒤 마무리 실패는 들지 않으니 finish-<PR>.out 의 끝 줄로 본다
  | tail 로 이으면 셸이 뒤 명령의 코드를 낸다`,
}

export const FINISH: HelpDoc = {
  command: "orch queue finish",
  purpose: "머지를 기다려 PR 하나의 마무리(worker 정리, 배포 확인, 마지막 PR 판정, 업무 완료, 보드)를 한다. 끝 줄이 FINISH-DONE, FINISH-FAIL 이다.",
  args: "PR [--complete | --intermediate] [옵션]",
  options: [
    ["--complete, --intermediate", "마지막 PR, 중간 PR 로 본다"],
    REPO,
    ["--config", "옵션 값 JSON 의 finish 절(기본 <orch>/config.json)"],
    ["--run", "worker 를 찾을 Run"],
    ["--board-id, --board", "done 으로 바꿀 항목, 보드 파일"],
    ["--specs-dir", "마지막 PR 이면 이 브랜치의 지시서를 휴지통으로"],
    ["--deploy-workflow, --deploy-branch", "함께 준다. 배포 성공을 기다림"],
    ["--task-pattern, --spec-task-pattern", "업무 번호 정규식(PR 제목, 지시서)"],
    ["--merge-timeout, --deploy-timeout", "분. 기본 180, 120"],
    ["--poll-interval", "초(기본 60)"],
    ["--worker-done-timeout", "worker 종료 대기 분(기본 10). 0 은 알리기만"],
    ["--base-branch, --sweep-arg", "정리에 넘길 값"],
    ["--gh-host, --pid-file", "GH_HOST, 중복 실행 방지 파일"],
    NOT_MAIN,
  ],
  exit: "0 FINISH-DONE 이나 이미 돎, 1 FINISH-FAIL, 2 사용법이나 설정 오류",
}

export const GATE: HelpDoc = {
  command: "orch queue gate",
  purpose: `머지 큐의 머지 전 조건(CI, 스레드, 충돌, 리뷰, 설정한 검사)을 머지 없이 확인한다. CI 를 직접 기다릴 때도 --wait 로 부른다.
봇 지적을 반영하지 않을지는 지적마다 사용자가 정한다.
  worker: orch worker ask --decision 의 첫 줄을 \`결정: <PR 주소> 봇 지적 <지적ID> 처리\`, 선택지 하나를 \`- 반영하지 않음: <남는 영향>\` 으로 쓴다. 지적ID 는 스레드나 첫 댓글의 GitHub 노드 ID 다. 그렇게 정해지면 스레드에 이유를 회신하고 해결한다.
  코디네이터: 그 질문에 \`반영하지 않음\` 만 답하고, gate 와 merge 에 같은 --declined-bot 을 준다.`,
  args: "PR [--wait] [옵션]",
  options: [
    ["--wait", "체크와 봇 리뷰를 기다림"],
    ["--max-wait", "한 실행의 대기 한도 초(기본 540)"],
    ["--review-timeout", "봇 리뷰 대기 분(기본 20, 0 은 안 기다림)"],
    ["--no-review-request", "리뷰 요청 댓글을 달지 않음"],
    REPO,
    ["--required, --required-check, --allow-fail, --allow-fail-check, --threads-cmd", "`orch queue run` 과 같음"],
    ["--declined-bot", "PR:지적ID:RunID:질문ID. RunID 는 질문이 온 Run, 질문ID 는 그 메시지 id"],
    ["--review-cap-ack", "이유. 재리뷰 상한 판정을 건너뜀. 사람이 판단했을 때만"],
    ["--allow-local", "PR:상태값:이유. 막힌 로컬 변경을 넘김. worker 는 못 씀. `orch queue run --help`"],
  ],
  exit: "0 GATE-OK 나 이미 머지, 1 GATE-FAIL(이유를 고친 뒤 다시 검사), 2 사용법 오류, 3 GATE-PENDING(같은 명령을 다시)",
}

export const BATCH_CHECK: HelpDoc = {
  command: "orch queue batch-check",
  purpose: `여러 PR 을 한 번의 CI 로 묶어 머지할 수 있는지 미리 본다. 읽기만 한다. queue.batch 를 켠 저장소에서만 쓴다.
넘긴 순서대로 네 개까지 첫 묶음으로 고르고 PR 마다 결과와 이유를 한 줄씩 낸다.
  BATCH-OK 첫 묶음, BATCH-NEXT 앞 묶음이 끝난 뒤, BATCH-ALONE 하나뿐이라 묶지 않음, BATCH-REJECT 묶을 수 없음, BATCH-OFF 저장소가 묶기를 막음
도중에 꺼진 묶음은 상주 루프가 BATCH-LOST 로 알린다. \`orch queue merge --batch-resume <묶음 id>\` 로 이어 간다. PR 은 주지 않는다.
머지는 주 checkout 에서 \`orch queue merge --batch <PR>...\` 로 한다. 같은 규칙으로 고른 PR 을 임시 브랜치에 합쳐 묶음 PR 하나를 열고, 그 CI 가 통과하면 함께 머지한다. 도중에 바뀐 PR 은 이유를 알리고 뺀다. 묶음 PR 을 직접 머지하거나 닫지 않는다
CI 가 실패하면 실패한 잡을 한 번 다시 돌리고, 또 실패하면 묶음을 반씩 나눠 검사해 원인 PR 만 빼고 나머지를 머지한다. 묶음을 전부 다시 맡기지 말고 STOP 줄로 빠진 PR 만 이유를 해결해 다시 건다. 기본 브랜치가 깨진 것 같거나 묶음 PR 의 체크를 읽지 못하면 더 나누지 않고 남은 PR 을 모두 뺀다`,
  args: "PR... [--repo DIR]",
  options: [REPO],
  exit: "0 모두 묶을 수 있음, 1 묶지 못하는 PR 이나 저장소, 2 사용법이나 설정 오류(꺼짐 포함), 3 GitHub 연결 실패나 API 한도(다시 실행)",
}

export const REVIEW_REQUEST: HelpDoc = {
  command: "orch queue review-request",
  purpose: "믿는 봇의 리뷰를 지금 HEAD 에 다시 요청한다. 상한(queue.auto_review.max_rounds)이면 요청하지 않는다.",
  args: "PR [--repo DIR]",
  options: [REPO],
  exit: "0 요청했거나 필요 없음, 1 조회 실패나 상한에서 사람 판단 필요, 2 사용법, 설정 오류, 믿는 봇 없음",
}

export const STOP: HelpDoc = {
  command: "orch queue stop",
  purpose: "멈춘 머지 큐에 SIGTERM 을 보낸다. 잠금을 쥔 프로세스가 이 저장소의 큐일 때만 보낸다. 메인 Run 만 부른다.",
  args: "[--pid PID] [--wait SEC] [--repo DIR] [--not-main 이유]",
  options: [["--pid", "QUEUE-STUCK 이 알린 pid. 다르면 거절"], ["--wait", "끝나기를 기다리는 초(기본 30)"], REPO, NOT_MAIN],
  exit: "0 멈췄거나 끌 큐 없음, 1 거절, 2 사용법 오류, 3 아직 안 끝남",
}

export const CONFLICTS: HelpDoc = {
  command: "orch queue conflicts",
  purpose: "열린 내 PR 중 base 와 충돌하는 것을 찾아 그 PR 의 worker 에게 한 번 알린다. 머지 큐가 끝난 뒤 부른다.",
  args: "[--repo DIR] [--base BRANCH] [--run RUN] [--state FILE] [--dry-run] [--not-main 이유]",
  options: [
    REPO,
    ["--base", "기준 브랜치(기본 origin/HEAD, main)"],
    ["--run", "worker 를 찾을 Run(기본 코디네이터 Run)"],
    ["--state", "알린 기록 파일(기본 notify-conflicts.json 상태 파일)"],
    ["--dry-run", "알리지 않고 할 일만 낸다"],
    NOT_MAIN,
  ],
  exit: "0 충돌 없음, 1 충돌 있음(알림 성공 여부 무관), 2 사용법이나 조회 실패",
}

export const OVERLAP: HelpDoc = {
  command: "orch queue overlap",
  purpose: "base 를 합치기 전에 머지해도 되는지 바뀐 단위의 겹침으로 판정한다.",
  args: "--base REF --head REF [옵션]",
  options: [
    ["--base, --head", "비교할 ref(필수)"],
    ["--shared-paths", "어느 쪽이든 바뀌면 겹침인 정규식"],
    ["--shared-group", "이름=정규식. 양쪽이 바꿔야 겹침. 여러 번"],
    ["--unit-prefix", "그 아래 첫 폴더가 단위(기본 modules/)"],
    ["--unit-group", "a,b. 한 단위로 셈. 여러 번"],
    ["--docs-glob", "세지 않을 문서 glob"],
    ["--repo", "저장소(기본 .)"],
  ],
  exit: "0 바로 머지, 1 갱신 필요, 2 판정 못 함",
}

export const RESERVE: HelpDoc = {
  command: "orch queue reserve",
  purpose:
    "마이그레이션이나 ADR 의 다음 번호를 예약한다. 지시서에 orch-reserved 경로가 있으면 그것을 쓴다. 파일은 RESERVED 줄의 경로로 만들고 그 줄이 없으면 만들지 않는다. 줄 끝 reused, same 은 같은 번호다. renewed, new <옛 번호> 면 기존 파일과 번호를 인용한 곳을 고친다.",
  args: "--module M --name TEXT [옵션]",
  options: [
    ["--module", "migrations.dirs(java 는 watch, adr 은 adr.dirs)의 이름"],
    ["--name", "영문 설명. java 는 폴더의 파일명 형식(snake_case, PascalCase)"],
    ["--kind", "sql(기본), java, adr"],
    ["--date", "YYYY-MM-DD. 날짜 꼴 ADR 만. 같은 날의 같은 설명은 거부"],
    ["--dir", "java 의 watch 폴더가 여럿일 때 고름"],
    ["--branch", "예약 브랜치(기본 현재 브랜치)"],
    ["--base", "기준 브랜치(기본 origin/HEAD, main)"],
    ["--again", "[옛 번호]. 이 예약을 다시 정함. 같은 모듈 예약이 여럿이면 옛 번호를, 번호도 같으면 옛 설명이나 경로를 준다"],
    ["--rename", "--again 과 함께. 옛 파일 이름도 바꿈"],
    REPO,
    NOT_MAIN,
  ],
  exit: "0 예약함, 1 조회 실패, 2 사용법이나 설정 오류, 4 잠금 실패, 5 RENAME-PARTIAL. 1 이나 4 면 한 번 다시 부르고, 또 실패하거나 2 면 출력과 함께 ask 한다. 5 면 커밋 전에 출력에 나온 SQL 설정 파일을 옮긴다",
}

export const RESERVE_PRUNE: HelpDoc = {
  command: "orch queue reserve prune",
  purpose: "번호를 받지 않고 끝났거나 사라진 브랜치의 예약과 형식이 틀린 예약을 정리한다.",
  args: "[--repo DIR] [--not-main 이유]",
  options: [REPO, NOT_MAIN],
  exit: "0 PRUNE-DONE, 1 LOOKUP-FAIL, 2 사용법 오류, 4 잠금 실패",
}

// 묶지 않은 PR 에 할 일. 묶음은 Draft 도 받지만 혼자 머지하는 큐는 Draft 를 거절한다. 큐가 Ready 로 바꾸지는 않는다
const mergeAlone = (m: RegExpExecArray): string => `Draft 면 Ready 로 바꾼 뒤 \`orch queue merge ${m[1]}\` 로 혼자 머지한다`

// CI 때문에 묶음에서 빠진 PR 에 할 일. 실패 로그는 이유에 적힌 번호(core/batch-split.ts)의 PR 에 있다. Draft 인 채로는 혼자 머지할 수 없다
const batchFailedNext = (m: RegExpExecArray): string =>
  `\`orch ci log ${m[2]}\` 로 원인을 보고 고친 뒤, Draft 면 Ready 로 바꿔 \`orch queue merge ${m[1]}\` 로 걸거나 다시 묶음으로 맡긴다(\`orch queue merge --batch <PR>...\`)`

// 이미 할 일을 말하는 줄은 빈 문자열에 맞춰 건너뛴다
const SAID = /Ready 로 바꾸|다시 (?:건|돌|실행|머지|부른|검사)|--required 로 준다|판단 필요|코디네이터 확인 필요|orch [a-z]|gh pr /

// core/merge-readiness.ts 의 local-work 조건이 내는 이유. PR 번호와 상태 값을 꺼낸다
export const LOCAL_WORK = /PR #(\d+) 의 로컬 워크트리에 .*?\(상태 ([0-9a-f]{12}),/

const localWorkNext = (m: RegExpExecArray): string =>
  `worker 가 커밋해 push 하거나 변경을 되돌린다. 머지에서 빼도 되는 변경이면 코디네이터가 확인하고 \`orch queue merge ${m[1]} --allow-local '${m[1]}:${m[2]}:<이유>'\` 로 넘긴다`

// 꺼진 묶음에 할 일. 알림의 할 일(notices.ts)도 쓴다
export const resumeBatch = (id: string): string => `\`orch queue merge --batch-resume ${id}\` 로 이어 간다`

// 머지 큐(`STOP`, `CONFLICT`, `SKIP`)와 래퍼의 출력. `QUEUE-HELD`, `QUEUE-CONFLICT`, `QUEUE-DONE` 은 읽는 코드가 줄 끝까지 맞추므로 붙이지 않는다
export const MERGE_NEXT: NextRule[] = [
  [/^QUEUE-DUP /, "다시 걸지 않는다. 진행 중인 큐가 끝까지 맡는다. 다른 PR 은 이 PR 을 빼고 다시 건다"],
  [/^QUEUE-CLAIM-FAIL/, "아무것도 걸지 않았다. 같은 명령을 다시 건다"],
  [/^QUEUE-CHECK-FAILED/, "`ps` 가 되는지 확인하고 같은 명령을 다시 건다"],
  [/^시작 준비 GitHub API 한도/, "아무것도 머지하지 않았다. 한도가 풀린 뒤 같은 명령을 다시 건다"],
  [/^STOP (\d+) 큐를 걸 때 HEAD 를 읽지 못했다/, (m) => `PR 의 커밋을 확인하고 \`orch queue merge ${m[1]}\` 로 다시 건다`],
  // 커밋 제목이 아래 규칙에 맞을 수 있어 먼저 본다. 할 일은 줄에 이미 있다
  [/^STOP \d+ [^.]*HEAD 가 바뀌었다 checked=.*새 커밋을 읽고/, ""],
  [/^STOP (\d+) GitHub API 한도로 /, (m) => `한도가 풀린 뒤 PR 상태를 \`gh pr view ${m[1]}\` 로 확인하고, 열려 있으면 그 PR 만 다시 건다`],
  [/^CONFLICT (\d+) /, (m) => `worker 가 base 를 합치게 하고(\`orch queue conflicts\`) 푼 뒤 \`orch queue merge ${m[1]}\``],
  [/^SKIP (\d+) 묶음의 앞 PR (\d+) /, (m) => `#${m[2]} 를 고친 뒤 원래 묶음에서 머지되지 않은 PR 을 모두 같은 순서로 주고 \`--chain\` 도 그 PR 들로 다시 주어 \`orch queue merge\` 를 건다`],
  [/^BATCH-REJECT \d+ 이미 묶음 (\S+) /, (m) => `그 묶음이 끝나기를 기다린다. 처리하던 큐가 꺼졌으면 ${resumeBatch(m[1])}`],
  [/^(?:BATCH-REJECT|BATCH-ALONE) (\d+) /, mergeAlone],
  [/^STOP (\d+) 묶음 \S+ 에서 뺐다: .*실패 로그는 orch ci log (\d+) 로 본다/, batchFailedNext],
  [/^STOP (\d+) 묶음 \S+ 에서 뺐다: (?:묶을 수 있는 PR 이 이것 하나라|#\d+.* 함께 검사한 묶음이|앞 묶음이 끝나지 못해)/, mergeAlone],
  [/^STOP \d+ .*(?:묶음 (\S+) 의 기록을 남긴다|검사하지 않았다\(묶음 (\S+)\))/, (m) => resumeBatch(m[1] ?? m[2])],
  [/^묶음 \S+ 은 다른 머지 큐\(pid \d+\)가 처리하고 있다/, "그 큐가 끝나기를 기다린다. 꺼지면 상주 루프가 BATCH-LOST 로 알린다"],
  [/^이미 끝난 묶음이다: /, "이어 갈 일이 없다. 남은 정리는 다음 머지 큐가 한다. 묶음에서 빠진 PR 은 이유를 해결하고 `orch queue merge <PR>` 로 건다"],
  [/^묶음 기록이 없다: /, "BATCH-LOST 알림이나 큐 로그의 BATCH-START 줄에서 id 를 확인한다. 정리까지 끝난 묶음의 기록은 지운다"],
  [/^STOP (\d+) .*?실패한 체크/, (m) => `\`orch ci log ${m[1]}\` 로 원인을 보고 고쳐 push 한 뒤 \`orch queue merge ${m[1]}\``],
  [/^STOP .*?미해결 리뷰 스레드/, "지적을 반영해 스레드를 해결한 뒤 그 PR 만 다시 건다"],
  [new RegExp(`^STOP .*?${LOCAL_WORK.source}`), localWorkNext],
  [/^STOP (\d+) state=/, "PR 상태를 `gh pr view` 로 확인한다. 닫혔으면 큐에서 뺀다"],
  [/^STOP .*HOOK-(?:REJECT|FAIL)/, "큐 로그의 before-merge 출력을 보고 고친 뒤 그 PR 만 다시 건다"],
  [/^STOP .*(?:머지 전 명령 실패|머지 실패|update-branch 실패|예상 못 한 오류)/, "큐 로그의 앞 줄에서 원인을 고친 뒤 그 PR 만 다시 건다"],
  // 이유가 독립 검증 하나일 때만 맞춘다. 다른 이유가 함께 걸리면(`; `) 그 안내가 남고, 검증의 명령은 GATE-HOLD 줄에 있다
  [/^STOP (\d+) (?!.*; ).*독립 검증/, (m) => `\`orch verification status ${m[1]}\` 로 할 일을 본다. 통과하면 상주 루프가 다시 건다. 루프가 없으면 \`orch queue merge ${m[1]}\``],
  [/^STOP \d+ (.*)$/, (m) => (SAID.test(m[1]) ? "" : "이유를 고친 뒤 그 PR 만 다시 건다")],
  [/^HOOK-FAIL after-queue base-stale/, "주 checkout 의 기준 브랜치를 origin 에 맞춘 뒤 hooks/after-queue.ts 의 일(배포 등)을 직접 돌린다"],
  [/^(?:HOOK-FAIL after-|AFTER-MERGED-FAILED)/, "머지는 됐다. 큐 로그의 핸들러 출력을 보고 실패한 일만 직접 다시 한다"],
  [/^경고: cleanup-sweep\.ts 가 실패했다/, "`orch cleanup sweep` 으로 대상을 보고 `--apply` 로 정리한다"],
]

// --stop-on-hold 는 첫 STOP 에서 멈춰 뒤 PR 을 처리하지 않는다
const REST = "`--stop-on-hold` 로 멈춰 뒤 PR 은 처리하지 않았다. 다시 걸 때 그 PR 들도 원래 순서와 `--chain` 을 지켜 함께 준다"

export function mergeNext(stopsOnHold: boolean): NextRule[] {
  if (!stopsOnHold) return MERGE_NEXT
  return MERGE_NEXT.map(([pattern, action]): NextRule => {
    if (!pattern.source.startsWith("^STOP")) return [pattern, action]
    return [
      pattern,
      (m) =>
        [(typeof action === "string" ? action : action(m)).replaceAll("그 PR 만", "그 PR 을").replace(/`orch queue merge (\d+)`/, "`orch queue merge $1 <남은 PR>`"), REST].filter(Boolean).join(". "),
    ]
  })
}

// gate 의 GATE-FAIL 아래 이유 줄
const GATE_RULES: NextRule[] = [
  [LOCAL_WORK, localWorkNext],
  [/충돌/, "기준 브랜치를 merge 해 충돌을 풀고 push 한 뒤 다시 검사한다"],
  [/미해결 리뷰 스레드/, "지적을 반영해 push 하고 스레드를 해결한 뒤 다시 검사한다"],
  [/실패한 체크/, "원인을 고쳐 push 한 뒤 다시 검사한다"],
  [/CI 체크가 하나도 없다/, "workflow 가 돌았는지 확인한다. CI 가 없는 저장소는 코디네이터가 queue.allow_no_checks 를 켠다"],
  [/체크가 아직 끝나지 않았다/, "`--wait` 를 붙여 다시 검사한다"],
  [/통합 테스트 (?:기록|통과)/, "통합 테스트를 돌려 지금 HEAD 의 통과 기록을 PR 본문에 남기거나 생략 이유를 적고 다시 검사한다"],
  [/지적(?:\(P0·P1·P2\))?을 남겼다/, "아직 안 고쳤으면 지적을 고쳐 push 하고 스레드를 해결한다. 이미 push 했으면 `--wait` 를 붙이거나 `orch queue review-request <PR>` 로 재리뷰를 받는다"],
  [/봇 지적 스레드가 남았다|지적을 고친 커밋이 없다/, ""],
  [SAID, ""],
  [/리뷰|영수증/, "`--wait` 를 붙여 리뷰를 기다리거나 `orch queue review-request <PR>` 로 요청한다"],
  [/mergeable=|조회 실패|읽지 못/, "잠시 뒤 다시 검사한다"],
  [/./, "이유를 해결해 push 한 뒤 다시 검사한다"],
]

// queue finish 의 진행 줄 가운데 마무리를 막는 것. 끝 줄 `FINISH-FAIL` 은 읽는 코드가 줄 전체를 맞추므로 붙이지 않는다
export const FINISH_NEXT: NextRule[] = [
  [/머지 없이 닫혔다$/, "PR 을 다시 열지, 일을 접을지 사용자에게 묻는다"],
  [/머지를 기다리다 시간이 지났다$/, "PR 이 머지될 수 있는지 `orch queue gate <PR>` 로 보고 머지한 뒤 `orch queue finish <PR>`"],
  [/^배포 실패 /, "배포 로그를 보고 고친다. 배포를 다시 성공시킨 뒤 `orch queue finish <PR>`"],
  [/^정리 남음:/, "`orch cleanup sweep` 으로 남긴 까닭을 보고 해결한 뒤 `orch queue finish <PR>`"],
  [/^notify: worker 남음/, "`orch worker screen` 으로 그 worker 화면을 보고 이어 가게 한다"],
  [/from-workers 산출물 정리 실패/, "원본은 남았다. `orch cleanup handoff` 로 확인해 옮긴다"],
  [/^보드 명령이 실패했다/, "`orch board` 로 항목을 확인하고 직접 고친다"],
  [/^보드 항목이 둘 이상이라/, "`orch queue finish <PR> --board-id <항목>` 으로 고른다"],
]

export const FINISH_RETRY = "이유를 고친 뒤 `orch queue finish <PR>` 를 다시 실행한다"

export const STOP_NEXT: NextRule[] = [
  [/^QUEUE-STOP-REFUSED.*다시 확인/, ""],
  [/^QUEUE-STOP-REFUSED/, "`ps -o pid,command -p <pid>` 로 확인한다. 끌 큐가 아니면 그대로 둔다"],
]

export const CONFLICTS_NEXT: NextRule[] = [
  [/^CONFLICT-ORPHAN (\d+) /, (m) => `새 worker 를 띄우지 않는다. 그 브랜치에서 base 를 합칠 담당을 사용자와 정하고 \`orch queue merge ${m[1]}\``],
  [/(?:에 보내지 못했다\(|^CONFLICT \d+ \S+ (?:send-failed|workers-unread)$)/, "Orca 가 되는지 확인하고 `orch queue conflicts` 를 다시 실행한다"],
]

export const RESERVE_NEXT: NextRule[] = [
  [/^LOCK-(?:TIMEOUT|LOST)/, "다른 예약이 끝난 뒤 같은 명령을 다시 실행한다"],
  [/^LOOKUP-FAIL/, "gh 와 `git fetch origin` 이 되는지 확인하고 다시 실행한다"],
  [/^RENAME-NONE 같은 번호/, ""],
  [/^RENAME-NONE 옛 파일과 새 경로의 확장자가 다르다:/, "RESERVED 줄의 경로에 새 종류의 파일을 만든다"],
  [/^RENAME-NONE/, "RESERVED 줄의 경로를 확인해 파일 이름과 안의 번호를 직접 바꾼다"],
]

// 줄에 맞는 할 일이 있으면 붙인다
export function addNext(line: string, rules: NextRule[]): string {
  return withNext(line, nextAction(line, rules) || null)
}

// gateLines 의 결과에 GATE-FAIL 이유 줄의 할 일을 붙인다. PENDING 은 이유 줄이 이미 다시 실행하라고 말한다
export function gateNext(lines: string[]): string[] {
  if (!lines[0]?.startsWith("GATE-FAIL ")) return lines
  return lines.map((line) => (line.startsWith("  ") ? addNext(line, GATE_RULES) : line))
}
