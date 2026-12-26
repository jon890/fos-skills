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
//   2. 명령줄, 작업 폴더, 열린 파일로 그 폴더를 쓰는 프로세스가 없다(ps, lsof)
//   3. 안의 모든 항목이 하루 넘게 바뀌지 않았다. 압축을 풀거나 복사하면 수정 시각이 옛날 값일 수 있어 상태 변경 시각(ctime)도 본다
//
// 살아 있는 세션은 `<설정 폴더>/sessions/<pid>.json` 의 세션 id 로 안다. 이 기록이 없는 claude 프로세스는
// 그 작업 폴더에서 연 적이 있는 세션(대화 기록과 임시 폴더의 이름)을 모두 살아 있는 것으로 본다.
// 번호 폴더의 번호는 세션 id 의 sha256 앞 8바이트를 10^12 로 나눈 나머지다. 세션 기록과 번호 모두 공식 문서에 없는 내부 형식이라,
// 지금 세션의 번호 폴더가 계산한 자리에 없으면 규칙이 바뀐 것으로 보고 번호 폴더를 모두 후보에서 뺀다.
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

// lines 는 임시 폴더를 가리키는 ps 와 lsof 의 줄이다. live 는 살아 있는 세션 id, numbersKnown 은 번호 규칙을 확인했는지다
export type Usage = { lines: { pid: string; text: string }[]; current: string | null; live: Set<string>; numbersKnown: boolean }

// `lsof -Fpfn` 출력에서 프로세스마다 이름과 작업 폴더를 모은다
function parseLsof(output: string): { lines: { pid: string; text: string }[]; cwds: Map<string, string> } {
  const lines: { pid: string; text: string }[] = []
  const cwds = new Map<string, string>()
  let pid = ""
  let fd = ""
  for (const line of pySplitLines(output)) {
    const value = line.slice(1)
    if (line.startsWith("p")) pid = value
    else if (line.startsWith("f")) fd = value
    else if (line.startsWith("n")) {
      lines.push({ pid, text: value })
      if (fd === "cwd") cwds.set(pid, value)
    }
  }
  return { lines, cwds }
}

// 모든 사용자의 프로세스. mine 은 지금 사용자의 것인지다. 다른 사용자의 claude 는 임시 폴더도 다르다
function readProcs(): { pid: string; mine: boolean; text: string }[] {
  const done = runText(["ps", "-axww", "-o", "pid=,uid=,command="], { timeoutSec: 30, closeStdin: true })
  if (done.failure || done.code !== 0) throw new Error(`ps 를 실행하지 못했다: ${done.message || done.stderr.trim() || `종료 코드 ${done.code}`}`)
  const rows = pySplitLines(done.stdout).map((line) => splitWhitespace(line, 2))
  return rows.filter((f) => f.length === 3).map(([pid, uid, text]) => ({ pid, mine: Number(uid) === process.getuid?.(), text }))
}

function readLsof(): string {
  const done = runText(["lsof", "-n", "-P", "-w", "-Fpfn"], { timeoutSec: 120, closeStdin: true })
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

// 설정 폴더마다 `sessions/<pid>.json` 을 읽어 {pid: 세션 id} 로. 읽지 못한 기록은 뺀다(그 프로세스는 기록이 없는 claude 로 다룬다)
function sessionRecords(configs: string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const file of configs.flatMap((dir) => listDir(osJoin(dir, "sessions")).map((n) => osJoin(osJoin(dir, "sessions"), n)))) {
    const pid = /\/(\d+)\.json$/.exec(file)?.[1]
    if (!pid) continue
    try {
      const { sessionId } = loadJson(readFileSync(file, "utf8")) as { sessionId?: unknown }
      if (typeof sessionId === "string" && UUID_RE.test(sessionId)) out.set(pid, sessionId)
    } catch {
      continue
    }
  }
  return out
}

