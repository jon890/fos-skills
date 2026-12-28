#!/usr/bin/env node
// CI 갈래(shard)를 파일별 시간으로 고르게 나눈다. run-tests.ts 의 --shard 가 이 파일의 splitByTime 으로 몫을 고른다.
// 시간은 저장소의 shard-times.json(SHARD_TIMES)에서 읽는다. 갈래마다 같은 커밋의 같은 파일을 읽으므로 몫이 겹치거나 빠지지 않는다.
// 기록이 없는 파일(새 테스트)은 기록된 시간의 중앙값으로 친다. 시간 파일이 없거나 깨졌으면 모든 파일을 같은 시간으로 쳐 개수로 나눈다.
//
// 시간 파일 갱신: node scripts/test-runner/shard-times.ts [--runs N]
//   main 에서 성공한 최근 N 회(기본 3) CI 실행의 test-times-* artifact(summary.txt)를 gh 로 받아 파일마다 중앙값을 쓴다.
//   summary.txt 의 해석과 끝까지 돈 실행인지의 판단은 상주 루프와 같은 modules/test-summary.ts 를 쓴다. 끊긴 실행은 건너뛴다.
//   테스트를 옮겨 파일 시간이 크게 바뀌면 같은 PR 이나 뒤 PR 에서 돌려 커밋한다. 낡아도 몫이 덜 고르게 될 뿐 빠지는 파일은 없다.
//   표에 없는 테스트 파일이 STALE_PERCENT 를 넘으면 run-tests.ts 가 이 명령을 한 줄로 알린다(staleNotice). 실패로 치지 않는다.
//
// 종료 코드: 0 썼다, 1 gh 조회나 다운로드가 실패했거나 기록을 하나도 읽지 못했다, 2 사용법 오류

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isMain } from "../../modules/kit/is-main.ts"
import { allShards, mergeFiles, parseRunTestsSummary } from "../../modules/test-summary.ts"
import { TEST_FILE } from "./test-select.ts"

export const SHARD_TIMES = "scripts/test-runner/shard-times.json"
// 테스트를 옮기면 그 파일 시간이 한 번에 크게 준다. 5회 중앙값은 옮긴 뒤 3회가 쌓일 때까지 옛 값을 내 갈래 파일 시간 합이 928초와 1368초로 벌어졌다(#1175 첫 CI).
// 3회면 실행 한 번이 튀어도 버티면서 옮긴 뒤 2회면 새 값을 낸다
const DEFAULT_RUNS = 3
// 표에 없는 테스트 파일의 비율(%)이 이 값을 넘으면 낡은 표다. 2026-12-14 에 다시 쓴 직후는 562개 가운데 1개(0.2%)였고,
// 8일 뒤 11.1%, 2026-12-28 에는 962개 가운데 410개(42.6%)였다. 다시 쓴 직후와 며칠 동안 더한 테스트에는 알리지 않는 값이다
export const STALE_PERCENT = 10

export type Times = Record<string, number>

// 실행 하나의 summary.txt 들에서 통과한 테스트 파일의 초를 읽는다. 끊긴 실행이면 null 이다
export function runTimes(summaries: string[]): Times | null {
  const shards = summaries.map(parseRunTestsSummary)
  if (!allShards(shards)) return null
  return Object.fromEntries(Object.entries(mergeFiles(shards).files).filter(([name]) => TEST_FILE.test(name)))
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// 실행마다의 시간에서 파일별 중앙값을 낸다. 소수 첫째 자리로 반올림해 갱신 diff 를 줄인다
export function medianTimes(runs: Times[]): Times {
  const all = new Map<string, number[]>()
  for (const run of runs) for (const [name, sec] of Object.entries(run)) all.set(name, [...(all.get(name) ?? []), sec])
  const out: Times = {}
  for (const name of [...all.keys()].sort()) out[name] = Math.round(median(all.get(name)!) * 10) / 10
  return out
}

// 긴 파일부터 지금 합이 가장 작은 갈래에 넣는다(같으면 앞 갈래). 갈래 안 순서도 긴 파일부터라 동시 실행의 끝이 덜 늘어진다.
// 같은 입력이면 늘 같은 몫이 나온다. 기록 없는 파일은 기록된 시간의 중앙값, 기록이 하나도 없으면 1초로 친다
export function splitByTime(files: string[], times: Times, count: number): string[][] {
  const known = files.map((f) => times[f]).filter((sec): sec is number => typeof sec === "number")
  const fallback = known.length ? median(known) : 1
  const weight = (f: string) => times[f] ?? fallback
  const order = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))
  const parts: string[][] = Array.from({ length: count }, () => [])
  const loads: number[] = Array.from({ length: count }, () => 0)
  for (const file of order) {
    const at = loads.indexOf(Math.min(...loads))
    parts[at].push(file)
    loads[at] += weight(file)
  }
  return parts
}

