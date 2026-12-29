// 작업 폴더의 이름을 바꾸기 전에 프로세스 목록에서 옛 버전과, 그 저장소에서 도는 orch 명령을 찾는다(lib/layout/folder-check.ts).
// 확인하지 못한 것은 옛 버전이나 이 저장소의 명령으로 본다.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { mainCheckout } from "../git.ts"
import { isWorkFolderName } from "../work-folder.ts"
import { machineDir } from "../machine/machine.ts"
import { knowsFolderMove, readSessionMark } from "../machine/session-version.ts"
import { cwdAll } from "../process.ts"
import { plainFile, saveText } from "../fs.ts"
import { isTestCommand, repoArgOf } from "../queue/queue-process.ts"
import { markProblem, oldSessions, type Process, type Session } from "./move-check.ts"
import { parseIgnoredSessions, type IgnoredSessions } from "./folder-ignored.schema.ts"

// node 가 실행한 orch 스크립트. 번들 폴더의 이름에 공백이 있을 수 있어 낱말로 나누지 않고, node 의 옵션 바로 뒤에서 시작하는 경로만 본다.
// 인자로 orch 파일을 받은 다른 명령(타입 검사, 편집기)은 세지 않는다.
const NODE = /^(?:\S*\/)?(?:node|bun|deno)(?:\s+(?:(?:--import|--require|-r)\s+\S+|-\S+))*\s+/
const SCRIPT = /^((?:.*?\/)?)(skills\/orch\/(?:bin\/orch\.ts|(?:scripts|hooks)\/[\w./-]+\.ts)|extensions\/work-board\/bin\/[\w-]+\.ts)(?=\s|$)/

// 상대 경로는 그 프로세스의 작업 폴더로 푼다. 번들을 알아내지 못하면 bundle 이 null 이다
export type OrchRun = { bundle: string | null; script: string; args: string }

const BUNDLE = join(import.meta.dirname, "../../../../..")

