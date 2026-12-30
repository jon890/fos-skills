// worker 에게 답이나 후속 지시를 보낸다. Orca 가 메시지마다 worker 를 깨우므로 터미널에 입력하지 않는다.
// 활성 dispatch 는 미답변 질문에 reply 하고, 답할 후보가 없거나 --no-reply 면 send 한다.
// --reply-to 생략 시 미답변 질문·막힘이 하나면 ID 와 답장 명령을 경고한다. Orca 자동 알림은 이 경고에서 뺀다.
// answer_conflict/dispatch_inactive 는 닫은 질문으로 기록한다. consumer_fenced 는 --from 없이 재시도한다.
// stable_pane_required 는 plain reply, question 의 status answer 차례로 시도한다.
// --dispatch 가 클라우드 작업의 id(orch worker cloud-list)면 Orca 를 부르지 않고 그 세션에 추가 지시로 보낸다(sendCloud). --body, --body-file, --not-main 만 받는다.
// 끝난 dispatch 의 질문에 답만 달면 0 이다. --spec 이 있으면 허락/worker 선택을 검사한 한 줄 지시를 send 한다.
// follow_up/reopened 영수증은 새 Task/dispatch 와 새 worker-show 의 터미널로 띄우기 기록을 남긴다.
// started_fresh 는 같은 Run·워크트리·앞 dispatch 와 새 Task 의 지시를 대조한 뒤 같은 기록을 남긴다.
// 실행 설정은 새 dispatch 의 실제 값, 앞 기록 순으로 물려받고 보드와 worker-launched 이벤트도 갱신한다.
// delivered 영수증은 새 Task 없이 전달된 것으로 0 이다. 다른 불완전 영수증은 전송 사실과 값을 알리고 5 다.
// 새 터미널 조회나 기록 쓰기 실패는 경고만 내며 이미 전달된 일을 다시 띄우지 않는다.
// 보내는 동안 이어 띄우기와 다시 띄우기의 잠금을 쥔다(lib/launch/resume-lock.ts). 그 명령이 돌고 있거나 같은 Task 나 앞서 보낸 글로 이어진 dispatch 의 Task 를 다른 dispatch 가 이어받아 살아 있으면 보내지 않고 5 다. 지시서 없이 본문만 보낼 때도 같다.
// 이어진 dispatch 는 띄우기 이력(launch-history)과 연결 기록(dispatch-links)을 함께 따라가 찾는다. 짧은 글로 생긴 dispatch 는 연결 기록에만 있다.
// 활성 worker 에게 보내는 사이 그 worker 가 끝나 새 dispatch 가 생겨도 영수증을 보고 연결을 기록한다.
// 잠금과 기록은 worker 워크트리의 저장소에 두고, 워크트리를 모르거나 없어졌으면 부른 쪽의 저장소에 둔다(recordPlace).
// 그 지시서가 띄우기를 기다리고 있었으면 전달을 확인한 뒤 대기 항목을 뺀다(클라우드를 켰거나 도는 작업이 있는 저장소). 확인하지 못하면 그대로 둔다.
// 후속 지시가 갔는지 모르면(4, 보내기 시작한 뒤의 시한, 읽지 못한 응답, 불완전한 영수증) 같은 지시서의 대기 항목을 남긴 채 자동으로 띄우지 않게 하고(대기 항목의 held), 확인한 뒤 버리거나 띄우는 명령을 한 번 알린다(holdWaits). 거절당한 지시의 항목은 그대로 둔다. 전달을 확인하면 앞서 붙잡은 항목을 뺀다.
// send 거절 때만 launch-worker 로 내려간다. 재사용 터미널의 agent_unconfigured 는 소유 확인 뒤 새 터미널로 복구한다.
// --spec 없이 끝난 dispatch 에 보내는 본문은 질문 답이 아니면 작업 중인 화면에만 send 한다.
// 이 경로는 후속 Task 가 되지만 지시서가 없어 띄우기 기록을 남기지 못한다는 경고를 stderr 에 낸다. 영수증에 메시지 id 와 dispatch 가 모두 없으면 갔는지 몰라 SENT 없이 5 다.
// 보낼 Run 은 worker-show 가 알려 준 dispatch 의 Run 이다. --run 과 다르면 dispatch 의 Run 으로 보내고 알린다(Orca 는 다른 Run 이면 dispatch_run_mismatch 로 거절한다).
// 코디네이터의 Run(run-current)이 dispatch 의 Run 과 다르면 다른 세션의 worker 다. 이때는 `--from run:<run>` 을 붙이지 않고,
// 그 Run 에 묶여야 읽는 `check --run` 대신 inbox 로 후보를 읽는다. check 가 consumer_fenced 로 막혀도 같은 방법으로 내려간다.
// Orca 오류는 `code: message` 한 줄로 낸다(lib/orca.ts 의 orcaJsonOrThrow).
// 보내는 본문 끝에는 에이전트와 관계없이 FOLLOW_UP_TURN 세 줄(할 일, 완료 조건, 대기 표시)을 붙인다(이미 있으면 다시 붙이지 않는다).
// Codex worker 는 후속 지시에 확인만 출력하고 턴을 끝내 「Worker stopped without reporting」 이 세 번 되풀이됐다(2026-11-18).
// codex 에만 붙이던 한 줄로는 줄지 않아(2026-11-27 네 건) 새 작업 프롬프트 꼴로 늘리고 모든 제공자에 붙인다.
//
// 사용법: send-to-worker.ts --dispatch ID (--body TEXT | --body-file FILE) [--reply-to MSG | --no-reply] [--hold CONDITION] [--spec FILE] [--run RUN]
//         send-to-worker.ts --dispatch ENDED_ID --spec FILE [--note TEXT] [--run RUN] [--agent A --model M --effort E]
// --spec 은 끝난 dispatch 의 후속 지시서다. 본문이 함께 있으면 질문 답으로 먼저 쓰고 나머지는 무시한다.
// --note 는 --spec 의 한 줄 지시 끝에 붙는 글이다. 같은 지시서를 다시 읽히되 왜 다시 맡기는지 알릴 때 쓴다
// (머지 전에 worker_done 을 보낸 worker 를 이어 맡길 때. lib/worker/continue-worker.ts). --spec 없이는 쓰지 못한다(종료 코드 2).
// --agent/--model/--effort 는 send 거절 뒤 새로 띄우는 복구 경로에서만 실행 설정을 바꾼다.
// --hold 는 활성 dispatch 에 메시지를 전달한 뒤 재촉을 건너뛸 조건을 적는다. 같은 dispatch 에 다음 메시지를 전달하면 대기가 풀린다.
// --reply-to 의 질문이나 막힘을 다른 worker 가 보낸 것이 확실하면 답하지 않고 5 다(foreignAsker). 같은 worker 가 이어 띄운 dispatch 의 것과, 보낸 dispatch 를 확인하지 못한 것에는 답한다.
// 결정 수락 답은 --reply-to 스레드에만 보내며 이미 답이 있으면 다시 보내지 않는다.
// 보내기 전에 화면을 읽어 사용 한도 화면(limitedScreen)이나 선택 창(core/screen.ts 의 choicePrompt)이면 보내지 않고 6 이다. 보낸 글자가
// 선택으로 먹힐 수 있다. 활성 dispatch 와 끝난 dispatch 의 --spec 에 적용한다. 구조화 worker 와 화면을 읽지 못한 worker 에는 그대로 보낸다.
// Codex worker 는 주간 사용량이 머신 설정의 상한(limits.codex_weekly)에 이르렀으면 깨우지 않는다(capBlock). 살아 있는 dispatch 는 같은 6, 끝난 dispatch 는 3 으로 거절한다.
// Orca 는 끝난 worker 에게 보낸 답으로도 세션을 깨운다. 끝난 dispatch 의 --spec 은 그 세션에 보내지 않고, 옛 터미널을 닫은 뒤 같은 워크트리에 새로 띄운다. 띄우기가 다른 제공자를 고른다.
// 함수로 부른 거절은 takeCapRefusals 로 모아, 루프가 할 일이 남은 worker 를 다른 제공자로 바꾼다(loop/steps/codex-cap.ts).
// 부르는 쪽은 6 을 보내지 못한 것으로 본다. 상주 루프의 CI 실패, 머지, 충돌 알림은 다음 틱에, 머지 마무리는 정한 시간 안에 다시 보낸다.
// 머지 큐의 보류 이유는 다시 보내지 않고 QUEUE-DROPPED 로 코디네이터에게 대신 전하라고 알린다(queue/steps/finish.ts 의 tellHeld).
// 갔는지 모르는 것(lib/pr/conflicts.ts 의 lostReason)은 예외다. 시간 초과, 4, Orca 가 받았지만 메시지 id 나 응답을 읽지 못한 5 다. 이미 갔을 수 있어 worker 화면을 확인한 뒤 필요할 때만 전하라고 알린다.
// 글을 넣기 전에 시한이 끝난 것(unsent)은 보내지 못한 것이다.
// 글을 넣는 Orca 명령(send, reply)이 시간을 넘기면 갔는지 몰라 4 다. 이 안에서도 --from 을 빼거나 다른 후보로 바꿔 다시 넣지 않고 새 worker 도 띄우지 않는다.
// 그 명령이 실패했어도 Orca 가 이미 반영됐을 수 있다고 답하거나(보낸 뒤 연결이 끊김) delivery_in_progress, agent_session_operation_unknown 이면 같은 4 다. 연결하기 전에 실패했는데 Orca 가 같은 글을 붙인 것은 가릴 수 없어 4 로 둔다. 연결하지 못한 것과 다른 거절은 보내지 않은 것이다.
// 그 앞의 조회가 시간을 넘기면 보내지 않은 것이라 다른 Orca 오류처럼 5 다. 부른 쪽의 시한(timeoutMs)이 끊은 것은 자리를 가리지 않고 124 다. 넣기 전에 끊긴 것이 확실하면 결과에 unsent 를 붙인다.
// ORCA, LAUNCH_WORKER 환경 변수로 실행 파일을 바꾼다. --full 조회는 lib/orca.ts 가 붙인다.
// 다른 orch 스크립트는 프로세스를 띄우지 않고 sendToWorker 를 부른다(아래 「함수로 부르기」). CLI 입구(orch worker send)는 그대로다.
// 짧은 출력은 REPLIED, SENT, DELIVERED, FOLLOW-UP <앞 dispatch> <새 dispatch> <새 Task>,
// RESUMED, RESTARTED, ENDED, NOTE, FAIL 이다. RESUMED 는 살아 있는 터미널에 이어 띄울 때만 낸다. 복구 자식에는 짧은 출력 신호를 넘긴다.
// 종료 코드: 0 전달됨, 1 띄우기나 보내기 준비의 실패, 클라우드에서 도는 지시서의 거절(기록을 읽지 못한 때도 같다), 2 사용법/지시서 오류, 3 끝나서 보낼 수 없음, 4 클라우드 세션이나 worker 에 갔는지 모름(자동으로 다시 보내지 않는다), 5 Orca/영수증 오류나 이어 띄우는 중이거나 다른 dispatch 가 이어받았거나 다른 worker 의 질문이라 보내지 않음, 6 한도 화면이나 선택 창, Codex 주간 상한이라 보내지 않음.

