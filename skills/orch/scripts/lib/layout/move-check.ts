// 상태를 옮기거나 되돌려도 되는지 본다. 하나라도 확인하지 못하면 이유를 내고, 부르는 쪽은 아무것도 바꾸지 않는다.
// 설계: docs/features/orch/state-layout/design.md 「옮길 조건」 「잠금 순서」. 옮기는 일은 lib/state-move.ts 가 한다.
//
// 자동 옮기기의 조건(하나라도 어긋나면 미룬다):
//   - hold.json 이 없다(되돌린 저장소는 사람이 다시 켤 때까지 옮기지 않는다)
//   - cleanup.data_ext 에 상태 파일의 확장자가 없다. 있으면 옛 버전의 정리 명령이 store/ 안의 파일을 휴지통으로 옮긴다
//   - 이 맥에서 도는 claude, codex 세션이 모두 두 배치를 아는 버전을 쓴다. 표시(lib/machine/session-version.ts)가 없으면 옛 버전으로 본다
//   - 명령줄에 두 배치를 모르는 플러그인 폴더가 든 프로세스가 없다
// 되돌리기와 함께 보는 조건:
//   - 이 저장소의 머지 큐와 마무리가 돌지 않는다. --repo 를 알 수 없는 큐는 이 저장소의 것으로 본다
//   - 구간보다 오래 쥐는 잠금(HELD_LOCKS)을 쥔 살아 있는 프로세스가 없다
//
// 잠금은 takeover.lock, loop-runs.lock, loop.lock, merge-queue.lock 차례로 한 번씩만 시도한다. 못 잡으면 잡은 것을 놓고 물러난다.
//   부른 프로세스가 이미 쥔 잠금(상주 루프의 loop.lock)은 그대로 두고 놓지도 않는다.
//   진행 기록을 만든 뒤 조건과 네 잠금의 주인을 모두 다시 본다.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync, writeSync } from "node:fs"
import { basename, join } from "node:path"
import { isObject } from "../../core/json.ts"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../config.ts"
import { reclaim } from "../coordinator/events.ts"
import { isLoopProcess } from "../coordinator/loop.ts"
import { mainCheckout } from "../git.ts"
import type { SessionMark } from "../machine/session-version.schema.ts"
import { readSessionMark } from "../machine/session-version.ts"
import { holderAlive, LEFTOVER, modifiedAt } from "../owner-lock.ts"
import { orchDir } from "../paths.ts"
import { alive, pidFileAlive, PS_ENV, startMs } from "../process.ts"
import { run } from "../proc.ts"
import { holderLiveness } from "../queue/pr-claim.ts"
import { acquireQueueLock, ownsQueueLock, releaseQueueLock } from "../queue/queue-lock.ts"
import { isQueueCommand, repoArgOf } from "../queue/queue-process.ts"
import { inMoverSection, readState, stateFile, writeState, type Layout, type StateName, type StateSection } from "../state-layout.ts"
import { moveState, readHold, type MoveAnswer } from "../state-move.ts"

// 두 배치를 아는 첫 플러그인 버전
export const AWARE_VERSION = "0.677.0"

export type Place = { repo: string; dir?: string }
export const rootOf = (place: Place): string => orchDir(place.repo, place.dir)
export type Process = { pid: number; ppid: number; started: number | null; command: string }
export type Session = { pid: number; command: string; why: string }

// 상태 파일이 쓰는 확장자. 잠금과 표시도 옮겨지면 안 된다
const STATE_EXTENSIONS = new Set(["json", "jsonl", "log", "lock", "err", "md", "sh", "txt", "pid", "1"])
// 진행 기록을 만든 뒤 다시 보는 잠금. 폴더면 안의 이름마다 본다(state-paths.md 「구간보다 오래 쥐는 잠금」)
const LOCK_FILES: [StateName, ...string[]][] = [["main-open.lock"], ["run-rebind.lock"], ["board-unmatched.json.notify.lock" as "board-unmatched.json"], ["board-tidy.json.lock" as "board-tidy.json"]]
const LOCK_DIRS: { dir: [StateName, ...string[]]; lock: (name: string) => string[] }[] = [
  { dir: ["pr-claims"], lock: (name) => [name] },
  { dir: ["requests", "closing"], lock: (name) => [name] },
  { dir: ["hooks"], lock: (name) => (name.endsWith(".lock") ? [name] : []) },
  { dir: ["relaunch-lock"], lock: (name) => [name] },
  { dir: ["resume"], lock: (name) => [join(name, "lock"), join(name, "reclaim")] },
]
// 만든 쪽이 아직 pid 를 쓰기 전일 수 있는 시간
const FRESH_MS = 2_000

