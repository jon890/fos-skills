import { worktreeOf } from "../../core/movement.ts"
import { basename, isAbsolute } from "node:path"
import { existsSync } from "node:fs"
import { workerRows } from "../worker/workers.ts"
import { ownWorktree } from "../worker/worktree-scope.ts"
import { boardWorkers } from "./board-worker-list.ts"
import { findRepo } from "../github/rest-pr.ts"
import { git } from "../git.ts"
import { createHash } from "node:crypto"
import { inquiryToken, inquiryKey, inquiryTopic, issueInquiryTicket, type Inquiries, type InquirySubject, type InquiryRow } from "../../../../../modules/work-board/view/inquiry.ts"
import { promptParts } from "../../../../../modules/work-board/view/schedules.ts"
import { cardData } from "../../../../../modules/work-board/view/index.ts"
import { readBoardMergeQueue } from "./board-merge-queue.ts"
import { readBoardVerifications } from "./board-verifications.ts"
import { isStuckPull } from "../../../../../modules/work-board/view/pull-visibility.ts"
import { openPrStatus, prNumbers } from "../../../../../modules/work-board/pulls.ts"
import { waitCauses, waitCauseGroups } from "../../../../../modules/work-board/wait-reasons.ts"
import { workerRowsFor } from "../../../../../modules/work-board/workers.ts"
import { prRowsOf } from "../../../../../modules/work-board/pr-rows.ts"
import type { BoardView } from "../../../../../modules/work-board/panel.ts"
import { board, clouds } from "../../dashboard/board-data/source.ts"
import { display, type Target } from "../../dashboard/board-data/live.ts"
import { pulls } from "../../dashboard/board-data/prs.ts"
import { isInquiry, inquiryRoot, prefix, receipt, type InquiryInput } from "../coordinator/inquiry-delivery.ts"
import { deliverInquiry, registerInquiry, deliveryRecords, type RequestRecord } from "../coordinator/requests.ts"
import { run } from "../proc.ts"
import { accessible } from "./runtime-request.ts"
import { runtimeSource } from "./runtime-source.ts"

export function scheduledWork(target: Target & { workspaceId?: string | null }, now: number): BoardView["schedules"] {
  const { workspaceId } = target
  if (!workspaceId) return
  const result = run(["orca", "automations", "list", "--json"], { cwd: target.root, timeoutMs: 3000 })
  if (result.code !== 0 || result.timedOut) throw new Error("예약 조회 실패")
  const reply = JSON.parse(result.stdout)
  if (!reply.ok || !Array.isArray(reply.result?.automations)) throw new Error("예약 목록 확인 실패")
  const show = display(target, [workspaceId])
  const rows: NonNullable<BoardView["schedules"]> = []
  for (const row of reply.result.automations) {
    if (row?.enabled !== true || row.executionTargetType !== "local" || row.workspaceMode !== "existing" || row.workspaceId !== workspaceId) continue
    if (typeof row.id !== "string" || !row.id || !Number.isFinite(row.nextRunAt) || row.nextRunAt <= now || typeof row.prompt !== "string" || typeof row.rrule !== "string" || !row.rrule) continue
    rows.push({
      id: createHash("sha256").update(row.id).digest("hex"),
      source: "orca",
      cron: row.rrule,
      schedule: row.rrule,
      prompt: show(row.prompt),
      next: row.nextRunAt,
      recurring: true,
      offset: 0,
      expires: null,
      timezone: show(row.timezone),
    })
  }
  return rows
}

type ActiveTarget = NonNullable<ReturnType<InquiryInput["resolve"]>>
type Detail = Pick<ActiveTarget, "title" | "status" | "step" | "pr" | "reason">
type Scope = { root: string; selection: string; workspaceId?: string | null; live?: Int32Array; localOnly?: boolean }
type Source = ReturnType<typeof board>
type Pulls = Pick<ReturnType<typeof pulls>, "open" | "repo">
type Seed = { stuck: Set<number>; active?: ReturnType<typeof boardWorkers>; source: Source; prs: Pulls | null; cloud: ReturnType<typeof clouds>; schedules: BoardView["schedules"] }
type Candidate = { key: string; root: string; now: ActiveTarget }
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex")
const labels = { sent: "접수", accepted: "확인 중", held: "보류", rejected: "거절", done: "답변", failed: "실패" }