import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { orchContext } from "../lib/bundle.ts"
import { orcaJson, orcaJsonOrThrow, closeTerminal } from "../lib/orca.ts"
import { objectOr } from "../core/json.ts"
import { randomUUID } from "node:crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { real, realPath } from "../lib/fs.ts"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { context, followUpTaskSpec } from "../lib/spec/completion.ts"
import { emit, oneLine, shortEnv, short, shortLine } from "../lib/output.ts"
import type { Rule } from "../lib/output.ts"
import { RunDeadline, runAsync, runDeadlineLeft, runInherit, scriptCommand, withRunCwd, withRunDeadline } from "../lib/proc.ts"
import type { RunResult } from "../lib/proc.ts"
import { RECEIPT_ENV, withInProcessChild } from "../lib/coordinator/main-guard-context.ts"
import { pyStr, shQuote } from "../lib/py.ts"
import { dismissQuestion } from "../lib/coordinator/questions.ts"
import { scriptPath } from "../lib/commands.ts"
import { choicePrompt, classify, screenLines } from "../core/screen.ts"
import { limitedScreen, STRUCTURED_PREFIX } from "../lib/worker/sessions.ts"
import { artifactInstruction, autoStepNumberOf, branchesOf, selectionsOf, specInstruction } from "../lib/spec/spec.ts"
import { readSpecFrontmatter } from "../lib/spec/spec-frontmatter.ts"
import { recordStepLaunch } from "../lib/advance/auto-advance.ts"
import { selectionVerdict } from "../lib/spec/selection.ts"
import { withNext } from "../lib/help/next.ts"
import { oldQueueWarnings } from "../lib/verification/old-queue.ts"
import { assignRegistered, carriedNumber, moveAssignee, registerSpec } from "../lib/verification/register.ts"
import type { WorkerRef } from "../lib/verification/register.ts"
import { readLaunch, recordLaunch } from "../lib/launch/launched.ts"
import { holdFollowUp } from "../lib/launch/resume-lock.ts"
import type { Effective } from "../lib/launch/launched-workers.schema.ts"
import { CloudRefused, dropHanded, editLaunchWaits, handToMac, heldText, launchWaits, type LaunchWait } from "../lib/launch/launch-queue.ts"
import { sendNotice } from "../lib/coordinator/run-notice.ts"
import { assignedWorkId } from "../lib/launch/work-assignment.ts"
import { coveredClouds } from "../lib/cloud/gate.ts"
import { cloudRecords, type CloudRecord } from "../lib/cloud/records.ts"
import { sendOrder } from "../lib/cloud/resend.ts"
import { launchHistory, recordHistory } from "../lib/launch/launch-history.ts"
import { codexCapBlock } from "../lib/accounts/codex-cap.ts"
import { artifactBoardId, registerBoard, specItemId } from "../lib/board/board.ts"
import { launchBoardNotice } from "../lib/board/board-window.ts"
import { dispatchLinks, recordDispatchLink } from "../lib/board/dispatch-links.ts"
import { fire } from "../lib/coordinator/events.ts"
import { defaultBase, git, mainCheckout } from "../lib/git.ts"
import { recipientOf, senderOf, threadOf } from "../core/message-fields.ts"
import { withFollowUpTurn } from "../core/follow-up-turn.ts"
import { DECISION_ACK, DECISION_HOLD, hash, isDecisionAck } from "../core/decisions.ts"
import { besideWarnings, receivedCommon, workerSpecLine as copiedWorkerSpecLine, writeWorkerCommon } from "../lib/launch/worker-spec-copy.ts"
import { commonRefOf, readCommonDocument } from "../lib/spec/common-document.ts"
import { holdForFix } from "../lib/board/fix-hold.ts"
import { recordWorkerHold } from "../lib/advance/movement.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { withRepoReads } from "../lib/machine/work-repo.ts"
import { withOwnerLock } from "../lib/owner-lock.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { SEND } from "../lib/help/worker.ts"

// 부를 때마다 읽는다. 함수로 부르면 모듈을 읽은 뒤에 바뀐 환경도 봐야 자식으로 띄우던 때와 같다
const launchWorker = (): string => process.env.LAUNCH_WORKER || scriptPath("launch-worker")
// 이 상태의 dispatch 는 reply 를 받는다. 나머지(completed, failed 같은 것)는 끝난 것이다
const ACTIVE = new Set(["pending", "dispatched", "running"])
// 이미 답한 question 에 다시 reply 하면 orca 가 이 문구로 거부한다
const ANSWERED = "already has a different answer"
// 답할 수 없는 질문의 거절 코드. 이 코드로 거절된 메시지는 닫은 질문으로 적는다(lib/coordinator/questions.ts 의 「닫은 질문」)
const ANSWER_CONFLICT = "answer_conflict"
const INACTIVE = "dispatch_inactive"
// Orca 터미널 안에서 `--from run:<run>` 을 붙이면 orca 가 이 코드로 거부한다
const FENCED = "consumer_fenced"
// 코디네이터가 아닌 터미널이 `check --run` 을 부르면 이 코드로 거부된다. worker 가 자기 Run 을 읽을 때도 거부된다
const CHECK_BLOCKED = [FENCED, "worker_cannot_coordinate_own_run"]
// 코디네이터 터미널의 pane 신원이 없을 때 reply 가 이 코드나 문구로 거부된다
const NO_PANE = ["stable_pane_required", "no stable pane identity"]
// 끝난 dispatch 에서 답할 후보로 보는 메시지 종류
const ASKS = new Set(["question", "escalation"])
// 새 메시지 제목에 쓰는 본문 첫 줄의 최대 글자 수
const SUBJECT_MAX = 120
// launch-worker 는 make-worktree 와 worker-start 를 각각 10분까지 기다린다. 시작 확인 시간 초과는 STALLED-START 와 1 로 알리고 재시도하지 않는다
const LAUNCH_MS = 3_600_000
const SETTING_KEYS = ["agent", "model", "effort"] as const
// 사람에게 다시 띄우라고 안내하는 명령. 실행 규칙의 꼴(node 와 경고 끄기, 절대경로)로 낸다
const LAUNCH_HINT = `node --disable-warning=ExperimentalWarning ${shQuote(scriptPath("launch-worker"))}`
type Json = Record<string, unknown>
type Settings = Record<string, unknown>

class OrcaFailed extends Error {
  rejected: boolean
  constructor(message: string, rejected = false) {
    super(message)
    this.rejected = rejected
  }
}

// Orca 가 요청을 보낸 뒤의 오류에 붙이는 글. 같은 runtime_unavailable 이라도 연결하지 못했으면 이 글이 없다
const MAYBE_APPLIED = "may already have taken effect"

// 글을 넣는 명령이 시간을 넘겼거나 이미 반영됐을 수 있는 오류로 끝나 갔는지 모른다. OrcaFailed 가 아니라서 거절을 받아 다시 보내는 자리들을 그대로 지나간다
class DeliveryUnknown extends Error {}

// 끝난 worker 에게는 글이 전달되지 않는다. 새 일을 줄 방법을 줄 끝에 붙인다
function endedLine(dispatch: string, status: string, noTerminal: boolean): string {
  return noTerminal
    ? `ENDED ${dispatch} ${status} no-terminal. 다음: 새 일이면 지시서를 써서 \`orch worker launch --spec <지시서> --worktree <폴더>\``
    : `ENDED ${dispatch} ${status}. 다음: 새 일이면 지시서를 써서 \`orch worker send --dispatch ${dispatch} --spec <지시서>\`. 막혔다는 보고에는 답하지 않는다`
}

// 짧은 출력(진입점의 orch worker send)의 줄 규칙. docs/features/orch/orch-cli/design.md 「짧은 출력 (PR2)」 의 worker send 행이다
const SHORT_RULES: Rule[] = [
  [/^replied: (\S+) 에 답했다 \((\S+)\)\. 끝난 dispatch 라 깨우지 않았다/, (m) => `REPLIED ${m[1]} ${m[2] === "None" ? "-" : m[2]} no-wake`],
  [/^replied: (\S+) 에 답했다 \((\S+)\)/, (m) => `REPLIED ${m[1]} ${m[2] === "None" ? "-" : m[2]}`],
  [/^sent: .* dispatch:(\S+) 에 새 메시지로 보냈다 \((\S+)\)/, (m) => `SENT ${m[1]} ${m[2] === "None" ? "-" : m[2]}`],
  [/^delivered: .*Orca 가 (\S+) 로 깨운다/, (m) => `DELIVERED ${m[1]}`],
  [/^relaunch: 끝난 (\S+) 의 터미널 (\S+) 에/, (m) => `RESUMED ${m[1]} ${m[2]}`],
  [/^relaunch: (.*)/, (m) => `NOTE ${oneLine(m[1])}`],
  [/^restart: (\S+) 을 닫고/, (m) => `RESTARTED ${m[1]}`],
  [/^ended: (\S+) 가 끝났(고|다)\(([^)]*)\)/, (m) => endedLine(m[1], m[3], m[2] === "고")],
  [/^(?:closed|retry|fallback|skipped|warning|note): (.*)/, (m) => `NOTE ${oneLine(m[1])}`],
  [/^(CLOUD-(?:SENT|FAILED|UNKNOWN|ENDED) .*)/, (m) => m[1]],
  [/^send-to-worker: (.*)/, (m) => `FAIL ${oneLine(m[1])}`],
]

// 함수로 부르기:
//     sendToWorker(args, { cwd, timeoutMs, short }) 는 CLI 와 같은 인자를 받아 이 프로세스 안에서 돌고, 자식으로 띄웠을 때의
//     종료 코드와 stdout, stderr 를 RunResult 로 낸다. 예전에 부르는 쪽이 자식에 주던 값을 그대로 받는다.
//       cwd        자식의 작업 폴더였다. 워크트리를 모를 때의 기준 폴더와 launch-worker 의 작업 폴더로 쓴다
//       timeoutMs  자식을 끊던 시간 제한이다. lib/proc.ts 의 withRunDeadline 으로 Orca 와 git, launch-worker 호출이 함께 쓴다.
//                  한도를 넘기면 자식을 끊었을 때처럼 124 와 timedOut 을 낸다
//       short      자식에 ORCH_OUTPUT=short 를 주던 호출(lib/distribution/relay.ts)이다. 부르는 프로세스의 짧은 출력 신호는 보지 않는다
//     부르는 동안 이 호출의 비동기 흐름에서 process.stdout, stderr 에 쓰는 글(보드, 이벤트, 메인 가드가 직접 쓰는 줄)도
//     결과로 모은다. 자식이 쓰던 줄이 부르는 쪽 로그로 새지 않고 예전처럼 결과에만 남게 하려는 것이다.
//     launch-worker 는 그대로 자식으로 띄우고 출력을 모은다.
//     124 이고 글을 넣는 명령이나 launch-worker 를 부르기 전에 시한이 끝난 것이 확실하면 unsent 를 붙인다. 이때만 다시 보내도 글이 두 번 가지 않는다.
// maybeSent 는 갔거나 갔을 수 있는 글과 다시 띄우기의 수다. 부르기 직전에 세고 확실히 거절되면 뺀다
type Call = { capture: boolean; short: boolean; settled: boolean; cwd: string; stdout: string; stderr: string; crossRun: boolean; noted: boolean; maybeSent: number }
const calls = new AsyncLocalStorage<Call>()

// 함수로 부른 보내기 가운데 Codex 주간 상한 때문에 거절한 dispatch. 할 일이 남지 않은 알림(settled)은 넣지 않는다
const capRefusals = new Set<string>()

export const noteCapRefusal = (dispatch: string): void => void capRefusals.add(dispatch)

export function takeCapRefusals(): string[] {
  const taken = [...capRefusals]
  capRefusals.clear()
  return taken
}

function current(): Call {
  const call = calls.getStore()
  if (!call) throw new Error("send-to-worker: 호출 문맥 밖에서 불렸다")
  return call
}

function out(line: string): void {
  const call = current()
  if (!call.capture) return emit(line, SHORT_RULES)
  if (!call.short) {
    call.stdout += `${line}\n`
    return
  }
  const shown = line.split("\n").flatMap((text) => shortLine(text, SHORT_RULES, false, false) ?? [])
  if (shown.length) call.stdout += `${shown.join("\n")}\n`
}

function err(line: string): void {
  const call = current()
  if (call.capture) call.stderr += `${line}\n`
  else process.stderr.write(`${line}\n`)
}

let streamsCaptured = false

// 함수로 부른 호출의 비동기 흐름에서 쓴 글만 그 호출의 결과로 돌린다. 나머지는 원래대로 쓴다
function captureStreams(): void {
  if (streamsCaptured) return
  streamsCaptured = true
  for (const [stream, key] of [
    [process.stdout, "stdout"],
    [process.stderr, "stderr"],
  ] as const) {
    const write = stream.write.bind(stream) as (...args: unknown[]) => boolean
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      const call = calls.getStore()
      if (!call?.capture) return write(chunk, ...rest)
      call[key] += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8")
      const done = rest.find((value) => typeof value === "function") as (() => void) | undefined
      done?.()
      return true
    }) as typeof stream.write
  }
}

function rows(value: unknown): Json[] {
  return Array.isArray(value) ? value.map((value) => objectOr(value)) : []
}

function workerOrcaJson(args: string[]): Json {
  return orcaJsonOrThrow(args, { failure: (message, structured) => new OrcaFailed(message, structured) })
}

