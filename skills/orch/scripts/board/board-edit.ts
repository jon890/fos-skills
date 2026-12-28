// 보드 상태와 단계 명령. 검사와 저장은 board.ts 에 맡기고 결과 JSON 을 짧게 보인다.
// 사용법: orch board set <항목> [<상태>] [--title <제목>] [--task <주소>] [--task-ref <번호>] [--priority N|none] [--feature <폴더>] [--reason "<이유>"] | step <항목> <번호> done|undo|text "<글>"|auto|ask|plain|wait ["<조건>"]
//         orch board add-step <항목> "<글>" | show <항목>
//         orch board clear-done <항목> | clear-done --all (끝난 단계를 지우고 남은 단계를 1번부터 다시 매긴다. 번호를 쓰는 기록은 아래 clearDone 이 맞춘다)
// 공통: --repo DIR, --board FILE. text/add-step: --on "<PR> <사건>".
// 날짜를 기다리는 단계(조건에 YYYY-MM-DD 가 든 [wait])를 만들거나 바꾸는 step wait, step text, add-step 은 이유를 받는다(board-auto-advance 스펙 DECISION30).
//   --only-then "<이유>" 나 --no-alert "<이유>" 가운데 하나다. 줄 끝에 괄호로 남긴다(core/wait-basis.ts). text 와 add-step 은 글에 그 괄호를 이미 적었으면 옵션이 없어도 받는다.
//   둘 다 없으면 DATE-WAIT-REFUSED 글을 stderr 에 내고 종료 코드 1 로 보드를 두며, 날짜 대기가 아닌데 옵션을 주면 사용법 오류다. 이미 적힌 옛 단계는 이 검사와 관계없이 동작한다.
// set 에 --title 을 주면 없는 항목을 그 상태로 만든다. 단계가 없는 새 항목은 doing 이 될 수 없어(진행률이 없다) wait 로 만들고 add-step 뒤 doing 으로 바꾼다.
// 없는 항목에 add-step 하면 거절 이유 뒤에 항목을 만드는 명령을 알린다.
// 경고(stderr)는 board.ts 가 낸다: 단계 줄이 progress 의 전체 값을 넘으면 progress 를 지우고, 글에 #번호 와 머지 낱말이 있는데 --on 이 없으면 알린다.
// doing 으로 바뀌고 다음 단계가 [auto] 또는 기능 단계이면 worker 를 띄울지 stderr 에 한 줄 안내한다.
// step 과 add-step 은 단계를 쓴 뒤 항목 상태를 보드 동기화와 같은 규칙으로 바로 맞춘다(board-activity.ts 의 「기다리는 단계」). add-step 은 올리기만 한다. 줄을 차례로 더하는 중에 내리면 뒤에 할 일을 더해도 wait 로 남는다. 상태가 바뀌면 BOARD-STEP, BOARD-STEP-ADD 줄 끝에 status=<상태> 를 붙인다.
//   GitHub 를 부르지 않는다. PR 상태를 알아야 정할 수 있는 항목은 그대로 두고 다음 동기화가 맞춘다.
// add-step 의 글이 기능 단계를 적으려 한 것 같은데 단계로 읽히지 않으면(core/feature-stages.ts 의 unreadFeatureStageLine) 저장은 하고 STEP-FORM-WARN <항목> <번호>: <안내> 를 stderr 에 낸다.
// 쓴 보드가 이 세션의 /board 창이 보는 파일과 다르면 BOARD-OTHER 한 줄을 stderr 에 낸다(lib/board/board-window.ts). 쓰기와 종료 코드는 그대로다.
// --reason 은 상태를 done 으로 바꿀 때만 쓴다. 끝나지 않은 wait 단계가 있으면 이유 없이 거절하고, 이유를 주면 done-reason 칸에 남긴다.
// 짧은 출력: BOARD-SET, BOARD-STEP, BOARD-STEP-ADD 한 줄. show 는 BOARD 머리와 미완료 단계.
// clear-done 은 고친 항목마다 BOARD-CLEAR <항목> <지운 수> 0/<남은 수>, 없으면 BOARD-NONE. 건너뛴 이유는 stderr 다.
// undo 는 마지막 자동 반영(board.ts 의 「자동 반영 기록」)을 되돌리고 BOARD-UNDO <항목> <종류> PR #<N> 을(지금 값으로 둔 칸이 있으면 줄 끝에 괄호로 적는다), 거절하면 BOARD-UNDO-REFUSED <항목>: <이유> 와 종료 코드 1 을 낸다.
// check 는 배포 뒤 확인(board.ts 의 「배포 뒤 확인」)을 단계에 붙이고(--command 를 board.ts 의 --run 으로 넘긴다. --run 은 orch 의 Run 문맥 이름이라 쓰지 않는다) BOARD-CHECK <항목> <번호> PR #<N> 을, --clear 로 떼면 BOARD-CHECK-CLEAR <항목> <번호> 를 낸다.
//   붙이기 전에 설정 worker.readonly_tools 로 core/step-check.ts 의 checkCommand 를 불러, 루프가 돌리지 않을 명령이면 CHECK-WARN <항목> <번호>: <이유> 를 stderr 에 내고 저장은 한다.
//   show 와 list --full 은 확인이 붙은 단계 줄 끝에 `  [확인: <명령> → <기대 출력>]` 을 붙인다.
// worker-dismiss 는 코디네이터가 다시 띄울 일이 없다고 확인한 끊김(lost) 줄 하나를 끝남(done)으로 접고 BOARD-DISMISS <항목> <워크트리> <dispatch> 를 낸다.
//   줄은 워크트리 이름이나 dispatch 로 고른다. 없는 항목이나 줄, 끊김이 아닌 줄, dispatch 가 없는 줄, 접으면 보고로 세어지는 줄(보고 받기 단계, 기능 단계 보고, 리뷰나 검증 줄)은 BOARD-DISMISS-REFUSED <항목>: <이유> 와 종료 코드 1 이다.
//   루프의 끊김 줄 정리(board-sync.ts)가 접지 못한 줄(워크트리가 남았거나 열린 PR 이 있는 줄)을 사람이 확인한 뒤 접는 데 쓴다.
// mark 는 board.ts 의 mark 와 같은 동작이다. 줄은 answer 와 같이 show --full 이 보이는 이름으로 고른다. 2 는 2번 단계, L3 은 세 번째 줄이다(board.ts 의 mark 는 줄 번호만 받는다). BOARD-MARK <항목> <줄> done|undo 를 내고 항목 상태까지 바뀌면 끝에 status=<상태> 를 붙인다.
//   show 는 단계 번호가 없는 줄 앞에 그 번호를 `L3 ` 으로 붙인다. decide 항목은 --full 없이도 번호 없는 미완료 줄을 낸다. answer(board-answer.ts)와 같은 번호를 화면에서 고르게 하려는 것이다.
// pr-row 는 기능 항목의 PR 줄(board.ts 의 「PR 줄」) 하나의 진행 문구와 기다림을 따로 고치고 worker 줄을 그 줄에 배정한다. BOARD-PR-ROW <항목> <줄 글> 을 낸다.
//   빈 글(--progress '')은 그 덮어쓰기를 지운다. 표에서 빠져 번호가 없는 줄은 show --json 의 줄 id 를 --row-id 로 준다. 자동 상태는 루프가 쓴다
//   --drop 은 표에서 빠진 줄을 치우고 BOARD-PR-ROW <항목> dropped <줄 글> 을 낸다. 머지된 PR 이 걸린 줄과 표에 있는 줄은 거절한다
// ignore 는 다른 세션 PR 연결 기록(lib/board/board-follow-state.ts)에서 그 PR 을 ignored 로 두고 BOARD-IGNORE <항목> PR #<N> 을 낸다. 이미 항목의 merged-pr 칸에 든 PR 이면 그 칸에서 빼고 줄 끝에 알린다. 단계 표시는 바꾸지 않는다.
//   그 PR 을 항목에 직접 거는 명령(pr-row 의 --move 와 --assign, step text 와 add-step 의 --on, check 의 --pr)이 성공하면 제외가 풀리고, 결과 줄 끝에 알린다. 거절된 명령은 풀지 않는다.
//   이미 그 줄에 걸린 PR 을 다시 --move 하면 보드는 거절하지만 제외를 풀고 성공으로 끝낸다
// 진입점의 --full 은 모든 줄도 낸다. 종료 코드: 0 성공, 1 거절, 2 사용법·설정 오류.
import { existsSync, realpathSync, statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { clearUnmatched, releaseIgnored, unmatchedRecords, unmatchedLine, unmatchedResolved } from "../lib/board/board-unmatched.ts"
import { setRecord, updateFollowState } from "../lib/board/board-follow-state.ts"
import { parseArgs } from "node:util"
import { taskAdapter } from "../lib/board/task-adapters.ts"
import { normalizeRef } from "../core/task-adapters.ts"
import { FEATURE_STAGE_FORM, featureStageOfLine, unreadFeatureStageLine } from "../core/feature-stages.ts"
import { expandArgs } from "../lib/args.ts"
import { GET_FIELDS, itemSteps, itemTitle, prNumbers, readBoard, taggedItemSteps } from "../lib/board/board.ts"
import { mergePrSteps, stepPrs } from "../lib/board/board-ops.ts"
import { applyOp, find as findItem, STATUSES, stepsOf, uniqueStep, type BoardOp, type ClearDoneResult, type Fields, type GetField } from "../../../../modules/work-board/ops.ts"
import { sortBoardItems } from "../../../../modules/work-board/priority.ts"
import { fieldOf, itemObject, itemView, readBoardOrEmpty, type Item, type PurePlan } from "../../../../modules/work-board/store.ts"
import { createBoardIssue, featureRepoOf, noteBeforeBoardCreate, noteDeleting } from "../lib/board/issues.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { closedToday } from "../lib/board/tidy-state.ts"
import { otherBoardNotice } from "../lib/board/board-window.ts"
import { prRowsOf, rowText } from "../../../../modules/work-board/pr-rows.ts"
import { mainCheckout } from "../lib/git.ts"
import { fullAsked } from "../lib/output.ts"
import { withApprovalUpdate } from "../lib/board/approvals.ts"
import { isDeclined, isPending, latest, stateReason, type Approval } from "../core/approvals.ts"
import { copyStepLaunches } from "../lib/advance/step-launches.ts"
import { boardKey, remapReadyNotices } from "../lib/advance/step-ready.ts"
import { remapWaitEventNotices } from "../lib/advance/wait-events.ts"
import { withWorkAssignments } from "../lib/launch/work-assignment.ts"
import { hideEventTag, parseEventTag, STEP } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { checkCommand } from "../core/step-check.ts"
import { endCountsAsReport, boardWorkerRows } from "../core/board-workers.ts"
import { foldLostOps, LINE_NAME, lineLabel, namedLines, pickLines } from "../lib/board/board-ops.ts"
import { readonlyTools } from "../lib/advance/step-checks.ts"
import { boardHelp, boardUsage, DISMISS_NEXT, EDIT_VERBS, UNDO_NEXT } from "../lib/help/board.ts"
import { withNext } from "../lib/help/next.ts"
import { commandStatus } from "./board-activity.ts"
import { isDateCondition, waitBases, waitBasisProblem, withWaitBasis, WAIT_BASIS_KINDS, type WaitBasisKind } from "../core/wait-basis.ts"
import { LEAD_MARK } from "../../../../modules/work-board/item.ts"

// 날짜 대기를 거절할 때 두 기준과 대신 할 일을 한 번에 알린다
const DATE_WAIT_REFUSED = `날짜를 기다리는 단계에는 이유가 필요해 보드를 바꾸지 않았다. 둘 가운데 맞는 것을 고른다.
  --only-then "<이유>"  그때만 할 수 있다. 지금은 할 수 없고 그 시각에 할 동작이 있다
  --no-alert "<이유>"   아무도 알려 주지 않는다. 문제가 나도 알림이나 실패로 드러나지 않고 늦게 알면 되돌리기 어렵다(데이터 삭제, 결제, 운영 배포)
둘 다 아니면 단계를 만들지 않는다. 지금 확인하고 끝내거나 확인 없이 끝낸다. 규칙을 적으려던 것이면 설정이나 지침에 둔다. 사람이나 사건을 기다리는 것이면 조건에 날짜를 적지 않는다. 끝난 뒤 문제가 나면 새 항목을 만든다.`

const DASH_FIX = '- 로 시작하는 글은 그대로 받지 않는다. "10. - 하위 항목"처럼 단계 번호를 앞에 붙인다.'

// 인자 오류는 그 동작의 사용법 줄과 고칠 점만 낸다. 도움말 원본은 lib/help/board.ts 다
function rejectArgs(verb: string | undefined, fix: string): number {
  process.stderr.write(`사용법:\n${boardUsage(verb) || "orch board <동작> [인자]"}\n${fix}\n`)
  return 2
}

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  task: { type: "string" },
  "task-ref": { type: "string" },
  priority: { type: "string" },
  title: { type: "string" },
  feature: { type: "string" },
  repo: { type: "string" },
  board: { type: "string" },
  on: { type: "string" },
  command: { type: "string" },
  expect: { type: "string" },
  pr: { type: "string" },
  clear: { type: "boolean" },
  progress: { type: "string" },
  wait: { type: "string" },
  assign: { type: "string" },
  "row-id": { type: "string" },
  drop: { type: "boolean" },
  detach: { type: "string" },
  move: { type: "string" },
  merged: { type: "boolean" },
  json: { type: "boolean" },
  status: { type: "string" },
  done: { type: "boolean" },
  force: { type: "boolean" },
  all: { type: "boolean" },
  reason: { type: "string" },
  "only-then": { type: "string" },
  "no-alert": { type: "string" },
  undo: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

type View = {
  id: string
  status: string | null
  was: string | null
  number?: number
  progress: [number, number] | null
  priority?: number
  lines: { number: number | null; done: boolean; text: string; check?: { run: string; expect: string } }[]
}

// 단계 줄 한 줄. 확인이 붙은 줄은 끝에 확인 표시를 붙인다
function lineOut(line: View["lines"][number]): string {
  return `${line.done ? "✓ " : ""}${line.text}${line.check ? `  [확인: ${line.check.run} → ${line.check.expect}]` : ""}`
}

function priorityText(priority: number | undefined): string {
  return priority === undefined ? "" : ` 우선순위 ${priority}`
}

function featureFields(repo: string, board: string, id: string, folder: string): Fields {
  if (folder === "") return { feature: "" }
  let item: Record<string, unknown> = {}
  try {
    item = readBoard(board).find((row) => row.id === id) ?? {}
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
  }
  const checkout = featureRepoOf(repo, item)
  try {
    const root = realpathSync(checkout)
    const target = realpathSync(resolve(root, folder))
    const path = relative(root, target)
    if (path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path) && statSync(target).isDirectory()) {
      return { feature: path, "feature-repo": root }
    }
  } catch (e) {
    if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e
  }
  throw new Error(`--feature 에는 기능 저장소 안에 있는 폴더를 준다: ${folder}`)
}

