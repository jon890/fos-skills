// 밤사이 기록을 쓰고(add), 검사하고(check), 아침에 처리하고(morning), 보고서에 핵심을 넣어 다시 그린다(brief).
// 설계: docs/features/orch/orch-folder-roles/design.md 「밤사이 기록 꼴」, 「아침 처리와 진행 표시」. 보고서는 night/night-report.ts 가 그린다. 꼴은 lib/records/night-record.schema.ts, 날짜 경계와 진행 표시는 lib/records/night-log.ts 가 소유한다.
// 할 일은 출력 줄의 `다음:`(lib/help/records.ts)이 알린다.
//
// 사용법:
//   orch night add --section decided|handled|ask --text <한 줄>   오늘 기록(nightDate)에 한국 시각을 붙여 덧붙인다
//     ask 만: [--item <보드 항목>] [--recommend "<권장안>"] [--keep]
//   orch night check                                             모든 기록의 꼴을 검사한다
//   orch night morning                                           처리할 기록을 날짜 순으로 처리한다. 메인 코디네이터만 부른다(guardWrite)
//   orch night brief --file <JSON> [--report <보고서>]            핵심을 넣어 보고서를 같은 경로에 다시 그린다. 기본은 마지막으로 보고한 것이다. 여러 번 불러도 되고, 부를 때마다 핵심을 통째로 바꾼다
//   공통 [--repo DIR] [--run <Run>]. morning 은 기존 호출과 같이 --run 을 받는다. 메인 여부는 실제 호출 세션에서 확인한다.
//
// 사람 없는 원격 인스턴스(machine.unattended)는 밤사이 기록을 쓰지 않는다(instance-distribution 설계 DECISION29).
//   add 는 NIGHT-UNATTENDED 를 내며 1 로 끝나고, check, morning, brief 는 NIGHT-UNATTENDED 만 내고 0 으로 끝난다.
//
// add --section ask:
//   - 기록 줄에는 `<질문> [권장: <권장안>] [항목: <id>]` 로 적는다(lib/records/night-record.schema.ts). 낱말을 보고 거절하지 않는다. --keep 만 거절한다
//   - --item 의 항목이 보드에 없으면 NIGHT-REFUSED 로 끝난다
//   - --item 이나 --recommend 를 주면 오늘 기록의 같은 질문 줄을 고친다. --item 은 항목이 없거나 같은 줄을 그 항목으로 옮겨 하나로 합치고, --recommend 만 주면 항목은 두고 권장안만 바꾼다
//   - --item 없이 적었고 보드에 열린 결정 필요 항목이 있으면 NIGHT-OPEN 을 최근 것부터 OPEN_LIMIT 개까지 낸다
//
// morning 차례(설계 「아침 처리와 진행 표시」). 진행 표시 잠금 안에서 한다:
//   0. 잠금을 잡기 전에 기준 브랜치를 받아 머지한 PR 을 읽는다. 잠금 안에서 네트워크를 기다리면 night add 가 실패한다
//   1. 처리할 기록을 날짜 순으로 읽는다. 깨진 기록은 NIGHT-BROKEN 을 내고 옮기지 않는다
//   2. 아직 보고하지 않은 기록을 묶어 HTML 보고서와 NIGHT-REPORT 를 낸다. 끊겨도 pendingSummary 의 같은 묶음부터 처리한다
//   3. 물을 것은 보드의 결정 필요 항목으로 저장하고 NIGHT-ASK 를 낸다. 이미 같은 질문이 있거나 옛 승인 카드로 올렸으면 NIGHT-ASKED 를 낸다. --item 의 작업 항목에 같은 질문의 [ask] 줄이 아직 열려 있으면 NIGHT-ASK 를 다시 낸다
//      --item 으로 적은 것은 새 항목을 만들지 않고 그 항목에 `[ask]` 단계 줄을 더한다. 상태는 `orch board step <항목> <번호> ask` 와 같이 정한다(board/board-activity.ts 의 commandStatus).
//      같은 질문의 줄이 그 항목에 있으면 끝난 줄이어도 넣지 않는다. 항목이 지워졌거나 done 이면 새 항목으로 만든다.
//      열린 결정 줄 없이 제목으로 묻던 결정 항목은 제목을 질문 줄로 먼저 넣는다.
//      더하는 줄의 `#N` 은 전각 `＃N` 으로 적는다. `#N` 그대로면 그 PR 이 머지될 때 줄이 저절로 끝나 묻기 전에 사라진다. 번호가 이슈일 수도 있어 말은 바꾸지 않는다.
//      줄 글은 80자를 넘을 수 있어 step-add 가 아니라 줄 목록을 저장하는 set 으로 더한다
//   4. 요약과 질문 처리가 끝난 기록을 <휴지통>/night-log/ 로 옮기고 진행 표시에서 그 날짜를 지운 뒤 NIGHT-DONE 을 낸다
//   5. 진행 표시 잠금을 놓은 뒤 지식 묶음 단계(lib/records/knowledge.ts 의 bundleStep)를 부르고 KNOWLEDGE-* 줄을 낸다.
//      묶음 단계가 실패해도 밤사이 기록 처리의 종료 코드는 바꾸지 않고 KNOWLEDGE-FAIL <이유> 를 낸다
//   보고서 옆에 brief 가 다시 그릴 자료(.json)를 먼저 남긴다. 끊긴 뒤에는 그 자료로 이어 그린다.
//   미리보기는 <orch>/previews/night-log-<오늘 nightDate>/ 에 둔다. 이미 있는 미리보기 파일은 다시 쓰지 않는다.
//
// 짧은 출력:
//   NIGHT-ADDED <날짜> <절> <경로>
//   NIGHT-OPEN <보드 항목 id> <제목>        add --section ask 뒤에 내는 열린 결정 필요 항목
//   NIGHT-REFUSED <이유>                    add 가 적지 않았다(--keep, 보드에 없는 --item)
//   NIGHT-OK <날짜>                         check 가 읽은 기록
//   NIGHT-BROKEN <경로> <이유>              꼴이 깨졌거나 읽지 못한 기록. 옮기지 않는다
//   NIGHT-REPORT <보고서 경로>            코디네이터가 보고서를 연다. 다음 줄부터 두 칸 들여 쓴 요약 본문도 낸다. 끝의 「머지한 PR」 이 brief 의 topics 에 쓸 번호다
//   NIGHT-REPORTED <날짜>                   요약을 이미 보낸 기록
//   NIGHT-ASK <보드 항목 id> <글>           새 결정 필요 항목, --item 항목에 새로 더한 질문 줄, 작업 항목에 아직 열린 질문 줄. 아침 시작의 결정 목록에서 묻는다
//   NIGHT-ASKED <id>                         기존 결정 필요 항목, 같은 질문이 이미 있는 --item 항목, 옛 질문 카드
//   NIGHT-DONE <날짜> <옮긴 경로>
//   NIGHT-BRIEF <보고서 경로>               핵심을 넣어 다시 그렸다. 이번에 머지한 PR 을 처음 확인했으면 다음 줄부터 두 칸 들여 쓴 번호도 낸다
//   NIGHT-BRIEF-REFUSED <이유>              핵심 JSON 이나 보고서 경로가 틀렸다. 이유마다 한 줄이고 보고서는 그대로다
//   NIGHT-BRIEF-FAIL <이유>                 다시 그리지 못했다. 있던 보고서는 그대로다
//   NIGHT-NONE                              처리할 기록이 없다
//   NIGHT-UNATTENDED <안내>
//   KNOWLEDGE-*                             지식 묶음 단계의 줄. 뜻은 knowledge/knowledge-candidates.ts, 할 일은 lib/help/knowledge.ts
// 종료 코드: 0 성공, 1 거절(깨진 기록에 add, add 의 --keep 이나 보드에 없는 --item, check 가 깨진 기록을 찾음, 사람 없는 인스턴스의 add, brief 가 다시 그리지 못함, Run 없음, 메인 아님), 2 사용법 오류.

