import { unmappedWorkers } from "../../../../../modules/work-board/workers.ts"
import { realpathSync } from "node:fs"
import { join, sep } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { activityPrRows } from "../../../../../modules/work-board/pulls.ts"
import { byPriority, sortBoardItems } from "../../../../../modules/work-board/priority.ts"
import { itemProgress, prRowsAfter, parseStep, stepRows, waitReasons } from "../../../../../modules/work-board/wait-reasons.ts"
import { manualDecisions, userSteps } from "../../../../../modules/work-board/attention.ts"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { boardActivity, independentActivity } from "../../../../../modules/work-board/activity.ts"
import { rowViews, liveRowText, prRowsOf } from "../../../../../modules/work-board/pr-rows.ts"
import { readBoard } from "../../../../../modules/work-board/store.ts"
import { boardOwner, boardPath, approvalRoot } from "../../lib/board/board-file.ts"
import { itemSteps } from "../../lib/board/board.ts"
import { approvalsFile, readApprovals } from "../../lib/board/approvals.ts"
import { plainFile, savedText } from "../../lib/fs.ts"
import { parseQuestionsClosed } from "../../lib/coordinator/questions-closed.schema.ts"
import { parseDismissed } from "../../lib/coordinator/questions-dismissed.schema.ts"
import { dismissedFile } from "../../lib/coordinator/questions.ts"
import { readBoardClouds } from "../../lib/board-queries/board-cloud-sessions.ts"
import { cloudFile } from "../../lib/cloud/records.ts"
import { loadConfig } from "../../lib/config.ts"
import { git, mainCheckout } from "../../lib/git.ts"
import { pathOf } from "../../lib/paths.ts"
import { withRunCwd, withRunDeadline } from "../../lib/proc.ts"
import { readGateActivity } from "../../lib/queue/gate-activity.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { WORK_FOLDER_NAMES } from "../../lib/work-folder.ts"
import { activity, display, failed, liveView, rows, type Target } from "./live.ts"
import { checked, Denied, latestPlan } from "./plan.ts"
import { linked, pulls } from "./prs.ts"

export type Part = "board" | "live" | "approvals" | "prs" | "cloud" | "plan"

function result<T>(data: T, partial = false) {
  return partial ? { state: "partial" as const, data, message: "일부 자료를 확인하지 못했습니다." } : { state: "ok" as const, data }
}

function folders(root: string) {
  for (const name of WORK_FOLDER_NAMES) checked(root, join(root, name), true)
}

export function board(root: string) {
  checked(root, pathOf("config", root))
  const configured = loadConfig(root).finish?.board
  const file = boardPath(root)
  const local = file.startsWith(root + sep)
  if (!configured && !local) throw new Denied()
  const owner = local ? root : boardOwner(file)
  if (!owner || realpathSync(owner) !== owner) throw new Denied()
  if (!checked(owner, file)) {
    if (configured) throw new Denied()
    return { items: [], partial: false, owner }
  }
  let partial = false
  const items = readBoard(file).items.filter((item) => {
    const repo = item["feature-repo"]
    if (!repo && owner !== root) partial = true
    return (repo ?? owner) === root
  })
  if (items.some((item) => !item.id || typeof item.id !== "string" || !["doing", "wait", "done", "decide"].includes(String(item.status)))) throw new Error()
  return { items, partial, owner }
}

export function approvalEntries(root: string, owner: string) {
  const home = approvalRoot(root)
  if (home !== owner && home !== root) throw new Denied()
  folders(home)
  approvalsFile(root).read((file) => checked(home, file))
  return readApprovals(root).entries
}

export function approvals(target: Target, source: ReturnType<typeof board>, cards = approvalEntries(target.root, source.owner), currentOnly = false, visible?: Map<object, (typeof cards)[number]>) {
  const { items } = source
  let partial = source.partial
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const coveredSteps = new Map<string, Set<number | null>>()
  const open: { item: string; title: string }[] = []
  const data = cards.flatMap((card) => {
    if (card.state !== "open") return []
    const item = card.item ? itemsById.get(card.item) : undefined
    if (!target.runs.includes(card.run) || (card.item && !item)) {
      partial = true
      return []
    }
    if (item) {
      const steps = coveredSteps.get(item.id) ?? new Set()
      steps.add(card.step)
      coveredSteps.set(item.id, steps)
      open.push({ item: item.id, title: card.title })
    }
    const show = display(target, [card.terminal ?? ""])
    const kind = card.id.startsWith("decision-") ? "decision" : "approval"
    const row = { kind, title: show(card.title), body: [card.real?.target, card.real?.change, card.real?.rollback, card.command, card.then, card.note].filter(Boolean).map(show).join("\n") }
    visible?.set(row, card)
    return [row]
  })
  const show = display(target)
  for (const { item, texts } of manualDecisions(items, open)) {
    for (const line of texts) {
      const text = show(line)
      const title = show(item.title) || text
      data.push({ kind: "decision", title, body: text === title ? "" : text })
    }
  }
  const active = items.filter((item) => item.status === "doing" || item.status === "wait")
  if (currentOnly) active.sort(byPriority)
  for (const item of active) {
    const steps = currentOnly
      ? stepRows(item).flatMap((row) => {
          const step = row.state === "now" ? parseStep(row.text) : null
          return step ? [{ ...step, text: row.text }] : []
        })
      : itemSteps(item)
    for (const action of userSteps(steps, coveredSteps.get(item.id))) {
      data.push({ kind: currentOnly && action.kind === "decision" ? "direct" : action.kind, title: show(item.title) || show(item.id), body: show(action.body) })
    }
  }
  return result(data, partial)
}

