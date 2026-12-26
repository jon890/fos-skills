#!/usr/bin/env node
// Claude Code 의 임시 폴더에 남은 세션 폴더의 크기, 마지막으로 바뀐 시각, 쓰는 중인지를 조사한다. 읽기 전용이다.
//
// 사용법: survey_agent_tmp.ts [--json-out FILE]
//
// 보는 곳은 `/private/tmp/claude-<uid>` 이고, `CLAUDE_CODE_TMPDIR` 이 있으면 그 아래 `claude-<uid>` 다.
// 아는 배치는 둘이다(Claude Code 2.1.358 에서 확인).
//   `s/<12자리 번호>/scratchpad`          번호 폴더 안에 scratchpad 하나만 있을 때만 안다
//   `<작업 폴더 이름>/<세션 id>/`           작업 폴더 이름은 `-` 로 시작하고 세션 id 는 UUID 다
// 그 밖의 파일, 폴더, 링크는 모르는 모양이라 크기만 보이고 후보에 넣지 않는다.
//
// 후보는 아래를 모두 확인한 세션 폴더다. 하나라도 확인하지 못하면 후보에서 빼고 이유를 보인다.
//   1. 지금 세션(`CLAUDE_CODE_SESSION_ID`)도, 살아 있는 다른 세션도 아니다
//   2. 명령줄, 작업 폴더, 열린 파일로 그 세션의 폴더를 쓰는 프로세스가 없다(ps, lsof). 한 세션의 번호 폴더와 세션 id 폴더는 짝이라,
//      한쪽을 쓰는 프로세스가 있으면 다른 쪽도 뺀다. 환경 변수로만 가리키는 폴더는 ps 와 lsof 에 보이지 않는다
//   3. 안의 모든 항목이 하루 넘게 바뀌지 않았다. 압축을 풀거나 복사하면 수정 시각이 옛날 값일 수 있어 상태 변경 시각(ctime)도 본다
//
// 살아 있는 세션은 `<설정 폴더>/sessions/<pid>.json` 의 세션 id 로 안다. 프로세스보다 먼저 쓴 기록은 PID 가 같은 옛 프로세스의 것이라 버린다.
// 기록을 찾지 못한 claude 프로세스가 하나라도 있으면 어느 폴더가 그 세션의 것인지 알 수 없어 후보를 만들지 않고 PID 를 보인다.
// 번호 폴더의 번호는 세션 id 의 sha256 앞 8바이트를 10^12 로 나눈 나머지다. 세션 기록과 번호 모두 공식 문서에 없는 내부 형식이라,
// 규칙이 바뀌었을 수 있다고 보고 번호 폴더마다 주인을 찾는다. 디스크의 세션 id 폴더, 대화 기록, 지금 세션, 살아 있는 세션의 id 로 계산한 번호면 주인을 안다.
// 대화 기록(`<설정 폴더>/projects/*/<세션 id>.jsonl`)은 이름만 본다. 짝의 세션 id 폴더만 지워져도 남은 번호 폴더의 주인을 잃지 않게 한다.
// 살아 있는 세션에 번호 폴더가 없는 것이 정상인 환경도 있어, 없다는 것만으로 규칙이 바뀌었다고 보지 않는다.
//   - 살아 있는 세션의 번호 폴더가 모두 계산한 자리에 있으면 규칙을 확인한 것이다. 주인을 모르는 번호 폴더도 후보가 될 수 있다
//   - 확인하지 못했고 주인을 모르는 폴더가 `s/` 에 하나라도 있으면, 새 규칙으로 만든 살아 있는 세션의 것일 수 있어 번호 폴더를 모두 뺀다
//   - 확인하지 못했고 프로세스가 주인을 모르는 `s/` 아래를 쓰면, 어느 세션의 짝인지 알 수 없어 세션 id 폴더도 모두 뺀다
// 옛 폴더끼리 번호가 맞는 것은 확인으로 보지 않는다. 규칙이 바뀌어도 옛 폴더는 여전히 맞는다.
//
// 폴더 하나에 120초, 모두 600초까지 훑는다. 넘으면 확인하지 못한 것으로 적는다.
// --json-out 은 후보를 `delete_agent_tmp.ts` 입력 형식으로 쓴다.
//
// 종료 코드: 0 조사 완료, 1 쓰는 프로세스를 확인하지 못함(크기만 보이고 후보를 만들지 않는다), 2 인자 오류.

