// 자동 실행과 수동 실행은 같은 저장 보드의 회차를 공유한다. 원격 쓰기는 하지 않는다.
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { localIso } from "../../../../modules/work-board/ops.ts"
import { issueKey, parseIssueAddress } from "../core/issue-text.ts"
import { expandArgs } from "../lib/args.ts"
import { mainCheckout } from "../lib/git.ts"
import { readBoard, itemsOfRepo, boardOwnership, foreignPrs } from "../lib/board/board.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { issueAssessment, readIssues } from "../lib/board/issues.ts"
import { consumeRequests, due, hash, publish, refreshStore, recipient } from "../lib/board/refresh-state.ts"
import { type Finding, type State } from "../lib/board/refresh-state.schema.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { registeredRuns } from "../lib/coordinator/loop.ts"
import { repoIdentity } from "../lib/distribution/multi-mac-policy.ts"
import { refreshBudget, Deferred, lockBefore } from "../lib/github/refresh-budget.ts"
import { readBatch, type Read, type Target } from "../lib/github/refresh-query.ts"
import { boardHelp } from "../lib/help/board.ts"
import { withRunDeadline } from "../lib/proc.ts"
import { ownPrs } from "./board-activity.ts"
import { audit, applyPlans, type AuditReader } from "./board-audit.ts"

function reader(): AuditReader {
  return {
    refs: new Map(),
    heads: new Map(),
    read() {},
    readHeads(names) {
      for (const name of names) if (!this.heads.has(name)) this.heads.set(name, null)
    },
  }
}

function collect(repo: string, file: string, slug: string, now: Date) {
  const targets = new Map<string, Target>()
  const links = new Map<string, Set<string>>()
  const items = readBoard(file)
  const records = readIssues(repo)
  const add = (id: string, target: Target) => {
    targets.set(target.key, target)
    if (!links.has(id)) links.set(id, new Set())
    links.get(id)!.add(target.key)
  }
  const number = (id: string, n: number) => add(id, { key: slug + "#" + n, repo: slug, number: n })
  const issue = (id: string, url: unknown) => {
    const parsed = parseIssueAddress(url)
    if (parsed) add(id, { key: issueKey(url)!, repo: parsed.repo.toLowerCase(), number: parsed.number })
  }
  const local = itemsOfRepo(repo, file, items, { byRows: true })
  const { dispatches, foreignWorktrees } = boardOwnership(repo, items)
  const ignored = new Map(local.map((item) => [item.id, foreignPrs(item, (row) => (row.dispatch ? !dispatches.has(row.dispatch) : foreignWorktrees.has(row.worktree)))]))
  const input = reader()
  input.collect = (item, numbers, branches) => {
    const foreign = ignored.get(item.id)
    if (!foreign) return
    for (const n of numbers) if (!foreign.has(String(n))) number(item.id, n)
    for (const branch of branches) add(item.id, { key: slug + ":" + branch, repo: slug, branch })
  }
  audit(repo, file, input, now)
  for (const item of local) {
    issue(item.id, item.issue)
    for (const n of ownPrs(item, ignored.get(item.id)!)) number(item.id, Number(n))
  }
  for (const rec of Object.values(records.items)) if (!rec.detached && !records.closures[issueKey(rec.issue) ?? ""]?.closed) issue(rec.item ?? "", rec.issue)
  const bindings = new Map<string, string[]>()
  for (const [id, keys] of links) for (const key of keys) bindings.set(key, [...(bindings.get(key) ?? []), id])
  const revisions = new Map([...bindings].map(([key, ids]) => [key, hash([key, ids.sort()])]))
  return { targets, links, records, items, revisions }
}

