// 세션 마무리(session-wrapup.ts)의 보고 묶음. 루프를 끌지 정하는 데는 쓰지 않고, 정리 뒤 상태를 다시 읽어 코디네이터가 보고에 옮길 줄만 만든다.
// 원본을 읽기만 한다. 계약은 docs/features/orch/coordinator-session-wrapup/design.md 의 「보고 자료」 이고, 줄의 형식은 이 주석이 정한다.
//
//     보드 대기          보드 파일(lib/board/board-file.ts 의 boardPath)의 status 가 wait 인 항목. 줄은 `<항목 id> <제목>` 이고 보드 창과 같은 우선순위 차례다
//     외부 대기          그 항목들의 대기 사유 가운데 외부 답, 회신, 배포를 기다리는 줄(extensions/work-board/hooks/wait-reasons.js 의 externalWaitReasons). 줄은 `<항목 id> <대기 사유>` 다
//     승인 대기          보드 창과 같은 승인 읽기 경로(lib/board-queries/board-approval-view.ts)의 열린 카드. 모든 Run 의 카드다. 줄은 `<카드 id> <제목>` 이다
//     판정할 개선 후보   pendingFeedback(lib/records/feedback-loop.ts)의 줄. 상태가 「후보」 이고 보드의 개선 후보 수와 같은 범위다. 줄은 `<저장소 이름> <제목> (<slug>)` 이다.
//                        이 저장소가 core 저장소면 core 후보와 이 저장소의 후보, 아니면 이 저장소의 저장소 몫 후보다.
//                        Orca 에 이 저장소가 등록되지 않았어도 이 저장소의 후보를 읽는다. 후보 파일을 쓰지 않고 PR 도 조회하지 않는다.
//                        이 저장소의 후보 파일을 읽지 못하면 `확인 실패: <저장소 이름> <이유>` 줄이고 묶음이 실패다. 다른 저장소의 파일은 `읽지 못해 건너뜀: <저장소 이름> <이유>` 줄로 남기고
//                        실패로 세지 않는다. 그 저장소의 코디네이터가 자기 마무리에서 확인 실패로 보고, 이 세션이 고칠 일이 아니다.
//                        Orca 저장소 목록을 읽지 못하면 이 저장소의 후보만 읽고 묶음이 실패다(core 저장소라면 다른 저장소의 core 후보를 놓친다).
//                        줄은 `확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: <이유>` 다
//     열린 PR            보드 창과 같은 조회 인자(extensions/work-board/bin/github.ts 의 PR_LIMIT, PR_FIELDS)와 정렬(register.js 의 sortPullRequests).
//                        줄은 `#<번호> <제목> (<브랜치>, <머지 판정>)` 이다. 한도만큼 나오면 한도까지만 보였다는 줄이 끝에 붙는다
//     지식 점검          오늘(한국 시간 06시 경계의 날과 이 머신의 날) 사실 줄이 적힌 지식 후보(lib/records/knowledge-harvest.ts 의 todayKnowledge).
//                        상태와 적은 쪽을 가리지 않는다. 첫 줄은 `오늘 적힌 지식 후보 <N>건` 이나 `오늘 적힌 지식 후보 없음`, 후보마다 `<주제> [<상태>] (<id>)`, 옮기지 않은 지식 파일마다
//                        `옮기지 않은 지식 파일: <절대경로>`(lib/records/knowledge-harvest.ts 의 unmovedKnowledgeFilesOf), 끝에 `출처 꼴 예: <예>` 와
//                        `--criteria-checked` 를 붙인 `orch knowledge add` 로 적으라는 안내 줄이다.
//                        옮김 기록을 읽지 못하면 그 자리에 `옮기지 않은 지식 파일: 확인 실패: <이유>` 한 줄이다.
//                        설계는 docs/features/knowledge/knowledge-harvest/design.md 의 「세션 마무리의 지식 점검 묶음」 이다
//
// 묶음마다 읽기에 실패하면 그 묶음만 `확인 실패: <이유>` 한 줄이고 failed 가 true 다. 보드 파일을 읽지 못하면 보드 대기와 외부 대기가 함께 실패한다.
// 예외: 지식 점검 묶음은 읽기에 실패해도 failed 를 세우지 않는다. 건수 줄 자리에 `확인 실패: <이유>` 를 두고 안내 두 줄은 그대로 낸다.
// 후보 파일 하나만 읽지 못하면 읽은 후보 뒤에 그 파일의 `확인 실패:` 줄을 더하고, 읽은 후보가 없으면 그 줄이 건수 줄을 대신한다.
// 지식 점검은 보고 전 대화 점검을 돕는 안내라, 이 묶음 때문에 세션 마무리의 종료 코드가 바뀌지 않게 하려는 것이다.
//
// 오늘 끝낸 일(doneTodaySection)은 REPORT_TITLES 에 넣지 않는다. session-wrapup.ts 가 [다른 Run의 남은 일] 뒤에 찍는다.
// 지식 점검이 열린 PR 바로 다음이라는 기존 차례를 유지하고, 이 묶음의 읽기 실패가 종료 코드를 바꾸지 않게 하려는 것이다.
// 오늘은 nightDate(한국 시간 06시 경계) 하루다. 지식 점검이 함께 보는 이 머신의 날짜는 쓰지 않는다. GitHub 를 부르지 않는다.
//     보드     status 가 done 이고 stepAt 이 오늘인 항목. 줄은 `<항목 id> <제목>` 이다. 파일 순서. stepAt 이 없거나 시각이 아니면 뺀다
//     PR       머지가 확인된 뒤 한 번만 남긴 state/merged-at/<번호> 의 시각이 오늘인 번호와, 그 번호가 merged-pr 이나 pr 에 있는 첫 항목의 제목. 줄은 `#<번호> <보드 항목 제목>` 이다.
//              그 파일이 없고 queue/finish-<번호>.out 도 없으며 오늘 끝난 항목의 merged-pr 이 번호 하나뿐이면 그 번호를 넣는다.
//              확인 전 로그나 다시 쓴 로그의 수정 시각은 쓰지 않는다. 그 로그가 있으면 위 번호 하나 대체를 쓰지 않는다
//     요청     받은 요청에서 완료나 실패 이력의 마지막 시각이 오늘인 것. 줄은 `REQ<번호> 「제목」`. 거절은 넣지 않는다.
//              닫는 이력이 없고 현재 상태가 완료나 실패이며 updated_at 이 오늘이면 그 시각을 쓴다.
//              파일을 읽지 못하거나 기록이 손상되면 그 파일만 확인 실패로 알리고 다른 요청은 남긴다
//     차례는 보드, PR 번호 오름차순, 요청 번호 오름차순. 읽기 실패는 항목 뒤에 `확인 실패:` 줄을 더하고 failed 는 false 다.

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { PR_FIELDS, PR_LIMIT } from "../../../../extensions/work-board/bin/github.ts"
import { mergeVerdict, parsePullRequests, sortPullRequests } from "../../../../extensions/work-board/hooks/register.js"
import { externalWaitReasons } from "../../../../extensions/work-board/hooks/wait-reasons.js"
import { isBoardPriority } from "../../../../modules/work-board/priority.ts"
import { readBoardOrEmpty } from "../../../../modules/work-board/store.ts"
import { prNumbers } from "../core/board-pr-stages.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { approvalsFile } from "../lib/board/approvals.ts"
import { boardApprovalReader } from "../lib/board-queries/board-approval-view.ts"
import { readRequestReport, requestsDir, type RequestRecord } from "../lib/coordinator/requests.ts"
import { github, jsonResult } from "../lib/github/port.ts"
import { pathOf } from "../lib/paths.ts"
import { stateFile } from "../lib/state-layout.ts"
import { feedbackRepos, pendingFeedback, type FeedbackRepo } from "../lib/records/feedback-loop.ts"
import { nightDate } from "../lib/records/night-log.ts"
import { KNOWLEDGE_CRITERIA, SOURCE_EXAMPLE, UNMOVED_PREFIX } from "../core/knowledge-harvest.ts"
import { todayKnowledge, unmovedKnowledgeFilesOf } from "../lib/records/knowledge-harvest.ts"
import { knowledgeDir, scan } from "../lib/records/knowledge-read.ts"

