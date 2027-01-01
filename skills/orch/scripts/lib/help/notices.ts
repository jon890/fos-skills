// 루프와 명령이 Run 메일함에 보내는 알림의 할 일. 본문 끝에 `다음: <할 일>` 로 붙어 코디네이터가 문서를 찾지 않고 이어 간다.
// 붙이는 자리는 lib/coordinator/notice-transport.ts(바로 보내는 알림)와 notice-digest.ts(모아 보내는 줄)다. 제목과 중복 억제 해시는 붙이기 전 글로 만든다.
// 규칙은 `<알림 이름> <본문>` 에 맞춘다. 할 일이 없거나 본문이 이미 할 일을 말하는 알림은 빈 글로 둔다.
// 새 알림을 만들면 여기에 한 줄을 더한다(tests/structure/docs-contract.spec.ts 와 이 폴더의 notices.spec.ts 가 빠진 이름을 찾는다).
import { followStageLine } from "../../core/feature-stages.ts"
import { modelItemId } from "../../core/model-names.ts"
import { REASONS } from "../../core/stuck-prs.schema.ts"
import type { StuckReason } from "../../core/stuck-prs.schema.ts"
import { unmatchedNext } from "./board.ts"
import { nextAction } from "./next.ts"
import type { NextRule } from "./next.ts"
import { LOCAL_WORK, resumeBatch } from "./queue.ts"

const FOLLOW_UP = '그 PR 의 worker 에게 고칠 일을 보낸다. 살아 있으면 `orch worker send --dispatch <id> --no-reply --body "<고칠 일>"`, 끝났으면 `orch worker send --dispatch <id> --spec <지시서>`'
const TAKE_CLOUD =
  "세션 화면에서 진행을 보고 PR 의 문제를 읽는다. 맥에서 이어받으려면 웹에서 세션을 멈추고 `orch worker cloud-done --id <작업 id>` 로 끝낸 뒤, 새 지시서에 같은 브랜치를 적고 `orch worker launch --resume-remote` 를 부른다"
const LOST =
  "워크트리에서 git status 와 git log 로 남은 커밋과 변경을 확인한다(변경은 버리지 않는다). 본문에 PID 가 있으면 그 PID 만 끈다. 그 뒤 `orch worker resume --dispatch <id>`, 이어지지 않으면 지시서에 이어서 할 일을 적고 `orch worker launch` 로 다시 띄운다"
const STALLED_ITEM = '`orch board show <항목>` 과 `orch worker wait-list` 로 확인하고, worker 차례면 띄운다. 기다릴 일이면 `orch board step <항목> <번호> wait "<조건>"`, 사용자 몫이면 ask 로 바꾼다'
const ASK_ONLY = "새 사용자 결정이나 허락 밖의 real 쓰기와 배포가 있을 때만 먼저 묻는다"

const nextStage = (item: string) =>
  `기능 루프의 다음 단계다. 다시 묻지 않고 지시서의 board.id 에 ${item}, loop.stages 에 이 단계(구현이면 뒤에 verify, 마지막 구현이면 docs-consolidate 까지)를 적어 바로 띄운다. ${ASK_ONLY}`

const REMOTE_SESSION = "사용자가 원격 인스턴스 세션을 열어 확인하게 한다"

// 멈춘 PR 의 이유마다 할 일. 본문에 나온 이유의 것만 붙인다
const STUCK_NEXT: [StuckReason[], string][] = [
  [["conflict", "threads", "verification"], `${REASONS.conflict}, ${REASONS.threads}, ${REASONS.verification}: ${FOLLOW_UP}`],
  [["draft"], `${REASONS.draft}: Draft 로 둘 이유가 남았는지 지시서와 PR 본문에서 본다. 필요한 독립 검증이 없으면 검증을 맡기고, 남은 이유가 없으면 Ready 로 바꾼다`],
  [["queue"], `${REASONS.queue}: \`orch queue gate <PR>\` 로 남은 조건을 확인하고, 통과하면 \`orch queue merge <PR>\` 로 넣는다`],
]

const stuckNext = (text: string): string =>
  STUCK_NEXT.filter(([reasons]) => reasons.some((reason) => text.includes(`- ${REASONS[reason]} `)))
    .map(([, action]) => action)
    .join(". ")