// 완료한 묶음만 대기열에서 뺀다. 페이지가 남은 대상은 같은 개정에서만 이어 읽는다.
export async function checkTargets(
  state: State,
  targets: Map<string, Target>,
  revisions: string | Map<string, string>,
  requests: { key: string; file: string }[],
  query: Parameters<typeof readBatch>[2],
  save: () => void,
) {
  // 예약 파일은 머지마다 고유하다. 중단 중 새 예약이 들어오면 해당 이슈만 처음부터 읽는다.
  const priority = new Map<string, string[]>()
  for (const { key, file } of requests) priority.set(key, [...(priority.get(key) ?? []), file])
  const revisionOf = (key: string) => {
    const rev = typeof revisions === "string" ? revisions : revisions.get(key)!
    const files = priority.get(key)
    return files ? hash([rev, files.sort()]) : rev
  }
  const keys = [...new Set([...state.pending, ...priority.keys(), ...targets.keys()])].filter((k) => targets.has(k))
  const prior = state.results
  const completed = new Set(state.pending.length ? keys.filter((k) => prior[k]?.status === "ok" && prior[k].lastRevision === revisionOf(k)) : [])
  state.pending = keys.filter((k) => !completed.has(k))
  state.results = Object.fromEntries(
    keys.map((k) => [
      k,
      completed.has(k) ? prior[k] : { ...prior[k], progress: prior[k]?.revision === revisionOf(k) ? prior[k].progress : undefined, revision: revisionOf(k), status: "deferred", reason: "조회 미완료" },
    ]),
  )
  try {
    while (state.pending.length) {
      const rows: Read[] = state.pending.slice(0, 30).map((key) => ({ target: targets.get(key)!, previous: state.results[key].progress }))
      const detail = !!rows[0].previous && rows[0].target.branch === undefined
      const batch = rows.filter((r) => (!!r.previous && r.target.branch === undefined) === detail)
      const deep = detail
      const results = await readBatch(batch, deep, query)
      for (const [i, row] of batch.entries()) {
        const key = row.target.key
        const result = state.results[key]
        let next = results[i]
        if (next?.cursor) {
          result.progress = next
          result.reason = "다음 페이지"
          continue
        }
        if (next && !deep && ((next.kind === "issue" && next.state === "OPEN") || (next.kind === "pr" && next.state === "MERGED"))) {
          const last = prior[key]
          if (
            last?.lastRevision === result.revision &&
            last.last?.stamp === next.stamp &&
            last.last.state === next.state &&
            last.last.kind === next.kind &&
            Date.now() - (last.detailAt ?? 0) < 86400000 &&
            !priority.has(key)
          )
            next = last.last
          else {
            result.progress = next
            result.reason = "상세 조회 대기"
            continue
          }
        }
        state.pending = state.pending.filter((k) => k !== key)
        delete result.progress
        if (!next) {
          result.status = "failed"
          result.reason = "대상 조회 실패"
          continue
        }
        state.results[key] = { revision: result.revision, lastRevision: result.revision, status: "ok", at: Date.now(), detailAt: deep ? Date.now() : prior[key]?.detailAt, last: next }
      }
      save()
    }
  } catch (error) {
    for (const key of state.pending) {
      const result = state.results[key]
      result.status = error instanceof Deferred ? "deferred" : "failed"
      result.reason = (error as Error).message
    }
    throw error
  }
}

function reconcile(repo: string, file: string, slug: string, now: Date, data: ReturnType<typeof collect>, state: State, preview: boolean, deadline: number) {
  const input = reader()
  const candidates: Finding[] = []
  const valid = (id: string) => [...(data.links.get(id) ?? [])].every((k) => state.results[k]?.status === "ok")
  const items = new Map(data.items.map((i) => [i.id, i]))
  for (const [key, target] of data.targets) {
    const result = state.results[key]
    if (result.status !== "ok" || !result.last) continue
    const snapshot = result.last
    if (target.repo === slug) {
      if (snapshot.kind === "branch") input.heads.set(target.branch!, snapshot.prs ?? null)
      else input.refs.set(target.number!, { kind: snapshot.kind, state: snapshot.state, draft: !!snapshot.draft, head: snapshot.head ?? "" })
    }
    if (snapshot.kind !== "issue" || snapshot.state !== "OPEN") continue
    const connected = data.items.filter((item) => issueKey(item.issue) === key)
    if (connected.some((i) => !valid(i.id))) continue
    const evidence = [...new Set([...(snapshot.evidence ?? []), ...Object.values(state.results).flatMap((r) => (r.status === "ok" && r.last?.completes === key ? (r.last.evidence ?? []) : []))])]
    if (snapshot.checklist) evidence.push("완료 목록")
    const decision = issueAssessment(repo, key, data.records)?.decision
    if (!evidence.length && !decision) continue
    const held = connected
      .map((i) => i.claim)
      .filter(Boolean)
      .join(", ")
    const reason = decision?.reason === "not planned" ? "기존 판정은 계획 안 함" : decision ? "기존 판정은 완료" : "완료 근거 확인 필요"
    candidates.push({
      key,
      reason: [reason, ...evidence, held, snapshot.reopened ? "다시 열린 이슈" : ""].filter(Boolean).join(", "),
      revision: hash([reason, snapshot.edited, snapshot.reopened, evidence.sort(), held]),
    })
  }
  const { report, plans } = audit(repo, file, input, now)
  for (const c of report.candidates)
    if (valid(c.id) && !report.skipped.includes(c.id))
      candidates.push({ key: c.id, reason: c.reason, revision: hash([c.kind, c.step, c.line, c.text, items.get(c.id)?.status, c.kind === "old" ? items.get(c.id)?.stepAt : c.reason]) })
  const safe = plans.filter((p) => valid(String(p.item.id)) && !report.skipped.includes(String(p.item.id)))
  const applied = preview ? { fixes: safe.flatMap((p) => p.fixes), failed: [] } : applyPlans(file, safe, localIso(now), deadline)
  return { candidates, applied }
}

