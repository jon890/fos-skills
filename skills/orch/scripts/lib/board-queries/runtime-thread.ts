import { detachedInquiries, inquiryKey, type Inquiries } from "../../../../../modules/work-board/view/inquiry.ts"
import { unmappedWorkers, workerRowsFor } from "../../../../../modules/work-board/workers.ts"
import { waitCauses, waitCauseGroups } from "../../../../../modules/work-board/wait-reasons.ts"
import { rowViews } from "../../../../../modules/work-board/pr-rows.ts"
import { inquiryList, submitInquiry, scheduledWork } from "./runtime-inquiry.ts"
import { cloudCounts } from "../../../../../modules/work-board/view/sections.ts"
import { checkSummary, mergeLine, verificationOf, CLOUD_STATES, PROBLEMS, stuckProblems } from "../../../../../modules/work-board/pulls.ts"
import { createHash } from "node:crypto"
import { pullFailure, failedCheck, syncSummary, cardData, sharedWaits, blockedPulls } from "../../../../../modules/work-board/view/index.ts"
import { isStuckPull, pullDetails } from "../../../../../modules/work-board/view/pull-visibility.ts"
import { commandText } from "../board/approvals.ts"
import { approvalRefusal, belongsToRepo, pressDelivery, runtimeApprovals, unsafeDetails } from "./approval/runtime.ts"
import { readPreview } from "./preview/read.ts"
import type { Decision } from "../../../../../modules/work-board/panel.ts"
import { parentPort, workerData } from "node:worker_threads"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { blockedWork } from "../../../../../modules/work-board/attention.ts"
import { openPrStatus, prGroup, sortPullRequests } from "../../../../../modules/work-board/pulls.ts"
import type { BoardView, Line, Results } from "../../../../../modules/work-board/panel.ts"
import { board, approvalEntries, approvals, boardView, clouds, decisions } from "../../dashboard/board-data/source.ts"
import { activity as readActivity, failed, display, type Target } from "../../dashboard/board-data/live.ts"
import { Denied } from "../../dashboard/board-data/plan.ts"
import { outside, withOutside } from "../github/outside.ts"
import { pulls } from "../../dashboard/board-data/prs.ts"
import { git, mainCheckout } from "../git.ts"
import { withRunCwd, withRunDeadline, withRun, runProcess, type Runner } from "../proc.ts"
import { replyHistory } from "../coordinator/panel-replies.ts"
import { readBoardMergeQueue } from "./board-merge-queue.ts"
import { readBoardVerifications } from "./board-verifications.ts"
import { runtimeSource } from "./runtime-source.ts"
import { existsSync } from "node:fs"
import { refresh } from "../../board/board-refresh.ts"
import { boardPath } from "../board/board-file.ts"
import { refreshStore } from "../board/refresh-state.ts"
import { readRefreshRound } from "../board/refresh-round.ts"
import { runtimeRepos, type RuntimeTarget } from "./runtime-repos.ts"
import { questions, runtimeReplies } from "./runtime-reply.ts"
import type { Action, Outcome } from "../../../../../modules/work-board/panel.ts"
import { runtimeRequests, retryPanel, requestHistory } from "./runtime-request.ts"

function fingerprint(source: ReturnType<typeof board>) {
  return createHash("sha256").update(JSON.stringify(source)).digest("hex")
}

