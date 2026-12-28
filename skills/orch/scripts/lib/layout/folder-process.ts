// 작업 폴더의 이름을 바꾸기 전에 프로세스 목록에서 옛 버전과, 그 저장소에서 도는 orch 명령을 찾는다(lib/layout/folder-check.ts).
// 확인하지 못한 것은 옛 버전이나 이 저장소의 명령으로 본다.

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { mainCheckout } from "../git.ts"
import { machineDir } from "../machine/machine.ts"
import { knowsFolderMove, readSessionMark } from "../machine/session-version.ts"
import { cwdAll } from "../process.ts"
import { plainFile, saveText } from "../fs.ts"
import { isTestCommand, repoArgOf } from "../queue/queue-process.ts"
import { markProblem, oldSessions, type Process, type Session } from "./move-check.ts"
import { parseIgnoredSessions, type IgnoredSessions } from "./folder-ignored.schema.ts"

// node 가 실행한 orch 스크립트. 번들 폴더의 이름에 공백이 있을 수 있어 낱말로 나누지 않고, node 의 옵션 바로 뒤에서 시작하는 경로만 본다.
// 인자로 orch 파일을 받은 다른 명령(타입 검사, 편집기)은 세지 않는다
const NODE = /^(?:\S*\/)?(?:node|bun|deno)(?:\s+(?:(?:--import|--require|-r)\s+\S+|-\S+))*\s+/
const SCRIPT = /^(\/.*?)\/(skills\/orch\/(?:bin\/orch\.ts|(?:scripts|hooks)\/[\w./-]+\.ts)|extensions\/work-board\/bin\/[\w-]+\.ts)(?=\s|$)/

export type OrchRun = { bundle: string; script: string; args: string }

export function orchRun(command: string): OrchRun | null {
  const node = NODE.exec(command)
  if (node === null || isTestCommand(command)) return null
  const rest = command.slice(node[0].length)
  const found = SCRIPT.exec(rest)
  if (found === null || /\.[cm]?[jt]s\s/.test(found[1])) return null
  return { bundle: found[1], script: found[2], args: rest.slice(found[0].length).trim() }
}

const loopMode = (run: OrchRun): "foreground" | "tick" | null => {
  if (run.script !== "skills/orch/scripts/loop/orch-loop.ts") return null
  return /(?:^|\s)--foreground(?:\s|$)/.test(run.args) ? "foreground" : /(?:^|\s)--tick(?:\s|$)/.test(run.args) ? "tick" : null
}

const runsLoop = (run: OrchRun): boolean => loopMode(run) === "foreground"

// 몇십 분을 기다리지만 경로를 기억하지 않는 명령. 상태는 쓸 때마다 구간을 새로 열고, 작업 폴더의 다른 파일은 쓰지 않는다.
// 여기에 더하려면 기다리는 동안과 그 뒤에 작업 폴더의 경로를 다시 구하는지 확인한다
const LONG_WAITS = /^skills\/orch\/scripts\/slot\/heavy-slot\.ts$/
const LONG_WAIT_ENTRY = /^slot\s+(?:heavy|mem|docker)(?:\s|$)/

const waitsLong = (run: OrchRun): boolean => LONG_WAITS.test(run.script) || (run.script === "skills/orch/bin/orch.ts" && LONG_WAIT_ENTRY.test(run.args))

// ---- 쓰지 않는다고 확인한 세션 ----

const ignoredFile = () => plainFile(join(machineDir(), "folder-ignored-sessions.json"))

function readIgnored(): IgnoredSessions {
  try {
    return parseIgnoredSessions(JSON.parse(ignoredFile().read((path) => readFileSync(path, "utf8"))))
  } catch {
    return {}
  }
}

// 시작 시각이 다르면 pid 를 물려받은 다른 프로세스라 뺀 것이 아니다
const isIgnored = (ignored: IgnoredSessions, one: Pick<Process, "pid" | "started">): boolean => one.started !== null && ignored[String(one.pid)] === one.started

