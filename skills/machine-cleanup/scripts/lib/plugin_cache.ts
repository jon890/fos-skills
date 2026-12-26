// Claude 플러그인 캐시의 버전 폴더 판정. 조사(survey_plugin_cache.ts)와 삭제(delete_plugin_cache.ts)가 함께 쓴다. 읽기 전용이다.
//
// 캐시 폴더 구조는 `<plugins>/cache/<마켓>/<플러그인>/<버전>` 이다.
// `<plugins>` 는 `~/.claude/plugins`, `CLAUDE_CONFIG_DIR` 이 있으면 그 `plugins`, Orca 프로필마다의 `home/plugins` 다.
// 프로필의 폴더는 대개 같은 곳을 가리키는 링크라 캐시는 실제 경로(realpath) 기준으로 한 번만 센다.
//
// 「쓰는 버전」 은 두 가지다. 둘 중 하나라도 가리키면 정리 후보에 넣지 않는다.
//   1. 설치 기록: 각 `<plugins>/installed_plugins.json` 의 installPath 와 `<플러그인>@<마켓>` 의 version
//   2. 실행 중 프로세스: `ps -axww` 명령줄
// 두 곳 모두 `plugins/cache/<마켓>/<플러그인>/<버전>` 이나, 찾은 캐시의 실제 경로나 링크 경로 아래의 `<마켓>/<플러그인>/<버전>` 을 찾는다.
// 경로 앞부분(어느 프로필 링크를 거쳤는지)은 보지 않고 `<마켓>/<플러그인>/<버전>` 만 맞춘다. 캐시가 여럿이면 모두에서 지킨다(덜 지우는 쪽).
// 버전 이름이 다른 버전을 가리키는 링크이면 그 링크가 가리키는 폴더도 지킨다.
// 설치 기록 파일을 읽지 못하거나 ps 가 실패하면 던진다. 쓰는 버전을 모르면 후보를 만들지 않는다.

import { lstatSync, readdirSync } from "node:fs"
import { runText } from "../io.ts"
import { pySplitLines, pyStrCompare } from "../kit/py.ts"
import { exists, expanduser, isDir, isSymlink, loadJson, mtimeSeconds, osJoin, pyResolve, pyTime, splitWhitespace } from "../pylike.ts"
import { entryId } from "../survey_system.ts"
import { expandLogDirs, folderStats, groupByRealpath, isClaudePath } from "./session_survey.ts"

const PROFILE_PLUGINS = "~/Library/Application Support/orca/claude-profiles/*/home/plugins"
// 실패한 설치가 남긴 임시 폴더 이름의 표지
export const TMP_MARK = ".tmp~"
// 최근에 바뀐 임시 폴더는 설치가 진행 중일 수 있어 후보에 넣지 않는다
export const TMP_MIN_AGE_SEC = 3600
const CACHE_KEY = /plugins\/cache\/([^/\s'"]+)\/([^/\s'"]+)\/([^/\s'"]+)/g

export type Env = Record<string, string | undefined>

// 존재하는 `<plugins>` 폴더 목록(링크 포함, 중복 그대로)
export function pluginRoots(environ: Env = process.env): string[] {
  const patterns = ["~/.claude/plugins", PROFILE_PLUGINS]
  if (environ.CLAUDE_CONFIG_DIR) patterns.splice(1, 0, osJoin(expanduser(environ.CLAUDE_CONFIG_DIR), "plugins"))
  return expandLogDirs(patterns)
}

// 실제 경로 기준으로 합친 캐시 폴더. dir 은 실제 경로, links 는 같은 곳을 가리키는 다른 경로다
export function pluginCaches(roots: string[]): { dir: string; links: string[] }[] {
  const groups = groupByRealpath(roots.map((r) => osJoin(r, "cache")).filter(isDir))
  return groups.map(({ dir, links }) => {
    const real = pyResolve(dir)
    return { dir: real, links: [dir, ...links].filter((p) => p !== real) }
  })
}