import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, writeFileSync, type BigIntStats } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { clock, isMain, rjust, runText, write } from "./io.ts"
import { pySplitLines, pyStrCompare } from "./kit/py.ts"
import { psEnv } from "./lib/processes.ts"
import { expandLogDirs, isClaude } from "./lib/session_survey.ts"
import { basename, dirname, dumpJson, exists, formatLocal, loadJson, osErrorMessage, osJoin, PyFloat, pyResolve, pyTime, splitWhitespace } from "./pylike.ts"
import { entryId, humanKb } from "./survey_system.ts"

const USAGE = `usage: survey_agent_tmp.ts [-h] [--json-out FILE]
`

const HELP = `${USAGE}
Claude Code 의 임시 폴더에 남은 세션 폴더를 조사한다. 읽기 전용이다.

options:
  -h, --help       show this help message and exit
  --json-out FILE  정리 후보를 delete_agent_tmp.ts 입력으로 쓴다
`

const ENTRY: Entry = { prog: "survey_agent_tmp.ts", usage: USAGE, help: HELP, spec: { options: [{ name: "json-out", value: true }], positionals: [] } }

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const UUID_RE = new RegExp(`^${UUID}$`)
const SESSION_REL = new RegExp(`^(?:s/(\\d{12})|-[^/]*/(${UUID}))$`)
const CONFIG_DIRS = ["~/.claude", "~/Library/Application Support/orca/claude-profiles/*/home"]
export const QUIET_SEC = 86400
export type Limits = { folderSec: number; totalSec: number }
export const LIMITS: Limits = { folderSec: 120, totalSec: 600 }
const START_SLACK_SEC = 5
// Chrome 확장이 띄우는 도우미. Chrome 을 켜 둔 동안 떠 있고, 세션 기록도 세션 폴더도 만들지 않는다(Claude Code 2.1.358 에서 확인).
// 다른 인자에 이 글자가 든 세션을 놓치지 않게 실행 파일 바로 뒤만 본다
const CHROME_HOST_RE = /^\S*(?:\/claude\/versions\/[^/\s]+|(?<![^/\s])claude) --chrome-native-host(?:\s|$)/
// 모르는 모양은 큰 것부터 이만큼만 보인다. 세션마다 생기는 작은 상태 파일이 많다
const UNKNOWN_SHOWN = 20

// Claude Code 의 임시 폴더. 맥의 /tmp 는 /private/tmp 링크라 실제 경로로 바꾼다
export const agentTmpRoot = (): string => osJoin(pyResolve(process.env.CLAUDE_CODE_TMPDIR || "/tmp"), `claude-${process.getuid?.()}`)

function lstat(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true })
  } catch {
    return null
  }
}

const isRealDir = (path: string): boolean => lstat(path)?.isDirectory() ?? false

// 임시 폴더를 믿을 수 없으면 이유 문장, 아니면 null. /tmp 는 누구나 쓸 수 있어 소유자를 본다
export function rootProblem(root: string): string | null {
  const st = lstat(root)
  if (!st?.isDirectory()) return "임시 폴더가 폴더가 아니다"
  return Number(st.uid) === process.getuid?.() ? null : "임시 폴더의 소유자가 지금 사용자가 아니다"
}

export type Session = { path: string; rel: string; id: string | null; number: string | null }

// 디스크를 보지 않고 경로의 끝이 `<작업 폴더 이름>/<세션 id>` 면 그 세션 id
export const sessionIdOf = (path: string): string | null => SESSION_REL.exec(`${basename(dirname(path))}/${basename(path)}`)?.[2] ?? null

// path 가 아는 배치의 세션 폴더면 그 세션, 아니면 null. 링크는 폴더로 보지 않는다
export function sessionAt(root: string, path: string): Session | null {
  const rel = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : ""
  const m = SESSION_REL.exec(rel)
  if (!m || !isRealDir(dirname(path)) || !isRealDir(path)) return null
  if (m[1] === undefined) return { path, rel, id: m[2], number: null }
  try {
    const names = readdirSync(path)
    return names.length === 1 && names[0] === "scratchpad" && isRealDir(osJoin(path, "scratchpad")) ? { path, rel, id: null, number: m[1] } : null
  } catch {
    return null
  }
}