// 글을 넣는 명령(send, reply). 갔는지 모르는 것을 거절과 나누려고 orcaJson 으로 부른다. 시간을 넘겨도 온전한 성공 응답이 있으면 보낸 것이다.
// 보낸 글에 든 말을 거절 이유로 읽지 않게 오류에서 인자를 뺀다
function deliverOrcaJson(args: string[]): Json {
  const command = args.slice(0, 2).join(" ")
  const call = current()
  // 시한이 끝났으면 run 이 띄우기 전에 던진다. 세기 전에 같은 판정을 해 보내지 않은 것으로 남긴다
  if (runDeadlineLeft() === 0) throw new RunDeadline()
  call.maybeSent += 1
  const r = orcaJson<unknown>(args)
  if (r.ok) return objectOr(r.data)
  const full = args.join(" ")
  const plain = (text: string) => text.replaceAll(full, command).replace(/\s+/g, " ")
  // Orca 의 `코드: 메시지` 가 맨 앞에 있으면 그것만, 없으면 전체를 한 줄로 낸다
  const reason = plain(r.error.split(`. orca ${full}`)[0])
  const why = r.timedOut
    ? "시간을 넘겨"
    : plain(r.error).includes(MAYBE_APPLIED) || /^(?:delivery_in_progress|agent_session_operation_unknown)\b/.test(reason)
      ? `실패했지만(${reason}) 이미 반영됐을 수 있어`
      : null
  if (why) throw new DeliveryUnknown(`orca ${command} 이 ${why} 글이 갔는지 모른다. 자동으로 다시 보내지 않는다. worker 화면을 확인한 뒤 필요할 때만 다시 보낸다`)
  if (r.rejected) call.maybeSent -= 1
  throw new OrcaFailed(`orca ${command} 실패: ${reason}`, r.rejected === true)
}

// 이 터미널이 코디네이터로 묶인 Run. 묶이지 않았거나 읽지 못하면 null 이다
function coordinatorRun(): string | null {
  const current = orcaJson<{ runId?: unknown }>(["orchestration", "run-current"])
  const id = current.ok ? objectOr(current.data).runId : null
  return typeof id === "string" && id ? id : null
}

type Described = { status: unknown; handle: string; worktree: string; runId: string; taskId: string; followUpOf: string; settings: Settings }

function worktreeOf(worker: Json): string {
  const options = objectOr(worker.startOptions)
  const id = String(worker.worktreeId || options.resolvedWorktreeId || options.worktree || "")
  return id.includes("::") ? id.slice(id.indexOf("::") + 2) : id.replace(/^path:/, "")
}

function describe(dispatchId: string): Described {
  const shown = workerOrcaJson(["orchestration", "worker-show", "--dispatch", dispatchId])
  const dispatch = objectOr(shown.dispatch)
  const worker = objectOr(shown.worker)
  const worktree = worktreeOf(worker)
  const handle = String(worker.agentTerminalHandle || dispatch.assigneeHandle || "")
  const options = objectOr(worker.startOptions)
  const launch = objectOr(options.launch)
  const settings: Settings = {}
  Object.assign(settings, objectOr(launch.requested))
  for (const [key, value] of Object.entries(objectOr(launch.effective))) if (value) settings[key] = value
  if (!settings.agent) settings.agent = options.agent
  return { status: dispatch.status, handle, worktree, runId: String(dispatch.runId || ""), taskId: String(dispatch.taskId || ""), followUpOf: String(dispatch.followUpOf || ""), settings }
}

// start 와 한 worker 로 이어진 dispatch 들. 후속 지시와 다시 띄우기는 띄우기 이력의 retry_of 에, 짧은 글로 생긴 dispatch 와 이어 띄우기는 연결 기록에 남아 함께 따라간다.
// ancestors 면 앞 dispatch 와 거기서 갈라진 것도 넣는다. tasks 는 이력이 아는 dispatch 의 Task 다. unread 는 빠진 것이 있을 수 있는 이유다
type Step = { before: string; after: string }
type Line = { dispatches: Set<string>; tasks: Map<string, string>; steps: Step[]; unread: string[] }

// steps 를 고정점까지 따라가 dispatches 에 더한다. ancestors 면 거슬러서도 따라간다
function followSteps(dispatches: Set<string>, steps: Step[], ancestors: boolean): void {
  for (let size = 0; size !== dispatches.size;) {
    size = dispatches.size
    for (const { before, after } of steps) {
      if (dispatches.has(before)) dispatches.add(after)
      else if (ancestors && dispatches.has(after)) dispatches.add(before)
    }
  }
}

function workerLine(repo: string, start: string, ancestors = false): Line {
  const line: Line = { dispatches: new Set([start]), tasks: new Map(), steps: [], unread: [] }
  const { dispatches, steps } = line
  let skipped = false
  try {
    for (const row of launchHistory(repo, () => (skipped = true))) {
      if (row.task) line.tasks.set(row.dispatch, row.task)
      if (row.retry_of) steps.push({ before: row.retry_of, after: row.dispatch })
    }
  } catch (e) {
    line.unread.push(`띄우기 이력을 읽지 못해 앞서 보낸 후속 지시가 아직 도는지는 확인하지 못했다: ${(e as Error).message}`)
  }
  if (skipped) line.unread.push("띄우기 이력에 손상된 줄이 있어 이어진 dispatch 를 모두 확인하지는 못했다")
  let broken: (string | null)[] = []
  try {
    const saved = dispatchLinks(repo)
    steps.push(...saved.links)
    broken = saved.broken
  } catch (e) {
    line.unread.push(`이어 띄운 기록을 읽지 못해 이어진 dispatch 가 아직 도는지는 확인하지 못했다: ${(e as Error).message}`)
  }
  followSteps(dispatches, steps, ancestors)
  // 거슬러 찾을 때는 손상된 줄의 앞 dispatch 를 아직 모르는 것일 수 있어 한 줄만 손상돼도 다 읽지 못한 것이다
  if (broken.some((before) => ancestors || before === null || dispatches.has(before))) line.unread.push("이어 띄운 기록에 손상된 줄이 있어 이어진 dispatch 를 모두 확인하지는 못했다")
  return line
}

// 같은 Task 나, 이 dispatch 에 보낸 글로 이어진 dispatch 의 Task 를 이어받아 살아 있는 다른 dispatch. 없으면 null.
// 끝난 dispatch 에 후속 지시를 보내면 Orca 가 그 세션을 새 터미널에서 다시 연다. 이미 이어 띄운 worker 가 있으면 한 세션이 두 터미널에서 돈다
function newerDispatch(repo: string, dispatchId: string, task: string): string | null {
  const live = (of: string): string | null => {
    const latest = objectOr(workerOrcaJson(["orchestration", "dispatch-show", "--task", of]).dispatch)
    return latest.id && latest.id !== dispatchId && ACTIVE.has(String(latest.status)) ? String(latest.id) : null
  }
  const own = task ? live(task) : null
  if (own) return own
  // 후속 지시마다 새 Task 가 생긴다
  const line = workerLine(repo, dispatchId)
  for (const reason of line.unread) err(`경고: ${reason}`)
  const tasks = new Set<string>()
  for (const dispatch of line.dispatches) {
    if (dispatch === dispatchId) continue
    let of = line.tasks.get(dispatch)
    // 짧은 글로 생긴 dispatch 는 이력에 없어 Task 를 모른다. Orca 에 묻는다
    if (!of) {
      try {
        const shown = describe(dispatch)
        if (ACTIVE.has(String(shown.status))) return dispatch
        of = shown.taskId
      } catch (e) {
        if (!(e instanceof OrcaFailed)) throw e
        if (!e.rejected) err(`경고: 이어 띄운 ${dispatch} 를 읽지 못해 아직 도는지는 확인하지 못했다: ${oneLine(e.message)}`)
      }
    }
    if (of && of !== task) tasks.add(of)
  }
  for (const of of tasks) {
    try {
      const newer = live(of)
      if (newer) return newer
    } catch (e) {
      if (!(e instanceof OrcaFailed)) throw e
      // 구조화된 거절은 Orca 가 이미 지운 Task 다. 이 확인은 보태는 것이라 읽지 못해도 보내기는 막지 않는다
      if (!e.rejected) err(`경고: 앞서 보낸 후속 지시의 Task ${of} 를 읽지 못해 아직 도는지는 확인하지 못했다: ${oneLine(e.message)}`)
    }
  }
  return null
}

// 끝난 dispatch 에 보내는 동안 이어 띄우기와 다시 띄우기를 막는다. 그 명령이 돌고 있거나 다른 dispatch 가 이어받았으면 이유를 내고 null 이다
function holdEnded(repo: string, dispatchId: string, task: string): (() => void) | null {
  const hold = holdFollowUp(repo, dispatchId)
  if (!hold.ok) {
    out(`send-to-worker: ${hold.reason}. 같은 세션이 두 터미널에서 돌지 않게 보내지 않았다. 다음: ${hold.next}`)
    return null
  }
  let newer: string | null
  try {
    newer = newerDispatch(repo, dispatchId, task)
  } catch (e) {
    hold.release()
    throw e
  }
  if (!newer) return hold.release
  hold.release()
  out(`send-to-worker: ${dispatchId} 의 Task 를 ${newer} 가 이어받아 일하고 있다. 같은 세션이 두 터미널에서 돌지 않게 보내지 않았다. --dispatch ${newer} 로 보낸다`)
  return null
}

// 그 Run 의 메시지. check --run 은 그 Run 의 코디네이터만 읽는다. 다른 Run 의 dispatch 거나 check 가 막히면
// 그 Run 의 메일함(inbox --terminal run:<run>)과 전체 inbox 를 읽는다. 호출한 쪽이 run_id 로 한 번 더 가린다
function runMessages(run: string, checks: string[][]): Json[] {
  if (!current().crossRun) {
    try {
      return checks.flatMap((args) => rows(workerOrcaJson(args).messages))
    } catch (e) {
      if (!(e instanceof OrcaFailed) || !CHECK_BLOCKED.some((code) => e.message.includes(code))) throw e
      noteOnce(`check --run ${run} 이 막혀 inbox 로 읽는다: ${oneLine(e.message)}`)
    }
  }
  return [...rows(workerOrcaJson(["orchestration", "inbox", "--terminal", `run:${run}`, "--limit", "200"]).messages), ...rows(workerOrcaJson(["orchestration", "inbox", "--limit", "200"]).messages)]
}

function noteOnce(text: string): void {
  const call = current()
  if (call.noted) return
  call.noted = true
  out(`note: ${text}`)
}

// reply 할 후보 메시지 id. 앞이 우선이다. heartbeat 는 뒤로 미루고, 답이 보이는 question 은 뺀다.
function candidates(dispatchId: string, handle: string, kinds?: Set<string>, run?: string): string[] {
  // 질문은 status/heartbeat 에 밀리지 않게 따로 읽는다. 전역 inbox 를 읽지 않는다.
  const history = run
    ? runMessages(run, [
        ["orchestration", "check", "--run", run, "--all"],
        ["orchestration", "check", "--run", run, "--all", "--types", "question,escalation"],
        ["orchestration", "check", "--run", run, "--peek", "--types", "question,escalation"],
      ])
    : rows(workerOrcaJson(["orchestration", "inbox", "--limit", "200"]).messages)
  const replies = [...new Set([`dispatch:${dispatchId}`, handle].filter(Boolean))].flatMap((terminal) =>
    rows(workerOrcaJson(["orchestration", "inbox", "--terminal", terminal, "--limit", "200"]).messages),
  )
  const messages = [...new Map([...history, ...replies].filter((m) => !run || !m.run_id || m.run_id === run).map((m) => [m.id, m])).values()]
  const fromWorker = (row: Json) => senderOf(row) === `dispatch:${dispatchId}` || (!!handle && senderOf(row) === handle)
  // 같은 thread 에 worker 가 아닌 쪽이 쓴 글이 있으면 그 question 은 이미 답했다
  const answered = new Set(messages.filter((r) => threadOf(r) && !fromWorker(r) && threadOf(r) !== r.id).map((r) => threadOf(r)))
  const mine = messages.filter((row) => {
    const owner = context(row)[1]
    // 터미널은 새 dispatch 가 이어 쓸 수 있다. 명시된 이전 dispatch 의 질문에는 답하지 않는다.
    if (owner && owner !== dispatchId) return false
    if (!fromWorker(row) && owner !== dispatchId) return false
    if (senderOf(row).startsWith("run:")) return false
    if (kinds && !kinds.has(String(row.type))) return false
    return true
  })
  // 미답변 질문을 먼저, 그다음 status, 마지막 heartbeat 순서다.
  const rank = (row: Json) => [ASKS.has(String(row.type)) ? 2 : row.type !== "heartbeat" ? 1 : 0, Number(row.sequence) || 0]
  mine.sort((a, b) => {
    const [ka, sa] = rank(a)
    const [kb, sb] = rank(b)
    return ka - kb || String(a.created_at || "").localeCompare(String(b.created_at || "")) || sa - sb
  })
  const latestAnswer = mine.findLastIndex((row) => ASKS.has(String(row.type)) && answered.has(String(row.id)))
  const pending = mine.filter((row, index) => !ASKS.has(String(row.type)) || (!answered.has(String(row.id)) && index > latestAnswer)).reverse()
  // 보드의 autoAlertKind 와 같이 자동 알림은 id 접두로 가린다. worker 가 같은 제목으로 보낸 막힘은 남긴다.
  const asks = pending.filter((row) => ASKS.has(String(row.type)) && !/^msg_(?:stop|chaterr)_/.test(String(row.id)))
  if (asks.length === 1) {
    const id = String(asks[0].id)
    out(`warning: --reply-to 를 생략했다. 미답변 질문·막힘 ${id} 가 하나 남아 있다. 답할 때는 orch worker send --dispatch ${dispatchId} --reply-to ${id} 를 쓰고, 별도 지시는 --no-reply 로 보낸다`)
  }
  return pending.map((row) => String(row.id))
}