// 쓴 보드를 이 세션의 /board 창이 보지 않으면 알린다. --board 로 파일을 직접 고른 쓰기는 뜻한 것이라 알리지 않는다
function noteOtherBoard(repo: string, file: string, explicit: string | undefined): void {
  const notice = explicit ? null : otherBoardNotice(repo, file)
  if (notice) process.stderr.write(`${notice}\n`)
}

// 연결 기록(lib/board/board-follow-state.ts)의 그 PR 을 ignored 로 둔다. 아직 본 적 없는 PR 이면 미리 적어 나중에도 붙이지 않는다.
// 이미 merged-pr 칸에 붙었으면 그 칸에서도 뺀다. 남겨 두면 그 PR 의 배포와 머지 사건이 계속 그 항목의 것으로 판정된다.
// 모두 되면 그 PR 의 못 맞춘 머지 기록도 지운다. 이 기록을 고치지 못하면 stderr 에 알리고, 다음 보드 동기화의 정리가 지운다
function ignoreLink(repo: string, file: string, id: string, pr: string): number {
  try {
    updateFollowState(repo, (state) => {
      const record = state.prs[id]?.[pr]
      if (record) record.state = "ignored"
      else setRecord(state, id, pr, { state: "ignored", mergedAt: "", stages: [], notified: null })
    })
  } catch (e) {
    process.stderr.write(`연결 기록을 쓰지 못했다: ${(e as Error).message}\n`)
    return 1
  }
  const left = (item: Record<string, unknown> | undefined): string | null => {
    const merged = prNumbers(item?.["merged-pr"])
    return merged.delete(pr) ? [...merged].join(", ") : null
  }
  let linked: boolean
  try {
    linked = left(readBoardOrEmpty(file).items.find((item) => item.id === id)) !== null
  } catch (e) {
    process.stderr.write(`연결 기록은 바꿨지만 보드를 읽지 못해 merged-pr 칸을 확인하지 못했다: ${file}: ${(e as Error).message}\n`)
    return 1
  }
  if (linked) {
    // 읽은 뒤 다른 프로세스가 칸을 바꿨을 수 있어 잠금 안에서 받은 항목으로 다시 정한다
    const written = writeBoard(file, (fresh) => {
      const merged = left(fresh.items.find((item) => item.id === id))
      return merged === null ? [] : [{ kind: "set", id, fields: { "merged-pr": merged } }]
    })
    if (written.code !== 0) {
      process.stderr.write(`연결 기록은 바꿨지만 merged-pr 칸에서 빼지 못했다: ${written.stderr}`)
      return written.code
    }
  }
  clearUnmatched(repo, id, pr)
  console.log(`BOARD-IGNORE ${id} PR #${pr}${linked ? " merged-pr 에서 뺐다. 단계 표시는 그대로다" : ""}`)
  return 0
}