// 표가 낡았으면 알릴 한 줄, 아니면 null 이다. files 는 지금 저장소의 테스트 파일 전체다.
// 표 파일이 없는 저장소(실행기만 복사한 임시 저장소)에는 알리지 않는다
export function staleNotice(cwd: string, files: string[]): string | null {
  if (!files.length || !existsSync(join(cwd, SHARD_TIMES))) return null
  const times = loadShardTimes(cwd)
  const missing = files.filter((file) => times[file] === undefined).length
  if (missing * 100 <= files.length * STALE_PERCENT) return null
  return `테스트 시간 표가 낡았다: 테스트 파일 ${files.length}개 가운데 ${missing}개가 표에 없다. 다시 쓰기: node scripts/test-runner/shard-times.ts`
}

// 시간 파일을 읽는다. 없거나 꼴이 틀리면 빈 기록이다(개수로 나눈다)
export function loadShardTimes(cwd: string): Times {
  try {
    const data = JSON.parse(readFileSync(join(cwd, SHARD_TIMES), "utf8")) as { files?: unknown }
    const out: Times = {}
    if (data.files && typeof data.files === "object") for (const [name, sec] of Object.entries(data.files)) if (typeof sec === "number" && sec >= 0) out[name] = sec
    return out
  } catch {
    return {}
  }
}

export function formatShardTimes(runs: string[], times: Times): string {
  return JSON.stringify({ note: `node scripts/test-runner/shard-times.ts 가 main CI 최근 ${runs.length}회의 중앙값으로 쓴다`, runs, files: times }, null, 2) + "\n"
}

function gh(args: string[]) {
  return spawnSync("gh", args, { encoding: "utf8" })
}

function summaryPaths(dir: string): string[] {
  const found: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) found.push(...summaryPaths(full))
    else if (name === "summary.txt") found.push(full)
  }
  return found
}

function main(argv: string[]): number {
  let runs = DEFAULT_RUNS
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--runs" && /^[1-9]\d*$/.test(argv[i + 1] ?? "")) runs = Number(argv[++i])
    else {
      process.stderr.write(`사용법: node scripts/test-runner/shard-times.ts [--runs N]\n`)
      return 2
    }
  }
  const listed = gh(["run", "list", "--workflow", "ci.yml", "--branch", "main", "--status", "success", "--limit", String(runs), "--json", "databaseId"])
  if (listed.status !== 0) {
    process.stderr.write(`gh run list 실패: ${listed.stderr || listed.error?.message}\n`)
    return 1
  }
  const ids = (JSON.parse(listed.stdout) as { databaseId: number }[]).map((row) => String(row.databaseId))
  const tmp = mkdtempSync(join(tmpdir(), "shard-times-"))
  try {
    const per: Times[] = []
    const used: string[] = []
    for (const id of ids) {
      const dir = join(tmp, id)
      const got = gh(["run", "download", id, "--pattern", "test-times-*", "--dir", dir])
      if (got.status !== 0) {
        process.stderr.write(`실행 ${id} 의 artifact 를 받지 못해 건너뛴다: ${got.stderr.trim()}\n`)
        continue
      }
      const times = runTimes(summaryPaths(dir).map((file) => readFileSync(file, "utf8")))
      if (!times) {
        process.stderr.write(`실행 ${id} 는 끝 줄이 없거나 빠진 shard 가 있어 건너뛴다\n`)
        continue
      }
      if (!Object.keys(times).length) continue
      per.push(times)
      used.push(id)
    }
    if (!per.length) {
      process.stderr.write("읽은 기록이 없다\n")
      return 1
    }
    const times = medianTimes(per)
    writeFileSync(SHARD_TIMES, formatShardTimes(used, times))
    process.stdout.write(`${SHARD_TIMES} 에 파일 ${Object.keys(times).length}개, 실행 ${used.join(", ")} 의 중앙값을 썼다\n`)
    return 0
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url, import.meta.main)) process.exitCode = main(process.argv.slice(2))