export type ReportSection = { title: string; items: string[]; failed: boolean }
// 테스트가 Orca 저장소 목록, 지금 시각, 오늘 지식 후보 읽기, 옮기지 않은 지식 파일 읽기를 바꿔 끼운다.
// 없으면 실제 feedbackRepos, 지금 시각, todayKnowledge, unmovedKnowledgeFilesOf 다
export type ReportDeps = {
  repos?: () => FeedbackRepo[]
  now?: Date
  knowledge?: (repo: string, now: Date) => ReturnType<typeof todayKnowledge>
  harvest?: (repo: string) => string[]
}

export const REPORT_TITLES = ["보드 대기", "외부 대기", "승인 대기", "판정할 개선 후보", "열린 PR", "지식 점검"] as const

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const message = (error: unknown) => oneLine(error instanceof Error ? error.message : String(error))
const failed = (title: string, reason: string): ReportSection => ({ title, items: [`확인 실패: ${oneLine(reason)}`], failed: true })

type Item = { id?: unknown; title?: unknown; status?: unknown; priority?: unknown }

function boardSections(repo: string): ReportSection[] {
  let items: Item[]
  try {
    items = readBoardOrEmpty(boardPath(repo)).items as Item[]
  } catch (error) {
    return [failed("보드 대기", `보드를 읽지 못했다: ${message(error)}`), failed("외부 대기", `보드를 읽지 못했다: ${message(error)}`)]
  }
  const rank = (item: Item) => (isBoardPriority(item.priority) ? item.priority : Number.MAX_SAFE_INTEGER + 1)
  const waiting = items.filter((item) => item.status === "wait").sort((a, b) => rank(a) - rank(b))
  const name = (item: Item) => String(item.id ?? "-")
  return [
    { title: "보드 대기", items: waiting.map((item) => `${name(item)} ${String(item.title || item.id || "")}`), failed: false },
    { title: "외부 대기", items: waiting.flatMap((item) => (externalWaitReasons(item) as string[]).map((reason) => `${name(item)} ${reason}`)), failed: false },
  ]
}

