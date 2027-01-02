import { parseStepMark } from "../step-marks.ts"
import { activityPlaces } from "./activity-frame.ts"
import { sortBoardItems } from "../priority.ts"
import { itemProgress, stepRows, prRowsAfter, waitReasons, waitCauses, waitCauseGroups } from "../wait-reasons.ts"
import { rowViews, liveRowText } from "../pr-rows.ts"
import { prNumbers } from "../pulls.ts"

// 「7/10」 을 진행 표시줄 한 줄로 바꾼다. 형식이 틀리면 null.
export function progressBar(progress: string, width = 20) {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(String(progress || ""))
  if (!match) return null
  const total = Number(match[2])
  const done = Math.min(Number(match[1]), total)
  if (!Number.isFinite(total) || total <= 0) return null
  const filled = Math.round((done / total) * width)
  return "█".repeat(filled) + "░".repeat(width - filled) + " " + done + "/" + total + " (" + Math.round((done / total) * 100) + "%)"
}

const styles = {
  doing: ["▶", "yellow", "진행 중", "warning"],
  decide: ["◆", "red", "결정 필요", "danger"],
  wait: ["◇", "cyan", "대기", "accent"],
  done: ["✓", "green", "완료", "success"],
} as const
type Status = keyof typeof styles
type Item = Record<string, unknown>
type Worker = { role: string; name: string; at?: string; endedAt?: string; status: string; activity?: string; pr?: unknown }
type Live = { working?: boolean; steps: { text: string; state: string; activity?: string; answering?: boolean }[]; workers: Worker[] }
export type Row = {
  kind: "step" | "note" | "meta" | "worker" | "pr" | "toggle"
  text: string
  depth: number
  bold?: boolean
  working?: boolean
  answering?: boolean
  ended?: boolean
  stepIndex?: number
  prIndex?: number
  inquiries?: string[]
  workerIndex?: number
  toggle?: string
  mark?: string
  body?: string
  field?: string
  url?: string
}
type Group = "now" | "todo" | "done" | "workers" | "follow" | "cloud"
type Part = Row & { group: Group }
const captions = { cloud: "클라우드", todo: "남은 단계", done: "끝낸 단계", workers: "종료한 담당", follow: "후속 이력" }
const roles = { impl: "구현", review: "리뷰", verify: "검증", follow: "후속" }
const activity = (value?: string) => (value === "working" ? "작업 중" : value === "answering" ? "답 기다림" : "")

const localTime = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })

function time(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? localTime.format(new Date(value)) : ""
}

// 저장된 단계 조건은 실행 규칙이다. 담당이 실제 답을 기다리는지는 별도 활동 자료로만 정한다.
function stageText(raw: string, done: boolean) {
  const numbered = parseStepMark(raw)
  const parsed = numbered ?? parseStepMark("1. " + raw)
  if (!parsed?.mark) return raw
  const condition = parsed.mark === "wait" && !done ? (parsed.condition ? "대기 조건 · " + parsed.condition : "대기") : ""
  return (numbered ? parsed.number + ". " : "") + [parsed.body, condition].filter(Boolean).join("\n")
}