function liveHandles(): Set<string> {
  // 잘린 목록에 없다고 닫힌 터미널로 보면 살아 있는 worker 옆에 새 터미널을 연다
  const got = workerOrcaJson(["terminal", "list", "--limit", "10000"])
  if (got.truncated) throw new OrcaFailed("터미널 목록이 잘렸다")
  return new Set(
    rows(got.terminals)
      .map((t) => String(t.handle || ""))
      .filter(Boolean),
  )
}

// `--from run:<run>` 을 붙여 보내고, consumer_fenced 로 거부되면 빼고 한 번 다시 보낸다. 보낸 메시지 id 를 낸다
function sendAsResult(base: string[], run: string): Json {
  let result: Json
  try {
    result = deliverOrcaJson([...base, ...(run && !current().crossRun ? ["--from", `run:${run}`] : [])])
  } catch (e) {
    if (!run || !(e instanceof OrcaFailed) || !e.message.includes(FENCED)) throw e
    out(`retry: --from run:${run} 이 ${FENCED} 로 거부돼 --from 없이 다시 보낸다`)
    result = deliverOrcaJson(base)
  }
  return result
}

function sendAs(base: string[], run: string): string {
  return sentId(sendAsResult(base, run))
}

const sentId = (result: Json): string => String(objectOr(result.message).id || result.messageId || result.id || "")

// inbox 에서 본 그 메시지의 종류. 못 찾으면 빈 문자열이다
function typeOf(msgId: string, run: string): string {
  const messages = run
    ? runMessages(run, [["orchestration", "check", "--run", run, "--all", "--types", "question,escalation"]])
    : rows(workerOrcaJson(["orchestration", "inbox", "--limit", "200"]).messages)
  const row = messages.find((m) => m.id === msgId)
  return String(row?.type ?? "")
}

// launch-worker 의 --limited-provider 가 받는 제공자
const LIMITED_PROVIDERS = new Set(["claude", "codex", "grok"])

// orch worker resume 이 받는 에이전트
const RESUMABLE = new Set(["claude", "codex"])

// 끝난 dispatch 의 터미널이 한도 화면일 때 할 일. relaunch 와 resume 은 completed 를 거절하고, continue 는 이 명령의 --spec 을 거쳐 같은 화면에서 다시 막힌다.
// 터미널을 닫으면 launch-worker 의 남은 터미널 검사를 통과하고, 같은 명령은 화면을 읽지 못해 그대로 보내므로 Orca 가 새 터미널을 연다
function endedLimitHelp(described: Described, spec: string): string {
  const agent = String(described.settings.agent ?? "")
  const worktree = described.worktree ? shQuote(described.worktree) : "<워크트리>"
  const skip = LIMITED_PROVIDERS.has(agent) ? ` --limited-provider ${agent}` : ""
  return (
    `먼저 orca terminal close --terminal ${described.handle} 로 닫는다. ` +
    `다음 제공자에 맡기려면 orch worker launch --spec ${shQuote(spec)} --worktree ${worktree}${skip} 로 새로 띄우고, 한도가 풀렸으면 같은 명령을 다시 부른다`
  )
}

// 지금 보내면 안 되는 화면이면 이유와 다음에 할 일, 보내도 되면 null 이다(머리 주석의 6). spec 은 끝난 dispatch 에 보낼 후속 지시서다
function screenBlock(dispatch: string, described: Described, spec: string | undefined): string | null {
  const { handle } = described
  if (!handle || handle.startsWith(STRUCTURED_PREFIX)) return null
  const read = orcaJson<Json>(["terminal", "read", "--terminal", handle, "--screen"])
  if (!read.ok) return null
  const lines = screenLines(objectOr(read.data))
  if (limitedScreen(lines)) {
    if (spec && !ACTIVE.has(String(described.status))) return `끝난 ${dispatch} 의 터미널이 사용 한도 화면이라 보내지 않았다. ${endedLimitHelp(described, spec)}`
    // resume 은 claude 와 codex 만 받는다(resume-worker.ts). 에이전트를 모르면 resume 이 띄운 기록으로 판정하게 그대로 안내한다
    const agent = String(described.settings.agent ?? "")
    const recovered =
      !agent || RESUMABLE.has(agent) ? `orch worker resume --dispatch ${dispatch} 로 이어 간다` : `orca terminal read --terminal ${handle} --screen 으로 확인하고 창을 닫은 뒤 다시 보낸다`
    return `${dispatch} 가 사용 한도 화면에서 멈춰 보내지 않았다. orch worker relaunch --dispatch ${dispatch} 로 다음 제공자에 넘긴다. 한도가 풀렸으면 ${recovered}`
  }
  const prompt = choicePrompt(lines)
  return prompt && `${dispatch} 가 선택 창(${prompt})에서 기다려 보내지 않았다. orca terminal read --terminal ${handle} --screen 으로 확인하고 창을 닫은 뒤 다시 보낸다`
}

// Codex worker 이고 주간 사용량이 설정 상한에 이르렀으면 이유와 다음에 할 일, 보내도 되면 null 이다(머리 주석의 6)
function capBlock(dispatch: string, described: Described): string | null {
  // 워크트리가 이 컴퓨터에 없으면 이 컴퓨터의 계정으로 도는 worker 가 아니다
  if (described.worktree && !existsSync(described.worktree)) return null
  const agent = String(described.settings.agent ?? "") || (readLaunch(mainCheckout(recordPlace(described.worktree)), dispatch)?.agent ?? "")
  const capped = agent === "codex" ? codexCapBlock() : null
  if (!capped) return null
  const release = `할 일이 끝난 worker 면 답하지 않고 orca orchestration worker-release --dispatch ${dispatch} 로 닫는다`
  const go = ACTIVE.has(String(described.status))
    ? `이어 갈 일이면 전할 말을 지시서의 재개 절에 적고 orch worker relaunch --dispatch ${dispatch} --working-ack 'Codex 주간 상한' 으로 다른 제공자에 넘긴다`
    : `이어 갈 일이면 후속 지시서를 써서 orch worker send --dispatch ${dispatch} --spec <지시서> 로 다시 부른다. 같은 워크트리에 다른 제공자로 뜬다`
  return `${dispatch} 는 Codex worker 이고 ${capped}. 깨우지 않으려고 보내지 않았다. ${release}. ${go}`
}

// 제목은 `answer: ` 와 본문 첫 줄이다. worker-ask 는 제목이 아니라 본문을 답으로 읽는다
function answerSubject(body: string): string {
  const first = Array.from(body.split("\n")[0].trim()).slice(0, SUBJECT_MAX).join("")
  return `answer: ${first}`
}

function reply(msgId: string, body: string, run: string, dispatchId: string): string {
  try {
    return sendAs(["orchestration", "reply", "--id", msgId, "--body", body, ...(run ? ["--run", run] : [])], run)
  } catch (e) {
    const noPane = (failure: unknown) => failure instanceof OrcaFailed && NO_PANE.some((text) => failure.message.includes(text))
    if (!noPane(e)) throw e
    // `--run` 과 `--from` 을 뺀 plain reply 는 같은 터미널에서도 받아들여진다(2026-11-02 실측). 질문이 바로 닫힌다
    if (run) {
      try {
        const result = deliverOrcaJson(["orchestration", "reply", "--id", msgId, "--body", body])
        out(`retry: reply 가 ${NO_PANE[0]} 로 거부돼 --run 과 --from 없이 다시 보냈다`)
        return String(objectOr(result.message).id || result.messageId || result.id || "")
      } catch (plain) {
        if (!noPane(plain)) throw plain
      }
    }
    if (typeOf(msgId, run) !== "question") throw e
    const base = ["orchestration", "send", ...(run ? ["--run", run] : []), "--type", "status", "--thread-id", msgId, "--to", `dispatch:${dispatchId}`, "--subject", answerSubject(body), "--body", body]
    const sent = sendAs(base, run)
    out(`fallback: reply 가 ${NO_PANE[0]} 로 거부돼 ${msgId} 스레드에 status answer 로 보냈다 (${sent || "None"})`)
    return sent
  }
}

function acknowledgeDecision(id: string, run: string, dispatch: string, handle: string, hold: string): number {
  const lock = join(machineDir(), "decision-ack-locks", hash(id))
  return withOwnerLock(lock, () => {
    const replies = [...new Set([`dispatch:${dispatch}`, handle].filter(Boolean))]
      .flatMap((terminal) => rows(workerOrcaJson(["orchestration", "inbox", "--terminal", terminal, "--limit", "200"]).messages))
      .filter((m) => threadOf(m) === id && m.id !== id && recipientOf(m) && recipientOf(m) !== `run:${run}`)
    if (replies.some((m) => !isDecisionAck(m.body))) return 3
    if (replies.length) return 0
    let sent: string
    try {
      sent = reply(id, DECISION_ACK, run, dispatch)
    } catch (e) {
      if (e instanceof OrcaFailed && [INACTIVE, ANSWER_CONFLICT, ANSWERED].some((reason) => e.message.includes(reason))) return 3
      throw e
    }
    try {
      recordWorkerHold(dispatch, hold)
    } catch (e) {
      out(`warning: 메시지는 전달했으나 대기 기록을 갱신하지 못했다: ${oneLine(String(e))}`)
    }
    out(`replied: ${id} 에 답했다 (${sent || "None"})`)
    return 0
  })
}

// reply 할 곳이 없을 때 그 dispatch 에 새 메시지로 보낸다. 제목은 본문 첫 줄이다
function sendNew(dispatchId: string, body: string, run: string): Json {
  const subject = Array.from(body.split("\n")[0].trim()).slice(0, SUBJECT_MAX).join("") || "코디네이터 후속 지시"
  const base = ["orchestration", "send", ...(run ? ["--run", run] : []), "--to", `dispatch:${dispatchId}`, "--subject", subject, "--body", body]
  return sendAsResult(base, run)
}

// id 의 질문이나 막힘을 보낸 dispatch 와 그 발신자. 찾지 못했거나 보낸 dispatch 가 적혀 있지 않으면 null 이다.
// 메일함에서 밀려난 것은 Run 의 질문 조회로, 다른 Run 의 것은 전체 메일함으로 찾는다. 읽지 못한 곳은 건너뛴다
function askerOf(id: string, run: string): { dispatch: string; sender: string } | null {
  const reads = [
    ...(run ? [["inbox", "--terminal", `run:${run}`, "--limit", "200"]] : []),
    ...(run && !current().crossRun ? [["check", "--run", run, "--all", "--types", "question,escalation"]] : []),
    ["inbox", "--limit", "200"],
  ]
  for (const read of reads) {
    let row: Json | undefined
    try {
      row = rows(workerOrcaJson(["orchestration", ...read]).messages).find((message) => message.id === id)
    } catch (e) {
      if (!(e instanceof OrcaFailed)) throw e
    }
    if (!row) continue
    const sender = senderOf(row)
    const dispatch = String(context(row)[1] ?? "") || (/^dispatch:(.+)$/.exec(sender)?.[1] ?? "")
    return ASKS.has(String(row.type)) && dispatch ? { dispatch, sender } : null
  }
  return null
}