export function clouds(root: string) {
  checked(root, join(pathOf("queue", root), "launch-wait.json"))
  cloudFile(root).read((file) => checked(root, file))
  const view = readBoardClouds(root, (file) => checked(root, file))
  if (view.error) failed(view.error)
  return view
}

function activityLabel(value: { working: boolean; answering: boolean } | undefined) {
  return value?.working ? ("working" as const) : value?.answering ? ("answering" as const) : undefined
}

export async function boardView(
  target: Target,
  source: ReturnType<typeof board>,
  panel?: { loose?: { name: string; working: boolean; answering: boolean }[]; activePrs: number[]; live: Awaited<ReturnType<typeof activity>>; cloud: ReturnType<typeof clouds>; now: number },
) {
  const { root } = target
  const { items, owner } = source
  let partial = source.partial
  const running = new Set<string | null>()
  try {
    const view = panel?.cloud ?? clouds(root)
    partial ||= !!view.error
    for (const session of view.sessions) running.add(session.item)
  } catch (error) {
    failed(error)
    partial = true
  }
  let open: ReturnType<typeof approvalEntries> | null = null
  try {
    if (!panel && target.runs.length) open = approvalEntries(root, owner).filter((card) => card.state === "open" && (!card.item || items.some((item) => item.id === card.item)))
  } catch (error) {
    failed(error)
    partial = true
  }
  const live =
    panel?.live ??
    (await activity(target, { openApprovals: open }).catch((error) => {
      failed(error)
      return { active: [], answering: new Set<string>(), partial: true, show: display(target) }
    }))
  const { active, answering, show } = live
  let gateWaits: Set<string> | null = null
  if (active.some((worker) => worker.host === "local" && worker.activity === "working")) {
    try {
      gateWaits = new Set(readGateActivity(root, undefined, (file, directory) => checked(root, file, directory)))
    } catch (error) {
      failed(error)
      partial = true
    }
  }
  const input = { workers: active, answering, gateWaits, terminals: [], now: panel?.now ?? Date.now() }
  if (panel?.loose && !source.partial) {
    const loose = unmappedWorkers(items, active)
    const activity = independentActivity(loose, input)
    for (const [index, worker] of loose.entries()) {
      const state = activity[index]
      panel.loose.push({ name: show(worker.worktree) || "담당자", working: !!state?.working, answering: !!state?.answering })
    }
  }
  return result(
    sortBoardItems(
      items.map((item) => {
        const prs = linked(item, root)
        const workers = rows(item, active)
        const steps = stepRows(item).filter((row) => row.step)
        const prRows: { id: string; open: boolean; prs: number[] }[] = activityPrRows(item, root)
        const current = workers.filter((row) => !row.endedAt && !(item.status === "done" && row.legacy))
        const view = boardActivity(
          current,
          steps.map((row) => ({ ...row, number: parseStep(row.text)?.number })),
          input,
          !panel || item.status === "done" ? undefined : { item, activePrs: panel.activePrs.filter((n) => prs.includes(n)) },
          panel && item.status === "done" ? [] : prRows,
        )
        const uniquePrRows = new Set(
          prRowsOf(item)
            .filter((row) => row.prs.filter((pr) => !pr.merged).length === 1)
            .map((row) => row.id),
        )
        const prActivity = prRows.flatMap((row) => {
          if (!row.open || row.prs.length !== 1 || !uniquePrRows.has(row.id)) return []
          const [number] = row.prs
          const activity = activityLabel(view.rows.get(row.id))
          return activity && prs.includes(number) && prRows.filter((other) => other.open && other.prs.includes(number)).length === 1 ? [{ number, activity }] : []
        })
        const lines = steps.map((row, index) => ({
          text: show(row.text),
          state: row.state,
          activity: activityLabel(view.steps.get(index)),
          ...(panel && view.steps.get(index)?.answering ? { answering: true } : {}),
        }))
        if (panel) {
          const planned = rowViews(item).map((line) => {
            if (line.kind === "merged-group") return { text: show(line.text), state: "done", activity: undefined }
            const row = line.row
            const activeRow = view.rows.get(row.id)
            return {
              text: show(liveRowText(row, activeRow)),
              state: row.status === "머지됨" ? "done" : row.status === "차례 전" ? "todo" : "now",
              activity: activityLabel(activeRow),
              ...(activeRow?.answering ? { answering: true } : {}),
            }
          })
          lines.splice(prRowsAfter(steps) + 1, 0, ...planned)
        }
        return {
          id: show(item.id),
          title: show(item.title) || show(item.id),
          status: running.has(item.id) ? "doing" : show(item.status),
          priority: typeof item.priority === "number" ? item.priority : undefined,
          progress: panel ? (itemProgress(item) ?? "") : show(item.progress),
          working: view.active || undefined,
          steps: lines,
          workers: workers.map((row) => ({
            name: show(row.worktree),
            role: show(row.role),
            status: show(row.status),
            pr: row.pr && prs.includes(Number(row.pr)) ? Number(row.pr) : undefined,
            at: show(row.at),
            endedAt: show(row.endedAt) || undefined,
            activity: activityLabel(view.workers.get(row)),
          })),
          prs,
          prActivity,
          wait: panel
            ? stepRows(item)
                .filter((row) => !row.step)
                .map((row) => show(row.text))
            : item.status === "wait"
              ? waitReasons(item).map(show)
              : [],
        }
      }),
    ),
    partial || live.partial,
  )
}