async function approvalSection(repo: string): Promise<ReportSection> {
  try {
    // 창은 승인 파일 경로를 별도 프로세스로 받는다(훅이 Node 내장 모듈을 못 쓴다). 여기서는 같은 파일을 상태 구간에서 읽는다
    const file = approvalsFile(repo)
    const read = await boardApprovalReader(repo, "", async () => String(file), {
      exists: async () => file.read(existsSync),
      read: async () => file.read((path) => readFileSync(path, "utf8")),
    })
    const view = await read()
    if (view.error !== undefined) return failed("승인 대기", `승인 파일을 읽지 못했다: ${view.error}`)
    return { title: "승인 대기", items: view.open.map((card) => `${card.id} ${card.title}`), failed: false }
  } catch (error) {
    return failed("승인 대기", `승인 파일을 읽지 못했다: ${message(error)}`)
  }
}

function feedbackSection(repo: string, deps: ReportDeps): ReportSection {
  const items: string[] = []
  let failedRead = false
  let repos: FeedbackRepo[] = []
  try {
    repos = (deps.repos ?? feedbackRepos)()
  } catch (error) {
    failedRead = true
    items.push(`확인 실패: Orca 저장소 목록을 읽지 못해 이 저장소의 후보만 읽었다: ${message(error)}`)
  }
  let found
  try {
    found = pendingFeedback(repo, repos)
  } catch (error) {
    return failed("판정할 개선 후보", `피드백을 모으지 못했다: ${message(error)}`)
  }
  items.unshift(...found.rows.map((row) => `${row.repo.name} ${row.candidate.title} (${row.candidate.slug})`))
  for (const error of found.errors) {
    failedRead ||= error.here
    items.push(`${error.here ? "확인 실패" : "읽지 못해 건너뜀"}: ${error.repo.name} ${oneLine(error.reason)}`)
  }
  return { title: "판정할 개선 후보", items, failed: failedRead }
}

