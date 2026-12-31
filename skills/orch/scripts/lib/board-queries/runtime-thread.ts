import { parentPort, workerData } from "node:worker_threads"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { blockedWork } from "../../../../../modules/work-board/attention.ts"
import { openPrStatus, prGroup, sortPullRequests } from "../../../../../modules/work-board/pulls.ts"
import type { BoardView, Line, Results } from "../../../../../modules/work-board/panel.ts"
import { board, approvalEntries, approvals, boardView, clouds, decisions } from "../../dashboard/board-data/source.ts"
import { activity as readActivity, failed, display, type Target } from "../../dashboard/board-data/live.ts"
import { Denied } from "../../dashboard/board-data/plan.ts"
import { pulls } from "../../dashboard/board-data/prs.ts"
import { git, mainCheckout } from "../git.ts"
import { withRunCwd, withRunDeadline } from "../proc.ts"
import { approvalRoot } from "../board/board-file.ts"
import { replyHistory } from "../coordinator/panel-replies.ts"
import { readBoardMergeQueue } from "./board-merge-queue.ts"
import { readBoardVerifications } from "./board-verifications.ts"
import { runtimeSource } from "./runtime-source.ts"
import { requestHistory } from "./runtime-request.ts"

const labels = {
  doing: ["진행 중", "warning"],
  decide: ["결정 필요", "danger"],
  wait: ["대기", "accent"],
  done: ["완료", "success"],
} as const

function activity(state?: string) {
  return state === "working" ? "작업 중" : state === "answering" ? "답 기다림" : ""
}

function role(value: string) {
  const names: Record<string, string> = { impl: "구현", review: "리뷰", verify: "검증", follow: "후속" }
  return names[value] ?? value
}

function localTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return ""
  return new Date(value).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", dateStyle: "short", timeStyle: "short" })
}

// 성공 시각은 조각 버전이 바뀌지 않도록 완성된 응답을 받은 창에서만 기록한다.
function readings() {
  const sources: Results["sources"] = {}
  function read<T>(name: string, load: () => T) {
    try {
      const value = load()
      sources[name] = null
      return value
    } catch (error) {
      failed(error)
      sources[name] = "기록을 읽지 못했습니다. 파일 형식을 확인하세요."
      return null
    }
  }
  return { sources, read }
}

function results(target: Target): Results {
  const { sources, read } = readings()
  const show = display(target)
  const states = { sent: "전송", accepted: "접수", done: "완료", rejected: "거절", failed: "실패", held: "보류" }
  const lines: Line[] = (read("요청", () => requestHistory(target.root)) ?? []).map((row) => ({
    label: states[row.state],
    tone: row.state === "failed" ? "danger" : "neutral",
    title: show(row.title),
    detail: show(row.reason),
  }))
  for (const row of read("답변", () => replyHistory(target.root, false)) ?? [])
    lines.push({
      label: "답변",
      tone: row.state === "failed" ? "danger" : "neutral",
      title: { checking: "전달 확인 중", delivered: "전달 완료", failed: "전달 실패" }[row.state],
      detail: show(row.reason),
    })
  return { history: lines, sources }
}