function unattached(root: string, main: string) {
  const result = workerRows(main, { cwd: root, timeoutMs: 3000 }, { strict: true })
  if (!result.ok) return []
  return boardWorkers(
    result.rows.filter((row) => {
      const dir = worktreeOf(row)
      return !!dir && isAbsolute(dir) && existsSync(dir) && ownWorktree(root, row)
    }),
  )
}

// 최초 조회는 이미 읽은 원본을 공유한다. 클릭 때는 해당 출처만 다시 읽는다.
function candidates(scope: Scope, inspect: typeof runtimeSource, seed?: Seed, only?: string) {
  const { root, selection } = scope
  const registry = inspect()
  if (!registry.ok || !selection) throw new Error("저장소를 다시 확인하세요.")
  function registered(path: string) {
    if (!registry.ok) return
    const rows = registry.repos.filter((r) => r.root === path)
    return rows.length === 1 && rows[0].access ? rows[0] : undefined
  }
  const from = registered(root)
  if (!from?.access || !accessible(root, false)) throw new Error("문의 권한을 확인할 수 없습니다.")
  const source = seed?.source ?? board(root)
  if (source.owner !== from.access.owner) throw new Error("소속이 바뀌었습니다.")
  const origin = inquiryRoot(root)
  const list: Candidate[] = []
  const remotes = new Map<string, string>()
  const owners = new Map<string, string>([[root, origin]])
  function add(key: string, subject: InquirySubject, detail: Detail, version: unknown, path = root) {
    const target = registered(path)
    if (!target?.access || (scope.live && Atomics.load(scope.live, 0) !== 0)) return
    if (!owners.has(path)) {
      if (!accessible(path, true)) return
      owners.set(path, inquiryRoot(path))
    }
    if (path !== root && !remotes.has(path)) {
      const repo = findRepo((...args) => git(path, args), { repoFromCwd: true, cwd: path })
      if (!repo || !/^[a-z0-9.-]+$/i.test(repo.host) || !/^[\w-]+\/[\w.-]+$/.test(repo.slug)) return
      remotes.set(path, repo.host + "/" + repo.slug)
    }
    const owner = owners.get(path)!
    list.push({
      key,
      root: path,
      now: {
        ...detail,
        subject,
        source: origin,
        owner,
        mainOwner: owner,
        mains: target.runs,
        selection,
        sourceAllowed: true,
        ownerAllowed: true,
        version: hash([from?.access, target.access, remotes.get(path), version]),
      },
    })
  }
  const wanted = (kind: string) => !only || only === kind
  const local = { root, runs: from.runs }
  if (wanted("loose") && from.runs.length === 1) {
    try {
      const active = seed?.active ?? unattached(root, from.runs[0])
      for (const w of active) {
        if (!w.id || !w.worktree) continue
        add(inquiryKey("loose", w.id), { kind: "worker", dispatch: w.id }, { title: w.worktree, status: w.state }, [w.id, w.worktree, w.state])
      }
    } catch {
      /* 다른 출처의 문의는 유지한다. */
    }
  }
  if (wanted("item") || wanted("worker") || wanted("wait")) {
    for (const item of source.items) {
      if (item.status === "done") continue
      const card = cardData(item)
      const prs = prNumbers(item.pr)
      const detail = {
        title: card.title,
        status: card.status === "doing" ? "진행 중" : card.status === "wait" ? "대기" : "결정 필요",
        step: card.summary,
        reason: card.status === "wait" ? card.summary : undefined,
        pr: prs.length === 1 ? prs[0] : undefined,
      }
      if (typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)))
        add(inquiryKey("item", item.id, item.createdAt, item.title), { kind: "item", id: item.id, created: item.createdAt }, detail, item)
      for (const w of workerRowsFor(item, [])) {
        if (!w.dispatch || (w.status !== "lost" && (w.endedAt || w.status === "done"))) continue
        add(inquiryKey("worker", w.dispatch), { kind: "worker", dispatch: w.dispatch }, { ...detail, title: card.title + " · " + w.worktree, status: w.status, pr: w.pr ?? detail.pr }, [
          item.id,
          item.createdAt,
          w,
        ])
      }
      for (const row of prRowsOf(item))
        for (const pr of row.prs) {
          if (pr.merged) continue
          const owner = pr.repo || root
          const reason = row["wait-note"] || row.wait || row.status
          add(
            inquiryKey("linked", item.id, row.id, pr.number, owner),
            { kind: "wait", number: pr.number, reasonId: "row:" + hash([item.id, item.createdAt, row.id]) },
            { title: "PR #" + pr.number, status: row.status, reason: owner === root ? String(reason) : "연결된 PR 상태 확인" },
            [row.id, pr, row.status, reason],
            owner,
          )
        }
    }
    const groups = waitCauseGroups(waitCauses(source.items), root)
    for (const { cause, waits } of groups) {
      const key = inquiryKey("wait", cause.repo || root, cause.pr, cause.text)
      if (cause.kind === "pr") {
        const owners = new Set(
          source.items.filter((i) => waits.some((w) => w.id === i.id)).flatMap((i) => prRowsOf(i).flatMap((r) => r.prs.filter((p) => p.number === cause.pr).map((p) => p.repo || root))),
        )
        if (owners.size > 1) continue
        add(key, { kind: "wait", number: cause.pr, reasonId: cause.event }, { title: "PR #" + cause.pr, status: "대기", reason: cause.text }, [cause, waits], cause.repo || root)
      } else add(key, { kind: "warning", source: "wait", cause: cause.text }, { title: cause.text, status: "대기", reason: cause.text }, waits)
    }
  }
  if (wanted("session")) {
    const cloud = seed?.cloud ?? clouds(root)
    for (const row of cloud.sessions)
      add(inquiryKey("session", row.id), { kind: "session", id: row.id }, { title: row.title, status: row.state, pr: row.pr ?? undefined, reason: Object.keys(row.problems ?? {}).join(", ") }, row)
    for (const row of cloud.waits)
      add(inquiryKey("queued", row.id), { kind: "warning", source: "cloud", cause: row.id }, { title: row.title, status: "시작 대기", reason: row.reason ?? undefined }, row)
  }
  if (wanted("schedule") && scope.workspaceId) {
    for (const row of (seed ? seed.schedules : scheduledWork({ ...local, workspaceId: scope.workspaceId }, Date.now())) ?? []) {
      add(inquiryKey("schedule", row.id), { kind: "schedule", id: row.id }, { title: promptParts(row.prompt).title, status: "예약", step: row.schedule }, row)
    }
  }
  if (wanted("pr") && !scope.localOnly) {
    try {
      const prs = seed ? seed.prs : pulls(local, [])
      const open = prs?.open ?? []
      const stuck = seed?.stuck ?? new Set<number>()
      if (!seed && open.length) {
        try {
          const cloud = clouds(root)
          const status = { ...readBoardMergeQueue(root), verifications: readBoardVerifications(root, open) }
          const now = Date.now()
          for (const p of open) if (isStuckPull(p, openPrStatus(p, status, cloud), cloud, now)) stuck.add(p.number)
        } catch {
          /* 막힘 여부를 확인할 수 없어도 PR 자체는 조회한다. */
        }
      }
      for (const p of open) {
        if (!p.url || p.url.toLowerCase() !== ("https://" + prs!.repo + "/pull/" + p.number).toLowerCase()) continue
        const reason = [p.merge, p.review, ...p.failed].filter(Boolean).join(" · ")
        const detail = { title: p.title, status: "열림", reason }
        const version = [p.url, p.head, p.title, p.updatedAt, reason]
        add(inquiryKey("pr", p.url), { kind: "pr", number: p.number }, detail, version)
        if (stuck.has(p.number)) add(inquiryKey("warning", p.url), { kind: "warning", source: "pr", cause: reason || "blocked", number: p.number }, detail, version)
      }
    } catch {
      /* PR 조회가 실패해도 다른 출처는 유지한다. */
    }
  }
  return list
}