type Pr = { number: number; title: string; branch: string }

function prSection(repo: string): ReportSection {
  const got = jsonResult<unknown>(github().pulls.list({ state: "open", limit: PR_LIMIT, fields: PR_FIELDS }, { cwd: repo, cache: false }))
  if (!got.ok) return failed("열린 PR", `gh pr list 가 실패했다: ${got.error}`)
  if (!Array.isArray(got.data)) return failed("열린 PR", "gh pr list 의 출력이 목록이 아니다")
  let prs: Pr[]
  try {
    prs = sortPullRequests(parsePullRequests(JSON.stringify(got.data))) as Pr[]
  } catch (error) {
    return failed("열린 PR", `gh pr list 의 출력을 읽지 못했다: ${message(error)}`)
  }
  const items = prs.map((pr) => `#${pr.number} ${pr.title} (${pr.branch}, ${(mergeVerdict(pr) as { label: string }).label})`)
  if (prs.length >= PR_LIMIT) items.push(`보드와 같은 한도 ${PR_LIMIT}개까지만 보였다. 나머지는 gh pr list 로 본다`)
  return { title: "열린 PR", items, failed: false }
}

// 오늘 적힌 지식 후보와 적는 안내. 읽기에 실패해도 failed 는 늘 false 다(머리 주석의 예외)
function knowledgeSection(repo: string, deps: ReportDeps): ReportSection {
  let head: string[]
  try {
    const found = (deps.knowledge ?? todayKnowledge)(repo, deps.now ?? new Date())
    const dir = knowledgeDir(repo)
    // scan 은 읽지 못한 폴더를 빈 폴더로 본다
    if (existsSync(dir)) readdirSync(dir)
    const broken = scan(dir).broken.map((file) => `확인 실패: 지식 후보 파일을 읽지 못했다: ${file}`)
    head = found.length > 0 ? [`오늘 적힌 지식 후보 ${found.length}건`, ...found.map((one) => `${one.topic} [${one.status}] (${one.id})`)] : broken.length > 0 ? [] : ["오늘 적힌 지식 후보 없음"]
    head.push(...broken)
  } catch (error) {
    head = [`확인 실패: ${message(error)}`]
  }
  try {
    head.push(...(deps.harvest ?? unmovedKnowledgeFilesOf)(repo).map((file) => `${UNMOVED_PREFIX}${file}`))
  } catch (error) {
    head.push(`${UNMOVED_PREFIX}확인 실패: ${message(error)}`)
  }
  return { title: "지식 점검", items: [...head, `출처 꼴 예: ${SOURCE_EXAMPLE}`, `대화에서 ${KNOWLEDGE_CRITERIA}을 놓쳤으면 orch knowledge add --criteria-checked 로 적는다`], failed: false }
}

// 묶음을 REPORT_TITLES 차례로 돌려준다. 예외를 던지지 않고 실패는 묶음 안에 담는다
export async function readReport(repo: string, deps: ReportDeps = {}): Promise<ReportSection[]> {
  return [...boardSections(repo), await approvalSection(repo), feedbackSection(repo, deps), prSection(repo), knowledgeSection(repo, deps)]
}

export const DONE_TODAY_TITLE = "오늘 끝낸 일"
const FINISH_OUT = /^finish-(\d+)\.out$/

type DoneItem = Item & { stepAt?: unknown; pr?: unknown; "merged-pr"?: unknown }
type MergedStamp = { number: number; at: string }
const MERGED_NAME = /^[1-9]\d*$/

