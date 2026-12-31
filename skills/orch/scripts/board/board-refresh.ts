// 자동 실행과 수동 실행은 같은 저장 보드의 회차를 공유한다. 원격 쓰기는 둘이다. 설정 issues.auto_close 를 켠 저장소의 이슈 닫기(lib/board/issue-evidence.ts)와, 설정 issues.close_by_conditions 를 켜고 첫 답을 받은 저장소의 체크 넣기(lib/board/issue-check.ts)다.
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { localIso } from "../../../../modules/work-board/ops.ts"
import { issueKey, parseIssueAddress } from "../core/issue-text.ts"
import { scopedPrKey, type ScopedPr } from "../core/board-pr-reference.ts"
import { expandArgs } from "../lib/args.ts"
import { mainCheckout } from "../lib/git.ts"
import { readBoard, itemsOfRepo, boardOwnership, foreignPrs } from "../lib/board/board.ts"
import { boardPath } from "../lib/board/board-file.ts"
import { checkSelfWorker } from "../lib/board/approvals.ts"
import { BATCH, due as dueUnits, prCount, readCompare, saveCompare, waiting, weight } from "../lib/board/issue-compare.ts"
import type { Compare, Unit } from "../lib/board/issue-compare.schema.ts"
import { applyChecks, checkLines, knownChecks, mayChange, readChecks, resumeChecks, tellAlerts, type Round } from "../lib/board/issue-check.ts"
import { emptyConditions, readConditions, type Comparison } from "../lib/board/issue-conditions.ts"
import { closeByEvidence, writeAccess, type CanWrite } from "../lib/board/issue-evidence.ts"
import { autoClose, closeByConditions, closeTarget, issueAssessment, readIssues, repoKey } from "../lib/board/issues.ts"
import { announced, consumeRequests, due, hash, publish, questions, refreshStore, recipient, settled, unread } from "../lib/board/refresh-state.ts"
import { readRefreshRound, saveRefreshRound } from "../lib/board/refresh-round.ts"
import type { Phase, RefreshRound } from "../lib/board/refresh-round.schema.ts"
import { failReason, saveSummary, sentUnits, stuckIssues } from "../lib/board/refresh-summary.ts"
import { type Finding, type State } from "../lib/board/refresh-state.schema.ts"
import { readRecently, readTasks, taskFindings, taskTargets } from "../lib/board/task-refresh.ts"
import { boardRepo, guardWrite, MAIN_GUARD_OPTIONS } from "../lib/coordinator/main-guard.ts"
import { registeredRuns } from "../lib/coordinator/loop.ts"
import { deliverNotice } from "../lib/coordinator/run-notice.ts"
import type { Peer } from "../lib/distribution/handoff-records.ts"
import { originRepository } from "../lib/distribution/multi-mac-policy.ts"
import { refreshBudget, Busy, BUSY_EXIT, Deferred, HOUR, Refused, lockBefore } from "../lib/github/refresh-budget.ts"
import { isDetail, readBatch, type Read, type Snapshot, type Target } from "../lib/github/refresh-query.ts"
import { boardHelp } from "../lib/help/board.ts"
import { RunDeadline, withRunDeadline } from "../lib/proc.ts"
import { ownPrs } from "./board-activity.ts"
import { audit, applyPlans, auditText, type AuditReader, type AuditReport } from "./board-audit.ts"
import { existsMoved } from "../lib/folder-paths.ts"

// 판정과 저장에 남겨 둘 시간과, GitHub 조회 뒤 외부 업무를 읽을 시간
const JUDGE_MS = 5000
const TASK_RESERVE_MS = 6000
// 한 회차에 닫으려고 확인하는 이슈 수. 이슈마다 조회와 쓰기가 여러 번이라 시한과 시간당 예산 안에 든다
const CLOSE_MAX = 3
// 사람이 부른 회차가 worker 인지, 메인 세션인지 확인하는 시간과, 그 뒤에 회차가 쓰는 시간
const GUARD_MS = 50_000
const ROUND_MS = 30_000

function reader(): AuditReader {
  return {
    refs: new Map(),
    heads: new Map(),
    read() {},
    readScoped: () => ({ error: "" }),
    readHeads(names) {
      for (const name of names) if (!this.heads.has(name)) this.heads.set(name, null)
    },
  }
}

// 조회할 호스트와 저장소다. scope 는 조회 대상 키의 앞부분이고, github.com 이 아니면 호스트를 붙인다.
// 그래야 호스트가 다른 같은 이름의 저장소가 저장한 조회 결과를 나눠 쓰지 않는다. github.com 의 키는 그대로라 앞서 저장한 기록을 읽는다
export function origin(repo: string) {
  const found = originRepository(repo)
  if (!found) throw new Error("GitHub 저장소를 확인할 수 없다. origin 이 없거나 <호스트>/<owner>/<저장소> 꼴이 아니다. git remote get-url origin 을 확인한다")
  return { ...found, scope: found.host === "github.com" ? found.repo : found.host + "/" + found.repo }
}

type Origin = ReturnType<typeof origin>
const stepPrKey = (pr: ScopedPr) => scopedPrKey(pr) + "/pull"

