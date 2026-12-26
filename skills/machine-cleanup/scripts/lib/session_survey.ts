// 맥과 리눅스 서버가 함께 쓰는 에이전트 세션과 대화 기록 판정. 읽기 전용이다.
//
// ps 와 lsof 출력 해석, 대화 기록 폴더 크기, 워크트리가 사라진 Claude 기록 찾기를 둔다.
// 어느 기록 폴더를 볼지는 부르는 쪽이 정한다. 맥 전용 경로는 survey_sessions.ts 가 갖는다.

import { closeSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { readFirstLines } from "../io.ts"
import { pyHead, pySplitLines, pyStrCompare } from "../kit/py.ts"
import {
  basename,
  exists,
  expanduser,
  isDir,
  isFile,
  isSymlink,
  loadJson,
  mtimeSeconds,
  osJoin,
  parsePyFloat,
  parsePyInt,
  pyFixed,
  pyResolve,
  pyRound,
  pyTime,
  splitWhitespace,
  walk,
} from "../pylike.ts"

// 공식 설치본의 실행 파일은 이름이 버전 번호다(`~/.local/share/claude/versions/2.1.3`)
const CLAUDE_VERSION_RE = /\/claude\/versions\/[^/ ]+$/
const AGENT_SCRIPT_RE = /(?:^|\/)(?:claude|codex)(?:\.[cm]?js)?$|\/@anthropic-ai\/claude-code\/[^ ]+$|\/@openai\/codex\/[^ ]+$/
const CLAUDE_SCRIPT_RE = /(?:^|\/)claude(?:\.[cm]?js)?$|\/@anthropic-ai\/claude-(?:code|agent-sdk)\/[^ ]+$/
const JS_RUNTIME_RE = /^(?:node|nodejs|bun)\d*$/
// 값을 다음 단어로 받는 node 옵션
const RUNTIME_VALUE_OPTIONS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions"])
// 공백이 든 경로 하나로 이어 볼 단어 수
const PATH_WORDS = 20
export const HELPER_PREFIX_LEN = 150
export const HELPER_MIN_COUNT = 10
const CWD_SCAN_LINES = 50
export const ORPHAN_AGE_BUCKETS = [3, 7, 14, 30]
export const ORPHAN_EXAMPLES = 5

export type PsRow = { pid: number; ppid: number; hours: number; tty: string; rss_kb: number; cpu: number; command: string }

// ps 의 etime `[[dd-]hh:]mm:ss` 를 시간으로 바꾼다. 형식이 아니면 던진다
export function parseEtime(text: string): number {
  let rest = text.trim()
  let days = 0
  if (rest.includes("-")) {
    const at = rest.indexOf("-")
    days = parsePyInt(rest.slice(0, at))
    rest = rest.slice(at + 1)
  }
  const parts = rest.split(":").map(parsePyInt)
  while (parts.length < 3) parts.unshift(0)
  if (parts.length !== 3) throw new Error("too many values to unpack")
  const [hours, minutes, seconds] = parts
  return days * 24 + hours + minutes / 60 + seconds / 3600
}

// `ps -axo pid=,ppid=,etime=,tty=,rss=,pcpu=,command=` 출력을 목록으로 만든다
export function parsePs(output: string): PsRow[] {
  const rows: PsRow[] = []
  for (const line of pySplitLines(output)) {
    const fields = splitWhitespace(line, 6)
    if (fields.length < 7) continue
    try {
      rows.push({
        pid: parsePyInt(fields[0]),
        ppid: parsePyInt(fields[1]),
        hours: pyRound(parseEtime(fields[2]), 2),
        tty: fields[3],
        rss_kb: parsePyInt(fields[4]),
        cpu: parsePyFloat(fields[5]),
        command: fields[6],
      })
    } catch {
      continue
    }
  }
  return rows
}

// pid 부터 PID 1 까지 올라간 PID 집합
export function ancestors(pid: number, parents: Map<number, number>): Set<number> {
  const chain = new Set<number>()
  const seen = new Set<number>()
  while (pid && !seen.has(pid)) {
    seen.add(pid)
    chain.add(pid)
    if (pid === 1) break
    pid = parents.get(pid) ?? 0
  }
  return chain
}

export const isClaudePath = (path: string): boolean => basename(path) === "claude" || CLAUDE_VERSION_RE.test(path)
const isAgentPath = (path: string): boolean => isClaudePath(path) || basename(path) === "codex"

// words[start] 부터 이은 경로가 test 에 맞으면 그 끝 위치, 아니면 -1.
// ps 는 인자 사이와 경로 안의 공백을 구분해 주지 않는다. 더 짧은 경로가 실제 파일이면 거기서 끝난 것으로 보고, `-` 나 `/` 로 시작하는 단어는 다음 인자로 본다
function pathEnd(words: string[], start: number, test: (path: string) => boolean): number {
  let path = ""
  let next = false
  for (let i = start; i < Math.min(words.length, start + PATH_WORDS); i++) {
    if (i > start && !words[start].includes("/")) return -1
    if (i > start && /^[-/]/.test(words[i])) next = true
    path = i === start ? words[i] : `${path} ${words[i]}`
    const real = path.startsWith("/") && isFile(path)
    if (test(path) && (!next || real)) return i
    if (real) return -1
  }
  return -1
}

// 실행 파일이 exe 에 맞거나, node, bun 이 돌리는 스크립트가 script 에 맞는 명령줄인가
function runsProgram(command: string, exe: (path: string) => boolean, script: RegExp): boolean {
  const words = command.trim().split(" ")
  if (pathEnd(words, 0, exe) >= 0) return true
  let at = pathEnd(words, 0, (p) => JS_RUNTIME_RE.test(basename(p)))
  if (at < 0) return false
  for (at += 1; words[at]?.startsWith("-"); at++) if (RUNTIME_VALUE_OPTIONS.has(words[at])) at++
  return at < words.length && pathEnd(words, at, (p) => script.test(p)) >= 0
}

// 실행 파일이나 node, bun 이 돌리는 스크립트가 claude 또는 codex 인 프로세스인가. 알아보지 못하면 세션을 helper 로 보고 끝낼 수 있다
export const isAgent = (command: string): boolean => /claude|codex/.test(command) && runsProgram(command, isAgentPath, AGENT_SCRIPT_RE)

// claude 만. Agent SDK 가 띄운 세션도 든다
export const isClaude = (command: string): boolean => command.includes("claude") && runsProgram(command, isClaudePath, CLAUDE_SCRIPT_RE)

// pid 의 자손 가운데 에이전트 세션의 PID. 부모(터미널의 login 등)를 끝내면 그 아래 세션도 끝난다
export function agentDescendants(pid: number, rows: { pid: number; ppid: number; command: string }[]): number[] {
  const parents = new Map(rows.map((r) => [r.pid, r.ppid]))
  return rows.filter((r) => r.pid !== pid && isAgent(r.command) && ancestors(r.pid, parents).has(pid)).map((r) => r.pid)
}

// 명령줄 앞 prefixLen 자가 같은 프로세스가 minCount 개 이상인 묶음을 RSS 순으로 돌려준다
export function groupHelpers(rows: { command: string; rss_kb: number }[], prefixLen = HELPER_PREFIX_LEN, minCount = HELPER_MIN_COUNT) {
  const groups = new Map<string, { command: string; rss_kb: number }[]>()
  for (const r of rows) {
    const key = pyHead(r.command, prefixLen)
    groups.set(key, [...(groups.get(key) ?? []), r])
  }
  const out = [...groups].filter(([, v]) => v.length >= minCount).map(([key, v]) => ({ command: key, count: v.length, rss_kb: v.reduce((sum, r) => sum + r.rss_kb, 0) }))
  return out.sort((a, b) => b.rss_kb - a.rss_kb)
}

// `lsof -Fpn` 출력을 {pid: cwd} 로 만든다
export function parseLsofCwd(output: string): Map<number, string> {
  const result = new Map<number, string>()
  let pid: number | null = null
  for (const line of pySplitLines(output)) {
    if (line.startsWith("p")) pid = parsePyInt(line.slice(1))
    else if (line.startsWith("n") && pid !== null) result.set(pid, line.slice(1))
  }
  return result
}

// base 아래 전체 바이트와 ageDays 보다 오래된 파일 바이트를 센다
export function dirSizes(base: string, ageDays: number): [number, number] {
  const cutoff = pyTime() - ageDays * 86400
  let total = 0
  let old = 0
  for (const step of walk(base)) {
    for (const name of step.filenames) {
      let st
      try {
        st = lstatSync(osJoin(step.current, name), { bigint: true })
      } catch {
        continue
      }
      total += Number(st.size)
      if (mtimeSeconds(st) < cutoff) old += Number(st.size)
    }
  }
  return [total, old]
}

// `*` 가 폴더 이름 하나를 뜻하는 경로 패턴의 glob.glob. 점으로 시작하는 이름은 `*` 에 들지 않고 결과는 이름순이다
function globStar(pattern: string): string[] {
  let found = [pattern.startsWith("/") ? "/" : ""]
  for (const part of pattern.split("/").filter((p) => p !== "")) {
    const next: string[] = []
    for (const base of found) {
      if (part.includes("*")) {
        let names: string[]
        try {
          names = readdirSync(base || ".")
        } catch {
          continue
        }
        for (const name of names) if (!name.startsWith(".")) next.push(osJoin(base, name))
      } else next.push(osJoin(base, part))
    }
    found = next
  }
  return found.filter(isDir).sort(pyStrCompare)
}

export function expandLogDirs(patterns: string[]): string[] {
  const out: string[] = []
  for (const pattern of patterns) {
    const expanded = expanduser(pattern)
    if (expanded.includes("*")) out.push(...globStar(expanded))
    else if (isDir(expanded)) out.push(expanded)
  }
  return out
}

// 같은 실제 경로(realpath)를 가리키는 폴더를 한 묶음으로 합친다. 묶음의 대표는 실제 경로와 같은 폴더이고, 없으면 먼저 나온 폴더다.
// links 는 대표가 아닌 나머지 폴더(심볼릭 링크로 같은 곳을 가리킨다)이고, 입력 순서를 지킨다
export function groupByRealpath(dirs: string[]): { dir: string; links: string[] }[] {
  const groups = new Map<string, string[]>()
  for (const dir of dirs) {
    const real = pyResolve(dir)
    groups.set(real, [...(groups.get(real) ?? []), dir])
  }
  return [...groups].map(([real, members]) => {
    const dir = members.includes(real) ? real : members[0]
    return { dir, links: members.filter((m) => m !== dir) }
  })
}

// Claude 대화 기록 폴더. CLAUDE_CONFIG_DIR 이 있으면 그 아래 projects 다
export function claudeProjectsDir(environ: Record<string, string | undefined> = process.env): string {
  return osJoin(expanduser(environ.CLAUDE_CONFIG_DIR || "~/.claude"), "projects")
}

// 폴더의 `.jsonl` 을 이름순으로 열어 앞 maxLines 줄에서 처음 나온 `cwd` 값을 돌려준다. 못 읽으면 null
export function readCwd(folder: string, maxLines = CWD_SCAN_LINES): string | null {
  let names: string[]
  try {
    names = readdirSync(folder)
      .filter((n) => n.endsWith(".jsonl"))
      .sort(pyStrCompare)
  } catch {
    return null
  }
  for (const name of names) {
    let lines: string[]
    try {
      lines = readFirstLines(osJoin(folder, name), maxLines)
    } catch {
      continue
    }
    for (const line of lines) {
      let obj: unknown
      try {
        obj = loadJson(line)
      } catch {
        continue
      }
      const cwd = obj !== null && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>).cwd : undefined
      if (typeof cwd === "string" && cwd) return cwd
    }
  }
  return null
}

