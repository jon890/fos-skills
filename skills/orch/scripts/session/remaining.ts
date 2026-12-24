// 세션 마무리(session-wrapup.ts)가 루프를 끌지 정하는 남은 일 판정. 원본을 읽기만 하고 아무것도 쓰지 않는다.
// 계약은 docs/features/orch/coordinator-session-wrapup/design.md 의 「종료 판단에 쓰는 자료」 다.
//
// worker(runWork): 그 Run 의 worker-list 행 가운데 이 저장소 워크트리의 것(lib/worker/worktree-scope.ts)만 본다.
//     Task 마다 가장 새 dispatch 하나만 본다(worker-list 는 새 dispatch 를 먼저 낸다). 이어 띄운 dispatch 가 앞 기록보다 우선이다.
//     끊김     core/lost-workers.ts 의 lostWorkers 가 끊김으로 본 dispatch. 막지 않는다
//     오류     살아 있는 dispatch 가 보낸 question, escalation 가운데 가장 늦은 것이 오류 알림(core/stop-reports.ts 의 stoppedNote)이다. 막지 않는다
//     작업 중  그 밖의 살아 있는 dispatch(LIVE_DISPATCH). 가장 늦은 메시지가 worker 의 질문이면 사유는 답 대기, 입력 대기 멈춤 보고면 입력 대기다
//     PR 열림  살아 있지 않은 dispatch 인데 그 띄우기 기록(lib/launch/launched.ts)의 브랜치가 이 저장소의 열린 PR 의 head 다
//     메시지 기록은 살아 있는 dispatch 가 있을 때만 읽고, 열린 PR 은 살아 있지 않은 dispatch 에 브랜치 기록이 있을 때만 읽는다.
//     살아 있지 않은 dispatch 의 띄우기 기록이 깨졌으면 PR 을 확인할 수 없어 조회 실패다. 기록이 없으면 넘어간다.
//     끝난 옛 dispatch 는 resource 가 null 이라 projection.workspace.id 로 워크트리를 읽는다. 목록 형식 검사는 lib/worker/workers.ts 의 brokenRow 다.
// 프로세스(processWork): ps 의 명령줄로 이 저장소의 머지 큐(lib/queue/queue-process.ts 의 repoQueues)와 머지 뒤 마무리(finish-pr.ts)를 찾는다.
//     큐의 Run 은 자동 머지 기록(state/auto-merge.json 의 queue, joins 의 pid), 차례 기록(lib/queue/queue-turn.ts 의 run),
//     명령줄의 --run(정리 인자 --sweep-arg --run 포함) 순서로 찾는다. 마무리의 Run 은 명령줄의 --run 이다.
//     어느 것도 없으면 Run 이 null 인 줄이다. 현재 설정의 finish.run 으로 짐작하지 않는다(설계 DECISION2).
//     마무리는 명령줄 --repo 의 주 checkout 이 이 저장소일 때만 센다. 배포 뒤 할 일 기록만 있고 프로세스가 없으면 세지 않는다.

import { isObject, objectOr } from "../core/json.ts"
import { lostWorkers } from "../core/lost-workers.ts"
import { isQuestionCandidate } from "../core/questions.ts"
import { autoAlertKind, stopReason, stoppedNote } from "../core/stop-reports.ts"
import { LIVE_DISPATCH } from "../core/workers.ts"
import { worktreeOf } from "../core/movement.ts"
import { launchUnreadable, readLaunch } from "../lib/launch/launched.ts"
import { orcaJson } from "../lib/orca.ts"
import { registeredRuns, runKey } from "../lib/coordinator/loop.ts"
import { jsonOf, namesIn } from "../lib/fs.ts"
import { stateFile } from "../lib/state-layout.ts"
import { isTestCommand, repoArgOf, repoQueues, type Proc } from "../lib/queue/queue-process.ts"
import { readTurns } from "../lib/queue/queue-turn.ts"
import { workerRows } from "../lib/worker/workers.ts"
import { ownWorktree } from "../lib/worker/worktree-scope.ts"

type Json = Record<string, unknown>

export type WorkerLine = { name: string; worktree: string; reason: string }
export type RunWork = { ok: true; busy: WorkerLine[]; stopped: WorkerLine[] } | { ok: false; error: string }
export type ProcLine = { kind: "queue" | "finish"; pid: number; prs: number[]; run: string | null }
// 열린 PR 의 head 브랜치 이름. 읽지 못하면 오류 글이다
export type OpenBranches = () => { ok: true; branches: Set<string> } | { ok: false; error: string }

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