// cwd 에서 연 적이 있는 세션 id. Claude Code 는 작업 폴더 경로의 영문자와 숫자 밖의 글자를 `-` 로 바꿔 폴더 이름으로 쓴다
function sessionsOf(cwd: string, root: string, configs: string[]): string[] {
  const folder = cwd.replace(/[^a-zA-Z0-9]/g, "-")
  // 긴 이름은 Claude Code 가 잘라서 써 맞춰 볼 수 없다
  if (!cwd.startsWith("/") || folder.length > 200) throw new Error("작업 폴더로 세션을 찾지 못했다")
  const logs = configs.flatMap((dir) => listDir(osJoin(osJoin(dir, "projects"), folder))).map((n) => n.replace(/\.jsonl$/, ""))
  return [...logs, ...listDir(osJoin(root, folder))].filter((n) => UUID_RE.test(n))
}

// 지금 임시 폴더를 쓰는 프로세스와 살아 있는 세션을 읽는다. 확인하지 못하면 던진다
export function readUsage(root: string): Usage {
  const current = process.env.CLAUDE_CODE_SESSION_ID || null
  if (current === null && process.env.CLAUDECODE) throw new Error("지금 세션의 id(CLAUDE_CODE_SESSION_ID)를 알 수 없다")
  const procs = readProcs()
  const lsof = parseLsof(readLsof())
  const configs = expandLogDirs([...CONFIG_DIRS, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : [])])
  const records = sessionRecords(configs)
  const live = new Set<string>(current === null ? [] : [current])
  for (const { pid, mine, text } of procs) {
    const id = records.get(pid)
    if (id) live.add(id)
    else if (mine && isClaude(text)) {
      try {
        for (const found of sessionsOf(lsof.cwds.get(pid) ?? "", root, configs)) live.add(found)
      } catch (error) {
        throw new Error(`claude 프로세스 ${pid} 의 세션을 알 수 없다: ${(error as Error).message}`)
      }
    }
  }
  const hasNumber = (id: string) => exists(osJoin(root, `s/${numberOf(id)}`))
  const numbersKnown = current !== null ? hasNumber(current) : live.size === 0 || [...live].some(hasNumber)
  const mark = `${basename(root)}/`
  return { lines: [...procs, ...lsof.lines].filter((l) => l.text.includes(mark)), current, live, numbersKnown }
}

// text 에 tail 경로나 그 아래가 나오는가. `s/123` 이 `s/1234` 에 걸리지 않게 다음 글자를 본다
function mentions(text: string, tail: string): boolean {
  for (let at = text.indexOf(tail); at >= 0; at = text.indexOf(tail, at + 1)) if (!/[\w-]/.test(text[at + tail.length] ?? "")) return true
  return false
}

// 후보에서 빼는 이유. 후보면 null.
// 경로는 `claude-<uid>/...` 부분만 맞춘다. 맥에서는 같은 폴더를 /tmp 와 /private/tmp 두 가지로 적는다
export function whyKept(session: Session, seen: Measured, usage: Usage, root: string, now: number): string | null {
  const is = (id: string) => session.id === id || session.number === numberOf(id)
  if (usage.current !== null && is(usage.current)) return "지금 세션이다"
  if ([...usage.live].some(is)) return "살아 있는 세션이다"
  const pids = [...new Set(usage.lines.filter((l) => mentions(l.text, `${basename(root)}/${session.rel}`)).map((l) => l.pid))]
  if (pids.length) return `쓰는 프로세스가 있다(PID ${pids.join(", ")})`
  if (session.number !== null && !usage.numbersKnown) return "확인하지 못함: 번호가 어느 세션인지 알 수 없다"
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
    const why = usage === null ? "확인하지 못함: 쓰는 프로세스를 읽지 못했다" : (whyKept(session, seen, usage, root, now) ?? (id === null ? "확인하지 못함: 폴더가 사라졌다" : null))
    if (why === null && id) items.push({ path: session.path, size_bytes: seen.size_bytes, changed_ns: String(seen.changed_ns), dev: id.dev, ino: id.ino, birthtime_ns: id.birthtime_ns })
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