export function savedView(target: Target): BoardView {
  const source = board(target.root)
  const show = display(target)
  return {
    cards: source.items.map((item) => cardData(item, show)),
    fingerprint: fingerprint(source),
    causes: sharedWaits(source.items, target.root).map(show),
    attention: [],
    history: [],
    sources: { 작업: source.partial ? "일부 작업의 소속을 확인하지 못했습니다." : null },
  }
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

export function roundView(target: Target, file: string, base?: string): Results["sync"] {
  if (!existsSync(file)) return
  const round = readRefreshRound(refreshStore(file, target.root, base))
  if (!round) return
  const { running, failed, lines, details } = syncSummary(round)
  return { startedAt: round.start, running, failed, line: { label: "동기화", tone: running ? "accent" : failed ? "danger" : "success", title: lines.join("\n"), detail: details.join("\n") } }
}

function results(target: Target): Results {
  const { sources, read } = readings()
  const show = display(target)
  const states = { sent: "전송", accepted: "접수", done: "완료", rejected: "거절", failed: "실패", held: "보류" }
  const requests = read("요청", () => requestHistory(target.root)) ?? []
  const lines: Line[] = requests.map((row) => ({
    item: show(row.item),
    pendingDelivery: row.state === "sent" && row.delivery !== "delivered",
    ...(row.delivery === "ready" && row.state === "sent" ? { retry: row.id } : {}),
    label: row.state === "sent" && row.delivery !== "delivered" ? (row.delivery === "ready" ? "전달 대기" : "전달 확인 중") : states[row.state],
    tone: row.state === "failed" ? "danger" : "neutral",
    title: row.request + " · " + show(row.title),
    detail: [show(row.reason), show(row.result?.summary), row.delivery === "ready" ? "메인에 전달하지 못했습니다." : ""].filter(Boolean).join("\n"),
  }))
  const decisions =
    read("승인 결과", () => {
      const source = board(target.root)
      const items = new Set(source.items.map((item) => item.id))
      return approvalEntries(target.root, source.owner).filter((entry) => target.runs.includes(entry.run) && (!entry.item || items.has(entry.item)) && belongsToRepo(target.root, entry))
    }) ?? []
  const statesByCard = { approved: "승인 기록", used: "승인 사용", revise: "수정 요청", declined: "보내지 않음", replaced: "새 시안으로 교체", cancelled: "취소" }
  const recent = decisions.filter((entry) => entry.press).sort((a, b) => Date.parse(b.press!.at) - Date.parse(a.press!.at))[0]
  for (const entry of decisions) {
    if (entry.state === "open") continue
    const delivery = entry === recent ? pressDelivery(entry) : null
    lines.push({
      pendingDelivery: delivery === "pending",
      label: statesByCard[entry.state],
      title: show(entry.title) + " · v" + entry.version,
      detail: [show(entry.note), delivery === "confirmed" ? "전달 확인" : delivery === "pending" ? "전달 확인 중" : ""].filter(Boolean).join("\n"),
      tone: "neutral",
    })
  }
  const replies = read("답변", () => replyHistory(target.root)) ?? []
  for (const row of replies)
    lines.push({
      pendingDelivery: row.state !== "delivered",
      label: "답변",
      tone: row.state === "failed" ? "danger" : "neutral",
      title: { checking: "전달 확인 중", delivered: "전달 완료", failed: "전달 실패" }[row.state],
      detail: show(row.reason),
    })
  const sync = read("동기화", () => roundView(target, boardPath(target.root))) ?? undefined
  return { history: lines, sources, sync, requests: requests.map((row) => row.id), replies }
}

type PanelTarget = Target & { selection?: string; owner?: string; workspaceId?: string | null }

export async function panelView(target: PanelTarget, now = Date.now(), provided?: ReturnType<typeof readBoardMergeQueue>): Promise<BoardView> {
  const { root } = target
  const { sources, read } = readings()
  const source = read("작업", () => board(root)) ?? { items: [], owner: target.owner ?? root, partial: false }
  const queue: ReturnType<typeof readBoardMergeQueue> = read("머지", () => provided ?? readBoardMergeQueue(root)) ?? { enabled: false, running: false, prs: {}, error: null }
  const attention: Line[] = []
  const history: Line[] = []
  if (queue.error) {
    failed(queue.error)
    sources.머지 = "차례를 확인하지 못했습니다."
  }
  const stored = read("승인", () => approvalEntries(root, source.owner))
  const entries =
    stored?.filter((entry) => {
      if (entry.state !== "open") return true
      // 직접 실행은 시안이 없다. board가 선택한 저장소로 좁힌 항목과 원래 메인을 모두 확인한다.
      if (entry.kind === "command") return !!entry.item && source.items.some((item) => item.id === entry.item) && target.runs.includes(entry.run)
      return belongsToRepo(root, entry)
    }) ?? null
  if (entries && stored && entries.length !== stored.length) sources.승인 = "시안이나 직접 실행 명령의 소속을 확인하지 못한 카드는 표시하지 않습니다."
  const byRow = new Map<object, ReturnType<typeof approvalEntries>[number]>()
  const cards = read("사용자 단계", () => approvals(target, source, entries ?? [], true, byRow))
  if (!sources.승인 && cards?.state === "partial") sources.승인 = "일부 승인 대상을 확인하지 못했습니다."
  function addCard(row: { kind: string; title: string; body: string }) {
    const label = row.kind === "direct" ? "직접 할 일" : row.kind === "approval" ? "승인 필요" : row.kind === "blocker" ? "막힘" : "결정 필요"
    attention.push({ label, title: row.title, detail: row.body, tone: label === "직접 할 일" || label === "승인 필요" ? "warning" : "danger" })
  }
  // 제목이 같거나 표시 순서가 달라도 원래 승인 카드에만 버튼을 붙인다.
  cards?.data.forEach((row) => {
    addCard(row)
    const entry = byRow.get(row)
    if (!entry) return
    const line = attention[attention.length - 1]
    const unsafe = unsafeDetails(entry)
    if (entry.kind === "command") {
      line.label = "직접 할 일"
      line.detail = unsafe ? "표시할 수 없는 문자가 있습니다." : (entry.command ?? undefined)
      return
    }
    const command = entry.thenRun ? "실행할 명령: " + commandText(entry.thenRun) : null
    line.title = unsafe ? "대상 확인 필요" : entry.title
    line.detail = unsafe
      ? "표시할 수 없는 문자가 있습니다."
      : [entry.then, command && !entry.then?.includes(command) ? command : null, entry.command, ...entry.links.map((link) => "게시 대상 · " + link)].filter(Boolean).join("\n")
    const preview = readPreview(root, entry.id, entry.version)
    line.approval = {
      id: entry.id,
      version: entry.version,
      post: entry.kind === "post",
      real: unsafe ? undefined : (entry.real ?? undefined),
      preview,
      refusal: approvalRefusal(root, entry, preview) ?? undefined,
    }
  })
  if (entries?.some((entry) => entry.state === "open" && !target.runs.includes(entry.run))) sources.승인 = "처음 요청한 메인을 확인하지 못한 카드는 승인할 수 없습니다."
  const openApprovals = entries?.filter((card) => card.state === "open" && (!card.item || source.items.some((item) => item.id === card.item))) ?? null
  const observed = await readActivity(target, { openApprovals, includeQuestions: true }).catch((error) => {
    failed(error)
    return { gaps: [{ run: "", cause: "workers" as const }], active: [], answering: new Set<string>(), pending: [], partial: true, limited: false, show: display(target) }
  })
  const gaps = observed.gaps.map(({ run, cause, ...gap }) => ({ ...gap, run: String(target.runs.indexOf(run)), cause }))
  if (target.runs.length && entries) {
    try {
      const visible: Awaited<ReturnType<typeof readActivity>>["pending"] = []
      const live = await decisions(target, source, { live: observed, cards: entries, now, visible: (q) => visible.push(q) })
      sources.질문 = live.state === "partial" ? live.message : null
      const byRun = new Map<string, ReturnType<typeof questions>>()
      live.data.questions.forEach((row, index) => {
        addCard(row)
        const q = visible[index]
        // 일부 질문이 누락돼도 보이는 질문의 원문과 반장은 개별적으로 대조한다.
        if (!q) return
        attention[attention.length - 1].decisionId = createHash("sha256")
          .update(JSON.stringify([q.run, q.id]))
          .digest("hex")
        if (!byRun.has(q.run)) byRun.set(q.run, read("답변 대상", () => questions(root, q.run)) ?? [])
        const match = byRun.get(q.run)?.find((r) => r.card.id === q.id && r.text === q.text)
        if (match) attention[attention.length - 1].card = match.card
      })
    } catch (error) {
      failed(error)
      gaps.push({ run: "", cause: "questions" })
      sources.질문 = "활동 조회 누락"
      observed.active = []
    }
  }
  const cloud = read("클라우드", () => clouds(root)) ?? { sessions: [], waits: [], error: null }
  if (cloud.error) sources.클라우드 = "일부 실행 기록을 확인하지 못했습니다."
  const activePrs = sources.머지 ? [] : (queue.activePrs ?? [])
  const loose: NonNullable<BoardView["loose"]> = []
  const view = await boardView(target, source, { loose, activePrs, live: observed, cloud, now }).catch((error) => {
    failed(error)
    sources.작업 = "작업 형식을 확인하세요."
    return null
  })
  if (!sources.작업 && view?.state === "partial") sources.작업 = view.message
  // 작업과 질문의 접근 제한 표시는 유지하고 화면에서는 같은 누락을 한 번만 설명한다.
  if (source.partial) gaps.push({ run: "", cause: "ownership" })
  if (view?.state === "partial" && (source.partial || observed.partial || cloud.error)) sources.작업 = "활동 조회 누락"
  if (gaps.length && (source.partial || observed.partial || observed.limited) && sources.질문) sources.질문 = "활동 조회 누락"
  const show = display(target)
  const liveById = new Map(view?.data.map((item) => [item.id, item]))
  const projected = source.items.map((item) => {
    const live = liveById.get(show(item.id))
    return cardData(live?.status === "doing" ? { ...item, status: "doing" } : item, show, live)
  })
  const listed: NonNullable<BoardView["pulls"]> = []
  let repository: string | null = null
  let open: ReturnType<typeof pulls>["open"] = []
  let states = new Map()
  // 조회 계층은 열람할 수 없는 자료를 모두 차단한다. 실패 본문은 버리고 확인된 조치만 보관한다.
  let failure = pullFailure("")
  const github = outside()
  try {
    const result = withOutside(
      {
        refreshPage(...args) {
          const reply = github.refreshPage(...args)
          if (reply.code) failure = pullFailure(reply.stderr)
          return reply
        },
      },
      () => pulls(target, source.items),
    )
    const { data, partial } = result

    if (partial) gaps.push({ run: "", cause: "pulls" })
    sources.PR = partial ? "일부 PR을 확인하지 못했습니다." : null
    const status = { ...queue, verifications: readBoardVerifications(root, result.open) }
    states = new Map(result.open.map((pr) => [pr.number, openPrStatus(pr, status, cloud)]))
    open = result.open
    repository = result.repo
    const byNumber = new Map(open.map((pr) => [pr.number, pr]))
    const ranked = data.map((row) => ({ ...row, verdict: row.ci === "일부 검사 누락" ? undefined : states.get(row.number) }))
    for (const row of sortPullRequests(ranked, (r) => r.verdict ?? { rank: r.state === "OPEN" ? 1 : 5 })) {
      const verdict = row.verdict
      const color = verdict?.color
      const line: Line = {
        url: row.url,
        label: verdict?.label ?? row.merge,
        tone: color === "red" ? "danger" : color === "green" || row.state === "MERGED" ? "success" : color === "cyan" ? "accent" : "warning",
        title: "#" + row.number + " " + row.title,
        detail: [row.ci, row.review].join(" · "),
      }
      const pr = byNumber.get(row.number)
      if (!pr) {
        history.push(line)
        continue
      }
      const merge = mergeLine(status, row.number)
      const verification = verificationOf(pr, status)
      const displayStatus = verdict ?? { rank: 1, color: "yellow", label: "확인 필요" }
      const detail = [
        pr.draft ? "초안" : "Ready",
        checkSummary(pr),
        ...pr.failed.map(show),
        row.ci,
        row.review,
        verification === "wait" ? "검증 대기" : verification ? "검증 확인 안 됨" : "독립 검증 확인",
        merge && merge.text !== line.label && merge.text !== "머지 가능" ? show(merge.text) : "",
      ]
        .filter(Boolean)
        .join(" · ")
      listed.push({
        ...line,
        number: row.number,
        author: show(pr.author),
        failedCheck: failedCheck(pr, cloud),
        pending: pr.pending,
        status: { rank: displayStatus.rank, label: show(displayStatus.label), color: displayStatus.color, fix: displayStatus.fix, stopped: displayStatus.stopped },
        detail,
      })
    }
  } catch {
    gaps.push(failure)
    sources.PR = "PR을 읽지 못했습니다."
  }
  for (const [i, item] of source.items.entries()) projected[i].parts.push(...pullDetails(item, open, root, repository))
  const blocked = blockedWork(open, cloud, (pr) => prGroup(pr, states.get(pr.number)), now)
  const stuck = open.filter((pr) => isStuckPull(pr, states.get(pr.number), cloud, now))
  for (const row of blockedPulls(
    stuck.map((pr) => ({ ...pr, title: show(pr.title), reason: show(states.get(pr.number)?.label) })),
    repository,
    now,
  ))
    attention.push({ label: "막힘", title: row.text, url: row.url, blocked: true, tone: "danger" })
  if (blocked.lines[1]) attention.push({ label: "막힘", title: blocked.lines[1], tone: "danger" })
  const cloudRows: Line[] = cloud.sessions.map((row) => {
    const problems = stuckProblems(row, open).map((kind) => PROBLEMS[kind])
    const current = row.pr ? states.get(row.pr) : undefined
    const url = row.url && /^https:\/\/[\w.-]+\/[\w./-]+$/.test(row.url) ? row.url : undefined
    return {
      label: CLOUD_STATES[row.state] || "되돌리는 중",
      title: show(row.title) || "클라우드 작업",
      url,
      tone: problems.length ? "danger" : "accent",
      item: show(row.item),
      detail: [show(row.item), localTime(row.startedAt), row.pr ? "PR #" + row.pr : "", show(current?.label), ...problems, !url ? "세션 주소 미확인" : ""].filter(Boolean).join(" · "),
    }
  })
  for (const row of cloud.waits) cloudRows.push({ label: "시작 대기", title: show(row.title), detail: show(row.reason), tone: "warning" })
  for (const card of projected) {
    const sessions = cloudRows.filter((r) => r.item && r.item === card.id)
    if (sessions.length && !card.summary) card.summary = "☁ 클라우드 " + sessions.length + "개"
    for (const r of sessions) card.parts.push({ group: "cloud", kind: "meta", depth: 1, text: [r.title, r.detail].join(" · "), url: r.url })
  }
  const schedules = target.workspaceId ? (read("예약", () => scheduledWork(target, now)) ?? undefined) : undefined
  // 패널에는 서버 내부 경로와 배정 번호를 넘기지 않는다.
  const inquiries: Inquiries = {}
  if (target.selection) {
    const rows = inquiryList({ root, selection: target.selection, workspaceId: target.workspaceId }, runtimeSource, {
      source,
      active: observed.active,
      cloud,
      schedules,
      prs: repository ? { open, repo: repository } : null,
      stuck: new Set(stuck.map((p) => p.number)),
    })
    function expose(key: string, alias = key) {
      if (rows[key]) inquiries[alias] = rows[key]
      return alias
    }
    for (const key of detachedInquiries(rows)) expose(key)
    const independent = unmappedWorkers(source.items, observed.active)
    independent.forEach((w, i) => expose(inquiryKey("loose", w.id), inquiryKey("loose", i)))
    for (const [index, item] of source.items.entries()) {
      const id = projected[index].id
      expose(inquiryKey("item", item.id, item.createdAt, item.title), inquiryKey("item", id))
      workerRowsFor(item, observed.active).forEach((w, i) => expose(w.dispatch ? inquiryKey("worker", w.dispatch) : inquiryKey("loose", w.live?.id), inquiryKey("worker", id, i)))
      const planned = rowViews(item)
      for (const part of projected[index].parts) {
        if (part.prIndex === undefined || part.ended) continue
        const entry = planned[part.prIndex]
        if (entry?.kind !== "row") continue
        const row = entry.row
        part.inquiries = row.prs.flatMap((pr, j) => (pr.merged ? [] : [expose(inquiryKey("linked", item.id, row.id, pr.number, pr.repo || root), inquiryKey("linked", id, part.prIndex, j))]))
      }
    }
    waitCauseGroups(waitCauses(source.items), root).forEach(({ cause }, i) => expose(inquiryKey("wait", cause.repo || root, cause.pr, cause.text), inquiryKey("wait", i)))
    for (const pr of listed) {
      expose(inquiryKey("pr", pr.url))
      expose(inquiryKey("warning", pr.url))
    }
    cloudRows.forEach((line, i) => {
      const session = cloud.sessions[i]
      line.inquiry = expose(session ? inquiryKey("session", session.id) : inquiryKey("queued", cloud.waits[i - cloud.sessions.length].id), inquiryKey("cloud", i))
    })
    for (const row of schedules ?? []) expose(inquiryKey("schedule", row.id))
  }
  return {
    ...(target.selection ? { inquiries } : {}),
    gaps,
    schedules,
    loose,
    pulls: listed,
    cloud: { counts: cloudCounts(cloud, blocked.lookClouds.length), rows: cloudRows },
    attention,
    history,
    sources,
    cards: projected,
    fingerprint: fingerprint(source),
    causes: sharedWaits(source.items, target.root).map(show),
  }
}

class BoardChanged extends Error {}

export async function panelResponse(target: Target, part: "results" | "board" | "saved") {
  try {
    return { ok: true, data: await collectPanel(target, part) } as const
  } catch (error) {
    return { ok: false, kind: error instanceof BoardChanged ? "changed" : error instanceof Denied ? "denied" : "unavailable" } as const
  }
}

export async function collectPanel(target: Target, part: "results" | "board" | "saved") {
  const { root } = target
  return withRunCwd(root, () =>
    withRunDeadline(performance.now() + 22000, () =>
      withGitExec(
        (args, opts) => git(opts.cwd ?? root, args),
        async () => {
          if (mainCheckout(root) !== root) throw new Denied()
          if (part === "saved") return savedView(target)
          if (part === "results") return results(target)
          const full = await panelView(target)
          if (full.fingerprint !== fingerprint(board(root))) throw new BoardChanged("조회 중 작업 변경")
          return full
        },
      ),
    ),
  )
}

export async function executeAction(target: RuntimeTarget, action: Action, inspect = runtimeSource): Promise<Outcome> {
  const { root } = target
  const { key, version } = action.input
  const repos = runtimeRepos(async () => inspect(), root, { key, version, target })
  if (action.verb === "sync" || action.verb === "retry") {
    const checked = await repos.resolve({ key, version })
    if (!checked.ok) return checked.kind
    if (action.verb === "retry") return retryPanel(root, action.input.delivery, checked.target.runs[0]) ? "saved" : "changed"
    if (!existsSync(target.board)) return "missing"
    const round = await withRunDeadline(performance.now() + 30000, () => refresh(root, target.board, false, false, Date.now() + 30000))
    return round.sync ? "saved" : "unavailable"
  }
  if (action.verb === "reply") {
    const answer = await runtimeReplies(repos, inspect).send(action.input)
    if (!answer.ok) return answer.kind
    return answer.receipt.state === "failed" ? "failed" : "saved"
  }
  const requests = runtimeRequests(repos, undefined, inspect)
  let answer = await requests.send(action.input)
  if (action.verb === "open" && !answer.ok && answer.kind === "consent") answer = await requests.decide(action.input.id, true, action.agent)
  return answer.ok ? "saved" : answer.kind === "declined" ? "invalid" : answer.kind
}

// 패널에는 명령을 호출할 터미널이 없다. 질문과 전달 확인은 해당 실행의 수신함만 읽는다.
// 일반 답변도 요청 알림처럼 원래 실행에 명시적으로 보낸다.
export function panelRunner(run: Runner, reply = false): Runner {
  return (args, options) => {
    if (args[1] === "orchestration" && args[2] === "check" && args[3] === "--run" && args[4]) {
      const command = [args[0], "orchestration", "inbox", "--terminal", "run:" + args[4], "--limit", "100", ...(args.includes("--peek") ? ["--pending-questions"] : []), "--full", "--json"]
      return run(command, options)
    }
    if (reply && args[1] === "orchestration" && args[2] === "send" && args[3] === "--to" && args[4]?.startsWith("run:") && !args.includes("--from")) {
      return run([...args, "--from", args[4]], options)
    }
    return run(args, options)
  }
}

export async function executeDecision(target: RuntimeTarget, decision: Decision, at: number, first?: number, inspect = runtimeSource) {
  const { repo, id, version, action, note, click } = decision
  const repos = runtimeRepos(async () => inspect(), target.root, { ...repo, target })
  const api = runtimeApprovals(
    repos,
    (ref, input) => ref.key === repo.key && ref.version === repo.version && input.click === click,
    inspect,
    () => at,
    first,
  )
  const result = await api.press(repo, { id, version, action, note, click })
  return result.ok ? { ok: true } : { ok: false, reason: result.reason, confirm: "confirm" in result && result.confirm }
}

if (parentPort && workerData?.decision) {
  const { target, decision, at, first } = workerData
  try {
    parentPort.postMessage(
      await withRun(panelRunner(runProcess, true), () =>
        withRunCwd(target.root, () =>
          withGitExec(
            (args, opts) => git(opts.cwd ?? target.root, args),
            () => executeDecision(target, decision, at, first),
          ),
        ),
      ),
    )
  } catch {
    parentPort.postMessage({ ok: false, reason: "승인 결과를 다시 확인해 주세요" })
  }
}

if (parentPort && workerData?.action) {
  const { target, action } = workerData
  try {
    parentPort.postMessage(
      await withRun(panelRunner(runProcess, action.verb === "reply"), () =>
        withRunCwd(target.root, () =>
          withGitExec(
            (args, opts) => git(opts.cwd ?? target.root, args),
            () => executeAction(target, action),
          ),
        ),
      ),
    )
  } catch (error) {
    parentPort.postMessage(error instanceof Denied ? "denied" : "uncertain")
  }
}

if (parentPort && (!workerData || workerData.registration)) parentPort.postMessage(runtimeSource(undefined, workerData?.hint))
if (parentPort && workerData?.panel) {
  parentPort.postMessage(await withRun(panelRunner(runProcess), () => panelResponse(workerData.target, workerData.part)))
}

if (parentPort && workerData?.inquiry) {
  const { scope, inquiry } = workerData
  try {
    parentPort.postMessage(
      await withRun(panelRunner(runProcess), () =>
        withRunCwd(scope.root, () =>
          withGitExec(
            (args, opts) => git(opts.cwd ?? scope.root, args),
            () => submitInquiry(scope, inquiry),
          ),
        ),
      ),
    )
  } catch {
    parentPort.postMessage(false)
  }
}