// --reply-to 의 질문을 다른 worker 가 보낸 것이 확실하면 그 dispatch, 아니면 null 이다.
// 기록이나 Orca 의 followUpOf 로 이어진 dispatch 거나 Orca 의 Task 나 터미널이 같으면 같은 worker 다.
// 이어 띄운 기록을 다 읽지 못했거나 그 dispatch 의 조회가 실패했으면 확실하지 않아 경고하고 null 이다. Orca 가 지운 dispatch 는 남은 연결만으로 정한다
function foreignAsker(id: string, run: string, dispatchId: string, described: Described): string | null {
  const asker = askerOf(id, run)
  const { handle, taskId } = described
  if (!asker || [`dispatch:${dispatchId}`, handle].filter(Boolean).includes(asker.sender)) return null
  const line = workerLine(recordPlace(described.worktree), dispatchId, true)
  if (line.dispatches.has(asker.dispatch)) return null
  const unsure = (reason: string): null => {
    err(`경고: ${id} 를 보낸 ${asker.dispatch} 가 ${dispatchId} 와 같은 worker 인지 확인하지 못해 그대로 답한다: ${oneLine(reason)}`)
    return null
  }
  if (line.unread.length) return unsure(line.unread.join("; "))
  try {
    const shown = describeKept(asker.dispatch)
    if (shown && ((taskId && shown.taskId === taskId) || (handle && shown.handle === handle))) return null
    // 양쪽에서 이어진 dispatch 마다 어느 dispatch 의 후속인지 물어 기록에 없는 연결을 채운다. 지운 dispatch 에서 멈춘다
    const known = new Map<string, Described | null>([
      [dispatchId, described],
      [asker.dispatch, shown],
    ])
    const seen = new Set(known.keys())
    followSteps(seen, line.steps, true)
    // 도는 동안 더한 dispatch 도 이어서 돈다
    for (const dispatch of seen) {
      const before = (known.has(dispatch) ? known.get(dispatch) : describeKept(dispatch))?.followUpOf
      if (!before) continue
      line.steps.push({ before, after: dispatch })
      followSteps(seen, line.steps, true)
    }
    followSteps(line.dispatches, line.steps, true)
    if (line.dispatches.has(asker.dispatch)) return null
  } catch (e) {
    if (!(e instanceof OrcaFailed)) throw e
    return unsure(e.message)
  }
  return asker.dispatch
}

// Orca 가 이미 지웠으면 null 이다. 그 밖의 실패는 던진다
function describeKept(dispatch: string): Described | null {
  try {
    return describe(dispatch)
  } catch (e) {
    if (e instanceof OrcaFailed && e.rejected && / 실패: dispatch_not_found\b/.test(e.message)) return null
    throw e
  }
}

// 이미 답한 question 이면 다음 후보로 한 번만 더 시도한다. 답을 단 메시지 id 와 새 답의 id 를 낸다.
// 시도한 후보가 모두 이미 답한 question 이면 null 이다
// dispatch_inactive 로 거절되면 그 메시지를 닫은 질문으로 적고 null 이다. 같은 dispatch 의 다른 후보도 같은 이유로 거절된다
function replyFirst(targets: string[], body: string, run: string, dispatchId: string): { target: string; sent: string } | null {
  for (const [attempt, candidate] of targets.slice(0, 2).entries()) {
    try {
      return { target: candidate, sent: reply(candidate, body, run, dispatchId) }
    } catch (e) {
      if (!(e instanceof OrcaFailed)) throw e
      if (e.message.includes(INACTIVE)) {
        dismiss(candidate, INACTIVE)
        return null
      }
      if (!e.message.includes(ANSWERED) && !e.message.includes(ANSWER_CONFLICT)) throw e
      dismiss(candidate, ANSWER_CONFLICT)
      if (attempt === 1 || targets.length < 2) {
        out(`skipped: ${candidate} 는 이미 답한 question 이다`)
        return null
      }
      out(`skipped: ${candidate} 는 이미 답한 question 이라 다음 메시지에 답한다`)
    }
  }
  return null
}

// 답할 수 없는 메시지를 닫은 질문으로 적는다. 루프와 doctor 가 다시 알리지 않는다. 적지 못해도 보내기는 이어 간다
function dismiss(msgId: string, reason: string): void {
  try {
    dismissQuestion(msgId, reason)
    out(`closed: ${msgId} 는 ${reason} 로 답할 수 없어 닫은 질문으로 적었다. 루프가 다시 알리지 않는다`)
  } catch (e) {
    out(`send-to-worker: ${msgId} 를 닫은 질문으로 적지 못했다: ${(e as Error).message}`)
  }
}

// 자식의 출력을 이 프로세스의 stdout, stderr 로 그대로 흘리는 실행. 테스트가 withInherit 로 바꿔 넣는다
export type Inherit = (argv: string[], opts: { timeoutMs: number; env: Record<string, string> }) => Promise<{ code: number }>
let inherit: Inherit = runInherit

export async function withInherit<T>(fake: Inherit, action: () => Promise<T>): Promise<T> {
  const before = inherit
  inherit = fake
  try {
    return await action()
  } finally {
    inherit = before
  }
}

// 자식의 출력을 그대로 흘리고 종료 코드를 낸다. 짧은 출력이면 자식도 짧은 출력이다(lib/output.ts 의 shortEnv)
// 함수로 부르면 출력을 모아 그 호출의 결과에 더한다. 자식이 받던 짧은 출력 신호와 작업 폴더를 그대로 준다
async function passThrough(argv: string[], timeoutMs: number): Promise<number> {
  const call = current()
  if (runDeadlineLeft() === 0) throw new RunDeadline()
  call.maybeSent += 1
  if (!call.capture) return (await inherit(argv, { timeoutMs, env: shortEnv() })).code
  const done = await runAsync(argv, { timeoutMs, cwd: call.cwd, env: call.short ? { ORCH_OUTPUT: "short" } : {} })
  call.stdout += done.stdout
  call.stderr += done.stderr
  return done.code
}