function category(key: string) {
  const kind = JSON.parse(key)[0]
  return ({ linked: "wait", queued: "session", warning: "pr" } as Record<string, string>)[kind] ?? kind
}

function statusRow(root: string, fromRoot: string, mains: readonly string[], last: RequestRecord, topic: string, context?: string): InquiryRow {
  const saved = receipt({ root, fromRoot, ticket: { topic } }, last)
  const show = display({ root, runs: [last.to_run, ...mains] }, [fromRoot])
  const state = saved.state === "uncertain" ? "전달 확인 중" : saved.state === "reserved" ? "전달 대기" : labels[last.state]
  return { context, receipt: { ...saved, topic: hash(topic), toRun: hash(saved.toRun) }, text: [context, last.id, state, show(last.reason), show(last.result?.summary)].filter(Boolean).join(" · ") }
}

function bind(scope: Scope, candidate: Candidate, records: RequestRecord[], inspect: typeof runtimeSource) {
  const { now, root, key } = candidate
  const topic = inquiryTopic(now)
  if (!topic) return
  const fromRoot = scope.root
  const start = prefix({ topic })
  const rows = records.filter((r) => r.delivery_id?.startsWith(start)).sort((a, b) => a.number - b.number)
  const last = rows.at(-1)
  const saved = last ? receipt({ root, fromRoot, ticket: { topic } }, last) : undefined
  const context = now.subject.kind === "wait" ? basename(root) + " PR #" + now.subject.number : undefined
  const row: InquiryRow = { context }
  let previous = 0
  if (last && saved) {
    Object.assign(row, statusRow(root, fromRoot, now.mains, last, topic, context))
    previous = saved.state === "closed" ? saved.number : saved.previous
    if (saved.state === "delivered") return { row }
  }
  const action = saved?.state === "uncertain" ? "check" : saved?.state === "reserved" ? "retry" : "ask"
  // 새 프로세스에서도 서버가 같은 창과 원본으로만 복원한다. 재시도와 최초 클릭의 키는 다르다.
  const token = category(key) + "_" + hash([now.selection, key, topic, now.version, now.mains, previous, action, saved?.number, saved?.version])
  const ticket = issueInquiryTicket(token, now, previous)
  if (!ticket) return { row: { ...row, text: [row.text, "담당 메인이 없거나 여러 개입니다."].filter(Boolean).join(" · ") } }
  const access = () => {
    const registry = inspect()
    if (!registry.ok) return false
    const registered = (dir: string) => {
      const repos = registry.repos.filter((r) => r.root === dir)
      return repos.length === 1 && !!repos[0].access
    }
    return registered(root) && registered(fromRoot) && accessible(root, true) && accessible(fromRoot, false)
  }
  const resolve = () => {
    const matches = candidates(scope, inspect, undefined, category(key)).filter((r) => r.key === key && r.root === root)
    if (matches.length !== 1) return null
    const current = matches[0].now
    // PR이나 예약을 읽는 동안에도 메인과 권한은 바뀔 수 있다.
    const latest = inspect()
    if (!latest.ok || (scope.live && Atomics.load(scope.live, 0) !== 0)) return null
    const target = latest.repos.filter((r) => r.root === root)
    const source = latest.repos.filter((r) => r.root === fromRoot)
    if (target.length !== 1 || source.length !== 1 || !target[0].access || !source[0].access || !accessible(root, true) || !accessible(fromRoot, false)) return null
    return { ...current, mains: target[0].runs }
  }
  return {
    row: { ...row, action, token } as InquiryRow,
    submit(input: unknown) {
      const q = { ticket, input, resolve, root, fromRoot, access }
      if (saved && action !== "ask") return deliverInquiry(q, saved.number, saved.version).record
      const result = registerInquiry(q)
      return result.kind === "created" ? deliverInquiry(q, result.record.number).record : result.record
    },
  }
}