export function olderThan(version: string | null, than: string): boolean {
  const parts = (text: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number)
  const [a, b] = [parts(version ?? ""), parts(than)!]
  // 버전을 읽지 못하면 옛 버전으로 본다
  if (!a) return true
  const at = a.findIndex((part, n) => part !== b[n])
  return at >= 0 && a[at] < b[at]
}

// 이 맥의 모든 프로세스. 읽지 못하면 null
export function processTable(): Process[] | null {
  let done
  try {
    // COLUMNS 를 내보낸 셸에서는 ps 가 그 너비로 명령줄을 자른다. 그러면 옛 버전으로 도는 프로세스를 놓치고 옮긴다
    done = run([process.env.PS || "ps", "-Ao", "pid=,ppid=,lstart=,command="], { env: { ...PS_ENV, COLUMNS: undefined }, timeoutMs: 10_000, maxBuffer: 64 * 1024 * 1024 })
  } catch {
    return null
  }
  if (done.code !== 0) return null
  const found = done.stdout.split("\n").flatMap((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line)
    return row ? [{ pid: Number(row[1]), ppid: Number(row[2]), started: startMs(row[3]), command: row[4] }] : []
  })
  // 자기 프로세스도 없으면 읽지 못한 것이다
  return found.some((one) => one.pid === process.pid) ? found : null
}

const AGENT = /^(?:claude|codex)(?:\.js)?$/
const WRAPPER = /^(?:node|bun|deno|env|sh|bash|zsh|dash)$/

