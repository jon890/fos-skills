// 브랜치의 워크트리와 그 워크트리의 worker-list 행 찾기 한 벌이다.
// 사용처: notify-conflicts.ts(충돌한 PR 의 worker 에게 알리기), orch-loop.ts(체크가 실패한 PR 의 worker 에게 알리기),
// orch-doctor.ts(--run 의 worker 판정은 workerRows, Orca 형식 점검은 missingRowKeys 를 쓴다),
// board-handoff.ts 의 --return(stopWorker 로 그 항목의 일하는 worker 를 멈춘다).

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject, objectOr } from "../../core/json.ts"
import { LIVE_DISPATCH } from "../../core/workers.ts"
import { LIVE_WORKER } from "./worker-state.ts"
import { readWorkers, workerPage } from "./worker-pages.ts"
import type { PageRequest, WorkerMemory, WorkerPage } from "./worker-pages.ts"
import { writeBoard } from "../board/board-file.ts"
import { git } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { closeTerminal, orcaBin, orcaJson } from "../orca.ts"
import type { RunOptions } from "../proc.ts"

type Json = Record<string, unknown>

// orch 가 worker-list 행에서 읽는 키. `resource.` 는 그 안의 키다. Orca 출력 형식이 바뀌어 하나라도 빠지면 판정이 조용히 빈 값이 된다
// (2026-11-02 줄인 보기 전환으로 하루 동안 중복 띄우기, 정리 누락, 질문 놓침). orch-doctor 가 ORCA-SHAPE 로 알린다
export const ROW_KEYS = ["dispatchId", "taskId", "dispatchStatus", "workerState", "agentTerminalHandle", "resource.worktreeId", "resource.ownershipState"] as const

// 행에 없는 ROW_KEYS. 값이 null 인 것은 있는 것으로 본다(끝난 dispatch 의 터미널 handle 처럼 비어 있을 수 있다)
export function missingRowKeys(row: Json): string[] {
  return ROW_KEYS.filter((key) => {
    const [head, tail] = key.split(".")
    return tail === undefined ? !(head in row) : !(tail in objectOr(row[head]))
  })
}

// requireShape 가 목록 실패로 보는 행. dispatchId 나 dispatchStatus 가 없으면 끝났는지 알 수 없어 실패다.
// 끝난 dispatch(dispatchStatus 가 LIVE_DISPATCH 밖이고 workerState 가 LIVE_WORKER 밖)는 키가 빠져도 실패로 보지 않는다.
// Orca 는 끝난 옛 dispatch 의 resource 를 null 로 낸다(2026-12-14 실측: 143행 가운데 46행). 자동 진행과 세션 마무리는 살아 있는 행으로만 판정한다
export function brokenRow(row: Json): boolean {
  if (!row.dispatchId || typeof row.dispatchStatus !== "string") return true
  const live = LIVE_DISPATCH.has(row.dispatchStatus) || LIVE_WORKER.has(String(row.workerState ?? ""))
  return live && missingRowKeys(row).length > 0
}

const wellShaped = (rows: readonly unknown[]): boolean => rows.every((row) => isObject(row) && !brokenRow(row))
const SHAPE_ERROR = "worker-list 의 worker 목록이나 필수 키가 올바르지 않다"

// {브랜치: 워크트리 경로}.
export function worktreePaths(repo: string): Map<string, string> {
  const done = git(repo, ["worktree", "list", "--porcelain"])
  const paths = new Map<string, string>()
  let path: string | null = null
  for (const line of done.code === 0 ? done.stdout.split("\n") : []) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length)
    else if (line.startsWith("branch refs/heads/") && path) paths.set(line.slice("branch refs/heads/".length), path)
  }
  return paths
}

// rebase 중인 워크트리가 옮기고 있는 브랜치. 그동안 git 은 워크트리 목록에 브랜치 대신 detached 를 낸다. rebase 중이 아니면 null 이다
function rebasingRef(path: string): string | null {
  const read = (file: string): string | null => {
    try {
      return readFileSync(file, "utf8").trim()
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EISDIR"].includes(String((error as NodeJS.ErrnoException).code))) return null
      throw error
    }
  }
  const dotGit = join(path, ".git")
  const linked = read(dotGit)
  const gitDir = linked === null ? dotGit : resolve(path, linked.replace(/^gitdir: /, ""))
  return read(join(gitDir, "rebase-merge/head-name")) ?? read(join(gitDir, "rebase-apply/head-name"))
}