// 카드가 사라지면 보관 전인 마지막 문의만 번호로 찾는다. 저장된 대상은 양쪽 실경로 지문과 접수 키가 일치할 때만 읽는다.
function addDetached(scope: Scope, inspect: typeof runtimeSource, result: Inquiries) {
  const registry = inspect()
  if (!registry.ok || (scope.live && Atomics.load(scope.live, 0) !== 0)) return
  const allowed = registry.repos.filter((r) => r.access && registry.repos.filter((other) => other.root === r.root).length === 1)
  const fromRoot = scope.root
  if (!allowed.some((r) => r.root === fromRoot) || !accessible(fromRoot, false)) return
  const source = inquiryRoot(fromRoot)
  const attached = new Set(Object.values(result).map((row) => row.receipt?.topic))
  for (const { root, runs } of allowed) {
    try {
      if (!accessible(root, false)) continue
      const owner = inquiryRoot(root)
      const seen = new Set<string>()
      for (const record of deliveryRecords(root, true).sort((a, b) => b.number - a.number)) {
        if (!isInquiry(record) || record.from.repo !== fromRoot || record.repo !== root) continue
        try {
          const subject = JSON.parse(record.body.split("\n")[1]).대상
          const topic = inquiryTopic({ source, owner, subject })
          if (!topic || seen.has(topic) || attached.has(hash(topic)) || !record.delivery_id?.startsWith(prefix({ topic }))) continue
          const show = display({ root, runs: [record.to_run, ...runs] }, [fromRoot])
          const context = [show(basename(root)), show(record.title)].filter(Boolean).join(" · ")
          const row = statusRow(root, fromRoot, runs, record, topic, context)
          seen.add(topic)
          result[inquiryKey("receipt", hash(topic), record.number)] = row
        } catch {
          continue
        }
      }
    } catch {
      continue
    }
  }
}

