import { createHash, randomUUID } from "node:crypto"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { acquireLock, releaseLock } from "../coordinator/events.ts"
import { terminalFactsOf } from "../coordinator/main-coordinator.ts"
import { atomicWrite, realPath, savedText } from "../fs.ts"
import { workFolderKey } from "../work-folder.ts"
import { stateFile } from "../state-layout.ts"
import { outsideFences } from "../spec/common-rules.ts"
import { changeFiles, ownedPaths, planDirectory, planReferences } from "../spec/dispatch-plan.ts"
import { readSpecFrontmatter } from "../spec/spec-frontmatter.ts"
import { autoStepNumberOf, boardIdOf, prRowOf, selectionsOf } from "../spec/spec.ts"
import { git } from "../git.ts"
import { objectOr } from "../../core/json.ts"
import { sizedByTodos } from "../../core/routing-candidates.ts"
import { backgroundWork, choicePrompt, readScreen, screenLines, screenRendered } from "../../core/screen.ts"
import { orcaJson } from "../orca.ts"
import { shQuote } from "../py.ts"
import { identity, sameIdentity } from "../process.ts"
import { isLive, LOST_WORKER, terminalGone } from "../worker/worker-state.ts"
import { launchHistory, recordHistory } from "./launch-history.ts"
import type { DocumentVersion, HistoricalDocument, LaunchHistory } from "./launch-history.schema.ts"
import { launchesAt, readLaunch } from "./launched.ts"
import { INPUT_SIZE_VERSION, parseWorkAssignments, type InputSize, type PendingStart, type RoutingAllocation, type SizeBucket, type WorkAssignment } from "./work-assignments.schema.ts"
import { livePath } from "../folder-paths.ts"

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
  return readFileSync(livePath(resolve(root, path.startsWith("~/") ? join(homedir(), path.slice(2)) : path)), "utf8")
}

// 파일 수를 확인하지 못한 지시서는 할 일 수만으로 등급을 정한다(core/routing-candidates.ts 의 sizedByTodos)
export function measureInput(...args: Parameters<typeof measureFiles>): InputSize {
  return sizedByTodos(measureFiles(...args))
}