import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { parseStepMark } from "../../../../extensions/work-board/hooks/step-marks.js"
import { stepSource } from "../../../../modules/work-board/item.ts"
import { allLines, applyOp, find, parseStep, type BoardOp } from "../../../../modules/work-board/ops.ts"
import { readBoardOrEmpty } from "../../../../modules/work-board/store.ts"
import { commandStatus } from "../board/board-activity.ts"
import type { BoardItem } from "../core/board.ts"
import { decisionEntries, flatten, lines as openLines } from "../core/decisions.ts"
import { usageError } from "../lib/help/format.ts"
import { knowledgeNext } from "../lib/help/knowledge.ts"
import { NIGHT_HELP, nightAskAddedNext, nightAskNext, nightItemRefused, nightKeepRefused, nightNext, recordHelp } from "../lib/help/records.ts"
import { type BundleDeps, bundleStep } from "../lib/records/knowledge.ts"
import { readApprovals } from "../lib/board/approvals.ts"
import { boardPath, writeBoard } from "../lib/board/board-file.ts"
import { unattended } from "../lib/machine/machine-config.ts"
import { guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import {
  askKey,
  askText,
  dueRecords,
  emptyRecord,
  legacyAskCardId,
  listRecords,
  nightDate,
  nightTime,
  parseAsk,
  parseRecord,
  readRecordFile,
  readProgress,
  recordPath,
  renderAsk,
  renderRecord,
  SECTIONS,
  summaryId,
  withProgress,
  type AskParts,
  type NightRecord,
  type Section,
} from "../lib/records/night-log.ts"
import { parseBrief } from "../lib/records/night-brief.schema.ts"
import { livePathOr } from "../lib/folder-paths.ts"
import { pathOf } from "../lib/paths.ts"
import { cleanupTrashDir, moveToTrash } from "../lib/spec/spec.ts"
import { mergedBody, mergedPrs, readMergeHistory, readReportData, summaryBody, summaryReport, writeAtomic, writeReport, writeReportData, type MergeHistory } from "./night-report.ts"

export const UNATTENDED_NOTICE = "NIGHT-UNATTENDED 사람 없는 인스턴스는 밤사이 기록을 쓰지 않는다. 물을 것은 orch relay ask 로 맥에 전한다"

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  section: { type: "string" },
  text: { type: "string" },
  item: { type: "string" },
  recommend: { type: "string" },
  keep: { type: "boolean" },
  file: { type: "string" },
  report: { type: "string" },
  repo: { type: "string" },
  run: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

const OPEN_LIMIT = 5

class Usage extends Error {}

// 권장안이나 항목을 붙여 다시 적은 질문은 오늘 기록의 앞 줄을 고친다. 고친 것이 없으면 null 이라 부른 쪽이 덧붙인다.
// 항목을 주면 항목이 없거나 같은 줄만 그 항목으로 합친다. 글이 같아도 다른 항목의 질문은 남긴다
function reviseAsk(entries: NightRecord["ask"], next: AskParts): AskParts | null {
  if (!next.item && !next.recommend) return null
  const same = entries.flatMap((entry) => {
    const old = parseAsk(entry.text)
    return flatten(old.question) === flatten(next.question) && (!next.item || !old.item || old.item === next.item) ? [{ entry, old }] : []
  })
  if (!same.length) return null
  if (!next.item) {
    for (const { entry, old } of same) entry.text = renderAsk({ ...old, recommend: next.recommend })
    return parseAsk(same.at(-1)!.entry.text)
  }
  const merged = { ...next, recommend: next.recommend ?? same.findLast(({ old }) => old.recommend)?.old.recommend ?? null }
  const [first, ...rest] = same.map(({ entry }) => entry)
  first.text = renderAsk(merged)
  for (const entry of rest) entries.splice(entries.indexOf(entry), 1)
  return merged
}

export function addEntry(repo: string, section: Section, text: string, at?: Date): { code: number; line: string; ask?: AskParts } {
  return withProgress(repo, () => {
    // 잠금을 기다리는 사이 06시를 넘기면 전날 기록은 이미 아침 처리가 옮겼을 수 있다. 그래서 잡은 뒤의 시각을 쓴다
    const now = at ?? new Date()
    const date = nightDate(now)
    const file = recordPath(repo, date)
    let record: NightRecord = emptyRecord(date)
    if (existsSync(file)) {
      const parsed = parseRecord(readFileSync(file, "utf8"), date)
      if (!parsed.ok) return { code: 1, line: `NIGHT-BROKEN ${file} ${parsed.reason}` }
      record = parsed.record
    }
    let ask = section === "ask" ? parseAsk(text) : undefined
    const revised = ask ? reviseAsk(record.ask, ask) : null
    if (revised) ask = revised
    else record[section].push({ time: nightTime(now), text })
    writeAtomic(file, renderRecord(record))
    return { code: 0, line: `NIGHT-ADDED ${date} ${section} ${file}`, ask }
  })
}

export type MorningOptions = {
  now?: Date
  // 휴지통 폴더. 없으면 cleanupTrashDir()/night-log 다
  trash?: string
  out?: (line: string) => void
  // 테스트가 보고서나 결정 항목 저장 직후 끊김을 넣는 자리
  afterWrite?: (kind: "report" | "decision") => void
  // 지식 묶음 단계의 대역. false 면 부르지 않는다
  knowledge?: BundleDeps | false
}

// 보드의 결정 줄과 새 질문이 같은 질문인지 본다. 새 질문은 보드에 적힐 꼴(`1. <글>`)로 바꿔 양쪽의 번호와 표시를 같은 방법으로 뗀다.
// 질문이 빠지는 쪽이 두 번 묻는 것보다 나쁘다. 그래서 표시는 맨 앞 하나만 떼고, 기다리는 조건이 서로 다르거나 본문 없이 표시만 다르면 다른 질문으로 본다.
// 권장안은 질문이 아니라 떼고 보고, `#N` 과 `＃N` 은 같게 본다(--item 으로 더한 줄은 `＃N` 으로 적혀 있다).
const comparable = (value: string): string => parseAsk(value).question.replaceAll("＃", "#")

function sameQuestionText(rawLine: string, rawQuestion: string): boolean {
  const [line, question] = [comparable(rawLine), comparable(rawQuestion)]
  if (line === question) return true
  const asked = parseStepMark(`1. ${question}`)
  const onBoard = parseStepMark(line) ?? parseStepMark(`1. ${line}`)
  if (!asked || !onBoard || asked.body !== onBoard.body) return false
  if (!asked.body) return asked.mark === onBoard.mark && asked.condition === onBoard.condition
  return !asked.condition || !onBoard.condition || asked.condition === onBoard.condition
}

// 단계 글의 `#N` 은 그 PR 이 머지되면 줄을 저절로 끝낸다(lib/board/board-ops.ts 의 mergePrSteps).
// 번호는 PR 일 수도 이슈일 수도 있어, 말을 바꾸지 않고 `#` 만 모양이 같은 전각 `＃` 으로 적는다
const maskRefs = (text: string): string => text.replace(/#(?=[1-9]\d*(?![A-Za-z0-9]))/g, "＃")

// 보드에 새로 적는 질문 줄의 글
const askStep = (question: string): string => maskRefs(parseStepMark(`1. ${question}`)?.mark === "ask" ? question : `[ask] ${question}`)

// step 은 사용자에게 물을 줄의 번호다. 새 결정 항목과, 다시 물을 것이 없는 줄에는 없다
type Raised = { id: string; added: boolean; step?: number }

// --item 의 항목에 질문 줄을 더한다. 항목이 지워졌거나 끝났으면 null 이라 부른 쪽이 새 항목으로 만든다
function addToItem(repo: string, id: string, question: string): Raised | null {
  const file = boardPath(repo)
  // 저장소의 사실은 보드 잠금 밖에서 읽는다. 읽지 못해도 줄은 더하고 상태는 다음 동기화가 맞춘다
  let statusOf: ReturnType<typeof commandStatus> | null = null
  try {
    statusOf = commandStatus(repo, file, readBoardOrEmpty(file).items)
  } catch {
    statusOf = null
  }
  const asked = askStep(question)
  const same = (text: string): boolean => sameQuestionText(text, question) || sameQuestionText(text, asked)
  let step: number | undefined
  const result = writeBoard(file, (board) => {
    const item = find(board, id)
    if (!item) return { refuse: { kind: "no-item", message: id } }
    // 끝난 줄도 본다. 답해서 끝낸 질문을 다시 열지 않는다
    const found = allLines(item).filter(({ text }) => same(text))
    if (found.length) {
      // 결정 항목의 줄은 결정 목록에 모이지만 작업 항목의 줄은 모이지 않는다. 줄을 넣고 알리기 전에 끊겼을 수 있어, 열린 질문이면 다시 올린다
      const open = item.status === "decide" || item.status === "done" ? undefined : found.find((line) => parseStep(line)?.[1] === false && parseStepMark(line.text)?.mark === "ask")
      step = parseStep(open)?.[0]
      return { refuse: { kind: "exists", message: id } }
    }
    // 열린 결정 줄이 없는 결정 항목은 제목이 질문이다(core/decisions.ts 의 decisionEntries). 줄을 더하면 그 질문이 사라져 제목을 먼저 줄로 넣는다
    const title = openLines(item.details).length || openLines(item.next).length ? undefined : decisionEntries([], [item as BoardItem], [])[0]?.item?.text
    if (title !== undefined && same(title)) return { refuse: { kind: "exists", message: id } }
    if (item.status === "done") return { refuse: { kind: "no-item", message: id } }
    const source = stepSource(item)[0] === "next" ? "next" : "details"
    const texts = ((item[source] ?? []) as { text: string }[]).map(({ text }) => text)
    let number = Math.max(0, ...stepSource(item)[1].flatMap((line) => parseStep(line)?.[0] ?? []))
    if (title !== undefined) texts.push(`${++number}. ${askStep(title)}`)
    step = ++number
    texts.push(`${step}. ${asked}`)
    const set: BoardOp = { kind: "set", id, exact: true, ...(source === "next" ? { next: texts } : { detail: texts }) }
    // 받은 보드는 사본이라 먼저 적용해 바뀔 상태를 안다. 거절될 동작은 저장소가 같은 이유로 거절한다
    if (!statusOf || !applyOp(set, board).ok) return [set]
    const status = statusOf(find(board, id)!, false)
    return status ? [set, { kind: "set", id, status }] : [set]
  })
  if (result.result.ok) return { id, added: true, step }
  if (result.result.refusal.kind === "exists") return { id, added: false, step }
  if (result.result.refusal.kind === "no-item") return null
  throw new Error(`결정 항목을 올리지 못했다: ${id}: ${result.stderr.trim()}`)
}

function addDecision(repo: string, id: string, ask: AskParts): Raised {
  const text = flatten(ask.question)
  const title = text.length > 40 ? `${text.slice(0, 40)}…` : text
  const question = askText(ask)
  const result = writeBoard(boardPath(repo), ({ items }) => {
    // 저장 잠금 아래서 같은 질문을 찾는다. 항목 id 도 확인해 이미 끝낸 질문을 다시 열지 않는다.
    const sameId = items.find((item) => item.id === id)
    if (sameId) return { refuse: { kind: "exists", message: sameId.id } }
    const sameQuestion = decisionEntries([], items, []).find(({ item }) => item && sameQuestionText(item.text, flatten(question)))?.item
    if (sameQuestion) return { refuse: { kind: "exists", message: sameQuestion.id } }
    return [
      {
        kind: "set",
        id,
        status: "decide",
        fields: { title: `아침에 물을 것: ${title}` },
        next: [`1. ${question}`],
        createOnly: true,
      },
    ]
  })
  if (result.result.ok) return { id, added: true }
  if (result.result.refusal.kind === "exists") return { id: result.result.refusal.message, added: false }
  throw new Error(`결정 항목을 올리지 못했다: ${id}: ${result.stderr.trim()}`)
}

export function morning(repo: string, opts: MorningOptions): number {
  const now = opts.now ?? new Date()
  const out = opts.out ?? ((line: string) => console.log(line))
  const trash = opts.trash ?? join(cleanupTrashDir(), "night-log")
  const previews = join(pathOf("previews", repo), `night-log-${nightDate(now)}`)
  const reported = readProgress(repo).records
  const unreported = dueRecords(repo, now).ok.some((record) => !reported[record.date]?.summary)
  const merges: MergeHistory = unreported ? readMergeHistory(repo) : { problem: "머지 이력을 읽지 않았다" }
  const code = nightStep(repo, opts, now, out, trash, previews, merges)
  if (opts.knowledge !== false) {
    try {
      bundleStep(repo, {
        mode: "morning",
        now,
        out,
        deps: opts.knowledge ?? {},
      })
    } catch (e) {
      out(`KNOWLEDGE-FAIL ${(e as Error).message.replace(/\s+/g, " ")}`)
    }
  }
  return code
}

function nightStep(repo: string, opts: MorningOptions, now: Date, out: (line: string) => void, trash: string, previews: string, merges: MergeHistory): number {
  return withProgress(repo, (io) => {
    const progress = io.read()
    const due = dueRecords(repo, now)
    for (const broken of due.broken) out(`NIGHT-BROKEN ${broken.path} ${broken.reason}`)
    if (!due.ok.length) {
      if (!due.broken.length) out("NIGHT-NONE")
      return 0
    }
    // 파일이 없어진 날짜의 진행 표시는 지운다
    const present = new Set(listRecords(repo).map((f) => f.date))
    for (const date of Object.keys(progress.records)) if (!present.has(date)) delete progress.records[date]
    const byDate = new Map(due.ok.map((r) => [r.date, r]))
    const reportedBefore = due.ok.filter((r) => progress.records[r.date]?.summary).map((r) => r.date)

    // 2. 요약 묶음
    for (;;) {
      let batch: { dates: string[]; id: string }
      if (progress.pendingSummary) {
        batch = {
          dates: progress.pendingSummary.dates.filter((d) => byDate.has(d)),
          id: progress.pendingSummary.id,
        }
        if (!batch.dates.length) {
          progress.pendingSummary = null
          io.write(progress)
          continue
        }
      } else {
        const dates = due.ok.filter((r) => !progress.records[r.date]?.summary).map((r) => r.date)
        if (!dates.length) break
        batch = { dates, id: summaryId(dates) }
        progress.pendingSummary = batch
        io.write(progress)
      }
      const records = batch.dates.map((d) => byDate.get(d)!)
      const base = join(previews, batch.id)
      // 끊긴 묶음의 자료가 있으면 그것을 쓴다. 이미 만든 보고서와 다시 그릴 보고서의 기록이 같아야 한다
      const data = readReportData(base) ?? { records: records.map(({ date, decided, handled, ask }) => ({ date, decided, handled, ask })), merged: mergedPrs(merges, records) }
      const report = summaryReport(base, data)
      opts.afterWrite?.("report")
      for (const date of batch.dates)
        progress.records[date] = {
          summary: batch.id,
          asks: progress.records[date]?.asks ?? {},
        }
      progress.pendingSummary = null
      progress.lastReport = report
      io.write(progress)
      out(`NIGHT-REPORT ${report}`)
      for (const line of summaryBody(data).split("\n")) out(line ? `  ${line}` : "")
    }
    for (const date of reportedBefore) out(`NIGHT-REPORTED ${date}`)

    // 3. 물을 것. 옛 카드는 진행 표시를 쓰기 직전에 끊긴 경우에도 찾는다.
    let legacyCards: Set<string> | undefined
    // 이번 실행에서 NIGHT-ASK 를 낸 항목의 줄. 같은 질문이 기록에 두 번 있어도 한 번만 올린다
    const shown = new Set<string>()
    for (const record of due.ok) {
      const state = (progress.records[record.date] ??= {
        summary: null,
        asks: {},
      })
      for (const item of record.ask) {
        const key = askKey(item)
        if (state.asks[key]) {
          out(`NIGHT-ASKED ${state.asks[key]}`)
          continue
        }
        legacyCards ??= new Set(readApprovals(repo).entries.map(({ id }) => id))
        const oldId = legacyAskCardId(record.date, item)
        const ask = parseAsk(item.text)
        const decision: Raised = legacyCards.has(oldId)
          ? { id: oldId, added: false }
          : ((ask.item ? addToItem(repo, ask.item, askText(ask)) : null) ?? addDecision(repo, `night-decide-${record.date}-${key}`, ask))
        if (decision.added) opts.afterWrite?.("decision")
        state.asks[key] = decision.id
        io.write(progress)
        const line = `NIGHT-ASK ${decision.id} ${askText(ask)}`
        const row = `${decision.id} ${decision.step}`
        if (decision.step !== undefined && !shown.has(row)) {
          shown.add(row)
          out(nightAskNext(line, decision.id, decision.step))
        } else out(decision.added ? line : `NIGHT-ASKED ${decision.id}`)
      }
    }

    // 4. 다 처리한 기록 옮기기
    for (const record of due.ok) {
      const state = progress.records[record.date]
      if (!state?.summary || !record.ask.every((item) => state.asks[askKey(item)])) continue
      const moved = moveToTrash(record.path, trash)
      delete progress.records[record.date]
      io.write(progress)
      out(`NIGHT-DONE ${record.date} ${moved}`)
    }
    return 0
  })
}

export function check(repo: string, out: (line: string) => void = (line) => console.log(line)): number {
  let broken = 0
  for (const file of listRecords(repo)) {
    const read = readRecordFile(file)
    if ("reason" in read) {
      broken += 1
      out(`NIGHT-BROKEN ${read.path} ${read.reason}`)
    } else out(`NIGHT-OK ${read.date}`)
  }
  return broken ? 1 : 0
}

// 핵심을 넣어 보고서를 다시 그린다. 거절하거나 실패하면 있던 보고서를 그대로 둔다
export function brief(repo: string, file: string, reportPath: string | undefined, out: (line: string) => void = (line) => console.log(line)): number {
  const refuse = (reasons: string[]): number => {
    for (const reason of reasons) out(`NIGHT-BRIEF-REFUSED ${reason.replace(/\s+/g, " ")}`)
    return 1
  }
  const report = reportPath ? resolve(reportPath) : livePathOr(readProgress(repo).lastReport)
  if (!report) return refuse(["보고한 보고서가 없다. --report 로 NIGHT-REPORT 줄의 경로를 준다"])
  const base = report.replace(/\.(?:html|md)$/, "")
  const data = readReportData(base)
  if (!data) return refuse([`다시 그릴 자료를 읽지 못했다: ${base}.json`])
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch (e) {
    return refuse([`JSON 을 읽지 못했다: ${file}: ${(e as Error).message}`])
  }
  // 아침에 기준 브랜치를 받지 못했으면 한 번 더 읽는다. 읽으면 자료에도 남겨 다음에 다시 받지 않는다
  const reread = "problem" in data.merged
  if (reread) {
    data.merged = mergedPrs(readMergeHistory(repo), data.records)
    if ("prs" in data.merged) writeReportData(base, data)
  }
  const parsed = parseBrief(value, data.merged)
  if (!parsed.ok) return refuse(parsed.problems)
  try {
    writeReport(`${base}.html`, data, parsed.brief)
  } catch (e) {
    out(`NIGHT-BRIEF-FAIL ${(e as Error).message.replace(/\s+/g, " ")}`)
    return 1
  }
  out(`NIGHT-BRIEF ${base}.html`)
  // 아침 처리의 본문에는 번호가 없었다. 이제 topics 를 넣을 수 있게 새로 읽은 번호를 낸다
  if (reread && "prs" in data.merged) for (const line of mergedBody(data.merged).split("\n")) out(line ? `  ${line}` : "")
  return 0
}

// 아침 처리는 지식 묶음 단계의 줄도 함께 낸다
const print = (line: string) => console.log(nightNext(knowledgeNext(line)))

function usageProblem(verb: string | undefined, problem: string): string {
  const doc = NIGHT_HELP[`night ${verb}`]
  return doc ? usageError(doc, problem) : `${problem}\n${recordHelp(NIGHT_HELP, "night", undefined)}`
}

function readsBack(ask: AskParts): boolean {
  const read = parseAsk(renderAsk(ask))
  return read.question === ask.question && read.recommend === ask.recommend && read.item === ask.item
}

// --item 으로 적지 못하는 이유. 적을 수 있으면 null 이다
function itemProblem(repo: string, id: string): string | null {
  try {
    return find(readBoardOrEmpty(boardPath(repo)), id) ? null : `보드에 없는 항목이다: ${id}`
  } catch (e) {
    return `보드를 읽지 못해 항목을 확인하지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`
  }
}

// 적은 질문의 줄과, 덧붙일 곳이 될 열린 결정 필요 항목을 낸다. 항목을 이미 골랐으면 목록을 내지 않는다.
// 기록은 이미 남았으므로 보드를 읽지 못해도 실패로 끝내지 않는다
function printAsk(repo: string, line: string, ask: AskParts): void {
  let open: { id: string; title?: unknown }[] = []
  if (!ask.item) {
    try {
      open = readBoardOrEmpty(boardPath(repo)).items.filter((item) => item.status === "decide")
    } catch (e) {
      console.error(`보드를 읽지 못해 열린 결정 필요 항목을 보이지 않는다: ${(e as Error).message}`)
    }
  }
  const shown = open.slice(-OPEN_LIMIT).reverse()
  console.log(nightAskAddedNext(line, { recommended: Boolean(ask.recommend), open: shown.length, total: open.length }))
  for (const { id, title } of shown) console.log(`NIGHT-OPEN ${id} ${flatten(title) || id}`)
}

export function main(argv: string[]): number {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: OPTIONS,
    })
  } catch (e) {
    console.error(usageProblem(argv[0], (e as Error).message))
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    console.log(recordHelp(NIGHT_HELP, "night", positionals[0]))
    return 0
  }
  const [verb, ...rest] = positionals
  const repo = resolve(values.repo ?? ".")
  try {
    if (rest.length) throw new Usage(`인자가 너무 많다: ${rest.join(" ")}`)
    if (verb !== "brief" && (values.file !== undefined || values.report !== undefined)) throw new Usage(`${verb} 은 --file, --report 를 받지 않는다`)
    if (verb === "add") {
      const section = values.section as Section | undefined
      if (!section || !Object.hasOwn(SECTIONS, section)) throw new Usage("--section 은 decided, handled, ask 가운데 하나다")
      const text = values.text?.trim() ?? ""
      if (!text) throw new Usage("--text 가 비었다")
      // 기록을 읽는 정규식의 `.` 이 U+2028, U+2029 에서도 끊긴다. 하나만 들어가도 그날 기록 전체가 깨진다
      if (/[\r\n\u2028\u2029]/.test(text)) throw new Usage("--text 는 한 줄이다. 줄바꿈 없이 쓴다")
      if (section !== "ask" && (values.item !== undefined || values.recommend !== undefined || values.keep)) throw new Usage("--item, --recommend, --keep 는 --section ask 에만 준다")
      const extra: Partial<AskParts> = {}
      for (const key of ["item", "recommend"] as const) {
        const value = values[key]?.trim()
        if (values[key] === undefined) continue
        if (!value) throw new Usage(`--${key} 가 비었다`)
        if (/[\r\n\u2028\u2029]/.test(value)) throw new Usage(`--${key} 는 한 줄이다. 줄바꿈 없이 쓴다`)
        extra[key] = value
      }
      const next = { ...parseAsk(text), ...extra }
      // 적은 줄에서 질문, 권장안, 항목을 그대로 되읽지 못하면 안내와 아침 처리가 어긋난다
      if (section === "ask" && !readsBack(next)) throw new Usage("--recommend, --item 을 기록 줄에서 되읽지 못한다. --recommend 에는 `[권장: `, `[항목: ` 표시를, --item 에는 대괄호를 쓰지 않는다")
      if (unattended()) {
        console.log(UNATTENDED_NOTICE)
        return 1
      }
      if (values.keep) {
        console.log(nightKeepRefused(next.question, next.recommend, values.repo))
        return 1
      }
      const refused = section === "ask" && next.item ? itemProblem(repo, next.item) : null
      if (refused) {
        console.log(nightItemRefused(refused))
        return 1
      }
      const result = addEntry(repo, section, section === "ask" ? renderAsk(next) : text)
      if (result.ask) printAsk(repo, result.line, result.ask)
      else print(result.line)
      return result.code
    }
    if (verb === "check" || verb === "morning" || verb === "brief") {
      if (values.section !== undefined || values.text !== undefined) throw new Usage(`${verb} 은 --section, --text 를 받지 않는다`)
      if (values.item !== undefined || values.recommend !== undefined || values.keep) throw new Usage(`${verb} 은 --item, --recommend, --keep 를 받지 않는다`)
      if (unattended()) {
        console.log(UNATTENDED_NOTICE)
        return 0
      }
      if (verb === "check") return check(repo, print)
      if (verb === "brief") {
        if (!values.file) throw new Usage("--file 로 핵심 JSON 을 준다")
        return brief(repo, resolve(values.file), values.report, print)
      }
      const run = values.run?.trim()
      if (!run) {
        console.error("지금 Run 을 찾지 못했다. --run 을 준다")
        return 1
      }
      const guard = guardWrite(repo, "night morning", values["not-main"])
      if (guard.code !== 0) return guard.code
      return morning(repo, { out: print })
    }
    throw new Usage(`모르는 동사다: ${verb ?? "(없음)"}`)
  } catch (e) {
    if (e instanceof Usage) {
      console.error(usageProblem(verb, e.message))
      return 2
    }
    throw e
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    console.error((e as Error).message)
    process.exitCode = 1
  }
}