// 보드에 보낼 것. 쓰기는 보드 동작 하나, 읽기는 board.ts 의 읽기 명령(items, get, item, view)과 같은 글을 만든다
type BoardCall = { op: BoardOp } | { read: "items"; statuses?: string } | { read: "get"; id: string; field: GetField; number?: number } | { read: "item" | "view"; id: string }

// board.ts 의 읽기 명령과 같은 stdout, stderr, 종료 코드다. 보드 파일이 없으면 빈 보드로 읽는다. 비어 있는 조회(get 의 null)는 4, 거절은 1 이다
function readCall(file: string, call: Exclude<BoardCall, { op: BoardOp }>): { code: number; stdout: string; stderr: string } {
  const refuse = (message: string) => ({ code: 1, stdout: "", stderr: `${message}\n` })
  let board
  try {
    board = readBoardOrEmpty(file)
  } catch (e) {
    return refuse(`board.ts: ${(e as Error).message}`)
  }
  if (call.read === "items") {
    const statuses = call.statuses === undefined ? null : call.statuses.split(",").map((value) => value.trim())
    const invalid = statuses?.find((value) => !STATUSES.includes(value))
    if (invalid !== undefined) return refuse(`status 는 ${STATUSES.join("|")} 중 하나다: ${invalid}`)
    return { code: 0, stdout: `${JSON.stringify(sortBoardItems<Item>(board.items.filter((item) => statuses === null || statuses.includes(String(item.status)))).map(itemObject))}\n`, stderr: "" }
  }
  const item = board.items.find((row) => row.id === call.id)
  if (!item) return refuse(`항목이 없다: ${call.id}`)
  if (call.read === "item") return { code: 0, stdout: `${JSON.stringify(itemObject(item))}\n`, stderr: "" }
  if (call.read === "view") return { code: 0, stdout: `${JSON.stringify(itemView(item, item.status))}\n`, stderr: "" }
  const get = call as Extract<BoardCall, { read: "get" }>
  const got = fieldOf(item, get.field, get.field === "step" ? get.number : undefined)
  if (!got.ok) return refuse(got.refusal.message)
  return {
    code: got.value === null ? 4 : 0,
    stdout: `${JSON.stringify({ id: item.id, field: get.field, ...(got.number === undefined ? {} : { number: got.number }), value: got.value })}\n`,
    stderr: "",
  }
}

// pr-row --move 나 --assign 으로 줄에 건 PR
function hungOnRow(file: string, op: Extract<BoardOp, { kind: "pr-row" }>): { pr: string; text: string } | null {
  if (op.move === undefined && op.assign === undefined) return null
  const item = readBoardOrEmpty(file).items.find((row) => row.id === op.id)
  const row = item && prRowsOf(item).find((one) => (op.rowId === undefined ? one.number === Number(op.number) : one.id === op.rowId))
  if (!item || !row) return null
  const pr = op.move ?? [...prNumbers(boardWorkerRows(item).find((worker) => worker.worktree === op.assign)?.pr)][0]
  return pr !== undefined && row.prs.some((one) => one.number === Number(pr)) ? { pr, text: rowText(row) } : null
}

// 끊김 줄 하나를 끝남으로 접는다. 동작 순서는 board-sync.ts 의 끊김 줄 정리와 같은 foldLostOps 다
function dismissLost(file: string, id: string, target: string): number {
  const refuse = (reason: string): number => {
    console.log(withNext(`BOARD-DISMISS-REFUSED ${id}: ${reason}`, DISMISS_NEXT))
    return 1
  }
  type LostRow = Parameters<typeof foldLostOps>[2]
  // 접을 줄. 접을 수 없으면 거절 이유다
  const pick = (items: Record<string, unknown>[]): string | { item: Record<string, unknown>; row: LostRow } => {
    const item = items.find((row) => String(row.id) === id)
    if (!item) return "항목이 없다"
    const rows = boardWorkerRows(item).filter((row) => row.worktree === target || row.dispatch === target)
    if (rows.length === 0) return `${target} 의 worker 줄이 없다`
    if (rows.length > 1) return `${target} 에 맞는 worker 줄이 여럿이다. 워크트리 이름이나 dispatch 하나로 고른다`
    const row = rows[0]
    if (row.status !== "lost") return `${row.worktree} 줄은 끊김이 아니다(${row.status})`
    // 보드 명령 worker-add 는 dispatch 없이 부르면 새 배정으로 보고 줄의 at 을 덮는다. 접힌 옛 줄이 최신 담당 줄로 보여 다른 worker 의 완료 보고를 가리므로 거절한다
    if (!row.dispatch) return `${row.worktree} 줄에 dispatch 가 없어 배정 시각을 지키며 접을 수 없다`
    if (endCountsAsReport(item, row)) return "접으면 보고나 리뷰 완료로 세어지는 줄이다(보고 받기 단계, 기능 단계 보고, 리뷰나 검증 줄). 단계나 항목을 먼저 고친다"
    return { item, row: { ...row, dispatch: row.dispatch } }
  }
  let picked: ReturnType<typeof pick>
  try {
    picked = pick(readBoard(file) as Record<string, unknown>[])
  } catch (e) {
    process.stderr.write(`보드를 읽지 못했다: ${file}: ${(e as Error).message}\n`)
    return 2
  }
  if (typeof picked === "string") return refuse(picked)
  // 세 동작은 따로 저장해 왔다. 둘째가 거절되면 첫째만 남던 것을 한 트랜잭션으로 묶어 전부 반영하거나 하나도 반영하지 않는다.
  // 읽은 뒤 같은 워크트리에 새 worker 가 붙었을 수 있어 잠금 안에서 받은 줄로 다시 정한다
  const result = writeBoard(file, (fresh) => {
    picked = pick(fresh.items)
    return typeof picked === "string" ? [] : foldLostOps(id, picked.item, picked.row)
  })
  if (result.code !== 0) {
    process.stderr.write(result.stderr)
    return result.code
  }
  if (typeof picked === "string") return refuse(picked)
  console.log(`BOARD-DISMISS ${id} ${picked.row.worktree} ${picked.row.dispatch}`)
  return 0
}