// 한국 시간 06시 경계의 오늘인지. 시각이 아니면 아니다
function onNight(value: unknown, today: string): boolean {
  const at = value instanceof Date ? value : typeof value === "string" && value.trim() !== "" ? new Date(value) : null
  return at !== null && !Number.isNaN(at.getTime()) && nightDate(at) === today
}

function doneLines(items: DoneItem[], today: string): string[] {
  return items.filter((item) => item.status === "done" && onNight(item.stepAt, today)).map((item) => oneLine(`${String(item.id ?? "-")} ${String(item.title || item.id || "")}`))
}

function titleOf(items: DoneItem[], number: number): string {
  const text = String(number)
  const item = items.find((one) => prNumbers(one["merged-pr"]).has(text) || prNumbers(one.pr).has(text))
  return item ? oneLine(String(item.title || item.id || "")) : ""
}

// 오늘 끝난 항목의 merged-pr 이 번호 하나뿐일 때의 그 번호. 아니면 null
function soleMerged(item: DoneItem): number | null {
  if (item.status !== "done") return null
  const numbers = [...prNumbers(item["merged-pr"])]
  if (numbers.length !== 1) return null
  const number = Number(numbers[0])
  return Number.isSafeInteger(number) ? number : null
}

function mergedLines(items: DoneItem[], stamps: MergedStamp[], finishNumbers: Set<number>, today: string): string[] {
  const stamped = new Set(stamps.map((stamp) => stamp.number))
  const chosen = new Map<number, string>()
  for (const stamp of stamps) {
    if (!onNight(stamp.at, today) || chosen.has(stamp.number)) continue
    chosen.set(stamp.number, titleOf(items, stamp.number))
  }
  for (const item of items) {
    if (!onNight(item.stepAt, today)) continue
    const number = soleMerged(item)
    if (number === null || stamped.has(number) || finishNumbers.has(number) || chosen.has(number)) continue
    chosen.set(number, oneLine(String(item.title || item.id || "")))
  }
  return [...chosen.entries()].sort((a, b) => a[0] - b[0]).map(([number, title]) => (title ? `#${number} ${title}` : `#${number}`))
}

// 머지 확인 시각. 폴더가 없으면 빈 목록이고, 폴더가 아니거나 시각을 읽지 못하면 error 다
function readMerged(repo: string): { stamps: MergedStamp[]; error: string | null } {
  return stateFile(repo, "merged-at").read((dir) => {
    let names: string[]
    try {
      if (!existsSync(dir)) return { stamps: [], error: null }
      if (!lstatSync(dir).isDirectory()) return { stamps: [], error: "머지 시각 폴더가 폴더가 아니다" }
      names = readdirSync(dir)
    } catch (error) {
      return { stamps: [], error: message(error) }
    }
    const stamps: MergedStamp[] = []
    const problems: string[] = []
    for (const name of names) {
      if (!MERGED_NAME.test(name)) continue
      try {
        const file = join(dir, name)
        if (!lstatSync(file).isFile()) continue
        const text = readFileSync(file, "utf8").trim()
        if (Number.isNaN(new Date(text).getTime())) {
          problems.push(`${name}: 시각이 아니다`)
          continue
        }
        stamps.push({ number: Number(name), at: text })
      } catch (error) {
        problems.push(`${name}: ${message(error)}`)
      }
    }
    return { stamps, error: problems.length > 0 ? problems.join(", ") : null }
  })
}