// 임시 폴더를 세션 폴더와 모르는 모양으로 나눈다. 읽지 못하면 던진다
function scan(root: string): { sessions: Session[]; unknown: string[] } {
  const sessions: Session[] = []
  const unknown: string[] = []
  const names = (dir: string) =>
    readdirSync(dir)
      .sort(pyStrCompare)
      .map((n) => osJoin(dir, n))
  for (const top of names(root)) {
    if ((basename(top) !== "s" && !basename(top).startsWith("-")) || !isRealDir(top)) {
      unknown.push(top)
      continue
    }
    for (const path of names(top)) {
      const session = sessionAt(root, path)
      if (session) sessions.push(session)
      else unknown.push(path)
    }
  }
  return { sessions, unknown }
}

// changed_ns 는 자신과 안의 모든 항목의 수정 시각과 상태 변경 시각 가운데 가장 늦은 것이다. why 가 있으면 끝까지 확인하지 못한 값이다
export type Measured = { size_bytes: number; changed_ns: bigint; why: string | null }

// 링크는 따라가지 않는다. 읽지 못한 항목이 있어도 나머지 크기는 센다
export function measure(path: string, deadline: number): Measured {
  const out: Measured = { size_bytes: 0, changed_ns: 0n, why: null }
  const linked = new Set<string>()
  let dev: bigint | null = null
  const queue = [path]
  while (queue.length) {
    if (clock() > deadline) {
      out.why = "시간 안에 다 훑지 못했다"
      return out
    }
    const current = queue.pop()!
    const st = lstat(current)
    if (!st) {
      out.why ??= `읽지 못한 항목이 있다: ${current}`
      continue
    }
    dev ??= st.dev
    if (st.dev !== dev) {
      out.why ??= `다른 볼륨이 붙어 있다: ${current}`
      continue
    }
    for (const at of [st.mtimeNs, st.ctimeNs]) if (at > out.changed_ns) out.changed_ns = at
    if (st.isDirectory()) {
      try {
        for (const name of readdirSync(current)) queue.push(osJoin(current, name))
      } catch {
        out.why ??= `읽지 못한 항목이 있다: ${current}`
      }
    } else if (st.nlink > 1n) {
      const key = String(st.ino)
      if (linked.has(key)) continue
      linked.add(key)
    }
    out.size_bytes += Number(st.blocks) * 512
  }
  return out
}

export const numberOf = (id: string): string => String(BigInt(`0x${createHash("sha256").update(id).digest("hex").slice(0, 16)}`) % 10n ** 12n).padStart(12, "0")

// users 는 세션 번호마다 그 세션의 폴더를 쓰는 PID 다. live 는 살아 있는 세션 id, strangers 는 세션을 알 수 없는 claude 의 PID 다.
// numbersKnown 은 번호 폴더가 살아 있는 세션의 것인지 가릴 수 있는지, unmatched 는 주인을 모르는 번호 폴더를 써서 어느 짝을 쓰는지 알 수 없는 PID 다
export type Usage = { users: Map<string, Set<string>>; current: string | null; live: Set<string>; strangers: string[]; numbersKnown: boolean; unmatched: string[] }

// `lsof -Fpn` 출력에서 프로세스마다 작업 폴더와 열린 파일의 이름을 모은다
function parseLsof(output: string): { pid: string; text: string }[] {
  const lines: { pid: string; text: string }[] = []
  let pid = ""
  for (const line of pySplitLines(output)) {
    if (line.startsWith("p")) pid = line.slice(1)
    else if (line.startsWith("n")) lines.push({ pid, text: line.slice(1) })
  }
  return lines
}

// started 는 시작 시각(초), mine 은 지금 사용자의 것인지다. 다른 사용자의 claude 는 임시 폴더도 다르다
type Row = { pid: string; ppid: string; mine: boolean; started: number; text: string }