// 붙일 글이 없는 알림. 읽고 넘어가거나 본문의 명령을 따른다
const NOTHING = [
  "ADDRESS-NOTICE",
  "APPROVAL-EXPIRED",
  "AUTO-MERGE",
  "BOARD-AUTO",
  "BOARD-REFRESH",
  "BOARD-LINK-HOLD",
  "BOARD-PR-ROW-KEPT",
  "BOARD-PR-ROW-UNASSIGNED",
  "BOT-PR-QUEUED",
  "CODEX-CAP-MOVED",
  "CODEX-CAP-NEAR",
  "CODEX-CAP-REACHED",
  "CLOUD-CI-WAIT",
  "CLOUD-IDLE",
  "CLOUD-PR-BASE",
  "CLOUD-QUIET",
  "CLOUD-STARTED",
  "CLOUD-START-FAILED",
  "DIGEST",
  "DISK-LOW",
  "DISK-RECOVERED",
  "DISTRIBUTED",
  "DISTRIBUTE-RESENT",
  "DONE-HANDOFF",
  "DONE-RETURNED",
  "FEEDBACK",
  "FINISH-MISSING",
  "LAUNCH-WAIT-HANDOFF",
  "LAUNCH-WAIT-LONG",
  "LAUNCH-WAIT-OWNER",
  "LAUNCH-WAIT-READY",
  "LAUNCH-WAIT-STARTED",
  "LAUNCH-WAIT-UNKNOWN",
  "LOOP-HANDLE-MOVED",
  "LOOP-QUESTION-FENCED",
  "LOOP-UPDATED",
  "MIGRATION-BLOCKED",
  "NETWORK-DOWN",
  "NETWORK-UP",
  "QUESTION-UNVERIFIED",
  "REQUEST-ACCEPTED",
  "REQUEST-DONE",
  "REQUEST-NOTICE",
  "REQUEST-NO-ACK",
  "VERIFICATION-CHOICE-MISSING",
  "VERIFICATION-HOLD",
  "STATE-MOVED",
  "FOLDER-MOVED",
  "FOLDER-REVERTED",
  "FOLDER-WAIT",
]