// 세션을 뺀다. 그 pid 의 세션이 없으면 false 다. 끝난 세션의 줄은 함께 지운다
export function ignoreSession(pid: number, table: Process[]): boolean {
  const target = agentSessions(table).find((one) => one.pid === pid)
  const started = table.find((one) => one.pid === pid)?.started
  if (!target || started == null) return false
  const kept = Object.entries(readIgnored()).filter(([key, at]) => table.some((one) => String(one.pid) === key && one.started === at))
  saveText(ignoredFile(), `${JSON.stringify({ ...Object.fromEntries(kept), [String(pid)]: started })}\n`)
  return true
}

const agentSessions = (table: Process[]): Session[] => oldSessions(table, () => "")

// ---- 옛 버전 ----

function ancestors(pid: number, byPid: Map<number, Process>): number[] {
  const found: number[] = []
  for (let up = byPid.get(pid); up !== undefined && found.length < 50; up = byPid.get(up.ppid)) found.push(up.pid)
  return found
}

// 이동을 모르는 세션. 훅이 남긴 표시로 본다
export function unawareSessions(table: Process[]): Session[] {
  const ignored = readIgnored()
  return oldSessions(table, (mark) => (mark.folder === "all" ? null : mark.folder === "self" ? `orch 가 이동을 모르는 버전(${mark.orch ?? "알 수 없다"})이다` : `훅이 ${mark.hook} 이다`)).filter(
    (one) =>
      !isIgnored(
        ignored,
        table.find((row) => row.pid === one.pid)!,
      ),
  )
}

// 이동을 모르는 번들에서 도는 orch 명령과 루프. 루프는 저장소 checkout 의 파일이 바뀐 뒤에도 옛 코드로 돌 수 있어 스스로 남긴 표시로 본다
export function unawareRuns(table: Process[]): Process[] {
  const byPid = new Map(table.map((one) => [one.pid, one]))
  const marked = (pid: number): boolean => {
    const one = byPid.get(pid)
    const mark = one && readSessionMark(pid)
    return one !== undefined && mark != null && mark.folder !== undefined && markProblem(one, mark) === null
  }
  return table.filter((one) => {
    if (one.pid === process.pid) return false
    const run = orchRun(one.command)
    if (run === null) return false
    // 틱 자식은 루프가 띄운다. 부모가 표시를 남긴 루프면 같은 번들이다
    if (loopMode(run) !== null) return !ancestors(one.pid, byPid).some(marked)
    return !knowsFolderMove(run.bundle)
  })
}

// ---- 도는 명령 ----

type Cwds = () => ReadonlyMap<number, string> | null

const readCwds: Cwds = () => {
  const listed = cwdAll()
  return listed.ok ? new Map(listed.holders.map((one) => [one.pid, one.cwd])) : null
}

function mainOf(dir: string): string | null {
  const full = dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir
  return existsSync(full) ? mainCheckout(full) : null
}

// 저장소 main 에서 도는 orch 명령과 훅. 부른 명령과 그 부모는 세지 않는다. 상주 루프는 잠금(loop.lock)으로 보므로 여기서는 그 자식만 센다. 다른 저장소의 명령은 --repo 나, 자식의 --repo 나, 작업 폴더로 알아본다. 그래도 모르면 이 저장소로 본다
export function commandsIn(main: string, table: Process[], cwds: Cwds = readCwds): Process[] {
  const byPid = new Map(table.map((one) => [one.pid, one]))
  const own = new Set([process.pid, ...ancestors(process.pid, byPid)])
  const runs = table.filter((one) => {
    const run = own.has(one.pid) ? null : orchRun(one.command)
    return run !== null && !waitsLong(run) && !runsLoop(run)
  })
  let where: ReadonlyMap<number, string> | null | undefined
  const repoOf = (one: Process): string | null => {
    const named = repoArgOf(one.command)
    if (named !== null) return named
    const child = runs.find((other) => other.ppid === one.pid && repoArgOf(other.command) !== null)
    if (child) return repoArgOf(child.command)
    where ??= cwds()
    const cwd = where?.get(one.pid)
    return cwd === undefined ? null : mainOf(cwd)
  }
  return runs.filter((one) => {
    const repo = repoOf(one)
    return repo === null || repo === main
  })
}