export async function refresh(repo: string, file: string, auto: boolean, preview: boolean, deadline: number) {
  const store = refreshStore(file, repo)
  store.init()
  const requested = Date.now()
  return lockBefore(store.lock, deadline, async () => {
    const state = store.read()
    if (auto && !due(state, Date.now())) return { skipped: "한 시간 이내" }
    if (!preview && (state.finished ?? 0) >= requested) return { skipped: "겹친 회차", state }
    if (Date.now() >= deadline) return { skipped: "실행 시한" }
    const slug = repoIdentity(repo)?.toLowerCase()
    if (!slug) throw new Error("GitHub 저장소를 확인할 수 없다")
    const now = new Date()
    const requests = store.requests()
    const data = collect(repo, file, slug, now)
    const revision = hash([data.items, data.records.items, data.records.closures])
    const save = () => {
      if (!preview) store.save(state)
    }
    const budget = refreshBudget(repo, store.dir, deadline, () => {
      if (auto) state.auto = Date.now()
      save()
    })
    try {
      await checkTargets(state, data.targets, data.revisions, requests, budget.query, save)
    } catch (e) {
      state.finished = Date.now()
      save()
      return { state, stats: budget.stats, error: (e as Error).message }
    }
    const fresh = readIssues(repo)
    if (Date.now() >= deadline || revision !== hash([readBoard(file), fresh.items, fresh.closures])) {
      for (const r of Object.values(state.results)) {
        r.status = "deferred"
        r.reason = "조회 중 보드 변경 또는 실행 시한"
      }
      save()
      return { error: "조회 중 보드 변경 또는 실행 시한", stats: budget.stats }
    }
    if (auto && !data.targets.size) state.auto = Date.now()
    const { applied, candidates } = reconcile(repo, file, slug, now, data, state, preview, deadline)
    if (!preview) {
      state.finished = Date.now()
      const peers = new Map()
      for (const c of candidates) {
        if (!Object.values(data.records.items).some((r) => r.state === "handed-off" && issueKey(r.issue) === c.key)) continue
        const peer = recipient(repo, c.key)
        if (peer) {
          c.peer = peer.id
          peers.set("peer:" + peer.id, peer)
        }
      }
      publish(state, candidates, registeredRuns(repo)[0]?.run ?? null, save, undefined, peers)
      consumeRequests(requests, state)
      state.finished = Date.now()
      save()
    } else state.candidates = candidates
    return { state, stats: budget.stats, applied }
  })
}

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  show: { type: "boolean" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

export async function main(argv: string[], auto = false): Promise<number> {
  const start = Date.now()
  let values
  try {
    values = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS }).values
  } catch {
    console.error(boardHelp("refresh", []))
    return 2
  }
  if (values.help) {
    console.log(boardHelp("refresh", []))
    return 0
  }
  try {
    const cwd = resolve(values.repo ?? ".")
    const file = boardPath(cwd)
    if (!existsSync(file)) {
      console.log("보드가 없어 건너뛴다")
      return 0
    }
    const repo = mainCheckout(cwd)
    if (!auto && !values.show && !values["dry-run"]) {
      const guard = guardWrite(boardRepo(cwd, file), "board refresh", values["not-main"])
      if (guard.code) return guard.code
    }
    const result = values.show
      ? { state: refreshStore(file, repo).read(), error: undefined, applied: undefined, skipped: undefined }
      : await withRunDeadline(performance.now() + 30000, () => refresh(repo, file, auto, !!values["dry-run"], start + 30000))
    if (auto && result.error) console.error(result.error)
    if (values.json) console.log(JSON.stringify(result))
    else if (!auto) {
      console.log("BOARD-REFRESH", result.skipped ?? result.error ?? "후보 " + result.state?.candidates.length)
      for (const c of result.state?.candidates ?? []) console.log(c.key, c.reason)
      for (const [key, r] of Object.entries(result.state?.results ?? {}))
        if (r.status !== "ok") console.log(key, r.reason, r.last?.state ?? "확인 전", r.at ? new Date(r.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "")
    }
    return result.error || result.applied?.failed.length ? 1 : 0
  } catch (e) {
    console.error("board refresh:", (e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
