import { MAX_REPLY_LIMIT, REPLY_LIMIT, replyCoverage } from "../../../skills/orch/scripts/core/question-reply-coverage.ts"
import { boardApprovalReader } from "../../../skills/orch/scripts/lib/board-queries/board-approval-view.ts"
import { boardSummaryReader } from "../../../skills/orch/scripts/lib/board-queries/board-refresh-view.ts"
import { readBoardWorkerList, readBoardWorkers } from "../../../skills/orch/scripts/lib/board-queries/board-worker-list.ts"
import { readBoardTerminals } from "../../../skills/orch/scripts/lib/board-queries/board-terminal-list.ts"
import { autoAlertKind, isQuestionCandidate, STOP_NOTES, stopReason as stopReasonOf } from "../../../skills/orch/scripts/lib/board-queries/board-question-alerts.ts"
import { BOARD_NAME, LEGACY_BOARD_FILES } from "../../../modules/work-board/locations.ts"
import { FOLDER_MARK, isWorkFolderName, NEW_FOLDER, OLD_FOLDER } from "../../../skills/orch/scripts/lib/work-folder.ts"
import { isBoardPriority } from "../../../modules/work-board/priority.ts"
import { answeringDispatches, boardActivity } from "../../../modules/work-board/activity.ts"
import { hasPrRows, prRowsOf, rowMerged, rowPaneText, rowViews, rowsProgress } from "../../../modules/work-board/pr-rows.ts"
import { linkedPrStatus, uniquePrRefs } from "../../../modules/work-board/pr-status.ts"
import { compareFosPluginVersions } from "../../../modules/kit/fos-plugin-version.ts"
import { boardFormatProblem } from "../../../modules/work-board/format.ts"
import { prNumbers as prNumberTexts } from "../../../skills/orch/scripts/core/board-pr-stages.ts"
import { itemById } from "../../../skills/orch/scripts/core/board-details.ts"
import { actionsIds, currentChecks, FAILED_CONCLUSIONS, FAILED_STATES } from "../../../skills/orch/scripts/core/checks.ts"
import { lastMove, STUCK_MS } from "../../../skills/orch/scripts/core/stuck-prs.ts"
import { normalizeLines, openPrRowTexts, parseStep, stepBody, stepPrNumbers, stepProgress, stepRows, stepRowsWithRaw, waitCauseGroups, waitCauses, waitReasons } from "./wait-reasons.js"
import { requestView } from "./request-tag.js"
import { parseStepMark } from "./step-marks.js"
import { PR_MS, createNetworkPoll } from "./network-poll.js"
import { comparedHere, failedToast, refreshLine, refreshToast } from "./refresh-line.js"
import { updateSchedules, visibleSchedules, sortSchedules, scheduleDays, scheduleParts, scheduleDetail, scheduleSoon } from "./schedules.js"
// 단계 줄과 대기 사유는 wait-reasons.js 가 갖는다. 이 창의 이름으로 불러 쓰던 곳(테스트, orch 훅)을 위해 다시 내보낸다
export { openPrRowTexts, parseStep, stepBody, stepProgress, stepRows, waitReasons } from "./wait-reasons.js"
/** @typedef {import('../../../types/index.d.ts').BoardSchedule} BoardSchedule */

// 저장소의 작업 현황을 창과 상태 줄에 보여 준다.
// 기준 저장소는 Claude 를 띄운 폴더(시작 폴더, startFolder)의 저장소다. 세션이 다른 저장소로 cd 해도 바뀌지 않는다.
// 두 곳에서 읽는다.
//   1. 수동 항목: 저장소의 board.json. 경로는 orch 와 같은 규칙(bin/board-file.ts, 명시 값 없이 finish.board 다음 기본 위치)으로 정한다.
//      그 명령이 실패하면 주 checkout 의 작업 폴더에서 읽는다(fallbackBoard). 옛 위치(LEGACY_BOARD_FILES)는 읽지 않고, 그 파일만 남았으면 옮길 자리를 알린다.
//      갱신은 플러그인의 bin/board.ts 가 한다.
//      형식은 modules/work-board/board.schema.ts 가 정한다. worker 없이 남은 단계의 경과 시간은 stepAt 으로 잰다.
//      issue 칸이 있으면 업무 칩 뒤에 「[이슈 #N 맡은 쪽]」 칩을 그린다(claimChip). claim, handoff 칸은 orch board claim, handoff 가 쓴다.
//      업무 칩은 표시 다음, 제목 앞에 있다. task-ref 는 글, task 는 링크이며 번호만 있으면 흐리게 보인다. 제목 안 번호는 바꾸지 않는다.
//      worktree 는 그 항목을 맡은 worker 의 워크트리 이름이다. 창이 그 worker 상태를 항목 아래에 붙인다.
//      workers 는 항목 아래 worker 줄 목록이다(modules/work-board/board.schema.ts 의 Worker). 창은 저장된 status 를 읽기만 하고 판정하지 않는다.
//        작업 중(working) 줄은 한 줄씩 「⚙ 역할 워크트리  PR #N CI …  Orca 상태」 로 그린다(리뷰·검증 줄의 PR 은 줄의 pr, 곧 대상 PR).
//        끊김(lost) 줄은 「⚠ 끊김 역할 워크트리」 로, 끝남(done) 줄은 「✓ 끝난 worker N」 한 줄로 묶는다. 접힌 항목은 끊기거나 멈춘 worker 의 수만 막대 줄에 적는다. 그 줄은 버튼이라 누르면 끝남 줄만 그 아래에 펼친다.
//        완료 항목은 작업 중 줄만 그린다. 작업 중 줄이 있으면 「worker 없음」 을 그리지 않는다.
//        workers 칸이 없는 옛 항목은 worktree 칸의 worker 하나를 붙인다(workerRowsFor).
//      status: decide(결정 필요), doing(진행 중), wait(대기), done(완료)
//      진행 표시줄은 번호로 시작하는 단계 줄(「1 …」, 「1. …」, done 값이 true 면 완료)을 세어 그린다.
//      details 에 단계 줄이 있으면 그것을, 없으면 next 의 줄을 센다. 참고 줄은 세지 않는다.
//      progress(「끝낸 단계/전체 단계」, 예: 7/10)가 있으면 그 값을 우선한다.
//      진행 중(doing) 항목들의 끝낸 단계 합 / 전체 단계 합을 전체 진행률로 그린다.
//      진행 중과 대기 항목은 접혀 제목, 막대 줄(대기 이유나 작업 중, 「자세히」), 「▶ 지금 단계」 만 보인다. 「자세히」 를 누르면 담당, PR, 단계, worker, 클라우드를 펼치고,
//      그 안의 요약 줄(「끝낸 단계 n개」, 「남은 단계 n개」, 「✓ 끝난 worker N」, 「☁ 클라우드 N개」)을 누르면 그 목록만 펼친다.
//      완료 칸은 기본으로 접혀 있고 눌러서 펼치고 접는다. 펼친 줄의 끝낸 줄은 취소선으로 보인다.
//   2. 실제 상태: orca orchestration(이 세션이 묶인 run 의 worker 와 답을 기다리는 질문)과 gh(열린 PR, CI).
//      결정 필요 상자에는 worker 의 question 과 worker 가 직접 보낸 escalation 만 넣는다. Orca 자동 알림(autoAlertKind)은 빼고,
//      그 worker 의 줄에 상태로 붙인다(docs/features/board/board-decision-box/spec.md).
//   3. 두레이 업무 알림은 읽지 않는다. 팀 비서가 맡는다(docs/features/board/layer-split/design.md 의 REQ1).
//   3-1. 머지 줄: 같은 플러그인의 bin/merge-queue.ts 출력. orch 설정, 상태 파일과 루프 로그에서 PR 마다 머지 가능 여부와 대기 이유를 읽고
//        gh 는 부르지 않는다. 열린 PR 상자의 PR 아래 한 줄로 붙인다. 큐를 쓰지 않는 저장소에서는 붙이지 않는다.
//        같은 출력의 verifications 는 독립 검증 판정이다. 큐를 쓰지 않는 저장소에서도 읽어, 검증을 기다리는 PR 을 「머지 가능」 으로 보이지 않는다(verificationOf).
//   3-1-1. 클라우드 작업: 같은 플러그인의 bin/cloud-sessions.ts 출력. orch 의 기록 파일과 대기 목록만 읽는다. 도는 작업도 기다리는 작업도 없으면 상자도 없다.
//          항목 아래 줄과 상자는 접혀 있다. 기한이 지난 작업, 시작하지 못해 되돌리는 작업, 루프가 더 보내지 않기로 한 작업은 접힌 제목에 「코디네이터가 처리 중 n」 으로 센다(cloudNeedsLook).
//          루프가 그 세션에 고치라고 보낸 기록(problems)으로 실패한 PR 이 고치는 중인지 막혔는지를 가린다(fixState).
//   3-2. 승인 대기: 훅의 파일 API 로 읽고 orch 가 해석한 열린 대기. 「승인 대기」 상자와 상태 줄의 「승인 n」 을 그리고,
//        사람이 「승인」, 「고쳐 달라」 를 누르면 bin/approvals.ts press 를 불러 orch 에 기록과 신호를 맡긴다.
//   3-3. 상태 동기화: orch 의 새로 고침 회차가 남긴 요약 파일(store/board/refresh-summary.json). 단축키 줄 위의 결과 줄이 이것만 읽어 한 시간 회차의 결과도 보인다.
//        「업무 상태 동기화」(u)는 bin/refresh.ts 로 회차를 바로 돌린다. 글은 refresh-line.js 가 갖는다.
//   4. 플러그인 버전: 이 mod 가 실린 설치본($.plugin.root)과 원격 main 의 커밋, plugin.json version 을 비교한다.
// 색은 상자마다 하나다. 진행 중 노랑, 대기 하늘색, 완료 초록, 클라우드 자주색이고 진행 막대는 그 상자의 색이다. 링크는 하늘색, PR 꼬리표는 자주색이다.
// 상태의 빨강은 아무도 고치지 않는 실패와 충돌, 막힘, 끊기거나 멈춘 worker 에만 쓴다. 고치는 중은 노랑이고 멈춘 클라우드 작업의 검사는 흐리다.
// 「지금 볼 것」 에는 사용자가 할 일만 둔다. 실패와 막힘은 열린 PR 과 클라우드 작업 상자에 수로만 세고 펼쳐야 빨갛게 보인다. STUCK_MS 넘게 손대지 못한 것만 한 줄로 올린다.
// 결정 필요와 real 쓰기 승인도 빨강이다. 먼저 볼 것은 색이 아니라 맨 위 상자와 굵은 글로 알린다.
// 파일과 로컬 명령은 계속 읽는다. 네트워크 조회는 network-poll.js 가 창 표시와 최근 입력, 조회별 주기로 제한한다.

const PANE = "work-board"
const SCHEDULES_REF = { plugin: "fos-skills", key: "board-schedules", id: "current" }
/** @type {BoardSchedule[]} */
let schedules = []

function sameSchedules(left, right) {
  const rows = Array.isArray(left) ? left : []
  return rows.length === right.length && rows.every((row, i) => row === right[i])
}

export async function watchSchedule($, e, next) {
  const result = await next(e)
  try {
    const at = await $.clock.now()
    let held
    try {
      held = await $.state.get(SCHEDULES_REF)
    } catch {
      const updated = updateSchedules(schedules, e, result, at)
      if (updated !== schedules) {
        schedules = updated
        $.ui.invalidate("ui.render")
      }
      return result
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const updated = updateSchedules(visibleSchedules(held.value, at), e, result, at)
      if (sameSchedules(held.value, updated)) break
      const saved = Number.isInteger(held.version) ? await $.state.set(SCHEDULES_REF, updated, { ifVersion: held.version }) : await $.state.set(SCHEDULES_REF, updated)
      if (saved.isSet) {
        schedules = updated
        $.ui.invalidate("ui.render")
        break
      }
      held = await $.state.get(SCHEDULES_REF)
    }
    const latest = updateSchedules(visibleSchedules(held.value, at), e, result, at)
    if (!sameSchedules(schedules, latest)) {
      schedules = latest
      $.ui.invalidate("ui.render")
    }
  } catch {
    /* 보드 상태 오류가 예약 도구의 결과를 바꾸지 않는다 */
  }
  return result
}

// PR 번호를 링크로 그릴 때 쓰는 저장소 주소. PR 조회 때 비어 있으면 orch 공유 캐시로 읽는다.
let repoUrl = ""

let repoUrlLoading = false

// 저장소 주소를 기다리지 않고 읽는다. 실제 상태 읽기를 늦추지 않으려는 것이다. 읽으면 창을 다시 그린다
function loadRepoUrl($) {
  if (repoUrl || repoUrlLoading) return
  repoUrlLoading = true
  github($, "url")
    .then((stdout) => {
      repoUrl = stdout.trim()
      if (repoUrl) $.ui.invalidate("ui.render")
    })
    .catch(() => {})
    .finally(() => {
      repoUrlLoading = false
    })
}

// 업무 주소 앞에 붙일 머리말. 두레이 주소면 「두레이」, 그 밖은 「업무」 다
export function taskTag(url) {
  return /(^|\.)dooray\.com$/.test(hostOf(url)) ? "두레이" : "업무"
}

function hostOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

// 항목의 pr 칸(숫자 하나나 「492, 495」 문자열)에서 PR 번호를 모두 뽑는다. orch 와 같은 규칙이라 「#49dfc2f9」, 「(v2)」 의 숫자는 번호가 아니다
export function prNumbers(value) {
  return [...prNumberTexts(value)].map(Number)
}

// 번호가 걸린 PR 줄의 저장소를 쓴다. 줄이 없거나 저장소가 비었으면 항목의 저장소를 쓴다.
function itemPrRepos(item, n, root) {
  const home = typeof item["feature-repo"] === "string" && item["feature-repo"] ? item["feature-repo"] : root
  const linked = prRowsOf(item).flatMap((row) => row.prs.filter((pr) => pr.number === n))
  return linked.length ? [...new Set(linked.map((pr) => (typeof pr.repo === "string" && pr.repo ? pr.repo : home)))] : [home]
}

// 어느 줄에도 이 저장소의 PR 번호로 연결되어 있지 않은가.
export function foreignPr(item, n, root) {
  return Boolean(root && !itemPrRepos(item, n, root).includes(root))
}

// 이 항목의 worker 줄과 요청문에서 찾아볼 열린 PR 목록. 다른 저장소의 것인 번호는 뺀다
export function ownPrs(item, prs, root) {
  if (!Array.isArray(prs)) return prs
  return prs.filter((pr) => !foreignPr(item, pr.number, root))
}

// 번호와 주소를 제목과 분리한 업무 칩. 도구 이름은 저장소 설정에서 받고 없으면 주소 호스트로 정한다.
export function taskChip(item, tool) {
  const ref = typeof item["task-ref"] === "string" && item["task-ref"] ? item["task-ref"] : ""
  const url = typeof item.task === "string" && /^https?:\/\//.test(item.task) ? item.task : ""
  if (!ref && !url) return null
  return { tag: (tool && tool.name) || (url ? taskTag(url) : "업무"), label: ref, href: url }
}