function collect(repo: string, file: string, at: Origin, now: Date) {
  const targets = new Map<string, Target>()
  const links = new Map<string, Set<string>>()
  const items = readBoard(file)
  const records = readIssues(repo)
  const add = (id: string, target: Target) => {
    targets.set(target.key, target)
    if (!links.has(id)) links.set(id, new Set())
    links.get(id)!.add(target.key)
  }
  const number = (id: string, n: number) => add(id, { key: at.scope + "#" + n, repo: at.repo, number: n })
  // 이슈 주소는 github.com 것만 읽는다. 다른 호스트의 저장소에서 조회하면 그 호스트의 같은 이름 저장소를 읽으므로 뺀다
  const address = (url: unknown) => (at.host === "github.com" ? parseIssueAddress(url) : null)
  const issue = (id: string, url: unknown) => {
    const parsed = address(url)
    if (parsed) add(id, { key: issueKey(url)!, repo: parsed.repo.toLowerCase(), number: parsed.number })
  }
  const local = itemsOfRepo(repo, file, items, { byRows: true })
  const { dispatches, foreignWorktrees } = boardOwnership(repo, items)
  const ignored = new Map(local.map((item) => [item.id, foreignPrs(item, (row) => (row.dispatch ? !dispatches.has(row.dispatch) : foreignWorktrees.has(row.worktree)))]))
  const input = reader()
  input.collect = (item, numbers, branches, scoped) => {
    for (const pr of scoped) add(item.id, { key: stepPrKey(pr), repo: pr.repo, number: Number(pr.number), prHost: pr.host })
    const foreign = ignored.get(item.id)
    if (!foreign) return
    for (const n of numbers) if (!foreign.has(String(n))) number(item.id, n)
    for (const branch of branches) add(item.id, { key: at.scope + ":" + branch, repo: at.repo, branch })
  }
  audit(repo, file, input, now)
  for (const item of local) {
    issue(item.id, item.issue)
    for (const n of ownPrs(item, ignored.get(item.id)!)) number(item.id, Number(n))
  }
  for (const rec of Object.values(records.items)) if (!rec.detached && !records.closures[issueKey(rec.issue) ?? ""]?.closed) issue(rec.item ?? "", rec.issue)
  // Project 칸은 끝난 항목의 이슈까지 본다. 이 대상은 PR 과 이슈 판정을 막지 않게 links 에 넣지 않는다
  const cards = new Map<string, string[]>()
  for (const item of local) {
    const parsed = address(item.issue)
    if (!parsed) continue
    const key = issueKey(item.issue)! + "/project"
    targets.set(key, { key, repo: parsed.repo.toLowerCase(), number: parsed.number, project: true })
    cards.set(key, [])
  }
  // 공유 보드의 다른 저장소 항목도 같은 이슈를 쓰면 끝났는지 볼 때 함께 센다
  for (const item of items) {
    const key = issueKey(item.issue)
    if (key) cards.get(key + "/project")?.push(String(item.id))
  }
  const bindings = new Map<string, string[]>()
  for (const [id, keys] of links) for (const key of keys) bindings.set(key, [...(bindings.get(key) ?? []), id])
  for (const [key, ids] of cards) bindings.set(key, ids)
  const revisions = new Map([...bindings].map(([key, ids]) => [key, hash([key, ids.sort()])]))
  return { targets, links, cards, records, items, local, revisions }
}

type Query = (text: string, shape: string, connections: number, host?: string) => ReturnType<Parameters<typeof readBatch>[1]>

// 함께 읽어야 판정할 수 있는 대상을 찾는다. 한 항목에 걸린 대상과, 이슈를 완료한다고 적은 PR 과 그 이슈다
function together(groups: Iterable<Iterable<string>>, results: State["results"]) {
  const map = new Map<string, Set<string>>()
  const join = (keys: string[]) => {
    for (const key of keys) map.set(key, new Set([...(map.get(key) ?? []), ...keys]))
  }
  for (const group of groups) join([...group])
  for (const [key, result] of Object.entries(results)) if (result.last?.completes) join([key, result.last.completes])
  return (key: string) => map.get(key) ?? []
}

// 앞에서부터 담되 함께 읽을 대상은 같은 묶음에 넣는다. 따로 읽으면 한 번만 조회할 수 있는 회차에 아무 항목도 끝까지 읽지 못한다
function nextBatch(pending: string[], sibling: (key: string) => Iterable<string>, targets: Map<string, Target>) {
  const waiting = new Set(pending)
  const batch = new Set<string>()
  // Project 질의는 권한이 없으면 통째로 거절되므로 PR, 이슈와 섞지 않는다
  const { project, prHost } = targets.get(pending[0])!
  for (const key of pending) {
    const sameGroup = (k: string) => targets.get(k)?.project === project && targets.get(k)?.prHost === prHost
    if (!sameGroup(key)) continue
    const unit = [...new Set([key, ...sibling(key)])].filter((k) => waiting.has(k) && !batch.has(k) && sameGroup(k))
    if (batch.size && batch.size + unit.length > 30) break
    for (const k of unit.slice(0, 30 - batch.size)) batch.add(k)
  }
  return [...batch]
}

// 완료한 묶음만 대기열에서 뺀다. 페이지가 남은 대상은 같은 개정에서만 이어 읽는다.
// 앞 회차가 남긴 대상이 있으면 그때 성공한 대상은 다시 읽지 않는다. fresh 에는 이번 회차에 읽은 대상만 넣는다.
// maxAge 를 주면 그 안에 읽은 대상은 다시 읽지 않고 recent 에 넣는다
export async function checkTargets(
  state: State,
  targets: Map<string, Target>,
  revisions: string | Map<string, string>,
  requests: { key: string; file: string }[],
  query: Query,
  save: () => void,
  fresh = new Set<string>(),
  groups: Iterable<Iterable<string>> = [],
  maxAge = 0,
  recent = new Set<string>(),
) {
  // 예약 파일은 머지마다 고유하다. 중단 중 새 예약이 들어오면 해당 이슈만 처음부터 읽는다.
  const priority = new Map<string, string[]>()
  for (const { key, file } of requests) priority.set(key, [...(priority.get(key) ?? []), file])
  const revisionOf = (key: string) => {
    const rev = typeof revisions === "string" ? revisions : revisions.get(key)!
    const files = priority.get(key)
    return files ? hash([rev, files.sort()]) : rev
  }
  const left = new Set(state.pending)
  // 함께 판정할 대상 하나가 남았으면 앞 회차에 읽은 나머지도 다시 읽는다
  const sibling = together(groups, state.results)
  for (const key of state.pending) for (const other of sibling(key)) left.add(other)
  const keys = [...new Set([...left, ...priority.keys(), ...targets.keys()])].filter((k) => targets.has(k))
  const prior = state.results
  const readBefore = (k: string) => (prior[k]?.status === "ok" || prior[k]?.status === "unsupported") && prior[k].lastRevision === revisionOf(k)
  const completed = new Set(left.size ? keys.filter((k) => !left.has(k) && readBefore(k)) : [])
  for (const k of keys)
    if (readBefore(k) && Date.now() - (prior[k].at ?? 0) < maxAge) {
      completed.add(k)
      recent.add(k)
    }
  state.pending = keys.filter((k) => !completed.has(k))
  state.results = Object.fromEntries(
    keys.map((k) => [
      k,
      completed.has(k) ? prior[k] : { ...prior[k], progress: prior[k]?.revision === revisionOf(k) ? prior[k].progress : undefined, revision: revisionOf(k), status: "deferred", reason: "조회 미완료" },
    ]),
  )
  await readPending(state, targets, query, save, fresh, groups)
}