const CWD_RE = /"cwd"\s*:\s*("(?:[^"\\]|\\.){1,4096}")/g
// 조각 경계에 걸린 `cwd` 값을 놓치지 않게 다음 조각 앞에 붙이는 글자 수. CWD_RE 가 맞는 가장 긴 글자보다 길다
const CWD_CARRY = 10_000

// 파일 전체에 나온 `cwd` 값. 문자열 안에 옮겨 적힌 `\"cwd\"` 는 세지 않는다. 큰 기록도 통째로 메모리에 올리지 않는다
function fileCwds(path: string): Set<string> {
  const found = new Set<string>()
  const fd = openSync(path, "r")
  try {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
    const chunk = Buffer.alloc(1 << 22)
    let carry = ""
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null)
      const text = carry + (n ? decoder.decode(chunk.subarray(0, n), { stream: true }) : decoder.decode())
      for (const m of text.matchAll(CWD_RE)) {
        try {
          found.add(JSON.parse(m[1]) as string)
        } catch {
          continue
        }
      }
      if (n === 0) return found
      carry = text.slice(-CWD_CARRY)
    }
  } finally {
    closeSync(fd)
  }
}

// 폴더의 모든 기록(하위 폴더의 `.jsonl` 포함)에서 아직 있는 `cwd` 를 찾는다. 모두 사라졌으면 null 이다.
// 여러 작업 폴더의 기록이 한 폴더에 섞일 수 있다. 읽지 못한 기록이나 하위 폴더가 있으면 살아 있는지 알 수 없어 unreadable 로 그 경로를 돌려준다
export function liveCwd(folder: string): { path: string; unreadable: boolean } | null {
  const seen = new Set<string>()
  const visit = (path: string, directory: boolean): { path: string; unreadable: boolean } | null => {
    try {
      if (directory) {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.name.endsWith(".jsonl")) continue
          const found = visit(osJoin(path, entry.name), entry.isDirectory())
          if (found) return found
        }
        return null
      }
      for (const cwd of fileCwds(path)) {
        if (seen.has(cwd)) continue
        // 권한이 없어 볼 수 없는 경로는 던진다. 사라진 것으로 보지 않는다
        if (statSync(cwd, { throwIfNoEntry: false })) return { path: cwd, unreadable: false }
        seen.add(cwd)
      }
      return null
    } catch {
      return { path, unreadable: true }
    }
  }
  return visit(folder, true)
}