// 이슈를 연결한 항목의 맡은 쪽 칩. claim 칸(orch board claim 이 쓴 표시 글)을 그리고 이슈로 연결한다.
// 판정 전이라 claim 칸이 없으면 「확인 전」 으로 그린다. 이슈 칸이 없는 항목은 칩이 없다
export function claimChip(item) {
  const issue = typeof item.issue === "string" && item.issue.startsWith("https://github.com/") ? item.issue : ""
  if (!issue) return null
  const claim = typeof item.claim === "string" && item.claim ? item.claim : "맡은 쪽 확인 전"
  return { tag: "이슈 #" + issue.replace(/.*\//, ""), label: claim, href: issue }
}

let taskTool = { root: "", name: null }

async function loadTaskTool($, force = false) {
  const root = await boardRoot($)
  if (!force && taskTool.root === root) return
  taskTool = { root, name: null }
  if (!root) return
  try {
    const result = JSON.parse(await run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/task-tool.ts", "--repo", root]))
    if (taskTool.root === root) taskTool.name = typeof result.name === "string" ? result.name : null
  } catch {}
}

const FILE_MS = 5000
const LIVE_MS = 45000
const WORKING_FRAME_MS = 120
const WORKING_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"]
const INTERACTIVE_PANE_SURFACES = ["terminal", "desktop", "vscode"]
const COMMAND_TIMEOUT_MS = 20000
// orch 의 저장소 잠금 대기(최대 65초) 뒤 gh 가 끝날 시간도 확보한다.
const GITHUB_TIMEOUT_MS = 90000
// bin/worker-marks.ts 는 워크트리마다 파일을 훑는다
const MARKS_TIMEOUT_MS = 30000
const FEEDBACK_MS = 5 * 60 * 1000
// main 의 최신 커밋은 세션 시작, /board 열 때, 활성 상태에서 이 주기, 갱신 직후에 읽는다(D2).
const VERSION_MS = 30 * 60 * 1000
const VERSION_TIMEOUT_MS = 10000
// claude plugin update 는 저장소를 받아 캐시에 복사한다
const UPDATE_TIMEOUT_MS = 180000
const QUESTION_HISTORY_LIMIT = 100 // Orca check --all/--peek 의 고정 상한
// bin/github.ts 의 PR_LIMIT 와 같은 값. 그 파일은 node 모듈을 불러와 이 훅에서 import 하지 않는다
export const PR_LIMIT = 100
const PRS_SHOWN = 30 // 접힌 열린 PR 상자가 그리는 PR 수의 한도
const SELF_LIVE_MS = 60000 // 승인 대기가 있을 때 worker 터미널인지 다시 읽는 주기
const SELF_TIMEOUT_MS = 40000
const SELF_RETRY_MS = 10000 // worker 여부를 모를 때(조회 실패나 Orca 지연) 한 번 더 확인하기까지의 간격
// worker 조회 33초, 저장 잠금 5초, 발송 30초, 신호 확인 10초, 복구 잠금 5초를 모두 거치면 약 83초다. 여기에 여유를 더한다.
// 이보다 짧으면 기록을 쓴 뒤 창이 자식을 끊어 기록만 남는다
const PRESS_TIMEOUT_MS = 90000
// 회차를 시작해도 되는지 확인하는 50초와 회차의 30초(orch 의 board-refresh.ts)에 프로세스를 띄우는 여유를 더한다
const REFRESH_TIMEOUT_MS = 90000
const REAL_ARM_MS = 10000 // real 대기의 「승인」 을 처음 누른 뒤 다시 눌러야 하는 기한
const APPROVAL_OLD_MS = 24 * 60 * 60 * 1000
const APPROVAL_KINDS = { post: "글 등록", spec: "스펙 확인", step: "단계 진행 허락", real: "real 쓰기", command: "직접 실행" }
const SECTIONS = [
  { status: "decide", label: "결정 필요", color: "red", mark: "◆" },
  { status: "doing", label: "진행 중", color: "yellow", mark: "▶" },
  { status: "wait", label: "대기", color: "cyan", mark: "◇" },
  { status: "done", label: "완료", color: "green", mark: "✓" },
]

let board = null
let boardPath = ""
// 새 보드가 없고 옛 위치에 보드 파일이 남았을 때 { old: 옛 경로, fresh: 옮길 경로 }, 아니면 null
let legacyBoard = null
let raw = ""
let now = 0
let doneOpen = false // 완료 칸을 펼친다. 눌러서 펼치고 접는다. 창 메모리에만 둔다
let folded = new Set() // 접힌 보기에서 요약 줄을 눌러 펼친 목록. 「<항목 id>:<종류>」 (종류: detail, done, todo, workers, cloud). 열린 PR 의 나머지는 「live-prs:rest」, 클라우드 작업 상자는 「live-clouds:rows」, 항목에 안 붙은 worker 상자는 「live-workers:rows」 다. 창 메모리에만 둔다
let authorFilter = "" // a: 열린 PR 을 이 작성자의 것만 보인다. 빈 값은 전체다

// 실제 상태. 읽지 못한 원천은 error 에 이유를 남기고 나머지는 그린다.
// marks 는 bin/worker-marks.ts 의 판정(dispatch 에서 WorkerMark 로), movement 는 그 settings, alertNotes 는 worker 마다의 최근 자동 알림 글이다
// queue 는 bin/merge-queue.ts 의 출력(parseQueueView)이다. 읽지 못했으면 null 이고 이유는 errors.queue 다
// clouds 는 bin/cloud-sessions.ts 의 출력(parseCloudView)이다. 읽지 못했으면 null 이다
let live = { at: 0, runId: "", workers: null, questions: null, prs: null, marks: null, movement: null, queue: null, clouds: null, alertNotes: [], errors: {} }
let liveBusy = false
let liveRead = false // loadLive 가 한 번이라도 끝났는지. 그 전에는 지금 볼 것이 없다고 하지 않는다
let motionEnabled = false
let motionTimer
let motionFrame = 0
const networkPoll = createNetworkPoll()
let networkPaused = true
let prsReadAt = ""

let feedbackCount = 0
let feedbackBusy = false

let approvals = { open: [], error: "" }
let readApprovalView = null
// bin/approvals.ts self 의 결과. 한 번 worker 로 본 터미널은 계속 worker 로 둔다.
// late 는 worker 를 모르는(null) 까닭이 Orca 응답 지연(조회나 self 프로세스의 시간 초과)인지, ms 는 그 조회에 걸린 시간이다
let approvalSelf = { known: false, terminal: null, worker: null, late: false, ms: 0, detail: "" }
let approvalSelfRetried = false // 모름 뒤 짧은 간격의 다시 확인을 이미 걸었는지. 판정이 나면 푼다
let approvalSelfBusy = false
let approvalOrigin = "none" // 마지막 ui.press, ui.input 이벤트의 origin.kind. 나중에 확인할 기록이고 버튼을 막는 조건이 아니다
let armed = null // real 대기의 「승인」 을 처음 누른 { key, until }
let approvalForm = null // 글칸을 연 카드의 버전과 동작
const unsentNotes = new Map() // 보내지 못한 글. 열쇠는 approvalKey(대기, 동작)이고 그 글칸을 다시 그릴 때 넣는다
let approvalsRoot = "" // 승인 대기를 읽는 주 checkout
let approvalSelfFull = false // released 까지 읽은 전체 조회가 한 번 성공했는지. 그 전에는 --live 로 넘어가지 않는다
let approvalReaderSkips = 0 // 조회 준비가 실패한 동안 5초마다 다시 부르지 않고 열두 번에 한 번만 부른다
const pressing = new Map()

let summaryRoot = "" // 요약을 읽는 주 checkout
let readSummaryView = null
let summaryView = null // boardSummaryReader 의 답. 아직 읽지 않았으면 null 이다
let summaryBusy = false
let refreshing = false // u 로 누른 회차가 도는 중이다
let refreshFailure = null // 요약에 없는 실패. 형식은 refresh-line.js 의 머리 주석에 있다. 그 뒤에 끝난 회차가 있으면 보이지 않는다
const pressedRounds = new Set() // 이 창에서 누른 회차의 번호. 그 대조가 끝나면 한 번 더 알리고 지운다

// 플러그인 버전. install 은 설치본(installOf), latest 는 main 의 { commit, version } 이나 { error }, 아직 읽지 않았으면 undefined
let plugin = { name: "", repository: "", install: null, error: "", latest: undefined, installedNewer: "", reloadFailedVersion: "" }
let versionBusy = false
let updating = false
let reloadInFlight = false
let reloadQueuedVersion = ""

// ---- 외부 명령 출력을 그릴 값으로 바꾸는 순수 함수(테스트가 직접 부른다) ----

export function queryWorkers($, runId) {
  return readBoardWorkers(runId, (argv) => run($, argv))
}

// inbox 의 양방향 thread 기록으로 미답변 질문을 센다. read/ack 는 답변 여부가 아니다.
export function countQuestions(stdout, runId) {
  return parseQuestions(stdout, runId).length
}

// 깨진 JSON 이나 잘린 기록은 조회 오류로 보인다. 임의의 질문 수로 바꾸지 않는다.
// 질문의 thread 에 worker 쪽으로 간 메시지(받는 쪽이 있고 Run 이 아닌 것)가 있으면 답한 질문이다. 보낸 사람은 Run 이든 코디네이터 터미널이든 보지 않는다
// (이유는 docs/features/board/board-decision-box/spec.md 의 「결정 필요 수를 세는 기준」).
// ask 는 답을 받을 때까지 막혀 worker 하나에 열린 질문은 하나다. 그래서 같은 worker 의 질문은 가장 늦은 미답변 하나로 묶고 repeats 에 나머지 수를 둔다.
// worker 열쇠는 keyOf(m), 없으면 질문의 dispatch(payload.dispatchId, 없으면 `dispatch:` 를 뗀 발신자), 그것도 없으면 그 메시지 id(묶지 않음)다.
// 늦고 이른 것은 created_at 문자열로 비교하고, 같으면 입력 순서가 뒤인 것을 늦은 것으로 본다.
// shown(원본 메시지 → 참거짓)을 주면 보이는 미답변을 그것이 참인 것으로 줄인다. 답 기준선(가장 늦게 답한 질문)은 모든 질문에서 정한다.
// 턴 종료 알림은 답을 받았어도 질문의 답 기준선에 넣지 않는다. 그 밖의 자동 알림에 대한 답은 기준선에 넣는다.
export function parseQuestions(stdout, runId, keyOf = null, shown = null) {
  const data = JSON.parse(String(stdout).replace(/[\u0000-\u001f]/g, " "))
  if (data.ok === false) throw new Error("질문 기록 조회 실패")
  const rows = (data.result || data).messages
  if (!Array.isArray(rows) || rows.some((m) => !m || typeof m !== "object")) throw new Error("질문 기록을 읽지 못했어요")
  return pendingQuestions(rows, runId, keyOf, shown)
}

function pendingQuestions(rows, runId, keyOf = null, shown = null, grouped = true) {
  const messages = rows.filter((m) => !runId || m.run_id === runId)
  const answered = new Set(messages.filter((m) => m.thread_id && m.id !== m.thread_id && m.to_handle && m.to_handle !== "run:" + (runId || m.run_id)).map((m) => m.thread_id))
  const asked = [...new Map(messages.filter((m) => isQuestionCandidate(m) && m.id && m.to_handle === "run:" + (runId || m.run_id)).map((m) => [m.id, m])).values()].map((m, order) => {
    const payload = payloadOf(m)
    let dispatch = String(payload?.dispatchId || m.from_handle || "").replace(/^dispatch:/, "")
    let text = String(payload?.question || m.body || "")
    const key = (keyOf && keyOf(m)) || dispatch || "id:" + m.id
    return { id: m.id, type: m.type, dispatch, text: text.trim(), at: m.created_at || "", key, order, answered: answered.has(m.id), message: m }
  })
  const later = (a, b) => (a.at === b.at ? a.order > b.order : a.at > b.at)
  const groups = new Map()
  for (const q of asked) groups.set(q.key, [...(groups.get(q.key) || []), q])
  const pending = []
  for (const group of groups.values()) {
    const last = group.filter((q) => q.answered).reduce((a, b) => (!a || later(b, a) ? b : a), null)
    const open = group.filter((q) => !q.answered && (!last || later(q, last)) && (!shown || shown(q.message)))
    if (open.length === 0) continue
    if (!grouped) {
      pending.push(...open.map((q) => ({ ...q, repeats: 0 })))
      continue
    }
    const newest = open.reduce((a, b) => (later(b, a) ? b : a))
    pending.push({ ...newest, repeats: open.length - 1 })
  }
  return pending.sort((a, b) => a.order - b.order).map(({ id, type, dispatch, text, at, repeats }) => ({ id, type, dispatch, text, at, repeats }))
}

// Orca 가 worker 대신 만드는 자동 알림의 종류(stop, error)와 멈춤 보고의 worker 줄 글(STOP_NOTES)은
// skills/orch/scripts/core/stop-reports.ts 가 소유한다. 세션 마무리도 같은 판정으로 오류, 끊김 worker 를 가린다
export { autoAlertKind }

const notAutoAlert = (m) => !autoAlertKind(m)

// 자동 알림 하나를 worker 줄 글로. 오류는 「오류: <요약>」, 멈춤 보고는 STOP_NOTES 다. 글이 없으면 ''
export function alertNoteText(m) {
  const kind = autoAlertKind(m)
  if (kind === "error") return "오류: " + errorSummary(m)
  if (kind === "stop") return STOP_NOTES[stopReasonOf(m)] || ""
  return ""
}

// 계정 한도 문구. skills/orch/scripts/lib/worker/sessions.ts 의 LIMIT_LINE 과 같다
const LIMIT_LINE = /usage limit reached|you['’]ve hit your\b.*\blimit|^\s*you hit your (?:weekly|daily|monthly|usage) limit\b|^\s*request a limit increase from your\b|out of credits/imu

// 오류 알림의 요약. 분류어(계정 한도, 모델 용량 부족)나, 분류하지 못하면 오류 첫 줄이다(스펙 D14)
export function errorSummary(m) {
  const payload = payloadOf(m) || {}
  const body = String(m.body || "")
  const errorLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("Error:"))
  // 분류는 오류 글에만 한다. 본문 첫 줄의 task 제목에 든 낱말로 잘못 분류하지 않는다
  const said = [payload.error, payload.detail, errorLine].map((v) => String(v || "")).join("\n")
  if (payload.failureKind === "usageLimitReached" || LIMIT_LINE.test(said)) return "계정 한도"
  if (/at capacity|overloaded/i.test(said)) return "모델 용량 부족"
  const first = (text) =>
    String(text || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || ""
  return questionText(first(payload.error) || (errorLine ? errorLine.slice("Error:".length).trim() : "") || first(body), 80)
}

function payloadOf(m) {
  if (m.payload && typeof m.payload === "object" && !Array.isArray(m.payload)) return m.payload
  if (typeof m.payload !== "string") return null
  try {
    const parsed = JSON.parse(m.payload)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function messageRows(stdout) {
  const data = JSON.parse(stdout)
  if (data.ok === false) throw new Error("질문 기록 조회 실패")
  const rows = (data.result || data).messages
  if (!Array.isArray(rows) || rows.some((m) => !m || typeof m !== "object")) throw new Error("질문 기록을 읽지 못했어요")
  return rows
}

// 질문이 속한 dispatch id 는 payload.dispatchId, 없으면 from_handle 의 `dispatch:` 접두사다. 둘 다 없으면 null 이다.
function dispatchOf(m) {
  const payload = payloadOf(m)
  if (payload && payload.dispatchId) return String(payload.dispatchId)
  const from = String(m.from_handle || "")
  return from.startsWith("dispatch:") ? from.slice("dispatch:".length) : null
}

// 끝난 dispatch(worker-list 에서 dispatched 가 아닌 것)가 보낸 질문은 다른 경로로 처리됐으므로 세지 않는다.
// 닫힌 dispatch 는 inbox 에 답변이 남지 않아 답해도 줄지 않는다. active 는 살아 있는 worker 의 {id, terminal} 목록이고, null 이면 거르지 않는다.
// dispatch id 를 알 수 없는 질문은 발신 터미널 handle 이 살아 있는 worker 의 것일 때만 센다.
// 전체 inbox 대신 Run 의 질문 후보와 그 질문의 worker handle 만 읽는다.
// Orca 자동 알림(autoAlertKind)은 questions 에 넣지 않고 alerts 로 따로 낸다.
// 회신은 `dispatch:<그 worker 터미널의 지금 dispatch>` 로 가서 발신 터미널의 inbox 에 나오지 않는다.
// 그래서 질문마다 발신자, payload 의 dispatch, 그 질문이 붙은 살아 있는 worker 의 dispatch 를 읽는다.
export async function queryQuestions($, runId, active = null) {
  const history = messageRows(await run($, ["orca", "orchestration", "check", "--run", runId, "--all", "--types", "question,escalation", "--full", "--json"]))
  const unread = messageRows(await run($, ["orca", "orchestration", "check", "--run", runId, "--peek", "--types", "question,escalation", "--full", "--json"]))
  const ids = active && new Set(active.map((w) => w.id))
  const terminals = active && new Set(active.map((w) => w.terminal).filter(Boolean))
  const alive = (m) => {
    if (!active) return true
    const dispatch = dispatchOf(m)
    return dispatch ? ids.has(dispatch) : terminals.has(m.from_handle)
  }
  // 질문이 붙은 살아 있는 worker 의 id. 질문의 dispatch 가 살아 있으면 그것, 아니면 발신 터미널이 같은 worker 다
  const workerOf = (m) => {
    if (!active) return null
    const dispatch = dispatchOf(m)
    if (dispatch && ids.has(dispatch)) return dispatch
    const worker = active.find((w) => w.terminal && w.terminal === m.from_handle)
    return worker ? worker.id : null
  }
  const candidates = [
    ...new Map(
      [...history, ...unread].filter((m) => m.id && m.run_id === runId && m.to_handle === "run:" + runId && (m.type === "question" || m.type === "escalation") && alive(m)).map((m) => [m.id, m]),
    ).values(),
  ]
  const alerts = candidates.filter((m) => autoAlertKind(m))
  const questions = candidates.filter(isQuestionCandidate)
  const handlesOf = (m) => [...new Set([m.from_handle, dispatchOf(m) && "dispatch:" + dispatchOf(m), workerOf(m) && "dispatch:" + workerOf(m)].filter(Boolean))]
  const threads = new Set(questions.map((m) => m.id))
  const replies = []
  const byId = new Map(questions.map((m) => [m.id, m]))
  for (const question of questions) {
    if (handlesOf(question).length === 0) throw new Error("질문 발신자가 없어요")
  }
  const unresolved = () => pendingQuestions([...questions, ...replies], runId, workerOf, notAutoAlert, false).map((q) => byId.get(q.id))
  const coverage = replyCoverage(handlesOf, unresolved)
  for (const { handles, limit } of coverage.batches(questions)) {
    // 같은 단계에서는 네 개씩 조회해 프로세스 수를 제한한다.
    for (let i = 0; i < handles.length; i += 4) {
      const batches = await Promise.all(
        handles.slice(i, i + 4).map(async (handle) => {
          try {
            const rows = messageRows(await run($, ["orca", "orchestration", "inbox", "--terminal", handle, "--limit", String(limit), "--full", "--json"]))
            coverage.record(handle, limit, rows)
            return rows.filter((m) => threads.has(m.thread_id))
          } catch (error) {
            if (limit === REPLY_LIMIT) throw error
            return []
          }
        }),
      )
      replies.push(...batches.flat())
    }
  }
  const unverified = unresolved().filter(coverage.incomplete)
  // 답을 기다리는 worker. orch 루프의 askers(snapshot().pending) 와 같은 뜻이다. 턴만 끝낸 멈춤 보고는 세지 않는다.
  // 루프와 다른 점: 살아 있는 worker 의 질문(alive)만 본다. 끝난 dispatch 의 미답변 질문이 남은 터미널에 새 dispatch 가 붙으면
  // 루프는 그 새 worker 를 기다리는 것으로 보고 보드는 멈춤으로 볼 수 있다. 끝난 dispatch 의 답은 읽지 않으므로 맞출 수 없다
  const confirmed = (m) => !coverage.incomplete(m)
  const pending = pendingQuestions([...questions, ...replies], runId, workerOf, confirmed)
  const asking = [
    ...new Set(
      [...pendingQuestions([...questions, ...replies], runId, workerOf).map((q) => byId.get(q.id)), ...unverified]
        .flatMap((m) => (m ? [dispatchOf(m), m.from_handle, workerOf(m)] : []))
        .filter(Boolean),
    ),
  ]
  // worker 와 종류(오류, 멈춤 보고)마다 가장 늦은 자동 알림 하나. 같은 알림이 여러 번 와도 한 줄이다
  const notes = new Map()
  for (const m of alerts) {
    const text = alertNoteText(m)
    if (!text) continue
    const worker = workerOf(m) || dispatchOf(m) || m.from_handle
    const kind = autoAlertKind(m)
    const at = Date.parse(m.created_at || "") || 0
    const before = notes.get(worker + "\n" + kind)
    if (!before || at >= before.at) notes.set(worker + "\n" + kind, { worker, kind, at, text, reason: stopReasonOf(m) })
  }
  return {
    questions: pendingQuestions([...questions, ...replies], runId, workerOf, (m) => notAutoAlert(m) && confirmed(m)),
    unverified: unverified.length,
    alerts,
    asking,
    askingDispatches: pending.map((q) => workerOf(byId.get(q.id))).filter(Boolean),
    questionDispatches: new Map(questions.map((m) => [m.id, workerOf(m)]).filter(([, dispatch]) => dispatch)),
    notes: [...notes.values()],
    limited: history.length >= QUESTION_HISTORY_LIMIT || unread.length >= QUESTION_HISTORY_LIMIT,
  }
}

// 질문 본문을 창에 맞게 줄인다
export function questionText(text, limit = 400) {
  const flat = String(text || "")
    .replace(/\s+/g, " ")
    .trim()
  if (!flat) return "본문을 읽지 못했어요"
  return flat.length > limit ? flat.slice(0, limit - 1) + "…" : flat
}

// 사용자 결정 질문 형식(첫 줄 `결정:`, 줄 머리 `권장:`)이면 제목과 권장안을 꺼낸다. 아니면 null 이다.
// `결정:` 줄이 여럿이면(spec 인터뷰의 결정 블록 묶음) 첫 결정의 제목 뒤에 「외 N개」 를 붙이고 첫 권장안을 보인다.
export function decisionOf(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
  if (!lines[0] || !lines[0].startsWith("결정:")) return null
  const recommend = lines.find((line) => line.startsWith("권장:"))
  const first = lines[0].slice("결정:".length).trim()
  if (!first) return null
  const more = lines.filter((line) => line.startsWith("결정:")).length - 1
  const title = more > 0 ? `${first} 외 ${more}개` : first
  return { title, recommend: recommend ? recommend.slice("권장:".length).trim() : null }
}

// 열린 PR 목록에서 센 수. 목록이 조회 한도만큼 왔으면 빠진 PR 이 있을 수 있어 + 를 붙인다
// prs 는 작성자로 거르기 전의 전체 목록이다
export function prCount(count, prs) {
  return count + (prs.length >= PR_LIMIT ? "+" : "")
}

// 열린 PR 의 작성자 목록(가나다순, 중복 없음)
export function prAuthors(prs) {
  return [...new Set((prs || []).map((pr) => pr.author).filter(Boolean))].sort()
}

// 작성자 거르기의 다음 값. 전체(빈 값) → 작성자 가나다순 → 전체 로 돈다. 지금 값이 목록에 없으면 첫 작성자다
export function nextAuthor(prs, current) {
  const names = prAuthors(prs)
  return names[names.indexOf(current) + 1] || ""
}

// 지금 실행의 검사. 같은 검사를 다시 돌렸으면 마지막 것만 남긴다(orch 의 currentChecks).
// 창은 orch 와 달리 실행 목록을 읽지 않아, 취소된 옛 실행의 늦게 시작한 job 이 새 실행의 결과를 밀어낼 수 있다. run id 가 더 작은 실행에 밀린 결과는 도로 센다
function latestChecks(rollup) {
  const kept = currentChecks(rollup)
  const runId = (row) => actionsIds(row.detailsUrl)?.run
  const older = (a, b) => runId(a) < runId(b)
  const rows = Array.isArray(rollup) ? rollup.filter((row) => kept.includes(row) || (row && kept.some((one) => older(one, row) && !currentChecks([row, one]).includes(row)))) : kept
  return rows.filter((row) => !checkFailed(row) || !rows.some((other) => rerunOf(row, other)))
}

const checkResultOf = (check) => String(check.conclusion || check.state || "").toUpperCase()
const checkFailed = (check) => FAILED_CONCLUSIONS.includes(checkResultOf(check)) || FAILED_STATES.includes(checkResultOf(check))
const checkPassed = (check) => ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(checkResultOf(check))

// next 가 실패한 failed 를 같은 커밋에서 다시 돌리는 중인 검사인가. 그러면 앞 실패는 지난 결과라 세지 않는다.
// 같은 워크플로의 새 실행이거나, 같은 실행 안에서 다시 띄운 같은 이름의 job 이다. 모으는 검사는 다른 job 이 끝나야 다시 생겨 이름을 보지 않는다.
// 새 실행이 끝났으면 이름이 같은 결과만 앞 결과를 대신한다(currentChecks). 새 실행에 없는 검사의 실패를 숨기지 않으려는 것이다
function rerunOf(failed, next) {
  if (checkFailed(next) || checkPassed(next) || !failed.workflowName || next.workflowName !== failed.workflowName) return false
  const before = actionsIds(failed.detailsUrl)
  const after = actionsIds(next.detailsUrl)
  if (!before || !after) return false
  if (after.run !== before.run) return after.run > before.run
  return after.job > before.job && (next.name === failed.name || AGGREGATE_CHECKS.includes(failed.name))
}

// gh pr list --json 의 결과를 PR 한 줄씩으로 바꾼다.
export function parsePullRequests(stdout) {
  const rows = JSON.parse(stdout)
  return rows.map((pr) => {
    const checks = latestChecks(pr.statusCheckRollup)
    let pass = 0
    let fail = 0
    let pending = 0
    const failed = []
    const cancelled = []
    let failedAt = 0
    for (const check of checks) {
      if (checkPassed(check)) pass += 1
      else if (checkFailed(check)) {
        // fail 은 통과하지 못한 채 끝난 수라 취소도 센다(ciPassed). 이름은 실패와 취소를 나눈다
        fail += 1
        const names = checkResultOf(check) === "CANCELLED" ? cancelled : failed
        const name = String(check.name || check.context || "")
        names.push(name)
        const at = Date.parse(check.completedAt || check.startedAt || "")
        if (names === failed && at > 0 && neededChecks([name]).length > 0 && (!failedAt || at < failedAt)) failedAt = at
      } else pending += 1
    }
    const movedAt = lastMove(pr.updatedAt, checks, "")
    return {
      number: pr.number,
      author: (pr.author && pr.author.login) || "",
      title: pr.title || "",
      branch: pr.headRefName || "",
      draft: Boolean(pr.isDraft),
      merge: pr.mergeStateStatus || "",
      ...(pr.reviewDecision ? { review: pr.reviewDecision } : {}),
      pass,
      fail,
      pending,
      failed,
      cancelled,
      // 필요한 검사가 처음 실패한 시각(ms). 고치라고 보낸 기록이 이 실패의 것인지 가린다(fixState)
      ...(failedAt ? { failedAt } : {}),
      // 지금 커밋
      ...(pr.headRefOid ? { head: pr.headRefOid } : {}),
      // 누군가 마지막으로 손댄 시각(ms). PR 이 바뀌었거나 검사가 시작하거나 끝난 때다. orch 의 멈춘 PR 알림(core/stuck-prs.ts)과 같은 기준이다
      ...(movedAt === null ? {} : { movedAt }),
    }
  })
}

// 워크트리 이름이 브랜치 이름이거나 그 끝(<owner>/<워크트리>)인 PR 을 worker 에 붙인다. 이름이 똑같은 브랜치가 먼저다
export function prFor(worker, prs) {
  if (!worker.worktree || !Array.isArray(prs)) return null
  return prs.find((pr) => pr.branch === worker.worktree) || prs.find((pr) => pr.branch.endsWith("/" + worker.worktree)) || null
}

// 항목의 worktree 와 이름이 같은 worker 를 찾는다.
export function workerFor(item, workers) {
  if (!item || !item.worktree || !Array.isArray(workers)) return null
  return workers.find((worker) => worker.worktree === item.worktree) || null
}

// 어느 항목에도 붙지 않은 worker 만 고른다. 붙은 것은 done 이 아닌 항목의 worktree 와, 모든 항목(done 포함)의 작업 중 줄의 dispatch·worktree 다.
// 끝난 줄의 dispatch 도 붙은 것이다. 일을 마쳤는데 Orca 에 dispatch 가 열린 채 남은 worker 를 새 worker 로 보이지 않는다
export function unmappedWorkers(items, workers) {
  if (!Array.isArray(workers)) return workers
  const claimed = new Set(items.filter((item) => item.status !== "done" && item.worktree).map((item) => item.worktree))
  const dispatches = new Set()
  for (const item of items) {
    if (!Array.isArray(item.workers)) continue
    for (const row of item.workers) {
      if (!row || typeof row !== "object" || !["working", "done"].includes(row.status)) continue
      if (row.worktree && row.status === "working") claimed.add(row.worktree)
      if (row.dispatch) dispatches.add(row.dispatch)
    }
  }
  return workers.filter((worker) => !claimed.has(worker.worktree) && !dispatches.has(worker.id))
}

const ROLE_LABELS = { impl: "구현", follow: "후속", review: "리뷰", verify: "검증" }

// 항목 아래에 그릴 worker 줄들(at 순). workers 칸이 있으면 줄마다 Orca 의 살아 있는 worker 를 dispatch, 없으면 워크트리로 맞춰 live 에 붙인다(없으면 null).
// 칸이 없는 옛 항목은 worktree 칸의 worker 가 살아 있을 때만 줄 하나(legacy)를 만든다. 그래서 worker 가 없으면 지금처럼 idleView 를 그린다
export function workerRowsFor(item, workers) {
  if (!item) return []
  const list = Array.isArray(workers) ? workers : []
  if (Array.isArray(item.workers)) {
    return item.workers
      .filter((row) => row && typeof row === "object" && typeof row.worktree === "string")
      .map((row, index) => ({ row, index }))
      .sort((a, b) => String(a.row.at || "").localeCompare(String(b.row.at || "")) || a.index - b.index)
      .map(({ row }) => ({
        ...row,
        live: (row.dispatch && list.find((worker) => worker.id === row.dispatch)) || list.find((worker) => worker.worktree === row.worktree) || null,
      }))
  }
  const live = workerFor(item, workers)
  return live ? [{ role: "impl", worktree: item.worktree, status: "working", live, legacy: true }] : []
}

// 살아 있는 worker 를 막대 줄의 「확인할 worker」 로 셀 항목(항목에서 worker 배열로). worker 마다 셀 항목을 여기서만 정한다.
// 1. 보이는 항목의 작업 중 줄에 있으면 그 항목이다. 완료 칸의 항목은 접혀 있어 보이지 않는다
// 2. 끝난 줄의 dispatch 면 일을 마친 worker 다. dispatch 가 열린 채 남거나 뒤에 알림이 와도 세지 않는다
// 3. 그 밖에는 앞 일을 이어 맡은 worker 다. 같은 워크트리의 끝난 줄이 있는 진행 중이나 대기 항목 가운데 가장 늦게 끝난 하나에 센다
// cloudRows 는 완료로 적혔어도 클라우드가 일해 진행 중에 보이는 항목을 가린다
export function watchedWorkers(items, workers, marks = null, cloudRows = new Map()) {
  const all = items.flatMap((item) => workerRowsFor(item, workers).map((row) => ({ item, row, status: boardItemStatus(item, cloudRows) })))
  const found = new Map()
  for (const worker of Array.isArray(workers) ? workers : []) {
    const working = all.filter(({ row }) => row.status === "working" && row.live === worker)
    const ended = all.filter(({ row }) => row.status === "done")
    let owners = working.filter(({ status }) => status !== "done").map(({ item }) => item)
    if (owners.length === 0 && !ended.some(({ row }) => row.dispatch === worker.id)) {
      const before = ended.filter(({ row, status }) => row.worktree === worker.worktree && ["doing", "wait"].includes(status))
      const endedAt = ({ row }) => Date.parse(row.endedAt || "") || 0
      const last = before.length > 0 ? before.reduce((late, one) => (endedAt(one) > endedAt(late) ? one : late)) : null
      // dispatch 가 없는 옛 줄은 같은 worker 인지 바로 알 수 없다. 가장 늦게 끝난 줄이 그렇고, 그 뒤 파일과 커밋이 바뀐 적이 없으면 그 줄의 worker 로 본다
      const workedAt = marks?.[worker.id]?.workedAt
      const same = last && !last.row.dispatch && working.length === 0 && typeof workedAt === "number" && workedAt <= endedAt(last)
      if (last && !same) owners = [last.item]
    }
    for (const item of new Set(owners)) found.set(item, [...(found.get(item) ?? []), worker])
  }
  return found
}

// worker 줄 한 줄의 글: 「<역할> <워크트리>」 뒤에 PR 과 CI, ready 가 아닌 Orca 상태.
// PR 은 줄의 pr(리뷰·검증은 대상 PR)이 있으면 그 번호를 열린 PR 목록에서 찾고, 없으면 워크트리 이름으로 찾는다. 옛 줄(legacy)은 workerLine 과 같은 글이다
export function workerRowLine(row, prs) {
  if (row.legacy) return workerLine(row.live, prs)
  const own = prNumbers(row.pr).filter((number) => number > 0)
  const pr = own.length > 0 ? null : prFor({ worktree: row.worktree }, prs)
  const ownText = (number) => {
    const found = Array.isArray(prs) ? prs.find((one) => one.number === number) : undefined
    return "  PR #" + number + (found ? " " + checkSummary(found) : "")
  }
  const prText = own.length > 0 ? own.map(ownText).join("") : pr ? "  PR #" + pr.number + " " + checkSummary(pr) : ""
  const state = row.live && row.live.state && row.live.state !== "ready" ? "  " + row.live.state : ""
  return (ROLE_LABELS[row.role] || row.role || "worker") + " " + row.worktree + prText + state
}

// worker 한 줄: 워크트리, 붙은 PR 과 CI, ready 가 아닌 상태.
export function workerLine(worker, prs) {
  const pr = prFor(worker, prs)
  return (worker.worktree || worker.id) + (pr ? "  PR #" + pr.number + " " + checkSummary(pr) : "") + (worker.state && worker.state !== "ready" ? "  " + worker.state : "")
}

// 접힌 보기에 쓸 요약: 지금 단계 줄, 끝낸 단계 수, 지금 단계 뒤에 남은 단계 수
// 막대와 수가 맞도록 진행률을 세는 쪽의 단계 줄만 센다. 지금 단계가 다른 쪽에서 왔으면 남은 단계는 그쪽에서 센다
// progress(「N/M」, 항목의 progress 필드)를 주면 막대가 그 값을 쓰므로 수도 그 값에서 낸다
export function stepSummary(rows, progress) {
  const current = rows.find((row) => row.state === "now") || null
  const match = PROGRESS.exec(String(progress || ""))
  if (match && Number(match[2]) > 0) {
    const total = Number(match[2])
    const done = Math.min(Number(match[1]), total)
    return { now: current, done, todo: Math.max(0, total - done - (current && current.step ? 1 : 0)) }
  }
  const side = current ? current.counted : true
  return {
    now: current,
    done: rows.filter((row) => row.counted && row.step && row.state === "done").length,
    todo: rows.filter((row) => row.counted === side && row.state === "todo").length,
  }
}

// 요약 줄을 눌러 펼칠 줄. 번호 있는 단계 줄만이고 참고 줄은 빠진다(참고 줄은 foldedSteps 가 목록을 펼친 항목에서만 함께 그린다)
// 위아래는 지금 단계 줄보다 앞에 적혔는지 뒤에 적혔는지로 정한다(foldedSteps). 줄이 없으면 그 요약은 버튼이 아니다
export function foldLists(rows) {
  return {
    done: rows.filter((row) => row.step && row.state === "done"),
    todo: rows.filter((row) => row.step && row.state === "todo"),
  }
}

// 단계 줄의 표시 칸 폭과 그 칸에 그릴 표시. 본문의 앞 표시(✓ [x] [ ] ▶ ◇)는 이 칸으로 옮긴다
export const STEP_MARK_WIDTH = 2
// 접힌 항목의 막대 칸 폭. 「██████████ 12/14 (86%)」 가 들어간다. 「100/100 (100%)」 처럼 넘치면 괄호 안 퍼센트를 뺀다
const BAR_CELL = 23
// 예약 줄의 시각 칸 폭. 「19:04」 뒤에 세 칸을 띄운다
const SCHEDULE_CELL = 8

export function stepMark(row) {
  return row.state === "done" ? "✓" : row.state === "now" ? "▶" : " "
}

const PROGRESS = /^\s*(\d+)\s*\/\s*(\d+)\s*$/

// progress 가 「N/M」 이면 그 값을, 아니면 details 의 단계, 그것도 없으면 next 의 줄을 센다. 없으면 null
export function itemProgress(item) {
  const match = PROGRESS.exec(String(item.progress || ""))
  if (match && Number(match[2]) > 0) return Math.min(Number(match[1]), Number(match[2])) + "/" + Number(match[2])
  if (hasPrRows(item)) {
    // 보드 명령(board.ts 의 progressOf)과 같게 센다. 숨긴 자동 단계 줄은 빼고, 묶어 보이는 머지된 줄도 PR 수만큼 센다
    const steps = stepRows(item).filter((row) => row.step && row.counted)
    const [merged, rows] = rowsProgress(item)
    return steps.filter((row) => row.state === "done").length + merged + "/" + (steps.length + rows)
  }
  return stepProgress(item.details) || stepProgress(normalizeLines(item.next))
}

// ---- PR 줄 ----

// 화면에 그릴 PR 줄. 머지된 줄이 둘 이상이면 한 줄로 묶여 맨 앞에 오고, 나머지는 표 순서다(modules/work-board/pr-rows.ts 의 rowViews). 줄의 글은 rowPaneText 가 낸다
// state 는 단계 줄과 같은 낱말이다: done(머지됨), todo(차례 전), now(그 밖의 미머지 줄)
export function prRowLines(item) {
  return rowViews(item).map((view) =>
    view.kind === "merged-group"
      ? { key: "merged", id: null, text: view.text, state: "done" }
      : { key: view.row.id, id: view.row.id, text: rowPaneText(view.row), state: rowMerged(view.row) ? "done" : view.row.status === "차례 전" ? "todo" : "now" },
  )
}

// 활동 판정(modules/work-board/activity.ts)에 넘길 PR 줄. 큐는 이 창의 저장소에서만 읽으므로 줄의 미머지 PR 가운데 저장소가 root 이거나 비어 있는 것만 넘긴다.
// root 를 모르면 이 보드의 줄을 모두 넘긴다
export function activityPrRows(item, root) {
  return prRowsOf(item).map((row) => ({ id: row.id, open: !rowMerged(row), prs: row.prs.filter((pr) => !pr.merged && (!pr.repo || !root || pr.repo === root)).map((pr) => pr.number) }))
}

// PR 줄을 끼울 자리. 스펙과 설계 단계 줄 가운데 마지막 줄의 순서다(stepRows 의 인덱스). 없으면 -1 이라 맨 앞이다
const DESIGN_STAGE = /^\d+[.)]?\s+(?:\[[^\]]*\]\s+)?기능 (?:spec|technical-design)(?:\s|:|$)/

export function prRowsAfter(rows) {
  return rows.reduce((last, row, at) => (row.step && DESIGN_STAGE.test(stepBody(row.text)) ? at : last), -1)
}

// 진행 중 항목들의 끝낸 단계 합과 전체 단계 합. missing 은 진행률이 없는 진행 중 항목 수다
export function overallProgress(items, cloudRows = new Map()) {
  let done = 0
  let total = 0
  let missing = 0
  for (const item of items.filter((row) => boardItemStatus(row, cloudRows) === "doing")) {
    const match = PROGRESS.exec(itemProgress(item) || "")
    if (!match) missing += 1
    else {
      done += Number(match[1])
      total += Number(match[2])
    }
  }
  return { done, total, missing }
}

// 「7/10」 을 진행 표시줄 한 줄로 바꾼다. 형식이 틀리면 null.
export function progressBar(progress, width = 20) {
  const match = PROGRESS.exec(String(progress || ""))
  if (!match) return null
  const total = Number(match[2])
  const done = Math.min(Number(match[1]), total)
  if (total <= 0) return null
  const filled = Math.round((done / total) * width)
  return "█".repeat(filled) + "░".repeat(width - filled) + " " + done + "/" + total + " (" + Math.round((done / total) * 100) + "%)"
}

// PR 한 줄의 CI 요약.
// 머지에 필요 없는 검사. 이것만 실패한 UNSTABLE 은 머지 가능으로 본다(pr-merge 스킬의 규칙)
const OPTIONAL_CHECKS = ["claude-review"]
// 다른 검사의 결과를 모으기만 하는 검사. 이름으로만 알아본다. 검사 하나가 정말 실패해도 나머지가 취소될 수 있어, 실패와 취소의 수로 추측하지 않는다
const AGGREGATE_CHECKS = ["required"]

const neededChecks = (names) => (names || []).filter((name) => !OPTIONAL_CHECKS.includes(name))

// 머지에 필요한 검사의 결과. failed 는 실패로 보일 검사 이름이고, stopped 는 실패 없이 취소되어 다시 돌려야 하는지다.
// 모으는 검사만 실패했고 취소가 있으면 멈춤이다. 취소가 없으면 이유를 모르므로 실패다
function checkResult(pr) {
  const failed = neededChecks(pr.failed)
  const own = failed.filter((name) => !AGGREGATE_CHECKS.includes(name))
  if (own.length > 0) return { failed: own, stopped: false }
  return neededChecks(pr.cancelled).length > 0 ? { failed: [], stopped: true } : { failed, stopped: false }
}

// 「✗ 실패 quality, lint 외 3」. 이름은 둘까지 적는다
export function failText(names) {
  const unique = [...new Set(names)]
  const shown = unique.slice(0, 2).filter(Boolean).join(", ")
  return ["✗ 실패", shown, unique.length > 2 ? "외 " + (unique.length - 2) : ""].filter(Boolean).join(" ")
}

// PR 하나의 머지 판정. rank 는 정렬 순서다(작을수록 위)
// 창의 실패 표시와 실패 수는 모두 여기의 failed 를 쓴다. stopped 는 판정이 「검사 멈춤」 일 때만 참이다
export function mergeVerdict(pr) {
  const { failed, stopped } = checkResult(pr)
  const say = (label, color, rank) => ({ label, color, rank, failed, stopped: false })
  const blocked = pr.draft ? 4 : 2
  const waiting = pr.draft ? 4 : 1
  if (pr.merge === "DIRTY") return say(failed.length > 0 ? "충돌 · " + failText(failed) : "충돌", "red", blocked)
  if (failed.length > 0) return say(failText(failed), "red", blocked)
  if (pr.pending > 0) return say("검사 중", "yellow", waiting)
  if (stopped) return { ...say("검사 멈춤", undefined, blocked), stopped: true, dim: true }
  if (pr.merge === "BEHIND") return say("main 뒤처짐", "yellow", waiting)
  const clean = pr.merge === "CLEAN" || pr.merge === "UNSTABLE" || pr.merge === "HAS_HOOKS"
  if (pr.draft) return say(clean ? "CI 통과, Ready 전" : pr.merge || "상태 모름", undefined, 3)
  if (pr.review === "REVIEW_REQUIRED") return say("리뷰 대기", "yellow", 1)
  if (pr.review === "CHANGES_REQUESTED") return say("리뷰 수정 대기", "yellow", 1)
  if (pr.merge === "BLOCKED") return say("머지 대기", "yellow", 1)
  return clean ? say("머지 가능", "green", 0) : say(pr.merge || "상태 모름", "yellow", 1)
}

// CI 를 통과했는가. orch 루프의 ciState(skills/orch/scripts/lib/github/gh.ts)처럼 선택 검사를 포함해 실패가 하나라도 있으면 통과가 아니다
export function ciPassed(pr) {
  return pr.pass + pr.fail + pr.pending > 0 && pr.fail === 0 && pr.pending === 0
}

// CI 를 통과해 머지를 기다리는 worker 의 id
export function mergingIds(workers, prs) {
  return (workers || [])
    .filter((worker) => {
      const pr = prFor(worker, prs)
      return Boolean(pr && ciPassed(pr))
    })
    .map((worker) => worker.id)
}

// bin/worker-marks.ts 를 부르는 명령. workers 는 이번 주기에 읽은 살아 있는 행이다. 판정이 같은 목록을 다시 읽지 않는다
export function marksArgv(script, repo, runId, asking, merging, questionsUnknown, workers = null) {
  return [
    "node",
    "--disable-warning=ExperimentalWarning",
    script,
    "--repo",
    repo,
    ...(runId ? ["--run", runId] : []),
    ...(runId && workers ? ["--workers", JSON.stringify(workers)] : []),
    ...asking.flatMap((id) => ["--asking", id]),
    ...merging.flatMap((id) => ["--merging", id]),
    ...(questionsUnknown ? ["--questions-unknown"] : []),
  ]
}

// bin/worker-marks.ts 의 출력. 형식이 다르면 던진다
export function parseMarks(stdout) {
  const value = JSON.parse(stdout)
  const settings = value && value.settings
  if (!settings || typeof settings !== "object" || typeof settings.idleMin !== "number" || !Array.isArray(value.workers)) {
    throw new Error("판정 출력 형식이 달라요")
  }
  const marks = {}
  for (const mark of value.workers) if (mark && mark.dispatch) marks[mark.dispatch] = mark
  return { settings, marks, error: value.error || null }
}

// ---- 머지 줄 ----

// bin/merge-queue.ts 의 출력. 형식이 다르면 던진다
export function parseQueueView(stdout) {
  const value = JSON.parse(stdout)
  if (!value || typeof value !== "object" || typeof value.enabled !== "boolean" || typeof value.running !== "boolean" || !value.prs || typeof value.prs !== "object") {
    throw new Error("머지 큐 출력 형식이 달라요")
  }
  const activePrs = value.running && Array.isArray(value.activePrs) ? value.activePrs.filter((n) => Number.isSafeInteger(n) && n > 0) : []
  const verifications = value.verifications && typeof value.verifications === "object" ? { verifications: value.verifications } : {}
  return { enabled: value.enabled, running: value.running, prs: value.prs, error: value.error || null, activePrs, ...verifications }
}

// bin/merge-queue.ts 를 부르는 명령. prs 는 이미 읽은 열린 PR 이고 독립 검증 판정에 쓴다
export function queueArgv(script, repo, prs) {
  const pulls = (prs || []).map((pr) => ({ number: pr.number, branch: pr.branch, head: pr.head || "" }))
  return ["node", "--disable-warning=ExperimentalWarning", script, "--repo", repo, "--prs", JSON.stringify(pulls)]
}

// 이 PR 의 독립 검증. wait 는 지금 커밋으로 통과하기를 기다리는 것이고, 기록을 읽지 못했거나 다른 커밋의 판정이면 unknown 이다. 막지 않으면 빈 글이다
export function verificationOf(pr, queue) {
  const found = queue?.verifications?.[String(pr.number)]
  if (!found || found.head !== (pr.head || "")) return "unknown"
  return found.state === "clear" ? "" : found.state === "wait" ? "wait" : "unknown"
}

// ---- 클라우드 작업 ----

const CLOUD_STATES = { starting: "시작하는 중", running: "작업 중", overdue: "기한 지남", "pr-open": "PR 열림" }

// bin/cloud-sessions.ts 의 출력. 형식이 다르면 던진다
export function parseCloudView(stdout) {
  const value = JSON.parse(stdout)
  if (!value || typeof value !== "object" || !Array.isArray(value.sessions)) throw new Error("클라우드 작업 출력 형식이 달라요")
  const rows = (list) => (Array.isArray(list) ? list : []).filter((row) => row && typeof row.id === "string")
  return { sessions: rows(value.sessions), waits: rows(value.waits), error: value.error || null }
}

function cloudsByItem(items, view) {
  const byItem = new Map()
  for (const row of view?.sessions ?? []) {
    if (typeof row.item !== "string") continue
    const item = itemById(items, row.item)
    if (!item) continue
    if (!byItem.has(item)) byItem.set(item, [])
    byItem.get(item).push(row)
  }
  return byItem
}

function boardItemStatus(item, cloudRows) {
  return cloudRows.has(item) ? "doing" : item.status
}

// 열린 목록에 없는 번호는 닫혔는지 단정할 수 없어, 클라우드가 일하는 동안 기록으로 표시한다.
function itemPrDisplay(item, clouds, prs, root) {
  const saved = prNumbers(item.pr)
  if (!clouds.length) return { cloud: [], current: saved, recorded: [] }
  const cloud = [...new Set(clouds.filter((row) => row.state === "pr-open" && row.pr).map((row) => row.pr))]
  const open = new Set((prs ?? []).map((pr) => pr.number))
  const current = []
  const recorded = []
  for (const number of saved) {
    for (const repo of itemPrRepos(item, number, root)) {
      if (repo && repo !== root) recorded.push({ number, repo })
      else if (cloud.includes(number)) continue
      else if (open.has(number)) current.push(number)
      else recorded.push({ number, repo: "" })
    }
  }
  return { cloud, current, recorded }
}

const cloudState = (row) => CLOUD_STATES[row.state] || "시작하지 못해 되돌리는 중"

// 클라우드 작업의 상태와 시작 시각. 시각은 펼친 줄과 요청문에만 있다
function cloudStatus(row) {
  const at = clockOf(row.startedAt)
  return [cloudState(row), ...(at ? [at + " 시작"] : [])]
}

const PROBLEMS = { ci: "실패", conflict: "충돌", review: "리뷰 지적" }

// 루프가 더 보내지 않기로 한 문제가 지금도 막혀 있는가. 새 커밋이 왔거나, 같은 커밋에서 실패한 검사가 다시 돌거나 통과했거나, 충돌이 풀렸으면 바로 막힘이 아니다.
// 상관없는 검사만 도는 동안에는 다시 돌지 않는 실패가 pr.failed 에 남아 있다(rerunOf).
// 검사가 없거나, 취소만 됐거나, 선택 검사가 실패했으면 풀린 것이 아니므로 남긴다. pr 은 열린 PR 목록의 것이고 없으면 기록을 따른다
function stillStuck(kind, problem, pr) {
  if (problem?.state !== "stuck") return false
  if (!pr) return true
  if (problem.head && pr.head && problem.head !== pr.head) return false
  if (kind === "ci") return pr.failed.length > 0 || (pr.pending === 0 && !ciPassed(pr))
  return kind !== "conflict" || ["DIRTY", "UNKNOWN", ""].includes(pr.merge)
}

// 그 클라우드 작업에 남은, 루프가 더 보내지 않기로 한 문제의 종류
export function stuckProblems(row, prs) {
  const pr = row.pr ? (prs ?? []).find((one) => one.number === row.pr) : undefined
  return Object.keys(PROBLEMS).filter((kind) => stillStuck(kind, row.problems?.[kind], pr))
}

// 코디네이터가 볼 작업: 기한이 지났거나, 시작하지 못해 되돌리는 중이거나, 막혔다
export function cloudNeedsLook(row, prs) {
  return row.state === "overdue" || !CLOUD_STATES[row.state] || stuckProblems(row, prs).length > 0
}

// 마지막으로 손댄 시각(ms). 고치라고 보낸 시각도 손댄 것이다. 모르면 null 이고 오래됐다고 하지 않는다
const ordersOf = (rows) => rows.flatMap((row) => Object.values(row.problems ?? {}).map((problem) => Date.parse(problem.at))).filter(Number.isFinite)

export function prMovedAt(pr, view) {
  return pr.movedAt ? Math.max(pr.movedAt, ...ordersOf((view?.sessions ?? []).filter((row) => row.pr === pr.number))) : null
}

// 연 PR 이 움직였으면 그 작업도 움직인 것이다
export function cloudMovedAt(row, prs) {
  const pr = row.pr ? (prs ?? []).find((one) => one.number === row.pr) : undefined
  const times = [Date.parse(row.lateSince || ""), pr?.movedAt || NaN, ...ordersOf([row])].filter(Number.isFinite)
  return times.length ? Math.max(...times) : null
}

// STUCK_MS 넘게 손대지 못한 것만 모은 한 줄. 「막힌 PR 3개, 가장 오래된 것 5시간」. 없으면 빈 글이다
export function longStuckText(label, times, at) {
  const old = times.filter((time) => time !== null && at - time >= STUCK_MS)
  return old.length ? label + " " + old.length + "개, 가장 오래된 것 " + spanText((at - Math.min(...old)) / 60000) : ""
}

// 실패했거나 충돌한 PR 을 담당이 고치고 있는지. 상주 루프가 클라우드 작업에 남긴 기록(view 의 problems)만 본다.
// fixing 은 남은 문제를 모두 세션에 보냈고 결과를 기다리는 것, stuck 은 루프가 더 보내지 않기로 한 것, 빈 값은 고치는 기록이 없는 것이다.
// 보낸 뒤에 새로 실패했으면 다른 커밋의 실패다. 검사가 아직 돌면 고치는 중이고, 모두 끝났으면 루프가 다시 보낼 때까지 고치는 중이 아니다
export function fixState(pr, view) {
  const kinds = [...(pr.merge === "DIRTY" ? ["conflict"] : []), ...(checkResult(pr).failed.length > 0 ? ["ci"] : [])]
  const own = (view?.sessions ?? []).filter((row) => row.pr === pr.number && row.problems)
  if (kinds.length === 0 || own.length === 0) return ""
  const states = kinds.map((kind) => {
    const problem = own.map((row) => row.problems[kind]).find(Boolean)
    if (problem?.state === "stuck") return stillStuck(kind, problem, pr) ? "stuck" : undefined
    if (problem?.state !== "sent" || kind !== "ci" || !pr.failedAt || pr.failedAt <= Date.parse(problem.at) || pr.pending > 0) return problem?.state
    return undefined
  })
  return states.includes("stuck") ? "stuck" : states.every((state) => state === "sent") ? "fixing" : ""
}

// 클라우드 작업 한 줄의 글. 요청문에 쓴다
export function cloudText(row) {
  return [row.title || row.id, ...cloudStatus(row), ...(row.pr ? ["PR #" + row.pr] : [])].join("  ·  ")
}

// 클라우드에서 시작하기를 기다리는 작업 한 줄
export function cloudWaitText(row) {
  return [row.title || row.id, "시작 대기", row.reason || "다음 확인을 기다려요"].join("  ·  ")
}

// 루프의 AUTO-MERGE-WAIT 이유(skills/orch/scripts/loop/orch-loop.ts 의 judgeTarget, lib/pr/auto-merge.ts 의 judgeReview)를 사람이 읽는 말로.
// 모르는 이유는 그대로 둔다. 루프가 이유를 더해도 줄이 빠지지 않게 하려는 것이다
const WAIT_TEXTS = [
  [/^draft$/, () => "Draft"],
  [/^CI 없음$/, () => "체크 결과 없음"],
  [/^CI pending$/, () => "체크 대기"],
  [/^CI failed$/, () => "체크 실패"],
  [/^CI 규칙을 읽지 못했다$/, () => "체크 규칙을 읽지 못함"],
  [/^이미 건 HEAD$/, () => "같은 HEAD 로 이미 머지 시도"],
  [/^지시서 보류: /, () => "지시서 보류"],
  [/^보드 보류: /, () => "보드 보류"],
  [/^미해결 스레드 (\d+)$/, (m) => "미해결 대화 " + m[1]],
  [/^HEAD \S+ 에 .*(?:봇 영수증|리뷰 체크).*없다$/, () => "리뷰 대기"],
  [/^(?:기능 )?자동 머지는 queue\.auto_review/, () => "독립 리뷰 설정 없음"],
  [/^마이그레이션 겹침: /, () => "마이그레이션 겹침"],
  [/ 이 (.+) 을 기다린다$/, (m) => "마이그레이션 순서 대기(" + m[1] + ")"],
]

export function waitText(reason) {
  const text = String(reason || "").trim()
  for (const [pattern, say] of WAIT_TEXTS) {
    const m = pattern.exec(text)
    if (m) return say(m)
  }
  return text
}

// ISO 시각을 지역 시각 「HH:MM」 으로. 읽지 못하면 빈 글이다
export function clockOf(at) {
  const time = Date.parse(at || "")
  if (!time) return ""
  const date = new Date(time)
  return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0")
}

// 열린 PR 아래에 붙일 머지 줄. 붙이지 않으면 null 이다.
// 큐를 쓰지 않는 저장소(enabled false), 출력을 읽지 못했을 때, 그 PR 의 기록이 없을 때는 붙이지 않는다
export function mergeLine(view, number) {
  if (!view || !view.enabled || !view.prs) return null
  const row = view.prs[String(number)]
  if (!row || typeof row !== "object") return null
  const at = clockOf(row.at)
  const since = at ? at + " 부터" : ""
  if (row.place === "turn") {
    const phase = row.reason && row.reason !== "머지" ? row.reason : ""
    return { text: "머지 중" + (phase ? " · " + phase : ""), color: "green", since }
  }
  if (row.place === "queued" && Number.isInteger(row.rank)) return { text: "머지 큐 " + row.rank + " 번째", color: "cyan", since }
  if (row.place === "ready") return { text: "머지 가능", color: "green", since }
  if (row.place === "out" && row.reason) return { text: "대기: " + waitText(row.reason), color: "yellow", since }
  return null
}

// 열린 PR 아래의 머지 줄. 실패했거나 멈췄거나 독립 검증을 기다리는 PR 에는 「머지 가능」 을 붙이지 않는다(큐 기록이 앞선 검사 결과일 수 있다).
// 멈춘 PR 에는 「대기: 체크 실패」 도 붙이지 않는다. 큐는 취소도 실패로 센다
function boxMergeLine(queue, number, verdict) {
  const line = mergeLine(queue, number)
  if (!line) return line
  const row = queue.prs[String(number)]
  if (row.place === "ready" && verdict.held) return null
  if (verdict.failed.length === 0 && !verdict.stopped) return line
  if (row.place === "ready") return null
  return verdict.stopped && row.place === "out" && waitText(row.reason) === "체크 실패" ? null : line
}

// 열린 PR 상자와 단계가 함께 쓰는 짧은 상태. 큐가 제시한 상세 이유는 열린 PR 상자의 머지 줄에 남긴다.
// 초안이어도 실패와 충돌, 멈춤은 가리지 않고, 앞에 lead 「초안」 을 따로 붙여 다른 자리와 같은 말을 보인다
// 고치는 기록(fixState)이 있으면 실패 대신 「고치는 중」 이나 「막힘」 으로 보인다
// 독립 검증이 남았으면(held) GitHub 이 머지할 수 있다고 해도 「검증 대기」 다. 기록을 읽지 못했으면 머지할 수 있다고 하지 않는다
function openPrStatus(pr, queue, clouds) {
  const found = mergeVerdict(pr)
  const fix = fixState(pr, clouds)
  const verdict = fix === "fixing" ? { ...found, label: "고치는 중", color: "yellow", fix, problem: found.label } : fix === "stuck" ? { ...found, label: "막힘 · " + found.label, fix } : found
  if (pr.draft) return verdict.color === "red" || verdict.fix || verdict.stopped ? { ...verdict, lead: "초안" } : { ...verdict, label: "초안" }
  if (verdict.rank === 2 || pr.pending > 0 || pr.merge === "BEHIND") return verdict
  const row = queue?.enabled && queue.prs[String(pr.number)]
  const line = mergeLine(queue, pr.number)
  if (line && (row.place === "turn" || row.place === "queued")) return { ...verdict, label: line.text, color: line.color }
  const held = verificationOf(pr, queue)
  if (held === "wait") return { ...verdict, label: "검증 대기", color: "yellow", rank: 1, held }
  if (held === "unknown" && verdict.rank === 0) return { ...verdict, label: "검증 확인 안 됨", color: "yellow", rank: 1, held }
  if (!line || row.place === "ready") return verdict
  const reason = waitText(row.reason)
  const label = /검증/.test(reason) ? "검증 대기" : /리뷰|대화/.test(reason) ? "리뷰 대기" : verdict.rank === 0 ? "머지 대기" : verdict.label
  return { ...verdict, label, color: line.color, rank: 1 }
}

// 사용자가 할 일이 아니라 코디네이터가 챙기는 실패, 충돌, 막힘을 접힌 줄에서 세는 말
const HANDLED = "코디네이터가 처리 중"
// 열린 PR 을 세는 묶음. 접힌 화면에 줄로 보이는 것은 merge 와 merging 이다
const PR_GROUPS = { fail: HANDLED, merging: "머지 중", fixing: "고치는 중", verify: "검증 대기", running: "검사 중", stopped: "멈춤" }

function prGroup(pr, status) {
  if (status.fix === "fixing") return "fixing"
  if (status.color === "red") return "fail"
  if (status.color === "green") return status.label === "머지 가능" ? "merge" : "merging"
  if (status.label === PR_GROUPS.verify) return "verify"
  return status.stopped ? "stopped" : pr.pending > 0 ? "running" : "other"
}

// 경과 분을 「N분」, 「N시간」, 「N일」 로
export function spanText(minutes) {
  const m = Math.max(0, Math.floor(Number(minutes) || 0))
  if (m < 60) return m + "분"
  if (m < 24 * 60) return Math.floor(m / 60) + "시간"
  return Math.floor(m / (24 * 60)) + "일"
}

// worker 줄 끝에 붙일 글. 멈춤(R4)과 최근 자동 알림(R5 의 오류, 그 밖의 멈춤 보고)이다.
// 자동 알림은 그 뒤 워크트리 파일이나 커밋이 바뀌었으면(workedAt) 빼고, 판정을 모르면 남긴다.
// 터미널 종료로 이미 멈춤인 worker 에는 같은 뜻의 「종료 보고」 를 붙이지 않는다
export function workerNotes(worker, marks, alertNotes) {
  const notes = []
  const mark = marks ? marks[worker.id] : null
  if (mark && mark.reason === "idle") notes.push("멈춤 " + spanText(mark.idleMin))
  else if (mark && mark.reason === "exited") notes.push("멈춤 · 터미널 종료")
  const own = (alertNotes || [])
    .filter((note) => note.worker === worker.id)
    .filter((note) => !(note.reason === "exited" && mark && mark.reason === "exited"))
    .filter((note) => !mark || typeof mark.workedAt !== "number" || mark.workedAt <= note.at)
  // 오류를 멈춤 보고보다 앞에 둔다
  for (const kind of ["error", "stop"]) for (const note of own.filter((n) => n.kind === kind)) notes.push(note.text)
  return notes
}

// doing 항목에 끝나지 않은 단계가 있고 stepAt 부터 idleMin 분 넘게 지났으면 그 분을, 아니면 null 을 낸다(R6).
// rows 는 stepRows(item) 이다. stepAt 이 없는 옛 항목과 idleMin 0(보지 않는다)은 null 이다
export function idleStepMinutes(item, rows, at, idleMin) {
  if (!item || item.status !== "doing" || !(idleMin > 0)) return null
  if (!rows.some((row) => row.step && row.state !== "done") && openPrRowTexts(item).length === 0) return null
  const since = Date.parse(item.stepAt || "")
  if (!Number.isFinite(since) || at - since < idleMin * 60000) return null
  return Math.floor((at - since) / 60000)
}

// 맡은 worker 가 없는 항목의 worker 줄 글
export function workerNoneText(item, rows, at, idleMin) {
  const minutes = idleStepMinutes(item, rows, at, idleMin)
  return "⚙ worker 없음" + (minutes === null ? "" : " · " + spanText(minutes)) + " (" + item.worktree + ")"
}

export function sortPullRequests(prs, verdictOf = mergeVerdict) {
  return [...prs].sort((a, b) => verdictOf(a).rank - verdictOf(b).rank || a.number - b.number)
}

export function checkSummary(pr) {
  const total = pr.pass + pr.fail + pr.pending
  if (total === 0) return "CI 없음"
  const parts = ["CI " + pr.pass + "/" + total]
  const failed = mergeVerdict(pr).failed.length
  const cancelled = neededChecks(pr.cancelled).length
  if (failed > 0) parts.push("실패 " + failed)
  if (cancelled > 0) parts.push("취소 " + cancelled)
  if (pr.pending > 0) parts.push("진행 " + pr.pending)
  return parts.join(" · ")
}

// decide 항목의 남은 결정 수. 항목마다 details 와 next 의 끝나지 않은 줄을 세고, 줄이 없는 항목은 1 로 센다
export function decideCount(items) {
  return items
    .filter((item) => item.status === "decide")
    .reduce((sum, item) => {
      const lines = [...normalizeLines(item.details), ...normalizeLines(item.next)].filter((line) => line.text.trim())
      return sum + (lines.length === 0 ? 1 : lines.filter((line) => !line.done).length)
    }, 0)
}

// ---- 항목 상태 확인 ----

// 제목 줄을 눌러 상태 확인 요청문을 채울 수 있는 항목. 진행 중과 대기 모두다
export function checkable(item) {
  return Boolean(item) && (item.status === "doing" || item.status === "wait")
}

// 항목 상태 확인 요청문의 지시 부분. checkPrompt 가 항목 정보 뒤에 붙인다. 방법은 `orch board routine check` 가 갖는다
export const CHECK_PROMPT = [
  "PR·CI·배포·worker 보고·업무 상태와 대조해 지금 상태를 확인하고, 멈춰 있으면 다음 단계를 진행하거나 내가 정할 것을 물어 줘.",
  "확인하지 못한 상태는 추측하지 말고 남겨 줘. 절차는 `orch board routine check` 를 불러 따라 줘.",
].join(" ")

// 요청문의 worker 줄. known 이 false 면 worker 목록을 읽지 못한 것이라 없다고 적지 않는다
function promptWorker(item, worker, prs, known, cloudWork) {
  const clouds = cloudWork?.sessions ?? []
  const cloudKnown = cloudWork?.known ?? true
  const parts = [
    ...(worker ? [workerLine(worker, prs)] : []),
    ...clouds.map((row) => ["클라우드가 하는 중 · " + cloudText(row), row.url].filter(Boolean).join(" · ")),
    ...(!cloudKnown && (worker || clouds.length) ? ["클라우드 작업 확인하지 못함"] : []),
  ]
  return parts.join(" / ") || (known && cloudKnown ? "없음" : "확인하지 못함") + (item.worktree ? " (워크트리 " + item.worktree + ")" : "")
}

function promptPrs(item, prs, cloudWork) {
  const { cloud, current, recorded } = itemPrDisplay(item, cloudWork?.sessions ?? [], prs, cloudWork?.root)
  const numbers = [...cloud, ...current].map((n) => "#" + n).join(", ")
  const previous = recorded.map(({ number, repo }) => "#" + number + (repo ? " (" + repo + ")" : "")).join(", ")
  return [numbers, previous && "기록 PR " + previous].filter(Boolean).join(" / ") || "없음"
}

// 항목 하나의 상태 확인 요청문. 진행 중 항목의 제목 줄을 누르면 입력란에 채운다
export function checkPrompt(item, worker, prs, known = true, clouds) {
  const steps = stepRows(item)
    .filter((row) => row.step && (row.state === "now" || row.state === "todo"))
    .map((row) => stepBody(row.text))
  const prRows = openPrRowTexts(item)
  const who = promptWorker(item, worker, prs, known, clouds)
  return [
    "보드 항목 " + item.id + " 의 지금 상태를 확인하고 다음 단계를 이어 가 줘. (" + (item.title || item.id) + ")",
    "- 끝나지 않은 단계: " + (steps.length ? steps.join(" / ") : prRows.length ? "없음(아래 PR 줄이 남았다)" : "없음"),
    ...(prRows.length ? ["- 끝나지 않은 PR 줄: " + prRows.join(" / ")] : []),
    "- worker: " + who,
    "- PR: " + promptPrs(item, prs, clouds),
    CHECK_PROMPT,
  ].join("\n")
}

// 대기 항목 재개 요청문의 지시 부분. resumePrompt 가 항목 정보 뒤에 붙인다. 방법은 `orch board routine resume` 이 갖는다
export const RESUME_PROMPT = [
  "기다리던 것이 왔으면 다음 단계를 진행하고, 아직이면 누구에게 무엇을 기다리는지와 재촉하거나 우회할 방법을 알려 줘.",
  "확인하지 못한 것은 추측하지 말고 남겨 줘. 절차는 `orch board routine resume` 을 불러 따라 줘.",
].join(" ")

// 대기 항목 하나의 재개 요청문. 대기 사유를 다시 확인하고 조사를 이어 가게 한다
export function resumePrompt(item, worker, prs, known = true, clouds) {
  const reasons = waitReasons(item)
  const who = promptWorker(item, worker, prs, known, clouds)
  return [
    "보드 항목 " + item.id + " 의 대기 사유를 다시 확인하고 조사를 재개해 줘. (" + (item.title || item.id) + ")",
    "- 대기 사유: " + (reasons.length ? reasons.join(" / ") : "적혀 있지 않음"),
    "- 업무: " + (typeof item.task === "string" && item.task ? item.task : "없음"),
    "- worker: " + who,
    "- PR: " + promptPrs(item, prs, clouds),
    RESUME_PROMPT,
  ].join("\n")
}

// ---- 기다림의 원인 ----
// 원인을 읽고 묶는 규칙은 wait-reasons.js 의 waitCauses, waitCauseGroups 가 갖고, 여기서는 보일 글만 만든다

const CAUSES_SHOWN = 3 // 대기 묶음 위에 보일 원인 수

// PR 원인의 쉬운 이름. 이미 읽은 열린 PR 목록의 제목, 없으면 그 PR 을 pr 칸이나 PR 줄에 가진 항목의 제목이다. 둘 다 없으면 빈 글이다
// 번호가 같은 다른 저장소의 PR 이름을 쓰지 않는다
export function causeName(cause, items, prs, root) {
  if (cause.kind !== "pr") return ""
  const own = !cause.repo || cause.repo === root
  const open = own && Array.isArray(prs) ? prs.find((pr) => pr.number === cause.pr) : null
  if (open?.title) return open.title
  const holds = (item) => {
    const home = item["feature-repo"] || root
    const linked = prRowsOf(item).flatMap((row) => row.prs.filter((pr) => pr.number === cause.pr))
    const repos = linked.length ? linked.map((pr) => pr.repo || home) : prNumbers(item.pr).includes(cause.pr) ? [home] : []
    return repos.includes(cause.repo || root)
  }
  return items.find((item) => item.title && holds(item))?.title || ""
}

// 원인의 글. 다른 저장소의 PR 에는 저장소 폴더 이름을 붙인다
export function causeText(cause, root) {
  return (cause.kind === "pr" && cause.repo && cause.repo !== root ? cause.repo.replace(/\/+$/, "").replace(/.*\//, "") + " " : "") + cause.text
}

// 목적격 조사까지 붙인 글. 한글이면 받침으로, 숫자면 읽는 소리로 고르고 그 밖은 「을」 이다
function withObject(text) {
  const last = text.at(-1) || ""
  if (/[가-힣]/.test(last)) return text + ((last.charCodeAt(0) - 0xac00) % 28 ? "을" : "를")
  return text + (/[2459]/.test(last) ? " 를" : " 을")
}

// 대기 항목 한 줄에 보일 글. 「PR #12 머지를 기다림」
export function causeWaitText(cause, root) {
  return withObject(causeText(cause, root)) + " 기다림"
}

// 묶은 줄의 글. 무엇을 기다리는지와 기다리는 항목 수만 적는다
export function causeGroupText({ cause, items }, root) {
  const target = cause.kind === "pr" ? causeText({ ...cause, text: "PR #" + cause.pr }, root) : cause.text
  return withObject(target) + " 기다리는 항목 " + items + "개"
}

// 제목 줄 클릭이 채우는 요청문. 대기 항목은 재개 요청문, 진행 중 항목은 상태 확인 요청문이다
export function itemPrompt(item, worker, prs, known = true, clouds) {
  return item.status === "wait" ? resumePrompt(item, worker, prs, known, clouds) : checkPrompt(item, worker, prs, known, clouds)
}

// ---- 플러그인 버전 ----
// 지금 세션이 읽은 설치본($.plugin.root)과 main 의 최신 커밋을 비교해 머리 줄에 보인다.
// 설치본이 마켓플레이스 캐시면 같은 설정 폴더의 installed_plugins.json 에서 scope 와 커밋을 읽고, 그 scope 로 갱신한다.

// 마켓플레이스 캐시 폴더 <설정 폴더>/plugins/cache/<마켓>/<플러그인>/<버전> 에서 설정 폴더를 뽑는다. 캐시가 아니면 ''
export function configDirOf(root) {
  const marker = "/plugins/cache/"
  const at = String(root || "").lastIndexOf(marker)
  return at > 0 ? root.slice(0, at) : ""
}

// known_marketplaces.json 에서 source 가 directory 이고 그 path 가 root 인 마켓플레이스의 폴더. 없으면 ''
export function directoryMarketplaceOf(root, known) {
  const clean = (value) => String(value || "").replace(/\/+$/, "")
  if (!clean(root) || !known || typeof known !== "object") return ""
  for (const entry of Object.values(known)) {
    const source = entry && entry.source
    if (source && source.source === "directory" && clean(source.path) === clean(root)) return clean(source.path)
  }
  return ""
}

// installed_plugins.json 과 설치본 plugin.json 으로 설치본을 정한다.
// kind 는 cache(마켓플레이스 설치본), directory(directory 소스 마켓플레이스의 체크아웃 폴더를 그대로 읽은 것, dir 에 그 폴더),
// tree(--plugin-dir 로 읽은 작업 트리)다. 캐시인데 기록에 없으면 null.
// known 은 known_marketplaces.json 의 내용이다. 없으면 directory 를 가리지 않고 tree 로 본다.
// 등록된 폴더는 어떻게 읽었든(--plugin-dir 포함) directory 다. 작업 중인 변경은 updatePlugin 의 세 보호가 지킨다
export function installOf(root, installed, manifest, name, known = null) {
  const version = manifest && typeof manifest.version === "string" ? manifest.version : ""
  if (!configDirOf(root)) {
    const dir = directoryMarketplaceOf(root, known)
    if (dir) return { kind: "directory", version, commit: "", scope: "", projectPath: "", key: "", dir }
    return { kind: "tree", version, commit: "", scope: "", projectPath: "", key: "" }
  }
  const plugins = (installed && installed.plugins) || {}
  const candidates = []
  for (const [key, entries] of Object.entries(plugins)) {
    if (!key.startsWith(name + "@") || !Array.isArray(entries)) continue
    for (const entry of entries) if (entry) candidates.push({ key, entry })
  }
  // Orca 계정 프로필의 plugins 는 같은 캐시를 가리킬 수 있다. 정확한 경로를 먼저 찾는다.
  const tail = (value) => (typeof value === "string" && configDirOf(value) ? value.slice(configDirOf(value).length) : "")
  const aliases = candidates.filter(({ entry }) => tail(entry.installPath) === tail(root))
  // 프로필 경로만 다르면 user 설치를 우선하고, 그 밖에는 설치 기록 순서를 유지한다.
  const found = candidates.find(({ entry }) => entry.installPath === root) || aliases.find(({ entry }) => entry.scope === "user") || aliases[0]
  if (!found) return null
  const { key, entry } = found
  return { kind: "cache", version, commit: String(entry.gitCommitSha || ""), scope: String(entry.scope || ""), projectPath: String(entry.projectPath || ""), key }
}

// git ls-remote <저장소> refs/heads/main 출력의 커밋. 없으면 던진다
export function parseLsRemote(stdout) {
  const match = /^([0-9a-f]{40})\s+refs\/heads\/main$/m.exec(String(stdout || ""))
  if (!match) throw new Error("main 커밋을 읽지 못했어요")
  return match[1]
}

// GitHub 저장소 주소면 그 커밋의 plugin.json 원문 주소. 아니면 ''
export function rawManifestUrl(repository, commit) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/.]+?)(\.git)?\/?$/.exec(String(repository || ""))
  return match && commit ? "https://raw.githubusercontent.com/" + match[1] + "/" + match[2] + "/" + commit + "/.claude-plugin/plugin.json" : ""
}

// 최신 여부. 둘 다 version 이 있으면 version 으로, 아니면 커밋으로 비교한다. 설치본의 version 이 더 높으면 받을 것이 없으므로 최신이다.
// version 을 올리지 않은 커밋은 update 가 받지 않으므로 커밋만 다를 때 뒤처졌다고 하지 않는다(docs/features/board/board-plugin-version/spec.md)
export function versionState(install, latest) {
  if (!install) return "unknown"
  if (!latest || latest.error || !latest.commit) return "unknown"
  if (install.version && latest.version) return install.version === latest.version || comparePluginVersions(install.version, latest.version) > 0 ? "latest" : "behind"
  if (!install.commit) return "unknown"
  return install.commit === latest.commit ? "latest" : "behind"
}

// 「1.4.0 (b1e2c09)」. version 이 없으면 커밋만, 둘 다 없으면 ''
export function versionText(version, commit) {
  const short = String(commit || "").slice(0, 7)
  if (version && short) return version + " (" + short + ")"
  return version || short
}

export function comparePluginVersions(left, right) {
  return compareFosPluginVersions(String(left || ""), String(right || ""))
}

export function newerInstall(install, rows) {
  if (!install || install.kind !== "cache" || !Array.isArray(rows)) return ""
  const found = rows.find((row) => row && row.scope === install.scope && String(row.projectPath || "") === install.projectPath)
  return found && comparePluginVersions(install.version, found.version) < 0 ? found.version : ""
}

// 머리 줄에 붙일 버전 글과 색. latest 가 undefined 면 아직 확인하지 않은 것이다
export function versionLabel(name, install, latest, error = "", installedNewer = "", reloadFailed = false) {
  if (!install) return { text: name + " 설치본 확인 불가" + (error ? ": " + error : ""), color: undefined, dim: true }
  const own = install.kind === "tree" ? name + " 작업 트리 " + versionText(install.version, install.commit) : name + " " + versionText(install.version, install.commit)
  if (installedNewer)
    return { text: own.trim() + " → " + installedNewer + (reloadFailed ? " 새 버전 설치됨 · 자동 다시 읽기 실패 · p 로 갱신" : " 새 버전 설치됨 · 쉴 때 다시 읽음"), color: "cyan", dim: false }
  if (latest === undefined) return { text: own.trim() + " · 최신 확인 중", color: undefined, dim: true }
  const state = versionState(install, latest)
  if (state === "latest") return { text: own.trim() + " 최신", color: undefined, dim: true }
  if (state === "behind") {
    return { text: own.trim() + " → 최신 " + versionText(latest.version, latest.commit) + (install.kind === "tree" ? "" : " · p 로 갱신"), color: "yellow", dim: false }
  }
  return { text: own.trim() + " · 최신 확인 불가", color: undefined, dim: true }
}

export function updateButtonVisible(install, latest, installedNewer, reloadFailedVersion) {
  if (installedNewer) return installedNewer === reloadFailedVersion && Boolean(updateCommand(install))
  return updateVisible(install, latest)
}

// 갱신 명령과 그 명령을 돌릴 폴더. project·local scope 는 그 프로젝트 폴더에서 돌린다.
// directory 설치본은 그 폴더에서 main 을 fast-forward 로만 받는다. 작업 트리는 갱신하지 않는다(null)
export function updateCommand(install) {
  if (install && install.kind === "directory" && install.dir) {
    return { argv: ["git", "-C", install.dir, "pull", "--ff-only", "origin", "main"], cwd: "" }
  }
  if (!install || install.kind !== "cache" || !install.key || !install.scope) return null
  return {
    argv: ["claude", "plugin", "update", install.key, "--scope", install.scope],
    cwd: install.scope === "user" ? "" : install.projectPath,
  }
}

// directory 설치본을 받기 전에 막을 이유. 브랜치 이름과 추적 파일 변경(git status --porcelain -uno 출력)을 본다. 받아도 되면 ''
export function directoryRefusal(branch, dirty) {
  if (String(branch || "").trim() !== "main") return "main 이 아니라서 받지 않았어요"
  if (String(dirty || "").trim()) return "고치는 중인 파일이 있어서 받지 않았어요"
  return ""
}

// p 단축키를 보일지. 갱신할 수 있는 설치본이고 최신으로 확인되지 않았을 때만 보인다
export function updateVisible(install, latest) {
  return Boolean(updateCommand(install)) && versionState(install, latest) !== "latest"
}

// 상태 줄 한 줄. 실제 상태와 수동 항목을 함께 센다
export function statusLine(items, state, freshness = null, approvalCount = 0) {
  const cloudRows = cloudsByItem(items, state.clouds)
  const count = (status) => items.filter((item) => boardItemStatus(item, cloudRows) === status).length
  const pausedLabel = (at) => {
    if (!freshness?.paused) return ""
    const stamp = clockOf(at)
    return " (" + (stamp ? stamp + " 기준 · " : "") + "조회 쉼)"
  }
  const parts = []
  if (approvalCount > 0) parts.push("승인 " + approvalCount)
  const decide = decideCount(items) + (Array.isArray(state.questions) ? state.questions.length : state.questions || 0)
  if (state.errors && state.errors.questions) parts.push("결정 필요 확인 불가")
  else if (decide > 0 || state.questionsLimited) parts.push("결정 필요 " + decide + (state.questionsLimited ? "(최근 질문 기준)" : ""))
  if (Array.isArray(state.workers)) parts.push("worker " + state.workers.length)
  if (Array.isArray(state.prs)) {
    const failing = state.prs.filter((pr) => mergeVerdict(pr).failed.length > 0 && fixState(pr, state.clouds) !== "fixing").length
    parts.push("PR " + prCount(state.prs.length, state.prs) + (failing > 0 ? "(CI 실패 " + prCount(failing, state.prs) + ")" : "") + pausedLabel(freshness?.prsAt))
  }
  if (count("doing") > 0) parts.push("진행 " + count("doing"))
  if (count("wait") > 0) parts.push("대기 " + count("wait"))
  return parts.length === 0 ? "" : parts.join(" · ") + "   /board"
}

// ---- 승인 대기(순수 함수) ----

// 기다린 시간 글(분, 시간, 일)과 24시간을 넘겼는지
export function approvalWait(createdAt, now) {
  const at = Date.parse(createdAt || "")
  const elapsed = at ? Math.max(0, now - at) : 0
  return { text: spanText(elapsed / 60000), old: elapsed > APPROVAL_OLD_MS }
}

// 버튼 키. 보드를 다시 읽어 버전이 바뀌면 키도 바뀐다
export function approvalKey(entry, action) {
  return "approval:" + entry.id + ":" + entry.version + ":" + action
}

const pressLabel = { approve: "승인을", revise: "고쳐 달라를", decline: "거절을" }
const sameApproval = (a, b) => a.id === b.id && a.version === b.version

// 이 창이 그 대기에 무엇을 그릴지: press(승인, 고쳐 달라), fill(명령 채우기), text(명령 글만), guide(누를 수 없다는 안내),
// checking(이 창이 누를 수 있는 곳인지 읽는 중). self 는 bin/approvals.ts self 의 결과다. worker 이거나 worker 인지 모르면 guide 다. 숨기는 쪽이 안전하다
// 누를 수 있는 창인지에 따른 승인 대기의 아랫줄. worker 창은 guide, worker 인지 모르면 unknown(곧 다시 확인한다는 안내)이다
export function approvalControls(entry, self) {
  if (!self || !self.known) return "checking"
  if (self.worker === true) return "guide"
  if (self.worker !== false) return "unknown"
  if (entry.kind === "command") return self && self.terminal && self.terminal === entry.terminal ? "fill" : "text"
  return "press"
}

// 창 전용 스크립트 press 를 부르는 인자. 글은 --note=<글> 한 낱말이라 - 로 시작해도 옵션으로 읽히지 않는다
export function approvalArgv(pluginRoot, repo, entry, action, note, origin) {
  return [
    "node",
    "--disable-warning=ExperimentalWarning",
    pluginRoot + "/extensions/work-board/bin/approvals.ts",
    "press",
    entry.id,
    String(entry.version),
    action,
    "--origin",
    origin || "none",
    "--repo",
    repo,
    ...(note ? ["--note=" + note] : []),
  ]
}

// self 를 부르는 인자. 전체 조회(released 포함)가 한 번 성공하기 전에는 live 를 줘도 --live 를 붙이지 않는다.
// 그 전에 --live 로 넘어가면 끝난 worker 터미널이 worker 가 아닌 것으로 읽힌다
export function approvalSelfArgs(live, fullDone) {
  return ["self", ...(live && fullDone ? ["--live"] : [])]
}

// real 대기의 「승인」 두 번 누르기. 처음 누른 키를 REAL_ARM_MS 안에 다시 눌러야 armed 다
// worker 여부를 모를 때 승인 대기 아래에 보일 글. Orca 응답 지연이면 걸린 시간을 붙인다
export function unknownSelfText(self) {
  if (self && self.late) return "Orca 응답이 늦어 누를 수 있는 창인지 확인하지 못했어요 (" + Math.round((self.ms || 0) / 1000) + "초). 곧 다시 확인해요"
  return "누를 수 있는 창인지 확인하지 못했어요. 곧 다시 확인해요"
}

export function armedState(armed, key, now) {
  return armed && armed.key === key && now < armed.until ? "armed" : "idle"
}

export function pressToast(reason) {
  return reason === "내용이 바뀌었어요" ? "내용이 바뀌었어요. 새 미리보기를 확인하세요" : reason
}

// ---- 읽기 ----

// 실패한 명령의 오류 첫 줄. orch 가 앞에 붙이는 옛 설치본 안내(STALE-BUNDLE)는 실패한 이유가 아니라 건너뛴다
function firstErrorLine(text) {
  const lines = text.trim().split("\n")
  return lines.find((line) => line && !line.startsWith("STALE-BUNDLE ")) || lines[0]
}

// 창의 명령은 모두 시작 폴더에서 돈다. 세션이 다른 저장소로 cd 해도 git, gh 조회가 그 저장소를 보지 않는다
async function run($, argv, timeoutMs = COMMAND_TIMEOUT_MS, env = undefined) {
  const cwd = await startFolder($)
  const { exitCode, stdout, stderr, isStdoutTruncated } = await $.process.run(argv, { timeoutMs, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) })
  if (exitCode !== 0) throw new Error(firstErrorLine(stderr || stdout || "종료 코드 " + exitCode))
  if (isStdoutTruncated) throw new Error("명령 출력이 4 MiB 한도에서 잘렸어요")
  return stdout
}

function github($, query) {
  return run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/github.ts", query], GITHUB_TIMEOUT_MS)
}

// 상태 줄은 글이 바뀔 때만 보낸다. SDK(stream-json)로 실린 세션은 $.ui.status 마다 ui_status 메시지를 host 에 보내고,
// 그 메시지를 그리지 못하는 host(Orca 의 채팅 view 등)에서는 같은 원문 JSON 줄이 5초마다 쌓인다
let sentStatus

function refreshStatus($) {
  if (approvalSelf.worker !== true) {
    const items = board && Array.isArray(board.items) ? board.items : []
    const text = statusLine(items, live, { paused: networkPaused, prsAt: prsReadAt }, approvals.open.length)
    if (sentStatus !== text) {
      sentStatus = text
      $.ui.status(text)
    }
  }
  $.ui.invalidate("ui.render")
}

// 창이 읽는 기준 폴더(시작 폴더). Claude 를 띄운 폴더로 한 번 정해 세션 상태에 둔다(docs/features/board/board-session-root/spec.md).
// $.session.root() 는 띄운 폴더이고 명령의 cd 로는 옮겨 가지 않는다. 이 기능이 든 버전으로 세션 도중 처음 로드돼도 띄운 폴더를 준다.
// 정한 값을 세션 상태에 두어, 창 코드를 다시 로드해도 /cd 나 워크트리 이동을 따라가지 않는다. root() 가 없는 host 는 작업 폴더를 쓴다.
const START_REF = { plugin: "fos-skills", key: "board-start" }
let startDir = ""

export async function startFolder($) {
  if (startDir) return startDir
  let dir = ""
  try {
    const held = (await $.state.get(START_REF)).value
    if (typeof held === "string" && held) return (startDir = held)
  } catch {}
  try {
    dir = await $.session.root()
  } catch {}
  if (typeof dir !== "string" || !dir) {
    try {
      dir = await $.session.cwd()
    } catch {}
  }
  if (typeof dir !== "string" || !dir) return ""
  try {
    await $.state.set(START_REF, dir)
  } catch {}
  return (startDir = dir)
}

// 시작 폴더가 워크트리여도 같은 board.json 을 읽도록, 주 checkout 의 root 를 찾는다
let rootCwd = null
let rootDir = ""
let rootRetryAt = Infinity // git 조회가 실패했을 때 다시 찾을 시각. git 저장소가 아니거나 찾았으면 다시 찾지 않는다

export function mainRoot(commonDir) {
  const dir = String(commonDir || "")
    .trim()
    .replace(/\/+$/, "")
  return dir.endsWith("/.git") ? dir.slice(0, -5) : ""
}

async function boardRoot($) {
  const cwd = await startFolder($)
  if (cwd !== rootCwd || now >= rootRetryAt) {
    if (cwd !== rootCwd) feedbackCount = 0
    rootCwd = cwd
    rootRetryAt = Infinity
    try {
      rootDir = mainRoot(await run($, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], COMMAND_TIMEOUT_MS, { LC_ALL: "C" }))
    } catch (failure) {
      rootDir = ""
      // 위에서 LC_ALL 을 C 로 정해 git 의 답이 영어다
      if (!/not a git repository/i.test(String(failure.message || failure))) rootRetryAt = now + LIVE_MS
    }
  }
  return rootDir
}

// orch 가 쓰는 보드 파일을 읽도록 경로를 bin/board-file.ts 에서 받는다. 설정이 바뀔 수 있어 LIVE_MS 마다 다시 받는다.
// path 가 null 이면 명령이 실패해 기본 경로 목록에서 찾는다. error 는 finish.board 설정 오류다.
let boardFile = { root: null, at: 0, path: null, error: "" }
let prRefresh = { board: "", repos: {} }

async function resolveBoardFile($, root) {
  if (boardFile.root === root && now - boardFile.at < LIVE_MS) return boardFile
  const next = { root, at: now, path: null, error: "" }
  if (root) {
    try {
      const result = JSON.parse(await run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/board-file.ts", "--repo", root]))
      if (typeof result.path === "string" && result.path) next.path = result.path
      else if (typeof result.error === "string" && result.error) next.error = result.error
    } catch {}
  }
  boardFile = next
  return next
}

// 명령이 실패했을 때 읽을 보드. 옮긴 저장소는 이동 표시로 알아본다. 두 폴더 가운데 정하지 못하는 때는 명령이 error 로 알린다
async function fallbackBoard($, base) {
  const moved = await $.fs.exists(base + "/" + NEW_FOLDER + "/" + FOLDER_MARK)
  return base + "/" + (moved ? NEW_FOLDER : OLD_FOLDER) + "/" + BOARD_NAME
}

async function loadFile($) {
  now = await $.clock.now()
  let found = ""
  let text = ""
  const root = await boardRoot($)
  const resolved = await resolveBoardFile($, root || (await startFolder($)))
  let candidates = resolved.path ? [resolved.path] : []
  let base = root
  if (!resolved.path && !resolved.error) {
    if (!base) {
      try {
        base = (await run($, ["node", "-p", 'require("node:os").homedir()'])).trim()
      } catch {}
    }
    if (base) candidates = [await fallbackBoard($, base)]
  }
  let unreadable = ""
  for (const candidate of candidates) {
    if (await $.fs.exists(candidate)) {
      found = candidate
      try {
        text = await $.fs.read(candidate)
      } catch (failure) {
        unreadable = String((failure && failure.message) || failure)
      }
      break
    }
  }
  // 옛 위치(.omc)의 보드는 읽지 않는다. 기본 위치에 새 보드가 없고 같은 루트에 옛 파일만 남았으면 옮길 자리를 알린다
  legacyBoard = null
  const fresh = candidates[0] || ""
  const [name, folder, ...above] = fresh.split("/").reverse()
  if (!found && !resolved.error && name === BOARD_NAME && isWorkFolderName(folder)) {
    const legacyRoot = above.reverse().join("/")
    for (const relative of LEGACY_BOARD_FILES) {
      if (await $.fs.exists(legacyRoot + "/" + relative)) {
        legacyBoard = { old: legacyRoot + "/" + relative, fresh }
        break
      }
    }
  }
  if (resolved.error || unreadable) {
    board = { items: [], error: resolved.error || unreadable }
    boardPath = ""
    raw = ""
  } else if (!found) {
    board = null
    boardPath = ""
    raw = ""
  } else if (found !== boardPath || text !== raw) {
    boardPath = found
    raw = text
    try {
      board = JSON.parse(text)
      const problem = boardFormatProblem(board)
      if (problem) board = { items: [], error: problem }
      // orch 의 보드 읽기처럼 객체가 아닌 항목은 뺀다. 하나가 깨져도 창과 /board 명령이 살아 있어야 한다
      if (Array.isArray(board?.items)) board.items = board.items.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    } catch (failure) {
      board = { items: [], error: String(failure && failure.message ? failure.message : failure) }
    }
  }
  refreshStatus($)
}

async function loadPrRefresh($) {
  const file = boardPath
  const root = rootDir
  if (!file || !root) return
  const items = (board?.items || []).filter((item) => item.status !== "done")
  const repos = new Set()
  for (const item of items) {
    const home = item["feature-repo"] || root
    for (const row of stepRowsWithRaw(item)) {
      for (const n of stepPrNumbers(item, row)) for (const repo of itemPrRepos(item, n, root)) repos.add(repo)
    }
    for (const row of prRowsOf(item)) for (const pr of row.prs) repos.add(pr.repo || home)
  }
  if (!repos.size) return
  const previous = prRefresh.board === file ? prRefresh.repos : {}
  const failed = (repo) => ({ results: previous[repo]?.results || {}, failed: true })
  let read = {}
  try {
    read = JSON.parse(await run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/pr-refresh.ts", file, ...repos]))
  } catch {}
  if (file === boardPath) {
    prRefresh = { board: file, repos: Object.fromEntries([...repos].map((repo) => [repo, read?.[repo]?.results && !read[repo].failed ? read[repo] : failed(repo)])) }
  }
}

async function loadLive($) {
  if (approvalSelf.worker === true || liveBusy) return
  liveBusy = true
  const next = {
    at: 0,
    runId: "",
    workers: null,
    questions: null,
    prs: live.prs,
    marks: null,
    movement: null,
    queue: null,
    clouds: null,
    alertNotes: [],
    errors: {},
    terminals: [],
    gateWaits: null,
    askingDispatches: [],
    questionDispatches: new Map(),
  }
  let asking = []
  let openWorkers = []
  try {
    try {
      const current = JSON.parse(await run($, ["orca", "orchestration", "run-current", "--full", "--json"]))
      const runInfo = current && current.result && current.result.run
      next.runId = runInfo && runInfo.id ? runInfo.id : ""
    } catch (failure) {
      next.errors.workers = String(failure.message || failure)
    }
    if (next.runId) {
      try {
        const listed = await readBoardWorkerList(next.runId, (argv) => run($, argv))
        next.workers = listed.workers
        openWorkers = listed.open
      } catch (failure) {
        next.errors.workers = String(failure.message || failure)
      }
      try {
        // 끝난 dispatch 의 질문을 거르려면 살아 있는 dispatch 목록이 있어야 한다
        if (!next.workers) throw new Error("worker 목록을 읽지 못해 질문을 가릴 수 없어요")
        const result = await queryQuestions($, next.runId, next.workers)
        next.questions = result.questions
        next.questionsLimited = result.limited
        next.questionsUnverified = result.unverified
        next.alertNotes = result.notes
        asking = result.asking
        next.askingDispatches = result.askingDispatches
        next.questionDispatches = result.questionDispatches
      } catch (failure) {
        next.errors.questions = String(failure.message || failure)
      }
    }
    await Promise.all([
      loadPrRefresh($),
      readBoardTerminals(next.workers || [], (argv) => run($, argv)).then((terminals) => {
        next.terminals = terminals
      }),
      (async () => {
        if (!next.workers?.some((worker) => worker.host === "local" && worker.activity === "working")) return
        try {
          const root = await boardRoot($)
          if (!root) return
          const waits = JSON.parse(await run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/gate-activity.ts", root]))
          if (Array.isArray(waits) && waits.every((handle) => typeof handle === "string")) next.gateWaits = new Set(waits)
        } catch {
          /* 대기 여부를 확인할 수 없으면 움직임을 보이지 않는다 */
        }
      })(),
    ])
    // worker 줄의 멈춤 판정. orch 상주 루프와 같은 함수와 같은 입력이다(bin/worker-marks.ts 머리 주석)
    try {
      const root = await boardRoot($)
      if (root) {
        const argv = marksArgv(
          $.plugin.root + "/extensions/work-board/bin/worker-marks.ts",
          root,
          next.workers ? next.runId : "",
          asking,
          mergingIds(next.workers || [], live.prs),
          Boolean(next.errors.questions),
          openWorkers,
        )
        const marks = parseMarks(await run($, argv, MARKS_TIMEOUT_MS))
        next.marks = marks.marks
        next.movement = marks.settings
        if (marks.error) next.errors.marks = marks.error
      }
    } catch (failure) {
      next.errors.marks = String(failure.message || failure)
    }
    // 열린 PR 마다의 머지 줄. orch 의 읽기 전용 큐 조회를 쓴다
    const asked = live.prs
    const read = await readQueue($, asked)
    // 클라우드에서 도는 작업. orch 의 기록 파일만 읽는다
    try {
      const root = await boardRoot($)
      if (root) {
        next.clouds = parseCloudView(await run($, ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/cloud-sessions.ts", "--repo", root]))
        if (next.clouds.error) next.errors.clouds = next.clouds.error
      }
    } catch (failure) {
      next.errors.clouds = String(failure.message || failure)
    }
    try {
      next.at = await $.clock.now()
    } catch {
      // 세션이 끝난 뒤 늦게 끝난 읽기다. host 가 호출을 거절하므로 앞 상태를 그대로 둔다
      return
    }
    // 로컬 상태를 읽는 사이에 끝난 PR 조회의 결과와 오류를 덮지 않는다.
    next.prs = live.prs
    if (live.errors.prs) next.errors.prs = live.errors.prs
    // 그 사이 새 PR 목록이 왔으면 loadGithub 이 새 목록으로 읽은 것을 쓴다
    const { queue, error } = live.prs === asked ? read : { queue: live.queue, error: live.errors.queue }
    next.queue = queue
    if (error) next.errors.queue = error
    live = next
    liveRead = true
  } finally {
    liveBusy = false
  }
  refreshStatus($)
}

// 머지 큐와 열린 PR 의 독립 검증. orch 의 파일만 읽는다. 읽지 못하면 queue 는 null 이고 error 에 이유가 있다
async function readQueue($, prs) {
  try {
    const root = await boardRoot($)
    if (!root) return { queue: null, error: "" }
    const queue = parseQueueView(await run($, queueArgv($.plugin.root + "/extensions/work-board/bin/merge-queue.ts", root, prs)))
    return { queue, error: queue.error || "" }
  } catch (failure) {
    return { queue: null, error: String(failure.message || failure) }
  }
}

async function loadGithub($) {
  loadRepoUrl($)
  let succeeded = false
  try {
    // live 는 기다리는 사이 loadLive 가 새 객체로 바꿀 수 있다. 결과를 받은 뒤의 live 에 넣는다
    const prs = parsePullRequests(await github($, "prs"))
    // 새 커밋이나 새 PR 의 검증 판정을 다음 주기까지 모른 채 두지 않게, 목록과 함께 다시 읽어 한 번에 바꾼다
    const { queue, error } = await readQueue($, prs)
    live.prs = prs
    live.queue = queue
    if (error) live.errors.queue = error
    else delete live.errors.queue
    delete live.errors.prs
    succeeded = true
  } catch (failure) {
    live.errors.prs = String(failure.message || failure)
  }
  try {
    live.at = await $.clock.now()
  } catch {
    return
  }
  if (succeeded) prsReadAt = new Date(live.at).toISOString()
  refreshStatus($)
}

// isShown 은 다른 플러그인 창에 가려진 경우도 거른다. 표면이 없는 SDK 세션은 isPlaced 가 false 다.
async function pollNetwork($, force = false) {
  if (approvalSelf.worker === true) return
  let at
  try {
    at = await $.clock.now()
  } catch {
    return
  }
  let visible = false
  if (!force) {
    try {
      visible = (await $.ui.panes()).some((pane) => pane.id === PANE && pane.isPlaced && pane.isShown)
    } catch {}
  }
  const paused = !networkPoll.active(at, visible)
  if (paused !== networkPaused) {
    networkPaused = paused
    refreshStatus($)
  }
  return networkPoll.poll(
    at,
    visible,
    [
      { key: "prs", every: PR_MS, read: () => loadGithub($) },
      { key: "feedback", every: FEEDBACK_MS, read: () => loadFeedbackCount($) },
      { key: "version", every: VERSION_MS, read: () => loadLatest($) },
    ],
    force,
    () => $.clock.now(),
  )
}

async function loadFeedbackCount($) {
  if (feedbackBusy) return
  feedbackBusy = true
  try {
    const root = (await boardRoot($)) || (await startFolder($))
    const script = $.plugin.root + "/extensions/work-board/bin/feedback-count.ts"
    const count = Number((await run($, ["node", "--disable-warning=ExperimentalWarning", script, root], COMMAND_TIMEOUT_MS)).trim())
    if (Number.isSafeInteger(count) && count >= 0) feedbackCount = count
  } catch (error) {
    // 조회가 실패해도 버튼을 그릴 수 있게 직전 값을 남기고 원인을 한 줄 기록한다.
    console.warn("[work-board] 피드백 개수 조회 실패: " + String(error.message || error))
  } finally {
    feedbackBusy = false
  }
  $.ui.invalidate("ui.render")
}

// known_marketplaces.json 을 읽는다. 설정 폴더는 CLAUDE_CONFIG_DIR, 없으면 ~/.claude 다. 읽지 못하면 null
async function readKnownMarketplaces($) {
  try {
    const { exitCode, stdout } = await $.process.run(["sh", "-c", 'printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"'], { timeoutMs: COMMAND_TIMEOUT_MS })
    const dir = String(stdout || "").trim()
    if (exitCode !== 0 || !dir) return null
    return JSON.parse(await $.fs.read(dir + "/plugins/known_marketplaces.json"))
  } catch {
    return null
  }
}

// 설치본을 읽는다. 캐시 설치본은 세션 동안 바뀌지 않는다(갱신해도 /reload-plugins 전까지는 앞 설치본이 실려 있다).
// directory 설치본은 폴더를 그대로 읽으므로 받은 뒤 다시 읽어 머리 줄이 새 version 을 보이게 한다
async function loadInstall($) {
  const root = $.plugin.root
  try {
    const manifest = JSON.parse(await $.fs.read(root + "/.claude-plugin/plugin.json"))
    plugin.name = String(manifest.name || $.plugin.name || "")
    plugin.repository = String(manifest.repository || "")
    const config = configDirOf(root)
    const installed = config ? JSON.parse(await $.fs.read(config + "/plugins/installed_plugins.json")) : null
    const known = config ? null : await readKnownMarketplaces($)
    const install = installOf(root, installed, manifest, plugin.name, known)
    if (!install) throw new Error("installed_plugins.json 에 이 설치본이 없어요")
    if (install.kind !== "cache") {
      try {
        install.commit = (await run($, ["git", "-C", root, "rev-parse", "HEAD"])).trim()
      } catch {}
    }
    plugin.install = install
    plugin.error = ""
  } catch (failure) {
    plugin.install = null
    plugin.error = String(failure.message || failure)
  }
}

async function readNewerCacheVersion($, install, config) {
  const installed = JSON.parse(await $.fs.read(config + "/plugins/installed_plugins.json"))
  const rows = installed.plugins?.[install.key]
  const candidate = Array.isArray(rows) ? rows.find((row) => row && row.scope === install.scope && String(row.projectPath || "") === install.projectPath) : null
  if (candidate && comparePluginVersions(candidate.version, candidate.version) === null && candidate.installPath) {
    try {
      const manifest = JSON.parse(await $.fs.read(candidate.installPath + "/.claude-plugin/plugin.json"))
      candidate.version = manifest.version
    } catch {
      /* 설치본을 읽지 못하면 다음 확인에서 다시 본다 */
    }
  }
  return newerInstall(install, rows)
}

async function loadInstalledNewer($) {
  const install = plugin.install
  if (!install || install.kind === "tree") return
  try {
    let candidate
    if (install.kind === "directory") {
      const manifest = JSON.parse(await $.fs.read(install.dir + "/.claude-plugin/plugin.json"))
      candidate = comparePluginVersions(install.version, manifest.version) < 0 ? manifest.version : ""
    } else {
      const config = configDirOf($.plugin.root)
      if (!config) return
      candidate = await readNewerCacheVersion($, install, config)
    }
    const newer = candidate === reloadQueuedVersion ? "" : candidate
    if (newer !== plugin.installedNewer) {
      plugin.installedNewer = newer
      $.ui.invalidate("ui.render")
    }
    await runReloadIfReady($, plugin.installedNewer)
  } catch {
    /* 설정 기록이나 명령을 지금 읽지 못하면 다음 확인에서 다시 시도한다 */
  }
}

export async function runReloadIfReady($, installedNewer) {
  if (!installedNewer || reloadInFlight || reloadQueuedVersion === installedNewer || plugin.reloadFailedVersion === installedNewer) return false
  reloadInFlight = true
  try {
    const commands = await $.command.list()
    if (!commands.some((command) => command.name === "reload-plugins" && command.source === "builtin")) throw new Error("내장 reload-plugins 명령이 없다")
    await $.command.run({ command: "reload-plugins" })
    reloadQueuedVersion = installedNewer
    await loadInstall($)
    plugin.installedNewer = ""
    $.ui.invalidate("ui.render")
    return true
  } catch {
    plugin.reloadFailedVersion = installedNewer
    $.ui.invalidate("ui.render")
    return false
  } finally {
    reloadInFlight = false
  }
}

// main 의 최신 커밋과 그 커밋의 plugin.json version 을 읽는다. 실패하면 { error } 를 두고 다음 주기에 다시 읽는다
async function loadLatest($) {
  if (versionBusy || !plugin.repository) return
  versionBusy = true
  try {
    const commit = parseLsRemote(await run($, ["git", "ls-remote", plugin.repository, "refs/heads/main"], VERSION_TIMEOUT_MS))
    let version = ""
    const url = rawManifestUrl(plugin.repository, commit)
    if (url) {
      try {
        const manifest = JSON.parse(await run($, ["curl", "-fsSL", "--max-time", String(VERSION_TIMEOUT_MS / 1000), url], VERSION_TIMEOUT_MS + 2000))
        version = typeof manifest.version === "string" ? manifest.version : ""
      } catch {}
    }
    plugin.latest = { commit, version }
  } catch (failure) {
    plugin.latest = { error: String(failure.message || failure) }
  } finally {
    versionBusy = false
  }
  $.ui.invalidate("ui.render")
}

// directory 설치본의 폴더가 받아도 되는 상태인지 본다. 아니면 refusal 을 단 오류를 던진다. 사용자의 작업 중인 변경을 덮지 않는다
async function checkDirectory($, dir) {
  const git = async (...args) => $.process.run(["git", "-C", dir, ...args], { timeoutMs: COMMAND_TIMEOUT_MS })
  const refuse = (message) => Object.assign(new Error(message), { refusal: true })
  const branch = await git("rev-parse", "--abbrev-ref", "HEAD")
  const status = await git("status", "--porcelain", "--untracked-files=no")
  if (branch.exitCode !== 0 || status.exitCode !== 0) throw new Error((branch.stderr || status.stderr || "git 상태를 읽지 못했어요").trim().split("\n").pop())
  const reason = directoryRefusal(branch.stdout, status.stdout)
  if (reason) throw refuse(reason)
  const fetched = await $.process.run(["git", "-C", dir, "fetch", "origin", "main"], { timeoutMs: UPDATE_TIMEOUT_MS })
  if (fetched.exitCode !== 0) throw new Error((fetched.stderr || fetched.stdout || "종료 코드 " + fetched.exitCode).trim().split("\n").pop())
  const ancestor = await git("merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD")
  if (ancestor.exitCode !== 0) throw refuse("fast-forward 할 수 없어서 받지 않았어요")
}

// 갱신 명령이 성공한 뒤 이 세션이 읽은 것보다 새 설치본이 있는지. 마켓플레이스 사본이 낡았으면 claude plugin update 는 받은 것 없이 0 으로 끝난다.
// 확인하지 못하면 받은 것으로 본다. directory 설치본은 loadInstall 로 다시 읽은 뒤에 부른다
async function receivedUpdate($, install) {
  if (install.kind === "directory") return !install.commit || !plugin.install?.commit || plugin.install.commit !== install.commit
  if (comparePluginVersions(install.version, install.version) === null) return true
  try {
    return Boolean(await readNewerCacheVersion($, install, configDirOf($.plugin.root)))
  } catch {
    return true
  }
}

// p: 이 세션이 읽은 설치본의 scope 로 갱신하고, 새 설치본이 있으면 입력란에 /reload-plugins 를 채운다.
// 받은 것이 없거나 실패하면 toast 에 알리고 입력란은 그대로다
export async function updatePlugin($, install = plugin.install) {
  const command = updateCommand(install)
  if (!command || updating) return
  updating = true
  $.ui.toast((plugin.name || $.plugin.name) + " 플러그인을 갱신하는 중이에요")
  $.ui.invalidate("ui.render")
  try {
    if (install.kind === "directory") await checkDirectory($, install.dir)
    const { exitCode, stdout, stderr } = await $.process.run(command.argv, { timeoutMs: UPDATE_TIMEOUT_MS, ...(command.cwd ? { cwd: command.cwd } : {}) })
    if (exitCode !== 0) throw new Error((stderr || stdout || "종료 코드 " + exitCode).trim().split("\n").pop())
    if (install.kind === "directory") await loadInstall($)
    if (await receivedUpdate($, install)) {
      void $.prompt.fill({ text: "/reload-plugins" })
      $.ui.toast("갱신했어요. Enter 를 누르면 /reload-plugins 로 새 설치본을 읽어요")
    } else {
      $.ui.toast("새로 받은 버전이 없어요" + (install.kind === "cache" ? ". 마켓플레이스 사본이 낡았으면 claude plugin marketplace update 뒤에 다시 눌러 주세요" : ""))
    }
  } catch (failure) {
    $.ui.toast(failure && failure.refusal ? String(failure.message) : "플러그인 갱신 실패: " + String(failure.message || failure))
  } finally {
    updating = false
  }
  await loadLatest($)
}

// orch 에서 열린 승인 대기를 읽는다.
async function loadApprovals($, force = false) {
  const root = await boardRoot($)
  await loadTaskTool($, force)
  if (root !== approvalsRoot) {
    approvalsRoot = root
    approvals = { open: [], error: "" }
    readApprovalView = null
    approvalForm = null
    approvalReaderSkips = 0
    force = true
  }
  if (root && !readApprovalView && !force) approvalReaderSkips++
  if (root && (force || (!readApprovalView && approvalReaderSkips % 12 === 1))) {
    try {
      readApprovalView = await boardApprovalReader(root, $.plugin.root, (argv) => run($, argv), {
        exists: (file) => $.fs.exists(file),
        read: (file) => $.fs.read(file),
      })
    } catch (failure) {
      // 앞서 준비한 조회가 있으면 그것으로 읽는다. 없으면 승인이 없는 것처럼 보이지 않게 이유를 남긴다
      if (!readApprovalView) approvals = { ...approvals, error: String(failure.message || failure) }
    }
  }
  if (!readApprovalView) return
  try {
    // 이유만 온 답이면 앞서 읽은 승인을 남긴다
    const { open = approvals.open, error = "" } = await readApprovalView()
    approvals = { open, error }
  } catch (failure) {
    // 파일을 읽다 난 오류로 창의 시작을 멈추지 않는다
    approvals = { ...approvals, error: String(failure.message || failure) }
  }
  if (approvalForm && !approvals.open.some((e) => sameApproval(e, approvalForm))) approvalForm = null
  // worker 터미널인지는 승인 대기가 있을 때만 읽는다. 조회가 무겁다
  if (approvals.open.length > 0 && !approvalSelf.known) void loadApprovalSelf($, false)
  refreshStatus($)
}

// 이 창의 터미널과 worker 여부를 읽는다. 한 번 worker 로 본 터미널은 그 세션 동안 worker 로 둔다. 조회가 실패하면 worker 를 모른다(null)고 두고 버튼을 숨긴다
async function loadApprovalSelf($, live) {
  if (approvalSelfBusy) return
  approvalSelfBusy = true
  // 전체 조회(released 포함)가 한 번 성공하기 전에 --live 로 넘어가면 끝난 worker 터미널이 worker 가 아닌 것으로 읽힌다
  const useLive = live && approvalSelfFull
  const started = Date.now()
  let exitCode = null
  let terminal = null
  let worker = null
  let late = false
  let reason
  try {
    const cwd = await startFolder($)
    const result = await $.process.run(
      ["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/approvals.ts", ...approvalSelfArgs(live, approvalSelfFull)],
      cwd ? { timeoutMs: SELF_TIMEOUT_MS, cwd } : { timeoutMs: SELF_TIMEOUT_MS },
    )
    exitCode = result.exitCode
    if (result.timedOut === true) late = true
    if (exitCode !== 0) {
      const lines = String(result.stderr || "")
        .trim()
        .split("\n")
      throw new Error(lines.find((line) => line && !line.startsWith("STALE-BUNDLE ")) || lines[0] || "자식 프로세스가 실패했어요")
    }
    if (result.isStdoutTruncated) throw new Error("조회 결과가 출력 한도에서 잘렸어요")
    let value
    try {
      value = JSON.parse(result.stdout)
    } catch {
      throw new Error("조회 결과를 JSON으로 읽지 못했어요")
    }
    if (!value || ![true, false, null].includes(value.worker)) throw new Error("조회 결과에 worker 판정값이 없어요")
    terminal = typeof value.terminal === "string" ? value.terminal : null
    worker = value.worker
    if (worker === null && value.timeout === true) late = true
    reason = worker === null ? "worker 여부를 판정하지 못했어요 (worker=null" + (late ? ", Orca 시간 초과" : "") + ")" : "worker=" + worker
    if (!useLive && typeof worker === "boolean") approvalSelfFull = true
  } catch (failure) {
    reason = "self 조회 실패: " + String(failure?.message || failure).split(/[\r\n]/)[0]
  } finally {
    approvalSelfBusy = false
  }
  if (approvalSelf.worker === true && worker !== true) reason += " (이전에 worker로 확인한 창)"
  const ms = Date.now() - started
  const detail = reason + " | 터미널 " + (terminal ?? "확인되지 않음") + " | 종료 코드 " + (exitCode ?? "확인되지 않음") + " | " + ms + "ms | 플러그인 " + $.plugin.root
  const next = approvalSelf.worker === true ? true : worker
  approvalSelf = { known: true, terminal, worker: next, late: next === null && late, ms, detail }
  console.warn("[work-board] 승인 창 조회: " + detail)
  // 모르면 SELF_LIVE_MS 를 기다리지 않고 짧은 간격으로 한 번 더 확인한다. 그 뒤로는 주기 조회에 맡긴다
  if (next !== null) approvalSelfRetried = false
  else if (!approvalSelfRetried) {
    approvalSelfRetried = true
    $.clock.after(SELF_RETRY_MS, () => loadApprovalSelf($, true))
  }
  $.ui.invalidate("ui.render")
}

// 새로 고침 회차의 요약을 읽는다. 이 창에서 누른 회차의 대조가 끝났으면 한 번 알린다
async function loadSummary($) {
  if (summaryBusy) return
  summaryBusy = true
  try {
    const root = await boardRoot($)
    if (root !== summaryRoot) {
      summaryRoot = root
      summaryView = null
      const script = $.plugin.root + "/skills/orch/scripts/lib/board-queries/board-refresh-summary.ts"
      readSummaryView = root
        ? boardSummaryReader(() => run($, ["node", "--disable-warning=ExperimentalWarning", script, root]), {
            exists: (file) => $.fs.exists(file),
            read: (file) => $.fs.read(file),
          })
        : null
    }
    if (!readSummaryView) return
    const before = JSON.stringify(summaryView)
    summaryView = await readSummaryView()
    if (comparedHere(summaryView.summary, pressedRounds)) {
      for (const round of summaryView.summary.answers) pressedRounds.delete(round)
      $.ui.toast(refreshToast(summaryView.summary))
    }
    if (JSON.stringify(summaryView) !== before) $.ui.invalidate("ui.render")
  } finally {
    summaryBusy = false
  }
}

// bin/refresh.ts 의 답. 회차를 돌리지 못했으면 던진다
async function runRefresh($) {
  const root = (await boardRoot($)) || (await startFolder($))
  const result = await $.process.run(["node", "--disable-warning=ExperimentalWarning", $.plugin.root + "/extensions/work-board/bin/refresh.ts", "--repo", root], {
    timeoutMs: REFRESH_TIMEOUT_MS,
    ...(root ? { cwd: root } : {}),
  })
  if (result.timedOut === true) throw new Error(REFRESH_TIMEOUT_MS / 1000 + "초 안에 끝나지 않았어요")
  if (result.exitCode !== 0) throw new Error(firstErrorLine(result.stderr || "종료 코드 " + result.exitCode))
  let answer
  try {
    answer = JSON.parse(result.stdout)
  } catch {
    throw new Error("새로 고침의 답을 읽지 못했어요")
  }
  if (!answer || (!answer.summary && !answer.reason)) throw new Error("새로 고침의 답을 읽지 못했어요")
  return answer
}

// 「업무 상태 동기화」. 입력란과 모델을 거치지 않는다. 도는 동안 다시 누르면 무시한다
async function refreshNow($) {
  if (refreshing) return
  refreshing = true
  $.ui.invalidate("ui.render")
  try {
    const success = summaryView?.summary?.success
    let failure = null
    try {
      const { own, summary, reason } = await runRefresh($)
      if (own && summary) pressedRounds.add(summary.round)
      if (reason) failure = { reason, changed: summary, ...(summary ? { success } : {}) }
      else $.ui.toast(refreshToast(summary))
    } catch (error) {
      failure = { reason: String(error?.message || error), changed: null }
    }
    refreshFailure = failure && { ...failure, at: await $.clock.now() }
    if (failure) $.ui.toast(failedToast(failure.reason, failure.changed))
    await loadSummary($)
  } finally {
    refreshing = false
    $.ui.invalidate("ui.render")
  }
}

// 터미널 링크(file://)가 로컬 파일을 여는지는 터미널마다 달라 버튼으로 연다
async function openPreview($, path) {
  try {
    const { exitCode, stderr } = await $.process.run(["sh", "-c", 'open "$1" 2>/dev/null || xdg-open "$1"', "sh", path], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (exitCode !== 0)
      $.ui.toast(
        "미리보기를 열지 못했어요: " +
          (String(stderr || "")
            .trim()
            .split("\n")[0] || "종료 코드 " + exitCode),
      )
  } catch (failure) {
    $.ui.toast("미리보기를 열지 못했어요: " + String(failure.message || failure))
  }
}

async function openWorkerTerminal($, terminal) {
  try {
    const result = JSON.parse(await run($, ["orca", "terminal", "switch", "--terminal", terminal.handle, "--environment", terminal.host, "--json"]))
    if (result?.ok !== true || result.result?.navigated !== true) {
      const reason = result?.error?.message || result?.result?.reason
      throw new Error(typeof reason === "string" && reason ? reason : "Orca가 터미널 전환을 확인하지 못했어요")
    }
  } catch (failure) {
    $.ui.toast("터미널로 이동하지 못했어요 · " + String(failure.message || failure))
    void loadLive($)
  }
}

// 창이 승인 기록을 쓰는 유일한 자리다. 사람이 누른 버튼의 처리가 부른다. 스크립트가 지금 버전인지, 열려 있는지, worker 인지를 다시 확인한다.
// 성공하면 그 대기를 상자에서 바로 빼고, 실패하면 이유를 toast 로 보이고 상자는 그대로 둔다
async function pressApproval($, entry, action, note, origin) {
  const key = approvalKey(entry, "press")
  if (pressing.has(key)) return
  pressing.set(key, action)
  // press 는 worker 터미널인지 다시 읽느라 몇 초 걸린다. 누른 자리에서 바로 보내는 중임을 보인다
  $.ui.toast(pressLabel[action] + " 보내는 중이에요: " + entry.title)
  $.ui.invalidate("ui.render")
  try {
    const root = (await boardRoot($)) || (await startFolder($))
    await run($, approvalArgv($.plugin.root, root, entry, action, note, origin), PRESS_TIMEOUT_MS)
    approvals = { ...approvals, open: approvals.open.filter((e) => !sameApproval(e, entry)) }
    if (approvalForm && sameApproval(approvalForm, entry)) approvalForm = null
    unsentNotes.delete(approvalKey(entry, action))
    $.ui.toast(pressLabel[action] + " 보냈어요: " + entry.title)
  } catch (failure) {
    // 보내는 동안 글칸을 그리지 않아 적은 글이 사라진다. 다시 보낼 수 있게 글칸에 도로 넣는다
    if (note) unsentNotes.set(approvalKey(entry, action), note)
    else unsentNotes.delete(approvalKey(entry, action))
    $.ui.toast(pressToast(String(failure.message || failure)))
  } finally {
    if (armed?.key === approvalKey(entry, "approve")) armed = null
    try {
      await loadApprovals($)
    } finally {
      pressing.delete(key)
      $.ui.invalidate("ui.render")
    }
  }
}

// real 대기는 처음 누르면 기한만 걸고, 기한 안에 다시 눌러야 신호가 간다
async function approveApproval($, entry, event) {
  const key = approvalKey(entry, "approve")
  now = await $.clock.now()
  if (pressing.has(approvalKey(entry, "press"))) return
  if (entry.kind === "real" && armedState(armed, key, now) !== "armed") {
    armed = { key, until: now + REAL_ARM_MS }
    $.ui.toast("real 에 씁니다. 10초 안에 승인을 한 번 더 누르세요: " + entry.title)
    $.ui.invalidate("ui.render")
    try {
      $.clock.after(REAL_ARM_MS + 200, async () => {
        now = await $.clock.now()
        $.ui.invalidate("ui.render")
      })
    } catch {
      /* 다음 5초 읽기가 처음 상태로 돌린다 */
    }
    return
  }
  await pressApproval($, entry, "approve", "", (event && event.origin && event.origin.kind) || approvalOrigin)
}

// ---- 훅 ----

// 「오늘 시작」, 「정할 것 묻기」, 「오늘 마무리」, 「세션 끝내기」 버튼이 입력란에 채우는 요청문. 사용자가 Enter 를 눌러 보낸다.
// 훅이 직접 보내는 prompt.submit 은 모델에 닿지 않아 쓰지 않는다.
// 요청문에는 목표와 결과 모양만 두고 다섯 줄 안팎으로 쓴다. 방법과 규칙은 `orch board routine <이름>` 이 갖는다(skills/orch/scripts/lib/help/routines.ts)
export const START_PROMPT = [
  "오늘 작업을 시작하자.",
  "미뤄 둔 결정과 아침 확인 목록부터 보여 줘. 이미 정했거나 내가 직접 할 것은 빼고, 같은 주제끼리 네 개씩 끝까지 물어보고 답은 받는 대로 보드에서 비워 줘.",
  "그다음 끝난 것을 정리해 보드를 실제 상태에 맞추고, 상주 루프와 열린 PR, 확인 단계를 점검해 줘.",
  "결과는 정리 전후의 항목 수와 바뀐 항목, 남은 것, 막힌 것, 내가 정할 것만 짧게 알려 줘.",
  "절차는 `orch board routine start` 를 불러 그대로 따라 줘.",
].join("\n")

export const DECIDE_PROMPT = [
  "보드에서 막힌 것을 조사해 정리하고, 내가 정할 것만 물어봐 줘.",
  "결과가 없거나 오래됐거나 읽지 못했던 대상만 다시 읽고, 이번에도 못 읽으면 이유와 마지막 상태를 보여 주고 질문에서 빼 줘.",
  "묻기 전에 사용자가 할 것, 막고 있는 것, 진행 중, 이번에 정리한 것을 표 하나로 보여 줘.",
  "같은 주제끼리 네 개씩 남은 것이 없을 때까지 묻고, 답은 받는 대로 보드에서 비워 줘.",
  "절차는 `orch board routine decide` 를 불러 그대로 따라 줘.",
].join("\n")

// 「오늘 마무리」 는 「오늘 시작」 의 짝이다. 밤에 미룬 결정을 아침의 오늘 시작이 모은다
export const NIGHT_PROMPT = [
  "나는 이제 자러 갈게. 아침까지 작업을 계속 이어 가 줘. 머지, 정리, 다음 PR 띄우기는 평소대로 해 줘.",
  "되돌리기 어렵거나 돈, 권한, 공개 범위, 제품 방향을 바꾸는 결정과 운영 쓰기, 외부 게시는 하지 말고 아침 목록에 모아 줘.",
  "나머지는 오늘 내가 정한 원칙대로 대신 정하고, 정한 것과 근거를 아침에 보여 줘. 권장안이 「지금대로 두기」 인 것도 묻지 말고 여기에 적어 줘.",
  "절차는 `orch board routine night` 를 불러 그대로 따라 줘.",
].join("\n")

// 「세션 끝내기」 는 「오늘 마무리」 와 달리 일을 이어 가지 않고 이 세션의 루프를 끈다.
// 출력 형식과 종료 코드는 skills/orch/scripts/session/session-wrapup.ts 의 머리 주석이 정한다. 강제 종료는 사용자가 고른 뒤에만 한다
export const WRAPUP_PROMPT = [
  "이 세션을 끝내자. 보드를 연 이 저장소에서 `orch session wrapup` 으로 남은 것을 보고하고 루프를 꺼 줘.",
  "보고 전에 이 대화에서 적지 않은 지식은 `orch knowledge add` 로 적거나 없다고 밝히고, `orch knowledge bundle` 을 불러 줘.",
  "루프를 강제로 끄는 것은 내가 고른 뒤에만 해 줘.",
  "절차는 `orch board routine wrapup` 을 불러 그대로 따라 줘.",
].join("\n")

export const FEEDBACK_PROMPT = [
  "스킬 개선 피드백을 반영하자.",
  "후보를 판정하고 고칠 것은 worker 에게 맡겨 머지까지 확인한 뒤, 반영이나 기각 결과를 원래 저장소에 알려 줘.",
  "일하는 방식, 비용, 나에게 보이는 절차가 달라지는 것만 근거와 권장안을 붙여 물어봐 줘.",
  "절차는 `orch board routine feedback` 을 불러 그대로 따라 줘.",
].join("\n")

function fillPrompt($, text) {
  void $.prompt.fill({ text })
  $.ui.toast("입력란에 요청문을 채웠어요. Enter 를 누르면 보내요")
}

async function recordInput($, e, next) {
  networkPoll.input(await $.clock.now())
  return next(e)
}

// ui.press, ui.input 이벤트의 출처를 남긴다. 승인 기록에 확인용으로 실을 뿐 버튼을 막지 않는다.
// 이 두 이벤트에는 origin 필드가 없다(2026-11-10 실측: 사용자가 누른 기록이 모두 none 이었다). 대신 훅 호출을 일으킨 쪽 next.origin.plugin 을 남긴다.
// 사람이 누른 버튼은 엔진의 호출이라 engine 이다. 이 훅은 onPress, onSubmit 보다 먼저 돌아 그 처리가 이 값을 읽는다
async function recordOrigin($, e, next) {
  approvalOrigin = (e && e.origin && e.origin.kind) || (next && next.origin && next.origin.plugin) || "none"
  return recordInput($, e, next)
}

function onPromptSubmit($, e, next) {
  return ["composer", "bridge"].includes(e.origin?.kind) ? recordInput($, e, next) : next(e)
}

function onPromptChange($, e, next) {
  return ["history", "undo"].includes(e.origin?.kind) ? recordInput($, e, next) : next(e)
}

function onPaneFocus($, e, next) {
  return e.origin?.kind === "person" ? recordInput($, e, next) : next(e)
}

async function loadMotionSetting($) {
  try {
    motionEnabled = (await $.env.get("ORCH_BOARD_REDUCED_MOTION")) !== "1"
  } catch {
    motionEnabled = false
  }
}

export function register(on) {
  on("session.start", async ($, e, next) => {
    await loadMotionSetting($)
    try {
      schedules = (await $.state.get(SCHEDULES_REF)).value || []
    } catch {
      schedules = []
    }
    await loadApprovalSelf($, false)
    await loadFile($)
    await loadApprovals($, true)
    await loadSummary($)
    if (approvalSelf.worker !== true) {
      networkPoll.input(await $.clock.now())
      $.clock.every(FILE_MS, () => loadFile($))
      $.clock.every(FILE_MS, () => loadInstalledNewer($))
      $.clock.every(FILE_MS, () => loadApprovals($))
      $.clock.every(FILE_MS, () => loadSummary($))
      $.clock.every(SELF_LIVE_MS, () => {
        if (approvalSelf.worker !== true && approvals.open.length > 0 && approvalSelf.known) return loadApprovalSelf($, true)
      })
      $.clock.every(FILE_MS, () => pollNetwork($))
      $.clock.every(LIVE_MS, () => loadLive($))
      loadLive($)
      void loadInstall($).then(() => {
        $.clock.after(1000, () => loadInstalledNewer($))
        return pollNetwork($, true)
      })
    }
    await $.command.register({ name: "board", description: "작업 현황 창 열기", immediate: true })
    return next(e)
  })

  on("command.run", { command: "board" }, async ($) => {
    folded.clear()
    await loadMotionSetting($)
    await loadFile($)
    await loadApprovals($, true)
    await loadSummary($)
    networkPoll.input(await $.clock.now())
    loadLive($)
    void pollNetwork($, true)
    await $.ui.open({ id: PANE, title: "작업 현황", closeOnEscape: true })
    return {}
  })

  on("ui.close", { id: PANE }, async ($, e, next) => {
    await next(e)
    motionEnabled = false
    motionTimer?.cancel()
    motionTimer = undefined
    motionFrame = 0
  })

  // plugin 의 prompt.fill 과 정기 render 는 무조작 기한을 늘리지 않는다.
  on("prompt.change", onPromptChange)
  on("prompt.submit", onPromptSubmit)
  on("prompt.edit", recordInput)
  on("ui.press", recordOrigin)
  on("ui.input", recordOrigin)
  on("ui.select", recordInput)
  on("ui.focus", onPaneFocus)
  on("tool.call", { tool: "CronCreate" }, watchSchedule)
  on("tool.call", { tool: "CronDelete" }, watchSchedule)

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button, Link, Input } = $.ui.resolve(e)
    // 세션이 시작된 화면 대신 지금 보드를 그리는 화면을 확인한다.
    const animate = motionEnabled && INTERACTIVE_PANE_SURFACES.includes(e.surface)
    const activityInput = {
      workers: live.workers || [],
      terminals: live.terminals || [],
      answering: live.questions === null || approvals.error ? null : answeringDispatches(live.runId, live.questionDispatches, live.askingDispatches, approvals.open),
      gateWaits: live.gateWaits ?? null,
      now,
    }
    const workingBadge = () => {
      // 여러 줄이 작업 중이어도 화면 전체가 다음 프레임 한 번을 공유한다.
      if (animate && !motionTimer) {
        motionTimer = $.clock.after(WORKING_FRAME_MS, () => {
          motionTimer = undefined
          motionFrame = (motionFrame + 1) % WORKING_FRAMES.length
          $.ui.invalidate("ui.render")
        })
      }
      return Text({ key: "working", color: "cyan", children: [(animate ? WORKING_FRAMES[motionFrame] : "●") + " 작업 중"] })
    }
    const terminalButton = (key, terminal) =>
      Button({
        key: "terminal-open-" + key,
        label: "터미널 이동",
        plain: true,
        onPress: () => openWorkerTerminal($, terminal),
      })
    const activityParts = (key, activity, showWorking = true) =>
      activity
        ? [
            ...(showWorking && activity.working ? [workingBadge()] : []),
            ...(activity.answering ? [Text({ key: "answering", dimColor: true, children: ["답 기다림"] })] : []),
            ...(activity.terminal ? [terminalButton(key, activity.terminal)] : []),
            ...(activity.relativeTime ? [Text({ key: "last-output", dimColor: true, children: [activity.relativeTime] })] : []),
          ]
        : []
    // 머리말(「두레이」나 「업무」, 「PR」)과 번호를 대괄호로 감싸 제목과 구분하고, 밑줄 친 링크와 색으로도 가린다. 주소가 없으면 글자만 그린다
    const TAG_COLORS = { PR: "magenta" }
    const tagged = (key, tag, href, label, done = false) => {
      const look = { underline: Boolean(href), color: TAG_COLORS[tag] || "cyan", dimColor: done || (key === "task" && !href) }
      const text = "[" + tag + (label ? " " + label : "") + "]"
      return href ? Link({ key, href, children: [Text({ ...look, children: [text] })] }) : Text({ key, ...look, children: [text] })
    }
    const prLink = (n, item = null, key = "pr-" + n) => {
      const local = !(item && foreignPr(item, n, rootDir))
      return tagged(key, "PR", repoUrl && local ? repoUrl + "/pull/" + n : "", "#" + n)
    }
    const chipOf = (item, done) => {
      const chip = taskChip(item, taskTool)
      const claim = claimChip(item)
      const chips = [...(chip ? [tagged("task", chip.tag, chip.href, chip.label, done)] : []), ...(claim ? [tagged("claim", claim.tag, claim.href, claim.label, done)] : [])]
      return chips.length === 0 ? null : chips.length === 1 ? chips[0] : Box({ key: "chips", flexDirection: "row", columnGap: 1, children: chips })
    }
    const items = board && Array.isArray(board.items) ? board.items : []
    const cloudRows = cloudsByItem(items, live.clouds)
    const watched = watchedWorkers(items, live.workers, live.marks, cloudRows)
    const rank = (item) => (isBoardPriority(item.priority) ? item.priority : Number.MAX_SAFE_INTEGER + 1)
    const sectionItems = (status) => items.filter((item) => boardItemStatus(item, cloudRows) === status).sort((a, b) => rank(a) - rank(b))
    // 맡은 worker 가 없는 줄. 단계가 idle_min 넘게 worker 없이 남았으면 경과 시간을 붙이고 노란색으로 그린다
    // 판정 명령을 읽지 못했으면 orch 기본값(30분)으로 잰다
    // worker 목록을 읽지 못했으면 정말 worker 가 없는지 몰라 경과 시간을 붙이지 않는다
    const idleMin = live.workers === null ? 0 : live.movement ? live.movement.idleMin : 30
    const idleView = (item, rows) =>
      Text({ ...(idleStepMinutes(item, rows, now, idleMin) === null ? { dimColor: true } : { color: "yellow" }), wrap: "wrap", children: [workerNoneText(item, rows, now, idleMin)] })
    // worker 줄 끝의 멈춤·오류 글. 빨간색으로 붙인다
    const noteTexts = (worker) => workerNotes(worker, live.marks, live.alertNotes).map((note, i) => Text({ key: "note-" + i, color: "red", children: ["  " + note] }))

    const box = (key, color, label, children, gap = 0) =>
      Box({
        key,
        flexDirection: "column",
        borderStyle: "round",
        paddingX: 1,
        gap,
        children: [typeof label === "string" ? Text({ bold: true, color, children: [label] }) : label, ...children],
      })
    // 「지금 볼 것」 안의 묶음. 테두리는 바깥 상자만 그린다. 할 일이 있을 때만 제목에 색을 준다
    const part = (key, color, label, children) => Box({ key, flexDirection: "column", gap: 1, children: [Text({ bold: true, color, children: [label] }), ...children] })
    const dim = (key, text) => Text({ key, dimColor: true, wrap: "wrap", children: [text] })

    // 들여 쓴 한 줄. 공백 대신 Box 의 왼쪽 여백으로 들여 써서 줄바꿈된 뒷줄도 같은 자리에서 시작한다
    const indent = (key, left, child) => Box({ key, paddingLeft: left, children: [child] })
    const openPrs = new Map((live.prs || []).map((pr) => [pr.number, { ...openPrStatus(pr, live.queue, live.clouds), at: Date.parse(prsReadAt), draft: pr.draft }]))
    const withPrStatuses = (draw, key, refs, done) => {
      let known = false
      const statuses = uniquePrRefs(refs).flatMap((ref) => {
        const local = ref.repo === rootDir
        const saved = prRefresh.board === boardPath && Object.hasOwn(prRefresh.repos, ref.repo) ? prRefresh.repos[ref.repo] : undefined
        const status = linkedPrStatus(ref, done, now, saved, local ? openPrs.get(ref.number) : undefined, local && Boolean(live.errors.prs))
        if (!status) return []
        known ||= status.known
        const name = (local ? "" : ref.repo.split("/").filter(Boolean).at(-1) + " ") + "PR #" + ref.number
        return [
          Text({
            key: ref.repo + "#" + ref.number,
            wrap: "wrap",
            children: [
              Text({ color: "magenta", children: [name] }),
              " ",
              ...(status.lead ? [status.lead + " · "] : []),
              Text({ color: status.color, dimColor: status.dim, children: [status.label] }),
              ...(status.note ? [Text({ dimColor: true, children: [" · " + status.note] })] : []),
            ],
          }),
        ]
      })
      const line = draw(known)
      return statuses.length ? Box({ key: key + "-with-prs", flexDirection: "column", children: [line, Box({ flexDirection: "column", paddingLeft: 2 + STEP_MARK_WIDTH, children: statuses })] }) : line
    }
    const workerActivityLine = (key, label, activity) => {
      const parts = activityParts(key, activity, false)
      return parts.length ? Box({ key, flexDirection: "row", flexWrap: "wrap", columnGap: 1, children: [label, ...parts] }) : label
    }

    // 단계 한 줄: 표시 칸(끝냄 ✓, 지금 ▶, 남음과 참고 줄은 빈칸)과 본문. 모든 줄의 번호와 본문이 같은 열에서 시작하고,
    // 본문이 줄바꿈되면 뒷줄도 본문 열에서 시작한다. 끝낸 줄은 취소선과 흐림, 지금 단계는 굵게, 참고 줄은 흐리게 그린다
    // 활동 표시(작업 중, 답 기다림, 터미널 이동)는 본문과 한 칸씩 띄운다. extra 는 제 간격을 글에 담고 있어 그 한 칸을 더하지 않는다
    // extra 는 본문 뒤에 붙일 것이다. 글이면 흐리게 붙이고, 노드 배열이면(접힌 보기의 요약 버튼) 본문과 가로로 늘어놓는다
    const stepLine = (key, row, extra, activity, activityKey = key) => {
      const look = row.state === "done" ? { dimColor: true, strikethrough: true } : row.state === "now" ? { bold: true } : row.state === "note" ? { dimColor: true } : {}
      const parts = activityParts(activityKey, activity)
      // 배포 뒤 확인이 붙은 단계는 본문 뒤에 흐린 「확인 대기」 를 붙인다
      const body = Text({ ...look, children: [stepBody(row.text), ...(row.check ? [Text({ dimColor: true, children: ["  확인 대기"] })] : [])] })
      return Box({
        key,
        flexDirection: "row",
        paddingLeft: 2,
        children: [
          Box({ width: STEP_MARK_WIDTH, flexShrink: 0, children: [Text({ ...look, children: [stepMark(row)] })] }),
          Array.isArray(extra) || activity
            ? Box({
                flexDirection: "row",
                flexWrap: "wrap",
                children: [
                  parts.length
                    ? Box({ flexDirection: "row", flexWrap: "wrap", columnGap: 1, children: [Text({ wrap: "wrap", children: [body] }), ...parts] })
                    : Text({ wrap: "wrap", children: [body] }),
                  ...(extra || []),
                ],
              })
            : Text({ wrap: "wrap", children: [body, ...(extra ? [Text({ dimColor: true, children: ["  " + extra] })] : [])] }),
        ],
      })
    }

    // 요약 줄을 누르는 버튼. 접힌 글은 요약 글 그대로고 펼친 글은 뒤에 「 접기」 를 붙인다
    // 수 하나(「끝낸 단계 2개」)가 두 줄로 갈리지 않도록 그 안의 띄어쓰기는 줄바꿈하지 않는 공백(U+00A0)으로 쓴다
    const shownFolds = new Set() // 이번 그림에서 버튼으로 그린 「<항목 id>:<종류>」
    const nbsp = (text) => text.replace(/ /g, "\u00a0")
    // text 의 띄어쓰기는 부르는 쪽이 정한다. glue 는 「접기」 앞에 둘 공백이다
    const foldButton = (item, kind, text, glue = " ", look = { dimColor: true }) => {
      const open = folded.has(item.id + ":" + kind)
      return Button({
        key: "fold-" + item.id + "-" + kind,
        plain: true,
        onPress: () => {
          const id = item.id + ":" + kind
          if (!folded.delete(id)) folded.add(id)
          $.ui.invalidate("ui.render")
        },
        children: [Text({ ...look, children: [text + (open ? glue + "접기" : "")] })],
      })
    }

    // 클라우드 작업 한 줄. 제목에 세션 주소를 건다. 링크를 못 그리는 터미널은 Link 가 주소를 글자로 붙인다
    const cloudTitle = (row) => {
      const title = row.title || row.id
      return row.url ? Link({ key: "link", href: row.url, children: [Text({ color: "cyan", underline: true, children: [title] })] }) : title
    }
    // 루프가 더 고치라고 보내지 않는 까닭. 막히지 않았으면 빈 글이다
    const stuckText = (row) => {
      const failed = (row.pr && openPrs.get(row.pr)?.failed) || []
      const problems = stuckProblems(row, live.prs).map((kind) => (kind === "ci" && failed.length ? failText(failed).replace("✗ ", "") : PROBLEMS[kind]))
      return problems.length ? "막힘 · " + problems.join(", ") + " · 자동으로 더 고치지 않아요" : ""
    }
    const cloudRow = (row, inItem = false) => {
      const status = row.pr ? openPrs.get(row.pr) : undefined
      const stuck = stuckText(row)
      const shown = !stuck && status && (status.failed.length > 0 || status.stopped || status.fix || status.color === "red")
      const line = Text({
        key: "line",
        color: row.state === "overdue" ? "yellow" : undefined,
        wrap: "wrap",
        children: [
          "☁ ",
          cloudTitle(row),
          "  ·  " + cloudStatus(row).join("  ·  "),
          ...(row.pr ? ["  ·  ", prLink(row.pr, null, "cloud-row-pr")] : []),
          ...(shown ? ["  ·  ", Text({ color: status.color, dimColor: status.dim, children: [status.label] })] : []),
          ...(stuck ? ["  ·  ", Text({ color: "red", children: [stuck] })] : []),
        ],
      })
      const lost = !row.url && !inItem
      return Box({
        key: "cloud-" + row.id,
        paddingLeft: inItem ? 4 : 0,
        flexDirection: "column",
        children: [line, ...(lost ? [dim("url", "  세션 주소를 읽지 못했어요. 웹 목록에서 orch-" + row.id + " 를 찾아요")] : [])],
      })
    }
    // 항목 아래의 클라우드 작업은 요약 한 줄이고 버튼이다
    const itemClouds = (item, rows) => {
      if (rows.length === 0) return []
      shownFolds.add(item.id + ":cloud")
      const opened = rows.filter((row) => row.state === "pr-open").length
      const summary = "☁ 클라우드 " + rows.length + "개" + (opened ? "  ·  PR 열림 " + opened : "")
      return [indent("cloud", 2, foldButton(item, "cloud", summary)), ...(folded.has(item.id + ":cloud") ? rows.map((row) => cloudRow(row, true)) : [])]
    }

    // 접힌 보기의 단계 한 줄: 지금 단계 뒤에 끝낸 단계와 남은 단계의 수를 붙인다
    // 수는 줄이 있으면 버튼이다. 누르면 그 줄들을 적힌 순서대로 지금 단계 줄 위아래에 끼운다
    // 지금 단계 줄보다 앞에 적힌 줄은 위, 뒤에 적힌 줄은 아래다. 단계를 순서와 다르게 끝내도 적힌 순서를 지킨다
    // 줄이 없으면(수가 progress 값에서 났다) 지금처럼 글만 그린다. 진행 중과 대기 항목만 버튼을 그린다
    // 지금 단계가 없으면 수가 줄 맨 앞에 온다. 그때는 끝낸 단계 앞에 ✓ 를 붙여 표시 칸에서 시작하고, 끝낸 단계가 없으면 본문 열에서 시작한다
    // prLines 는 PR 줄이다. 접힌 보기에서도 모두 그리고, 순서가 prAfter 인 단계 줄(설계 단계) 바로 뒤에 끼운다
    const foldedSteps = (item, rows, activity, prLines = [], prAfter = -1) => {
      const reflected = new Set(prNumbers(item["merged-pr"]))
      const mergedInRows = prRowsOf(item).flatMap((row) => row.prs.filter((pr) => pr.merged))
      const drawStep = (key, row, extra, work, activityKey) => {
        const refs = stepPrNumbers(item, row).flatMap((number) =>
          itemPrRepos(item, number, rootDir).map((repo) => ({
            repo,
            number,
            merged: (repo === (item["feature-repo"] || rootDir) && reflected.has(number)) || mergedInRows.some((pr) => pr.number === number && (pr.repo || item["feature-repo"] || rootDir) === repo),
          })),
        )
        return withPrStatuses(() => stepLine(key, row, extra, work, activityKey), key, refs, row.state === "done")
      }
      const summary = stepSummary(rows, item.progress)
      const lists = foldLists(rows)
      const always = new Set([...activity.keys()].map((index) => rows[index]))
      const visibleTodo = lists.todo.filter((row) => always.has(row))
      lists.todo = lists.todo.filter((row) => !always.has(row))
      const summarySide = summary.now ? summary.now.counted : true
      const todo = Math.max(0, summary.todo - visibleTodo.filter((row) => row.counted === summarySide).length)
      const pressable = checkable(item)
      const parts = [
        ...(summary.done ? [{ kind: "done", text: (summary.now ? "" : "✓ ") + "끝낸 단계 " + summary.done + "개" }] : []),
        ...(todo ? [{ kind: "todo", text: "남은 단계 " + todo + "개" }] : []),
      ].map((part) => {
        if (!pressable || lists[part.kind].length === 0) return Text({ dimColor: true, children: [nbsp(part.text)] })
        shownFolds.add(item.id + ":" + part.kind)
        return foldButton(item, part.kind, nbsp(part.text), "\u00a0")
      })
      const nowAt = rows.findIndex((row) => row.state === "now")
      // 참고 줄(번호 없는 줄)은 항목의 끝낸 단계나 남은 단계 목록을 하나라도 펼치면 함께 보인다. 접힌 보기에서는 그리지 않는다
      const anyOpen = pressable && (folded.has(item.id + ":done") || folded.has(item.id + ":todo"))
      const opened = rows.flatMap((row, at) => {
        if (at !== nowAt && activity.has(at)) return [{ at, line: drawStep(item.id + "-activity-" + at, row, undefined, activity.get(at)) }]
        if (!row.step && row.state === "note") return anyOpen ? [{ at, line: drawStep("fn-" + rows.indexOf(row), row) }] : []
        const kind = row.step && row.state === "done" ? "done" : row.step && row.state === "todo" ? "todo" : null
        return kind && pressable && folded.has(item.id + ":" + kind) ? [{ at, line: drawStep("f" + kind[0] + "-" + lists[kind].indexOf(row), row) }] : []
      })
      const nodes = parts.flatMap((part, i) => [...(i > 0 ? [Text({ dimColor: true, children: ["  ·  "] })] : []), part])
      const extra = nodes.length ? [Text({ children: ["  "] }), ...nodes] : []
      // 지금 단계가 없을 때의 수 줄은 끝낸 단계의 요약이라 PR 줄보다 앞에 둔다
      const ordered = [
        ...opened.filter(({ at }) => nowAt < 0 || at < nowAt),
        ...(summary.now
          ? [{ at: nowAt, line: drawStep("steps", summary.now, extra, activity.get(nowAt), item.id + "-steps") }]
          : nodes.length
            ? [{ at: -1, line: indent("steps", summary.done ? 2 : 2 + STEP_MARK_WIDTH, Box({ key: "counts", flexDirection: "row", flexWrap: "wrap", children: nodes })) }]
            : []),
        ...opened.filter(({ at }) => nowAt >= 0 && at > nowAt),
      ]
      const cut = ordered.findIndex(({ at }) => at > prAfter)
      const split = cut < 0 ? ordered.length : cut
      return [...ordered.slice(0, split).map(({ line }) => line), ...prLines, ...ordered.slice(split).map(({ line }) => line)]
    }
    // PR 줄 한 줄. 단계 줄과 같은 열에 그린다. 머지된 줄은 흐리게, 차례가 된 줄은 굵게 그리고 활동(작업 중, 답 기다림, 터미널 이동)을 뒤에 붙인다
    const prRowLine = (item, line, activity) => {
      const look = line.state === "done" ? { dimColor: true } : line.state === "now" ? { bold: true } : {}
      const parts = activityParts(item.id + "-row-" + line.key, activity)
      const body = Text({ wrap: "wrap", children: [Text({ ...look, children: [line.text] })] })
      return Box({
        key: "pr-row-" + line.key,
        flexDirection: "row",
        paddingLeft: 2,
        children: [
          Box({ width: STEP_MARK_WIDTH, flexShrink: 0, children: [Text({ ...look, children: [stepMark(line)] })] }),
          parts.length ? Box({ flexDirection: "row", flexWrap: "wrap", columnGap: 1, children: [body, ...parts] }) : body,
        ],
      })
    }

    // 머리 줄. 칩이 없으면 「표시 제목」 가로 한 줄이다.
    // 칩이 있으면 첫 줄에 표시와 칩, 다음 줄에 들여 쓴 제목을 둔다. 좁은 창에서 제목이 폭을 다 차지해 칩이 한 글자 폭으로 눌리지 않게 한다.
    // 제목만 버튼으로 그려 상태 확인 요청문을 채운다.
    // compact 는 접힌 항목이다. 칩과 작업 중 표시를 뺀다. 작업 중은 막대 줄에 있다
    const itemHead = (item, section, done, worker, active, compact = false) => {
      const chip = compact ? null : chipOf(item, done)
      // 요청 항목은 하는 일부터 보이고, 보낸 저장소와 번호는 뒤에 흐리게 둔다
      const request = requestView(item)
      const from = request ? [request.tag, request.number !== null ? "REQ" + request.number : null].filter(Boolean).join(" ") : ""
      const title = request ? [request.title, ...(from ? ["  ", Text({ key: "request-tag", bold: false, dimColor: true, children: [nbsp(from)] })] : [])] : [item.title || item.id]
      // 제목이 길어도 표시와 한 칸 간격이 눌리지 않는다
      const mark = Box({ key: "mark", flexShrink: 0, children: [Text({ color: section.color, children: [section.mark] })] })
      const titleView =
        done || (!checkable(item) && !cloudRows.has(item))
          ? Text({ key: "title", dimColor: done, strikethrough: done, bold: !done, wrap: "wrap", children: title })
          : Button({
              key: "check-" + item.id,
              plain: true,
              onPress: () => {
                const view = live.clouds
                const known = Boolean(view && !view.error && view.sessions.every((row) => Object.hasOwn(row, "item")))
                const sessions = cloudsByItem(items, view).get(item) ?? []
                fillPrompt($, itemPrompt(item, worker, ownPrs(item, live.prs, rootDir), live.workers !== null, { sessions, known, root: rootDir }))
                $.ui.invalidate("ui.render")
              },
              children: [Text({ key: "title", bold: true, wrap: "wrap", children: title })],
            })
      const titleLine = active && !compact ? Box({ key: "active-title", flexDirection: "row", flexWrap: "wrap", columnGap: 1, children: [titleView, workingBadge()] }) : titleView
      // 제목이 표시 폭만큼 줄어든 칸에서 줄바꿈하게 한다. 이 상자가 없으면 줄 끝의 글자가 잘린다
      if (!chip) return Box({ key: "head", flexDirection: "row", columnGap: 1, children: [mark, Box({ key: "title-box", flexShrink: 1, children: [titleLine] })] })
      return Box({
        key: "head",
        flexDirection: "column",
        children: [
          Box({ key: "chip-line", flexDirection: "row", flexWrap: "wrap", columnGap: 1, children: [mark, Box({ key: "chip-box", flexShrink: 0, children: [chip] })] }),
          indent("title-line", 2, titleLine),
        ],
      })
    }
    // 대기 항목의 첫 원인. 펼친 항목은 제목 아래에 그리고 PR 제목까지 보인다. 접힌 항목은 무엇을 기다리는지만 보인다
    const causeOf = (item) => (item.status === "wait" ? waitCauses([item])[0] : undefined)
    const firstCause = (item, section) => {
      const cause = causeOf(item)
      const name = cause ? causeName(cause, items, live.prs, rootDir) : ""
      return cause
        ? [
            indent(
              "cause",
              2,
              Text({ key: "cause-line", color: section.color, wrap: "wrap", children: [causeWaitText(cause, rootDir), ...(name ? [Text({ dimColor: true, children: ["  ·  " + name] })] : [])] }),
            ),
          ]
        : []
    }
    // 진행 중과 대기 항목 둘 이상이 함께 기다리는 원인. 대기 묶음 맨 위에 많이 막는 순서로 보인다
    const sharedCauses = () => {
      const doing = sectionItems("doing").map((item) => (item.status === "doing" ? item : { ...item, status: "doing" }))
      const groups = waitCauseGroups(waitCauses([...sectionItems("wait"), ...doing]), rootDir)
      const rest = groups.length - CAUSES_SHOWN
      return groups.length === 0
        ? []
        : [
            Box({
              key: "wait-causes",
              flexDirection: "column",
              children: [
                ...groups.slice(0, CAUSES_SHOWN).map((group, i) => Text({ key: "wait-cause-" + i, bold: true, wrap: "wrap", children: [causeGroupText(group, rootDir)] })),
                ...(rest > 0 ? [Text({ key: "wait-cause-rest", dimColor: true, wrap: "truncate", children: ["함께 기다리는 원인 " + rest + "개 더 있음"] })] : []),
              ],
            }),
          ]
    }

    // 진행 중과 대기 항목은 접혀 제목, 막대 줄, 「▶ 지금 단계」 다. 대기 항목은 지금 단계 대신 막대 줄에 첫 원인을 적는다.
    // 「자세히」 로 펼친 항목과 결정 필요 항목은 「표시 제목」, 대기 항목의 첫 원인, 막대, 담당·PR 줄(있을 때), 「▶ 지금 단계」, worker 줄을 그린다. 끝낸 단계와 남은 단계는 수 버튼으로 접는다
    // 완료 항목은 막대 줄이 없다
    const itemView = (item, section) => {
      const done = section.status === "done"
      const foldable = section.status === "doing" || section.status === "wait"
      const bar = progressBar(itemProgress(item), 10)
      const rows = done ? [] : stepRowsWithRaw(item)
      // worker 줄. 머리 주석의 workers 설명이 규칙이다. 완료 항목은 작업 중 줄만 그린다(옛 항목의 줄 하나는 그리지 않는다)
      const allRows = workerRowsFor(item, live.workers)
      const working = allRows.filter((row) => row.status === "working" && !(done && row.legacy))
      const itemPrs = ownPrs(item, live.prs, rootDir)
      const clouds = cloudRows.get(item) ?? []
      const prDisplay = itemPrDisplay(item, clouds, itemPrs, rootDir)
      const current = [...(item.owner ? [item.owner] : []), ...prDisplay.cloud.map((n) => prLink(n, null, "cloud-pr-" + n)), ...prDisplay.current.map((n) => prLink(n, item))]
      const separated = (parts) => parts.flatMap((part, i) => (i > 0 ? ["  ·  ", part] : [part]))
      const meta = separated(current)
      if (prDisplay.recorded.length) {
        const recorded = prDisplay.recorded.map(({ number, repo }, i) => (repo ? tagged("recorded-pr-" + i, "PR", "", "#" + number + " " + repo) : prLink(number, item)))
        meta.push(...(meta.length ? ["  ·  "] : []), "기록 PR ", ...separated(recorded))
      }
      const activity = boardActivity(
        done ? working : allRows,
        rows.map((row) => ({ ...row, number: parseStep(row.text)?.number })),
        activityInput,
        done ? undefined : { item, activePrs: (live.queue?.activePrs || []).filter((n) => !foreignPr(item, n, rootDir)) },
        done ? [] : activityPrRows(item, rootDir),
      )
      const lines = done ? [] : prRowLines(item)
      const drawPrLines = () =>
        lines.map((line) => {
          const row = prRowsOf(item).find((row) => row.id === line.id)
          const refs = (row?.prs || []).map((pr) => ({ ...pr, repo: pr.repo || item["feature-repo"] || rootDir }))
          const draw = (known) => prRowLine(item, known && row ? { ...line, text: rowPaneText(row, true) } : line, line.id ? activity.rows.get(line.id) : undefined)
          return withPrStatuses(draw, "pr-row-" + line.key, refs, line.state === "done")
        })
      // 제목 버튼의 요청문에는 대표 줄(작업 중 구현·후속 줄 가운데 worktree 칸과 같은 것)의 worker 하나를 넘긴다
      const lead = working.find((row) => (row.role === "impl" || row.role === "follow") && row.worktree === item.worktree)
      // 그 worker 가 없으면 일하고 있는 다른 줄(리뷰, 검증)의 worker 를 넘긴다
      const worker = (lead && lead.live) || workerFor(item, live.workers) || working.find((row) => row.live)?.live || null
      const barText = (text) => (text ? Text({ color: section.color, wrap: "truncate", children: [text] }) : Text({ dimColor: true, children: ["진행률 없음"] }))
      const barView = barText(bar)
      // 펼칠 것이 없는 항목에는 버튼을 두지 않는다
      const more = foldable && (meta.length || rows.length || lines.length || allRows.length || clouds.length || item.worktree || chipOf(item, false))
      if (more) shownFolds.add(item.id + ":detail")
      const detail = more ? foldButton(item, "detail", "자세히") : null
      if (foldable && !folded.has(item.id + ":detail")) {
        const cause = causeOf(item)
        const step = rows.find((row) => row.state === "now")
        const line = lines.find((line) => line.state === "now") || lines.find((line) => line.state === "todo")
        const said = step ? "▶ " + stepBody(step.text) + (step.check ? "  확인 대기" : "") : line ? "▶ " + line.text : clouds.length ? "☁ 클라우드 " + clouds.length + "개" : ""
        const lost = allRows.filter((row) => row.status === "lost").length
        const noted = (watched.get(item) ?? []).filter((worker) => workerNotes(worker, live.marks, live.alertNotes).length > 0).length
        const stalled = working.length === 0 && clouds.length === 0 && item.worktree ? idleStepMinutes(item, rows, now, idleMin) : null
        // 막대 칸의 폭이 같아 항목마다 막대도, 뒤의 글도 같은 열에서 시작한다. 뒤의 글이 길면 다음 줄로 넘어간다
        const sides = [
          Box({ key: "bar", width: BAR_CELL, flexShrink: 0, children: [barText(bar && bar.length > BAR_CELL ? bar.replace(/ \(\d+%\)$/, "") : bar)] }),
          ...(detail ? [detail] : []),
          ...(cause ? [Text({ key: "cause-line", color: section.color, wrap: "wrap", children: [causeWaitText(cause, rootDir)] })] : []),
          ...(activity.active ? [workingBadge()] : []),
          ...(lost ? [Text({ key: "lost", color: "red", bold: true, children: ["⚠ 끊긴 worker " + lost] })] : []),
          ...(noted ? [Text({ key: "noted", color: "red", bold: true, children: ["확인할 worker " + noted] })] : []),
          ...(stalled !== null ? [Text({ key: "stalled", color: "yellow", children: ["worker 없음 " + spanText(stalled)] })] : []),
        ]
        return Box({
          key: "item-" + item.id,
          flexDirection: "column",
          children: [
            itemHead(item, section, done, worker, activity.active, true),
            Box({ key: "now", flexDirection: "row", flexWrap: "wrap", columnGap: 2, paddingLeft: 2, children: sides }),
            ...(said && !cause ? [indent("now-text", 2, Text({ wrap: "wrap", children: [said] }))] : []),
          ],
        })
      }
      const rowView = (name, row) => {
        // 옛 항목의 줄 하나는 지금처럼 키 w 로 그린다
        const key = row.legacy ? "w" : name
        if (row.status === "working") {
          const label = Text({ key, color: "yellow", wrap: "wrap", children: [(row.legacy ? "⚙ worker " : "⚙ ") + workerRowLine(row, itemPrs), ...(row.live ? noteTexts(row.live) : [])] })
          return indent(key, 2, workerActivityLine(item.id + "-" + key, label, activity.workers.get(row)))
        }
        if (row.status === "lost") return indent(key, 2, Text({ key, color: "red", bold: true, wrap: "wrap", children: ["⚠ 끊김 " + (ROLE_LABELS[row.role] || row.role) + " " + row.worktree] }))
        return indent(key, 2, Text({ key, dimColor: true, wrap: "wrap", children: ["✓ " + workerRowLine({ ...row, live: null }, itemPrs)] }))
      }
      // 끝난 worker 는 요약 한 줄이고 버튼이다. 펼치면 그 줄 아래에 끝난 줄만 그린다(작업 중과 끊김 줄은 그대로다)
      const ended = allRows.filter((row) => row.status === "done")
      const pressable = !done && checkable(item)
      const endedOpen = pressable && folded.has(item.id + ":workers")
      if (ended.length > 0 && pressable) shownFolds.add(item.id + ":workers")
      const endedText = "✓ 끝난 worker " + ended.length
      const endedViews =
        ended.length === 0
          ? []
          : [
              indent("wd", 2, pressable ? foldButton(item, "workers", endedText) : Text({ key: "wd", dimColor: true, children: [endedText] })),
              ...(endedOpen ? ended.map((row, i) => rowView("wd-" + i, row)) : []),
            ]
      const workerViews = done
        ? working.map((row, i) => rowView("w-" + i, row))
        : [...working.map((row, i) => rowView("w-" + i, row)), ...allRows.filter((row) => row.status === "lost").map((row, i) => rowView("wl-" + i, row)), ...endedViews]
      return Box({
        key: "item-" + item.id,
        flexDirection: "column",
        children: [
          itemHead(item, section, done, worker, activity.active),
          ...firstCause(item, section),
          ...(done ? [] : [indent("bar", 2, barView)]),
          ...(detail ? [indent("detail", 2, detail)] : []),
          ...(meta.length
            ? [
                indent(
                  "meta",
                  2,
                  Text({
                    key: "meta",
                    dimColor: true,
                    wrap: "wrap",
                    children: meta,
                  }),
                ),
              ]
            : []),
          ...foldedSteps(item, rows, activity.steps, drawPrLines(), prRowsAfter(rows)),
          ...workerViews,
          ...itemClouds(item, clouds),
          ...(!done && working.length === 0 && clouds.length === 0 && item.worktree ? [indent("w", 2, idleView(item, rows))] : []),
        ],
      })
    }

    // 결정 필요: worker 질문 수와 수동 decide 항목의 남은 줄
    const decideRows = items.filter((item) => item.status === "decide").sort((a, b) => rank(a) - rank(b))
    const asked = Array.isArray(live.questions) ? live.questions : []
    const questionView = (q) => {
      const worker = Array.isArray(live.workers) ? live.workers.find((w) => w.id === q.dispatch) : null
      const who = worker && worker.worktree ? worker.worktree : q.dispatch || "worker"
      const decision = decisionOf(q.text)
      return Box({
        key: "q-" + q.id,
        flexDirection: "column",
        children: [
          Box({
            flexDirection: "row",
            columnGap: 1,
            children: [
              Text({ color: "red", children: ["◆"] }),
              Text({ bold: true, wrap: "wrap", children: [(q.type === "escalation" ? "막힘 · " : "질문 · ") + who + (q.repeats > 0 ? " · 다시 보냄 " + q.repeats : "")] }),
            ],
          }),
          ...(decision
            ? [
                Text({ bold: true, wrap: "wrap", children: ["  " + questionText(decision.title)] }),
                ...(decision.recommend ? [Text({ wrap: "wrap", children: ["  권장: " + questionText(decision.recommend)] })] : []),
              ]
            : [Text({ wrap: "wrap", children: ["  " + questionText(q.text)] })]),
        ],
      })
    }
    const questionError = live.errors.questions
    const decideView = () =>
      decideCount(decideRows) + asked.length === 0 && !questionError && !live.questionsUnverified
        ? []
        : [
            part("live-decide", questionError ? undefined : "red", questionError ? "결정 필요  확인 불가" : "결정 필요  " + (decideCount(decideRows) + asked.length), [
              ...(questionError ? [dim("qe", "읽지 못했어요: " + questionError)] : []),
              ...(live.questionsLimited ? [dim("ql", "최근 질문 100건과 읽지 않은 질문 최대 100건 기준이에요. 더 오래된 미답변은 빠질 수 있어요.")] : []),
              ...(live.questionsUnverified ? [dim("qu", `질문 ${live.questionsUnverified}개의 답변 여부를 확인하지 못했어요. 최근 메시지 ${MAX_REPLY_LIMIT}개까지 읽어요.`)] : []),
              ...asked.map(questionView),
              ...decideRows.map((item) =>
                boardItemStatus(item, cloudRows) === "doing"
                  ? Text({ key: "decision-" + item.id, wrap: "wrap", children: [(item.title || item.id) + " · 진행 중 항목에서 확인"] })
                  : itemView(item, SECTIONS[0]),
              ),
            ]),
          ]

    // 승인 대기: 모든 Run 이 올린 열린 대기. 누를 수 있는 창에만 「승인」, 「고쳐 달라」, 「명령 채우기」 를 그린다.
    // 판정(지금 버전인지, 열려 있는지, worker 인지)은 press 스크립트가 다시 하고, 창의 판정은 버튼을 그릴지 정하는 데만 쓴다
    const approvalRow = (entry) => {
      const wait = approvalWait(entry.createdAt, now)
      const controls = approvalControls(entry, approvalSelf)
      const approveKey = approvalKey(entry, "approve")
      const reviseKeyOf = approvalKey(entry, "revise")
      const declineKey = approvalKey(entry, "decline")
      const armedNow = armedState(armed, approveKey, now) === "armed"
      const sending = pressing.get(approvalKey(entry, "press"))
      const formAction = approvalForm && sameApproval(approvalForm, entry) ? approvalForm.action : null
      const toggleForm = (action) => {
        if (pressing.has(approvalKey(entry, "press"))) return
        approvalForm = approvalForm && sameApproval(approvalForm, entry) && approvalForm.action === action ? null : { id: entry.id, version: entry.version, action }
        $.ui.invalidate("ui.render")
      }
      const real = entry.kind === "real" && entry.real ? entry.real : null
      const stamp = clockOf(entry.createdAt)
      return Box({
        key: "approval-" + entry.id,
        flexDirection: "column",
        children: [
          Box({
            key: "head",
            flexDirection: "row",
            flexWrap: "wrap",
            columnGap: 1,
            children: [
              Text({ key: "mark", color: real ? "red" : "yellow", children: ["●"] }),
              Text({ key: "title", bold: true, wrap: "wrap", children: [entry.title] }),
              Text({ key: "kind", color: real ? "red" : undefined, dimColor: !real, children: ["[" + (APPROVAL_KINDS[entry.kind] || entry.kind) + "]"] }),
            ],
          }),
          indent(
            "meta",
            2,
            Box({
              flexDirection: "row",
              flexWrap: "wrap",
              children: [
                Text({ key: "at", dimColor: true, children: [(stamp ? stamp + " 올림  ·  " : "") + "기다린 "] }),
                Text({ key: "wait", color: wait.old ? "yellow" : undefined, dimColor: !wait.old, children: [wait.text] }),
                ...(entry.item ? [Text({ key: "item", dimColor: true, children: ["  ·  " + entry.item + (entry.step ? " " + entry.step + "단계" : "")] })] : []),
              ],
            }),
          ),
          ...(entry.then ? [indent("then", 2, dim("then", "승인하면: " + entry.then))] : []),
          ...(real
            ? [
                indent("real-target", 2, Text({ key: "real-target", color: "red", wrap: "wrap", children: ["대상 환경: " + real.target] })),
                indent("real-change", 2, Text({ key: "real-change", color: "red", wrap: "wrap", children: ["바꿀 것: " + real.change] })),
                indent("real-rollback", 2, Text({ key: "real-rollback", color: "red", wrap: "wrap", children: ["되돌리는 법: " + real.rollback] })),
              ]
            : []),
          ...(entry.command ? [indent("command", 2, Text({ key: "command", wrap: "wrap", children: ["! " + entry.command] }))] : []),
          // 게시 대상(PR, 업무 같은 https 주소)은 누르면 열리는 링크로 그린다. 주소 검사는 조회 모듈이 이미 했다
          ...(entry.links || []).map((href, i) =>
            indent("link-" + i, 2, Link({ key: "link-" + i, href, children: [Text({ color: "cyan", underline: true, wrap: "wrap", children: ["↗ " + href] })] })),
          ),
          ...(entry.preview
            ? [
                indent(
                  "preview",
                  2,
                  Box({
                    flexDirection: "row",
                    flexWrap: "wrap",
                    columnGap: 1,
                    children: [
                      Button({
                        key: "approval:" + entry.id + ":" + entry.version + ":open",
                        label: "미리보기 열기",
                        plain: true,
                        onPress: () => {
                          void openPreview($, entry.preview.path)
                        },
                      }),
                      Text({ key: "path", dimColor: true, wrap: "wrap", children: [entry.preview.path] }),
                    ],
                  }),
                ),
              ]
            : []),
          indent(
            "controls",
            2,
            controls === "press" && sending
              ? Text({ key: "sending", color: "yellow", bold: true, wrap: "wrap", children: [pressLabel[sending] + " 보내는 중이에요…"] })
              : controls === "press"
                ? Box({
                    flexDirection: "row",
                    flexWrap: "wrap",
                    columnGap: 4,
                    children: [
                      Button({
                        key: approveKey,
                        label: armedNow ? "⚠ 한 번 더 누르세요" : "승인",
                        variant: "primary",
                        onPress: (event) => {
                          void approveApproval($, entry, event)
                        },
                      }),
                      Button({
                        key: reviseKeyOf,
                        label: formAction === "revise" ? "고쳐 달라 그만" : "고쳐 달라",
                        onPress: () => toggleForm("revise"),
                      }),
                      ...(entry.kind === "post" ? [Button({ key: declineKey, label: "보내지 않음", onPress: () => toggleForm("decline") })] : []),
                      ...(armedNow ? [Text({ key: "armed", color: "red", bold: true, wrap: "wrap", children: ["⚠ real 에 씁니다. 10초 안에 「승인」 을 한 번 더 누르세요"] })] : []),
                    ],
                  })
                : controls === "fill"
                  ? Button({
                      key: "approval:" + entry.id + ":" + entry.version + ":fill",
                      label: "명령 채우기",
                      onPress: () => {
                        void $.prompt.fill({ text: "! " + entry.command })
                        $.ui.toast("입력란에 명령을 채웠어요. Enter 를 누르면 실행해요")
                      },
                    })
                  : controls === "text"
                    ? dim("text", "명령을 올린 코디네이터 창에서 눌러요")
                    : controls === "unknown"
                      ? dim("unknown", unknownSelfText(approvalSelf))
                      : dim("guide", controls === "checking" ? "누를 수 있는 창인지 확인하는 중이에요" : "코디네이터 창이나 다른 창에서 누르세요"),
          ),
          ...(controls === "guide" || controls === "unknown" ? [indent("self", 2, dim("detail", approvalSelf.detail))] : []),
          ...(controls === "press" && !sending && formAction === "revise"
            ? [
                indent(
                  "note",
                  2,
                  Input({
                    key: "approval-note:" + entry.id + ":" + entry.version,
                    ...(unsentNotes.has(reviseKeyOf) ? { value: unsentNotes.get(reviseKeyOf) } : {}),
                    label: "고칠 내용",
                    placeholder: "무엇을 고칠지 적으세요",
                    submitLabel: "보내기",
                    rows: 3,
                    autoFocus: true,
                    // 빈 글은 아무것도 부르지 않고 글칸을 남긴다
                    onSubmit: (value, event) => {
                      if (value.trim()) void pressApproval($, entry, "revise", value, (event && event.origin && event.origin.kind) || approvalOrigin)
                    },
                  }),
                ),
              ]
            : []),
          ...(controls === "press" && !sending && formAction === "decline" && entry.kind === "post"
            ? [
                indent(
                  "decline-note",
                  2,
                  Input({
                    key: approvalKey(entry, "decline-note"),
                    ...(unsentNotes.has(declineKey) ? { value: unsentNotes.get(declineKey) } : {}),
                    label: "이유 (선택)",
                    placeholder: "보내지 않는 이유를 적을 수 있어요",
                    submitLabel: "보내지 않음 확인",
                    rows: 3,
                    autoFocus: true,
                    onSubmit: (value, event) => {
                      void pressApproval($, entry, "decline", value, (event && event.origin && event.origin.kind) || approvalOrigin)
                    },
                  }),
                ),
              ]
            : []),
        ],
      })
    }
    const approvalView = () =>
      approvals.open.length === 0 && !approvals.error
        ? []
        : [
            part("approvals", approvals.open.length ? "yellow" : undefined, "승인 대기  " + approvals.open.length, [
              ...(approvals.error ? [dim("ae", "승인 대기를 읽지 못했어요: " + approvals.error)] : []),
              ...approvals.open.map(approvalRow),
            ]),
          ]

    // 항목에 붙지 않은 worker 만 칸으로 보인다. 없거나 모두 붙으면 칸을 그리지 않는다.
    // 이 worker 는 항목 아래에 나오지 않는다. 목록을 읽지 못한 오류는 그대로 보인다.
    const loose = unmappedWorkers(items, live.workers)
    const looseList = Array.isArray(loose) ? loose : []
    const looseRows = looseList.map((worker) => ({ status: "working", dispatch: worker.id, worktree: worker.worktree }))
    const looseActivity = boardActivity(looseRows, [], activityInput).workers
    // 상자는 접혀 있고 제목 줄이 버튼이다. 멈췄거나 오류를 낸 worker 의 수는 접힌 제목에도 적는다
    const workerBox = () => {
      if (live.errors.workers) return box("live-workers", "yellow", "worker  -", [dim("we", "읽지 못했어요: " + live.errors.workers)])
      shownFolds.add("live-workers:rows")
      const noted = looseList.filter((worker) => workerNotes(worker, live.marks, live.alertNotes).length > 0).length
      const title = "항목에 안 붙은 worker  " + looseList.length + (noted ? "  ·  확인할 worker " + noted : "")
      const rows = () =>
        looseList.map((worker, index) =>
          workerActivityLine(
            "w-" + worker.id,
            Text({ key: "w-" + worker.id, wrap: "wrap", children: ["▶ " + workerLine(worker, live.prs), ...noteTexts(worker)] }),
            looseActivity.get(looseRows[index]),
          ),
        )
      return box("live-workers", "yellow", foldButton({ id: "live-workers" }, "rows", title, "  ", { bold: true, color: "yellow" }), folded.has("live-workers:rows") ? rows() : [])
    }
    const workerView = !live.errors.workers && looseList.length === 0 ? [] : [workerBox()]

    // 클라우드에서 도는 작업과 시작을 기다리는 작업. 없으면 상자를 그리지 않는다. 기록이 깨졌으면 작업을 놓치지 않게 이유와 읽은 쪽을 함께 보인다
    // 상자는 접혀 있고 제목 줄이 버튼이다. 접힌 채로는 읽지 못한 이유만 보인다. 기한이 지났거나 막힌 작업은 제목에 수로만 세고, 이유는 펼친 줄에 있다
    const cloudBox = (clouds) => {
      const foldable = clouds.sessions.length + clouds.waits.length > 0
      if (foldable) shownFolds.add("live-clouds:rows")
      const open = foldable && folded.has("live-clouds:rows")
      const counts = [
        ["도는 중", clouds.sessions.filter((row) => CLOUD_STATES[row.state]).length],
        ["대기", clouds.waits.length],
        [HANDLED, lookClouds.length],
      ].flatMap(([label, count]) => (count > 0 ? [label + " " + count] : []))
      const title = "클라우드 작업" + (clouds.error ? "  -" : counts.length ? "  " + counts.join("  ·  ") : "")
      return box("live-clouds", "magenta", foldable ? foldButton({ id: "live-clouds" }, "rows", title, "  ", { bold: true, color: "magenta" }) : title, [
        ...(clouds.error ? [dim("ce", "읽지 못했어요: " + clouds.error)] : []),
        ...(open ? clouds.sessions.map((row) => cloudRow(row)) : []),
        ...(open ? clouds.waits.map((row) => Text({ key: "cloud-wait-" + row.id, dimColor: true, wrap: "wrap", children: ["☁ " + cloudWaitText(row)] })) : []),
      ])
    }
    const clouds = live.clouds
    const cloudView = () => (!clouds || (clouds.sessions.length === 0 && clouds.waits.length === 0 && !clouds.error) ? [] : [cloudBox(clouds)])

    // 열린 PR. 작성자 거르기: 지금 열린 PR 에 없는 작성자로 걸러 있으면 전체로 본다
    if (authorFilter && !prAuthors(live.prs).includes(authorFilter)) authorFilter = ""
    const allPrs = sortPullRequests(live.prs || [], (pr) => openPrs.get(pr.number))
    const sortedPrs = allPrs.filter((pr) => !authorFilter || pr.author === authorFilter)
    const groupOf = (pr) => prGroup(pr, openPrs.get(pr.number))
    const groupTexts = (list, groups) => Object.entries(groups).flatMap(([group, label]) => ((count) => (count > 0 ? [label + " " + count] : []))(list.filter((pr) => groupOf(pr) === group).length))
    const prAuthor = (pr) => (pr.author ? [Text({ dimColor: true, children: ["  @" + pr.author] })] : [])
    // 접힌 상자의 PR 한 줄: 표시, 번호와 제목, 판정. 제목은 자르지 않고 다음 줄로 넘긴다
    const prShort = (pr, key) => {
      const status = openPrs.get(pr.number)
      const said = (status.lead ? status.lead + " · " : "") + status.label.replace("✗ ", "")
      return Box({
        key,
        flexDirection: "row",
        columnGap: 1,
        children: [
          Box({ key: "mark", flexShrink: 0, children: [Text({ color: status.color, bold: true, children: [status.color === "red" ? "✗" : "●"] })] }),
          Text({
            key: "line",
            wrap: "wrap",
            children: [prLink(pr.number), " ", Text({ bold: true, children: [pr.title] }), ...prAuthor(pr), "  ", Text({ color: status.color, bold: true, children: [nbsp(said)] })],
          }),
        ],
      })
    }
    // 펼친 PR 하나: Draft/Ready, CI 요약, 머지 상태
    const prFull = (pr) => {
      const verdict = openPrs.get(pr.number)
      const line = boxMergeLine(live.queue, pr.number, verdict)
      return Box({
        key: "pr-" + pr.number,
        flexDirection: "column",
        children: [
          Box({
            flexDirection: "row",
            columnGap: 1,
            children: [
              Text({ color: verdict.color, dimColor: verdict.dim, bold: verdict.rank === 0, children: [verdict.rank === 0 ? "●" : pr.draft ? "○" : "◐"] }),
              Text({ bold: true, dimColor: pr.draft, wrap: "wrap", children: [prLink(pr.number), " " + pr.title, ...prAuthor(pr)] }),
            ],
          }),
          Box({
            flexDirection: "row",
            flexWrap: "wrap",
            children: [
              ...(!pr.draft ? [Text({ key: "stage", color: "cyan", children: ["  Ready"] }), Text({ key: "sep1", dimColor: true, children: ["  ·  "] })] : []),
              ...(verdict.lead ? [Text({ key: "lead", children: ["  " + verdict.lead + "  ·  "] })] : []),
              Text({ key: "verdict", color: verdict.color, dimColor: verdict.dim, bold: verdict.rank === 0, children: [(pr.draft && !verdict.lead ? "  " : "") + verdict.label] }),
              ...(verdict.problem ? [Text({ key: "problem", dimColor: true, children: ["  ·  " + verdict.problem] })] : []),
              Text({ key: "ci", dimColor: true, children: ["  ·  " + checkSummary(pr)] }),
            ],
          }),
          ...(line
            ? [
                Box({
                  key: "merge-line",
                  flexDirection: "row",
                  flexWrap: "wrap",
                  children: [
                    Text({ key: "state", color: line.color, wrap: "wrap", children: ["  " + line.text] }),
                    ...(line.since ? [Text({ key: "since", dimColor: true, children: ["  ·  " + line.since] })] : []),
                  ],
                }),
              ]
            : []),
        ],
      })
    }
    // 접힌 상자는 머지할 수 있거나 머지 중인 것만 줄로 보이고, 나머지는 수를 적은 버튼 하나로 접는다. 실패와 충돌의 이유는 펼친 줄에 있다
    const prRows = () => {
      const lines = sortedPrs.filter((pr) => ["merge", "merging"].includes(groupOf(pr))).slice(0, PRS_SHOWN)
      const rest = sortedPrs.filter((pr) => !lines.includes(pr))
      shownFolds.add("live-prs:rest")
      const counts = groupTexts(rest, PR_GROUPS)
      return [
        // 큐를 쓰는 저장소에서 루프 로그를 읽지 못했을 때만 한 번 알린다. PR 줄마다 「모름」 을 쓰지 않는다
        ...(live.queue && live.queue.enabled && live.errors.queue ? [dim("qe", "머지 대기 이유를 읽지 못했어요: " + live.errors.queue)] : []),
        ...(!live.queue && live.errors.queue ? [dim("qe", "머지 대기 이유와 독립 검증 기록을 읽지 못했어요: " + live.errors.queue)] : []),
        ...(folded.has("live-prs:rest") ? sortedPrs.map(prFull) : lines.map((pr) => prShort(pr, "pr-" + pr.number))),
        foldButton({ id: "live-prs" }, "rest", rest.length > 0 ? "나머지 PR " + rest.length + "개" + (counts.length ? " (" + counts.join(" · ") + ")" : "") : "자세히"),
      ]
    }
    // 코디네이터가 챙길 실패, 충돌, 막힘. 실패로 센 PR 의 클라우드 작업은 PR 로만 센다
    const failingPrs = allPrs.filter((pr) => groupOf(pr) === "fail")
    const lookClouds = (live.clouds?.sessions ?? []).filter((row) => cloudNeedsLook(row, live.prs) && !failingPrs.some((pr) => pr.number === row.pr))
    const prView = () =>
      live.prs === null && !live.errors.prs
        ? []
        : [
            box(
              "live-prs",
              "cyan",
              "열린 PR  " +
                (live.prs
                  ? prCount(sortedPrs.length, live.prs) +
                    "  ·  머지 가능 " +
                    prCount(sortedPrs.filter((pr) => groupOf(pr) === "merge").length, live.prs) +
                    (authorFilter ? "  ·  작성자 @" + authorFilter : "")
                  : "-"),
              live.errors.prs ? [dim("pe", "읽지 못했어요: " + live.errors.prs)] : sortedPrs.length === 0 ? [dim("p0", "열린 PR 이 없어요")] : prRows(),
            ),
          ]

    // 사용자만 할 수 있는 일: 지금 단계가 [ask] 인 항목. 같은 단계의 승인 대기가 열려 있으면 그쪽에만 보인다
    const askRows = [...items]
      .sort((a, b) => rank(a) - rank(b))
      .flatMap((item) => {
        if (!checkable(item)) return []
        const step = parseStepMark(stepRows(item).find((row) => row.state === "now")?.text)
        if (step?.mark !== "ask" || approvals.open.some((entry) => entry.item === item.id && Number(entry.step) === step.number)) return []
        return [{ item, text: step.body }]
      })
    const askView = () =>
      askRows.length === 0
        ? []
        : [
            part(
              "live-ask",
              "yellow",
              "직접 할 일  " + askRows.length,
              askRows.map(({ item, text }) =>
                Box({
                  key: "ask-" + item.id,
                  flexDirection: "column",
                  children: [
                    Box({
                      flexDirection: "row",
                      columnGap: 1,
                      children: [Text({ color: "yellow", children: ["●"] }), Text({ bold: true, wrap: "wrap", children: [requestView(item)?.title || item.title || item.id] })],
                    }),
                    indent("ask-step", 2, Text({ wrap: "wrap", children: [text] })),
                  ],
                }),
              ),
            ),
          ]

    // 지금 볼 것: 승인 대기, 결정 필요, 직접 할 일. 실패와 막힘은 오래 손대지 못한 것만 한 줄로 올린다
    const lookView = () => {
      const rows = [
        longStuckText(
          "막힌 PR",
          failingPrs.map((pr) => prMovedAt(pr, live.clouds)),
          now,
        ),
        longStuckText(
          "막힌 클라우드 작업",
          lookClouds.map((row) => cloudMovedAt(row, live.prs)),
          now,
        ),
      ].flatMap((text, i) => (text ? [Text({ key: ["look-stuck-prs", "look-stuck-clouds"][i], color: "yellow", bold: true, wrap: "wrap", children: ["● " + text] })] : []))
      const parts = [...approvalView(), ...decideView(), ...askView(), ...(rows.length ? [Box({ key: "look-rows", flexDirection: "column", children: rows })] : [])]
      // 읽지 못했거나 아직 읽지 않은 것이 있으면 볼 것이 없다고 하지 않는다. 이유는 그 원천의 상자에 있고, 상자를 그리지 못하는 원천만 여기에 적는다
      const unread = [
        ...(board && board.error ? ["보드"] : []),
        ...(live.errors.questions ? ["질문"] : live.errors.workers ? ["worker 와 질문"] : []),
        ...(live.questionsLimited ? ["최근 100건보다 오래된 질문"] : []),
        ...(approvals.error ? ["승인 대기"] : []),
        ...(live.errors.prs ? ["열린 PR"] : (live.prs || []).length >= PR_LIMIT ? [PR_LIMIT + "개를 넘는 열린 PR"] : []),
        ...(live.errors.clouds ? ["클라우드 작업" + (live.clouds ? "" : " (" + live.errors.clouds + ")")] : []),
      ]
      const later = [...(liveRead ? [] : ["실제 상태"]), ...(live.prs === null && !live.errors.prs ? ["열린 PR"] : [])]
      const notes = [
        ...(board && board.error ? [Text({ key: "board-error", color: "red", wrap: "wrap", children: ["board.json 을 읽지 못했어요: " + board.error] })] : []),
        ...(unread.length ? [Text({ key: "look-unread", wrap: "wrap", children: ["읽지 못한 것: " + unread.join(", ")] })] : []),
        ...(later.length ? [dim("look-later", "아직 읽지 않은 것: " + later.join(", "))] : []),
      ]
      if (parts.length === 0 && notes.length === 0) return Text({ key: "look-now", children: ["지금 볼 것이 없어요"] })
      return Box({
        key: "look-now",
        flexDirection: "column",
        borderStyle: "round",
        paddingX: 1,
        gap: parts.length > 0 ? 1 : 0,
        children: [Text({ bold: true, children: ["지금 볼 것"] }), ...parts, ...notes],
      })
    }
    // 상자 아래 한 줄. 고치는 중과 그 밖의 수는 열린 PR 상자의 버튼에 있다
    const countsView = () => {
      const groups = groupTexts(allPrs, { merge: "머지 가능", verify: PR_GROUPS.verify, running: PR_GROUPS.running, stopped: PR_GROUPS.stopped })
      const texts = [
        "진행 중 " + sectionItems("doing").length,
        "열린 PR " + (live.errors.prs ? "읽지 못함" : live.prs ? prCount(live.prs.length, live.prs) + (groups.length ? " (" + groups.join(" · ") + ")" : "") : "-"),
        "클라우드 " + (live.errors.clouds ? "읽지 못함" : live.clouds ? live.clouds.sessions.length : "-"),
      ]
      return dim("counts", texts.join(" · "))
    }

    // 수동 항목: 진행, 대기, 완료. 완료 칸은 기본으로 접혀 있고 눌러서 펼치고 접는다
    const doneToggle = (key, text) =>
      Button({
        key,
        plain: true,
        onPress: () => {
          doneOpen = !doneOpen
          $.ui.invalidate("ui.render")
        },
        children: [Text({ dimColor: true, children: [text] })],
      })
    const manualView = (section) => {
      const rows = sectionItems(section.status)
      // 대기 항목이 없어도 진행 중 항목이 함께 기다리는 원인이 있으면 대기 묶음을 그린다
      const causes = section.status === "wait" ? sharedCauses() : []
      if (rows.length === 0 && causes.length === 0) return []
      const views =
        section.status !== "done"
          ? rows.map((item) => itemView(item, section))
          : doneOpen
            ? [doneToggle("done-close", "눌러서 접기"), ...rows.map((item) => itemView(item, section))]
            : [doneToggle("done-open", "눌러서 펼치기")]
      return [box("section-" + section.status, section.color, section.label + "  " + rows.length, [...causes, ...views], section.status === "done" ? 0 : 1)]
    }

    // 접힌 보기에서 버튼이 사라진 목록(줄이 비었거나 항목이 사라짐)은 펼침 상태를 버린다. 다시 생기면 접힌 채 나온다
    // 보드를 읽지 못한 동안에는 지우지 않는다
    const lookNow = lookView()
    const counts = countsView()
    const cloudViews = cloudView()
    const prViews = prView()
    const sectionViews = SECTIONS.slice(1).flatMap(manualView)
    // 예약은 다음 실행 순서이고 날짜마다 묶는다. 왼쪽 칸은 시각, 오른쪽은 무슨 일인지다. 한 시간 안에 도는 줄은 시각과 남은 시간이 노란색이다
    // 제목을 누르면 원래 식, 만료, 프롬프트 전문을 펼친다. 펼침 상태는 단계 요약 줄과 같은 folded 에 「schedule:<예약 id>:detail」 로 둔다
    const scheduleNow = await $.clock.now()
    const activeSchedules = sortSchedules(visibleSchedules(schedules, scheduleNow))
    const scheduleRow = (row) => {
      const id = "schedule:" + row.id + ":detail"
      shownFolds.add(id)
      const open = folded.has(id)
      const soon = scheduleSoon(row, scheduleNow)
      const { time, title, left, repeat, detail } = scheduleParts(row, scheduleNow)
      return Box({
        key: "schedule-" + row.id,
        flexDirection: "row",
        paddingLeft: 2,
        children: [
          Box({ key: "time", width: SCHEDULE_CELL, flexShrink: 0, children: [Text({ bold: true, color: soon ? "yellow" : "cyan", children: [time] })] }),
          Box({
            key: "what",
            flexDirection: "column",
            flexShrink: 1,
            children: [
              Button({
                key: "fold-" + id,
                plain: true,
                onPress: () => {
                  if (!folded.delete(id)) folded.add(id)
                  $.ui.invalidate("ui.render")
                },
                children: [
                  Text({
                    wrap: "wrap",
                    children: [
                      Text({ bold: true, children: [title] }),
                      Text({ ...(soon ? { color: "yellow" } : { dimColor: true }), children: ["  " + left] }),
                      ...(repeat ? [Text({ color: "magenta", children: ["  ↻ " + repeat] })] : []),
                      ...(open ? [Text({ dimColor: true, children: ["  접기"] })] : []),
                    ],
                  }),
                ],
              }),
              ...(open
                ? scheduleDetail(row).map((line, i) => Text({ key: "schedule-" + row.id + "-" + i, dimColor: true, wrap: "wrap", children: [line] }))
                : detail
                  ? [Text({ key: "detail", dimColor: true, wrap: "truncate", children: [detail] })]
                  : []),
            ],
          }),
        ],
      })
    }
    const scheduleHead = () =>
      Text({
        children: [Text({ bold: true, color: "blue", children: ["예약  " + activeSchedules.length] }), Text({ dimColor: true, children: ["  이 세션을 닫으면 사라져요"] })],
      })
    const scheduleView = activeSchedules.length
      ? [
          box(
            "schedules",
            "blue",
            scheduleHead(),
            scheduleDays(activeSchedules, scheduleNow).map((day) =>
              Box({ key: "day-" + day.name, flexDirection: "column", gap: 1, children: [Text({ bold: true, children: [day.name] }), ...day.rows.map(scheduleRow)] }),
            ),
            1,
          ),
        ]
      : []
    // 이번 조회만 실패한 상자는 버튼이 없어도 펼친 상태를 남긴다. 다음 조회가 성공하면 그대로 이어진다
    if (live.errors.prs) shownFolds.add("live-prs:rest")
    if (live.errors.clouds) {
      shownFolds.add("live-clouds:rows")
      // 클라우드 작업 때문에 진행 중으로 보이던 항목은 조회가 실패한 동안 결정이나 대기로 돌아가 「자세히」 도 없어진다
      for (const item of board?.items ?? []) for (const kind of ["cloud", "detail"]) shownFolds.add(item.id + ":" + kind)
    }
    if (live.errors.workers) shownFolds.add("live-workers:rows")
    if (board && !board.error) for (const id of folded) if (!shownFolds.has(id)) folded.delete(id)
    for (const id of ["live-clouds:rows", "live-workers:rows"]) if (!shownFolds.has(id)) folded.delete(id)

    // 전체 진행률: 진행 중 항목들의 끝낸 단계 합 / 전체 단계 합
    const overall = overallProgress(items, cloudRows)
    const overallView = Box({
      key: "overall",
      flexDirection: "row",
      columnGap: 1,
      children: [
        Text({ bold: true, children: ["전체 진행률"] }),
        overall.total > 0 ? Text({ color: "yellow", children: [progressBar(overall.done + "/" + overall.total, 30)] }) : Text({ dimColor: true, children: ["진행률 없음"] }),
        ...(overall.missing > 0 ? [Text({ dimColor: true, children: ["· 진행률 없는 항목 " + overall.missing] })] : []),
      ],
    })

    const syncLine = refreshLine(summaryView, refreshFailure, now)
    const nothing = !board && live.workers === null && live.prs === null
    const updatedAt = Math.max(live.at || 0, Date.parse(board?.updatedAt) || 0)
    const updated = updatedAt ? new Date(updatedAt) : null
    const updateLabel = updated ? String(updated.getHours()).padStart(2, "0") + ":" + String(updated.getMinutes()).padStart(2, "0") + " 업데이트" : "읽는 중"
    // 머리 줄: 업데이트 시각 뒤에 플러그인 버전. 좁은 창에서는 버전이 다음 줄로 넘어간다
    const version = versionLabel(plugin.name || $.plugin.name, plugin.install, plugin.latest, plugin.error, plugin.installedNewer, plugin.installedNewer === plugin.reloadFailedVersion)
    const headView =
      approvalSelf.worker === true
        ? Text({ dimColor: true, children: ["로컬 보드 · 다시 열면 갱신해요"] })
        : Box({
            key: "updated-at",
            flexDirection: "row",
            flexWrap: "wrap",
            children: [
              Text({ key: "time", dimColor: true, children: [updateLabel + "  ·  "] }),
              Text({ key: "version", dimColor: version.dim, color: version.color, wrap: "wrap", children: [updating ? version.text + " · 갱신 중" : version.text] }),
            ],
          })
    return Box({
      flexDirection: "column",
      gap: 1,
      children: [
        lookNow,
        counts,
        overallView,
        headView,
        ...(legacyBoard
          ? [
              Text({
                key: "legacy-board",
                color: "yellow",
                wrap: "wrap",
                children: ["옛 위치의 보드(" + legacyBoard.old + ")는 읽지 않아요. 보드를 쓰는 세션을 멈춘 뒤 " + legacyBoard.fresh + " 로 옮겨 주세요."],
              }),
            ]
          : []),
        ...(nothing ? [dim("none", "보여 줄 작업이 없어요. orca run 이나 열린 PR, " + (boardFile.path || OLD_FOLDER + "/" + BOARD_NAME) + " 중 하나가 있어야 해요.")] : []),
        ...workerView,
        ...cloudViews,
        ...prViews,
        ...scheduleView,
        ...sectionViews,
        ...(syncLine ? [dim("refresh-line", syncLine)] : []),
        // 단축키는 맨 아래 한 줄이다. 버튼 폭의 합이 창보다 넓으면 다음 줄로 넘긴다. flexWrap 이 없으면 오른쪽 버튼이 잘린다(R4)
        Box({
          key: "shortcut-row",
          flexDirection: "row",
          flexWrap: "wrap",
          columnGap: 1,
          children: [
            Button({
              key: "start-today",
              label: "오늘 시작",
              hotkey: "s",
              plain: true,
              onPress: () => {
                fillPrompt($, START_PROMPT)
              },
            }),
            Button({
              key: "ask-decisions",
              label: "정할 것 묻기",
              hotkey: "q",
              plain: true,
              onPress: () => {
                fillPrompt($, DECIDE_PROMPT)
              },
            }),
            Button({
              key: "refresh-now",
              label: refreshing ? "동기화 중" : "업무 상태 동기화",
              hotkey: "u",
              plain: true,
              onPress: () => {
                void refreshNow($)
              },
            }),
            Button({
              key: "wrap-up-night",
              label: "오늘 마무리",
              hotkey: "n",
              plain: true,
              onPress: () => {
                fillPrompt($, NIGHT_PROMPT)
              },
            }),
            // 루프 설정과 상관없이 늘 보인다. 루프가 없는 저장소에서는 명령이 끌 루프가 없다고 알리고 정리와 보고만 한다
            Button({
              key: "end-session",
              label: "세션 끝내기",
              hotkey: "e",
              plain: true,
              onPress: () => {
                fillPrompt($, WRAPUP_PROMPT)
              },
            }),
            ...(feedbackCount > 0
              ? [
                  Button({
                    key: "feedback",
                    label: "피드백 반영 (" + feedbackCount + ")",
                    hotkey: "f",
                    plain: true,
                    onPress: () => {
                      fillPrompt($, FEEDBACK_PROMPT)
                    },
                  }),
                ]
              : []),
            Button({
              key: "pr-author",
              label: "작성자: " + (authorFilter ? "@" + authorFilter : "전체"),
              hotkey: "a",
              plain: true,
              onPress: () => {
                authorFilter = nextAuthor(live.prs, authorFilter)
                $.ui.invalidate("ui.render")
              },
            }),
            ...(updateButtonVisible(plugin.install, plugin.latest, plugin.installedNewer, plugin.reloadFailedVersion)
              ? [
                  Button({
                    key: "update-plugin",
                    label: updating ? "플러그인 갱신 중" : "플러그인 갱신",
                    hotkey: "p",
                    plain: true,
                    onPress: () => {
                      void updatePlugin($)
                    },
                  }),
                ]
              : []),
          ],
        }),
      ],
    })
  })
}
