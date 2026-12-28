// 결정 필요 항목에 받은 사용자의 답을 반영한다. 답을 기록하고, 줄을 끝내고, 질문만 담은 항목은 지운다.
// 사용법과 종료 코드는 `orch board answer --help`(lib/help/board.ts), 설계는 docs/features/board/orch-board-cli/design.md 「답한 줄 비우기」 다.
//
// 항목마다 하는 차례:
//   1. 보드를 읽어 답할 줄을 고른다. 고를 수 없으면 아무것도 쓰지 않고 거절한다
//   2. `orch night add` 가 쓰는 오늘 기록의 "처리한 알림과 막힘" 절에 `사용자 답: <답> (항목 <id>: <줄 글> / …)` 을 남긴다.
//      그 줄에 오늘 마지막으로 남은 답이 같은 답이면 다시 적지 않는다. 2번 뒤에 끊긴 실행을 다시 부르면 3번부터 이어지게 하려는 것이다
//   3. 줄을 끝내는 것과 항목을 지우는 것을 한 번에 저장한다. 고른 줄의 글이 그 사이 바뀌었으면 저장하지 않는다
// 답을 기록하지 못하면 다른 항목도 기록하지 못하므로 거기서 멈춘다. 그 밖의 실패는 다음 항목으로 넘어간다.
//
// 줄 고르기: 첫 낱말은 항목이다. 뒤의 낱말이 `2` 나 `L3` 꼴이면 앞 항목의 줄이고, 아니면 다음 항목이다.
//   줄 이름은 show 가 보이는 것과 같다(lib/board/board-ops.ts 의 pickLines). mark 도 같은 이름을 받는다.
//   줄이 하나도 없는 decide 항목은 제목이 질문이다. 답하면 done 으로 바꾸고, 머지되지 않은 PR 줄이 있으면 doing 으로 바꾼다
//   줄을 주지 않으면 질문만 담은 항목(아래 questionOnly)은 끝나지 않은 줄 모두에 답한 것이다.
//   작업 항목은 끝나지 않은 [ask] 줄이 하나뿐이거나 끝나지 않은 줄이 하나뿐일 때만 그 줄로 보고, 아니면 고를 줄을 내며 거절한다. 아직 하지 않은 할 일까지 끝내지 않으려는 것이다
//   오늘 그 항목의 다른 줄에 답한 기록이 있으면 남은 한 줄도 저절로 고르지 않는다. 같은 명령을 다시 부르거나 답을 바꾸려던 것이면 남은 할 일이 끝난다. `참고:` 줄은 세지 않는다
// 지우는 항목: 아침에 물을 것으로 만든 `night-decide-` 항목 가운데 상태가 decide 이고 작업이 붙지 않은 것(questionOnly)이다.
//   `참고:` 줄은 질문이 아니라 남아 있어도 지운다. 그 밖의 항목은 줄만 끝낸다. 모든 줄이 끝난 decide 항목을 done 으로 바꾸는 것은 mark 동작의 규칙이다
// 다시 부르기: 끝난 줄은 오늘 마지막으로 남은 답이 같으면 성공(already)이다. 이미 없는 항목은 오늘 남은 답이 모두 같아야 한다.
//   아니면 거절한다. 조용히 넘기면 새 답이 사라진다
//
// 짧은 출력:
//   BOARD-ANSWER <항목> <줄,…> deleted                   항목을 지웠다
//   BOARD-ANSWER <항목> <줄,…> status=<상태> left=<수>   줄만 끝냈다. left 는 남은 줄 수다
//   BOARD-ANSWER <항목> already                          같은 답을 이미 반영했다
//   BOARD-ANSWER-REFUSED <항목>: <이유>
//   BOARD-ANSWER-LEFT <항목> [<줄>…], …                  여러 항목 가운데 반영하지 못한 것. 마지막에 한 줄
import { existsSync, readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { parseEventTag, stageTag } from "../../../../extensions/work-board/hooks/event-tags.js"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { allLines, applyOp, find, type BoardOp } from "../../../../modules/work-board/ops.ts"
import { prRowsOf, rowMerged } from "../../../../modules/work-board/pr-rows.ts"
import { readBoardOrEmpty, type Item } from "../../../../modules/work-board/store.ts"
import { flatten, NOTE_LINE } from "../core/decisions.ts"
import { expandArgs } from "../lib/args.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { LINE_NAME, namedLines, pickLines, type NamedLine } from "../lib/board/board-ops.ts"
import { otherBoardNotice } from "../lib/board/board-window.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { ANSWER, ANSWER_LEFT_NEXT, answerLeftNext } from "../lib/help/board.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { unattended } from "../lib/machine/machine-config.ts"
import { nightDate, parseRecord, recordPath } from "../lib/records/night-log.ts"
import { addEntry, UNATTENDED_NOTICE } from "../night/night-log.ts"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  text: { type: "string" },
  repo: { type: "string" },
  board: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

const SEPARATOR = " / "
// 하나라도 차 있으면 작업이 붙은 항목이다
const WORK_FIELDS = ["pr", "merged-pr", "branch", "worktree", "workers", "pr-rows", "stages", "checks", "feature", "task", "task-ref", "issue", "request-from", "request-to", "absorbed"]

type Target = { id: string; names: string[] }
type Recorded = { same: boolean; questions: string }
type Context = { repo: string; file: string; answer: string }
// stop 은 다음 항목도 같은 이유로 실패하는 거절이다
type Outcome = { ok: true; line: string; saved: boolean } | { ok: false; line: string; stop?: boolean }

function targetsOf(args: string[]): Target[] {
  const targets: Target[] = []
  for (const arg of args) {
    const last = targets.at(-1)
    if (last && LINE_NAME.test(arg)) last.names.push(arg.toUpperCase())
    else if (targets.some((one) => one.id === arg)) throw new Error(`같은 항목을 두 번 적었다: ${arg}. 줄은 항목 뒤에 이어 적는다`)
    else targets.push({ id: arg, names: [] })
  }
  return targets
}

function questionOnly(item: Item): boolean {
  if (!item.id.startsWith("night-decide-") || item.status !== "decide") return false
  if (WORK_FIELDS.some((key) => (Array.isArray(item[key]) ? (item[key] as unknown[]).length > 0 : Boolean(item[key])))) return false
  return !allLines(item).some(({ text }) => parseEventTag(text) || stageTag(text) || parseStepMark(text)?.mark === "auto")
}

const ANSWER_PREFIX = "사용자 답: "

const entryHead = (answer: string, id: string): string => `${ANSWER_PREFIX}${answer} (항목 ${id}: `

// 오늘 기록에 남은 이 항목의 답. 적은 차례대로다. same 은 이번 답과 같은가, questions 는 괄호 안의 줄 글이다.
// 기록이 없거나 깨졌으면 비어 있다(깨진 기록은 addEntry 가 거절한다)
function answersToday({ repo, answer }: Context, id: string): Recorded[] {
  const date = nightDate(new Date())
  const path = recordPath(repo, date)
  if (!existsSync(path)) return []
  const parsed = parseRecord(readFileSync(path, "utf8"), date)
  if (!parsed.ok) return []
  const head = entryHead(answer, id)
  const mark = entryHead("", id).slice(ANSWER_PREFIX.length)
  return parsed.record.handled.flatMap(({ text }): Recorded[] => {
    if (text.startsWith(head)) return [{ same: true, questions: text.slice(head.length, -1) }]
    const at = text.startsWith(ANSWER_PREFIX) ? text.indexOf(mark) : -1
    return at < 0 ? [] : [{ same: false, questions: text.slice(at + mark.length, -1) }]
  })
}

function answerItem(context: Context, { id, names }: Target): Outcome {
  const refuse = (reason: string, stop?: boolean): Outcome => ({ ok: false, line: `BOARD-ANSWER-REFUSED ${id}: ${reason}`, stop })
  const already: Outcome = { ok: true, line: `BOARD-ANSWER ${id} already`, saved: false }
  const recorded = answersToday(context, id)
  const item = find(readBoardOrEmpty(context.file), id)
  // 지운 항목은 줄 번호가 어느 글이었는지 알 수 없다. 오늘 이 항목에 남은 답이 모두 이번 답과 같을 때만 넘어간다
  if (!item) return recorded.length > 0 && recorded.every(({ same }) => same) ? already : refuse("항목이 없다. 이미 지운 항목의 답을 바꾸려면 orch night add --section handled 로 남긴다")

  const rows = namedLines(item)
  let picked: NamedLine[]
  try {
    picked = names.length > 0 ? pickLines(rows, names) : rows.filter((row) => !row.done)
  } catch (e) {
    return refuse((e as Error).message)
  }
  // 그 글에 오늘 마지막으로 남은 답이 이번 답과 같은가. 답한 적이 없으면 undefined 다. 답을 바꿨다가 되돌린 경우에도 마지막 답이 기록에 남게 마지막 것만 본다
  const answeredSame = (text: string) => recorded.findLast(({ questions }) => `${SEPARATOR}${questions}${SEPARATOR}`.includes(`${SEPARATOR}${text}${SEPARATOR}`))?.same
  const title = flatten(item.title) || id
  if (names.length === 0 && picked.length > 0 && !questionOnly(item)) {
    // `참고:` 줄은 질문이 아니라 고를 줄에 넣지 않는다. 그 줄만 남았으면 제목이 질문이다
    const lines = picked.filter((row) => !NOTE_LINE.test(flatten(row.text)))
    const asks = lines.filter((row) => parseStepMark(row.text)?.mark === "ask")
    // 이 줄이 아닌 줄에 오늘 답한 적이 있는가. 답한 줄은 clear-done 이 지웠을 수 있어 기록의 글로 본다. 글이 같은 줄은 끝난 줄이 보드에 남았는지로 가린다
    const only = lines.length > 0 ? flatten(lines[0].text) : title
    const answeredOther = recorded.some(({ questions }) => questions !== only) || rows.some((row) => row.done && answeredSame(flatten(row.text)) !== undefined)
    if (lines.length === 0 && answeredOther) picked = []
    else if (lines.length > 0) picked = asks.length === 1 ? asks : lines
    const choices = picked.map((row) => (row.name.startsWith("L") || rows.some((other) => other !== row && other.name === row.name) ? `L${row.mark} ${row.text}` : row.text)).join(" | ")
    if (picked.length > 1) return refuse(`작업 항목은 답할 줄을 고른다. 끝나지 않은 줄: ${choices}`)
    if (lines.length === 1 && asks.length === 0 && answeredOther) {
      return refuse(
        `오늘 이미 답한 줄이 있어 어느 줄의 답인지 알 수 없다. 남은 줄의 답이면 그 줄을 고른다: ${choices}. 앞의 답을 바꾸려면 orch board mark ${id} <줄> --undo 로 되돌리고 다시 답한다. 그 줄을 이미 지웠으면 orch night add --section handled 로 남긴다`,
      )
    }
  }
  const ended = picked.filter((row) => row.done && !answeredSame(flatten(row.text)))
  if (ended.length > 0) return refuse(`이미 끝난 줄이다: ${ended.map((row) => row.name).join(" ")}. 다시 답하려면 orch board mark ${id} L${ended[0].mark} --undo 로 되돌린다`)
  const open = picked.filter((row) => !row.done)
  const byTitle = rows.length === 0 && item.status === "decide"
  if (open.length === 0 && !byTitle) {
    // 줄을 골랐으면 위에서 모두 같은 답으로 끝낸 줄임을 봤다. 고르지 않았으면 오늘 답한 줄과 제목의 마지막 답이 모두 같아야 한다
    const last = [title, ...rows.map((row) => flatten(row.text))].map(answeredSame).filter((same) => same !== undefined)
    if (names.length > 0 || (last.length > 0 && last.every(Boolean))) return already
    return refuse(last.length > 0 ? "끝나지 않은 줄이 없고 오늘 다른 답도 남았다. 답을 바꾸려면 줄을 골라 orch board mark --undo 로 되돌린다" : "끝나지 않은 줄이 없다")
  }

  // `참고:` 줄은 배경이라 기록에 넣지 않는다. 그 줄만 있으면 제목이 질문이다(core/decisions.ts 와 같다)
  const asked = open.map((row) => flatten(row.text)).filter((text) => !NOTE_LINE.test(text))
  const questions = asked.length > 0 ? asked : [title]
  if (!questions.every(answeredSame)) {
    let added: ReturnType<typeof addEntry>
    try {
      added = addEntry(context.repo, "handled", `${entryHead(context.answer, id)}${questions.join(SEPARATOR)})`)
    } catch (e) {
      added = { code: 1, line: (e as Error).message }
    }
    if (added.code !== 0) return refuse(`답을 기록하지 못해 보드를 바꾸지 않았다: ${added.line}`, true)
  }

  let after = ""
  const written = writeBoard(context.file, (board) => {
    const now = find(board, id)
    if (!now) return { refuse: { kind: "no-item", message: `항목이 없다: ${id}` } }
    const lines = allLines(now)
    if (byTitle ? lines.length > 0 || now.status !== "decide" : open.some((row) => lines[row.mark - 1]?.text !== row.text)) {
      return { refuse: { kind: "stale", message: "읽은 뒤 줄이 바뀌었다. orch board show 로 다시 보고 답한다" } }
    }
    const chosen = new Set(open.map((row) => row.mark))
    const left = lines.filter((line, index) => !line.done && !chosen.has(index + 1))
    const ops: BoardOp[] = byTitle ? [{ kind: "set", id, status: prRowsOf(now).every(rowMerged) ? "done" : "doing" }] : open.map((row) => ({ kind: "mark", id, number: row.mark }))
    if (questionOnly(now) && left.every((line) => NOTE_LINE.test(flatten(line.text)))) {
      after = "deleted"
      return [...ops, { kind: "del", id, exact: true }]
    }
    // 받은 보드는 사본이라 먼저 적용해 바뀔 상태를 안다. 거절될 동작은 저장소가 같은 이유로 거절한다
    for (const op of ops) applyOp(op, board)
    after = `status=${String(now.status)} left=${left.length}`
    return ops
  })
  process.stderr.write(written.result.warnings.map((warning) => `${warning.message}\n`).join(""))
  if (!written.result.ok) return refuse(`답은 기록했지만 보드에 반영하지 못했다: ${written.result.refusal.message}`)
  const line = `BOARD-ANSWER ${id} ${byTitle ? "제목" : open.map((row) => row.name).join(",")} ${after}`
  return { ok: true, line: /^status=decide left=[1-9]/.test(after) ? withNext(line, answerLeftNext(id)) : line, saved: true }
}

export function main(argv: string[]): number {
  let targets: Target[]
  let values
  let answer: string
  try {
    const parsed = parseArgs({ args: expandArgs(argv, OPTIONS, ["text"]), options: OPTIONS, allowPositionals: true })
    values = parsed.values
    if (values.help) {
      console.log(renderHelp(ANSWER))
      return 0
    }
    targets = targetsOf(parsed.positionals)
    answer = flatten(values.text)
    if (targets.length === 0 || targets.some(({ id }) => !id.trim())) throw new Error("항목이 필요하다")
    if (!answer) throw new Error("--text 에 사용자의 답을 준다")
  } catch (e) {
    process.stderr.write(`${usageError(ANSWER, (e as Error).message)}\n`)
    return 2
  }
  const repo = values.repo ?? process.cwd()
  let file: string
  try {
    file = boardPath(repo, values.board)
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`)
    return 2
  }
  const mainGuard = guardWrite(boardRepo(repo, file), "board answer", values["not-main"])
  if (mainGuard.code !== 0) return mainGuard.code
  if (unattended()) {
    console.log(UNATTENDED_NOTICE)
    return 1
  }

  const failed: Target[] = []
  let saved = false
  for (const [index, target] of targets.entries()) {
    let outcome: Outcome
    try {
      outcome = answerItem({ repo, file, answer }, target)
    } catch (e) {
      outcome = { ok: false, line: `BOARD-ANSWER-REFUSED ${target.id}: ${(e as Error).message}` }
    }
    console.log(outcome.line)
    if (outcome.ok) {
      saved ||= outcome.saved
      continue
    }
    failed.push(target)
    if (!outcome.stop) continue
    failed.push(...targets.slice(index + 1))
    break
  }
  const notice = saved && !values.board ? otherBoardNotice(repo, file) : null
  if (notice) process.stderr.write(`${notice}\n`)
  if (failed.length === 0) return 0
  if (targets.length > 1) console.log(withNext(`BOARD-ANSWER-LEFT ${failed.map(({ id, names }) => [id, ...names].join(" ")).join(", ")}`, ANSWER_LEFT_NEXT))
  return 1
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