// 실행 파일이 claude 나 codex 면 "agent", node 나 셸이 그 파일을 띄운 것이면 "wrapper" 다
function sessionKind(command: string): "agent" | "wrapper" | null {
  const words = command.split(/\s+/)
  // 실행 파일의 경로에 공백이 있으면 첫 낱말이 이름이 아니다. 첫 옵션 앞까지를 경로로 본다
  if (AGENT.test(basename(words[0])) || (command.startsWith("/") && AGENT.test(basename(command.split(" -")[0])))) return "agent"
  if (!WRAPPER.test(basename(words[0].replace(/^-/, "")))) return null
  const script = words.slice(1).find((word) => !word.startsWith("-") && !/^\w+=/.test(word))
  return script !== undefined && (AGENT.test(basename(script)) || /@(?:anthropic-ai\/claude-code|openai\/codex)\//.test(script)) ? "wrapper" : null
}

const oldLayout = (mark: SessionMark): string | null =>
  olderThan(mark.hook, AWARE_VERSION) ? `훅이 ${mark.hook} 이다` : olderThan(mark.orch, AWARE_VERSION) ? `orch 가 ${mark.orch ?? "알 수 없는 버전"} 이다` : null

// 표시가 이 프로세스의 것이 아니거나 없는 까닭. pid 를 물려받은 다른 프로세스의 표시일 수 있다
export function markProblem(one: Process, mark: SessionMark | null): string | null {
  if (mark === null) return "버전 표시가 없다"
  return one.started === null || one.started > Date.parse(mark.marked_at) ? "버전 표시가 이 프로세스의 것이 아니다" : null
}

// 두 배치를 모르는 버전을 쓰거나 버전을 확인하지 못한 세션. 작업 폴더의 이동(lib/layout/folder-check.ts)은 oldness 를 바꿔 준다
export function oldSessions(table: Process[], oldness: (mark: SessionMark) => string | null = oldLayout): Session[] {
  const byPid = new Map(table.map((one) => [one.pid, one]))
  const kinds = new Map(table.map((one) => [one.pid, sessionKind(one.command)]))
  const wrapped = new Set(table.filter((one) => kinds.get(one.pid)).map((one) => one.ppid))
  return table.flatMap((one) => {
    const kind = kinds.get(one.pid)
    if (!kind || (kind === "wrapper" && wrapped.has(one.pid)) || asksHookTrust(one, byPid)) return []
    const mark = readSessionMark(one.pid)
    const why = markProblem(one, mark) ?? oldness(mark!)
    return why === null ? [] : [{ pid: one.pid, command: one.command, why }]
  })
}

// orch 가 훅 신뢰를 조회하려고 잠깐 띄운 codex app-server 는 대화를 돌리지 않는다
function asksHookTrust(one: Process, byPid: Map<number, Process>): boolean {
  if (!/\sapp-server(?:\s|$)/.test(one.command)) return false
  for (let up = byPid.get(one.ppid), n = 0; up !== undefined && n < 10; up = byPid.get(up.ppid), n++) if (up.command.includes("codex-hook-trust.")) return true
  return false
}

function oldBundles(table: Process[]): Process[] {
  return table.filter((one) => [...one.command.matchAll(/\/fos-skills\/(\d+\.\d+\.\d+)\//g)].some(([, version]) => olderThan(version, AWARE_VERSION)))
}

function holderText(lock: string): string | null {
  for (const file of [join(lock, "owner"), lock]) {
    try {
      return readFileSync(file, "utf8").trim()
    } catch {
      /* 폴더 꼴이 아니면 파일로 읽는다 */
    }
  }
  return null
}

// 잠금을 쥔 살아 있는 프로세스의 pid. 쥔 쪽이 죽었으면 null, 확인하지 못하면 "?" 다
function holderOf(lock: string): number | "?" | null {
  const stat = statSync(lock, { throwIfNoEntry: false })
  if (!stat) return null
  const text = holderText(lock)
  if (!text) return Date.now() - stat.mtimeMs < FRESH_MS ? "?" : null
  if (/^\d+/.test(text)) return alive(Number(/^\d+/.exec(text)![0])) ? Number(/^\d+/.exec(text)![0]) : null
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch {
    return "?"
  }
  const pid = isObject(saved) ? Number(saved.pid) : Number.NaN
  if (!Number.isInteger(pid)) return "?"
  // 실행권은 시작 시각과 명령줄도 적어 pid 를 물려받은 프로세스와 구분한다
  if (isObject(saved) && typeof saved.identity === "string") {
    const state = holderLiveness(text)
    return state === "live" ? pid : state === "dead" ? null : "?"
  }
  return alive(pid) ? pid : null
}

function heldLock(state: StateSection): string | null {
  const names = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : [])
  const locks = [
    ...LOCK_FILES.map((name) => state.at(...name)),
    ...LOCK_DIRS.flatMap(({ dir, lock }) =>
      names(state.at(...dir))
        .filter((name) => !LEFTOVER.test(name))
        .flatMap((name) => lock(name).map((one) => state.at(...dir, one))),
    ),
  ]
  for (const lock of locks) {
    const pid = holderOf(lock)
    if (pid !== null) return `${lock.split("/").slice(-2).join("/")} 잠금을 쥔 프로세스가 있다(pid ${pid})`
  }
  return null
}

// 이 저장소의 머지 큐, 마무리와 오래 쥐는 잠금. 옮기기와 되돌리기, 작업 폴더의 이동이 함께 본다
export function busy(place: Place, table: Process[]): string | null {
  const main = mainCheckout(place.repo)
  const queue = table.find((one) => {
    if (!isQueueCommand(one.command)) return false
    const repo = repoArgOf(one.command)
    return repo === null || repo === main
  })
  if (queue) return `머지 큐나 마무리가 돈다(pid ${queue.pid})`
  const finishes = join(rootOf(place), "queue")
  const finish = existsSync(finishes) ? readdirSync(finishes).find((name) => /^finish-\d+\.pid$/.test(name) && pidFileAlive(join(finishes, name))) : undefined
  if (finish) return `PR ${/\d+/.exec(finish)![0]} 의 마무리가 돈다`
  return readState(place, heldLock)
}

function dataExtensions(repo: string): string[] {
  const { data_ext } = readKeys(loadConfig(repo), "cleanup", ["data_ext"])
  return String(data_ext ?? "")
    .split(",")
    .map((one) => one.trim().replace(/^\./, "").toLowerCase())
    .filter((one) => STATE_EXTENSIONS.has(one))
}

// 자동으로 옮기지 않는 이유. 옮겨도 되면 null
export function whyNotMove(place: Place, table: Process[] | null = processTable()): string | null {
  if (readHold(rootOf(place)) !== null) return "되돌린 저장소다. 다시 켤 때까지 옮기지 않는다"
  const extensions = dataExtensions(place.repo)
  if (extensions.length > 0) return `cleanup.data_ext 에 상태 파일의 확장자(${extensions.join(", ")})가 있다. 빼야 옮긴다`
  if (table === null) return "프로세스 목록을 읽지 못했다"
  const sessions = oldSessions(table)
  if (sessions.length > 0) return `옛 버전을 쓰는 세션이 있다(pid ${sessions.map((one) => one.pid).join(", ")})`
  const bundles = oldBundles(table)
  if (bundles.length > 0) return `${AWARE_VERSION} 보다 옛 플러그인으로 도는 프로세스가 있다(pid ${bundles.map((one) => one.pid).join(", ")})`
  return busy(place, table)
}

type Lock = { name: string; owned: () => boolean; release: () => void }

// 잠금의 pid 가 아직 그 잠금을 쥔 프로세스인지. pid 를 다시 받은 다른 프로세스는 주인이 아니다. since 는 잠금의 수정 시각이다
type Holds = (pid: number, since: number) => boolean

// pid 를 적는 잠금을 한 번 잡는다. 이 프로세스가 이미 쥐었으면 놓지 않는 잠금으로 낸다. 다른 쪽이 쥐었으면 null
function takePidLock(place: Place, name: "takeover.lock" | "loop-runs.lock" | "loop.lock", holds: Holds): Lock | null {
  const file = stateFile(place, name)
  const mine = (lock: string) => existsSync(lock) && readFileSync(lock, "utf8").trim() === String(process.pid)
  const owned = () => file.read(mine)
  const got = writeState(place, (state): "mine" | "taken" | null => {
    const lock = state.at(name)
    for (let tries = 0; tries < 3; tries++) {
      try {
        const fd = openSync(lock, "wx")
        try {
          writeSync(fd, String(process.pid))
        } finally {
          closeSync(fd)
        }
        return "taken"
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
      if (mine(lock)) return "mine"
      const at = modifiedAt(lock)
      const seen = existsSync(lock) ? readFileSync(lock, "utf8") : null
      if (seen === null) continue
      const pid = Number(seen.trim() || Number.NaN)
      if (Number.isInteger(pid) ? holds(pid, at) : holderOf(lock) !== null) return null
      if (reclaim(lock, seen, at) === "wait") return null
    }
    return null
  })
  if (got === null) return null
  const release = () =>
    file.release((lock) => {
      if (mine(lock)) reclaim(lock, String(process.pid))
    })
  return { name, owned, release: got === "taken" ? release : () => {} }
}

function takeQueueLock(place: Place): Lock | null {
  const file = stateFile(place, "merge-queue.lock")
  const token = acquireQueueLock(file)
  return token === null ? null : { name: "merge-queue.lock", owned: () => ownsQueueLock(file, token), release: () => releaseQueueLock(file, token) }
}

// 이 루트의 상주 루프가 도는지. 이 프로세스가 쥔 잠금은 세지 않는다
export function loopRuns(place: Place): boolean {
  const { pid, since } = readState(place, (state) => ({ pid: holderOf(state.at("loop.lock")), since: modifiedAt(state.at("loop.lock")) }))
  // 쥔 쪽을 알 수 없으면 도는 것으로 본다
  if (pid === null || pid === "?") return pid !== null
  return pid !== process.pid && isLoopProcess(pid, { ...place, since }) !== false
}

export type RunMove = { to: Layout; trash: string; handedOver?: readonly string[] }

// 조건을 보고 네 잠금을 잡은 뒤 옮기거나 되돌린다. 조건은 진행 기록을 만든 뒤 다시 본다
export function moveWhenIdle(place: Place, options: RunMove, look: () => Process[] | null = processTable): MoveAnswer {
  const why = () => {
    const table = look()
    if (options.to === "new") return whyNotMove(place, table)
    return table === null ? "프로세스 목록을 읽지 못했다" : busy(place, table)
  }
  const early = why()
  if (early !== null) return { kind: "deferred", reason: early }
  return withIdleLocks(place, (lost) =>
    moveState(rootOf(place), {
      ...options,
      recheck: () => inMoverSection(rootOf(place), options.to === "new" ? "old" : "new", () => lost() ?? why()),
    }),
  )
}

// 네 잠금을 차례로 한 번씩 잡고 work 를 한다. 하나라도 못 잡으면 잡은 것을 놓고 이유를 낸다. lost 는 잡은 잠금을 잃었는지 다시 본다
export function withIdleLocks<T>(place: Place, work: (lost: () => string | null) => T): T | { kind: "deferred"; reason: string } {
  const locks: Lock[] = []
  const takes: [string, () => Lock | null][] = [
    ["다른 세션이 상주 루프를 넘겨받는 중이다", () => takePidLock(place, "takeover.lock", holderAlive)],
    ["다른 세션이 상주 루프에 Run 을 등록하는 중이다", () => takePidLock(place, "loop-runs.lock", holderAlive)],
    ["상주 루프가 돈다", () => takePidLock(place, "loop.lock", (pid, since) => isLoopProcess(pid, { ...place, since }) !== false)],
    ["머지 큐가 돈다", () => takeQueueLock(place)],
  ]
  try {
    for (const [reason, take] of takes) {
      const lock = take()
      if (lock === null) return { kind: "deferred", reason }
      locks.push(lock)
    }
    return work(() => {
      const lost = locks.find((lock) => !lock.owned())
      return lost ? `${lost.name} 을 다른 프로세스가 가져갔다` : null
    })
  } finally {
    for (const lock of locks.toReversed()) lock.release()
  }
}