// 패널에 보낼 필드만 고른다. 경로, 명령, 배정 번호와 원본 객체를 넘기지 않는다.
export function cardData(item: Item, show: (value: unknown) => string = (v) => (typeof v === "string" ? v : ""), live?: Live) {
  const status = item.status === styles.doing[2] ? "doing" : item.status === styles.wait[2] ? "wait" : (item.status as Status)
  const parts: Part[] = []
  const steps = stepRows(item)
  const planned = rowViews(item)
  const seen = new Set<string>()
  const home = item["feature-repo"] || ""
  const key = (repo: unknown, n: number) => JSON.stringify([repo || home, n])
  const explicit = planned.flatMap((entry) => (entry.kind === "row" ? entry.row.prs : entry.rows.flatMap((row) => row.prs)))
  const refs = explicit.map((ref) => key(ref.repo, ref.number))
  const meta = (label: string, value: unknown) => {
    const text = show(value)
    if (text) parts.push({ kind: "meta", field: label, group: "now", depth: 0, text: label + " · " + text })
  }
  meta("담당", item.owner)
  meta("업무", item.task)
  meta("이슈", item.issue)
  const numbers = [...prNumbers(item.pr), ...prNumbers(item["merged-pr"])]
  const distinct = (value: unknown) =>
    prNumbers(value)
      .filter((n) => {
        const id = key(home, n)
        if (seen.has(id) || refs.includes(id)) return false
        seen.add(id)
        return true
      })
      .map((n) => "#" + n)
      .join(", ")
  meta("PR", distinct(numbers))
  let group: Group = "now"
  let current = ""
  // 실시간 단계에는 참고 줄이 없고 설계 다음에 PR 줄이 들어간다. 같은 글도 순서로 구별한다.
  const insert = prRowsAfter(steps.filter((s) => s.step)) + 1
  let stepNumber = 0
  steps.forEach((step, stepIndex) => {
    const text = show(stageText(step.text, step.state === "done"))
    const match = step.step && status !== "done" && step.state !== "done" ? live?.steps[stepNumber + (stepNumber >= insert ? planned.length : 0)] : undefined
    const active = match?.activity
    if (step.step) stepNumber++
    if (step.step || step.state === "now") group = step.state === "done" ? "done" : step.state === "now" || active ? "now" : "todo"
    const bold = (group === "now" && step.state === "now") || !!active
    if (bold && !current) current = text
    const depth = step.step ? 1 : 2
    const mark = step.state === "done" ? "✓" : bold && active !== "answering" ? "▶" : step.step ? "·" : "↳"
    const body = text
    parts.push({
      mark,
      body,
      working: active === "working",
      answering: !!match?.answering || active === "answering",
      kind: step.step ? "step" : "note",
      stepIndex,
      group,
      depth,
      bold,
      text: [mark, body, activity(active)].filter(Boolean).join(" "),
    })
  })
  const start = parts.length - steps.length + prRowsAfter(steps) + 1
  planned.forEach((entry, prIndex) => {
    const ended = entry.kind === "merged-group" || entry.row.status === "머지됨"
    const raw = entry.kind === "row" ? liveRowText(entry.row) : entry.text
    const match = live?.steps[insert + prIndex]
    const state = !ended && status !== "done" ? match?.activity : undefined
    parts.splice(start + prIndex, 0, {
      kind: "pr",
      prIndex,
      ended,
      working: state === "working",
      answering: !!match?.answering || state === "answering",
      body: match?.text ?? show(raw),
      group: ended ? "done" : "now",
      depth: 1,
      bold: !!state,
      text: [match?.text ?? show(raw), activity(state)].filter(Boolean).join(" "),
    })
  })
  const workers: Worker[] = live?.workers ?? (Array.isArray(item.workers) ? item.workers.map((w) => ({ ...w, name: w?.worktree })) : [])
  workers.forEach((w, workerIndex) => {
    if (!w?.name) return
    const ended = w.status !== "lost" && (!!w.endedAt || w.status === "done")
    const state = w.status === "lost" ? "끊김" : ended ? "완료" : activity(w.activity) || "배정"
    const distinctWorkerPr = distinct(w.pr)
    const text = [roles[w.role] ?? show(w.role), show(w.name), state, distinctWorkerPr, time(w.at), time(w.endedAt)].filter(Boolean).join(" · ")
    const body = [roles[w.role] ?? show(w.role), show(w.name), !ended && activity(w.activity) ? "" : state, distinctWorkerPr, time(w.at), time(w.endedAt)].filter(Boolean).join(" · ")
    parts.push({
      kind: "worker",
      ended,
      body,
      working: w.activity === "working",
      answering: w.activity === "answering",
      group: !ended ? "now" : w.role === "follow" ? "follow" : "workers",
      workerIndex,
      depth: 1,
      bold: !ended,
      text,
    })
  })
  const progress = itemProgress(item) || "진행률 미확인"
  const summary =
    status === "done"
      ? ""
      : status === "wait"
        ? show(stageText(waitReasons(item)[0] ?? "", false))
        : current || parts.find((p) => p.kind === "pr" && p.group === "now")?.body || (numbers[0] ? "PR #" + numbers[0] : "")
  return {
    id: show(item.id),
    title: show(item.title) || show(item.id),
    status,
    priority: typeof item.priority === "number" ? item.priority : undefined,
    working: status !== "done" && !!live?.working,
    answering: status !== "done" && parts.some((row) => !row.ended && row.answering),
    progress,
    summary,
    parts,
  }
}