// 줄 하나를 끝내거나 되돌린다(board.ts 의 mark)
function markLine(file: string, id: string, name: string, undo: boolean): number {
  let changed = ""
  const written = writeBoard(file, (board) => {
    const item = findItem(board, id)
    if (!item) return { refuse: { kind: "no-item", message: `항목이 없다: ${id}` } }
    let number: number
    try {
      number = pickLines(namedLines(item), [name])[0].mark
    } catch (e) {
      return { refuse: { kind: "invalid", message: `${(e as Error).message}. 줄은 orch board show ${id} --full 로 본다` } }
    }
    const op: BoardOp = { kind: "mark", id, number, undo }
    // 받은 보드는 사본이라 먼저 적용해 바뀔 상태를 안다. 거절될 동작은 저장소가 같은 이유로 거절한다
    const was = item.status
    const now = applyOp(op, board).ok ? item.status : was
    changed = now === was ? "" : ` status=${String(now)}`
    return [op]
  })
  process.stderr.write(written.stderr)
  if (written.code === 0) console.log(`BOARD-MARK ${id} ${name} ${undo ? "undo" : "done"}${changed}`)
  return written.code
}

// 쓰려는 줄이 날짜를 기다리는 [wait] 줄인가. 번호를 적지 않은 add-step 의 글은 저장할 때 번호가 붙으므로 붙인 것으로 읽는다
function dateWaitLine(line: string): boolean {
  const body = line.replace(LEAD_MARK, "").trim()
  const mark = parseStepMark(STEP.test(body) ? body : `1. ${body}`)
  return mark?.mark === "wait" && isDateCondition(mark.condition)
}

type Basis = { kind: WaitBasisKind; reason: string }

// step text 와 add-step 의 글에 이유를 붙이거나 확인한다. 거절이면 종료 코드를, 아니면 저장할 글을 낸다
function basedLine(line: string, basis: Basis | null, usage: (fix: string) => number): number | string {
  if (!dateWaitLine(line)) return basis ? usage(`--${basis.kind} 은 날짜를 기다리는 [wait] 단계에만 준다`) : line
  if (basis) return withWaitBasis(line, basis.kind, basis.reason)
  const written = waitBases(line)
  const problem = written.map(waitBasisProblem).find((found) => found !== null)
  if (problem) {
    process.stderr.write(`${problem}\n`)
    return 1
  }
  if (written.length) return line
  process.stderr.write(`${DATE_WAIT_REFUSED}\n`)
  return 1
}