// 실제 경로 기준으로 합친 설치 기록 파일
export function recordFiles(roots: string[]): string[] {
  const seen = new Set<string>()
  for (const root of roots) {
    const file = osJoin(root, "installed_plugins.json")
    if (exists(file)) seen.add(pyResolve(file))
  }
  return [...seen].sort(pyStrCompare)
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// 텍스트 안의 `plugins/cache/<마켓>/<플러그인>/<버전>` 을 `<마켓>/<플러그인>/<버전>` 키로 모은다.
// prefixes 는 찾은 캐시의 실제 경로와 링크 경로다. 캐시가 `plugins/cache` 가 없는 경로로 연결돼 있어도 그 경로 아래를 잡는다
export function cacheKeys(text: string, prefixes: string[] = []): string[] {
  const keys = [...text.matchAll(CACHE_KEY)].map((m) => `${m[1]}/${m[2]}/${m[3]}`)
  for (const prefix of prefixes) {
    const re = new RegExp(`${escapeRe(prefix.replace(/\/+$/, ""))}/([^/\\s'"]+)/([^/\\s'"]+)/([^/\\s'"]+)`, "g")
    for (const m of text.matchAll(re)) keys.push(`${m[1]}/${m[2]}/${m[3]}`)
  }
  return [...new Set(keys)]
}

// 설치 기록 본문에서 가리키는 버전 키를 모은다. 형식이 아니면 던진다
export function recordKeys(text: string, prefixes: string[] = []): Set<string> {
  const data = loadJson(text) as Record<string, unknown> | null
  const plugins = data && typeof data === "object" && !Array.isArray(data) ? data.plugins : undefined
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) throw new Error("installed_plugins.json 형식이 아니다(plugins 가 없다)")
  const keys = new Set<string>()
  for (const [id, list] of Object.entries(plugins as Record<string, unknown>)) {
    if (!Array.isArray(list)) throw new Error(`installed_plugins.json 형식이 아니다(${id} 가 목록이 아니다)`)
    const at = id.lastIndexOf("@")
    for (const rec of list) {
      if (!rec || typeof rec !== "object") continue
      const { installPath, version } = rec as Record<string, unknown>
      if (typeof installPath === "string") for (const key of cacheKeys(installPath, prefixes)) keys.add(key)
      if (at > 0 && typeof version === "string" && version) keys.add(`${id.slice(at + 1)}/${id.slice(0, at)}/${version}`)
    }
  }
  return keys
}

// 설치 기록 파일들이 가리키는 키. 하나라도 읽지 못하면 던진다
export function installedKeys(files: string[], read: (path: string) => string, prefixes: string[] = []): Set<string> {
  const keys = new Set<string>()
  for (const file of files) {
    let found: Set<string>
    try {
      found = recordKeys(read(file), prefixes)
    } catch (error) {
      throw new Error(`설치 기록을 읽지 못했다: ${file}: ${(error as Error).message}`)
    }
    for (const key of found) keys.add(key)
  }
  return keys
}

// `ps -axww -o pid=,command=` 출력에서 키마다 쓰는 PID 를 모은다.
// prefixes 는 cacheKeys 와 같다
export function runningKeys(psOutput: string, prefixes: string[] = []): Map<string, number[]> {
  const out = new Map<string, number[]>()
  for (const line of pySplitLines(psOutput)) {
    const [pidText, command] = splitWhitespace(line, 1)
    const pid = Number(pidText)
    if (!command || !Number.isInteger(pid)) continue
    for (const key of cacheKeys(command, prefixes)) out.set(key, [...(out.get(key) ?? []), pid])
  }
  return out
}

// 실행 중 프로세스의 명령줄을 읽는다. 실패하면 던진다
export function readPs(): string {
  const done = runText(["ps", "-axww", "-o", "pid=,command="], { timeoutSec: 30 })
  if (done.failure || done.code !== 0) throw new Error(`ps 를 실행하지 못했다: ${done.failure ?? `종료 코드 ${done.code}`} ${done.stderr.trim()}`.trim())
  return done.stdout
}

// `ps -o etime=` 의 경과 시간(`[[일-]시:]분:초`)을 초로. 꼴이 아니면 null
export function parseEtime(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (!m) return null
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])
}

// `ps -axww -o pid=,etime=,comm=` 출력에서 실행 파일이 claude 인 프로세스(Claude Code 세션)의 시작 시각(초).
// 세션은 명령줄에 플러그인 캐시 경로가 없어 runningKeys 로 보이지 않는다. 경과 시간을 읽지 못한 세션이 있으면 던진다
export function sessionStarts(psOutput: string, now: number): number[] {
  const out: number[] = []
  for (const line of pySplitLines(psOutput)) {
    const [pidText, etime, comm] = splitWhitespace(line, 2)
    if (!comm || !Number.isInteger(Number(pidText))) continue
    if (!isClaudePath(comm.trim())) continue
    const elapsed = parseEtime(etime)
    if (elapsed === null) throw new Error(`Claude 세션 ${pidText} 의 경과 시간을 읽지 못했다: ${etime}`)
    out.push(now - elapsed)
  }
  return out
}

// 실행 중인 Claude 세션의 시작 시각을 읽는다. 실패하면 던진다
export function readSessionStarts(now: number = pyTime()): number[] {
  const done = runText(["ps", "-axww", "-o", "pid=,etime=,comm="], { timeoutSec: 30 })
  if (done.failure || done.code !== 0) throw new Error(`ps 로 Claude 세션을 읽지 못했다: ${done.failure ?? `종료 코드 ${done.code}`} ${done.stderr.trim()}`.trim())
  return sessionStarts(done.stdout, now)
}

// 버전 폴더 경로마다 설치 기록에서 처음 빠진 것을 본 시각(초). 자동 정리가 상태 파일에 남긴다
export type RetiredSeen = Record<string, number>