// 확인 전이나 다시 쓴 마무리 로그가 있는 번호. 시각은 보지 않는다. 폴더가 없으면 빈 집합이고, 읽지 못하면 error 다
function readFinish(repo: string): { numbers: Set<number>; error: string | null } {
  const dir = pathOf("queue", repo)
  let names: string[]
  try {
    if (!existsSync(dir)) return { numbers: new Set(), error: null }
    if (!lstatSync(dir).isDirectory()) return { numbers: new Set(), error: "머지 큐 폴더가 폴더가 아니다" }
    names = readdirSync(dir)
  } catch (error) {
    return { numbers: new Set(), error: message(error) }
  }
  const numbers = new Set<number>()
  const problems: string[] = []
  for (const name of names) {
    const found = FINISH_OUT.exec(name)
    if (!found) continue
    try {
      if (!lstatSync(join(dir, name)).isFile()) continue
      numbers.add(Number(found[1]))
    } catch (error) {
      problems.push(`${name}: ${message(error)}`)
    }
  }
  return { numbers, error: problems.length > 0 ? problems.join(", ") : null }
}

// 완료나 실패로 닫힌 마지막 시각. 닫는 이력이 없으면 현재 상태가 완료나 실패일 때의 updated_at
function closedAt(record: RequestRecord): string | null {
  const history = Array.isArray(record.history) ? record.history : []
  let last: string | null = null
  for (const entry of history) {
    if (!entry || (entry.state !== "done" && entry.state !== "failed") || typeof entry.at !== "string") continue
    last = entry.at
  }
  if (last) return last
  if (record.state !== "done" && record.state !== "failed") return null
  return typeof record.updated_at === "string" ? record.updated_at : null
}

function requestLine(record: RequestRecord, today: string): string | null {
  const at = closedAt(record)
  if (at === null || !onNight(at, today)) return null
  return oneLine(`REQ${record.number} 「${record.title}」`)
}

function readClosed(repo: string, today: string): { lines: string[]; error: string | null } {
  const dir = requestsDir(repo)
  let names: string[]
  try {
    const found = dir.read((path) => (!existsSync(path) ? null : lstatSync(path).isDirectory() ? readdirSync(path) : "not-dir"))
    if (found === null) return { lines: [], error: null }
    if (found === "not-dir") return { lines: [], error: "요청 기록 폴더가 폴더가 아니다" }
    names = found as string[]
  } catch (error) {
    return { lines: [], error: message(error) }
  }
  const rows: { number: number; line: string }[] = []
  const problems: string[] = []
  for (const name of names) {
    const found = /^R(\d+)\.json$/.exec(name)
    if (!found) continue
    const read = readRequestReport(repo, Number(found[1]))
    if (read.error) {
      problems.push(read.error)
      continue
    }
    const record = read.record
    if (!record || !Number.isSafeInteger(record.number)) continue
    const line = requestLine(record, today)
    if (line) rows.push({ number: record.number, line })
  }
  rows.sort((a, b) => a.number - b.number)
  return { lines: rows.map((row) => row.line), error: problems.length > 0 ? problems.join(", ") : null }
}

// 오늘 끝낸 일. 예외를 던지지 않고, failed 는 늘 false 다(머리 주석)
export function doneTodaySection(repo: string, deps: ReportDeps = {}): ReportSection {
  try {
    const today = nightDate(deps.now ?? new Date())
    const errors: string[] = []
    let items: DoneItem[] = []
    try {
      items = readBoardOrEmpty(boardPath(repo)).items as DoneItem[]
    } catch (error) {
      errors.push(`보드를 읽지 못했다: ${message(error)}`)
    }
    const merged = readMerged(repo)
    if (merged.error) errors.push(`머지 시각을 읽지 못했다: ${merged.error}`)
    const finish = readFinish(repo)
    if (finish.error) errors.push(`머지 큐 로그를 읽지 못했다: ${finish.error}`)
    const requests = readClosed(repo, today)
    if (requests.error) errors.push(`요청 기록을 읽지 못했다: ${requests.error}`)
    const lines = [...doneLines(items, today), ...mergedLines(items, merged.stamps, finish.numbers, today), ...requests.lines]
    for (const reason of errors) lines.push(`확인 실패: ${oneLine(reason)}`)
    return { title: DONE_TODAY_TITLE, items: lines, failed: false }
  } catch (error) {
    return { title: DONE_TODAY_TITLE, items: [`확인 실패: ${message(error)}`], failed: false }
  }
}