// 날짜 대기를 붙이는 step wait. 표시를 붙인 뒤 같은 트랜잭션에서 줄 끝에 이유를 적는다.
// 표시를 먼저 붙여 사건 단계 거절 같은 board 의 검사를 그대로 받는다
function basedWaitPlan(op: Extract<BoardOp, { kind: "step-mark" }>, basis: Basis): PurePlan {
  return (board) => {
    // 받은 보드는 사본이라 먼저 적용해 고친 줄을 읽는다. 거절될 동작은 저장소가 같은 이유로 거절한다
    const trial = structuredClone(board)
    if (!applyOp(op, trial).ok) return [op]
    const item = findItem(trial, op.id)
    const line = item && uniqueStep(item, Number(op.number))
    return line ? [op, { kind: "step-edit", id: op.id, number: op.number, text: withWaitBasis(line.text, basis.kind, basis.reason) }] : [op]
  }
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다.
// 실행 파일 경로(process.argv[1])로는 고르지 않는다. 테스트 실행기(github-memory-main.ts)가 argv[1] 을 이 파일로 바꾼 뒤 main 을 따로 불러 두 번 돈다
export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS, ["priority"]), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    const named = argv.find((token) => token !== "--" && !token.startsWith("-"))
    const dashed = argv.some((token) => token.startsWith("-") && !token.startsWith("--") && token !== "-h")
    return rejectArgs(named, dashed ? DASH_FIX : (e as Error).message)
  }
  const { positionals: args, values } = parsed
  if (values.help) {
    console.log(boardHelp(args[0], EDIT_VERBS))
    return 0
  }
  const [verb, id, third, action, text] = args
  let call: BoardCall
  const usage = (fix = "인자가 이 동작의 사용법과 맞지 않는다") => rejectArgs(verb, fix)
  const hasFieldEdit = [values.task, values["task-ref"], values.priority, values.title, values.feature].some((value) => value !== undefined)
  if (hasFieldEdit && verb !== "set") return usage()
  if (values.reason !== undefined && verb !== "set") return usage()
  const given = WAIT_BASIS_KINDS.filter((kind) => values[kind] !== undefined)
  if (given.length > 1) return usage("--only-then 과 --no-alert 는 하나만 준다")
  const basis: Basis | null = given.length ? { kind: given[0], reason: values[given[0]]! } : null
  if (basis && verb !== "step" && verb !== "add-step") return usage()
  if (basis) {
    const problem = waitBasisProblem(basis.reason)
    if (problem) return usage(problem)
  }
  if ([values.command, values.expect, values.pr, values.clear].some((value) => value !== undefined) && verb !== "check") return usage()
  if ((values.done || values.force) && verb !== "del") return usage()
  const rowEdit = [values.progress, values.wait, values.assign, values.drop, values.detach, values.move]
  if (values.merged && (verb !== "pr-row" || values.move === undefined)) return usage("--merged 는 pr-row 의 --move 와만 쓴다")
  if ([...rowEdit, values["row-id"]].some((value) => value !== undefined) && verb !== "pr-row") return usage()
  if (values.all && verb !== "clear-done") return usage()
  if (values.undo && verb !== "mark") return usage()
  if (verb === "clear-done" && (values.json || values.status !== undefined || values.on !== undefined)) return usage()
  if (verb === "del" && (values.json || values.status !== undefined || values.on !== undefined)) return usage()
  if ((values.json && !["get", "list", "show"].includes(verb)) || (values.status !== undefined && verb !== "list") || (values.on !== undefined && ["get", "list", "show"].includes(verb)))
    return usage()
  if (verb === "ignore") {
    if (args.length !== 3 || !/^#?\d+$/.test(third) || values.json || values.status !== undefined || values.on !== undefined) return usage()
    const repo = values.repo ?? process.cwd()
    let file: string
    try {
      file = boardPath(repo, values.board)
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`)
      return 2
    }
    const mainGuard = guardWrite(repo, "board ignore", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
    return ignoreLink(repo, file, id, third.replace("#", ""))
  }
  if (verb === "mark") {
    if (args.length !== 3 || !LINE_NAME.test(third) || values.json || values.status !== undefined || values.on !== undefined) return usage()
    const repo = values.repo ?? process.cwd()
    let file: string
    try {
      file = boardPath(repo, values.board)
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`)
      return 2
    }
    const mainGuard = guardWrite(boardRepo(repo, file), "board mark", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
    const marked = markLine(file, id, third.toUpperCase(), values.undo ?? false)
    if (marked === 0) noteOtherBoard(repo, file, values.board)
    return marked
  }
  if (verb === "worker-dismiss") {
    if (args.length !== 3 || !third.trim() || values.json || values.status !== undefined || values.on !== undefined) return usage()
    const repo = values.repo ?? process.cwd()
    let file: string
    try {
      file = boardPath(repo, values.board)
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`)
      return 2
    }
    const mainGuard = guardWrite(boardRepo(repo, file), "board worker-dismiss", values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
    const dismissed = dismissLost(file, id, third.trim())
    if (dismissed === 0) noteOtherBoard(repo, file, values.board)
    return dismissed
  }
  if (verb === "del" && args.length === 2 && !values.done) call = { op: values.force ? { kind: "del", id, exact: true } : { kind: "del-done", id } }
  else if (verb === "del" && args.length === 1 && values.done && !values.force) call = { op: { kind: "del-done", all: true } }
  else if (verb === "get" && GET_FIELDS.includes(third as (typeof GET_FIELDS)[number]) && ((third === "step" && args.length === 4 && /^\d+$/.test(action)) || (third !== "step" && args.length === 3)))
    call = { read: "get", id, field: third as GetField, number: third === "step" ? Number(action) : undefined }
  else if (verb === "get" && third !== undefined && !(GET_FIELDS as readonly string[]).includes(third))
    return usage(`모르는 칸이다: ${third}. 받는 칸: ${GET_FIELDS.filter((field) => field !== "step").join(" ")}, step <번호>`)
  else if (verb === "list" && args.length === 1) call = { read: "items", statuses: values.status }
  else if (verb === "set" && [2, 3].includes(args.length) && values.on === undefined && (third !== undefined || hasFieldEdit)) {
    if (values.reason !== undefined && third !== "done") return usage("--reason 은 상태를 done 으로 바꿀 때만 쓴다")
    if (typeof values.reason === "string" && !values.reason.trim()) return usage("--reason 에는 비지 않은 이유를 준다")
    const fields: Fields = {}
    if (values.title !== undefined) {
      if (!values.title.trim()) {
        process.stderr.write("--title 에는 비지 않은 제목을 준다\n")
        return 2
      }
      fields.title = values.title
    }
    if (values.task !== undefined) fields.task = values.task
    if (values["task-ref"] !== undefined) {
      try {
        fields["task-ref"] = values["task-ref"] ? normalizeRef(taskAdapter(values.repo ?? process.cwd()), values["task-ref"]) : ""
      } catch (e) {
        process.stderr.write(`${(e as Error).message}\n`)
        return 2
      }
    }
    call = { op: { kind: "set", id, ...(third === undefined ? {} : { status: third }), exact: true, fields, ...(values.priority !== undefined ? { priority: values.priority } : {}) } }
  } else if (verb === "show" && args.length === 2 && values.on === undefined) call = { read: values.json ? "item" : "view", id }
  else if (verb === "add-step" && args.length === 3) {
    const line = basedLine(third, basis, usage)
    if (typeof line === "number") return line
    call = { op: { kind: "step-add", id, text: line } }
  } else if (verb === "clear-done" && args.length === 2 && !values.all) call = { op: { kind: "clear-done", id } }
  else if (verb === "clear-done" && args.length === 1 && values.all) call = { op: { kind: "clear-done", all: true } }
  else if (verb === "check" && args.length === 3 && /^\d+$/.test(third) && !values.json && values.status === undefined && values.on === undefined) {
    // 보드 동작이 받는 꼴(단계 번호 1 이상, 비지 않은 명령과 기대 출력, PR 번호 하나)을 여기서 본다. board.ts 의 인자 검사와 같은 조건이다
    const CHECK_FIX = "check 에는 1 이상의 단계 번호와 --command, --expect, --pr(PR 번호 하나)가 필요하다. 떼려면 --clear 만 준다"
    if (!/^[1-9]\d*$/.test(third)) return usage(CHECK_FIX)
    if (values.clear) {
      if ([values.command, values.expect, values.pr].some((value) => value !== undefined)) return usage()
      call = { op: { kind: "step-check", id, number: third, clear: true } }
    } else {
      if (values.command === undefined || values.expect === undefined || values.pr === undefined) return usage()
      if (!values.command.trim() || !values.expect || !/^#?[1-9]\d*$/.test(values.pr)) return usage(CHECK_FIX)
      call = { op: { kind: "step-check", id, number: third, run: values.command, expect: values.expect, pr: values.pr } }
      let tools: string[]
      try {
        tools = readonlyTools(values.repo ?? process.cwd())
      } catch (e) {
        process.stderr.write(`${(e as Error).message}\n`)
        return 2
      }
      const verdict = checkCommand(values.command, tools)
      if (!verdict.ok) process.stderr.write(`CHECK-WARN ${id} ${third}: ${verdict.reason}. 루프는 이 명령을 돌리지 않고 알린다\n`)
    }
  } else if (verb === "pr-row" && !values.json && values.status === undefined && values.on === undefined) {
    // 줄은 번호나 --row-id 가운데 하나로 고른다
    const byId = values["row-id"] !== undefined
    if (args.length !== (byId ? 2 : 3) || (!byId && !/^[1-9]\d*$/.test(third)) || rowEdit.every((value) => value === undefined)) return usage()
    // 보드 동작이 받는 조합만 넘긴다. board.ts 의 인자 검사와 같은 조건이다
    const fixing = values.detach ?? values.move
    if (
      fixing !== undefined &&
      ((values.detach !== undefined && values.move !== undefined) || !/^#?[1-9]\d*$/.test(fixing) || [values.progress, values.wait, values.assign, values.drop].some((value) => value !== undefined))
    ) {
      return usage("--detach, --move 는 PR 번호 하나를 주고 다른 고침 옵션과 함께 쓰지 않는다")
    }
    if (values.drop && (!byId || [values.progress, values.wait, values.assign].some((value) => value !== undefined))) return usage("--drop 은 --row-id 와만 쓴다")
    // 배정하거나 떼고 옮기는 PR 을 줄에 걸 때 저장소 열쇠가 머지 반영과 같아야 해 주 checkout 경로를 함께 준다
    const repoKey = [values.assign, values.detach, values.move].some((value) => value !== undefined) ? { repo: mainCheckout(values.repo ?? process.cwd()) } : {}
    call = {
      op: {
        kind: "pr-row",
        id,
        ...(byId ? { rowId: values["row-id"]! } : { number: third }),
        ...(values.progress !== undefined ? { progress: values.progress } : {}),
        ...(values.wait !== undefined ? { wait: values.wait } : {}),
        ...(values.assign !== undefined ? { assign: values.assign } : {}),
        ...(values.drop ? { drop: true } : {}),
        ...(values.detach !== undefined ? { detach: values.detach.replace("#", "") } : {}),
        ...(values.move !== undefined ? { move: values.move.replace("#", "") } : {}),
        ...(values.merged ? { merged: true } : {}),
        ...repoKey,
      },
    }
  } else if (verb === "undo" && args.length === 2 && !values.json && values.status === undefined && values.on === undefined) call = { op: { kind: "undo", id } }
  else if (verb === "step" && /^\d+$/.test(third ?? "")) {
    if (action === "text" && args.length === 5) {
      const line = basedLine(text, basis, usage)
      if (typeof line === "number") return line
      call = { op: { kind: "step-edit", id, number: third, text: line } }
    } else if (basis && (action !== "wait" || !isDateCondition(text ?? null))) return usage(`--${basis.kind} 은 날짜를 기다리는 [wait] 단계에만 준다`)
    else if (["done", "undo"].includes(action) && args.length === 4 && values.on === undefined) {
      call = { op: { kind: "step", id, number: third, exact: true, ...(action === "undo" ? { undo: true } : {}) } }
    } else if (["auto", "ask", "plain"].includes(action) && args.length === 4 && values.on === undefined)
      call = { op: { kind: "step-mark", id, number: third, mark: action as "auto" | "ask" | "plain" } }
    else if (action === "wait" && (args.length === 4 || args.length === 5) && values.on === undefined) {
      if (isDateCondition(text ?? null) && !basis) {
        process.stderr.write(`${DATE_WAIT_REFUSED}\n`)
        return 1
      }
      call = { op: { kind: "step-mark", id, number: third, mark: "wait", ...(text === undefined ? {} : { condition: text }) } }
    } else return usage()
  } else return usage()
  if (values.on !== undefined && "op" in call && (call.op.kind === "step-edit" || call.op.kind === "step-add")) call.op.event = values.on
  const repo = values.repo ?? process.cwd()
  let file: string
  try {
    file = boardPath(repo, values.board)
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`)
    return 2
  }
  if (!["show", "get", "list"].includes(verb)) {
    const mainGuard = guardWrite(boardRepo(repo, file), "board " + verb, values["not-main"])
    if (mainGuard.code !== 0) return mainGuard.code
  }
  if (values.feature !== undefined) {
    try {
      if ("op" in call && call.op.kind === "set") Object.assign(call.op.fields!, featureFields(repo, file, id, values.feature))
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`)
      return 1
    }
  }
  if ("op" in call && call.op.kind === "clear-done") return clearDone(repo, file, call.op, values.board)
  // 오늘 아침 정리가 닫은 항목은 되돌릴 수 있게 다음 날까지 남긴다(orch board tidy undo)
  let kept: string[] = []
  if (verb === "del" && values.done && "op" in call && call.op.kind === "del-done") {
    try {
      const closed = new Set(closedToday(boardRepo(repo, file), new Date()))
      kept = existsSync(file)
        ? readBoard(file)
            .filter((row) => row.status === "done" && closed.has(String(row.id)))
            .map((row) => String(row.id))
        : []
    } catch (e) {
      process.stderr.write(`오늘 정리가 닫은 항목을 확인하지 못해 지우지 않았다: ${(e as Error).message}\n`)
      return 1
    }
    call.op.except = kept
  }
  // 이슈를 연결한 항목은 지우기 전에 상태와 머지된 PR 을 이슈 기록에 남긴다. 틱 사이에 done 이 되고 바로 지운 항목도 루프가 완료로 닫는다(lib/board/issues.ts)
  if (verb === "del") {
    try {
      const repo = values.repo ?? process.cwd()
      const items = readBoard(boardPath(repo, values.board)) as Record<string, unknown>[]
      for (const item of items.filter((row) => (values.done ? row.status === "done" && !kept.includes(String(row.id)) : row.id === id)))
        for (const line of await noteDeleting(repo, item)) process.stderr.write(line + "\n")
    } catch (e) {
      process.stderr.write(`경고: 이슈 기록에 지우는 항목의 상태를 남기지 못했다: ${(e as Error).message}\n`)
    }
  }
  if (verb === "set" && third === "done" && "op" in call && call.op.kind === "set") {
    let waits: { number: number; text: string }[] = []
    try {
      const found = readBoard(file).find((row) => String(row.id) === id)
      if (found) waits = itemSteps(found).filter((step) => !step.done && parseStepMark(step.text)?.mark === "wait")
    } catch {
      waits = []
    }
    if (waits.length > 0 && values.reason === undefined) {
      process.stderr.write(`끝나지 않은 wait 단계가 남아 done 으로 바꾸지 않는다: ${waits.map((step) => step.text).join(", ")}. 넘기려면 --reason "<이유>"\n`)
      return 1
    }
    if (values.reason !== undefined) call.op.fields = { ...call.op.fields, "done-reason": values.reason.trim() }
  }
  let newItem = false
  if (verb === "set" && values.title !== undefined && !values.board) {
    try {
      newItem = await noteBeforeBoardCreate(repo, id)
    } catch (e) {
      process.stderr.write(`ISSUE-ERROR ${id}: ${(e as Error).message}\n`)
    }
  }
  // 단계 명령이 함께 맞춘 항목 상태. 결과 JSON 은 단계 동작의 것이라 그 앞의 상태가 적혀 있다
  let settled: string | null = null
  let result: { code: number; stdout: string; stderr: string }
  if ("op" in call) {
    const settles = verb === "step" || verb === "add-step"
    const op = call.op
    const plan: PurePlan = basis && op.kind === "step-mark" ? basedWaitPlan(op, basis) : () => [op]
    const written = writeBoard(file, settles ? settledPlan(repo, file, id, op, plan) : [op])
    result = written
    // 이유를 함께 적는 step wait 는 동작이 둘이라 결과 줄이 둘이다. 마지막 것이 다 고친 단계다
    if (basis && written.code === 0) result = { ...written, stdout: written.stdout.trim().split("\n").at(-1)! }
    if (settles && written.result.ok) for (const { op } of written.result.outcomes) if (op.kind === "set" && op.status !== undefined) settled = op.status
  } else result = readCall(file, call)
  if ("op" in call && result.code === 0) noteOtherBoard(repo, file, values.board)
  if (newItem && result.code === 0) {
    try {
      for (const line of await createBoardIssue(repo, id)) process.stderr.write(line + "\n")
    } catch (e) {
      process.stderr.write(`ISSUE-ERROR ${id}: ${(e as Error).message}\n`)
    }
  }
  if (verb === "check") {
    process.stderr.write(result.stderr)
    if (result.code !== 0) return result.code
    const { check } = JSON.parse(result.stdout) as { check: { id: string; step: number; pr?: string; cleared?: boolean } }
    if (check.cleared || !check.pr) {
      console.log(`BOARD-CHECK-CLEAR ${check.id} ${check.step}`)
      return 0
    }
    // 제외한 PR 의 확인은 루프가 돌리지 않는다. 확인을 붙이는 것도 그 PR 을 직접 거는 일이라 제외(orch board ignore)를 푼다
    let released = ""
    try {
      if (releaseIgnored(repo, id, check.pr)) released = `. PR #${check.pr} 의 제외를 풀었다`
    } catch (e) {
      process.stderr.write(`확인은 붙였지만 PR #${check.pr} 의 제외를 풀지 못했다. 고친 뒤 같은 orch board check 명령으로 다시 붙인다: ${(e as Error).message}\n`)
      return 1
    }
    console.log(`BOARD-CHECK ${check.id} ${check.step} PR #${check.pr}${released}`)
    return 0
  }
  if (verb === "pr-row" && "op" in call && call.op.kind === "pr-row") {
    // 사람이 그 PR 을 줄에 직접 걸었으면 제외(orch board ignore)를 푼다. 이미 걸린 PR 을 다시 --move 한 거절도 건 것으로 본다.
    // 앞 실행이 제외를 풀기 전에 멈췄을 때도 이것으로 다시 푼다. 다른 거절은 걸지 못한 것이라 풀지 않는다
    const already = result.code !== 0 && call.op.move !== undefined && /이미 이 줄에만 걸려 있다/.test(result.stderr)
    let released = ""
    let hung: ReturnType<typeof hungOnRow> = null
    try {
      hung = result.code === 0 || already ? hungOnRow(file, call.op) : null
      if (hung && releaseIgnored(repo, id, hung.pr)) released = `. PR #${hung.pr} 의 제외를 풀었다`
    } catch (e) {
      process.stderr.write(`${result.stderr}PR 의 제외를 풀지 못했다. 고친 뒤 orch board pr-row 의 --move 로 같은 줄에 다시 건다: ${(e as Error).message}\n`)
      return 1
    }
    if (already && released && hung) {
      clearUnmatched(repo, id, hung.pr)
      console.log(`BOARD-PR-ROW ${id} moved #${hung.pr} ${hung.text}${released}`)
      return 0
    }
    process.stderr.write(result.stderr)
    if (result.code !== 0) return result.code
    const row = (JSON.parse(result.stdout) as { "pr-row": { text: string; dropped?: boolean; detached?: number; moved?: number } })["pr-row"]
    // 줄에 걸었으면 못 맞춘 머지가 풀렸다
    if (row.moved !== undefined) clearUnmatched(values.repo ?? process.cwd(), id, String(row.moved))
    const fixed = row.detached !== undefined ? `detached #${row.detached} ` : row.moved !== undefined ? `moved #${row.moved} ` : ""
    console.log(`BOARD-PR-ROW ${id} ${row.dropped ? "dropped " : ""}${fixed}${row.text}${released}`)
    return 0
  }
  if (verb === "undo") {
    if (result.code !== 0) {
      console.log(withNext(`BOARD-UNDO-REFUSED ${id}: ${result.stderr.trim().split("\n").at(-1) ?? ""}`, UNDO_NEXT))
      return 1
    }
    const { undone } = JSON.parse(result.stdout) as { undone: { id: string; kind: string; pr: string; kept?: string[] } }
    console.log(`BOARD-UNDO ${undone.id} ${undone.kind}${undone.kind === "audit" ? "" : ` PR #${undone.pr}`}${undone.kept?.length ? ` (지금 값으로 둔 칸: ${undone.kept.join(", ")})` : ""}`)
    return 0
  }
  process.stderr.write(verb === "set" ? dropFlagAdvice(result.stderr) : result.stderr)
  if (kept.length && result.code === 0) process.stderr.write(`오늘 아침 정리가 닫은 항목은 되돌릴 수 있게 내일까지 남긴다: ${kept.join(", ")}\n`)
  if (result.code === 0 && (verb === "add-step" || (verb === "step" && action === "text"))) noteAutoEnd(file, id, (JSON.parse(result.stdout) as View).number!)
  if (result.code !== 0) {
    const hint = createHint(verb, id, values.title, result.stderr)
    if (hint) process.stderr.write(`${hint}\n`)
  }
  if (result.code !== 0 && !(verb === "get" && result.code === 4)) return result.code
  if (verb === "del") {
    const deleted = JSON.parse(result.stdout).deleted as unknown[]
    console.log(deleted.length ? deleted.map((id) => `BOARD-DEL ${String(id)}`).join("\n") : "BOARD-NONE")
    return 0
  }
  if (verb === "get") {
    if (values.json) process.stdout.write(result.stdout)
    else {
      const value = JSON.parse(result.stdout).value
      if (value !== null) console.log(value)
    }
    return result.code
  }
  const pending = (view: View, records: ReturnType<typeof unmatchedRecords>) =>
    Object.entries(records[String(view.id)] ?? {})
      .filter(([pr, entry]) => entry.unpicked || entry.waiting || !unmatchedResolved(view.lines.filter((line) => line.number !== null) as { number: number; done: boolean; text: string }[], pr))
      .map(([pr, entry]) => ({ pr, line: unmatchedLine(String(view.id), pr, entry) }))
  if (verb === "list") {
    if (values.json) {
      process.stdout.write(result.stdout)
      return 0
    }
    const rows = JSON.parse(result.stdout) as (View & Record<string, unknown>)[]
    if (!rows.length) {
      console.log("BOARD-NONE")
      return 0
    }
    const records = fullAsked() ? unmatchedRecords(values.repo ?? process.cwd()) : {}
    for (const row of rows) {
      const title = itemTitle(row)
      console.log(
        `BOARD ${row.id} ${typeof row.status === "string" ? row.status : null} ${row.progress ? row.progress.join("/") : "진행률 없음"}${title === null ? "" : ` ${title}`}${priorityText(row.priority)}`,
      )
      if (fullAsked()) for (const line of [...pending(row, records).map((one) => one.line), ...row.lines.map(lineOut)]) console.log(line)
    }
    return 0
  }
  let view: View
  try {
    view = JSON.parse(result.stdout) as View
    if (settled !== null) view.status = settled
  } catch {
    process.stderr.write("board.ts 결과를 JSON 으로 읽지 못했다\n")
    return 1
  }
  if (verb === "show" && values.json) {
    console.log(JSON.stringify({ ...view, unmatched: pending(view, unmatchedRecords(values.repo ?? process.cwd())).map((one) => Number(one.pr)) }))
    return 0
  }
  let heading: string
  if (verb === "show") heading = `BOARD ${view.id} ${view.status} ${view.progress ? view.progress.join("/") : "진행률 없음"}${priorityText(view.priority)}`
  else if (verb === "set") heading = `BOARD-SET ${view.id} ${view.status}`
  else if (verb === "add-step") {
    heading = `BOARD-STEP-ADD ${view.id} ${view.number}${settledStatus(view)}`
    if (unreadFeatureStageLine(third))
      process.stderr.write(
        `STEP-FORM-WARN ${view.id} ${view.number}: 기능 단계로 읽지 못하는 줄이다. 기능 단계라면 ${FEATURE_STAGE_FORM}으로 고친다(orch board step ${view.id} ${view.number} text "<글>")\n`,
      )
  } else heading = `BOARD-STEP ${view.id} ${view.number} ${action}${settledStatus(view)}`
  // --on 으로 단계에 직접 건 PR 이면 제외(orch board ignore)를 푼다. 꼬리표는 저장된 줄에서 읽는다
  if (values.on !== undefined) {
    const pr = parseEventTag(view.lines.find((line) => line.number === view.number)?.text ?? "")?.pr
    try {
      if (pr && releaseIgnored(repo, id, pr)) heading += `. PR #${pr} 의 제외를 풀었다`
    } catch (e) {
      process.stderr.write(
        `단계는 저장했지만 PR #${pr} 의 제외를 풀지 못했다. 고친 뒤 orch board step ${view.id} ${view.number} text "<줄 전체>" --on "${values.on}" 로 다시 건다: ${(e as Error).message}\n`,
      )
      return 1
    }
  }
  const lines = fullAsked() ? view.lines : verb === "show" ? view.lines.filter((line) => !line.done && (line.number !== null || view.status === "decide")) : []
  const unmatched = verb === "show" ? pending(view, unmatchedRecords(values.repo ?? process.cwd())).map((one) => one.line) : []
  const shown = (line: View["lines"][number]) => `${verb === "show" && line.number === null ? `${lineLabel(line, view.lines.indexOf(line))} ` : ""}${lineOut(line)}`
  console.log([heading, ...unmatched, ...lines.map(shown)].join("\n"))
  if (verb === "set" && third === "doing" && view.status === "doing" && view.was !== "doing") {
    const next = view.lines.find((line) => line.number !== null && !line.done)
    if (next && !parseEventTag(next.text)) {
      const mark = parseStepMark(next.text)?.mark
      if (mark === "auto" || (!mark && featureStageOfLine(next.text))) {
        process.stderr.write(`다음 단계는 ${next.text}입니다. 지금 worker 를 띄울지 확인하세요.\n`)
      }
    }
  }
  return 0
}

const settledStatus = (view: View): string => (view.was !== view.status ? ` status=${view.status}` : "")

// 단계 동작 하나와, 그 결과로 바뀌는 항목 상태를 한 번에 쓰는 계획. 판정은 동기화와 같다(board-activity.ts 의 commandStatus).
// 상태를 정할 사실을 읽지 못해도 단계는 쓴다. 상태는 다음 동기화가 맞춘다
function settledPlan(repo: string, file: string, id: string, op: BoardOp, plan: PurePlan): PurePlan {
  let statusOf: ReturnType<typeof commandStatus>
  try {
    statusOf = commandStatus(repo, file, readBoard(file))
  } catch {
    return plan
  }
  return (board) => {
    const ops = plan(board)
    // 받은 보드는 사본이라 여기서 먼저 적용해 본다. 거절될 동작은 저장소가 같은 이유로 거절한다
    if (!Array.isArray(ops) || !ops.every((one) => applyOp(one, board).ok)) return ops
    const item = findItem(board, id)
    const status = item ? statusOf(item, op.kind === "step" && !op.undo) : null
    return status && !(op.kind === "step-add" && status === "wait") ? [...ops, { kind: "set", id, status }] : ops
  }
}

// 사건 꼬리표도 stages 도 없는 항목은 글에 적은 #N 의 PR 이 머지되면 그 단계가 저절로 끝난다(board-sync.ts). 적은 사람이 모르고 지나가지 않게 그 자리에서 알린다.
// 판정은 mergePrSteps 그대로이고 여기서는 알리기만 한다. 이미 머지된 PR 은 저절로 끝나지 않으므로 뺀다
function noteAutoEnd(file: string, id: string, number: number): void {
  let item: Record<string, unknown> | undefined
  try {
    item = readBoard(file).find((row) => String(row.id) === id) as Record<string, unknown> | undefined
  } catch {
    return
  }
  if (!item || (typeof item.stages === "string" && item.stages.trim()) || taggedItemSteps(item).length > 0) return
  const steps = itemSteps(item)
  const step = steps.find((one) => one.number === number)
  if (!step) return
  const merged = prNumbers(item["merged-pr"])
  // wait 단계는 조건 전체가 그 PR 머지라고 적은 것이 뜻한 것이라 알리지 않는다
  if (parseStepMark(step.text)?.mark === "wait") return
  const ending = stepPrs(step).filter((pr) => !merged.has(pr) && mergePrSteps([step], pr).length > 0)
  if (ending.length === 0) return
  const prs = ending.map((pr) => `#${pr}`).join(", ")
  process.stderr.write(
    `${withNext(`${id} 의 ${number} 번 단계는 이 항목의 PR 이 ${prs} 이면 그 머지로 저절로 끝난다`, `머지 뒤에도 할 일이 남으면 번호를 "${ending.map((pr) => `(앞 사건: #${pr} merge)`).join(" ")}" 로 옮겨 적는다`)}\n`,
  )
}

// board.ts 의 doing 거절은 board.ts 를 직접 부를 때 쓰는 --next, --progress 를 권한다. orch board set 은 두 인자를 받지 않으므로
// 그 안내 줄을 빼고 createHint 의 add-step 안내로 대신한다
function dropFlagAdvice(stderr: string): string {
  if (!/doing 항목에는 진행률이 필요하다/.test(stderr)) return stderr
  return stderr
    .split("\n")
    .filter((line) => !/^\s+.*--(?:next|progress)\b/.test(line))
    .join("\n")
}

// 거절 뒤에 붙이는 안내. 없는 항목에 add-step 했거나, --title 로 만들려는데 상태가 없을 때, doing 으로 올리는데 진행률이 없을 때다
function createHint(verb: string, id: string, title: string | undefined, stderr: string): string | null {
  const create = `orch board set ${id} wait --title "${title ?? "<제목>"}"`
  if (verb === "add-step" && /항목이 없다/.test(stderr)) return `항목을 먼저 만든다: ${create} 뒤 add-step 으로 단계를 더한다`
  if (verb === "set" && title === undefined && /항목이 없다/.test(stderr)) return `없는 항목은 --title 을 주면 만든다: ${create}`
  if (verb === "set" && title !== undefined && /새 항목에는 status 가 필요하다|doing 항목에는 진행률이 필요하다/.test(stderr)) {
    return `새 항목은 ${create} 로 만들고 orch board add-step ${id} "<글>" 로 단계를 더한 뒤 orch board set ${id} doing 으로 바꾼다`
  }
  if (verb === "set" && /doing 항목에는 진행률이 필요하다/.test(stderr)) {
    return `orch board add-step ${id} "<글>" 로 단계를 더한 뒤 orch board set ${id} doing 으로 바꾼다`
  }
  return null
}

// 누른 카드에는 열린 대기를 거두는 cancel 이 통하지 않는다.
function heldReason(card: Approval): string {
  const id = card.id
  const reason = stateReason(card)
  if (reason === null) {
    return card.press
      ? `승인됐지만 아직 쓰지 않은 카드가 있다: 카드를 올린 Run 에서 승인 신호를 확인해 orch board approval check ${id} 로 처리한다. 신호를 찾을 수 없으면 새 카드에서 다시 승인받는다`
      : `승인됐지만 아직 쓰지 않은 카드가 있다: ${id} 의 승인 신호가 없어 새 카드에서 다시 승인받는다`
  }
  if (reason === "고쳐 달라") return `고쳐 달라고 한 카드가 있다: 내용과 필요한 인자를 갖춰 orch board approval add ${id} 로 새 버전을 올린다`
  if (isDeclined(card)) return `아직 마무리하지 않은 게시 거절이 있다: 카드를 올린 Run 에서 ${id} 의 거절을 먼저 처리한다`
  return `열린 단계 승인이 있다: 답을 받아 처리하거나 orch board approval cancel ${id} 로 거둔다`
}

async function clearDone(repo: string, file: string, op: Extract<BoardOp, { kind: "clear-done" }>, explicit: string | undefined): Promise<number> {
  const held = new Map<string, string[]>()
  const hold = (id: string, reason: string) => held.set(id, [...(held.get(id) ?? []), reason])
  const retired = new Set<Approval>()
  let updatedRecords = false
  let result: ReturnType<typeof writeBoard>
  let matchesRepoBoard = true
  try {
    // 저장소 기록의 항목 id 는 그 저장소가 설정한 보드 안에서만 유일하다.
    matchesRepoBoard = !explicit || boardKey(file) === boardKey(boardPath(repo))
    result = !matchesRepoBoard
      ? writeBoard(file, [op])
      : await withWorkAssignments(repo, (assignments) =>
          withApprovalUpdate(repo, (cards, now, saveCards) => {
            const current = cards.entries.filter(
              (card) => card.item !== null && (card.step !== null || card.kind === "step") && (isPending(card) || (isDeclined(card) && !card.declineHandledAt)) && latest(cards, card.id) === card,
            )
            const starting = assignments.filter((one) => one.pending && one.board?.step != null)
            let before = new Map<string, ReturnType<typeof stepsOf>["steps"]>()
            let restoreLaunches: (() => void) | undefined
            const written = writeBoard(
              file,
              (board) => {
                held.clear()
                retired.clear()
                before = new Map(board.items.map((item) => [item.id, stepsOf(item).steps]))
                for (const card of current) {
                  const id = card.item!
                  const item = findItem(board, id)
                  if (!item) continue
                  if (isPending(card) && uniqueStep(item, card.step)?.done) retired.add(card)
                  else hold(id, heldReason(card))
                }
                for (const work of starting) hold(work.board!.item, "단계를 맡은 worker 를 띄우는 중이라 번호 연결을 확인할 수 없다. 띄우기가 끝난 뒤 다시 실행한다")
                if (!op.all && op.id && held.has(op.id)) {
                  return { refuse: { kind: "condition", message: `${op.id} 의 끝난 단계를 지우지 않았다. ${held.get(op.id)!.join(". ")}` } }
                }
                return [op.all ? { ...op, except: [...held.keys()] } : op]
              },
              {
                beforeSave: (outcomes) => {
                  restoreLaunches?.()
                  restoreLaunches = undefined
                  const { cleared } = outcomes[0].value as ClearDoneResult
                  const ids = new Set(cleared.map((row) => row.id))
                  const changes = cleared.flatMap((row) =>
                    row.renumbered.flatMap((step) => {
                      const was = hideEventTag(step.was)
                      const next = hideEventTag(step.now)
                      if (parseStepMark(was)?.mark !== "auto" || was === next) return []
                      const occupied = before.get(row.id)?.some((one) => hideEventTag(one.text) === next) ?? false
                      return [{ item: row.id, number: step.to, was, now: next, occupied }]
                    }),
                  )
                  restoreLaunches = copyStepLaunches(repo, changes)
                  const closing = [...retired].filter((card) => ids.has(card.item!))
                  if (closing.length) {
                    saveCards({
                      ...cards,
                      entries: cards.entries.map((card) => (closing.includes(card) ? { ...card, state: "cancelled", closedAt: now.toISOString(), reason: "끝난 단계 정리" } : card)),
                    })
                  }
                  updatedRecords = changes.length > 0 || closing.length > 0
                },
              },
            )
            if ((!written.result.ok || !written.result.saved) && restoreLaunches) {
              try {
                restoreLaunches()
              } catch (error) {
                written.stderr += `띄운 기록을 되돌리지 못했다: ${(error as Error).message}\n`
              }
            }
            return written
          }),
        )
  } catch (e) {
    process.stderr.write(`끝난 단계를 지우지 않았다: ${(e as Error).message}\n`)
    return 1
  }
  process.stderr.write(result.stderr)
  if (!result.result.ok) {
    if (updatedRecords) process.stderr.write("보드는 저장하지 못했다. 끝난 카드가 닫혔거나 옛 글을 보존한 띄운 기록이 더해졌을 수 있다. 원인을 고친 뒤 다시 실행할 수 있다\n")
    return result.code
  }
  noteOtherBoard(repo, file, explicit)
  const { cleared, skipped, waits } = result.result.outcomes[0].value as ClearDoneResult
  for (const row of skipped) process.stderr.write(`${row.id}: ${held.get(row.id)?.join(". ") ?? row.reason}\n`)
  for (const { id, step, removed } of waits ?? []) {
    if (removed) process.stderr.write(`${id} ${step.to}번이 기다리던 ${removed.item} ${removed.number}번은 끝나서 지웠다. 대기 표시는 남겼다\n`)
  }
  if (!cleared.length) console.log("BOARD-NONE")
  for (const row of cleared) {
    console.log(`BOARD-CLEAR ${row.id} ${row.removed} ${row.progress ? row.progress.join("/") : "진행률 없음"}`)
    const changes = row.renumbered.filter(({ from, to }) => from !== to)
    if (changes.length) console.log(`BOARD-RENUMBER ${row.id} ${changes.map(({ from, to }) => `${from}->${to}`).join(" ")}`)
    if (row.undoDropped) process.stderr.write(`${row.id}: 지운 줄이 필요한 자동 반영의 되돌리기 기록은 보드 사본에 남겼다\n`)
    if (matchesRepoBoard) for (const pr of row.mergedPrs ?? []) clearUnmatched(repo, row.id, pr, { onlyMerge: true })
  }
  const changes = cleared.flatMap(({ id, renumbered }) => renumbered.map((step) => ({ id, step })))
  try {
    remapReadyNotices(repo, file, changes, matchesRepoBoard)
    remapWaitEventNotices(file, changes)
  } catch (e) {
    process.stderr.write(`보드는 저장했지만 알림 기록을 잇지 못해 같은 단계가 다시 알림에 나올 수 있다: ${(e as Error).message}\n`)
  }
  return 0
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
