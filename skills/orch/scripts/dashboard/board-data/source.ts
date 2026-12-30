import { realpathSync } from "node:fs"
import { join, sep } from "node:path"
import { parentPort, workerData } from "node:worker_threads"
import { activityPrRows, parseStep, stepRows, waitReasons } from "../../../../../extensions/work-board/hooks/register.js"
import { withGitExec } from "../../../../../modules/kit/git-exec.ts"
import { boardActivity } from "../../../../../modules/work-board/activity.ts"
import { prRowsOf } from "../../../../../modules/work-board/pr-rows.ts"
import { readBoard } from "../../../../../modules/work-board/store.ts"
import { boardOwner, boardPath, approvalRoot } from "../../lib/board/board-file.ts"
import { approvalsFile, readApprovals } from "../../lib/board/approvals.ts"
import { readBoardClouds } from "../../lib/board-queries/board-cloud-sessions.ts"
import { cloudFile } from "../../lib/cloud/records.ts"
import { loadConfig } from "../../lib/config.ts"
import { git, mainCheckout } from "../../lib/git.ts"
import { pathOf } from "../../lib/paths.ts"
import { withRunCwd, withRunDeadline } from "../../lib/proc.ts"
import { readGateActivity } from "../../lib/queue/gate-activity.ts"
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

function board(root: string) {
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

function openApprovals(root: string, owner: string) {
  const home = approvalRoot(root)
  if (home !== owner && home !== root) throw new Denied()
  folders(home)
  approvalsFile(root).read((file) => checked(home, file))
  return readApprovals(root).entries.filter((card) => card.state === "open")
}

function approvals(target: Target) {
  const { root, runs } = target
  const source = board(root)
  let partial = false
  const data = openApprovals(root, source.owner).flatMap((card) => {
    if (!runs.includes(card.run) || (card.item && !source.items.some((item) => item.id === card.item))) {
      partial = true
      return []
    }
    const show = display(target, [card.terminal ?? ""])
    return [{ title: show(card.title), body: [card.real?.target, card.real?.change, card.real?.rollback, card.command, card.then, card.note].filter(Boolean).map(show).join("\n") }]
  })
  return result(data, partial)
}

function clouds(root: string) {
  checked(root, join(pathOf("queue", root), "launch-wait.json"))
  cloudFile(root).read((file) => checked(root, file))
  const view = readBoardClouds(root, (file) => checked(root, file))
  if (view.error) failed(view.error)
  return view
}

function activityLabel(value: { working: boolean; answering: boolean } | undefined) {
  return value?.working ? ("working" as const) : value?.answering ? ("answering" as const) : undefined
}

async function boardView(target: Target, source: ReturnType<typeof board>) {
  const { root } = target
  const { items, owner } = source
  let partial = source.partial
  const running = new Set<string | null>()
  try {
    const view = clouds(root)
    partial ||= !!view.error
    for (const session of view.sessions) running.add(session.item)
  } catch (error) {
    failed(error)
    partial = true
  }
  let open: ReturnType<typeof openApprovals> | null = null
  try {
    if (target.runs.length) open = openApprovals(root, owner).filter((card) => !card.item || items.some((item) => item.id === card.item))
  } catch (error) {
    failed(error)
    partial = true
  }
  const live = await activity(target, { openApprovals: open }).catch((error) => {
    failed(error)
    return { active: [], answering: new Set<string>(), partial: true, show: display(target) }
  })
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
  const input = { workers: active, answering, gateWaits, terminals: [], now: Date.now() }
  return result(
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
        undefined,
        prRows,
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
      return {
        id: show(item.id),
        title: show(item.title) || show(item.id),
        status: running.has(item.id) ? "doing" : show(item.status),
        priority: typeof item.priority === "number" ? item.priority : undefined,
        progress: show(item.progress),
        working: view.active || undefined,
        steps: steps.map((row, index) => ({ text: show(row.text), state: row.state, activity: activityLabel(view.steps.get(index)) })),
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
        wait: item.status === "wait" ? waitReasons(item).map(show) : [],
      }
    }),
    partial || live.partial,
  )
}

async function query(target: Target, part: Part) {
  const { root } = target
  if (realpathSync(root) !== root || mainCheckout(root) !== root) throw new Denied()
  folders(root)
  if (part === "plan") return { ...result(null), plan: latestPlan(root) }
  if (part === "approvals") return approvals(target)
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
  if (part === "prs") {
    const prs = pulls(target, items)
    return result(prs.data, partial || prs.partial)
  }
  if (part === "live") {
    const live = await activity(target, { questions: true })
    const data = liveView(items, live)
    if (live.limited && !partial && !live.partial) return { state: "partial" as const, data, message: "최근 질문을 기준으로 표시해요. 오래된 질문은 빠질 수 있어요." }
    return result(data, partial || live.partial)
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
