#!/usr/bin/env node
// `survey_plugin_cache.ts --json-out` 목록에 있는 플러그인 캐시 폴더만 지운다. 기본은 dry-run 이다.
//
// 사용법:
//   delete_plugin_cache.ts CACHE_JSON [--apply]
//
// CACHE_JSON 은 `survey_plugin_cache.ts --json-out FILE` 이 쓴 파일이고, `-` 이면 표준 입력을 읽는다.
// 사용자가 승인한 것은 조사 때 본 폴더다. 조사 뒤에 생긴 버전 폴더는 목록에 없으므로 건드리지 않는다.
// 지우기 직전에 설치 기록과 프로세스 목록을 다시 읽고, 항목마다 다시 확인한다. 하나라도 다르면 남기고 이유를 낸다.
//   1. 항목의 캐시가 지금도 이 맥의 플러그인 캐시이고, 경로가 그 캐시의 `<마켓>/<플러그인>/<이름>` 이다(`/` 나 `..` 가 든 이름, 링크를 거친 경로는 거부)
//   2. 폴더가 아직 있고 링크가 아니다(없으면 이미 지워진 것이라 건너뛴다. 권한 등으로 읽지 못하면 `확인하지 못함` 으로 남긴다)
//   3. 폴더의 dev, ino, 생성 시각이 조사 때와 같다
//   4. 지금 설치 기록이 가리키지 않고, 지금 실행 중인 프로세스도 쓰지 않는다(조사 뒤 그 버전을 쓰는 프로세스가 새로 생겼으면 남긴다)
//   5. 임시 폴더는 지금도 한 시간 넘게 바뀌지 않았다(조사 뒤 설치가 다시 쓰기 시작했으면 남긴다)
// 설치 기록이나 프로세스 목록을 읽지 못하면 아무것도 지우지 않는다. --apply 가 없으면 무엇을 할지만 보인다.
// orch 상주 루프의 자동 갱신은 이 명령 대신 pruneOldVersions 를 import 해 같은 판정과 재확인으로 바로 지운다.
//
// 종료 코드: 0 실패 없음, 1 실패가 하나라도 있거나 쓰는 버전이나 폴더가 있는지를 확인하지 못함, 2 입력 오류.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { readArgs, type Entry } from "./cli.ts"
import { isMain, readInput, rjust, write } from "./io.ts"
import { pyStrCompare } from "./kit/py.ts"
import { isSymlink, loadJson, osErrorMessage, osJoin, pyResolve, pyTime } from "./pylike.ts"
import {
  installedKeys,
  isCandidate,
  maybeLoaded,
  readSessionStarts,
  type Item,
  type RetiredSeen,
  updateRetired,
  plainName,
  recentTmp,
  sizeAndLatest,
  pluginCaches,
  pluginRoots,
  protectedPaths,
  readPs,
  recordFiles,
  runningKeys,
  scanCache,
  toItem,
} from "./lib/plugin_cache.ts"
import { human } from "./lib/session_survey.ts"
import { entryId, type Unread } from "./survey_system.ts"

const USAGE = `usage: delete_plugin_cache.ts [-h] [--apply] cache_json
`

const HELP = `${USAGE}
\`survey_plugin_cache.ts --json-out\` 목록에 있는 플러그인 캐시 폴더만 지운다. 기본은 dry-run 이다.

positional arguments:
  cache_json

options:
  -h, --help  show this help message and exit
  --apply
`

const ENTRY: Entry = {
  prog: "delete_plugin_cache.ts",
  usage: USAGE,
  help: HELP,
  spec: { options: [{ name: "apply", value: false }], positionals: [{ name: "cache_json", nargs: 1 }] },
}

type Json = Record<string, any>
type Result = { path: string; status: string; detail: string; size_bytes: number; unread?: true }

const result = (item: Json, status: string, detail = ""): Result => ({ path: item.path, status, detail, size_bytes: item.size_bytes || 0 })

const validItem = (i: Json): boolean =>
  i !== null &&
  typeof i === "object" &&
  ["path", "cache", "marketplace", "plugin", "name", "dev", "ino", "birthtime_ns"].every((k) => typeof i[k] === "string") &&
  (i.size_bytes === undefined || (typeof i.size_bytes === "number" && Number.isFinite(i.size_bytes)))