// 그 브랜치를 연 워크트리와 그 HEAD. 없으면 found 가 null 이다. worktreePaths 와 달리 목록을 읽지 못한 것을 없는 것과 구분하고, 그 브랜치를 rebase 중인 워크트리도 찾는다
export function branchWorktree(repo: string, branch: string): { ok: true; found: { path: string; head: string; rebasing: boolean } | null } | { ok: false; error: string } {
  const done = git(repo, ["worktree", "list", "--porcelain"])
  if (done.code !== 0) return { ok: false, error: done.stderr.trim() || `git worktree list 종료 코드 ${done.code}` }
  for (const block of done.stdout.split("\n\n")) {
    const rows = block.split("\n")
    const field = (name: string) => rows.find((row) => row.startsWith(`${name} `))?.slice(name.length + 1)
    const path = field("worktree")
    let rebasing = false
    if (path && rows.includes("detached")) {
      try {
        rebasing = rebasingRef(path) === `refs/heads/${branch}`
      } catch (error) {
        return { ok: false, error: `워크트리의 rebase 상태를 읽지 못했다(${path}): ${(error as Error).message}` }
      }
    }
    if (!rebasing && !rows.includes(`branch refs/heads/${branch}`)) continue
    const head = field("HEAD")
    return path && head ? { ok: true, found: { path, head, rebasing } } : { ok: false, error: "git worktree list 의 경로나 HEAD 가 비었다" }
  }
  return { ok: true, found: null }
}

// 끝까지 읽은 행의 기억(worker-pages.ts). 루프의 틱은 프로세스마다 새로 떠서 머신 폴더의 파일에 둔다. 없거나 깨졌으면 끝까지 읽는다
const memoryDir = (): string => join(machineDir(), "worker-lists")
function memoryFile(run: string): string {
  const key = createHash("sha256").update(`${orcaBin()}\0${run}`).digest("hex")
  return join(memoryDir(), `${key}.json`)
}

function loadMemory(run: string): WorkerMemory | null {
  try {
    const { rows, readAt } = objectOr(JSON.parse(readFileSync(memoryFile(run), "utf8")))
    return Array.isArray(rows) && rows.every((row) => isObject(row) && !!row.dispatchId) && typeof readAt === "number" ? { rows, readAt } : null
  } catch {
    return null
  }
}

// 쓰지 못하면 다음 조회가 끝까지 읽을 뿐이라 알리지 않는다. 끝난 Run 의 파일이 쌓이지 않게 오래 쓰지 않은 것을 함께 지운다
const MEMORY_KEEP_MS = 7 * 24 * 60 * 60 * 1000
function saveMemory(run: string, memory: WorkerMemory): void {
  try {
    mkdirSync(memoryDir(), { recursive: true })
    writeFileAtomic(memoryFile(run), JSON.stringify(memory))
    for (const name of readdirSync(memoryDir())) {
      const file = join(memoryDir(), name)
      if (Date.now() - statSync(file).mtimeMs > MEMORY_KEEP_MS) rmSync(file, { force: true })
    }
  } catch {
    /* 위 주석 */
  }
}

// worker-list 의 행을 모든 페이지에 걸쳐 읽는다. 첫 페이지만 읽으면 다른 worker 를 놓친다(lib/orca.ts 머리 주석).
// strict 는 doctor 가 쓰던 계약이다. 객체가 아닌 응답은 실패하고 객체가 아닌 행은 건너뛴다.
// 시간 초과로 실패한 페이지는 같은 인자로 한 번만 더 읽는다. 다른 실패는 바로 반환한다.
// remember 는 끝까지 읽은 행을 기억해 두고 다음에는 바뀔 수 있는 것만 읽는다(worker-pages.ts 머리 주석). 돌려주는 행의 범위와 순서는 같다.
//   all   끝난 행도 쓰는 자리(루프의 틱). 닫을 수 있는 터미널이 남은 끝난 행까지 새로 읽는다
//   live  살아 있는 행만 쓰는 자리. 끝난 옛 행의 소유 상태는 앞서 읽은 값일 수 있다
export function workerRows(
  run: string | null,
  opts?: RunOptions,
  options: { strict?: boolean; requireShape?: boolean; shapeStatus?: boolean; remember?: "all" | "live" } = {},
): { ok: true; rows: Json[]; shapeOk?: boolean } | { ok: false; error: string } {
  const seen = new Set<string>()
  let shapeOk = true
  const fetch = ({ state, cursor }: PageRequest): { ok: true; page: WorkerPage } | { ok: false; error: string } => {
    // 좁힌 조회와 전체 조회는 커서 값이 같을 수 있어 상태와 함께 본다
    const key = JSON.stringify([state, cursor])
    if (cursor && seen.has(key)) return { ok: false, error: "worker-list 의 다음 페이지가 앞 페이지와 같다" }
    if (cursor) seen.add(key)
    const args = ["orchestration", "worker-list", ...(run ? ["--run", run] : []), ...(state ? ["--terminal-state", state] : []), "--limit", "100", ...(cursor ? ["--cursor", cursor] : [])]
    let got = orcaJson<unknown>(args, opts)
    if (!got.ok && got.timedOut) got = orcaJson<unknown>(args, opts)
    if (!got.ok) return got
    if (options.strict && !isObject(got.data)) return { ok: false, error: "worker-list 의 응답이 객체가 아니다" }
    const result = objectOr(got.data)
    // 자동 진행(shapeStatus)과 세션 마무리(requireShape)는 살아 있는 행의 형식을 확인하지 못하면 worker 가 없다고 판단하지 않는다.
    // 끝난 옛 행은 키가 빠져도 형식 실패로 보지 않는다(brokenRow). doctor 의 strict 조회는 모든 행의 누락 키를 따로 출력하므로 기존 동작을 유지한다.
    const listed = isObject(got.data) && Array.isArray(result.workers) && result.workers.every(isObject)
    if ((state && !listed) || (options.requireShape && !(listed && wellShaped(result.workers as unknown[])))) return { ok: false, error: SHAPE_ERROR }
    shapeOk &&= listed
    return { ok: true, page: workerPage(result, Array.isArray(result.workers) ? result.workers : []) }
  }
  const memory = run && options.remember ? loadMemory(run) : null
  const reading = readWorkers(memory, Date.now(), options.remember === "all")
  let step = reading.next()
  while (!step.done) {
    const got = fetch(step.value)
    // 좁힌 조회의 실패는 끝까지 읽기로 돌아간다
    if (!got.ok && !step.value.state) return got
    step = reading.next(got.ok ? got.page : null)
  }
  const { rows: listed, memory: next } = step.value
  // 기억에서 온 행까지 함께 본다. 키가 빠진 살아 있는 행은 기억해도 다음 조회가 새로 읽는다(worker-pages.ts 의 changeable)
  shapeOk &&= wellShaped(listed)
  if (options.requireShape && !shapeOk) return { ok: false, error: SHAPE_ERROR }
  if (run && options.remember && next) saveMemory(run, next)
  const rows = options.strict ? listed.filter(isObject) : listed.map((value) => objectOr(value))
  return { ok: true, rows, ...(options.shapeStatus ? { shapeOk } : {}) }
}