export function inquiryList(scope: Scope, inspect = runtimeSource, seed?: Seed): Inquiries {
  const result: Inquiries = {}
  try {
    const entries = candidates(scope, inspect, seed)
    const records = new Map<string, RequestRecord[]>()
    for (const candidate of entries) {
      const { key, root } = candidate
      if (Object.hasOwn(result, key)) {
        result[key] = { text: "대상을 하나로 확인할 수 없습니다." }
        continue
      }
      try {
        if (!records.has(root)) records.set(root, deliveryRecords(root))
        const bound = bind(scope, candidate, records.get(root)!, inspect)
        if (bound) result[key] = bound.row
      } catch {
        result[key] = { text: "접수 이력을 확인할 수 없습니다." }
      }
    }
    addDetached(scope, inspect, result)
  } catch {
    return {}
  }
  return result
}

export function submitInquiry(scope: Scope, input: unknown, inspect = runtimeSource) {
  const token = inquiryToken(input)
  if (!token) return false
  const group = token.split("_")[0]
  if (!["wait", "item", "worker", "session", "schedule", "pr", "loose"].includes(group)) return false
  const entries = candidates(scope, inspect, undefined, group)
  const records = new Map<string, RequestRecord[]>()
  for (const candidate of entries) {
    const { root, key } = candidate
    if (entries.filter((r) => r.key === key).length !== 1) continue
    let bound
    try {
      if (!records.has(root)) records.set(root, deliveryRecords(root))
      bound = bind(scope, candidate, records.get(root)!, inspect)
    } catch {
      continue
    }
    if (bound?.row.token === token) return !!bound.submit?.(input)
  }
  return false
}