// 후속 지시서는 같은 worker 의 설정을 이어 쓰므로 continuation 으로 검사한다. spec-line 과 같은 한 줄을 만든다.
function followUpSpec(file: string, repo: string, note = ""): { text: string; line: string; title: string } {
  const text = readFileSync(file, "utf8")
  const instruction = specInstruction(real(file), text, true)
  const spec = readSpecFrontmatter(text)
  autoStepNumberOf(text)
  const errors = selectionVerdict(text, repo, { launch: true, retry: true, continuation: true })
  if (errors.length) throw new Error(errors.join("; "))
  return {
    text,
    line: note ? `${instruction} ${note}` : instruction,
    title: (spec.format === "frontmatter" ? spec.title : /^#\s+(.+)$/m.exec(text)?.[1]) ?? "코디네이터 후속 지시",
  }
}

// 후속 지시서의 독립 검증. 보내기 전에 등록하고, 답을 받은 뒤 일을 맡은 dispatch 를 담당자로 적는다
type FollowUpVerification = { repo: string; branch: string; number: string }

function registerFollowUp(a: Args, prior: Described, text: string): FollowUpVerification | null {
  const repo = recordPlace(prior.worktree)
  const number = randomUUID()
  const done = registerSpec(repo, a.spec!, text, number, prior.worktree ? { terminal: prior.handle || null, worktree: prior.worktree } : undefined)
  if (!done) return null
  for (const warning of oldQueueWarnings(repo, done.branch, done.pr)) err(withNext(warning.text, warning.next))
  return done.verify ? { repo, branch: done.branch, number } : null
}

// 잠금과 기록을 둘 저장소의 폴더. 워크트리를 모르거나 없어졌으면 그 경로 아래에 쓸 수 없어 부른 쪽의 저장소를 쓴다.
// 잠금과 기록이 갈리면 다음 보내기가 앞서 보낸 지시를 찾지 못한다
const recordPlace = (worktree: string): string => (existsSync(worktree) ? worktree : current().cwd)

// 워크트리가 지금 연 브랜치. 브랜치를 적지 않은 검증 지시서의 기록에 쓴다. 비워 두면 어느 브랜치의 일이었는지 몰라 그 worker 의 결과를 받지 못한다
const workingBranch = (worktree: string): string => (worktree ? git(worktree, ["branch", "--show-current"]).stdout.trim() : "")

function assignFollowUp(verification: FollowUpVerification | null, worker: WorkerRef, ended: boolean): void {
  if (!verification) return
  try {
    assignRegistered(verification.repo, verification.branch, verification.number, worker, ended)
  } catch (e) {
    err(`send-to-worker: 독립 검증의 담당자를 적지 못했다: ${oneLine((e as Error).message)}`)
  }
}

// 검증 지시서가 아닌 후속 지시로 새 dispatch 가 생겼다. 앞 dispatch 가 진행 중인 검증을 맡고 있었으면 새 dispatch 로 바꾼다
function moveFollowUp(repo: string, from: string, to: WorkerRef): boolean {
  try {
    return moveAssignee(repo, from, to, { reopen: false })
  } catch (e) {
    err(`send-to-worker: 독립 검증의 담당자를 바꾸지 못했다: ${oneLine((e as Error).message)}`)
    return false
  }
}

// 끝난 dispatch 에 보낸 짧은 메시지가 새 dispatch 를 만들었다. 진행 중인 검증을 맡고 있었을 때만 담당자와 띄우기 기록을 새 dispatch 로 잇는다.
// 기록이 없으면 그 터미널이 부른 결과 기록을 교체된 옛 담당자의 것으로 보고 거절한다
function keepVerifier(from: string, dispatch: string, handle: string, repo: string): void {
  if (!dispatch || dispatch === from || !moveFollowUp(repo, from, { dispatch, terminal: handle })) return
  const prior = readLaunch(repo, from)
  if (!prior) return
  try {
    recordLaunch(repo, { ...prior, ...carriedNumber(prior), dispatch, terminal: handle })
  } catch (e) {
    err(`send-to-worker: 검증을 이어 맡은 ${dispatch} 를 기록하지 못했다: ${(e as Error).message}`)
  }
}

// 끝난 dispatch 에 보낸 글이 새 dispatch 를 만들었다. 검증을 맡았는지, 보드에 줄이 있는지와 상관없이 잇는다
function linkFollowUp(repo: string, from: string, dispatch: string): void {
  try {
    recordDispatchLink(repo, from, dispatch)
  } catch (e) {
    err(`send-to-worker: 새 dispatch ${dispatch} 의 연결 기록을 남기지 못했다: ${oneLine((e as Error).message)}`)
  }
}

// 지시서 없이 보낸 글의 영수증에 새 dispatch 가 있으면 앞 dispatch 에 잇고, 맡고 있던 검증도 넘긴다
function followReceipt(from: string, receipt: Json, described: Described): void {
  const repo = recordPlace(described.worktree)
  const dispatch = String(receipt.dispatchId || "")
  linkFollowUp(repo, from, dispatch)
  keepVerifier(from, dispatch, described.handle, repo)
}

async function recordFollowUp(a: Args, prior: Described, run: string, receipt: Json, spec: ReturnType<typeof followUpSpec>, verification: FollowUpVerification | null): Promise<number> {
  if (receipt.delivery === "delivered") {
    // 끝난 dispatch 의 터미널이 이어서 일한다. 그 dispatch 는 Orca 에서 계속 끝나 있어 표시를 붙인다
    assignFollowUp(verification, { dispatch: a.dispatch, terminal: prior.handle || null }, true)
    const sent = String(objectOr(receipt.message).id || receipt.messageId || receipt.id || "")
    out(`sent: 후속 Task 대신 dispatch:${a.dispatch} 에 새 메시지로 보냈다 (${sent || "None"})`)
    out(`delivered: Orca 가 ${sent || a.dispatch} 로 깨운다. delivery=delivered 이므로 새 Task 기록은 남기지 않는다`)
    return 0
  }
  const dispatch = typeof receipt.dispatchId === "string" ? receipt.dispatchId : ""
  const task = typeof receipt.taskId === "string" ? receipt.taskId : ""
  const uncertain = (reason: string) => {
    out(
      `note: 전송은 성공했지만 후속 Task 영수증을 확인하지 못했다: ${JSON.stringify({ delivery: receipt.delivery ?? null, dispatchId: dispatch, taskId: task })}. ${reason}. 중복 전송하지 말고 worker-show 로 확인한다`,
    )
    return 5
  }
  if (!["follow_up", "reopened", "started_fresh"].includes(String(receipt.delivery)) || !dispatch || !task) {
    return uncertain("영수증에 확인할 배정과 Task 가 없다")
  }
  let shown: Json | undefined
  if (receipt.delivery === "started_fresh") {
    try {
      shown = workerOrcaJson(["orchestration", "worker-show", "--dispatch", dispatch])
      const worktree = worktreeOf(objectOr(shown.worker))
      if (!prior.runId || prior.runId !== run || !prior.taskId || prior.taskId === task || !isAbsolute(worktree) || !isAbsolute(prior.worktree) || realPath(worktree) !== realPath(prior.worktree))
        return uncertain("앞 작업의 Run·Task·워크트리와 연결을 확인하지 못했다")
      const listed = workerOrcaJson(["orchestration", "task-list", "--run", run])
      if (followUpTaskSpec(listed.tasks, run, dispatch, task, a.dispatch, shown.dispatch) !== spec.line) return uncertain("앞 배정과 새 Task 의 지시가 맞는지 확인하지 못했다")
    } catch (error) {
      return uncertain(oneLine((error as Error).message))
    }
  }
  const repo = recordPlace(prior.worktree)
  linkFollowUp(repo, a.dispatch, dispatch)
  const inherited = readLaunch(repo, a.dispatch)
  const actual: Effective = { agent: null, model: null, effort: null }
  const apply = (settings: Json) => {
    for (const key of SETTING_KEYS) if (typeof settings[key] === "string" && settings[key]) actual[key] = settings[key] as string
  }
  apply(prior.settings)
  apply(inherited ?? {})
  apply(objectOr(inherited?.effective))
  let terminal: string | null = null
  try {
    shown ??= workerOrcaJson(["orchestration", "worker-show", "--dispatch", dispatch])
    apply(objectOr(objectOr(objectOr(objectOr(shown.worker).startOptions).launch).effective))
    terminal = String(objectOr(shown.worker).agentTerminalHandle || objectOr(shown.resource).terminalHandle || objectOr(objectOr(shown.worker).resource).terminalHandle || "") || null
    if (!terminal) throw new Error("새 터미널 handle 이 없다")
  } catch (e) {
    err(`send-to-worker: 새 dispatch ${dispatch} 의 터미널을 읽지 못해 빈 값으로 기록한다: ${(e as Error).message}`)
  }
  const choice = selectionsOf(spec.text)[0]
  if (SETTING_KEYS.some((key) => actual[key] && actual[key] !== (key === "effort" && choice[key] === "기본" ? null : choice[key]))) {
    out(`note: 지시서의 worker 선택과 실제 실행 설정이 달라 실제 값으로 기록한다: ${JSON.stringify(actual)}`)
  }
  let workId: string | undefined
  try {
    workId = assignedWorkId(repo, a.dispatch, inherited?.task ?? null)
  } catch (error) {
    err(`send-to-worker: 최초 배정 키를 확인하지 못했다: ${(error as Error).message}`)
  }
  const launch = {
    ...(workId ? { work_id: workId } : {}),
    ...(inherited?.main_guard ? { main_guard: inherited.main_guard } : {}),
    ...(a.notMain ? { not_main: a.notMain } : inherited?.not_main ? { not_main: inherited.not_main } : {}),
    dispatch,
    task,
    terminal,
    worktree: prior.worktree,
    run: run || null,
    spec: real(a.spec!),
    branch: branchesOf(spec.text)[0] ?? (verification ? workingBranch(prior.worktree) || inherited?.branch : null) ?? null,
    ...actual,
    effective: actual,
    ...(verification ? { verification: verification.number } : {}),
  }
  try {
    recordLaunch(repo, launch)
  } catch (e) {
    err(`send-to-worker: 후속 worker 기록을 쓰지 못했다: ${(e as Error).message}`)
  }
  if (verification) assignFollowUp(verification, { dispatch, terminal }, false)
  else moveFollowUp(repo, a.dispatch, { dispatch, terminal })
  // origin 은 이어 맡기기(lib/worker/continue-worker.ts)가 준 까닭이다. routing 기록이 이 dispatch 를 다시 띄운 것으로 세지 않고 앞 dispatch 에 PR 을 붙인다
  try {
    recordHistory(repo, { ...launch, at: new Date().toISOString(), title: spec.title, row: choice.row, retry_of: a.dispatch, ...(a.origin ? { origin: a.origin } : {}) })
  } catch (e) {
    err(`send-to-worker: 후속 worker 이력을 쓰지 못했다: ${(e as Error).message}`)
  }
  try {
    const id = specItemId(repo, spec.text)
    if (id) recordStepLaunch(repo, id, dispatch, launch.branch || null, autoStepNumberOf(spec.text))
  } catch (e) {
    err(`send-to-worker: 띄운 단계 기록을 남기지 못했다: ${(e as Error).message}`)
  }
  try {
    registerBoard(repo, a.spec!, prior.worktree, "", launch.branch || "", dispatch)
    const notice = launchBoardNotice(repo, spec.text)
    if (notice) err(notice)
  } catch (e) {
    err(`send-to-worker: 보드를 갱신하지 못했다: ${(e as Error).message}`)
  }
  try {
    await fire(
      "worker-launched",
      {
        worker: { task, dispatch, terminal, worktree: prior.worktree, spec: launch.spec },
        branch: launch.branch,
        ...actual,
      },
      { repo, base: (defaultBase(repo) || "").replace(/^origin\//, ""), run: run || null, out },
    )
  } catch (e) {
    err(`send-to-worker: worker-launched 를 내지 못했다: ${(e as Error).message}`)
  }
  out(`FOLLOW-UP ${a.dispatch} ${dispatch} ${task}`)
  return 0
}

type Args = {
  notMain?: string
  dispatch: string
  fixPr?: string
  takeOver: boolean
  hold?: string
  body?: string
  bodyFile?: string
  replyTo?: string
  noReply?: boolean
  spec?: string
  note?: string
  origin?: "returned" | "stopped"
  run?: string
  agent?: string
  model?: string
  effort?: string
}

function parse(argv: string[]): Args | "help" | null {
  const names = ["dispatch", "body", "body-file", "reply-to", "fix-pr", "hold", "spec", "note", "origin", "run", ...SETTING_KEYS]
  const options = {
    ...MAIN_GUARD_OPTIONS,
    ...Object.fromEntries(names.map((name) => [name, { type: "string" as const }])),
    "no-reply": { type: "boolean" as const },
    "take-over": { type: "boolean" as const },
    help: { type: "boolean" as const, short: "h" },
  }
  let values
  try {
    // `--body "-x"` 처럼 값이 - 로 시작해도 값으로 받는다.
    values = parseArgs({ args: expandArgs(argv, options, names), options }).values as Record<string, string | boolean | undefined>
  } catch (e) {
    err(usageError(SEND, `send-to-worker: ${(e as Error).message}`))
    return null
  }
  if (values.help) return "help"
  if (values["no-reply"] && values["reply-to"]) {
    err("send-to-worker: --no-reply 와 --reply-to 는 함께 주지 않는다")
    return null
  }
  if (!values.dispatch) {
    err(usageError(SEND, "send-to-worker: --dispatch 가 필요하다"))
    return null
  }
  if (values["fix-pr"] !== undefined && !/^[1-9][0-9]*$/.test(String(values["fix-pr"]))) {
    err("send-to-worker: --fix-pr 에는 PR 번호를 준다")
    return null
  }
  if (values["take-over"] && !values["fix-pr"]) {
    err("send-to-worker: --take-over 는 --fix-pr 과 함께 준다")
    return null
  }
  if (values.note && !values.spec) {
    err("send-to-worker: --note 는 --spec 과 함께 준다. 지시서 없이 보내는 글은 --body 다")
    return null
  }
  if (values.origin !== undefined && (!values.spec || !["returned", "stopped"].includes(String(values.origin)))) {
    err("send-to-worker: --origin 은 --spec 과 함께 returned 나 stopped 로 준다")
    return null
  }
  const text = (name: string) => values[name] as string | undefined
  const hold = text("hold")?.trim()
  if (hold === "") {
    err("send-to-worker: --hold 에는 대기 조건을 준다")
    return null
  }
  return {
    notMain: text("not-main"),
    dispatch: text("dispatch") as string,
    fixPr: text("fix-pr"),
    takeOver: values["take-over"] === true,
    hold,
    body: text("body"),
    bodyFile: text("body-file"),
    replyTo: text("reply-to"),
    noReply: values["no-reply"] === true,
    spec: text("spec"),
    note: text("note"),
    origin: text("origin") as Args["origin"],
    run: text("run"),
    agent: text("agent"),
    model: text("model"),
    effort: text("effort"),
  }
}

// 테스트는 같은 프로세스 실행기(tests/fixtures/github-memory-main.ts)로 부른다. 예상하지 못한 예외는 위로 던진다
// 호출 문맥 밖에서 부르면 CLI 처럼 출력을 그대로 낸다
export async function main(argv: string[]): Promise<number> {
  if (calls.getStore()) return send(argv)
  const cli: Call = { capture: false, short: short(), settled: false, cwd: process.cwd(), stdout: "", stderr: "", crossRun: false, noted: false, maybeSent: 0 }
  return calls.run(cli, () => send(argv))
}

// 클라우드 작업의 id 면 그 기록과 저장소. 이 저장소의 기록을 먼저 보고, 없으면 메인이 함께 맡은 저장소에서 찾는다. dispatch 는 찾지 않는다
function cloudWork(a: Args): { repo: string; row: CloudRecord } | null {
  if (a.dispatch.startsWith("ctx_")) return null
  try {
    const repo = mainCheckout(current().cwd)
    const own = cloudRecords(repo).find((row) => row.id === a.dispatch)
    if (own) return { repo, row: own }
    // 대기 항목의 id 는 UUID 다. 다른 꼴이면 담당 저장소를 읽지 않는다
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27}/.test(a.dispatch)) return null
    for (const place of coveredClouds(repo)) {
      const row = place.rows.find((one) => one.id === a.dispatch)
      if (row) return { repo: place.repo, row }
      if (place.error !== null) err(`warning: ${place.repo} 의 클라우드 작업 기록을 읽지 못해 거기서는 ${a.dispatch} 를 찾지 못했다: ${oneLine(place.error)}`)
    }
  } catch (error) {
    err(`warning: 클라우드 작업 기록에서 ${a.dispatch} 를 찾지 못했다: ${oneLine((error as Error).message)}`)
  }
  return null
}

function sendCloud(a: Args, { repo, row }: { repo: string; row: CloudRecord }, body: string): number {
  const allowed = new Set(["dispatch", "body", "bodyFile", "notMain"])
  // 진입점이 채운 --run 은 사람이 준 것이 아니다
  if (orchContext().run !== undefined) allowed.add("run")
  const wrong = Object.entries(a).flatMap(([name, value]) =>
    value === undefined || value === false || allowed.has(name) ? [] : [`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`],
  )
  if (wrong.length) {
    err(`send-to-worker: 클라우드 작업에는 ${wrong.join(", ")} 를 쓰지 않는다. --body 나 --body-file 로 보낸다`)
    return 2
  }
  if (!body.trim()) {
    err("send-to-worker: 보낼 글이 비었다")
    return 2
  }
  const guard = guardWrite(repo, "worker send", a.notMain)
  if (guard.code !== 0) return guard.code
  if (row.state === "ended") {
    out(`CLOUD-ENDED ${row.id} 끝난 작업이라 보내지 않았다(${row.note ?? "이유 모름"}). 새 일이면 지시서를 써서 orch worker launch 로 띄운다`)
    return 3
  }
  if (row.state === "starting") {
    out(`CLOUD-FAILED ${row.id} 시작하는 중이라 보내지 않았다. 상주 루프의 다음 틱 뒤에 다시 부른다`)
    return 1
  }
  const call = current()
  if (runDeadlineLeft() === 0) throw new RunDeadline()
  call.maybeSent += 1
  const { outcome, result } = sendOrder(repo, row, "main", body)
  if (outcome === "failed") call.maybeSent -= 1
  if (outcome === "sent") out(`CLOUD-SENT ${row.id} 세션에 보냈다. 답은 오지 않는다. 결과는 PR 과 세션 화면에서 본다`)
  else if (outcome === "failed") out(`CLOUD-FAILED ${row.id} ${result}`)
  else out(`CLOUD-UNKNOWN ${row.id} ${result}. 자동으로 다시 보내지 않는다. 세션 화면에서 글이 갔는지 본다`)
  return { sent: 0, failed: 1, unknown: 4 }[outcome]
}

// Orca 오류의 종료 코드(머리 주석의 4 와 5). 다른 예외는 그대로 던진다
function failedCode(e: unknown): number {
  if (!(e instanceof OrcaFailed) && !(e instanceof DeliveryUnknown)) throw e
  out(`send-to-worker: ${e.message}`)
  return e instanceof DeliveryUnknown ? 4 : 5
}

async function send(argv: string[]): Promise<number> {
  const a = parse(argv)
  if (a === null) return 2
  if (a === "help") {
    out(renderHelp(SEND))
    return 0
  }
  if (a.body && a.bodyFile) {
    err("send-to-worker: --body 와 --body-file 은 함께 주지 않는다")
    return 2
  }
  if (!(a.body || a.bodyFile || a.spec)) {
    err("send-to-worker: --body 나 --body-file 을 준다. 끝난 dispatch 를 이어 쓸 때만 --spec 으로 대신한다")
    return 2
  }
  let body = a.body ?? ""
  if (a.bodyFile) {
    try {
      body = readFileSync(a.bodyFile, "utf8").trim()
    } catch (e) {
      err(`send-to-worker: 본문 파일을 읽지 못했다: ${(e as Error).message}`)
      return 2
    }
  }
  const cloud = cloudWork(a)
  if (cloud) return sendCloud(a, cloud, body)

  let described: Described
  let run: string
  let alive: boolean
  let capped: string | null
  let spec: ReturnType<typeof followUpSpec> | undefined
  try {
    described = describe(a.dispatch)
    const mainGuard = guardWrite(mainCheckout(described.worktree || current().cwd), "worker send", a.notMain, { dispatch: a.dispatch, worktree: described.worktree })
    if (mainGuard.code !== 0) return mainGuard.code
    if (/\brebase\b|리베이스/i.test(body)) {
      err("WARN: 공통 지시서에 따라 이미 push 한 브랜치는 rebase 나 강제 push 없이 기준 브랜치를 merge 로 합친다.")
    }
    const { status, handle } = described
    const decisionAck = a.replyTo && isDecisionAck(body) ? a.replyTo : null
    if (decisionAck && !ACTIVE.has(String(status))) return 3
    if (a.hold && !ACTIVE.has(String(status))) {
      err("send-to-worker: --hold 에는 활성 worker 가 필요하다")
      return 2
    }
    if (a.fixPr && (!ACTIVE.has(String(status)) || !described.worktree)) {
      err("send-to-worker: --fix-pr 에는 워크트리가 있는 활성 worker 가 필요하다")
      return 2
    }
    body = withFollowUpTurn(body)
    run = described.runId || a.run || ""
    if (a.run && described.runId && a.run !== described.runId) out(`note: --run ${a.run} 이 아니라 ${a.dispatch} 가 속한 Run ${described.runId} 로 보낸다`)
    const own = coordinatorRun()
    const crossRun = (current().crossRun = !!run && !!own && own !== run)
    if (crossRun) out(`note: ${a.dispatch} 는 다른 Run ${run} 의 worker 다(이 코디네이터는 ${own}). 그 Run 으로 보내고 --from 은 붙이지 않는다`)
    capped = capBlock(a.dispatch, described)
    const live = ACTIVE.has(String(status))
    // 결정을 받았다는 답은 고칠 일이 아니다. 실제 답은 코디네이터가 따로 보낸다
    if (capped && live && !decisionAck && current().capture && !current().settled) capRefusals.add(a.dispatch)
    if (capped && (live || !a.spec)) {
      out(`send-to-worker: ${capped}`)
      return live ? 6 : 3
    }
    const blocked = live || a.spec ? screenBlock(a.dispatch, described, a.spec) : null
    if (blocked) {
      out(`send-to-worker: ${blocked}`)
      return 6
    }
    if (a.replyTo && body) {
      const asker = foreignAsker(a.replyTo, run, a.dispatch, described)
      if (asker) {
        out(
          `send-to-worker: ${a.replyTo} 는 ${a.dispatch} 가 아니라 ${asker} 가 보낸 질문이라 답하지 않았다. 그 worker 에게 답하려면 --dispatch ${asker} 로, ${a.dispatch} 에 보낼 지시면 --reply-to 대신 --no-reply 로 보낸다`,
        )
        return 5
      }
    }
    if (decisionAck) return acknowledgeDecision(decisionAck, run, a.dispatch, handle, a.hold ?? DECISION_HOLD)
    if (ACTIVE.has(String(status))) {
      if (!body) {
        err(`send-to-worker: ${a.dispatch} 는 아직 살아 있어(${pyStr(status)}) --spec 만으로는 보낼 글이 없다. ` + "--body 나 --body-file 을 준다. --spec 은 끝난 dispatch 를 이어 쓸 때만 쓴다")
        return 2
      }
      if (a.spec) out("note: 살아 있는 dispatch 에는 본문만 보낸다. --spec 은 끝난 dispatch 의 후속 지시에만 쓰므로 무시했다")
      const targets = a.noReply ? [] : a.replyTo ? [a.replyTo] : candidates(a.dispatch, handle, undefined, run)
      if (a.fixPr) {
        try {
          const converted = holdForFix(described.worktree, a.fixPr, a.dispatch, a.takeOver)
          out(converted ? `note: PR #${a.fixPr} 을 Draft 로 바꿨다` : `note: PR #${a.fixPr} 은 이미 Draft 다`)
        } catch (e) {
          err(`send-to-worker: 수정 요청을 보내기 전에 Draft 를 준비하지 못했다: ${(e as Error).message}`)
          return 1
        }
      }
      const replied = targets.length > 0 ? replyFirst(targets, body, run, a.dispatch) : null
      let wake: string
      if (replied) {
        out(`replied: ${replied.target} 에 답했다 (${replied.sent || "None"})`)
        wake = replied.sent || replied.target
      } else {
        // 답할 곳이 없다. worker 의 질문이 모두 이미 답해졌거나 worker 가 아직 아무것도 보내지 않았다
        const receipt = sendNew(a.dispatch, body, run)
        const sent = sentId(receipt)
        // 보내는 사이 worker 가 끝났으면 Orca 가 후속 Task 로 만든다
        followReceipt(a.dispatch, receipt, described)
        const why = a.noReply ? "--no-reply 로" : targets.length === 0 ? "보낸 메시지가 없어" : "후보가 모두 이미 답한 question 이라"
        out(`sent: ${why} reply 대신 dispatch:${a.dispatch} 에 새 메시지로 보냈다 (${sent || "None"})`)
        if (!sent) {
          out("send-to-worker: 새 메시지 id 를 받지 못해 깨우지 못했다")
          return 5
        }
        wake = sent
      }
      try {
        recordWorkerHold(a.dispatch, a.hold)
      } catch (e) {
        out(`warning: 메시지는 전달했으나 대기 기록을 갱신하지 못했다: ${oneLine(String(e))}`)
      }
      out(`delivered: Orca 가 ${wake} 로 깨운다. 터미널에 입력하지 않았다`)
      return 0
    }
    if (a.spec) {
      try {
        spec = followUpSpec(a.spec, described.worktree || current().cwd, a.note?.trim())
      } catch (e) {
        err(`send-to-worker: ${(e as Error).message}`)
        return 2
      }
      // 같은 대화를 이어 가는 worker 는 처음 받은 공통 지시서를 계속 쓴다. 없을 때만 새 worker 처럼 저장소 상태를 보고 합친다
      if (existsSync(described.worktree)) {
        const repo = mainCheckout(described.worktree)
        try {
          let common = receivedCommon(described.worktree, repo, a.spec)
          if (common === null) {
            const done = readCommonDocument(repo, { file: commonRefOf(a.spec, repo) })
            for (const warning of done.warnings) err(`경고: 공통 지시서: ${warning}`)
            if (done.errors.length) throw new Error(`공통 지시서: ${done.errors.join("; ")}`)
            common = writeWorkerCommon(described.worktree, done.text)
          }
          const worktree = described.worktree
          for (const { line, text } of besideWarnings(a.spec, repo, (rel) => existsSync(join(worktree, rel)))) err(`경고: ${basename(a.spec)}:${line}: ${text}`)
          spec.line = copiedWorkerSpecLine(spec.line, a.spec, repo, described.worktree, common).line
        } catch (e) {
          err(`send-to-worker: 후속 지시서를 준비하지 못해 보내지 않았다: ${(e as Error).message}`)
          return 1
        }
      }
      if (described.worktree) {
        const repo = mainCheckout(described.worktree)
        const artifacts = artifactInstruction(spec.text, repo, described.worktree, artifactBoardId(repo, spec.text, described.worktree))
        if (artifacts) spec.line += ` ${artifacts}`
      }
    }
    // 끝난 dispatch 라도 worker 가 보낸 question 과 escalation 이 남았으면 답을 단다. 깨울 worker 는 없다
    // 상한에 이른 Codex 는 답으로도 깨어나므로 답하지 않는다
    if (body && !capped) {
      const targets = a.noReply ? [] : a.replyTo ? [a.replyTo] : candidates(a.dispatch, handle, ASKS, run)
      const replied = targets.length > 0 ? replyFirst(targets, body, run, a.dispatch) : null
      if (replied) {
        out(`replied: ${replied.target} 에 답했다 (${replied.sent || "None"}). 끝난 dispatch 라 깨우지 않았다`)
        if (!a.spec) return 0
        body = ""
      }
    }
    // --spec 경로는 터미널이 닫혀 있어도 Orca 가 새 터미널로 다시 연다.
    if (a.spec && spec) {
      if (body) out("note: 끝난 dispatch 에는 --body 가 가지 않는다. 후속 지시는 --spec 지시서에 적어야 한다")
      const repo = mainCheckout(recordPlace(described.worktree))
      const release = holdEnded(repo, a.dispatch, described.taskId)
      if (!release) return 5
      try {
        let handed: string[]
        try {
          handed = await handToMac(repo, realPath(a.spec))
        } catch (e) {
          err(e instanceof CloudRefused ? `거부: ${e.message}` : `send-to-worker: 클라우드에서 도는 작업인지 확인하지 못해 보내지 않았다: ${(e as Error).message}`)
          return 1
        }
        let receipt: Json | null = null
        let verification: FollowUpVerification | null
        try {
          verification = registerFollowUp(a, described, spec.text)
        } catch (e) {
          err(`send-to-worker: 독립 검증을 등록하지 못해 보내지 않았다: ${(e as Error).message}`)
          return 1
        }
        const before = current().maybeSent
        try {
          if (!capped) receipt = sendAsResult(["orchestration", "send", ...(run ? ["--run", run] : []), "--to", `dispatch:${a.dispatch}`, "--subject", spec.title, "--body", spec.line], run)
        } catch (e) {
          if (current().maybeSent > before) await holdWaits(repo, realPath(a.spec), run)
          if (!(e instanceof OrcaFailed) || !e.rejected) throw e
          err(`send-to-worker: 후속 지시 전송이 거절돼 launch-worker 로 다시 띄운다: ${e.message}`)
        }
        if (receipt) {
          let code = 5
          try {
            code = await recordFollowUp(a, described, run, receipt, spec, verification)
          } finally {
            // 영수증이 불완전하거나 기록하다 시한이 끝나도 글은 갔다
            if (code !== 0) await holdWaits(repo, realPath(a.spec), run)
          }
          if (code === 0) for (const line of await dropHanded(repo, handed)) out(`note: ${line}`)
          return code
        }
      } finally {
        release()
      }
    }
    alive = handle ? liveHandles().has(handle) : false
  } catch (e) {
    return failedCode(e)
  }

  const { status, handle, worktree, settings } = described
  if (!alive && !a.spec) {
    out(
      `ended: ${a.dispatch} 가 끝났고(${pyStr(status)}) 터미널도 없다. ` + `후속 지시서를 써서 ${LAUNCH_HINT} --spec <지시서> --worktree ${worktree ? shQuote(worktree) : "<워크트리>"} 로 새로 띄운다`,
    )
    return 3
  }
  if (!a.spec && !body) {
    err("send-to-worker: 끝난 dispatch 에 보낼 글이 없다. --body 나 --body-file 을 주거나, 이어 쓸 후속 지시서를 --spec 으로 준다")
    return 2
  }
  if (!a.spec) {
    try {
      const screen = workerOrcaJson(["terminal", "read", "--terminal", handle, "--screen"])
      if (classify(screenLines(screen)) === "working") {
        const release = holdEnded(mainCheckout(recordPlace(worktree)), a.dispatch, described.taskId)
        if (!release) return 5
        let sent: string
        try {
          const receipt = sendNew(a.dispatch, body, run)
          sent = sentId(receipt)
          if (!sent && !receipt.dispatchId) {
            // SENT 줄을 내면 부른 쪽(lib/distribution/relay.ts)이 전한 것으로 적는다
            out(`send-to-worker: 새 메시지 id 를 받지 못해 끝난 ${a.dispatch} 에 갔는지 모른다. worker 화면을 확인한 뒤 필요할 때만 다시 보낸다`)
            return 5
          }
          // 잠금을 풀기 전에 이어야 다음 보내기가 새 dispatch 를 본다
          followReceipt(a.dispatch, receipt, described)
        } finally {
          release()
        }
        err(`send-to-worker: 지시서 없이 후속 Task 로 보냈으므로 띄우기 기록에 남지 않는다: ${a.dispatch}`)
        out(`sent: 닫힌 dispatch:${a.dispatch} 에 새 메시지로 보냈다 (${sent || "None"})`)
        return 0
      }
    } catch (e) {
      return failedCode(e)
    }
    out(`ended: ${a.dispatch} 가 끝났다(${pyStr(status)}). 닫힌 dispatch 에는 reply 가 가지 않는다. ` + `후속 지시를 지시서로 써서 --spec 으로 다시 부르면 터미널 ${handle} 을 이어 쓴다`)
    return 3
  }
  if (!worktree) {
    out(`send-to-worker: ${a.dispatch} 의 워크트리를 몰라 이어 띄우지 못한다`)
    return 1
  }
  // 이어 맡기기의 까닭은 다시 띄우는 길에서도 이력에 남긴다. routing 기록이 PR 을 앞 dispatch 에 붙인다
  const runArgs = run ? ["--run", run] : []
  // 까닭이 없으면 새 dispatch 를 앞 dispatch 에 잇기만 한다. 터미널이 닫혀 새로 띄우면 launch-worker 는 앞 dispatch 를 알 길이 없다
  const originArgs = a.origin ? ["--origin", a.origin, "--continued-from", a.dispatch] : ["--follows", a.dispatch]
  // 상한에 이른 Codex 의 터미널에는 잇지 않는다. 아래에서 닫고 새로 띄운다
  const reuse = alive && !capped
  if (capped) out(`note: ${a.dispatch} 의 Codex 세션을 깨우지 않고 새 worker 를 띄운다. Codex 주간 사용량이 설정 상한에 이르렀다`)
  if (!alive || reuse) out(reuse ? `relaunch: 끝난 ${a.dispatch} 의 터미널 ${handle} 에 새 Task 로 띄운다` : `relaunch: 끝난 ${a.dispatch} 의 터미널이 닫혀 같은 워크트리에 새 worker 를 띄운다`)
  const code =
    alive && !reuse
      ? 3
      : await passThrough(
          scriptCommand(launchWorker(), [
            "--spec",
            a.spec,
            "--worktree",
            worktree,
            ...runArgs,
            ...originArgs,
            ...(a.notMain !== undefined ? ["--not-main", a.notMain] : []),
            "--",
            ...(alive ? ["--terminal", handle] : SETTING_KEYS.flatMap((key) => (a[key] || settings[key] ? [`--${key}`, String(a[key] || settings[key])] : []))),
          ]),
          LAUNCH_MS,
        )
  if (code !== 3) return code === 0 ? 0 : 1
  // launch-worker 의 3 은 재사용 터미널의 agent_unconfigured 에만 쓴다.
  // 설정을 모르면 기존 터미널을 보존한다. 기본 모델로 바뀌는 일을 막는다.
  for (const key of SETTING_KEYS) if (a[key]) settings[key] = a[key]
  if (!settings.agent || !settings.model) {
    out("send-to-worker: 원래 실행 설정이 없다. --agent 와 --model 을 주면 새로 띄운다")
    return 1
  }
  // 새로 띄우는 worker 는 저장소 상태를 거친다. 막힐 저장소면 기존 터미널을 닫지 않는다
  const checked = readCommonDocument(mainCheckout(worktree), { file: commonRefOf(a.spec, mainCheckout(worktree)) })
  if (checked.errors.length) {
    for (const error of checked.errors) out(`send-to-worker: 새로 띄우지 못해 기존 터미널 ${handle} 을 그대로 둔다. 공통 지시서: ${error}`)
    return 1
  }
  try {
    // 그 사이 같은 터미널에 다른 dispatch 가 붙었으면 닫지 않는다.
    const current = workerOrcaJson(["orchestration", "worker-show", "--dispatch", a.dispatch])
    const resource = objectOr(current.terminalResource)
    if (resource.ownershipState === "user_owned" || resource.ownershipState === "released") {
      out(
        `send-to-worker: 사용자가 보유하거나 해제한 터미널(${resource.ownershipState})은 닫지 않는다. ` +
          "이 세션이 띄운 worker 의 터미널이 맞으면 화면을 확인한 뒤 코디네이터가 직접 닫고 새로 띄운다: " +
          `orca terminal read --terminal ${handle} 로 확인, orca terminal close --terminal ${handle} 로 닫기, ` +
          `${LAUNCH_HINT} --spec ${shQuote(a.spec)} --worktree ${shQuote(worktree)} (--terminal 없이) 로 띄우기`,
      )
      return 1
    }
    const owner = resource.ownerDispatchId
    if (owner && owner !== a.dispatch) {
      out("send-to-worker: 터미널 소유 dispatch 가 바뀌어 닫지 않는다")
      return 1
    }
    let cursor = ""
    const seen = new Set<string>()
    for (;;) {
      const fleet = workerOrcaJson(["orchestration", "worker-list", ...runArgs, ...(cursor ? ["--cursor", cursor] : [])])
      if (rows(fleet.workers).some((row) => row.agentTerminalHandle === handle && ACTIVE.has(String(row.dispatchStatus)))) {
        out("send-to-worker: 터미널에 활성 dispatch 가 있어 닫지 않는다")
        return 1
      }
      const page = objectOr(fleet.page)
      if (!page.hasMore) break
      cursor = String(page.nextCursor || "")
      if (!cursor || seen.has(cursor)) throw new OrcaFailed("worker-list 의 다음 페이지를 확인하지 못했다")
      seen.add(cursor)
    }
    closeTerminal(handle, { mode: "throw", failure: (message, structured) => new OrcaFailed(message, structured) })
  } catch (e) {
    if (!(e instanceof OrcaFailed)) throw e
    out(`send-to-worker: ${e.message}`)
    return 5
  }
  const fresh = ["--spec", a.spec, "--worktree", worktree, ...runArgs, ...originArgs, ...(a.notMain !== undefined ? ["--not-main", a.notMain] : []), "--"]
  for (const key of SETTING_KEYS) if (settings[key]) fresh.push(`--${key}`, String(settings[key]))
  out(`restart: ${handle} 을 닫고 같은 워크트리에 새 worker 를 띄운다`)
  return (await passThrough(scriptCommand(launchWorker(), fresh), LAUNCH_MS)) === 0 ? 0 : 1
}

// 붙잡고 알리는 데 쓰는 시간. 부른 쪽의 시한이 이미 끝났을 수 있어 따로 준다
const HOLD_WAITS_MS = 60_000

// 후속 지시가 갔는지 모르면 같은 지시서의 대기 항목을 자동으로 띄우지 않게 붙잡는다. 띄우면 이미 간 일을 새 worker 가 한 번 더 한다.
// 항목은 남기고, 확인한 뒤 버리거나 띄우는 명령을 코디네이터에게 한 번 알린다. CLI 는 출력으로, 함수로 부른 것은 부른 쪽이 출력을 버릴 수 있어 그 Run 에 알린다.
// 알리지 못하면 notifiedAt 을 비워 두어 상주 루프의 LAUNCH-WAIT-LONG 이 같은 명령을 한 번 알린다. 전송 결과를 바꾸지 않게 던지지 않는다
async function holdWaits(repo: string, spec: string, run: string): Promise<void> {
  const call = current()
  const same = (row: LaunchWait) => row.command === "launch" && row.spec === spec && !row.outcome
  try {
    if (!launchWaits(repo).some(same)) return
    await withRunDeadline(performance.now() + HOLD_WAITS_MS, async () => {
      const held = await editLaunchWaits(repo, (rows) =>
        rows.filter(same).map((row) => {
          if (row.claimedAt !== undefined) return { id: row.id, run: "", text: `대기 항목 ${row.id} 는 이미 띄우는 중이라 붙잡지 못했다. 같은 작업이 두 번 떴는지 worker 목록을 확인한다` }
          row.held = { at: Date.now(), reason: "후속 지시가 worker 에게 갔는지 몰라" }
          const text = heldText(repo, row)
          row.notifiedAt = call.capture ? null : Date.now()
          return { id: row.id, run: row.run ?? run, text }
        }),
      )
      const told: string[] = []
      for (const row of held) {
        out(`note: ${row.text}`)
        if (!call.capture || !row.run) continue
        try {
          sendNotice("LAUNCH-WAIT-UNKNOWN", null, `${row.id} ${spec}\n${row.text}`, row.run)
          told.push(row.id)
        } catch (e) {
          err(`경고: 붙잡은 대기 항목 ${row.id} 를 알리지 못했다. 상주 루프가 대신 알린다: ${oneLine((e as Error).message)}`)
        }
      }
      if (told.length) await editLaunchWaits(repo, (rows) => rows.filter((row) => told.includes(row.id)).forEach((row) => (row.notifiedAt = Date.now())))
    })
  } catch (e) {
    err(`경고: 같은 지시서의 대기 항목을 붙잡지 못했다. 자리가 나면 새 worker 가 뜰 수 있으니 \`orch worker wait-list --repo ${shQuote(repo)}\` 로 보고 뺀다: ${oneLine((e as Error).message)}`)
  }
}

// settled 는 worker 가 더 고칠 것이 없는 알림(머지됨)이라는 뜻이다. Codex 주간 상한으로 거절돼도 그 worker 를 다른 제공자로 바꾸지 않는다
export type SendOptions = { cwd?: string; timeoutMs: number; short?: boolean; settled?: boolean }

// 예전 자식은 cwd 에서 돌아 --spec 과 --body-file 의 상대 경로를 그 폴더에서 읽었다. 함수로 부를 때는 그 폴더 기준의 절대 경로로 바꾼다
function atCwd(args: string[], cwd: string): string[] {
  const files = ["--spec", "--body-file"]
  return args.map((arg, i) => {
    const flag = files.find((name) => arg.startsWith(`${name}=`))
    if (flag) return `${flag}=${resolve(cwd, arg.slice(flag.length + 1))}`
    return i > 0 && files.includes(args[i - 1]) ? resolve(cwd, arg) : arg
  })
}

// 머리 주석의 「함수로 부르기」. unsent 는 「함수로 부르기」 의 unsent 다
export type SentResult = RunResult & { unsent?: true }

export async function sendToWorker(args: string[], options: SendOptions): Promise<SentResult> {
  captureStreams()
  const call: Call = {
    capture: true,
    short: options.short === true,
    settled: options.settled === true,
    cwd: options.cwd ?? process.cwd(),
    stdout: "",
    stderr: "",
    crossRun: false,
    noted: false,
    maybeSent: 0,
  }
  const deadline = performance.now() + options.timeoutMs
  // 메인 가드의 우회 영수증은 자식 프로세스의 환경에만 남던 값이다. 부른 프로세스에 남기지 않는다
  const receipt = process.env[RECEIPT_ENV]
  let code: number
  try {
    code = await calls.run(call, () => withInProcessChild(() => withRunCwd(call.cwd, () => withRunDeadline(deadline, () => main(atCwd(args, call.cwd))))))
  } catch (e) {
    if (e instanceof RunDeadline) code = 124
    else {
      call.stderr += `send-to-worker: ${(e as Error)?.stack ?? String(e)}\n`
      code = 1
    }
  } finally {
    if (receipt === undefined) delete process.env[RECEIPT_ENV]
    else process.env[RECEIPT_ENV] = receipt
  }
  const timedOut = code === 124 || performance.now() >= deadline
  return { code: timedOut ? 124 : code, stdout: call.stdout, stderr: call.stderr, timedOut, ...(timedOut && call.maybeSent === 0 ? { unsent: true as const } : {}) }
}

// CLI 입구(orch worker send). 출력을 모으지 않고 이 프로세스의 stdout, stderr 에 낸다. 테스트는 이 함수를 부른다
export async function cliMain(argv: string[]): Promise<number> {
  const cli: Call = { capture: false, short: short(), settled: false, cwd: process.cwd(), stdout: "", stderr: "", crossRun: false, noted: false, maybeSent: 0 }
  try {
    return await calls.run(cli, () => withRepoReads(() => main(argv)))
  } catch (e) {
    calls.run(cli, () => err(`send-to-worker: ${(e as Error)?.stack ?? String(e)}`))
    return 1
  }
}

if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  cliMain(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
