import { createHash, randomUUID } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { atomicWrite, realPath, savedText } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { outsideFences } from "../spec/common-rules.ts"
import { changeFiles, ownedPaths, planDirectory, planReferences } from "../spec/dispatch-plan.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { autoStepNumberOf, boardIdOf, prRowOf, selectionsOf } from "../spec/spec.ts"
import { git } from "../git.ts"
import { identity, sameIdentity } from "../process.ts"
import { launchHistory, recordHistory } from "./launch-history.ts"
import type { DocumentVersion, HistoricalDocument, LaunchHistory } from "./launch-history.schema.ts"
import { launchesAt, readLaunch } from "./launched.ts"
import type { RoutingAllocation } from "../usage/routing-allocation.ts"

export const INPUT_SIZE_VERSION = 1
export type SizeBucket = "small" | "medium" | "large"
export type InputSize = {
  version: typeof INPUT_SIZE_VERSION
  todo_count: number | null
  owned_file_count: number | null
  planned_file_count: number | null
  bucket: SizeBucket | null
  sources: { spec?: DocumentVersion; plan?: DocumentVersion[]; plan_linked?: boolean; initial_dispatch?: string }
  reason?: string
}

export function unmeasured(reason: string): InputSize {
  return { version: INPUT_SIZE_VERSION, todo_count: null, owned_file_count: null, planned_file_count: null, bucket: null, sources: {}, reason }
}

export function inputBucket(todos: number, files: number): SizeBucket {
  if (todos <= 4 && files <= 8) return "small"
  if (todos <= 5 && files <= 12) return "medium"
  return "large"
}