export async function panelView(target: Target, now = Date.now(), provided?: ReturnType<typeof readBoardMergeQueue>): Promise<BoardView> {
  const { root } = target
  const { sources, read } = readings()
  const source = read("작업", () => board(root)) ?? { items: [], owner: root, partial: false }
  const queue: ReturnType<typeof readBoardMergeQueue> = read("머지", () => provided ?? readBoardMergeQueue(root)) ?? { enabled: false, running: false, prs: {}, error: null }
  const attention: Line[] = []
  const history: Line[] = []
  if (queue.error) {
    failed(queue.error)
    sources.머지 = "차례를 확인하지 못했습니다."
  }
  const entries = read("승인", () => approvalEntries(root, sources.작업 ? approvalRoot(root) : source.owner))
  const cards = read("사용자 단계", () => approvals(target, source, entries ?? [], true))
  if (!sources.승인 && cards?.state === "partial") sources.승인 = "일부 승인 대상을 확인하지 못했습니다."
  function addCard(row: { kind: string; title: string; body: string }) {
    const label = row.kind === "direct" ? "직접 할 일" : row.kind === "approval" ? "승인 필요" : row.kind === "blocker" ? "막힘" : "결정 필요"
    attention.push({ label, title: row.title, detail: row.body, tone: label === "직접 할 일" || label === "승인 필요" ? "warning" : "danger" })
  }
  cards?.data.forEach(addCard)
  const openApprovals = entries?.filter((card) => card.state === "open" && (!card.item || source.items.some((item) => item.id === card.item))) ?? null
  const observed = await readActivity(target, { openApprovals, includeQuestions: true }).catch((error) => {
    failed(error)
    return { active: [], answering: new Set<string>(), pending: [], partial: true, limited: false, show: display(target) }
  })
  if (target.runs.length && entries) {
    try {
      const live = await decisions(target, source, { live: observed, cards: entries, now })
      sources.질문 = live.state === "partial" ? live.message : null
      live.data.questions.forEach(addCard)
    } catch (error) {
      failed(error)
      sources.질문 = "결정 질문을 확인하지 못했습니다."
      observed.active = []
    }
  }
  const cloud = read("클라우드", () => clouds(root)) ?? { sessions: [], waits: [], error: null }
  if (cloud.error) sources.클라우드 = "일부 실행 기록을 확인하지 못했습니다."
  const activePrs = sources.머지 ? [] : (queue.activePrs ?? [])
  const view = await boardView(target, source, { activePrs, live: observed, cloud, now }).catch((error) => {
    failed(error)
    sources.작업 = "작업 형식을 확인하세요."
    return null
  })
  if (!sources.작업 && view?.state === "partial") sources.작업 = view.message
  for (const item of view?.data ?? []) {
    const [label, tone] = labels[item.status as keyof typeof labels]
    const detail = [
      item.progress,
      ...item.wait,
      ...item.steps.map((s) => [s.state === "done" ? "✓" : s.state === "now" ? "▶" : "·", s.text, activity(s.activity)].filter(Boolean).join(" ")),
      ...item.workers.map((w) =>
        [role(w.role), w.name, w.status === "done" || w.endedAt ? "완료" : activity(w.activity) || "배정", w.pr ? "#" + w.pr : "", localTime(w.at), localTime(w.endedAt)].filter(Boolean).join(" · "),
      ),
      ...item.prs.map((n) => ["PR #" + n, activity(item.prActivity.find((row) => row.number === n)?.activity)].filter(Boolean).join(" · ")),
    ]
    history.push({ label, tone, title: item.title + (item.working ? " · 작업 중" : ""), detail: detail.filter(Boolean).join("\n") })
  }
  let open: ReturnType<typeof pulls>["open"] = []
  let states = new Map()
  try {
    const result = pulls(target, source.items)
    const { data, partial } = result

    sources.PR = partial ? "일부 PR을 확인하지 못했습니다." : null
    const status = { ...queue, verifications: readBoardVerifications(root, result.open) }
    states = new Map(result.open.map((pr) => [pr.number, openPrStatus(pr, status, cloud)]))
    open = result.open
    const ranked = data.map((row) => ({ ...row, verdict: row.ci === "일부 검사 누락" ? undefined : states.get(row.number) }))
    for (const row of sortPullRequests(ranked, (r) => r.verdict ?? { rank: r.state === "OPEN" ? 1 : 5 })) {
      const verdict = row.verdict
      const color = verdict?.color
      history.push({
        label: verdict?.label ?? row.merge,
        tone: color === "red" ? "danger" : color === "green" || row.state === "MERGED" ? "success" : color === "cyan" ? "accent" : "warning",
        title: "#" + row.number + " " + row.title,
        detail: [row.ci, row.review, activePrs.includes(row.number) ? "작업 중" : ""].filter(Boolean).join(" · "),
      })
    }
  } catch {
    sources.PR = "저장소와 조회 권한을 확인하세요."
  }
  const blocked = blockedWork(open, cloud, (pr) => prGroup(pr, states.get(pr.number)), now)
  for (const text of blocked.lines) if (text) attention.push({ label: "막힘", title: text, tone: "danger" })
  return { attention, history, sources }
}

export async function collectPanel(target: Target, part: "results" | "board") {
  const { root } = target
  return withRunCwd(root, () =>
    withRunDeadline(performance.now() + 22000, () =>
      withGitExec(
        (args, opts) => git(opts.cwd ?? root, args),
        async () => {
          if (mainCheckout(root) !== root) throw new Denied()
          return part === "results" ? results(target) : panelView(target)
        },
      ),
    ),
  )
}

if (parentPort && !workerData) parentPort.postMessage(runtimeSource())
if (parentPort && workerData?.panel) {
  try {
    parentPort.postMessage({ ok: true, data: await collectPanel(workerData.target, workerData.part) })
  } catch (error) {
    parentPort.postMessage({ ok: false, kind: error instanceof Denied ? "denied" : "unavailable" })
  }
}