async function readPending(state: State, targets: Map<string, Target>, query: Query, save: () => void, fresh: Set<string>, groups: Iterable<Iterable<string>>) {
  // 브랜치의 앞 페이지에는 그때의 PR 상태가 있다. 앞 회차부터 이어 읽은 브랜치는 이번에 읽은 것으로 치지 않는다
  const resumed = new Set(state.pending.filter((k) => state.results[k].progress && targets.get(k)!.branch !== undefined))
  try {
    while (state.pending.length) {
      const batch: Read[] = nextBatch(state.pending, together(groups, state.results), targets).map((key) => ({ target: targets.get(key)!, previous: state.results[key].progress }))
      let results: Awaited<ReturnType<typeof readBatch>>
      const { project, prHost } = batch[0].target
      try {
        results = await readBatch(batch, (text, shape, connections) => query(text, shape, connections, prHost))
      } catch (error) {
        // Project 는 gh 토큰에 read:project 가 없으면 질의가 거절된다. 그 실패가 PR 과 이슈 대조를 막지 않게 한다
        if (!prHost && (!project || error instanceof Deferred || error instanceof Refused)) throw error
        for (const { target } of batch) {
          state.results[target.key].status = "failed"
          state.results[target.key].reason = `${prHost ? "PR" : "Project"} 조회 실패: ${(error as Error).message}`
        }
        state.pending = state.pending.filter((k) => !batch.some(({ target }) => target.key === k))
        save()
        continue
      }
      for (const [i, row] of batch.entries()) {
        const key = row.target.key
        const result = state.results[key]
        const deep = isDetail(row)
        let next = results[i]
        if (next?.cursor) {
          result.progress = next
          result.reason = "다음 페이지"
          continue
        }
        if (next && !row.target.prHost && !deep && ((next.kind === "issue" && next.state === "OPEN") || (next.kind === "pr" && next.state === "MERGED"))) {
          const { last } = result
          if (result.lastRevision === result.revision && last?.stamp === next.stamp && last.state === next.state && last.kind === next.kind && Date.now() - (result.detailAt ?? 0) < 86400000)
            next = last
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
          result.reason = row.target.prHost ? "PR 조회 실패. 번호와 저장소 읽기 권한을 확인한다" : "대상 조회 실패"
          continue
        }
        if (!resumed.has(key)) fresh.add(key)
        state.results[key] = {
          revision: result.revision,
          lastRevision: result.revision,
          status: next.unsupported ? "unsupported" : "ok",
          reason: next.unsupported ? "조회 미지원: Project 의 Status 칸에 Done 이 없다" : undefined,
          at: Date.now(),
          detailAt: deep ? Date.now() : result.detailAt,
          last: next,
        }
      }
      // 상세만 남은 대상을 앞에 둔다. 다음 조회에서 함께 걸린 대상과 읽으면 그 항목을 판정할 수 있다
      state.pending = [...state.pending.filter((k) => state.results[k].progress), ...state.pending.filter((k) => !state.results[k].progress)]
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

// 판정마다 근거로 쓴 대상(keys)을 함께 낸다. 이 대상을 모두 이번 회차에 읽었을 때만 고치거나 알린다
type Based<T> = { keys: string[]; value: T }

// 보드 항목이 모두 끝났는지와 Project 의 끝난 칸이 다르면 알린다. 칸은 옮기지 않는다
function cardFindings(key: string, ids: string[], items: Map<unknown, Record<string, unknown>>, columns: NonNullable<Snapshot["columns"]>): Based<Finding>[] {
  const open = ids.filter((id) => items.get(id)?.status !== "done")
  return columns.flatMap(({ url, column, done }) => {
    if (done === !open.length) return []
    const reason = done ? `Project 칸은 ${column} 인데 보드 항목이 열려 있다: ${open.join(" ")}` : `보드는 끝났지만 Project 는 끝난 칸이 아니다(현재 ${column ?? "칸 없음"})`
    return [{ keys: [key], value: { key, reason: reason + ", " + url, revision: hash([url, column, open]) } }]
  })
}

// 새 근거로 닫을 수 있는 이슈인가. 권한과 맡음, 근거를 쓴 시각은 닫기 직전에 새로 읽어 확인한다.
// 처음 닫는 이슈는 연결 항목이 끝나면 상주 루프가 닫으므로, 닫힌 뒤 사람이 다시 연 이슈만 본다
function closable(repo: string, key: string, snapshot: Snapshot, data: ReturnType<typeof collect>): boolean {
  if (!snapshot.reopened) return false
  const target = closeTarget(repo, key, data.records, true)
  return !!target && !target.problem && repoKey(target.featureRepo) === repoKey(repo)
}

function judge(repo: string, file: string, at: Origin, now: Date, data: ReturnType<typeof collect>, state: State) {
  const enabled = autoClose(repo)
  const input = reader()
  input.readScoped = (pr) => {
    const result = state.results[stepPrKey(pr)]
    const value = result?.last?.state
    if (result?.status === "ok" && (value === "OPEN" || value === "MERGED" || value === "CLOSED")) return { state: value }
    return { error: result?.reason ?? "조회 미완료" }
  }
  const candidates: Based<Finding>[] = []
  const linksOf = (id: string) => [...(data.links.get(id) ?? [])]
  const valid = (id: string) => linksOf(id).every((k) => state.results[k]?.status === "ok")
  const items = new Map(data.items.map((i) => [i.id, i]))
  for (const [key, target] of data.targets) {
    const result = state.results[key]
    if (target.project || target.prHost || result.status !== "ok" || !result.last) continue
    const snapshot = result.last
    if (target.repo === at.repo) {
      if (snapshot.kind === "branch") input.heads.set(target.branch!, snapshot.prs ?? null)
      else if (snapshot.kind === "pr" || snapshot.kind === "issue") input.refs.set(target.number!, { kind: snapshot.kind, state: snapshot.state, draft: !!snapshot.draft, head: snapshot.head ?? "" })
    }
    if (snapshot.kind !== "issue" || snapshot.state !== "OPEN") continue
    const connected = data.items.filter((item) => issueKey(item.issue) === key)
    if (connected.some((i) => !valid(i.id))) continue
    // 읽지 못한 근거 PR 을 빼고 알리면 다음에 그 PR 을 읽었을 때 같은 이슈를 또 알린다
    const sources = Object.entries(state.results).filter(([, r]) => r.last?.completes === key)
    if (sources.some(([, r]) => r.status !== "ok")) continue
    const evidence = [...new Set([...(snapshot.evidence ?? []), ...sources.flatMap(([, r]) => r.last!.evidence ?? [])])]
    if (snapshot.checklist) evidence.push("완료 목록")
    const decision = issueAssessment(repo, key, data.records)?.decision
    if (!evidence.length && !decision) continue
    const held = connected
      .map((i) => i.claim)
      .filter(Boolean)
      .join(", ")
    const reason = decision?.reason === "not planned" ? "기존 판정은 계획 안 함" : decision ? "기존 판정은 완료" : "완료 근거 확인 필요"
    const close = enabled && evidence.length > 0 && closable(repo, key, snapshot, data)
    const tried = close ? state.closing?.tried[key] : undefined
    candidates.push({
      keys: [key, ...connected.flatMap((i) => linksOf(i.id)), ...sources.map(([k]) => k)],
      value: {
        key,
        reason: [reason, ...evidence, held, snapshot.reopened ? "다시 열린 이슈" : "", close ? "자동 닫기 대상" : ""].filter(Boolean).join(", "),
        revision: hash([reason, snapshot.edited, snapshot.reopened, evidence.sort(), held, ...(close ? ["자동 닫기"] : [])]),
        ...(close ? { closable: true as const } : {}),
        ...(tried?.hold ? { hold: tried.hold } : {}),
        ...(tried?.approval ? { approval: tried.approval } : {}),
      },
    })
  }
  for (const [key, ids] of data.cards) {
    const result = state.results[key]
    if (result.status === "ok") candidates.push(...cardFindings(key, ids, items, result.last?.columns ?? []))
  }
  const { report, plans } = audit(repo, file, input, now)
  const scoped = (id: string) => linksOf(id).some((key) => data.targets.get(key)?.prHost)
  const usable = (id: string) => valid(id) && (!report.skipped.includes(id) || scoped(id))
  for (const c of report.candidates)
    if (usable(c.id))
      candidates.push({
        keys: linksOf(c.id),
        value: { key: c.id, reason: c.reason, revision: hash([c.kind, c.step, c.line, c.text, items.get(c.id)?.status, c.kind === "old" ? items.get(c.id)?.stepAt : c.reason]) },
      })
  return { report, candidates, plans: plans.filter((p) => usable(String(p.item.id))).map((value) => ({ keys: linksOf(String(value.item.id)), value })) }
}

// `q` 가 보고하는 네 묶음이다. 원격을 다시 부르지 않고 지금 보드와 저장한 조회 결과로 만든다. 고친 것은 이 회차에 쓴 것만 적는다
function overview(repo: string, file: string, state: State, applied: Partial<Pick<AuditReport, "fixes" | "failed" | "overwrites">> | undefined, preview: boolean): AuditReport {
  const at = origin(repo)
  const now = new Date()
  const { report } = judge(repo, file, at, now, collect(repo, file, at, now), state)
  return { ...report, fixes: [], failed: [], overwrites: [], ...applied, applied: !preview }
}

// 닫기를 시작하지 못하는 이유. 비었으면 이번 회차가 닫을 목록을 빠짐없이 알린 것이다. 읽지 못한 이슈나 PR 이 있으면 목록에 빠진 이슈가 있을 수 있다.
// Project 칸은 닫기에 쓰지 않고 권한이 없는 저장소에서는 늘 실패하므로 보지 않는다
export function startBlocks(state: State, run: string | null, error?: string): string[] {
  const unread = Object.entries(state.results).flatMap(([key, r]) => (!key.endsWith("/project") && (r.status === "failed" || r.status === "deferred") ? [key] : []))
  const missed = [...new Set([...state.pending, ...unread])]
  const unsent = state.candidates.filter((c) => c.closable && !announced(state, c, run)).map((c) => c.key)
  return [
    ...(error ? [error] : []),
    ...(missed.length ? ["읽지 못한 대상 " + missed.join(" ")] : []),
    ...(unsent.length ? [(run ? "목록 알림의 도착을 확인하지 못한 이슈 " : "목록 알림을 받을 Run 이 없는 이슈 ") + unsent.join(" ")] : []),
  ]
}

// 닫을 목록을 알린 다음 회차부터 오래전에 시도한 이슈부터 닫는다. 닫지 못한 이유는 후보에 붙인다. 닫은 이슈의 알림 줄을 돌려준다
async function closeListed(repo: string, state: State, listed: Finding[], budget: ReturnType<typeof refreshBudget>, deadline: number, save: () => void): Promise<string[]> {
  const { tried } = state.closing!
  const known = new Map<string, CanWrite>()
  const access = (slug: string) => {
    if (!known.has(slug)) known.set(slug, writeAccess(slug, budget))
    return known.get(slug)!
  }
  const closed: string[] = []
  const queue = [...listed].sort((a, b) => (tried[a.key]?.at ?? 0) - (tried[b.key]?.at ?? 0)).slice(0, CLOSE_MAX)
  for (const c of queue) {
    let stop = false
    let result: Awaited<ReturnType<typeof closeByEvidence>>
    try {
      result = await closeByEvidence(repo, c.key, budget, access, deadline)
    } catch (e) {
      stop = e instanceof Deferred || e instanceof Refused
      result = { hold: (e as Error).message }
    }
    if ("closed" in result) {
      closed.push(result.closed)
      delete tried[c.key]
      const last = state.results[c.key]?.last
      if (last) state.results[c.key].last = { ...last, state: "CLOSED" }
      state.candidates = state.candidates.filter((old) => old.key !== c.key)
    } else {
      tried[c.key] = { at: Date.now(), ...result }
      delete c.approval
      Object.assign(c, result)
    }
    save()
    if (stop) break
  }
  return closed
}

// 설정을 끈 저장소에는 자료를 남기지 않는다. 받은 답은 다시 켰을 때 쓴다
function dropUnits(repo: string): void {
  const data = readCompare(repo)
  if (data.units.length) saveCompare(repo, { ...data, units: [] })
}

// 대조할 자료를 10자리까지 채우고 메인 세션에 알린다. 새 자료도 다시 알릴 자료도 없으면 깨우지 않는다.
// 메인 Run 이 없으면 자료만 두고 다음 회차에 다시 본다
async function askMain(repo: string, data: Compare, found: Comparison, { id, start, run }: { id: string; start: number; run: string | null }): Promise<void> {
  data.units = found.keep(data.units)
  // 새 자료를 만들지 못해도 남긴 자료와 답은 저장한다
  saveCompare(repo, data)
  const room = BATCH - waiting(data.units, start).reduce((sum, one) => sum + weight(one), 0)
  data.units.push(...(await found.pick(data.units, room, id)))
  const rows = run ? dueUnits(data.units, start) : []
  const before = rows.map((one): [Unit, number, number] => [one, one.asked, one.at])
  // 보내기 전에 적는다. 보낸 뒤 끊겨도 같은 자료를 바로 다시 알리지 않는다
  for (const one of rows) Object.assign(one, { asked: one.asked + 1, at: start })
  saveCompare(repo, data)
  if (!run || !rows.length) return
  const issues = new Set(rows.map((one) => one.issue)).size
  const sent = deliverNotice(
    run,
    "BOARD-REFRESH",
    `이슈 ${issues}개의 끝나는 조건을 머지된 PR ${prCount(rows)}개와 대조한다. orch board conditions --pending 으로 자료를 읽고 orch board conditions answer --file <JSON> 으로 답한다. 사용자에게 묻지 않는다.`,
  )
  if (sent.ok || sent.unconfirmed) return
  for (const [one, asked, at] of before) Object.assign(one, { asked, at })
  saveCompare(repo, data)
  // 자세한 오류에는 orca 명령 전체가 들어 있어 화면에 보일 요약에는 넣지 않는다
  console.error("메인 세션에 알리지 못했다:", sent.error)
  throw new NoticeRefused("메인 세션에 알리지 못했다. Orca 가 알림을 거절했다")
}

// Orca 가 알림을 거절했다. GitHub 조회의 시한과 상관없는 실패다
class NoticeRefused extends Error {}

// 회차 하나의 자리. until 은 GitHub 조회의 시한이다. 나머지는 회차가 채운다. refused 는 대조 자료의 실패가 Orca 의 거절인지다
export type ListRound = { id: string; start: number; run: string | null; until: number; checked?: number; lines?: string[]; refused?: boolean }

// 설정 issues.close_by_conditions 를 켠 저장소에서 이슈의 조건으로 닫을 목록을 새로 만든다.
// 사용자의 첫 답이 있으면 끝난 조건에 체크도 넣는다. 답이 없으면 읽기만 한다.
// 설정을 읽지 못한 회차는 앞 목록을 그대로 둔다. 다른 저장소의 차례라 읽지 못했으면 참을 돌려준다
export async function listConditions(repo: string, at: Origin, state: Pick<State, "conditions">, budget: ReturnType<typeof refreshBudget>, save: () => void, round: ListRound): Promise<boolean> {
  let busy = false
  const rule = closeByConditions(repo)
  if (rule === "off") {
    dropUnits(repo)
    if (!state.conditions) return false
    delete state.conditions
    save()
    return false
  }
  if (rule === "unread" && !state.conditions) return false
  const saved = (state.conditions ??= emptyConditions())
  if (rule === "unread") saved.error = "설정 issues.close_by_conditions 를 읽지 못했다"
  else if (at.host !== "github.com") saved.error = "github.com 의 저장소만 읽는다"
  else {
    try {
      const data = readCompare(repo)
      const checks = readChecks(repo)
      const canWrite = writeAccess(at.repo, budget)
      const work = { repo, slug: at.repo, budget, canWrite, deadline: round.until, allowed: (key: string) => mayChange(repo, key) }
      const writing: Round = { work, data: checks, saved, run: round.run, checked: 0, lines: [], touched: new Set() }
      try {
        await resumeChecks(writing)
        const found = await readConditions({ repo, slug: at.repo, budget, canWrite, saved, save, answers: data.answers, known: knownChecks(checks), restored: checks.restored })
        delete saved.compareError
        save()
        await applyChecks(writing, found)
        save()
        try {
          await askMain(repo, data, found, round)
        } catch (e) {
          saved.compareError = (e as Error).message
          round.refused = e instanceof NoticeRefused
        }
      } finally {
        // 뒤에서 실패해도 이미 고친 것은 회차의 결과에 센다
        round.checked = writing.checked
        round.lines = writing.lines
        tellAlerts(writing)
      }
    } catch (e) {
      saved.error = (e as Error).message
      busy = e instanceof Busy
    }
  }
  save()
  return busy
}

// ask 는 `q` 가 부르는 회차다. 한 시간 안에 읽은 대상은 다시 읽지 않고 그 결과로 후보를 낸다. 보드는 이번에 읽은 근거로만 고친다
export async function refresh(repo: string, file: string, auto: boolean, preview: boolean, deadline: number, ask = false) {
  const store = refreshStore(file, repo)
  store.init()
  const before = preview ? null : readRefreshRound(store)
  const requested = Date.now()
  const round: ListRound = { id: randomUUID(), start: requested, run: null, until: deadline }
  // 요약에 적을 상태. 상태를 읽기 전에 실패했으면 null 이다
  let loaded: State | null = null
  // GitHub 조회를 끝내야 하는 때
  let until = deadline
  const progress = (phase: Phase) => {
    if (!preview) saveRefreshRound(store, { id: round.id, start: round.start, deadline, phase }, loaded)
  }
  const finish = (error?: string, closed?: number, busy = false, failed?: string) => {
    const summary = auto && busy ? undefined : saveSummary(repo, loaded, { round: round.id, checked: round.checked, closed, error })
    const failure = error ?? failed ?? (busy ? "다른 저장소의 조회 차례" : summary ? undefined : "회차 요약을 저장하지 못했다")
    return saveRefreshRound(store, { id: round.id, start: round.start, deadline, phase: "finished", ...(summary && { summary }), ...(failure && { error: failure }), busy }, loaded)
  }
  const work = async () => {
    const state = (loaded = store.read())
    if (auto && !due(state, Date.now())) return { skipped: "한 시간 이내" }
    // 기존 창은 종료와 같은 밀리초에 누른 경우도 겹침으로 본다. 중단된 회차에는 이 조건을 쓰지 않는다.
    if (!preview && (state.finished ?? 0) >= requested && (!before || (before.phase === "finished" && !before.error))) return { skipped: "겹친 회차", state, sync: before ?? undefined }
    if (Date.now() >= deadline) return { skipped: "실행 시한" }
    progress("reading")
    // 차례를 놓친 자동 회차는 시작 시각을 남기지 않아 가까운 틱에서 다시 돈다
    const again = auto && state.auto === undefined
    const at = origin(repo)
    const now = new Date()
    const requests = store.requests()
    const data = collect(repo, file, at, now)
    const revision = hash([data.items, data.records.items, data.records.closures])
    const save = () => {
      if (!preview) store.save(state)
    }
    const tasks = taskTargets(repo, data.local, data.items)
    const external = [...tasks.targets.values()].some((t) => t.id)
    // 판정할 시간과 외부 업무를 읽을 시간을 남긴다. 조회가 끝까지 시한을 쓰면 고치기 전에 부모가 중단한다
    const readUntil = (until = deadline - JUDGE_MS - (external ? TASK_RESERVE_MS : 0))
    const begin = () => {
      if (auto) state.auto = Date.now()
      save()
    }
    // 사람이 부른 회차는 다른 저장소가 조회하는 동안 차례를 기다린다. 자동 회차는 바로 끝내고 가까운 틱에서 다시 시도한다
    const budget = refreshBudget(repo, store.dir, readUntil, begin, undefined, undefined, !auto, undefined, at.host)
    const budgets = new Map([[at.host, budget]])
    const query: Query = (text, shape, connections, host = at.host) => {
      if (!budgets.has(host)) budgets.set(host, refreshBudget(repo, store.dir, readUntil, begin, undefined, undefined, !auto, undefined, host, false, true))
      return budgets.get(host)!.query(text, shape, connections)
    }
    const stats = () =>
      [...budgets.values()].reduce((sum, { stats }) => ({ graphql: sum.graphql + stats.graphql, points: sum.points + stats.points, rest: sum.rest + stats.rest }), { graphql: 0, points: 0, rest: 0 })
    const fresh = new Set<string>()
    const recent = new Set<string>()
    const readTaskKeys = new Set<string>()
    const maxAge = ask ? HOUR : 0
    const trusted = (k: string) => fresh.has(k) || recent.has(k) || readTaskKeys.has(k)
    const linked = (k: string) => data.targets.has(k) || tasks.targets.has(k)
    const groups = [...data.links].filter(([id]) => id).map(([, keys]) => keys)
    const open = new Set(data.items.filter((i) => i.status !== "done").map((i) => String(i.id)))
    // 후보의 대상과 근거가 아직 보드에 있는지 본다. 조사 후보의 key 는 항목 id 라 그 항목의 연결을 보고, 나머지는 조회 대상 키다
    const onBoard = (c: Finding) => {
      if (open.has(c.key)) return (c.keys ?? []).every((k) => data.links.get(c.key)?.has(k))
      return (data.targets.has(c.key) || tasks.targets.has(c.key)) && (c.keys ?? [c.key]).every(linked)
    }
    const run = registeredRuns(repo)[0]?.run ?? null
    const statuses = new Map(data.items.map((i) => [i.id, i]))
    // 업무는 GitHub 장부 밖이라 GitHub 조회의 성패와 따로 읽는다. 이번에 읽었거나 이미 알린 차이만 낸다
    const readExternal = async () => {
      if (external) progress("tasks")
      const read = await readTasks(state.tasks, tasks, deadline - JUDGE_MS, maxAge)
      state.tasks = read.results
      for (const key of read.fresh) readTaskKeys.add(key)
      save()
      return taskFindings(tasks, state.tasks, statuses).filter((c) => read.fresh.has(c.key) || settled(state, c, run))
    }
    // 조회하는 사이 보드나 이슈 기록이 바뀌었거나 시한이 지났으면 판정을 쓰지 않는다
    const outdated = () => {
      const issues = readIssues(repo)
      return Date.now() >= deadline || revision !== hash([readBoard(file), issues.items, issues.closures])
    }
    let error: string | undefined
    try {
      await checkTargets(state, data.targets, data.revisions, requests, query, save, fresh, groups, maxAge, recent)
    } catch (e) {
      // 예산이나 시한으로 끊겼으면 이번에 다 읽은 항목은 판정한다. 거절과 응답 오류는 회차를 그만둔다
      if (!(e instanceof Deferred) || !fresh.size) {
        // 조회에 실패해도 보드에서 빠진 항목의 후보는 남기지 않는다
        state.candidates = state.candidates.filter(onBoard)
        // 거절과 다른 저장소 차례가 아니면 업무는 읽는다. GitHub 의 후보와 보드는 그대로 둔다.
        // 방금 읽었으면 업무 후보도 그대로 둔다
        if (external && !(e instanceof Refused) && !(e instanceof Busy) && !(auto && readRecently(state.tasks))) {
          const found = await readExternal()
          if (!outdated()) {
            const task = (c: Finding) => c.key.startsWith("task:")
            const others = [...state.candidates.filter((c) => !task(c)), ...unread(state.candidates.filter(task), found, linked, trusted)]
            if (!preview) publish(state, found, run, save, undefined, undefined, others)
            else state.candidates = [...found, ...others]
          }
        }
        state.finished = Date.now()
        save()
        return { state, stats: stats(), error: (e as Error).message, busy: e instanceof Busy }
      }
      error = e.message
    }
    const peers = new Map<string, Peer>()
    const assess = () => {
      const found = judge(repo, file, at, now, data, state)
      for (const { value: c } of found.candidates) {
        if (!Object.values(data.records.items).some((r) => r.state === "handed-off" && issueKey(r.issue) === c.key)) continue
        const peer = recipient(repo, c.key)
        if (peer) {
          c.peer = peer.id
          peers.set("peer:" + peer.id, peer)
        }
      }
      // 고칠 것과 아직 알리지 않은 후보다
      const todo: Based<unknown>[] = [...found.plans, ...found.candidates.filter((c) => !settled(state, c.value, run))]
      return { ...found, todo }
    }
    const read = (f: Based<unknown>) => f.keys.every((k) => fresh.has(k) || recent.has(k))
    const postpone = (rows: Based<unknown>[]) => (state.pending = [...new Set([...state.pending, ...rows.flatMap((f) => f.keys)])])
    // 앞 회차에서 이어받은 결과로 나온 판정은 근거를 다시 읽고 새로 판정한다. 읽지 못한 판정만 묶음째 다음 회차로 미룬다
    let found = assess()
    for (let stale = found.todo.filter((f) => !read(f)); stale.length && !error; stale = found.todo.filter((f) => !read(f))) {
      state.pending = [...new Set(stale.flatMap((f) => f.keys))].filter((k) => !fresh.has(k) && !recent.has(k))
      for (const k of state.pending) state.results[k] = { ...state.results[k], progress: undefined, status: "deferred", reason: "다시 확인 대기" }
      try {
        await readPending(state, data.targets, query, save, fresh, groups)
      } catch (e) {
        error = (e as Error).message
        postpone(stale)
      }
      found = assess()
    }
    postpone(found.todo.filter((f) => !read(f)))
    if (auto && !data.targets.size) {
      state.auto = Date.now()
      save()
    }
    // GitHub 대조를 마친 뒤에 읽는다. 느린 연결기가 GitHub 대조를 늦추지 않는다
    // 다시 도는 회차에서 방금 읽은 업무는 다시 부르지 않는다. 앞 후보는 아래 kept 에 남는다
    const taskCandidates = again && readRecently(state.tasks) ? [] : await readExternal()
    if (outdated()) {
      const reason = "조회 중 보드 변경 또는 실행 시한"
      postpone(found.todo)
      for (const k of state.pending) state.results[k] = { ...state.results[k], status: "deferred", reason }
      save()
      return { error: reason, stats: stats() }
    }
    const plans = found.plans.filter((p) => p.keys.every((k) => fresh.has(k))).map((p) => p.value)
    const confirmed = (keys: string[]) => Math.min(Date.now(), ...keys.map((k) => state.results[k]?.at ?? Date.now()))
    const candidates = [...found.candidates.filter((c) => read(c) || settled(state, c.value, run)).map((c) => ({ ...c.value, keys: c.keys, at: confirmed(c.keys) })), ...taskCandidates]
    const kept = unread(state.candidates.filter(onBoard), candidates, linked, trusted)
    if (preview) {
      state.candidates = [...candidates, ...kept]
      return { state, stats: stats(), applied: { fixes: plans.flatMap((p) => p.fixes), failed: [] }, error }
    }
    progress("applying")
    const applied = applyPlans(file, plans, localIso(now), deadline)
    if (!autoClose(repo)) delete state.closing
    else state.closing ??= { tried: {} }
    // `q` 는 질문을 기다리는 사람이 있어 닫지 않는다. 끊긴 회차도 닫지 않는다
    const listed = candidates.filter((c) => c.closable && (c.keys ?? []).every((k) => fresh.has(k)))
    const closed = state.closing?.armed && !ask && !error ? await closeListed(repo, state, listed, budget, readUntil, save) : []
    const remaining = candidates.filter((c) => state.results[c.key]?.last?.state !== "CLOSED" || !c.closable)
    state.finished = Date.now()
    publish(state, remaining, run, save, undefined, peers, kept, !!state.closing && !state.closing.armed)
    // 대상을 모두 읽고 닫을 목록을 알린 뒤에야 닫기를 시작한다. 처음 켠 저장소의 옛 이슈를 알리지 않고 닫지 않게 한다
    if (state.closing && !startBlocks(state, run, error).length) state.closing.armed ??= Date.now()
    if (state.closing) for (const key of Object.keys(state.closing.tried)) if (!data.targets.has(key)) delete state.closing.tried[key]
    consumeRequests(requests, state)
    state.finished = Date.now()
    save()
    if (run) for (const line of closed) deliverNotice(run, "ISSUE-CLOSED", line)
    // 보드와 PR 을 맞춘 뒤 남은 시간에 읽는다. 여기서 실패해도 위 결과는 그대로다
    if (!ask && !error) progress("conditions")
    const waiting = !ask && !error && (await listConditions(repo, at, state, budget, save, Object.assign(round, { run, until: readUntil })))
    // 목록이나 대조 자료를 만들지 못했으면 이슈를 끝까지 맞추지 못한 회차다
    const unlisted = ask || error ? undefined : (state.conditions?.error ?? state.conditions?.compareError)
    // 보드에 조회할 연결이 없으면 이 조회가 회차의 첫 호출이다. 차례를 놓쳤으면 한 시간을 기다리지 않고 가까운 틱에서 다시 한다
    if (waiting && auto && !data.targets.size) {
      delete state.auto
      save()
      return { state, stats: stats(), applied, closed, error: state.conditions?.error, busy: true }
    }
    return { state, stats: stats(), applied, error, closed, unlisted, checks: round.lines }
  }
  return lockBefore(store.lock, deadline, async () => {
    round.start = Date.now()
    // 대기 중 새 회차가 끝났거나, 요청할 때 돌던 회차가 끝났다. 잠금을 잡고도 진행 기록만 남았다면 이전 실행이 중단된 것이다.
    const current = preview ? null : readRefreshRound(store)
    if (current?.phase === "finished" && (before?.id !== current.id || before.phase !== "finished")) {
      // 조회 기록 자체가 깨진 실패도 같은 회차로 돌려준다.
      let state: State | undefined
      try {
        state = store.read()
      } catch (e) {
        if (!current.error) throw e
      }
      return { skipped: "겹친 회차", sync: current, state, error: current.error, busy: current.busy, applied: undefined, closed: undefined, checks: undefined }
    }
    try {
      const result: Awaited<ReturnType<typeof work>> & { sync?: RefreshRound; skipped?: string; error?: string; busy?: boolean; closed?: string[]; unlisted?: string; checks?: string[] } = await work()
      if (!preview && !result.skipped) {
        // Orca 의 거절은 GitHub 조회의 시한이 아니라 회차의 시한으로 본다
        const failed = result.applied?.failed.map(({ id, reason }) => `${id} ${reason}`).join(", ")
        const error = failReason(result.error ?? result.unlisted, !result.error && round.refused && result.unlisted === loaded?.conditions?.compareError ? deadline : until)
        result.sync = finish(error, result.closed?.length, result.busy, failed || undefined)
      }
      return result
    } catch (e) {
      if (!preview) finish(failReason((e as Error).message, until))
      throw e
    }
  })
}

const OPTIONS = {
  ...MAIN_GUARD_OPTIONS,
  repo: { type: "string" },
  show: { type: "boolean" },
  ask: { type: "boolean" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const

// 자동으로 닫지 못한 이유와, 근거를 인정하려면 쓰기 권한자가 이슈에 달 댓글
const holdLines = (c: Finding): string[] => [...(c.hold ? [`닫지 않음 ${c.key} ${c.hold}`] : []), ...(c.approval ? [`승인 댓글 ${c.key}`, c.approval] : [])]

// 설정을 켰는데 아직 닫기를 시작하지 못한 저장소에 그 이유를 한 줄로 낸다
export function waitLines(repo: string, state: State): string[] {
  if (!autoClose(repo) || state.closing?.armed) return []
  const blocks = startBlocks(state, registeredRuns(repo)[0]?.run ?? null)
  return ["자동 닫기 시작 전: " + (blocks.join(", ") || "켠 뒤 끝까지 읽은 회차가 아직 없다")]
}

// 기록이 깨졌어도 나머지 결과는 보인다. 그동안 새로 고침은 이슈를 바꾸지 않는다
function shownChecks(repo: string): string[] {
  try {
    return checkLines(readChecks(repo))
  } catch (e) {
    return [`체크한 기록을 읽지 못했다: ${(e as Error).message}`]
  }
}

const seen = (at?: number) => (at ? new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) : "")

// `--ask` 의 출력. `대조` 는 메인 세션이 먼저 답할 것이다. `후보` 만 묻고, `뺌` 과 `미확인` 은 이유와 마지막 상태를 보이기만 한다
export function askLines(state: State, now: number, units: Unit[] = []): string[] {
  const { ask, held, missed } = questions(state, now)
  const stuck = stuckIssues(units, now)
  return [
    `BOARD-ASK 물을 후보 ${ask.length}, ${stuck.length ? `대조하지 못한 이슈 ${stuck.length}, ` : ""}뺀 후보 ${held.length}, 읽지 못한 대상 ${missed.length}`,
    ...stuck.map((rows) => `대조 ${rows[0].url} 여러 번 알렸지만 답이 없다. 머지된 PR ${prCount(rows)}개, 읽지 않은 댓글 ${rows.reduce((sum, one) => sum + one.comments.length, 0)}건`),
    ...ask.flatMap((c) => [`후보 ${c.key} ${c.reason}`, ...holdLines(c)]),
    ...held.map((c) => `뺌 ${c.key} ${c.reason} · 마지막 확인 ${seen(c.at) || "없음"}`),
    ...missed.map(([key, r]) => `미확인 ${key} ${r.reason} · 마지막 상태 ${r.last?.state ?? "확인 전"} ${seen(r.at)}`.trimEnd()),
  ]
}

// 사람이 부른 회차를 시작해도 되는가. worker 는 메인과 같은 Run 에 묶여 있어 guardWrite 가 막지 못하므로 먼저 본다.
// 두 확인을 합쳐 50초를 넘기면 시작하지 않는다. 0 이면 시작한다
async function guardRound(repo: string, reason: unknown): Promise<number> {
  const refuse = (why: string) => {
    console.error("board refresh:", why)
    return 1
  }
  const late = `메인 세션인지 확인하는 데 ${GUARD_MS / 1000}초를 넘겨 새로 고침을 시작하지 않았다`
  const until = performance.now() + GUARD_MS
  try {
    return await withRunDeadline(until, async () => {
      const { worker } = await checkSelfWorker()
      if (performance.now() >= until) return refuse(late)
      if (worker) return refuse("worker 는 새로 고침을 부르지 않는다. 상주 루프가 한 시간마다 돌고, 급하면 메인 세션이 부른다")
      if (worker === null) return refuse("이 터미널이 worker 인지 확인하지 못해 새로 고침을 시작하지 않았다")
      return guardWrite(repo, "board refresh", reason).code
    })
  } catch (e) {
    if (e instanceof RunDeadline) return refuse(late)
    throw e
  }
}

export async function main(argv: string[], auto = false): Promise<number> {
  let start = Date.now()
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
    let file = boardPath(cwd)
    if (!existsMoved(file)) {
      console.log("보드가 없어 건너뛴다")
      return 0
    }
    const repo = mainCheckout(cwd)
    if (!auto && !values.show && !values["dry-run"]) {
      const code = await guardRound(boardRepo(cwd, file), values["not-main"])
      if (code) return code
      // 확인하는 사이 보드가 있는 저장소의 작업 폴더를 옮겼을 수 있다
      file = boardPath(cwd)
      // 확인이 느려도 회차는 30초를 온전히 쓴다
      start = Date.now()
    }
    // 저장소 이름을 못 읽으면 저장한 결과를 `후보 0` 으로 내지 않고 이유를 낸다
    if (values.show) origin(repo)
    const result = values.show
      ? { state: refreshStore(file, repo).read(), error: undefined, applied: undefined, skipped: undefined, busy: undefined, closed: undefined, checks: undefined }
      : await withRunDeadline(performance.now() + ROUND_MS, () => refresh(repo, file, auto, !!values["dry-run"], start + ROUND_MS, !!values.ask))
    if (auto && result.busy) return BUSY_EXIT
    if (auto && result.error) console.error(result.error)
    if (values.json) {
      const output = { ...result }
      if ("sync" in output) delete output.sync
      console.log(JSON.stringify(output))
    } else if (!auto && values.ask) {
      if (result.skipped || result.error) console.log("BOARD-REFRESH", result.skipped ?? result.error)
      const state = result.state ?? refreshStore(file, repo).read()
      console.log([...auditText(overview(repo, file, state, result.applied, !!values["dry-run"])), ...askLines(state, Date.now(), sentUnits(repo))].join("\n"))
    } else if (!auto) {
      console.log("BOARD-REFRESH", result.skipped ?? result.error ?? "후보 " + result.state?.candidates.length)
      const held = new Set(result.state ? questions(result.state, Date.now()).held : [])
      for (const line of result.closed ?? []) console.log("ISSUE-CLOSED", line)
      for (const line of values.show ? shownChecks(repo) : (result.checks ?? [])) console.log(line)
      if (result.state) for (const line of waitLines(repo, result.state)) console.log(line)
      const listed = result.state?.conditions
      if (listed)
        console.log(
          `조건으로 닫을 이슈 ${listed.rows.filter((one) => one.close).length}, 후보 ${listed.rows.filter((one) => !one.close).length}${listed.error ? `, 새 목록을 만들지 못했다: ${listed.error}` : ""}. orch board conditions 로 본다`,
        )
      for (const c of result.state?.candidates ?? []) {
        console.log(c.key, c.reason + (held.has(c) && c.at ? " · 마지막 확인 " + seen(c.at) : ""))
        for (const line of holdLines(c)) console.log(line)
      }
      for (const [key, r] of Object.entries({ ...result.state?.results, ...result.state?.tasks })) if (r.status !== "ok") console.log(key, r.reason, r.last?.state ?? "확인 전", seen(r.at))
    }
    return result.error || result.applied?.failed.length ? 1 : 0
  } catch (e) {
    if (auto && e instanceof Busy) return BUSY_EXIT
    console.error("board refresh:", (e as Error).message)
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