function readProcs(): Row[] {
  const done = runText(["ps", "-axww", "-o", "pid=,ppid=,uid=,lstart=,command="], { timeoutSec: 30, closeStdin: true, env: psEnv() })
  // pid, ppid, uid, 요일, 월, 일, 시각, 연도, 명령
  const words = pySplitLines(done.stdout).map((line) => splitWhitespace(line, 8))
  const rows = words
    .filter((f) => f.length === 9)
    .map((f) => ({ pid: f[0], ppid: f[1], mine: Number(f[2]) === process.getuid?.(), started: Date.parse(`${f.slice(3, 8).join(" ")} UTC`) / 1000, text: f[8] }))
  // 이 프로세스가 목록에 있어야 제대로 읽은 것으로 본다
  if (done.failure || done.code !== 0 || !rows.some((r) => r.pid === String(process.pid)))
    throw new Error(`ps 로 프로세스를 읽지 못했다: ${done.message || done.stderr.trim() || `종료 코드 ${done.code}`}`)
  return rows
}

// 이 프로세스와 그 조상의 PID. 명령줄에 `--path` 로 받은 폴더가 들어 있어 쓰는 프로세스로 잡히면 안 된다
function ownPids(rows: Row[]): Set<string> {
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]))
  const own = new Set<string>()
  for (let pid: string | undefined = String(process.pid); pid !== undefined && !own.has(pid); pid = parents.get(pid)) own.add(pid)
  return own
}

function readLsof(): string {
  const done = runText(["lsof", "-n", "-P", "-w", "-Fpn"], { timeoutSec: 120, closeStdin: true })
  // lsof 는 일부 프로세스를 읽지 못해도 1 로 끝난다. 이 프로세스가 목록에 있어야 제대로 읽은 것으로 본다
  if (done.failure || done.code > 1 || !pySplitLines(done.stdout).includes(`p${process.pid}`))
    throw new Error(`lsof 로 열린 파일을 읽지 못했다: ${done.message || done.stderr.trim() || `종료 코드 ${done.code}`}`)
  return done.stdout
}

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

// 설정 폴더마다 `sessions/<pid>.json` 을 읽는다. 같은 PID 의 기록이 여러 폴더에 있을 수 있어 모두 모은다. 읽지 못한 기록은 뺀다
function sessionRecords(configs: string[]): { pid: string; id: string; startedAt: number }[] {
  const out: { pid: string; id: string; startedAt: number }[] = []
  for (const file of configs.flatMap((dir) => listDir(osJoin(dir, "sessions")).map((n) => osJoin(osJoin(dir, "sessions"), n)))) {
    const pid = /\/(\d+)\.json$/.exec(file)?.[1]
    if (!pid) continue
    try {
      const { sessionId, startedAt } = loadJson(readFileSync(file, "utf8")) as { sessionId?: unknown; startedAt?: unknown }
      if (typeof sessionId === "string" && UUID_RE.test(sessionId) && typeof startedAt === "number") out.push({ pid, id: sessionId, startedAt: startedAt / 1000 })
    } catch {
      continue
    }
  }
  return out
}

// 설정 폴더에 대화 기록이 남은 세션 id
const transcriptIds = (configs: string[]): string[] =>
  configs
    .map((dir) => osJoin(dir, "projects"))
    .flatMap((dir) => listDir(dir).flatMap((project) => listDir(osJoin(dir, project))))
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => name.slice(0, -".jsonl".length))
    .filter((id) => UUID_RE.test(id))