export function workerText(line: WorkerLine): string {
  return oneLine(`${line.name} ${line.worktree} ${line.reason}`)
}

export function procText(line: ProcLine): string {
  const prs = line.prs.length > 0 ? ` PR ${line.prs.map((n) => `#${n}`).join(", ")}` : ""
  return `${line.kind === "queue" ? "머지 큐" : "머지 뒤 마무리"} pid ${line.pid}${prs}`
}

// resource 가 null 인 끝난 dispatch 에 projection.workspace.id 의 워크트리를 채운다. 있으면 그대로다
function withWorktree(row: Json): Json {
  if (worktreeOf(row)) return row
  const id = objectOr(objectOr(row.projection).workspace).id
  return typeof id === "string" && id.includes("::") ? { ...row, resource: { ...objectOr(row.resource), worktreeId: id } } : row
}

// Task 마다 가장 새 dispatch 하나. Task 가 없는 행은 dispatch 마다 하나다
function latestPerTask(rows: Json[]): Json[] {
  const seen = new Set<string>()
  return rows.filter((row) => {
    const key = row.taskId ? `task:${String(row.taskId)}` : `dispatch:${String(row.dispatchId)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function payloadDispatch(m: Json): string {
  let payload: unknown = m.payload
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload)
    } catch {
      payload = null
    }
  }
  const id = objectOr(payload).dispatchId
  if (typeof id === "string" && id) return id
  const from = String(m.from_handle ?? "")
  return from.startsWith("dispatch:") ? from.slice("dispatch:".length) : ""
}

// dispatch 마다 가장 늦은 question, escalation. 같은 시각이면 뒤에 온 것이다
function latestMessages(run: string): { ok: true; latest: Map<string, Json> } | { ok: false; error: string } {
  const got = orcaJson<unknown>(["orchestration", "check", "--run", run, "--all", "--types", "question,escalation", "--full", "--json"])
  if (!got.ok) return { ok: false, error: `메시지 기록을 읽지 못했다: ${oneLine(got.error)}` }
  const messages = objectOr(got.data).messages
  if (!Array.isArray(messages)) return { ok: false, error: "메시지 기록에 messages 목록이 없다" }
  const latest = new Map<string, Json>()
  for (const m of messages) {
    if (!isObject(m)) continue
    const dispatch = payloadDispatch(m)
    if (!dispatch) continue
    const before = latest.get(dispatch)
    if (!before || String(m.created_at ?? "") >= String(before.created_at ?? "")) latest.set(dispatch, m)
  }
  return { ok: true, latest }
}

function liveReason(m: Json | undefined): string {
  if (!m) return "작업 중"
  if (autoAlertKind(m) === "stop" && stopReason(m) === "needs-input") return "입력 대기"
  if (!autoAlertKind(m) && isQuestionCandidate(m)) return "답 대기"
  return "작업 중"
}

// 그 Run 의 이 저장소 worker 를 남은 일(busy)과 막지 않는 오류, 끊김(stopped)으로 나눈다(머리 주석의 worker)
export function runWork(repo: string, run: string, openBranches: OpenBranches): RunWork {
  const listed = workerRows(run, undefined, { requireShape: true })
  if (!listed.ok) return { ok: false, error: `worker 목록을 읽지 못했다: ${oneLine(listed.error)}` }
  const rows = latestPerTask(listed.rows.map(withWorktree).filter((row) => row.dispatchId && ownWorktree(repo, row)))
  const lost = new Map(lostWorkers(rows, new Set(rows.map((row) => row.dispatchId))).map(([id, why]) => [id, String(why ?? "")]))
  const busy: WorkerLine[] = []
  const stopped: WorkerLine[] = []
  const live = rows.filter((row) => !lost.has(String(row.dispatchId)) && LIVE_DISPATCH.has(String(row.dispatchStatus)))
  let messages: Map<string, Json> = new Map()
  if (live.length > 0) {
    const got = latestMessages(run)
    if (!got.ok) return got
    messages = got.latest
  }
  let open: Set<string> | null = null
  for (const row of rows) {
    const dispatch = String(row.dispatchId)
    const line = (reason: string): WorkerLine => ({ name: String(row.taskId || dispatch), worktree: worktreeOf(row) ?? "-", reason })
    if (lost.has(dispatch)) {
      stopped.push(line(`연결 끊김(${lost.get(dispatch) || "끊김"})`))
      continue
    }
    if (LIVE_DISPATCH.has(String(row.dispatchStatus))) {
      const m = messages.get(dispatch)
      const note = m ? stoppedNote(m) : null
      if (note) stopped.push(line(note))
      else busy.push(line(liveReason(m)))
      continue
    }
    const branch = readLaunch(repo, dispatch)?.branch
    if (!branch) {
      // 기록이 깨졌으면 맡은 PR 이 열려 있는지 알 수 없다
      if (launchUnreadable(repo, dispatch)) return { ok: false, error: `띄우기 기록을 읽지 못했다: ${stateFile(repo, "launched-workers", `${dispatch}.json`)}` }
      continue
    }
    if (open === null) {
      const got = openBranches()
      if (!got.ok) return { ok: false, error: `열린 PR 을 읽지 못했다: ${oneLine(got.error)}` }
      open = got.branches
    }
    if (open.has(branch)) busy.push(line(`PR 열림(${branch})`))
  }
  return { ok: true, busy, stopped }
}

// 읽지 못한 Run 등록 파일. registeredRuns 는 그런 파일을 빼고 돌려주므로, 다른 Run 이 없다고 하기 전에 본다
export function lostRegistrations(repo: string): string[] {
  const known = new Set(registeredRuns(repo).map((entry) => `${runKey(entry.run)}.json`))
  return namesIn(stateFile(repo, "loop-runs"))
    .filter((name) => name.endsWith(".json") && !known.has(name))
    .map((name) => String(stateFile(repo, "loop-runs", name)))
}

type AutoMergeOwners = Map<number, string>

// 자동 머지 기록의 큐와 넘김 pid 의 Run. 파일이 없거나 깨졌으면 빈 값이다(루프의 readAutoMerge 와 같은 읽기)
function autoMergeOwners(repo: string): AutoMergeOwners {
  const owners: AutoMergeOwners = new Map()
  const raw = jsonOf(stateFile(repo, "auto-merge.json"))
  const take = (value: unknown) => {
    if (isObject(value) && Number.isInteger(value.pid) && typeof value.run === "string" && value.run) owners.set(value.pid as number, value.run)
  }
  take(objectOr(raw).queue)
  const joins = objectOr(raw).joins
  if (Array.isArray(joins)) joins.forEach(take)
  return owners
}

// 명령줄 낱말에서 이름 뒤 값(`--run X`, `--run=X`)
function wordValue(words: string[], name: string): string | null {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === name && words[i + 1] && !words[i + 1].startsWith("--")) return words[i + 1]
    if (words[i].startsWith(`${name}=`) && words[i].length > name.length + 1) return words[i].slice(name.length + 1)
  }
  return null
}

// 명령줄의 Run. --run 이 있으면 그것, 없으면 정리 인자(--sweep-arg --run --sweep-arg X 또는 --sweep-arg=--run=X)다
function commandRun(command: string): string | null {
  const words = command.split(/\s+/).filter(Boolean)
  const direct = wordValue(words, "--run")
  if (direct) return direct
  const sweep: string[] = []
  for (let i = 0; i < words.length; i++) {
    if (words[i] === "--sweep-arg" && words[i + 1]) sweep.push(words[++i])
    else if (words[i].startsWith("--sweep-arg=")) sweep.push(words[i].slice("--sweep-arg=".length))
  }
  return wordValue(sweep, "--run")
}

function prNumbers(command: string): number[] {
  const words = command.split(/\s+/)
  const at = words.findIndex((word) => /finish-pr\.[cm]?[jt]s$/.test(word))
  const value = at >= 0 ? words[at + 1] : undefined
  return value && /^\d+$/.test(value) ? [Number(value)] : []
}

// 이 저장소의 살아 있는 머지 큐와 머지 뒤 마무리(머리 주석의 프로세스)
export function processWork(repo: string, procs: Proc[]): ProcLine[] {
  const owners = autoMergeOwners(repo)
  const turns = new Map(readTurns(repo, () => true).map((turn) => [turn.pid, turn]))
  const queues: ProcLine[] = repoQueues(procs, repo).map((p) => {
    const turn = turns.get(p.pid)
    return { kind: "queue", pid: p.pid, prs: turn?.prs ?? [], run: owners.get(p.pid) ?? turn?.run ?? commandRun(p.command) }
  })
  const finishes: ProcLine[] = procs
    .filter((p) => /(^|[\s/])finish-pr\.[cm]?[jt]s(\s|$)/.test(p.command) && !isTestCommand(p.command) && repoArgOf(p.command) === repo)
    .map((p) => ({ kind: "finish", pid: p.pid, prs: prNumbers(p.command), run: commandRun(p.command) }))
  return [...queues, ...finishes]
}