export const NOTICE_NEXT: NextRule[] = [
  // worker
  [
    /^UNANSWERED /,
    '질문마다 `orch worker send --dispatch <id> --reply-to <질문 id> --body "<답>"`. 사용자가 정할 것이면 사용자에게 묻는다. 답할 터미널이 없거나 이미 답했으면 `orch question close <질문 id> --reason <이유>`',
  ],
  [/^DECISION-PENDING /, "`orch question --help` 대로 사용자에게 묻고, 답은 `orch worker send --help` 대로 보낸다"],
  [/^WORKER-LOST /, LOST],
  [/^WORKER-IDLE \S+ exited /, LOST],
  [/^WORKER-IDLE (\S+)/, (m) => `\`orch worker continue --dispatch ${m[1]}\``],
  [/^WORKER-STALLED (\S+)/, (m) => `\`orch worker screen <터미널>\` 로 화면을 보고 \`orch worker send --dispatch ${m[1]} --no-reply --body "<이어서 할 일>"\``],
  [/^CODEX-CAP-STOPPED (\S+)/, "본문의 이유를 해결한다. 제공자가 없어서면 한도가 풀리는 시각과 멈춘 일을 사용자에게 알린다. 지시서에 재개 절을 적고 본문의 명령으로 다시 띄운다"],
  [/^CODEX-CAP-FAIL (\S+)/, (m) => `이유를 해결한다. 그 worker 가 Codex 를 계속 쓰면 \`orca orchestration worker-stop --dispatch ${m[1]}\` 로 멈춘다. 워크트리는 남는다`],
  [/^CODEX-CAP-UNKNOWN /, "`orca account list` 로 Codex 사용량이 보이는지 확인한다. 상한을 지켜야 하면 도는 Codex worker 를 직접 확인한다"],
  [/^WORKER-LIMITED /, "다시 띄우기 전에 할 일은 `orch worker relaunch --help`. Orca 가 같은 worker 에 대해 보낸 한도 경보에는 답하지 않는다. 답하면 worker 가 깨어나 다시 한도에 걸린다"],
  [/^DONE-SUSPECT [\s\S]*(?:되돌리지 않았다|이어 맡기지 못했다)/, ""],
  [
    /^DONE-SUSPECT (\S+)/,
    (m) =>
      `worker 를 해제하지 않고 PR 과 근거를 확인한다. \`orca orchestration worker-show\` 의 terminal.title 이 Working 이면 기다린다. 일이 남았으면 \`orch worker continue --dispatch ${m[1]}\`, 끝났으면 \`orch queue --help\` 의 머지 전 확인을 한다`,
  ],
  [/^RESUME-TWIN [\s\S]*갔는지 모른다/, 'worker 화면을 확인하고 받지 않았을 때만 남은 worker 에게 `orch worker send --dispatch <id> --no-reply --body "<지시서 경로와 할 일>"` 로 전한다'],
  [/^RESUME-TWIN [\s\S]*전하지 못했다/, '남은 worker 에게 `orch worker send --dispatch <id> --no-reply --body "<지시서 경로와 할 일>"` 로 전한다'],
  [/^RESUME-TWIN /, "두 터미널의 화면을 보고 원래 Task 에 이은 쪽을 남긴다. 다른 쪽이 사용자가 연 터미널일 수 있으면 닫기 전에 사용자에게 묻는다"],
  [/^OLD-RUN-WORKER /, "마지막 보고를 읽는다. 그 worker 의 턴이 끝났으면 이 메인 세션에서 `orch loop start` 를 다시 불러 옮긴다"],
  // 출근 모드
  [/^WORK-MODE-ON [\s\S]*클라우드에서 먼저 시작한다/, "맥에서만 되는 일(브라우저, 로컬 DB, 비밀값, 집 안 네트워크, macOS 검사)의 새 지시서에는 `cloud: false` 를 적는다"],
  [/^WORK-MODE-ON [\s\S]*회사 저장소는 나머지 자리를/, "기다리게 한 작업이 있으면 지금 띄운다"],
  [/^WORK-MODE-ON /, "급하지 않은 새 작업은 미룬다. 차례를 기다리는 요청은 `orch worker wait-list` 로 본다"],
  [/^WORK-MODE-OFF /, "미뤄 둔 개인 작업이 있으면 띄운다. 기다리던 요청은 상주 루프가 차례로 띄운다"],
  // PR 과 CI
  [/^CI-FAILED [\s\S]*: 보냈다 /, ""],
  [/^(?:CI-FAILED|CONFLICT-ORPHAN) [\s\S]*클라우드 세션에 보내지 못했다/, TAKE_CLOUD],
  [/^CI-FAILED [\s\S]*: (?:취소만 있음|\S+ 도 실패)/, "이 PR 의 잘못이 아니다. worker 에게 고치라고 하지 않고 원인을 따로 확인한다"],
  [/^CI-FAILED [\s\S]*: 리뷰 계정 한도로 실패했다/, "worker 에게 고치라고 하지 않는다. 풀릴 때까지 기다리고, 급하면 직접 리뷰한다"],
  [/^CI-FAILED [\s\S]*: 보내지 못했다\(종료 코드 6\)/, "할 일이 없다. worker 가 사용 한도 화면이나 선택 창에 있다. 창이 닫히면 루프가 다시 보내고, 그 전에 worker 가 끝나면 다시 알린다"],
  [/^CI-FAILED [\s\S]* 에 갔는지 모른다\(/, "worker 가 실패를 받았는지 모른다. worker 화면을 확인하고 받지 않았을 때만 고칠 일을 전한다"],
  [/^CI-FAILED /, FOLLOW_UP],
  [/^MERGED-UNSURE /, "worker 가 머지를 알았는지 모른다. worker 화면을 확인하고 받지 않았을 때만 머지됐다고 전한다. 이미 끝났으면 할 일이 없다"],
  [/^CONFLICT-STALLED /, "화면을 확인하고 다시 띄울지 사용자에게 묻는다"],
  [/^CONFLICT-ORPHAN /, `PR 을 만든 worker 를 찾아 충돌을 풀게 한다. ${FOLLOW_UP}`],
  [/^QUEUE-CONFLICT /, `PR 을 만든 worker 가 충돌을 풀게 한다. ${FOLLOW_UP}`],
  [/^QUEUE-DROPPED #(\d+)[\s\S]* 에 갔는지 모른다\(/, (m) => `worker 가 이유를 받았는지 모른다. worker 화면을 확인하고 받지 않았을 때만 전한다. 해결되면 \`orch queue merge ${m[1]}\` 로 다시 넣는다`],
  [/^QUEUE-DROPPED #(\d+)[\s\S]* 에 보내지 못했다\(/, (m) => `worker 가 이유를 받지 못했다. 이유를 대신 전하고, 해결되면 \`orch queue merge ${m[1]}\` 로 다시 넣는다`],
  [/^QUEUE-DROPPED #\d+[\s\S]*(?:묶음 (\S+) 의 기록을 남긴다|검사하지 않았다\(묶음 (\S+)\))/, (m) => resumeBatch(m[1] ?? m[2])],
  [/^QUEUE-DROPPED #(\d+)/, (m) => `이유를 해결하고 \`orch queue merge ${m[1]}\` 로 다시 넣는다`],
  [/^BATCH-OPEN #?(\d+)/, (m) => `기준 브랜치에 그 PR 의 커밋이 있는지 확인한다. 있으면 PR 을 닫고 원격 브랜치를 지운다. 없으면 \`orch queue merge ${m[1]}\` 로 다시 건다`],
  [/^BATCH-LOST (\S+) /, (m) => `${resumeBatch(m[1])}. 상주 루프는 스스로 이어 가지 않는다`],
  [/^QUEUE-STUCK /, "프로세스가 정말 멈췄는지 확인한 뒤 위 `멈추기:` 명령을 부른다"],
  [/^AUTO-MERGE-END [\s\S]*(?:QUEUE-DONE|JOIN-MERGED)/, "그 보드 항목의 다음 단계를 본다"],
  [
    /^AUTO-MERGE-END [\s\S]*JOIN-(?:HELD|DECLINED) (\d+) [\s\S]*(?:새 커밋을 읽고|읽지 않은 커밋이 있다)/,
    (m) => `새 커밋을 읽고 \`orch queue merge ${m[1]}\` 로 다시 건다. 그 HEAD 의 리뷰가 생기면 루프가 다시 건다`,
  ],
  [/^AUTO-MERGE-END [\s\S]*(?:QUEUE-DUP|QUEUE-CLAIM-FAIL|JOIN-DECLINED|JOIN-HELD)/, "다른 큐가 맡았거나 루프가 다시 판정한다. 직접 다시 걸지 않는다. 되풀이되면 로그에서 이유를 찾는다"],
  [/^AUTO-MERGE-END /, "로그에서 이유를 찾아 해결하고 `orch queue merge <PR>` 로 다시 건다"],
  [/^AUTO-MERGE-NO-REVIEW /, "기다린다. 리뷰가 생기면 루프가 다시 한다. 계속 없으면 `orch config get queue.auto_review` 를 확인한다"],
  [
    new RegExp(`^AUTO-MERGE-LOCAL-WORK [\\s\\S]*?${LOCAL_WORK.source}`),
    (m) => `worker 가 고치는 중이면 기다린다. 변경이 없어지면 루프가 다시 건다. 머지에서 빼도 되는 변경이면 확인하고 \`orch queue merge ${m[1]} --allow-local '${m[1]}:${m[2]}:<이유>'\` 로 넘긴다`,
  ],
  // 본문에서 PR 번호나 상태 값을 찾지 못했으면 빈 값이 든 명령을 내지 않는다
  [
    /^AUTO-MERGE-LOCAL-WORK /,
    "worker 가 고치는 중이면 기다린다. 변경이 없어지면 루프가 다시 건다. 이 알림에서 PR 번호나 로컬 상태 값을 읽지 못해 넘기는 명령을 내지 못했다. 넘겨야 하면 `orch queue gate <PR>` 로 두 값을 확인한다",
  ],
  [/^STUCK-PRS ([\s\S]*)/, (m) => stuckNext(m[1])],
  [/^MIGRATION-CLASH /, "그 PR 의 worker 에게 `orch queue reserve --again` 으로 번호를 다시 받게 한다"],
  [/^REVIEW-QUOTA /, "기다린다. 풀리면 루프가 다시 요청한다. 급하면 직접 리뷰한다"],
  [/^BOT-PR-HELD #(\d+) 큐가 읽지 않은 커밋으로 보류했다/, (m) => `새 커밋을 읽고 \`orch queue merge ${m[1]}\` 로 다시 건다. 그 HEAD 의 리뷰가 생기면 루프가 다시 건다`],
  [/^BOT-PR-HELD /, "이유와 로그를 보고 해결한다"],
  [/^FRAGMENT-PR /, "바뀐 내용을 읽고 다른 PR 과 같은 조건으로 머지한다. 받지 않으려면 PR 을 닫는다. 원본이 다시 바뀌기 전에는 열리지 않는다"],
  [/^EXTERNAL-PR-(?:PUSHED|REPLY) /, "PR 을 읽고 리뷰나 답을 할지 정한다. 머지와 정리는 하지 않는다"],
  // 보드와 다음 단계
  // 기능 단계와 PR 줄은 앞 단계가 머지돼 이미 허락된 다음 일이다. PR 줄(lib/advance/step-ready.ts 의 rowNotices)은 단계가 아니라 step 승인 카드도 만들 수 없다
  [
    /^STEP-READY (\S+) (?:auto|ask) PR(\d+) /,
    (m) => `앞 PR 이 머지돼 이 PR 의 차례다. 다시 묻지 않고 지시서의 board.id 에 ${m[1]}, board.pr_row 에 ${m[2]} 를 적어 \`orch worker launch\` 로 띄운다. ${ASK_ONLY}`,
  ],
  [
    /^STEP-READY (\S+) auto ([^\n]*)/,
    (m) =>
      followStageLine(m[2])
        ? nextStage(m[1])
        : `\`orch board auto-check ${m[1]}\` 이 AUTO-OK 면 사용자에게 다시 묻지 않고 띄운다. 지시서의 board.id 와 board.step 에 항목과 단계 번호를 적고, 답에 "다음 단계 자동 진행: <무엇을>, <agent·모델>, <묻지 않은 이유(근거)>" 한 줄을 쓴다. AUTO-REJECT 면 띄우지 않고 이유를 확인한다. 근거가 없거나 이미 띄운 단계는 \`orch board step\` 으로 ask 로 바꿔 사용자에게 묻는다`,
  ],
  [
    /^STEP-READY (\S+) plain (?:(\d+)[.)])?/,
    (m) =>
      `기다리던 시각이 지나 이 단계의 차례다. 단계는 끝나지 않았다. 단계 글의 일을 하고(맡길 일이면 지시서의 board.id 와 board.step 에 항목과 단계 번호를 적어 띄운다), 일이 끝난 뒤 \`orch board step ${m[1]} ${m[2] ?? "<번호>"} done\` 으로 끝낸다. 지시서나 사용자가 허락하지 않은 일이면 먼저 사용자에게 묻는다`,
  ],
  [/^STEP-READY (\S+) ask \d+[.)]?\s+(?:\[ask\]\s*)?기능 (?:spec|technical-design|plan|implementation(?:\s+\d+\/\d+)?|verify|docs-consolidate)\s*(?:[:(（]|$)/, (m) => nextStage(m[1])],
  [
    /^STEP-READY (\S+) ask (?:(\d+)[.)])?/,
    (m) => {
      const step = m[2] ?? "<번호>"
      return `승인 카드를 올린다. \`orch board approval add step-${m[1]}-${step} --kind step --item ${m[1]} --step ${step} --keep-open --title "<제목>" --preview <파일> --then "<할 일>"\`. 승인받은 뒤에만 진행하고, 띄우면 \`orch board step ${m[1]} ${step} plain\` 으로 표시를 지운다`
    },
  ],
  [/^IDLE-ITEM /, STALLED_ITEM],
  [/^STAGE-STALLED /, STALLED_ITEM],
  [/^WAIT-EVENT /, "그 항목의 다음 단계를 진행하거나 사용자에게 묻는다"],
  [/^WAIT-EVENT-ERROR /, "설정 `board.wait_events` 나 그 명령을 고친다"],
  [/^STEP-CHECK-(?:REFUSED|FAIL) /, "이유를 고친 뒤 `orch board check` 로 다시 붙인다"],
  [/^FOLLOWUP-READY /, "배포된 환경에서 적힌 대로 확인하고 결과를 PR 이나 업무에 남긴 뒤 `orch followup done <PR> --note <결과>`. 실패하면 열어 두고 고칠 일을 새 worker 에게 맡긴다"],
  [/^BOARD-UNMATCHED (\S+) PR #(\d+)/, (m) => unmatchedNext(m[1], m[2])],
  [/^BOARD-UNMATCHED /, "`orch board show <항목>` 으로 이 머지가 끝낸 단계를 찾아 맞춘다. 이 알림에서 항목이나 PR 번호를 읽지 못해 관계없는 PR 을 빼는 명령은 내지 못했다"],
  // 클라우드 작업
  [
    /^CLOUD-(?:HANDOFF|LATE) (\S+) [\s\S]*\n이어받을 지시서: ([^\n]+)\n이어받을 저장소: ([^\n]+)/,
    (m) =>
      `Codex 대화에서 종료와 결과를 확인한다. 끝난 뒤에만 \`orch worker cloud-done --id ${m[1]} --repo ${m[3]}\` 로 추적을 끝내고, 원격 브랜치의 작업은 \`orch worker launch --spec ${m[2]} --repo ${m[3]} --name <워크트리 이름> --resume-remote\` 로 맥에서 이어받는다. 지시서에 \`cloud: only\` 가 있으면 그 줄을 먼저 지운다`,
  ],
  [/^CLOUD-(?:HANDOFF|LATE) (\S+)/, (m) => `Codex 대화에서 종료와 결과를 확인한다. 끝난 뒤에만 \`orch worker cloud-done --id ${m[1]}\` 로 추적을 끝낸다`],
  [/^CLOUD-(?:CONFLICT|REVIEW) /, "PR의 충돌이나 리뷰를 확인하고 맥에서 이어받는다"],
  [/^CLOUD-PR-CI \S+ Codex\nCodex PR #\d+에 고칠 CI 실패가 없다\. 취소된 체크만 있다\./, "취소된 체크를 다시 실행한다"],
  [/^CLOUD-PR-CI \S+ Codex\nCodex PR #\d+에 고칠 CI 실패가 없다\. 리뷰 계정의 사용 한도로만 실패했다\./, "리뷰 계정의 사용 한도가 풀리면 실패한 체크를 다시 실행한다"],
  [/^CLOUD-PR-CI (\S+) Codex[\s\S]*CI 실패/, (m) => `실패를 확인한다. 직접 고치려면 \`orch worker cloud-done --id ${m[1]}\` 로 추적을 끝내고 맥에서 이어받는다`],
  [/^CLOUD-PR-CI [\s\S]*?이미 닫혔거나 머지됐다/, "PR 이 머지됐는지 닫혔는지 본다. 머지됐으면 할 일이 없고, 닫혔으면 다시 맡길지 정한다"],
  [
    /^CLOUD-PR-CI (\S+)[\s\S]*?\n세션에 고치라고 보냈다/,
    (m) =>
      `바로 할 일은 없다. 두 번 보내도 풀리지 않으면 CLOUD-FIX-STUCK 이 온다. Draft 면 PR 본문에 \`정할 것\` 절이 있는지만 보고, 있으면 사용자에게 확인해 \`orch worker send --dispatch ${m[1]} --body "<답>"\` 으로 보낸다`,
  ],
  [
    /^CLOUD-PR-CI (\S+)[^\n]*\nPR #\d+ [^\n]*\. Draft 다\n/,
    (m) =>
      `PR 본문의 \`정할 것\` 절을 읽고 사용자에게 확인해 정한다. 이어받으려면 웹에서 세션을 멈추고 \`orch worker cloud-done --id ${m[1]}\` 로 끝낸 뒤, 정한 것을 적은 지시서로 \`orch worker launch --resume-remote\` 를 부른다. \`cloud: only\` 면 그 줄을 먼저 지운다. 절이 없으면 Draft 로 둔 이유와 CI 결과를 본다`,
  ],
  [/^CLOUD-PR-CI [\s\S]*?CI 통과/, "머지는 다른 PR 과 같은 조건으로 한다. PR 을 읽고 `orch queue --help` 의 머지 전 확인을 한다. 클라우드 세션은 머지하지 않는다"],
  [/^CLOUD-PR-CI /, "실패를 읽는다. 고칠 일이면 새 지시서에 같은 브랜치를 적고 `orch worker launch --resume-remote` 로 맥에서 이어받는다"],
  [/^CLOUD-FIX-STUCK /, TAKE_CLOUD],
  [/^CLOUD-REVIEW-ANSWERED (\S+)/, (m) => `답글의 이유를 읽는다. 맞으면 스레드를 해결로 바꾼다. 고쳐야 하면 \`orch worker send --dispatch ${m[1]} --body "<고칠 일>"\` 로 보낸다`],
  [/^CLOUD-PR-CLOSED /, "PR 에서 닫은 이유를 보고 다시 맡길지 정한다"],
  [/^CLOUD-OVERDUE (\S+)/, (m) => `세션 주소를 열어 진행을 본다. 자동으로 다시 시작하지 않는다. 끝난 작업이면 \`orch worker cloud-done --id ${m[1]}\` 로 끝내고, 필요하면 다시 띄운다`],
  // 띄우기 대기와 컴퓨터
  [/^LAUNCH-WAIT-SPEC /, "본문의 지시서를 되살리거나 고친다. 다음 틱에 다시 본다. 하지 않을 작업이면 `orch worker wait-drop <id>` 로 뺀다"],
  [
    /^LAUNCH-WAIT-FAILED [^\n]*\n잠깐의 문제로 \d+번 다시 시도했지만/,
    "본문의 마지막 이유가 풀렸는지 확인한다. 풀렸으면 본문에 이어 띄우는 명령이 있을 때 그 명령을, 없으면 `orch worker launch` 를 부른다",
  ],
  [
    /^LAUNCH-WAIT-FAILED [\s\S]*인계 (ho-\S+) 로 다른 인스턴스\([^)\n]*\)에 넘겼다/,
    (m) => `그 인스턴스가 맡은 기능이라 여기서 다시 띄우지 않는다. 가져오려면 \`orch board handoff --pull ${m[1]}\` 로 요청한다`,
  ],
  [
    /^LAUNCH-WAIT-FAILED [\s\S]*인계 ho-\S+ 로 다른 인스턴스\([^)\n]*\)에 넘기려고 표시했다/,
    "넘기면 그 인스턴스가 이어 간다. 넘기지 않기로 했으면 `orch board handoff <항목> --prepare --cancel` 뒤 `orch worker launch` 를 부른다",
  ],
  [/^LAUNCH-WAIT-FAILED /, "본문의 이유를 고친다. NEXT 줄이 있으면 그 명령을, 없으면 `orch worker launch` 를 부른다"],
  [/^HEAVY-SLOT-HELD /, "명령줄과 PID 로 어느 worker 의 검사인지 찾아 끝났는지 묻는다. 끊을지는 사용자에게 묻는다"],
  [
    /^HEAVY-MEMORY-WAIT /,
    "본문의 남은 양과 필요한 양을 견준다. 메모리를 쓰는 다른 프로세스를 찾고, 필요한 양이 실제보다 크면 저장소 설정 heavy.memory_gb 나 머신 설정 capacity.min_mem 을 낮춘다. 프로세스를 끊을지는 사용자에게 묻는다",
  ],
  [/^LIMIT-CHECK (\S+?):?(?:\s|$)/, (m) => `풀린 것을 확인했을 때만 \`orch worker limit-clear ${m[1]}\``],
  // 루프
  [/^LOOP-UNSAVED /, "본문의 이유를 해결한다. 디스크가 가득 찼으면 공간을 비운다. 다시 쓸 수 있으면 루프가 스스로 이어 가므로 다시 띄우지 않는다"],
  [/^LOOP-UPDATE-FAIL /, "이 세션에서 `orch loop stop` 뒤 `orch loop start`. start 만 부르면 옛 루프가 남을 수 있다"],
  [/^PLUGIN-UPDATE-FAIL /, "이유를 해결하고 플러그인을 직접 갱신한다"],
  [/^STATE-REVERTED /, "이유와 다른 것을 확인하고, 다시 옮기려면 `orch paths layout enable`"],
  [/^STATE-MOVE-WAIT /, "세션 때문이면 적힌 세션을 다시 열고, 다른 이유면 그 이유를 해결한다. 옮기는 일은 상주 루프가 한다"],
  [/^LOOP-RESTARTED /, "`orch status` 로 그사이 놓친 일이 있는지 본다"],
  [/^MAIN-STUCK /, "그 컴퓨터의 세션은 스스로 풀지 못한다. 받은 글을 사용자에게 바로 전한다. 원격으로 대신 누르지 않는다"],
  [/^MAIN-QUIET /, "급하지 않다. 사용자를 깨우지 않고, 깨어 있을 때 받은 글을 전한다. 원격으로 대신 누르지 않는다"],
  [/^MAIN-TAKEN /, "이 세션은 그 저장소에 쓰는 명령을 멈춘다"],
  [/^NOT-MAIN /, "명령과 이유를 읽고 지금 하는 일과 겹치는지 본다"],
  [/^WATCH-ERROR /, "세 번 이어져 바로 온 알림이면 이유를 고친다. 모아서 왔으면 다음 틱에 풀린다"],
  [/^HOOK-FAIL .*\btimeout\b/, "tick 핸들러를 줄이거나 `orch config set hooks.timeouts.tick <초> --json` 으로 시간 제한을 늘린다"],
  [/^HOOK-FAIL .*\block\b/, "앞 실행이 아직 끝나지 않았다. 다음 틱에 다시 돈다. 이어지면 앞 실행이 멈췄는지 본다"],
  [/^HOOK-FAIL /, "loop.log 의 `[hook tick]` 줄에서 예외를 찾아 저장소의 tick 핸들러를 고친다"],
  [
    /^ORPHAN-KEPT /,
    "worker 의 기록을 읽지 못했다고 적혀 있으면 그 파일부터 되살리거나 치우고, 그때까지 아무것도 버리지 않는다. 본문의 이어 가기 명령으로 이어 간다. 버리는 것은 `orch cleanup discard` 로 사라질 것을 보고 사용자에게 확인받은 뒤에만 `--confirm` 을 붙인다. 남길 것은 `orch cleanup keep <경로> --reason <이유> --until <조건>` 으로 표시한다",
  ],
  [/^TEMP-HELD /, "폴더는 원래 자리에 두고 본문에 적힌 사유와 재확인 시점을 확인한다"],
  [
    /^TEMP-WORKTREE-KEPT /,
    "`하루 셈` 만 있으면 할 일이 없다. 필요한 브랜치만 되살리기 명령으로 받는다. 남은 것이 있으면 먼저 `orch cleanup discard --ended --repo <본문의 저장소>` 로 PR 이 끝난 것을 모아 본다. 확인용 파일만 남은 묶음(함께 버릴 수 있음)은 메인 세션이 목록을 읽고 `--confirm` 으로 버린다. 원격에 없는 커밋이나 다시 만들 수 없는 파일이 있는 것은 버려도 되는지 사용자에게 묻는다. 나머지 가운데 쓰지 않는 것은 본문의 버리기 명령으로 사라질 것을 보고 사용자에게 확인받은 뒤에만 `--confirm` 을 붙인다. 계속 쓸 것은 남기기 명령에 끝나는 때를 넣어 표시한다. 그대로 두면 하루 뒤 다시 온다. 조건이 차서 풀린 남김 표시는 할 일이 없고, 이유의 PR 이 끝났거나 7일 넘은 남김 표시는 이제 쓰지 않으면 풀기 명령으로 풀고, 더 남길 것이면 조건 붙이기 명령에 끝나는 때를 넣는다. 끝이 없는 자리에만 `--until` 대신 `--forever` 를 준다. 한 번만 온다",
  ],
  [/^ORPHAN-REMOVED /, "이 저장소의 루프가 꺼진 동안 다른 저장소의 루프가 지웠다. 필요한 브랜치면 본문의 되살리기 명령을 실행한다. 스스로 지우지 않게 하려면 `cleanup.orphan.delete` 를 false 로 둔다"],
  [/^REMOTE-BRANCH-KEPT /, "목록의 브랜치는 원격에 남아 있다. 이어 쓸 브랜치의 변경을 확인한다"],
  [/^LEGACY-NOTICE /, "옛 루프가 전하지 못한 알림이다. 아직 유효한 것만 처리한다"],
  // 기록과 모델
  [/^NIGHT-LOG /, "`orch night morning`"],
  [/^TEST-TIMES-SLOW /, "보드 항목 test-speed-slow 의 다음 단계를 정한다. 기록은 `orch test-times top`"],
  [/^TEST-TIMES-WEEKLY /, "보드와 함께 사용자에게 보인다"],
  [/^MODEL-NEW (\S+)/, (m) => `보드 항목 ${modelItemId(m[1])} 을 사용자에게 묻는다. 처음 보는 계열은 표에 바로 넣지 않고 지금 모델과 비교한 뒤 정한다(\`orch routing --help\`)`],
  [
    /^MODEL-TABLE-STALE /,
    "비교하지 않고 작은 worker(행 simple-apply)로 고치는 PR 을 낸다. 바꿀 곳은 scripts/core/model-table.ts 의 행, 등급, 한도 대체이고 새 세대의 단가 줄을 더한다. Claude 면 scripts/core/model-names.ts 의 CURRENT_FAMILY_IDS 도 함께 바꾼다. 그동안에도 띄우기는 새 세대로 띄운다(outside 를 적은 지시서는 세대를 바꾸지 않고, Codex 의 옛 세대면 MODEL-OUTDATED 로 거절한다)",
  ],
  [/^MODEL-LIST-OLDER /, "설치된 Codex CLI 버전을 확인한다"],
  [/^MODEL-BOARD-FAIL /, "다음 확인 때 다시 쓴다. 되풀이되면 이유를 고친다"],
  // 다른 저장소와 인스턴스
  [/^REQUEST /, "본문을 읽고 위 명령으로 받음, 보류, 거절 가운데 하나를 바로 보낸다. 이 저장소의 사용자 결정과 다른 요청이면 사용자에게 먼저 묻는다"],
  [
    /^REQUEST-SCOPE-PROPOSED (?:REQ(\d+))?/,
    (m) =>
      `\`orch request get --repo <받은 저장소> --id ${m[1] ?? "<번호>"} --json\` 의 scope_proposals 를 읽고 \`orch request answer-scope\` 로 답한다. 수락하면 계획에 반영한 뒤 \`orch request mark-scope-applied\` 를 부른다`,
  ],
  [/^REQUEST-SCOPE-ANSWERED (?:REQ(\d+))?/, (m) => `\`orch request get --to <받는 저장소> --repo <보낸 저장소> --run <보낸 Run> --id ${m[1] ?? "<번호>"} --json\` 으로 결정과 이유를 읽는다`],
  [/^REQUEST-(?:HELD|REJECTED|FAILED) /, "이유를 보고 다시 요청할지 정한다"],
  [/^ISSUE-LEAK /, "적힌 위치의 비공개 낱말을 풀어 쓴다"],
  [/^ISSUE-ATTACH-REFUSED /, "이유를 고친 뒤 `orch board issue <항목> --attach <번호>` 로 다시 붙인다"],
  [/^ISSUE-ERROR /, "루프가 다음 틱에 다시 한다. 같은 이유는 다시 알리지 않으니, 권한이나 설정 문제면 바로 고친다"],
  [/^ISSUE-SKIP /, "이유를 고친 뒤 `orch board issue <항목>` 으로 다시 한다"],
  [/^ISSUE-/, ""],
  [/^CLAIM-REFUSED /, "누가 맡았는지 확인하고, 그쪽이 놓을 때까지 손대지 않는다"],
  [/^DISTRIBUTE-HELD \S+ local-file /, ""],
  [/^DISTRIBUTE-HELD /, "넘기지 않고 이 인스턴스의 띄우기 대기에 남았다. 넘겨야 하면 이유를 없앤다. 루프가 다음 틱에 다시 본다"],
  [/^DISTRIBUTE-CONFIG /, "본문의 설정을 고친다. 상대를 등록하는 법은 `orch distribute --help`"],
  [
    /^DISTRIBUTE-NO-REPLY (?:(\S+) \S+ (\S+))?/,
    (m) =>
      `상대 등록을 확인하고 \`orch board handoff ${m[1] ?? "<항목>"} --on ${m[2] ?? "<상대>"}\` 로 같은 인계를 다시 보낸다. 급하면 사용자가 양쪽 보드와 이슈를 보고 정리하게 한다. 그동안 이 기능을 여기서 띄우지 않는다`,
  ],
  [
    /^RELAY-QUESTION (\S+)/,
    (m) =>
      `승인 카드는 이미 올라갔다. \`orch relay show ${m[1]}\` 의 블록을 그대로 사용자에게 옮겨 묻고 \`orch relay answer ${m[1]} --answer "<답>"\`. 카드에 원격 세션에서 답하라고 적혀 있으면 여기서 답하지 않는다`,
  ],
  [/^RELAY-CLOSED /, "그 질문을 다시 묻지 않는다"],
  [/^RELAY-LATE /, "원격에서 먼저 닫혀 이 답은 적용되지 않았다. 사용자에게 알리고, 바꾸려면 새로 지시하게 한다"],
  [/^RELAY-UNACKED /, REMOTE_SESSION],
  [/^RELAY-FOLLOWUP (\S+)/, (m) => `되물음의 답을 넣어 \`orch relay ask --revise ${m[1]} --question-file <파일>\``],
  [/^HANDOFF-PULL-UNANSWERED /, ""],
  [/^RELAY-ANSWER \S+ \S+ worker 에게 (?:전하지 못했다|갔는지 모른다)/, ""],
  [/^RELAY-ANSWER (\S+)/, (m) => `\`orch relay show ${m[1]}\` 의 답으로 이어 간다. worker 의 질문이면 다시 띄운 worker 에게 답을 보내고 \`orch relay show ${m[1]} --delivered\``],
  [
    /^HANDOFF-RECEIVED \S+ (\S+)/,
    (m) =>
      `\`orch paths specs\` 폴더의 spec-handoff-${m[1]}.md 로 worker 를 띄운다. 지시서가 여럿이면 spec-handoff-${m[1]}-1.md 부터다. 없으면 이슈와 기준 브랜치의 스펙, 설계를 읽고 지시서를 써서 띄운다`,
  ],
  // 넘긴 쪽이 받는 줄은 본문이 할 일을 말한다
  [/^HANDOFF-SKIP /, "본문의 이유를 보고 상대 등록이나 머신 정책을 고친다(`orch distribute --help`). 고치면 다음 틱에 다시 처리한다. 모르는 상대가 보낸 것이면 그대로 둔다"],
  [/^HANDOFF-RETURN-FAILED [\s\S]*가 되돌리지 못했다/, ""],
  [/^HANDOFF-RETURN-FAILED [\s\S]*비공개 낱말 목록이 없어/, "기다린다. 목록은 사람이 둔다"],
  [/^HANDOFF-RETURN-FAILED (\S+)[\s\S]*비공개 낱말 검사에 걸려/, (m) => `워크트리에서 걸린 자리의 글을 풀어 쓰고 \`orch board handoff ${m[1]} --return\`. 고칠 수 없으면 기다린다`],
  [/^HANDOFF-RETURN-FAILED /, "루프가 다음 틱에 이어 간다. 같은 이유로 계속 실패하면 그 이유를 고친다"],
  [/^(?:RELAY|HANDOFF)-/, ""],
  [new RegExp(`^(?:${NOTHING.join("|")})(?: |$)`), ""],
]

const lineOf = (kind: string, text: string): string => `${kind} ${text}`

// 알림에 붙일 할 일. 없으면 null
export function noticeNext(kind: string, text: string): string | null {
  return nextAction(lineOf(kind, text), NOTICE_NEXT) || null
}

// 그 이름의 규칙이 있는가. 본문이 이름마다 다르므로 이름 뒤의 자리는 흔한 꼴로 채워 본다
export function hasNotice(kind: string): boolean {
  return ["", "x ", "#1 ", "x auto ", "x ask "].some((text) => nextAction(lineOf(kind, text), NOTICE_NEXT) !== null)
}

// 보낼 본문. 한 줄이면 끝에 붙이고 여러 줄이면 마지막 줄로 둔다. 주소로 끝나는 줄에는 마침표를 붙이지 않는다
export function noticeBody(kind: string, text: string): string {
  const action = noticeNext(kind, text)
  if (action === null) return text
  const body = text.trimEnd()
  if (body.includes("\n")) return `${body}\n다음: ${action}`
  return /https?:\/\/\S+$/.test(body) ? `${body} 다음: ${action}` : `${body.replace(/\.$/, "")}. 다음: ${action}`
}