// 그 워크트리의 worker-list 행. 살아 있는 dispatch 를 먼저 고르고, 같은 상태끼리는 목록의 뒤쪽이다. 없으면 null.
export function workerFor(rows: Json[], path: string): Json | null {
  const here = rows.filter((row) => String(objectOr(row.resource).worktreeId ?? "").endsWith(`::${path}`) && row.dispatchId)
  const live = here.filter((row) => LIVE_DISPATCH.has(String(row.dispatchStatus)))
  const pick = live.length > 0 ? live : here
  return pick.length > 0 ? pick[pick.length - 1] : null
}

// 보드 worker 줄 하나의 worker 를 멈춘다. Orca 터미널을 닫고 보드 줄을 끝난 상태(done)로 바꾼다.
// 터미널을 닫지 못했는데 dispatch 가 살아 있으면 보드를 고치지 않고 실패를 돌려준다. 일하는 worker 를 둔 채 끝났다고 적지 않으려는 것이다.
// 살아 있는 dispatch 에 터미널이 아직 없을 때도 실패다. worker-list 에 그 dispatch 가 없거나 이미 끝났으면 보드 줄만 끝낸다. run 이 없으면 부른 터미널에 묶인 Run 의 목록을 본다(lib/orca.ts 머리 주석)
export function stopWorker(input: {
  board: string
  item: string
  row: { dispatch: string | null; worktree: string }
  run?: string | null
}): { ok: true; closed: string | null } | { ok: false; error: string } {
  let closed: string | null = null
  if (input.row.dispatch) {
    const listed = workerRows(input.run ?? null)
    if (!listed.ok) return { ok: false, error: `worker 목록을 읽지 못했다: ${listed.error}` }
    const found = listed.rows.find((row) => row.dispatchId === input.row.dispatch)
    const handle = typeof found?.agentTerminalHandle === "string" ? found.agentTerminalHandle : ""
    if (found && handle) {
      const done = closeTerminal(handle, { mode: "result" })
      if (done.ok) closed = handle
      else if (LIVE_DISPATCH.has(String(found.dispatchStatus))) return { ok: false, error: `worker 터미널 ${handle} 을 닫지 못했다: ${done.error}` }
    } else if (found && LIVE_DISPATCH.has(String(found.dispatchStatus))) {
      // 터미널이 아직 붙지 않은 dispatch(pending, dispatched)는 닫을 곳이 없다. 뒤에 실행될 수 있어 멈춘 것으로 보지 않는다
      return { ok: false, error: `dispatch ${input.row.dispatch} 가 살아 있는데(${String(found.dispatchStatus)}) 닫을 터미널이 없다` }
    }
  }
  const target = input.row.dispatch ? { dispatch: input.row.dispatch } : { worktree: input.row.worktree }
  const marked = writeBoard(input.board, [{ kind: "worker-end", id: input.item, result: "done", ...target }])
  if (marked.code !== 0) return { ok: false, error: `보드 worker 줄을 끝내지 못했다: ${(marked.stderr || marked.stdout).trim()}` }
  return { ok: true, closed }
}

export { LIVE_DISPATCH } from "../../core/workers.ts"