export type CardData = ReturnType<typeof cardData>

export function sharedWaits(items: Item[], root = "") {
  return waitCauseGroups(waitCauses(items), root).map(({ cause, items }) => cause.text + " · " + items + "개 작업")
}

export function boardCards(items: CardData[], open: ReadonlySet<string>, causes: string[]) {
  const valid = new Set<string>()
  const cards = sortBoardItems(items)
    .filter((item) => Object.hasOwn(styles, String(item.status)))
    .map((data) => {
      const { id, status, parts } = data
      const [mark, color, label, tone] = styles[status]
      const toggle = id + ":detail"
      const expanded = open.has(toggle)
      const rows: Row[] = []
      if (parts.length) valid.add(toggle)
      if (expanded) rows.push(...parts.filter((p) => p.group === "now"))
      for (const name of Object.keys(captions) as (keyof typeof captions)[]) {
        const list = parts.filter((p) => p.group === name)
        if (!list.length) continue
        const key = id + ":" + name
        valid.add(key)
        if (!expanded) continue
        rows.push({ kind: "toggle", depth: 0, toggle: key, text: captions[name] + " " + (list.filter((p) => p.kind !== "note").length || list.length) + "개" + (open.has(key) ? " 접기" : " 펼치기") })
        if (open.has(key)) rows.push(...list)
      }
      const mutedTitle = status === "done"
      const showBar = status !== "done"
      const foldedProgress = !showBar && !expanded ? label + " " + data.progress : ""
      const bar = showBar ? progressBar(data.progress, 10) : null
      const currentLine = status === "doing" && !expanded && data.summary ? "▶ " + data.summary : ""
      const answering = !expanded && data.answering
      const places = activityPlaces({
        status,
        expanded,
        active: data.working,
        rows: rows.map((r) => ({ kind: r.kind === "worker" || r.kind === "pr" ? r.kind : "step", ended: !!r.ended, working: r.working, answering: r.answering })),
      })
      return { ...data, answering, mark, color, label, tone, toggle, expanded, rows, mutedTitle, showBar, bar, currentLine, places, foldedProgress, hasDetails: parts.length > 0 }
    })
  const section = (status: Status) => cards.filter((c) => c.status === status)
  const doing = section("doing"),
    wait = section("wait"),
    decide = section("decide"),
    done = section("done")
  return { doing, wait, decide, done, valid, causes, visible: { wait: open.has("wait"), decide: open.has("decide"), done: open.has("done") } }
}

type Pull = { number: number; title: string; url?: string; updatedAt?: string; merge?: string; failed?: string[]; review?: string; reason?: string }

export function blockedPulls(prs: Pull[], repo: string | null, now: number) {
  const updated = (pr: Pull) => {
    const value = Date.parse(pr.updatedAt ?? "")
    return Number.isFinite(value) ? value : Infinity
  }
  return [...prs]
    .sort((a, b) => updated(a) - updated(b) || a.number - b.number)
    .map((pr) => {
      const age = now - updated(pr)
      const reason = pr.reason || (pr.merge === "DIRTY" ? "충돌" : pr.failed?.length ? "검사 실패 · " + pr.failed.join(", ") : pr.review === "CHANGES_REQUESTED" ? "수정 요청" : "")
      const text = ["막힌 PR #" + pr.number + " " + pr.title, reason, age >= 0 ? "마지막 변경 " + Math.floor(age / 86400000) + "일 전" : ""].filter(Boolean).join(" · ")
      const url =
        repo && /^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repo) && Number.isSafeInteger(pr.number) && pr.number > 0 && pr.url?.toLowerCase() === ("https://" + repo + "/pull/" + pr.number).toLowerCase()
          ? pr.url
          : undefined
      return { text, url }
    })
}

export { syncSummary } from "./sync-summary.ts"
export { lookupSummary, failedCheck, pullCounts as lookupCounts, visiblePullCounts, type LookupGap } from "./lookup-summary.ts"
export { pullFailure, lookupWindow, type LookupRow, type Section } from "./lookup-summary.ts"