// 폴더 아래 전체 바이트와 파일의 가장 늦은 수정 시각을 돌려준다. 파일이 없으면 시각은 null
export function folderStats(folder: string): [number, number | null] {
  let total = 0
  let newest: number | null = null
  for (const step of walk(folder)) {
    for (const name of step.filenames) {
      let st
      try {
        st = lstatSync(osJoin(step.current, name), { bigint: true })
      } catch {
        continue
      }
      total += Number(st.size)
      const mtime = mtimeSeconds(st)
      if (newest === null || mtime > newest) newest = mtime
    }
  }
  return [total, newest]
}

export type Orphan = { path: string; cwd: string; newest_mtime: number; size_bytes: number }

// base 의 하위 폴더 가운데 기록 안의 cwd 경로가 하나도 남지 않은 것을 크기 큰 순서로 돌려준다.
// 읽지 못한 기록이나 폴더가 있어 확인하지 못한 폴더는 빼고, 읽지 못한 경로를 onUnknown 으로 알린다.
// newestBefore(초)를 주면 그 시각 이후에 바뀐 파일이 하나라도 있는 폴더는 기록을 열지 않고 뺀다. 폴더 자체가 아니라 안쪽 폴더까지 모든 파일의 수정 시각을 본다
export function findOrphanSessions(base: string, onUnknown: (path: string) => void = () => {}, newestBefore?: number): Orphan[] {
  const out: Orphan[] = []
  let names: string[]
  try {
    names = readdirSync(base).sort(pyStrCompare)
  } catch {
    return out
  }
  for (const name of names) {
    const folder = osJoin(base, name)
    if (isSymlink(folder) || !isDir(folder)) continue
    const early = newestBefore === undefined ? null : folderStats(folder)
    if (early && newestBefore !== undefined && (early[1] === null || early[1] >= newestBefore)) continue
    const cwd = readCwd(folder)
    if (cwd === null || exists(cwd)) continue
    const live = liveCwd(folder)
    if (live?.unreadable) onUnknown(live.path)
    if (live) continue
    const [size, newest] = early ?? folderStats(folder)
    if (newest === null) continue
    out.push({ path: folder, cwd, newest_mtime: newest, size_bytes: size })
  }
  return out.sort((a, b) => b.size_bytes - a.size_bytes)
}

// N일 넘은 후보의 {일수: [개수, 바이트]}. 큰 일수가 작은 일수 묶음에 포함된다
export function orphanBuckets(orphans: { newest_mtime: number; size_bytes: number }[], now: number, buckets = ORPHAN_AGE_BUCKETS): Map<number, [number, number]> {
  const result = new Map<number, [number, number]>()
  for (const days of buckets) {
    const picked = orphans.filter((o) => o.newest_mtime < now - days * 86400)
    result.set(days, [picked.length, picked.reduce((sum, o) => sum + o.size_bytes, 0)])
  }
  return result
}

export function human(num: number): string {
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (num < 1024 || unit === "GB") return `${pyFixed(num, 1)}${unit}`
    num /= 1024
  }
  return ""
}