export function hashDocument(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function fileName(raw: string, root: string): string | null {
  const value = raw.trim().replace(/:\d+(?:-\d+)?$/, "")
  if (!value || /[<>*?{}]|:\/\//.test(value)) return null
  const name = relative(root, resolve(root, value))
  return name && name !== ".." && !name.startsWith("../") ? name : null
}

function planFiles(root: string, dir: string, read: (path: string) => string): { files: Set<string>; evidence: DocumentVersion[] } {
  const evidence: DocumentVersion[] = []
  const capture = (path: string): string => {
    const text = read(path)
    evidence.push({ path, sha256: hashDocument(text) })
    return text
  }
  const index = JSON.parse(capture(join(dir, "index.json")))
  if (!Array.isArray(index.phases) || index.total_phases !== index.phases.length) throw new Error("plan_index_incomplete")
  const files = new Set<string>()
  const names = new Set<string>()
  for (const phase of index.phases) {
    const name = phase?.file
    if (typeof name !== "string" || basename(name) !== name || !/^phase[^/]*\.md$/.test(name) || names.has(name)) throw new Error("plan_index_incomplete")
    names.add(name)
    const text = capture(join(dir, name))
    if (!outsideFences(text.split(/\r?\n/)).some((line) => /^#{2,6}\s+(?:변경 파일|Critical Files)\s*$/.test(line))) throw new Error("plan_files_missing")
    for (const raw of changeFiles(text)) {
      const file = fileName(raw, root)
      if (!file || raw.endsWith("/")) throw new Error("plan_files_invalid")
      files.add(file)
    }
  }
  return { files, evidence }
}

function readDocument(root: string, path: string): string {
  return readFileSync(resolve(root, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path), "utf8")
}

export function measureInput(
  root: string,
  spec: string,
  text: string,
  read = (path: string) => readDocument(root, path),
  fileKind = (path: string): "file" | "directory" | undefined => {
    const info = statSync(join(root, path), { throwIfNoEntry: false })
    return info?.isFile() ? "file" : info?.isDirectory() ? "directory" : undefined
  },
): InputSize {
  const result = unmeasured("spec_unmeasurable")
  result.sources.spec = { path: spec, sha256: hashDocument(text) }
  const doc = readSpecFrontmatter(text)
  const lines = (doc.format === "frontmatter" ? doc.body : text).split(/\r?\n/)
  const visible = outsideFences(lines)
  const start = visible.findIndex((line) => /^##\s+할 일\s*#*\s*$/.test(line))
  if (start >= 0) {
    const end = visible.findIndex((line, i) => i > start && /^#{1,2}\s/.test(line))
    result.todo_count = visible.slice(start + 1, end < 0 ? undefined : end).filter((line) => /^(?:\d+[.)]|[-*+])\s+/.test(line)).length
  }
  if (doc.format === "invalid") return result
  const candidates = new Map<string, string>()
  for (const path of planReferences(text).keys()) {
    const dir = planDirectory(path)
    const absolute = resolve(root, dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir)
    if (!candidates.has(absolute)) candidates.set(absolute, dir)
  }
  const dirs = [...candidates.values()]
  result.sources.plan_linked = dirs.length > 0
  if (dirs.length > 1) return { ...result, reason: "plan_ambiguous" }
  let planned: Set<string> | null = null
  if (dirs.length === 1) {
    try {
      const measured = planFiles(root, dirs[0], read)
      planned = measured.files
      result.planned_file_count = planned.size
      result.sources.plan = measured.evidence
    } catch {
      return { ...result, reason: "plan_unverified" }
    }
  }
  const owned = new Set<string>()
  const declarations = ownedPaths(lines, doc)
  if (doc.format === "legacy" && !declarations.length && !visible.some((line) => /^\s*(?:[-*]\s+)?담당:/.test(line))) return result
  if (doc.format === "frontmatter" && !doc.meta.paths) return result
  for (const [raw] of declarations) {
    const directoryGlob = raw.endsWith("/**")
    const name = fileName(directoryGlob ? raw.slice(0, -2) : raw, root)
    if (!name) return { ...result, reason: "scope_unverified" }
    const kind = fileKind(name)
    if (!directoryGlob && (kind === "file" || (!kind && !raw.endsWith("/")))) {
      owned.add(name)
      continue
    }
    const covered = [...(planned ?? [])].filter((file) => file.startsWith(`${name}/`))
    if (!covered.length) return { ...result, reason: "scope_unverified" }
    for (const file of covered) owned.add(file)
  }
  result.owned_file_count = owned.size
  if (result.todo_count === null) return result
  const { reason: _reason, ...measured } = result
  return { ...measured, bucket: inputBucket(result.todo_count, Math.max(owned.size, planned?.size ?? 0)) }
}

export type WorkAssignment = {
  work_id: string
  first_requested_at: string
  first_started_at?: string
  first_dispatch?: string
  task_row: string | null
  branch: string
  spec: string
  board: { item: string; step: number | null; pr_row: number | null } | null
  input_size: InputSize
  allocation?: RoutingAllocation
  tasks: string[]
  dispatches: string[]
  failed_dispatches?: string[]
  last_settled_at?: string
  pending?: PendingStart
}
// owner 는 이 표시를 적은 띄우기 프로세스다. remote 는 원격에서 시작해 이 컴퓨터의 Orca 로는 확인하지 못하는 시작이다. 옛 표시에는 둘 다 없다
type PendingStart = {
  token: string
  worktree: string
  at: string
  prior_dispatches: string[]
  task: string | null
  receipt?: LaunchHistory
  owner?: { pid: number; identity: string | null }
  remote?: true
}

export function workAssignments(repo: string): WorkAssignment[] {
  const text = savedText(stateFile(repo, "work-assignments.json"))
  if (text === null) return []
  const rows: unknown = JSON.parse(text)
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row.work_id !== "string" || !Array.isArray(row.tasks) || !Array.isArray(row.dispatches))) throw new Error("최초 배정 기록 형식 오류")
  return rows
}

async function update<T>(repo: string, change: (rows: WorkAssignment[]) => T): Promise<T> {
  const lock = stateFile(repo, "work-assignments.lock")
  if (!(await acquireLock(lock, Date.now() + 5000))) throw new Error("최초 배정 기록 잠금 시간 초과")
  try {
    const rows = workAssignments(repo)
    const result = change(rows)
    stateFile(repo, "work-assignments.json").write((file) => {
      try {
        writeFileSync(file, "[]\n", { flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      atomicWrite(file, JSON.stringify(rows, null, 2) + "\n")
    })
    return result
  } finally {
    releaseLock(lock)
  }
}

export function assignedWorkId(repo: string, dispatch: string | null, task: string | null = null): string | undefined {
  const linked = workAssignments(repo).filter(
    (row) => (!!dispatch && (row.dispatches.includes(dispatch) || row.pending?.receipt?.dispatch === dispatch)) || (!!task && (row.tasks.includes(task) || row.pending?.receipt?.task === task)),
  )
  if (linked.length) return linked.length === 1 ? linked[0].work_id : undefined
  if (!dispatch) return undefined
  return readLaunch(repo, dispatch)?.work_id ?? launchHistory(repo).find((row) => row.dispatch === dispatch)?.work_id
}

type Request = {
  spec: string
  text: string
  worktree: string
  branch: string
  task: string | null
  previous: string | null
  at: string
  boardItem?: string | null
  remote?: boolean
}
export type AssignmentClaim = { work_id: string; token: string; allocation?: RoutingAllocation }

function requestedWork(repo: string, request: Request) {
  const { text, branch, task, previous } = request
  const spec = relative(realPath(repo), realPath(request.spec))
  const item = boardIdOf(text)?.id ?? request.boardItem
  const board = item ? { item, step: autoStepNumberOf(text), pr_row: prRowOf(text) } : null
  const same = (row: WorkAssignment) => row.branch === branch && row.spec === spec && JSON.stringify(row.board) === JSON.stringify(board)
  const continuation = !!(task || previous)
  const find = (rows: WorkAssignment[]) => {
    if (!continuation) return rows.find(same)
    const priorKey = assignedWorkId(repo, previous, task)
    return rows.find((entry) => entry.work_id === priorKey)
  }
  return { spec, board, continuation, find }
}

export async function claimAssignment(repo: string, request: Request, allocate?: (input: InputSize) => RoutingAllocation): Promise<AssignmentClaim | "pending" | undefined> {
  const { text, branch, at, task } = request
  const { spec, board, continuation, find } = requestedWork(repo, request)
  const owner = { pid: process.pid, identity: ownIdentity() }
  return update(repo, (rows) => {
    const row = find(rows)
    if (row?.pending || (!continuation && (row?.first_started_at || row?.dispatches.some((id) => !row.failed_dispatches?.includes(id))))) return "pending"
    const history = launchHistory(repo)
    const priorLaunches = launchesAt(repo, request.worktree)
    const earlierStart = [...history, ...priorLaunches].some(
      (old) =>
        old.branch === branch &&
        !!old.spec &&
        relative(realPath(repo), realPath(old.spec)) === spec &&
        !rows.some((record) => record.work_id === old.work_id || record.dispatches.includes(old.dispatch)),
    )
    const target: WorkAssignment = row ?? {
      work_id: randomUUID(),
      first_requested_at: at,
      task_row: selectionsOf(text)[0]?.row ?? null,
      branch,
      spec,
      board,
      tasks: [],
      dispatches: [],
      input_size: continuation || earlierStart ? unmeasured("first_dispatch_unverified") : measureInput(request.worktree, spec, text),
    }
    if (!row) {
      if (allocate) target.allocation = allocate(target.input_size)
      rows.push(target)
    }
    const token = randomUUID()
    target.pending = {
      token,
      worktree: realPath(request.worktree),
      at,
      task,
      owner,
      ...(request.remote ? { remote: true as const } : {}),
      prior_dispatches: [...new Set([...priorLaunches, ...history.filter((row) => realPath(row.worktree) === realPath(request.worktree))].map((row) => row.dispatch))],
    }
    return { work_id: target.work_id, token, ...(target.allocation ? { allocation: target.allocation } : {}) }
  })
}

// 시작을 확인하지 못한 표시를 풀 수 있는 나이. 자리를 얻은 뒤의 준비(30분)와 worker-start 두 번(20분)이 끝나고도 남는 시간이다.
// 그보다 이르면 부르는 쪽이 죽었어도 Orca 가 아직 dispatch 를 만드는 중일 수 있다
export const STALE_START_MS = 60 * 60_000

// 같은 작업의 시작을 막는 이유. released 면 표시를 풀었으니 다시 배정할 수 있다
export type PendingCheck = { released: true } | { released: false; reason: string }
export type StartProbe = (pending: Pick<PendingStart, "worktree" | "prior_dispatches">) => Promise<{ clear: true } | { clear: false; reason: string }>

function ownIdentity(): string | null {
  try {
    return identity(process.pid)
  } catch {
    return null
  }
}

// 표시를 적은 띄우기가 아직 살아 있을 수 있는지. 프로세스를 확인하지 못하면 살아 있는 것으로 본다
function ownerMayLive(owner: PendingStart["owner"]): boolean {
  if (!owner) return false
  try {
    const now = identity(owner.pid)
    return now !== null && (owner.identity === null || sameIdentity(owner.identity, now))
  } catch {
    return true
  }
}

// worker-start 가 시간 초과나 JSON 없는 오류로 끝나거나 띄우기가 도중에 죽어, dispatch 번호 없이 남은 표시를 푼다.
// 오래됐고, 적은 띄우기가 살아 있지 않고, probe 가 그 시작의 dispatch 가 없다고 확인했을 때만 푼다. 번호가 있는 표시는 reconcileWaitingAssignments 가 정리한다.
// probe 는 잠금 밖에서 부르고, 푸는 순간 같은 표시인지 token 으로 다시 본다. 동시에 확인한 둘째 요청은 새 표시를 건드리지 못한다
export async function releaseStalePending(repo: string, request: Request, probe: StartProbe, now = Date.now()): Promise<PendingCheck> {
  const { find } = requestedWork(repo, request)
  const row = find(workAssignments(repo))
  const pending = row?.pending
  if (!row || !pending) return { released: false, reason: "이미 시작한 작업이다. Orca 실행과 이력을 먼저 확인한다" }
  const since = `${pending.at} 에 부른 시작이 확인 중이다`
  if (pending.receipt) return { released: false, reason: `${since}. dispatch ${pending.receipt.dispatch} 의 결과를 상주 루프가 정리할 때까지 기다린다` }
  if (pending.remote || request.remote) return { released: false, reason: `${since}. 원격 인스턴스의 시작이라 이 컴퓨터에서 확인하지 못한다. 그곳의 Orca 실행을 먼저 확인한다` }
  const until = Date.parse(pending.at) + STALE_START_MS
  if (!(now >= until)) {
    const when = Number.isNaN(until) ? "" : ` ${new Date(until).toISOString()} 뒤에 같은 명령을 다시 부르면 그 시작의 worker 가 있는지 확인하고 푼다.`
    return { released: false, reason: `${since}.${when} Orca 실행과 이력을 먼저 확인한다` }
  }
  if (ownerMayLive(pending.owner)) return { released: false, reason: `${since}. 그 띄우기(pid ${pending.owner?.pid})가 아직 돈다` }
  const found = await probe(pending)
  if (!found.clear) return { released: false, reason: `${since}. ${found.reason}` }
  return update(repo, (rows) => {
    const current = rows.find((entry) => entry.work_id === row.work_id)
    if (current?.pending?.token !== pending.token || current.pending.receipt) return { released: false, reason: "확인하는 사이 다른 띄우기가 이 작업을 시작했다" }
    delete current.pending
    return { released: true }
  })
}

type StartEvidence = { task: string | null; dispatch: string | null; startedAt: string | null }

function applyStart(row: WorkAssignment, evidence: StartEvidence): string {
  delete row.pending
  row.last_settled_at = new Date().toISOString()
  if (evidence.task && !row.tasks.includes(evidence.task)) row.tasks.push(evidence.task)
  if (evidence.dispatch && !row.dispatches.includes(evidence.dispatch)) row.dispatches.push(evidence.dispatch)
  if (evidence.dispatch && !evidence.startedAt) {
    row.failed_dispatches ??= []
    if (!row.failed_dispatches.includes(evidence.dispatch)) row.failed_dispatches.push(evidence.dispatch)
  }
  if (evidence.dispatch && evidence.startedAt && !row.first_started_at && row.input_size.reason !== "first_dispatch_unverified") {
    row.first_started_at = evidence.startedAt
    row.first_dispatch = evidence.dispatch
  }
  return row.work_id
}

export async function settleAssignment(repo: string, claim: AssignmentClaim, evidence: StartEvidence): Promise<string | undefined> {
  return update(repo, (rows) => {
    const row = rows.find((entry) => entry.work_id === claim.work_id)
    if (!row || row.pending?.token !== claim.token) return undefined
    return applyStart(row, evidence)
  })
}

export async function rememberAssignmentReceipt(repo: string, claim: AssignmentClaim, receipt: LaunchHistory): Promise<void> {
  if (!receipt.task) return
  await update(repo, (rows) => {
    const row = rows.find((entry) => entry.work_id === claim.work_id)
    if (row?.pending?.token === claim.token) row.pending.receipt = { ...receipt, work_id: row.work_id }
  })
}

type WorkerRow = Record<string, unknown>
type WorkerList = { ok: true; rows: WorkerRow[] } | { ok: false; error: string }

export async function reconcileWaitingAssignments(repo: string, run: string, readWorkers: (run: string) => WorkerList): Promise<void> {
  const pending = workAssignments(repo).flatMap((row) => {
    const current = row.pending
    const receipt = current?.receipt
    return current && receipt && (!receipt.run || receipt.run === run) ? [{ workId: row.work_id, current, receipt }] : []
  })
  if (!pending.length) return
  const workers = readWorkers(run)
  if (!workers.ok) throw new Error(workers.error)
  const byDispatch = new Map(workers.rows.map((row) => [row.dispatchId, row]))
  await update(repo, (rows) => {
    const history = new Map(launchHistory(repo).map((row) => [row.dispatch, row]))
    for (const { workId, current, receipt } of pending) {
      const row = rows.find((entry) => entry.work_id === workId && entry.pending?.token === current.token)
      if (!row || !receipt.task) continue
      const worker = byDispatch.get(receipt.dispatch)
      const saved = history.get(receipt.dispatch)
      const recordedStart = saved?.task === receipt.task && saved.work_id === workId
      const matches = worker?.taskId === receipt.task
      const started = recordedStart || (matches && (["running", "completed"].includes(String(worker.dispatchStatus)) || ["working", "ready", "succeeded"].includes(String(worker.workerState))))
      const ended = matches && ["failed", "canceled"].includes(String(worker.dispatchStatus))
      if (!started && !ended) continue
      if (started && !recordedStart) recordHistory(repo, receipt)
      applyStart(row, { task: receipt.task, dispatch: receipt.dispatch, startedAt: started ? receipt.at : null })
    }
  })
}

export async function recoverAssignment(
  repo: string,
  match: { spec: string | null; branch: string | null; worktree: string; task: string | null; dispatch: string; at: string },
): Promise<string | undefined> {
  if (!match.spec || !match.branch || !match.task) return undefined
  const spec = relative(realPath(repo), realPath(match.spec))
  const candidates = workAssignments(repo).filter(
    (row) =>
      row.branch === match.branch &&
      row.spec === spec &&
      row.pending?.worktree === realPath(match.worktree) &&
      row.pending.at <= match.at &&
      !row.pending.prior_dispatches.includes(match.dispatch) &&
      (!row.pending.task || row.pending.task === match.task) &&
      (!row.pending.receipt || row.pending.receipt.dispatch === match.dispatch),
  )
  const row = candidates.length === 1 ? candidates[0] : undefined
  if (!row?.pending) return assignedWorkId(repo, match.dispatch)
  return settleAssignment(repo, { work_id: row.work_id, token: row.pending.token }, { task: match.task, dispatch: match.dispatch, startedAt: match.at })
}

function readHistorical(repo: string, document: HistoricalDocument): string {
  if ("commit" in document) {
    if (!/^[a-f0-9]{40}$/.test(document.commit) || isAbsolute(document.path) || !fileName(document.path, repo)) throw new Error("문서 버전 형식 오류")
    const found = git(repo, ["cat-file", "blob", `${document.commit}:${document.path}`])
    if (found.code !== 0) throw new Error("문서 버전 조회 실패")
    return found.stdout
  }
  const text = readDocument(repo, document.path)
  if (hashDocument(text) !== document.sha256) throw new Error("문서 해시 불일치")
  return text
}

export function restoreFirstInput(repo: string, first: LaunchHistory | undefined): InputSize {
  if (!first) return unmeasured("first_dispatch_unverified")
  const proof = first.first_input
  if (!proof || proof.dispatch !== first.dispatch || proof.version !== INPUT_SIZE_VERSION) return unmeasured("initial_version_missing")
  if (typeof proof.plan_linked !== "boolean") return unmeasured("plan_link_unknown")
  if (proof.source === "counts") {
    const { todo_count, owned_file_count, planned_file_count } = proof
    const counted = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0
    if (proof.owned_rule !== "declared-files" || !counted(todo_count) || !counted(owned_file_count) || (proof.plan_linked ? !counted(planned_file_count) : planned_file_count !== null)) {
      return unmeasured("initial_counts_unverified")
    }
    return {
      version: INPUT_SIZE_VERSION,
      todo_count,
      owned_file_count,
      planned_file_count,
      bucket: inputBucket(todo_count, Math.max(owned_file_count, planned_file_count ?? 0)),
      sources: { plan_linked: proof.plan_linked, initial_dispatch: first.dispatch },
    }
  }
  try {
    const text = readHistorical(repo, proof.spec)
    const readPlan = (path: string) => {
      const document = proof.plan.find((file) => normalize(file.path) === normalize(path))
      if (!document) throw new Error("계획 버전 누락")
      return readHistorical(repo, document)
    }
    const result = measureInput(repo, proof.spec.path, text, readPlan, (path) => {
      if (!("commit" in proof.spec)) return undefined
      const kind = git(repo, ["cat-file", "-t", `${proof.spec.commit}:${path}`]).stdout.trim()
      return kind === "blob" ? "file" : kind === "tree" ? "directory" : undefined
    })
    if (result.sources.plan_linked !== proof.plan_linked) return unmeasured("plan_link_unknown")
    return result.reason === "plan_unverified" ? unmeasured("document_version_unverified") : result
  } catch {
    return unmeasured("document_version_unverified")
  }
}

export function workLineage(
  opener: LaunchHistory,
  rows: LaunchHistory[],
  assignments: WorkAssignment[],
): {
  rows: LaunchHistory[]
  first?: LaunchHistory
  assignment?: WorkAssignment
  complete: boolean
} {
  const assignment = assignments.find((entry) => entry.work_id === opener.work_id || entry.dispatches.includes(opener.dispatch) || (!!opener.task && entry.tasks.includes(opener.task)))
  const sameWork = (row: LaunchHistory) => assignment && (row.work_id === assignment.work_id || assignment.dispatches.includes(row.dispatch) || (!!row.task && assignment.tasks.includes(row.task)))
  const byDispatch = new Map(rows.map((row) => [row.dispatch, row]))
  const byParent = new Map<string, LaunchHistory[]>()
  const byTask = new Map<string, LaunchHistory[]>()
  for (const row of rows) {
    if (row.retry_of) {
      const children = byParent.get(row.retry_of) ?? []
      children.push(row)
      byParent.set(row.retry_of, children)
    }
    if (row.task) {
      const taskRows = byTask.get(row.task) ?? []
      taskRows.push(row)
      byTask.set(row.task, taskRows)
    }
  }
  const members = new Set<string>()
  const tasks = new Set<string>()
  const related: LaunchHistory[] = []
  let complete = true
  const remaining = [opener, ...rows.filter(sameWork)]
  while (remaining.length) {
    const row = remaining.pop()!
    if (members.has(row.dispatch)) continue
    if (opener.work_id && row.work_id && row.work_id !== opener.work_id) {
      complete = false
      continue
    }
    members.add(row.dispatch)
    related.push(row)
    if (row.retry_of) {
      const parent = byDispatch.get(row.retry_of)
      if (parent) remaining.push(parent)
      else if (!assignment?.failed_dispatches?.includes(row.retry_of)) complete = false
    }
    for (const child of byParent.get(row.dispatch) ?? []) remaining.push(child)
    if (row.task && !tasks.has(row.task)) {
      tasks.add(row.task)
      for (const sibling of byTask.get(row.task) ?? []) remaining.push(sibling)
    }
  }
  related.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const roots = related.filter((row) => !row.retry_of)
  const first = assignment ? related.find((row) => row.dispatch === assignment.first_dispatch) : roots.length === 1 && roots[0].task ? roots[0] : undefined
  complete &&= !!first && (assignment ? !!assignment.first_started_at && !assignment.pending : roots.length === 1 && (related.length > 1 || !!first?.first_input))
  return { rows: related, assignment, first, complete }
}