// core, lib, dashboard, steps 에는 import 만 하는 모듈이 많다. index.ts 나 read.ts 처럼 흔한 이름의 다른 프로그램을 orch 로 보지 않게, 거기서는 직접 실행하는 파일만 센다
const runnable = (file: string): boolean =>
  !/\.(?:spec|schema)\.ts$/.test(file) &&
  (!/^skills\/orch\/(?:scripts\/(?:core|lib|dashboard|[\w-]+\/steps)|hooks\/lib)\//.test(file) || /import\.meta\.main|process\.argv/.test(readFileSync(join(BUNDLE, file), "utf8")))

// 이 번들의 orch 스크립트 가운데 적힌 상대 경로로 끝나는 것. 어느 폴더에서 띄웠는지 모를 때만 쓴다
function scriptEndingWith(file: string): string | null {
  const tail = `/${file.replace(/^(?:\.{1,2}\/)+/, "")}`
  for (const dir of ["skills/orch/bin", "skills/orch/scripts", "skills/orch/hooks", "extensions/work-board/bin"]) {
    // 스킬만 내보낸 번들에는 보드 폴더가 없다
    if (!existsSync(join(BUNDLE, dir))) continue
    const found = readdirSync(join(BUNDLE, dir), { recursive: true, encoding: "utf8" }).find((name) => `/${dir}/${name}`.endsWith(tail) && runnable(`${dir}/${name}`))
    if (found !== undefined) return `${dir}/${found}`
  }
  return null
}

export function orchRun(command: string, cwdOf: () => string | null = () => null): OrchRun | null {
  const node = NODE.exec(command)
  if (node === null || isTestCommand(command)) return null
  const rest = command.slice(node[0].length)
  const split = (text: string): OrchRun | null => {
    const found = SCRIPT.exec(text)
    if (found === null || /\.[cm]?[jt]s\s/.test(found[1])) return null
    return { bundle: isAbsolute(found[1]) ? found[1].replace(/(.)\/$/, "$1") : null, script: found[2], args: text.slice(found[0].length).trim() }
  }
  if (rest.startsWith("/")) return split(rest)
  const file = /^\S+\.ts(?=\s|$)/.exec(rest)?.[0]
  if (file === undefined) return split(rest)
  const cwd = cwdOf()
  if (cwd !== null) return split(resolve(cwd, file) + rest.slice(file.length))
  const known = split(rest)
  if (known !== null) return known
  const script = scriptEndingWith(file)
  return script === null ? null : { bundle: null, script, args: rest.slice(file.length).trim() }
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

// ---- 프로세스의 작업 폴더 ----

type Cwds = () => ReadonlyMap<number, string> | null

const readCwds: Cwds = () => {
  const listed = cwdAll()
  return listed.ok ? new Map(listed.holders.map((one) => [one.pid, one.cwd])) : null
}

// 목록은 물을 때 한 번만 읽는다. 읽지 못했거나 그 pid 가 없으면 null 이다
function cwdReader(cwds: Cwds): (pid: number) => string | null {
  let where: ReadonlyMap<number, string> | null | undefined
  return (pid) => {
    if (where === undefined) where = cwds()
    return where?.get(pid) ?? null
  }
}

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
export function unawareRuns(table: Process[], cwds: Cwds = readCwds): Process[] {
  const whereOf = cwdReader(cwds)
  const byPid = new Map(table.map((one) => [one.pid, one]))
  const marked = (pid: number): boolean => {
    const one = byPid.get(pid)
    const mark = one && readSessionMark(pid)
    return one !== undefined && mark != null && mark.folder !== undefined && markProblem(one, mark) === null
  }
  return table.filter((one) => {
    if (one.pid === process.pid) return false
    const run = orchRun(one.command, () => whereOf(one.pid))
    if (run === null) return false
    // 틱 자식은 루프가 띄운다. 부모가 표시를 남긴 루프면 같은 번들이다
    if (loopMode(run) !== null) return !ancestors(one.pid, byPid).some(marked)
    return run.bundle === null || !knowsFolderMove(run.bundle)
  })
}

// ---- 도는 명령 ----

const expand = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path)

// 경로가 저장소 main 의 것인지. 경로가 든 저장소와, 경로에 있는 작업 폴더마다 그 바로 위 폴더를 본다.
// git 이 아닌 홈은 작업 폴더로만 알 수 있고, 다른 작업 폴더 안에 둔 저장소도 있어 하나라도 맞으면 그렇다고 본다. 아직 없는 파일이면 있는 상위 폴더로 본다
function belongs(path: string, main: string): boolean {
  const parts = path.split(sep)
  const holders = parts.flatMap((part, n) => (n > 0 && isWorkFolderName(part) ? [parts.slice(0, n).join(sep) || sep] : []))
  return [path, ...holders].some((one) => {
    let at = one
    while (!existsSync(at) && at !== dirname(at)) at = dirname(at)
    return mainCheckout(statSync(at, { throwIfNoEntry: false })?.isDirectory() === false ? dirname(at) : at) === main
  })
}

// 있는지 보지 않아도 경로라고 알 수 있는 상대 경로. feat/a 같은 브랜치 이름과 구분한다
const plainlyPath = (word: string): boolean => /^\.{1,2}(?:\/|$)/.test(word) || word.split("/").some(isWorkFolderName)

// 인자에서 경로로 볼 낱말. 공백이 든 경로는 다음 옵션 앞까지 이어 붙여 있는 것을 고른다
function pathWords(args: string): string[] {
  const words = args.split(/\s+/).filter(Boolean)
  return words.flatMap((word, n) => {
    const first = word.replace(/^--[\w-]+=/, "").replace(/^path:/, "")
    if (!plainlyPath(first) && (!first.includes("/") || first.includes("://"))) return []
    let [whole, best] = [first, first]
    for (const next of words.slice(n + 1)) {
      if (next.startsWith("--")) break
      whole += ` ${next}`
      if (existsSync(expand(whole))) best = whole
    }
    return [best]
  })
}

// 저장소 main 에서 도는 orch 명령과 훅. 부른 명령과 그 부모는 세지 않는다. 상주 루프는 잠금(loop.lock)으로 보므로 여기서는 그 자식만 센다.
// 인자의 경로가 하나라도 main 의 것이면 이 저장소의 명령이다. 다른 저장소에서 --worktree 나 --spec 으로 이 저장소의 일을 할 수 있다.
// 다른 저장소의 명령은 --repo 나, 자식의 --repo 나, 작업 폴더로 알아본다. 그래도 모르면 이 저장소로 본다
export function commandsIn(main: string, table: Process[], cwds: Cwds = readCwds): (Process & { script: string })[] {
  const byPid = new Map(table.map((one) => [one.pid, one]))
  const own = new Set([process.pid, ...ancestors(process.pid, byPid)])
  const whereOf = cwdReader(cwds)
  const runs = table.flatMap((one) => {
    const run = own.has(one.pid) ? null : orchRun(one.command, () => whereOf(one.pid))
    return run === null || waitsLong(run) || runsLoop(run) ? [] : [{ one, run }]
  })
  type Run = (typeof runs)[number]
  const touches = ({ one, run }: Run): boolean =>
    pathWords(run.args).some((word) => {
      const path = expand(word)
      if (isAbsolute(path)) return belongs(path, main)
      const cwd = whereOf(one.pid)
      if (cwd === null) return plainlyPath(path)
      const full = resolve(cwd, path)
      return (plainlyPath(path) || existsSync(full)) && belongs(full, main)
    })
  // 폴더를 모르거나 도는 사이 지워졌으면 이 저장소의 것으로 본다. 지워진 워크트리는 어느 저장소의 것이었는지 알 수 없다
  const inside = (dir: string | null): boolean => dir === null || !existsSync(dir) || belongs(dir, main)
  const runsHere = ({ one }: Run): boolean => {
    const named = repoArgOf(one.command)
    if (named !== null) return named === main
    // 상대 경로로 준 --repo 는 작업 폴더의 저장소와 다를 수 있다
    const given = /(?:^|\s)--repo[=\s]+(\S+)/.exec(one.command)?.[1]
    const cwd = whereOf(one.pid)
    if (given !== undefined) return inside(cwd === null ? null : resolve(cwd, expand(given)))
    const child = runs.find((other) => other.one.ppid === one.pid && repoArgOf(other.one.command) !== null)
    return child ? repoArgOf(child.one.command) === main : inside(cwd)
  }
  return runs.filter((each) => runsHere(each) || touches(each)).map(({ one, run }) => ({ ...one, script: run.script }))
}