export async function decisions(
  target: Target,
  source: ReturnType<typeof board>,
  panel?: { live: Awaited<ReturnType<typeof activity>>; cards: ReturnType<typeof approvalEntries>; now: number; visible?: Parameters<typeof liveView>[4] },
) {
  const { root } = target
  const { items, partial } = source
  const live = panel?.live ?? (await activity(target, { questions: true }))
  const file = stateFile(root, "questions-closed.json")
  const closed = file.read((path) => {
    checked(root, path)
    return parseQuestionsClosed(JSON.parse(savedText(plainFile(path)) ?? "{}"))
  })
  const dismissed = parseDismissed(JSON.parse(savedText(plainFile(dismissedFile())) ?? "{}"))
  const cards = panel?.cards ?? approvalEntries(root, source.owner)
  const data = liveView(
    items,
    live,
    (q) => Object.hasOwn(dismissed, q.id) || Object.hasOwn(closed[q.run] ?? {}, q.id) || cards.some((card) => card.run === q.run && card.id === "decision-" + q.id),
    panel?.now ?? Date.now(),
    panel?.visible,
  )
  if (live.limited && !partial && !live.partial) return { state: "partial" as const, data, message: "최근 질문을 기준으로 표시해요. 오래된 질문은 빠질 수 있어요." }
  return result(data, partial || live.partial)
}

async function query(target: Target, part: Part) {
  const { root } = target
  if (realpathSync(root) !== root || mainCheckout(root) !== root) throw new Denied()
  folders(root)
  if (part === "plan") return { ...result(null), plan: latestPlan(root) }
  if (part === "cloud") {
    const view = clouds(root)
    const show = display(target)
    const data = [
      ...view.sessions.map((row) => ({ name: show(row.title), status: show(row.state) })),
      ...view.waits.map((row) => ({ name: show(row.title), status: "대기", detail: show(row.reason) })),
    ]
    if (view.error && !data.length) throw new Error()
    return result(data, !!view.error)
  }
  const source = board(root)
  const { items, partial } = source
  if (part === "approvals") return approvals(target, source)
  if (part === "prs") {
    const prs = pulls(target, items)
    return result(prs.data, partial || prs.partial)
  }
  if (part === "live") {
    return decisions(target, source)
  }
  return boardView(target, source)
}

export async function collect(target: Target, part: Part) {
  try {
    return await withRunCwd(target.root, () =>
      withRunDeadline(performance.now() + 22000, () =>
        withGitExec(
          (args, opts) => git(opts.cwd ?? target.root, args),
          () => query(target, part),
        ),
      ),
    )
  } catch (error) {
    try {
      failed(error)
    } catch {
      return { state: "denied" as const, data: null, message: "이 자료에 접근할 수 없습니다." }
    }
    return { state: "error" as const, data: null, message: "자료를 읽지 못했습니다." }
  }
}

if (parentPort && workerData?.boardQuery) parentPort.postMessage(await collect(workerData.target, workerData.part))