// 지우기 직전 재확인. 문제가 있으면 이유 문장, 폴더가 있는지 확인하지 못했으면 Unread, 없으면 null
export function recheck(item: Json, caches: Set<string>, guarded: Set<string>): string | Unread | null {
  if (!caches.has(item.cache)) return "지금 이 맥의 플러그인 캐시가 아니다"
  if (![item.marketplace, item.plugin, item.name].every(plainName)) return "경로가 캐시의 <마켓>/<플러그인>/<이름> 을 가리키지 않는다"
  const path = osJoin(osJoin(osJoin(item.cache, item.marketplace), item.plugin), item.name)
  if (path !== item.path) return "경로가 캐시의 <마켓>/<플러그인>/<이름> 을 가리키지 않는다"
  const id = entryId(path)
  if (id === null) return "이미 없다"
  if ("unread" in id) return id
  if (isSymlink(path) || pyResolve(path) !== path) return "링크이거나 링크를 거친 경로다"
  if (id.dev !== item.dev || id.ino !== item.ino || id.birthtime_ns !== item.birthtime_ns) return "조사 때와 다른 폴더다(같은 이름으로 다시 만들어졌다)"
  if (guarded.has(path)) return "지금 설치 기록이 가리키거나 실행 중 프로세스가 쓴다"
  if (item.kind === "tmp" && recentTmp(sizeAndLatest(path)[1], pyTime())) return "임시 폴더가 최근에 바뀌어 설치 중일 수 있다"
  return null
}

export type Remover = (path: string) => void

// 폴더 안의 링크는 따라가지 않고 링크만 지운다
const rmtree: Remover = (path) => rmSync(path, { recursive: true })

export function processItem(item: Json, caches: Set<string>, guarded: Set<string>, apply: boolean, remove: Remover = rmtree): Result {
  const why = recheck(item, caches, guarded)
  if (typeof why === "string") return result(item, "유지", why)
  if (why) return { ...result(item, "유지", `확인하지 못함: ${why.unread}`), unread: true }
  if (!apply) return result(item, "삭제 예정")
  try {
    remove(item.path)
  } catch (error) {
    return result(item, "실패", osErrorMessage(error, item.path))
  }
  return result(item, "삭제")
}

export type PruneOptions = {
  marketplace: string
  plugin: string
  // 쓰는 버전을 찾을 `<plugins>` 폴더. 기본은 이 맥의 모든 `<plugins>`(pluginRoots)다
  allRoots?: string[]
  readPs?: () => string
  // 실행 중인 Claude 세션의 시작 시각(초). 기본은 readSessionStarts
  sessions?: () => number[]
  // 버전마다 설치 기록에서 처음 빠진 것을 본 시각을 남기는 파일. 없으면 이번 실행 안에서만 기억한다(빠진 버전은 모두 지금 빠진 것으로 본다)
  retiredFile?: string
  // 갱신 직전 설치 기록이 가리키던 폴더. 남은 옛 시각을 버리고, 지금 기록에 없으면 지금 빠진 것으로 다시 센다
  installedBefore?: string[]
  read?: (path: string) => string
  remove?: Remover
  now?: number
}
export type PruneSummary = { removed: number; bytes: number; failed: number }

// orch 루프의 플러그인 자동 갱신이 갱신 뒤에 부른다. roots(갱신한 설정 폴더의 `<plugins>`) 캐시에서
// 한 플러그인의 버전 폴더 가운데 정리 후보(isCandidate)를 바로 지운다. 판정과 재확인은 조사와 --apply 와 같다.
// 쓰는 버전은 이 맥의 모든 `<plugins>` 설치 기록과 ps 로 찾는다(덜 지우는 쪽). 읽지 못하면 던지고 아무것도 지우지 않는다.
// 승인 없이 지우므로 하나를 더 본다. 갱신 전에 뜬 Claude 세션은 명령줄에 캐시 경로가 없어도 옛 버전을 읽고 있다(훅이 그 폴더를 실행한다).
// 그래서 버전마다 설치 기록에서 처음 빠진 것을 본 시각을 retiredFile 에 남기고, 그 시각이 가장 오래된 세션의 시작보다 앞선 폴더만 지운다(maybeLoaded).
// 세션 시작 시각을 읽지 못하거나 retiredFile 을 쓰지 못하면 던진다. 파일이 없거나 깨졌으면 빈 기록으로 본다(덜 지우는 쪽).
// 임시 폴더와 링크 버전은 건드리지 않는다.
function readRetired(file: string | undefined): RetiredSeen {
  if (!file) return {}
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return {}
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === "number" && Number.isFinite(at)))
}

function forget(retired: RetiredSeen, paths: string[]): RetiredSeen {
  const drop = new Set(paths.filter((p) => existsSync(p)).map((p) => pyResolve(p)))
  return Object.fromEntries(Object.entries(retired).filter(([p]) => !drop.has(p)))
}

function writeRetired(file: string, retired: RetiredSeen): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(retired) + "\n")
  renameSync(temporary, file)
}

