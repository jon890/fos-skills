#!/usr/bin/env node
// Claude 플러그인 캐시의 버전 폴더를 조사한다. 읽기 전용이다.
//
// 사용법:
//   survey_plugin_cache.ts [--json] [--json-out FILE]
//
// 플러그인마다 버전 폴더 수와 크기, 설치 기록이 가리키는 버전, 실행 중 프로세스가 쓰는 버전(PID 수)을 보인다.
// 캐시는 실제 경로 기준으로 한 번만 센다. 어느 폴더를 보고 무엇을 「쓰는 버전」 으로 치는지는 lib/plugin_cache.ts 머리 주석이 소유한다.
// 정리 후보는 설치 기록에도 없고 실행 중 프로세스도 쓰지 않는 버전 폴더와, 실패한 설치가 남긴 `*.tmp~*` 폴더다.
// 다른 버전을 가리키는 링크 버전은 지워도 공간이 늘지 않아 후보에 넣지 않고 개수만 보인다.
// --json-out 은 후보를 `delete_plugin_cache.ts` 입력 형식으로 쓴다.
//
// 종료 코드: 0 조사 완료, 1 설치 기록이나 프로세스 목록을 읽지 못함(후보를 만들지 않는다), 2 인자 오류.

import { readFileSync, writeFileSync } from "node:fs"
import { readArgs, type Entry } from "./cli.ts"
import { isMain, ljust, rjust, write } from "./io.ts"
import { pyStrCompare } from "./kit/py.ts"
import { dumpJson, osErrorMessage, PyFloat, pyTime } from "./pylike.ts"
import { installedKeys, isCandidate, pluginCaches, pluginRoots, protectedPaths, readPs, recordFiles, runningKeys, scanCache, toItem, type CacheEntry } from "./lib/plugin_cache.ts"
import { human } from "./lib/session_survey.ts"

const USAGE = `usage: survey_plugin_cache.ts [-h] [--json] [--json-out FILE]
`

const HELP = `${USAGE}
Claude 플러그인 캐시의 버전 폴더를 조사한다. 읽기 전용이다.

options:
  -h, --help       show this help message and exit
  --json
  --json-out FILE  정리 후보를 delete_plugin_cache.ts 입력으로 쓴다
`

const ENTRY: Entry = {
  prog: "survey_plugin_cache.ts",
  usage: USAGE,
  help: HELP,
  spec: {
    options: [
      { name: "json", value: false },
      { name: "json-out", value: true },
    ],
    positionals: [],
  },
}

const keyOf = (e: { marketplace: string; plugin: string }) => `${e.marketplace}/${e.plugin}`
const versionsOf = (keys: Iterable<string>, plugin: string) => [...keys].filter((k) => k.startsWith(`${plugin}/`)).map((k) => k.slice(plugin.length + 1))

export function main(argv: string[]): number {
  const args = readArgs(argv, ENTRY)
  if (typeof args === "number") return args
  const jsonOut = args.options["json-out"] as string | undefined

  const roots = pluginRoots()
  const caches = pluginCaches(roots)
  const files = recordFiles(roots)
  let installed: Set<string>
  let running: Map<string, number[]>
  try {
    const prefixes = caches.flatMap((c) => [c.dir, ...c.links])
    installed = installedKeys(files, (p) => readFileSync(p, "utf8"), prefixes)
    running = runningKeys(readPs(), prefixes)
  } catch (error) {
    write(2, `${(error as Error).message}\n쓰는 버전을 확인하지 못해 정리 후보를 만들지 않았다\n`)
    return 1
  }
  const cacheDirs = caches.map((c) => c.dir)
  const guarded = protectedPaths(cacheDirs, [...installed, ...running.keys()])
  const entries: CacheEntry[] = cacheDirs.flatMap(scanCache)
  const now = pyTime()
  const candidates = entries.filter((e) => isCandidate(e, guarded, now))
  const items = candidates.map(toItem).filter((i) => i !== null)

  if (jsonOut) {
    try {
      writeFileSync(jsonOut, dumpJson({ created: new PyFloat(now), caches: cacheDirs, items }))
    } catch (error) {
      write(2, `--json-out 을 쓸 수 없다: ${osErrorMessage(error, jsonOut)}\n`)
      return 2
    }
  }

  const plugins = [...new Set(entries.map(keyOf))].sort(pyStrCompare)
  const rows = plugins.map((plugin) => {
    const mine = entries.filter((e) => keyOf(e) === plugin)
    const dirs = mine.filter((e) => e.kind !== "link")
    const picked = candidates.filter((e) => keyOf(e) === plugin)
    const runningHere = versionsOf(running.keys(), plugin)
      .sort(pyStrCompare)
      .map((v) => ({ version: v, pids: running.get(`${plugin}/${v}`)!.length }))
    return {
      plugin,
      folders: dirs.length,
      links: mine.length - dirs.length,
      size_bytes: dirs.reduce((s, e) => s + e.size_bytes, 0),
      installed: versionsOf(installed, plugin).sort(pyStrCompare),
      running: runningHere,
      candidates: picked.length,
      candidate_bytes: picked.reduce((s, e) => s + e.size_bytes, 0),
    }
  })

  if (args.options.json) {
    write(1, `${dumpJson({ caches, record_files: files, plugins: rows, items })}\n`)
    return 0
  }

  const width = Math.max(0, ...rows.map((r) => r.plugin.length))
  write(1, "## 플러그인 캐시\n")
  if (caches.length === 0) write(1, "없음\n")
  for (const c of caches) write(1, `${c.dir}${c.links.length ? `  (링크 ${c.links.length}개가 같은 곳을 가리킴, 크기는 한 번만 셌다)` : ""}\n`)
  write(1, `설치 기록 ${files.length}개: ${files.join(", ") || "없음"}\n`)
  write(1, "\n## 플러그인별 버전 폴더\n")
  for (const r of rows) {
    const runs = r.running.map((x) => `${x.version}(${x.pids})`).join(", ") || "없음"
    const links = r.links ? `, 링크 ${r.links}개` : ""
    write(1, `${ljust(r.plugin, width)} ${rjust(String(r.folders), 4)}개${links} ${rjust(human(r.size_bytes), 9)}  설치 기록: ${r.installed.join(", ") || "없음"}  실행 중(PID 수): ${runs}\n`)
  }
  if (rows.length === 0) write(1, "없음\n")

  write(1, "\n## 정리 후보 (설치 기록에도 없고 실행 중 프로세스도 쓰지 않는 버전 폴더, 실패한 설치의 임시 폴더)\n")
  for (const r of rows.filter((x) => x.candidates)) {
    const whole = r.installed.length === 0 && r.running.length === 0 && r.candidates === r.folders ? "  (설치 기록이 없어 플러그인의 버전 폴더가 모두 후보다)" : ""
    write(1, `${ljust(r.plugin, width)} ${rjust(String(r.candidates), 4)}개 ${rjust(human(r.candidate_bytes), 9)}${whole}\n`)
  }
  const tmps = candidates.filter((e) => e.kind === "tmp")
  for (const t of tmps) write(1, `  임시 폴더 ${rjust(human(t.size_bytes), 9)}  ${t.path}\n`)
  const total = candidates.reduce((s, e) => s + e.size_bytes, 0)
  write(1, candidates.length ? `전체 ${candidates.length}개 ${human(total)} (임시 폴더 ${tmps.length}개 포함)\n` : "없음\n")
  return 0
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