function measureFiles(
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

export function workAssignments(repo: string): WorkAssignment[] {
  const text = savedText(stateFile(repo, "work-assignments.json"))
  return text === null ? [] : parseWorkAssignments(JSON.parse(text))
}

export async function withWorkAssignments<T>(repo: string, work: (rows: WorkAssignment[]) => T): Promise<T> {
  const lock = stateFile(repo, "work-assignments.lock")
  if (!(await acquireLock(lock, Date.now() + 5000))) throw new Error("최초 배정 기록 잠금 시간 초과")
  try {
    return work(workAssignments(repo))
  } finally {
    releaseLock(lock)
  }
}

async function update<T>(repo: string, change: (rows: WorkAssignment[]) => T): Promise<T> {
  return withWorkAssignments(repo, (rows) => {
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
  })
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
  const spec = specKey(repo, request.spec)
  const item = boardIdOf(text)?.id ?? request.boardItem
  const board = item ? { item, step: autoStepNumberOf(text), pr_row: prRowOf(text) } : null
  const same = (row: WorkAssignment) => row.branch === branch && row.spec === spec && JSON.stringify(row.board) === JSON.stringify(board)
  const continuation = !!(task || previous)
  const find = (rows: WorkAssignment[]) => {
    if (!continuation) return rows.find(same)
    const priorKey = assignedWorkId(repo, previous, task)
    // 작업 id 없는 옛 기록의 Task 는 시작이 확인될 때까지 표시의 task 로만 찾을 수 있다
    return rows.find((entry) => entry.work_id === priorKey) ?? (task ? rows.find((entry) => entry.pending?.task === task) : undefined)
  }
  return { spec, board, continuation, find }
}

// 배정 기록이 지시서를 가리키는 키. 저장소 기준 상대 경로이고 작업 폴더는 늘 .orch 로 적는다. 폴더를 옮겨도 같은 작업을 찾는다
const specKey = (repo: string, spec: string): string => workFolderKey(relative(realPath(repo), realPath(livePath(spec))))

// 저장한 지시서 키와 지금 경로가 같은 작업인지. 비교 전에 양쪽을 키 꼴로 맞춘다.
export function sameSpecKey(repo: string, storedSpec: string, specPath: string): boolean {
  return workFolderKey(normalize(storedSpec)) === specKey(repo, specPath)
}

// 다른 지시서를 같은 워크트리에 지금 띄우는 중인 작업. 터미널이 열리기 전이라 남은 터미널 검사가 보지 못한다.
// 띄우기가 끝난 표시는 세지 않는다. 확인하지 못한 표시 하나가 그 워크트리의 다른 일까지 막지 않게 한다
function startingHere(rows: WorkAssignment[], request: Request): WorkAssignment | undefined {
  if (request.remote) return undefined
  const worktree = realPath(request.worktree)
  return rows.find(({ pending }) => pending && !pending.receipt && !pending.remote && pending.worktree === worktree && ownerMayLive(pending.owner))
}

export async function claimAssignment(repo: string, request: Request, allocate?: (input: InputSize) => RoutingAllocation): Promise<AssignmentClaim | "pending" | undefined> {
  const { text, branch, at, task } = request
  const { spec, board, continuation, find } = requestedWork(repo, request)
  const owner = { pid: process.pid, identity: ownIdentity() }
  return update(repo, (rows) => {
    const row = find(rows)
    if (row?.pending || (!continuation && (row?.first_started_at || row?.dispatches.some((id) => !row.failed_dispatches?.includes(id))))) return "pending"
    if (startingHere(rows, request)) return "pending"
    const history = launchHistory(repo)
    const priorLaunches = launchesAt(repo, request.worktree)
    const earlierStart = [...history, ...priorLaunches].some(
      (old) => old.branch === branch && !!old.spec && sameSpecKey(repo, spec, old.spec) && !rows.some((record) => record.work_id === old.work_id || record.dispatches.includes(old.dispatch)),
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
// 오래됐고, 적은 띄우기가 살아 있지 않고, probe 가 그 시작의 dispatch 가 없다고 확인했을 때만 푼다.
// 번호가 있는 표시는 reconcileWaitingAssignments 가 정리한다. worker 목록에서 사라졌거나 그 Run 을 도는 루프가 없으면 남으므로, 같은 기준으로 오래되면 그 dispatch 를 조회해 정리한다.
// probe 와 조회는 잠금 밖에서 부르고, 푸는 순간 같은 표시인지 token 으로 다시 본다. 동시에 확인한 둘째 요청은 새 표시를 건드리지 못한다
export async function releaseStalePending(repo: string, request: Request, probe: StartProbe, now = Date.now()): Promise<PendingCheck> {
  const { find } = requestedWork(repo, request)
  const rows = workAssignments(repo)
  const row = find(rows)
  const pending = row?.pending
  const other = pending ? undefined : startingHere(rows, request)
  if (other) return { released: false, reason: `지시서 ${other.spec} 를 이 워크트리에 띄우는 중이다(pid ${other.pending?.owner?.pid}). 그 띄우기가 끝난 뒤 다시 부른다` }
  if (!row || !pending) return { released: false, reason: "이미 시작한 작업이다. Orca 실행과 이력을 먼저 확인한다" }
  const receipt = pending.receipt
  const since = `${pending.at} 에 부른 시작이 확인 중이다${receipt ? `. dispatch ${receipt.dispatch} 의 결과를 상주 루프가 정리할 때까지 기다린다` : ""}`
  if (pending.remote || request.remote) return { released: false, reason: `${since}. 원격 인스턴스의 시작이라 이 컴퓨터에서 확인하지 못한다. 그곳의 Orca 실행을 먼저 확인한다` }
  const until = Date.parse(pending.at) + STALE_START_MS
  if (!(now >= until)) {
    const when = Number.isNaN(until) ? "" : ` ${new Date(until).toISOString()} 뒤에 같은 명령을 다시 부르면 그 시작의 worker 가 있는지 확인하고 푼다.`
    return { released: false, reason: `${since}.${when} Orca 실행과 이력을 먼저 확인한다` }
  }
  if (ownerMayLive(pending.owner)) return { released: false, reason: `${since}. 그 띄우기(pid ${pending.owner?.pid})가 아직 돈다` }
  if (receipt) {
    const shown = showDispatch(receipt.dispatch)
    if (!shown.ok) return { released: false, reason: `${since}. 그 실행을 조회하지 못했다(${shown.error}). 조회가 되면 다시 부른다` }
    // Task 번호가 없는 영수증은 조회한 실행의 Task 로 판정한다. 그것도 모르면 끝났는지 모르는 실행이다
    const task = receipt.task || (typeof shown.row?.taskId === "string" && shown.row.taskId) || null
    const outcome = !shown.row ? "ended" : task ? startOutcome(shown.row, task, { timedOut: false }) : "unknown"
    const handles = shown.row ? terminalHandles(shown.row) : []
    return update(repo, (rows) => {
      const current = rows.find((entry) => entry.work_id === row.work_id)
      if (current?.pending?.token !== pending.token) return { released: false, reason: "확인하는 사이 그 시작의 표시가 정리됐다. 다시 부른다" }
      const settled = settleReceipt(repo, current, { ...receipt, task }, outcome)
      if (settled === "ended") return { released: true }
      return {
        released: false,
        reason: settled === "started" ? `dispatch ${receipt.dispatch} 가 이미 시작한 작업이다. Orca 실행과 이력을 먼저 확인한다` : unverified(pending.at, receipt.dispatch, handles),
      }
    })
  }
  const found = await probe(pending)
  if (!found.clear) return { released: false, reason: `${since}. ${found.reason}` }
  return update(repo, (rows) => {
    const current = rows.find((entry) => entry.work_id === row.work_id)
    if (current?.pending?.token !== pending.token || current.pending.receipt) return { released: false, reason: "확인하는 사이 다른 띄우기가 이 작업을 시작했다" }
    delete current.pending
    return { released: true }
  })
}

// 끝났는지 확인하지 못한 실행. 사람이 보고 푸는 방법을 함께 적는다. 실측에서 반납된 실행은 모두 exited 판정이라 반납한 뒤 다시 부르면 풀린다.
// worker-release 는 버려진 worker 의 살아 있는 터미널을 닫지 않고 retained 로 답해, 남은 터미널은 먼저 닫게 한다.
// terminal close 에는 worker-release 의 보호가 없어 누가 쓰는지 먼저 보게 한다. 소유한 터미널이 없는 실행도 retained 로 답하므로 그때도 한 번은 다시 부르게 한다
function unverified(at: string, dispatch: string, handles: string[]): string {
  const close = (handles.length ? handles.map(shQuote) : ["<터미널>"]).map((handle) => `\`orca terminal close --terminal ${handle}\``).join(", ")
  return (
    `${at} 에 부른 시작의 dispatch ${dispatch} 가 끝났는지 확인하지 못해 막는다. ` +
    `\`orca orchestration worker-show --dispatch ${dispatch} --full\` 로 상태와 터미널을 본다. 에이전트가 아직 일하거나 선택을 기다리면 그 실행을 이어 간다. ` +
    `끝난 것을 확인했는데 터미널이 남아 있으면, 다른 실행이 다시 쓰거나 사용자가 남긴 터미널이 아닌지 먼저 확인하고 ${close} 로 닫는다. ` +
    `그다음 \`orca orchestration worker-release --dispatch ${dispatch}\` 로 반납하고, 응답이 \`retained\` 여도 같은 명령을 한 번 다시 부른다. ` +
    `그래도 막히면 새 워크트리와 새 브랜치로 띄운다`
  )
}

type StartEvidence = { task: string | null; dispatch: string | null; startedAt: string | null }

function applyStart(row: WorkAssignment, evidence: StartEvidence): string {
  delete row.pending
  return recordStart(row, evidence)
}

// 실행의 시작이나 실패를 적는다. 표시는 건드리지 않는다
function recordStart(row: WorkAssignment, evidence: StartEvidence): string {
  row.last_settled_at = new Date().toISOString()
  if (evidence.task && !row.tasks.includes(evidence.task)) row.tasks.push(evidence.task)
  if (evidence.dispatch && !row.dispatches.includes(evidence.dispatch)) row.dispatches.push(evidence.dispatch)
  if (evidence.dispatch) {
    const failed = (row.failed_dispatches ?? []).filter((id) => id !== evidence.dispatch)
    if (!evidence.startedAt) failed.push(evidence.dispatch)
    if (failed.length) row.failed_dispatches = failed
    else delete row.failed_dispatches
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

// 결과를 기다리던 실행이 어떻게 됐는지. ended 는 시작하지 못하고 끝나 다시 띄워도 된다는 뜻이다. unknown 이면 두 번 띄우지 않게 표시를 남긴다
type StartOutcome = "started" | "ended" | "unknown"

function startOutcome(worker: WorkerRow | undefined, task: string, round: LookupRound, remote = false): StartOutcome {
  if (worker?.taskId !== task) return "unknown"
  const [dispatch, state] = [String(worker.dispatchStatus), String(worker.workerState)]
  if (["running", "completed"].includes(dispatch) || ["working", "ready", "succeeded"].includes(state)) return "started"
  // Orca 의 worker-abandon 은 dispatch 를 failed 로 함께 닫지만 에이전트는 멈추지 않는다. 그때는 끊긴 실행과 같이 화면을 본다
  if (["failed", "canceled"].includes(dispatch) && state !== "abandoned") return "ended"
  if (typeof worker.dispatchStatus !== "string" || isLive(worker) || !LOST_WORKER.has(state)) return "unknown"
  return objectOr(worker.projection).outcome === "succeeded" ? "started" : lostOutcome(worker, round, remote)
}

// 화면 읽기와 worker-show 를 기다리는 한도. 넘으면 모르는 것으로 본다. 루프가 끊긴 실행마다 오래 멈추지 않게 한다
const LOOKUP_MS = 10_000

// 한 틱의 조회. 한 번 시간을 넘기면 Orca 가 응답하지 않는 것으로 보고 나머지 조회를 다음 틱으로 미룬다.
// postponed 를 주면 앞 틱에서 시간을 넘긴 확인을 바로 하지 않고 거기에 모은다. 부른 쪽이 다른 확인을 모두 마친 뒤 since 가 이른 것부터 부른다.
// 한 터미널이 계속 시간을 넘겨도 그 뒤의 Run 과 저장소가 틱마다 미뤄지지 않게 한다
export type LookupRound = { timedOut: boolean; postponed?: { repo: string; root?: string; since: string; check: () => Promise<unknown> }[] }

// 끊긴 것으로 보이는 실행. Orca 가 배정만 버리고 에이전트는 계속 돌 수 있어 worker-state.ts 의 judge 처럼 화면을 본다.
// judge 와 달리 화면을 읽지 못하면 끊긴 것으로 보지 않는다. 다른 컴퓨터의 실행(server 칸이 있는 행도)은 터미널 칸이 비어 오고 여기서 화면을 볼 수 없어 늘 모르는 것이다.
// terminal_handle_stale 은 터미널이 없을 때도, 화면이 다시 로드될 때도 나온다. 끝난 근거가 따로 있을 때만 없는 것으로 본다.
// 화면이 일하는 중이 아니어도 사람의 선택이나 백그라운드 작업을 기다리면 이어서 일할 수 있어 끝난 것으로 보지 않는다.
// 화면을 알아보지 못하면(unknown) 에이전트가 없는 셸로 확인될 때만 끝난 것으로 본다. 하위 에이전트 목록이 길어 입력란이 밀렸거나 막 시작한 화면일 수 있다.
// 셸의 프롬프트가 ❯ 면 막 시작한 화면의 `❯ claude ...` 가 쓰다 만 입력란(draft)으로 읽혀 함께 확인한다
function lostOutcome(worker: WorkerRow, round: LookupRound, remote: boolean): StartOutcome {
  if (remote || worker.server !== undefined) return "unknown"
  const handles = terminalHandles(worker)
  // 터미널이 생기지 않은 dispatch 는 terminalState 가 null 이다(worker-pages.ts). 터미널이 남았는데 handle 을 모르면 화면을 볼 수 없다
  if (!handles.length && typeof worker.terminalState === "string" && worker.terminalState !== "released" && !terminalGone(worker)) return "unknown"
  let waiting = false
  for (const handle of handles) {
    if (round.timedOut) return "unknown"
    const read = orcaJson<unknown>(["terminal", "read", "--terminal", handle, "--screen"], { timeoutMs: LOOKUP_MS })
    if (!read.ok) {
      round.timedOut ||= !!read.timedOut
      if (read.rejected && read.error.startsWith("terminal_not_found")) continue
      if (read.rejected && read.error.startsWith("terminal_handle_stale") && (terminalGone(worker) || agentExited(worker, round))) continue
      return "unknown"
    }
    const result = objectOr(read.data)
    if (!screenRendered(result)) return "unknown"
    const lines = screenLines(result)
    const { state } = readScreen(lines)
    if (state === "working") return "started"
    if (state === "permission" || choicePrompt(lines) || backgroundWork(lines)) waiting = true
    else if ((state === "unknown" || state === "draft") && !shellOnly(handle, round)) waiting = true
  }
  return waiting ? "unknown" : "ended"
}

function terminalHandles(worker: WorkerRow): string[] {
  const given = [worker.agentTerminalHandle, objectOr(worker.resource).terminalHandle]
  return [...new Set(given.filter((handle): handle is string => typeof handle === "string" && handle !== ""))]
}

// 에이전트가 없는 셸로 확인된 터미널인가. 목록을 읽지 못했거나 잘렸거나 그 터미널이 없으면 확인하지 못한 것이다
function shellOnly(handle: string, round: LookupRound): boolean {
  const listed = orcaJson<Parameters<typeof terminalFactsOf>[0]>(["terminal", "list", "--limit", "10000"], { timeoutMs: LOOKUP_MS })
  if (!listed.ok) {
    round.timedOut ||= !!listed.timedOut
    return false
  }
  const facts = terminalFactsOf(listed.data)
  return typeof facts !== "string" && facts.get(handle)?.agent === false
}

// worker-show 의 observation.status 가 exited 인가. worker 목록의 행에는 이 칸이 없어 그 dispatch 를 조회한다
function agentExited(worker: WorkerRow, round: LookupRound): boolean {
  if (worker.observation !== undefined) return objectOr(worker.observation).status === "exited"
  const shown = showDispatch(String(worker.dispatchId))
  if (!shown.ok) round.timedOut ||= !!shown.timedOut
  return shown.ok && objectOr(shown.row?.observation).status === "exited"
}

// dispatch 하나를 worker 목록의 행 꼴로 읽는다. row 가 null 이면 이 컴퓨터의 Orca 에 그 dispatch 가 없다
function showDispatch(dispatch: string): { ok: true; row: WorkerRow | null } | { ok: false; error: string; timedOut?: boolean } {
  // 환경 변수가 고른 원격 Orca 에 없는 것은 이 컴퓨터에 없다는 뜻이 아니다(pending-start.ts 와 같다)
  const { ORCA_PAIRING_CODE: pairing, ORCA_ENVIRONMENT: environment } = process.env
  if (pairing || (environment && environment !== "local")) return { ok: false, error: "환경 변수가 원격 Orca 를 고른다" }
  const shown = orcaJson<unknown>(["orchestration", "worker-show", "--dispatch", dispatch], { timeoutMs: LOOKUP_MS })
  if (!shown.ok) return shown.rejected && shown.error.startsWith("dispatch_not_found") ? { ok: true, row: null } : { ok: false, error: shown.error, timedOut: shown.timedOut }
  const data = objectOr(shown.data)
  const [found, worker, terminal] = [objectOr(data.dispatch), objectOr(data.worker), objectOr(data.terminal)]
  if (found.id !== dispatch) return { ok: false, error: "worker-show 가 다른 dispatch 를 답했다" }
  return {
    ok: true,
    row: {
      dispatchId: found.id,
      taskId: found.taskId,
      dispatchStatus: found.status,
      workerState: worker.state,
      agentTerminalHandle: worker.agentTerminalHandle || found.assigneeHandle || terminal.handle,
      terminalState: terminal.state,
      resource: data.terminalResource,
      projection: data.projection,
      observation: data.observation,
    },
  }
}

// 영수증이 온 표시를 정리한다. 이력에 시작이 남아 있으면 outcome 보다 앞선다. unknown 이면 아무것도 바꾸지 않는다
function settleReceipt(repo: string, row: WorkAssignment, receipt: LaunchHistory, outcome: StartOutcome): StartOutcome {
  const task = receipt.task ?? null
  const recorded = launchHistory(repo).some((entry) => entry.dispatch === receipt.dispatch && (!task || !entry.task || entry.task === task) && entry.work_id === row.work_id)
  const settled = recorded ? "started" : outcome
  if (settled === "unknown") return settled
  if (settled === "started" && !recorded) recordHistory(repo, receipt)
  applyStart(row, { task, dispatch: receipt.dispatch, startedAt: settled === "started" ? receipt.at : null })
  return settled
}

// 한 틱에 여러 Run 과 저장소를 정리하면 같은 round 를 넘긴다
export async function reconcileWaitingAssignments(repo: string, run: string, readWorkers: (run: string) => WorkerList, round: LookupRound = { timedOut: false }): Promise<void> {
  const pending = workAssignments(repo).flatMap((row) => {
    const current = row.pending
    const receipt = current?.receipt
    return current && receipt && (!receipt.run || receipt.run === run) ? [{ workId: row.work_id, current, receipt }] : []
  })
  if (!pending.length) return
  const workers = readWorkers(run)
  if (!workers.ok) throw new Error(workers.error)
  const byDispatch = new Map(workers.rows.map((row) => [row.dispatchId, row]))
  // 화면을 읽을 수 있어 잠금을 잡기 전에 정한다. 목록에 없는 실행은 여기서 풀지 않는다(releaseStalePending)
  const settle = async (entries: typeof pending, roundOf: (current: PendingStart) => LookupRound) => {
    const judged = entries.flatMap((entry) => {
      const { task, dispatch } = entry.receipt
      if (!task) return []
      const lookups = roundOf(entry.current)
      const looked = !lookups.timedOut
      const outcome = startOutcome(byDispatch.get(dispatch), task, lookups, entry.current.remote)
      return [{ ...entry, outcome, looked, timedOut: lookups.timedOut }]
    })
    await update(repo, (rows) => {
      for (const { workId, current, receipt, outcome, looked, timedOut } of judged) {
        const row = rows.find((entry) => entry.work_id === workId && entry.pending?.token === current.token)
        if (!row) continue
        settleReceipt(repo, row, receipt, outcome)
        if (!row.pending || !looked) continue
        if (timedOut) row.pending.lookup_timed_out_at = new Date().toISOString()
        else delete row.pending.lookup_timed_out_at
      }
    })
    return judged
  }
  // 앞 틱에서 시간을 넘긴 표시는 조회 없이 정할 수 있을 때만 여기서 정리하고, 조회는 나머지를 모두 마친 뒤에 한다
  const judged = await settle(pending, (current) => (current.lookup_timed_out_at ? { timedOut: true } : round))
  const late = judged.flatMap((entry) => {
    const since = entry.current.lookup_timed_out_at
    return since && entry.outcome === "unknown" ? [{ repo, root: process.env.ORCH_DIR, since, check: () => settle([entry], () => round) }] : []
  })
  if (round.postponed) round.postponed.push(...late)
  else await checkPostponed(late, round, (entry) => entry.check())
}

// 뒤로 보낸 확인을 시간을 넘긴 지 오래된 것부터 한다. 이번 틱에 하나라도 시간을 넘기면 나머지는 다음 틱으로 미룬다
export async function checkPostponed(postponed: NonNullable<LookupRound["postponed"]>, round: LookupRound, check: (entry: (typeof postponed)[number]) => Promise<unknown>): Promise<void> {
  for (const entry of postponed.toSorted((a, b) => a.since.localeCompare(b.since))) {
    if (round.timedOut) return
    await check(entry)
  }
}

export async function recoverAssignment(
  repo: string,
  match: { spec: string | null; branch: string | null; worktree: string; task: string | null; dispatch: string; at: string },
): Promise<string | undefined> {
  // 시작 실패로 적은 실행이 돌고 있으면 시작한 것으로 고친다. 그 사이 다시 띄우는 중이면 새 표시는 그 띄우기의 것이라 남긴다
  const failed = (row: WorkAssignment) => !!row.failed_dispatches?.includes(match.dispatch)
  if (workAssignments(repo).some(failed)) {
    return update(repo, (rows) => {
      const row = rows.find(failed)
      return row ? recordStart(row, { task: match.task, dispatch: match.dispatch, startedAt: match.at }) : assignedWorkId(repo, match.dispatch)
    })
  }
  if (!match.spec || !match.branch || !match.task) return undefined
  const spec = specKey(repo, match.spec)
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