export function pruneOldVersions(roots: string[], options: PruneOptions): PruneSummary {
  const all = [...new Set([...(options.allRoots ?? pluginRoots()), ...roots])]
  const found = pluginCaches(all)
  const cacheDirs = found.map((c) => c.dir)
  const prefixes = found.flatMap((c) => [c.dir, ...c.links])
  const installed = installedKeys(recordFiles(all), options.read ?? ((p) => readFileSync(p, "utf8")), prefixes)
  const running = runningKeys((options.readPs ?? readPs)(), prefixes)
  const guarded = protectedPaths(cacheDirs, [...installed, ...running.keys()])
  const now = options.now ?? pyTime()
  const starts = (options.sessions ?? (() => readSessionStarts(now)))()
  const targets = pluginCaches(roots).map((c) => c.dir)
  const versions = targets.flatMap(scanCache).filter((e) => e.marketplace === options.marketplace && e.plugin === options.plugin && e.kind === "version")
  const known = versions.map(toItem).filter((i) => i !== null)
  const recorded = protectedPaths(cacheDirs, installed)
  const retired = updateRetired(
    forget(readRetired(options.retiredFile), options.installedBefore ?? []),
    versions.map((e) => pyResolve(e.path)),
    recorded,
    now,
    existsSync,
  )
  // 지우기 전에 남긴다. 남기지 못하면 다음 실행이 빠진 시각을 잃으므로 아무것도 지우지 않는다
  if (options.retiredFile) writeRetired(options.retiredFile, retired)
  const items = versions
    .filter((e) => isCandidate(e, guarded, now) && !maybeLoaded(pyResolve(e.path), retired, starts))
    .map((e) => known.find((i) => i.path === e.path))
    .filter((i): i is Item => i !== undefined)
  const summary: PruneSummary = { removed: 0, bytes: 0, failed: 0 }
  const caches = new Set(cacheDirs)
  for (const item of items) {
    const r = processItem(item, caches, guarded, true, options.remove)
    if (r.status === "삭제") {
      summary.removed += 1
      summary.bytes += r.size_bytes
    } else if (r.status === "실패") summary.failed += 1
  }
  return summary
}

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const apply = args.options.apply === true
  let items: Json[]
  try {
    const data = loadJson(readInput(args.positionals.cache_json as string)) as Json
    if (data === null || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.items) || !data.items.every(validItem))
      throw new Error("survey_plugin_cache.ts --json-out 형식이 아니다")
    items = data.items
  } catch (error) {
    write(2, `입력을 읽을 수 없다: ${(error as Error).message}\n`)
    return 2
  }

  // 지우기 직전에 다시 읽는다. 조사 뒤 설치하거나 띄운 버전을 지키기 위해서다
  const roots = pluginRoots()
  const found = pluginCaches(roots)
  const cacheDirs = found.map((c) => c.dir)
  let guarded: Set<string>
  try {
    const prefixes = found.flatMap((c) => [c.dir, ...c.links])
    const installed = installedKeys(recordFiles(roots), (p) => readFileSync(p, "utf8"), prefixes)
    const running = runningKeys(readPs(), prefixes)
    guarded = protectedPaths(cacheDirs, [...installed, ...running.keys()])
  } catch (error) {
    write(2, `${(error as Error).message}\n쓰는 버전을 확인하지 못해 아무것도 지우지 않았다\n`)
    return 1
  }

  write(1, apply ? "## 실행\n" : "## dry-run (변경 없음, 실제 삭제는 --apply)\n")
  write(1, `기준: 조사 때 본 ${items.length}개 폴더만 지운다. 지금 설치 기록이 가리키거나 실행 중 프로세스가 쓰는 폴더는 남긴다\n`)
  const caches = new Set(cacheDirs)
  const results = items.map((i) => processItem(i, caches, guarded, apply))
  for (const r of results) write(1, `[${r.status}] ${rjust(human(r.size_bytes), 9)}  ${r.path}${r.detail ? `  ${r.detail}` : ""}\n`)
  const counts = new Map<string, [number, number]>()
  for (const r of results) {
    const slot = counts.get(r.status) ?? [0, 0]
    slot[0] += 1
    slot[1] += r.size_bytes
    counts.set(r.status, slot)
  }
  write(1, "\n## 합계\n")
  for (const key of [...counts.keys()].sort(pyStrCompare)) {
    const [count, size] = counts.get(key)!
    write(1, `${rjust(String(count), 4)}개 ${rjust(human(size), 9)}  ${key}\n`)
  }
  return counts.get("실패") || results.some((r) => r.unread) ? 1 : 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