// 이번에 본 버전 폴더로 기록을 고친다. 설치 기록에 있는 폴더는 빼고, 처음 빠진 폴더는 now 를 넣는다.
// 기록에 없던 기존 폴더도 now 다(실제로 빠진 시각보다 늦게 잡아 덜 지우는 쪽). 이번에 보지 않은 폴더는 아직 있으면 그대로 둔다
export function updateRetired(previous: RetiredSeen, seen: string[], recorded: Set<string>, now: number, exists: (path: string) => boolean): RetiredSeen {
  const out: RetiredSeen = {}
  for (const [path, at] of Object.entries(previous)) if (!seen.includes(path) && exists(path)) out[path] = at
  for (const path of seen) if (!recorded.has(path)) out[path] = previous[path] ?? now
  return out
}

// 세션이 그 버전을 읽고 있을 수 있는가. 가장 오래된 세션이 시작하기 전에 설치 기록에서 빠진 것을 본 버전만 아무 세션도 읽지 않는다고 본다.
// 사용자 범위와 프로젝트 범위가 다른 버전을 가리켜도 기록에서 빠진 시각은 버전마다 따로 본다
export function maybeLoaded(path: string, retired: RetiredSeen, starts: number[]): boolean {
  if (starts.length === 0) return false
  const at = retired[path]
  return at === undefined || at > Math.min(...starts)
}

// 키가 가리키는 폴더의 실제 경로 집합. 링크 버전이면 그 링크가 가리키는 폴더가 들어간다
export function protectedPaths(caches: string[], keys: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const key of keys) {
    for (const cache of caches) {
      const path = osJoin(cache, key)
      if (exists(path)) out.add(pyResolve(path))
    }
  }
  return out
}

export type Kind = "version" | "tmp" | "link"
export type CacheEntry = {
  path: string
  cache: string
  marketplace: string
  plugin: string
  name: string
  kind: Kind
  size_bytes: number
  newest_mtime: number | null
}

// 이름이 폴더 이름 하나인가(`/`, `..`, 빈 이름이 아니다)
export const plainName = (name: string): boolean => name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0")

const subdirs = (dir: string): string[] => {
  try {
    return readdirSync(dir)
      .filter((n) => plainName(n) && !n.startsWith("."))
      .sort(pyStrCompare)
  } catch {
    return []
  }
}

const mtimeOf = (path: string): number | null => {
  try {
    return mtimeSeconds(lstatSync(path, { bigint: true }))
  } catch {
    return null
  }
}

// 폴더 크기와 가장 늦은 수정 시각. 빈 폴더는 파일 시각이 없어 폴더 자체의 수정 시각도 함께 본다. 방금 만든 빈 임시 폴더를 오래된 것으로 보지 않기 위해서다
export function sizeAndLatest(path: string): [number, number | null] {
  const [size, newest] = folderStats(path)
  const own = mtimeOf(path)
  return [size, newest === null ? own : own === null ? newest : Math.max(newest, own)]
}

// 임시 폴더가 최근에 바뀌어 설치 중일 수 있는가. 시각을 하나도 읽지 못해도 그렇게 본다
export const recentTmp = (latest: number | null, now: number): boolean => latest === null || now - latest < TMP_MIN_AGE_SEC

// 캐시 한 곳의 버전 폴더, 임시 폴더, 링크 버전을 모은다. 링크인 마켓, 플러그인 폴더는 따라가지 않는다
export function scanCache(cache: string): CacheEntry[] {
  const out: CacheEntry[] = []
  for (const marketplace of subdirs(cache)) {
    const mdir = osJoin(cache, marketplace)
    if (isSymlink(mdir) || !isDir(mdir)) continue
    for (const plugin of subdirs(mdir)) {
      const pdir = osJoin(mdir, plugin)
      if (isSymlink(pdir) || !isDir(pdir)) continue
      for (const name of subdirs(pdir)) {
        const path = osJoin(pdir, name)
        const base = { path, cache, marketplace, plugin, name }
        if (isSymlink(path)) {
          out.push({ ...base, kind: "link", size_bytes: 0, newest_mtime: null })
          continue
        }
        if (!isDir(path)) continue
        const [size, latest] = sizeAndLatest(path)
        out.push({ ...base, kind: name.includes(TMP_MARK) ? "tmp" : "version", size_bytes: size, newest_mtime: latest })
      }
    }
  }
  return out
}

// 정리 후보인가. 링크는 지워도 공간이 늘지 않아 넣지 않는다
export function isCandidate(entry: CacheEntry, guarded: Set<string>, now: number = pyTime()): boolean {
  if (entry.kind === "link") return false
  if (guarded.has(pyResolve(entry.path))) return false
  if (entry.kind === "tmp" && recentTmp(entry.newest_mtime, now)) return false
  return true
}

export type Item = { path: string; cache: string; marketplace: string; plugin: string; name: string; kind: Kind; size_bytes: number; dev: string; ino: string; birthtime_ns: string }

// 조사 JSON 의 항목. 식별 값을 읽지 못하면 null
export function toItem(entry: CacheEntry): Item | null {
  const id = entryId(entry.path)
  if (id === null || "unread" in id) return null
  const { path, cache, marketplace, plugin, name, kind, size_bytes } = entry
  return { path, cache, marketplace, plugin, name, kind, size_bytes, dev: id.dev, ino: id.ino, birthtime_ns: id.birthtime_ns }
}