// 지금 임시 폴더를 쓰는 프로세스와 살아 있는 세션을 읽는다. 확인하지 못하면 던진다.
// knownIds 는 디스크에 없어도 번호의 주인으로 볼 세션 id 다. 삭제가 세션 id 폴더를 먼저 지워도 짝의 주인을 잃지 않게 한다
export function readUsage(root: string, knownIds: string[] = []): Usage {
  const current = process.env.CLAUDE_CODE_SESSION_ID || null
  if (current === null && process.env.CLAUDECODE) throw new Error("지금 세션의 id(CLAUDE_CODE_SESSION_ID)를 알 수 없다")
  const procs = readProcs()
  const opened = parseLsof(readLsof())
  const configs = expandLogDirs([...CONFIG_DIRS, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : [])])
  const records = sessionRecords(configs)
  const live = new Set<string>(current === null ? [] : [current])
  const strangers: string[] = []
  for (const { pid, mine, started, text } of procs) {
    // 세션 기록은 프로세스가 뜬 뒤에 쓴다. ps 의 시각은 초 단위로 어림한 값이라 조금 여유를 둔다
    const ids = records.filter((r) => r.pid === pid && r.startedAt >= started - START_SLACK_SEC).map((r) => r.id)
    for (const id of ids) live.add(id)
    if (!ids.length && mine && isClaude(text) && !CHROME_HOST_RE.test(text)) strangers.push(pid)
  }
  const hasNumber = (id: string) => exists(osJoin(root, `s/${numberOf(id)}`))
  const verified = live.size > 0 && [...live].every(hasNumber)
  const disk = exists(root) ? scan(root) : { sessions: [], unknown: [] }
  const owned = new Set([...disk.sessions.flatMap((s) => s.id ?? []), ...transcriptIds(configs), ...knownIds, ...live].map(numberOf))
  const ownerless = [...disk.sessions.filter((s) => s.number !== null).map((s) => s.path), ...disk.unknown.filter((p) => basename(dirname(p)) === "s" && isRealDir(p))].some(
    (p) => !owned.has(basename(p)),
  )
  const mark = `${basename(root)}/`
  const own = ownPids(procs)
  // 자신과 조상은 명령줄만 뺀다. 작업 폴더와 열린 파일은 쓰는 것이 맞다
  const lines = [...procs.filter((p) => !own.has(p.pid)), ...opened].filter((l) => l.text.includes(mark))
  const users = new Map<string, Set<string>>()
  for (const { pid, text } of lines) for (const number of numbersIn(text, root)) users.set(number, (users.get(number) ?? new Set()).add(pid))
  // 새 규칙의 이름은 12자리가 아닐 수도 있어 모양을 가리지 않는다
  const numbered = new RegExp(`${mark}s/([\\w-]+)`, "g")
  const unmatched = verified ? [] : lines.filter((l) => [...l.text.matchAll(numbered)].some((m) => !owned.has(m[1]))).map((l) => l.pid)
  return { users, current, live, strangers, numbersKnown: verified || !ownerless, unmatched: [...new Set(unmatched)] }
}

// text 에 나오는 세션 폴더와 그 아래 경로의 세션 번호. 세션 id 폴더도 번호로 바꿔 짝과 같은 값이 된다. 12자리나 UUID 뒤에 글자가 더 붙은 이름은 다른 폴더라 다음 글자를 본다.
// 경로는 `claude-<uid>/...` 부분만 맞춘다. 맥에서는 같은 폴더를 /tmp 와 /private/tmp 두 가지로 적는다
function numbersIn(text: string, root: string): string[] {
  const found = text.matchAll(new RegExp(`${basename(root)}/(?:s/(\\d{12})|-[^/]*/(${UUID}))(?![\\w-])`, "g"))
  return [...found].map((m) => m[1] ?? numberOf(m[2]))
}

// 후보에서 빼는 이유. 후보면 null
export function whyKept(session: Session, seen: Measured, usage: Usage, now: number): string | null {
  const number = session.number ?? numberOf(session.id!)
  const is = (id: string) => number === numberOf(id)
  if (usage.current !== null && is(usage.current)) return "지금 세션이다"
  if ([...usage.live].some(is)) return "살아 있는 세션이다"
  const pids = usage.users.get(number)
  if (pids) return `이 세션의 폴더를 쓰는 프로세스가 있다(PID ${[...pids].join(", ")})`
  if (session.number !== null && !usage.numbersKnown) return "확인하지 못함: 번호가 어느 세션인지 알 수 없다"
  if (usage.unmatched.length) return `확인하지 못함: 어느 세션의 것인지 모르는 번호 폴더를 쓰는 프로세스가 있다(PID ${usage.unmatched.join(", ")})`
  if (usage.strangers.length) return `확인하지 못함: 세션을 알 수 없는 claude 프로세스가 있다(PID ${usage.strangers.join(", ")})`
  if (seen.why) return `확인하지 못함: ${seen.why}`
  if (now - Number(seen.changed_ns) / 1e9 < QUIET_SEC) return "하루 안에 바뀌었다"
  return null
}

export type Item = { path: string; size_bytes: number; changed_ns: string; dev: string; ino: string; birthtime_ns: string }

const row = (seen: Measured, mark: string, path: string) =>
  `${rjust(humanKb(seen.size_bytes / 1024), 6)}${seen.why ? "+" : " "} ${seen.changed_ns ? formatLocal(Number(seen.changed_ns) / 1e9) : rjust("?", 16)}  ${path}${mark ? `  ${mark}` : ""}\n`

export function survey(jsonOut?: string, limits: Limits = LIMITS): number {
  const root = agentTmpRoot()
  write(1, `## Claude Code 임시 폴더 (${root})\n`)
  const items: Item[] = []
  const save = (): boolean => {
    if (!jsonOut) return true
    try {
      writeFileSync(jsonOut, dumpJson({ base: root, created: new PyFloat(pyTime()), items }))
      return true
    } catch (error) {
      write(2, `--json-out 을 쓸 수 없다: ${osErrorMessage(error, jsonOut)}\n`)
      return false
    }
  }
  let found: { sessions: Session[]; unknown: string[] }
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      write(1, "없음\n")
      return save() ? 0 : 2
    }
    const bad = rootProblem(root)
    if (bad) throw new Error(bad)
    found = scan(root)
  } catch (error) {
    write(2, `임시 폴더를 읽지 못해 정리 후보를 만들지 않았다: ${osErrorMessage(error)}\n`)
    return 1
  }
  const end = clock() + limits.totalSec
  const look = (path: string) => measure(path, Math.min(end, clock() + limits.folderSec))
  const measured = found.sessions.map((session) => ({ session, id: entryId(session.path), seen: look(session.path) }))
  const unknown = found.unknown.map((path) => ({ path, seen: look(path) })).sort((a, b) => b.seen.size_bytes - a.seen.size_bytes)

  // 오래 걸리는 훑기 뒤에 읽어야 훑는 사이에 쓰기 시작한 프로세스가 보인다
  let usage: Usage | null = null
  try {
    usage = readUsage(root)
  } catch (error) {
    write(2, `${(error as Error).message}\n쓰는 프로세스를 확인하지 못해 정리 후보를 만들지 않았다\n`)
  }
  const now = pyTime()
  for (const { session, id, seen } of measured.sort((a, b) => b.seen.size_bytes - a.seen.size_bytes)) {
    const lost = id === null ? "확인하지 못함: 폴더가 사라졌다" : "unread" in id ? `확인하지 못함: ${id.unread}` : null
    const why = usage === null ? "확인하지 못함: 쓰는 프로세스를 읽지 못했다" : (whyKept(session, seen, usage, now) ?? lost)
    if (why === null && id && !("unread" in id))
      items.push({ path: session.path, size_bytes: seen.size_bytes, changed_ns: String(seen.changed_ns), dev: id.dev, ino: id.ino, birthtime_ns: id.birthtime_ns })
    write(1, row(seen, why === null ? "[후보]" : `[유지] ${why}`, session.path))
  }
  if (measured.length === 0) write(1, "없음\n")
  if (measured.some((m) => m.seen.why)) write(1, "크기 뒤의 `+` 는 끝까지 훑지 못해 실제로는 더 크거나 더 늦게 바뀌었을 수 있다는 뜻이다\n")

  if (unknown.length) {
    write(1, "\n## 모르는 모양 (크기만 보이고 후보에 넣지 않는다)\n")
    for (const { path, seen } of unknown.slice(0, UNKNOWN_SHOWN)) write(1, row(seen, "", path))
    const rest = unknown.slice(UNKNOWN_SHOWN)
    if (rest.length) write(1, `그 밖 ${rest.length}개 ${humanKb(rest.reduce((sum, u) => sum + u.seen.size_bytes, 0) / 1024)}\n`)
  }
  write(1, `\n## 합계\n세션 폴더 ${measured.length}개 가운데 후보 ${items.length}개 ${humanKb(items.reduce((sum, i) => sum + i.size_bytes, 0) / 1024)}\n`)
  if (!save()) return 2
  return usage === null ? 1 : 0
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  return survey(args.options["json-out"] as string | undefined)
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
