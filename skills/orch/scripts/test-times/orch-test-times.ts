// 테스트 시간 기록을 더하고 본다. 기록 파일과 판단 규칙은 lib/records/test-times.ts, core/test-times.ts 머리 주석이 소유한다.
// 스펙: docs/features/repo/test-speed/spec.md 의 REQ1 부터 REQ4. 설계: docs/features/repo/test-speed/design.md 「책임과 경계」.
//
// 사용법:
//     orch test-times record --probe [--repo DIR]
//         지금 맥 상태(lib/machine/machine-capacity.ts 의 observe)를 JSON 한 줄로 낸다. 로컬 전체 실행이 시작할 때 부른다
//     orch test-times record --source local --summary <summary.txt> [--machine <JSON>] [--repo DIR]
//         로컬 전체 실행의 요약 하나를 기록에 더한다. 판단에는 쓰지 않는다. `TEST-TIMES-RECORDED local` 이고, 끝 줄이 없으면 `TEST-TIMES-INCOMPLETE` 와 1 이다
//     orch test-times record --source ci --run-id <ID> --summary <파일> [--summary <파일> …] [--format run-tests|junit] [--sha SHA] [--at ISO] [--repo DIR]
//         CI 실행 하나의 결과 파일(shard 마다 하나)을 손으로 더한다. 형식은 --format, 없으면 설정의 test_times.format 이다.
//         끊긴 shard 나 빠진 몫(끝 줄의 shard I/N)이 있으면 `TEST-TIMES-INCOMPLETE` 와 1, 같은 run 이 이미 있으면 `TEST-TIMES-DUPLICATE <run>` 이다
//     orch test-times top [--limit N] [--repo DIR]
//         CI 기록의 최근 중앙값 상위 목록. 줄마다 `<초>s <이름> (<기록 수>회)`. 목록이 비면 `TEST-TIMES-NONE` 과 이유를 낸다
//     orch test-times check [--repo DIR]
//         상주 루프와 같은 판단을 낸다. 보드와 알림은 건드리지 않는다. 걸린 것마다 `TEST-TIMES-SLOW <이름> <초>s <기준…>`,
//         전체가 걸리면 `TEST-TIMES-SLOW 전체 <초>s <기준…>`, 없으면 `TEST-TIMES-OK 최근 <N>회` 다. 기록이 min_samples 보다 적으면 `TEST-TIMES-PENDING 최근 <N>회` 다
//
// 종료 코드: 0 성공, 1 기록하지 못함(끊긴 요약), 2 사용법이나 설정 오류

import { existsSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { allShards, judge, mergeShards, reasonText, testTimesSettings, topFiles, TOP_LIMIT } from "../core/test-times.ts"
import type { Machine } from "../core/test-times.schema.ts"
import { expandArgs } from "../lib/args.ts"
import { loadConfig } from "../lib/config.ts"
import { real } from "../lib/fs.ts"
import { mainCheckout, repoArgProblem } from "../lib/git.ts"
import { observe } from "../lib/machine/machine-capacity.ts"
import { appendRecord, readNotified, readRecords, readShards, recordLocal } from "../lib/records/test-times.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, TEST_TIMES_CHECK, TEST_TIMES_NEXT, TEST_TIMES_RECORD, TEST_TIMES_TOP } from "../lib/help/tools.ts"

const USAGE = `사용법:
  orch test-times record --probe [--repo DIR]
  orch test-times record --source local --summary <summary.txt> [--machine <JSON>] [--repo DIR]
  orch test-times record --source ci --run-id <ID> --summary <파일>… [--format run-tests|junit] [--sha SHA] [--at ISO] [--repo DIR]
  orch test-times top [--limit N] [--repo DIR]
  orch test-times check [--repo DIR]`

const OPTIONS = {
  repo: { type: "string" },
  probe: { type: "boolean" },
  source: { type: "string" },
  summary: { type: "string", multiple: true },
  machine: { type: "string" },
  "run-id": { type: "string" },
  sha: { type: "string" },
  at: { type: "string" },
  format: { type: "string" },
  limit: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const

class Usage extends Error {}

function machineOf(text: string | undefined): Machine {
  if (!text) return null
  try {
    const data = JSON.parse(text)
    return data && typeof data === "object" && typeof data.open === "boolean" ? (data as Machine) : null
  } catch {
    return null
  }
}

async function record(repo: string, v: Record<string, unknown>): Promise<number> {
  if (v.probe) {
    const seen = await observe()
    console.log(JSON.stringify({ open: seen.open, reason: seen.reason, cpuIdlePct: seen.cpuIdlePct, memFreePct: seen.memFreePct }))
    return 0
  }
  const summaries = (v.summary as string[] | undefined) ?? []
  if (!summaries.length) throw new Usage("--summary 가 필요하다")
  if (v.source === "local") {
    if (summaries.length !== 1) throw new Usage("--source local 은 --summary 하나만 받는다")
    const got = recordLocal(repo, summaries[0], machineOf(v.machine as string | undefined))
    console.log(next(got === "recorded" ? "TEST-TIMES-RECORDED local" : "TEST-TIMES-INCOMPLETE", TEST_TIMES_NEXT))
    return got === "recorded" ? 0 : 1
  }
  if (v.source !== "ci") throw new Usage("--source 는 local 이나 ci 다")
  const runId = v["run-id"] as string | undefined
  if (!runId) throw new Usage("--source ci 는 --run-id 가 필요하다")
  const format = (v.format as string | undefined) ?? testTimesSettings(loadConfig(repo)).format
  if (format !== "run-tests" && format !== "junit") throw new Usage("--format 은 run-tests 나 junit 이다")
  const shards = readShards(summaries, format)
  if (!allShards(shards)) {
    console.log(next("TEST-TIMES-INCOMPLETE", TEST_TIMES_NEXT))
    return 1
  }
  const at = (v.at as string | undefined) ?? new Date().toISOString()
  if (Number.isNaN(Date.parse(at))) throw new Usage(`--at 은 ISO 시각이다: ${at}`)
  const added = appendRecord(repo, mergeShards(shards, { source: "ci", run: runId, sha: (v.sha as string | undefined) ?? null, at }))
  console.log(added ? `TEST-TIMES-RECORDED ${runId}` : `TEST-TIMES-DUPLICATE ${runId}`)
  return 0
}

function top(repo: string, limitText: string | undefined): number {
  const limit = limitText === undefined ? TOP_LIMIT : Number(limitText)
  if (!Number.isInteger(limit) || limit <= 0) throw new Usage(`--limit 은 양의 정수다: ${limitText}`)
  const settings = testTimesSettings(loadConfig(repo))
  const records = readRecords(repo)
  const rows = topFiles(records, settings, limit)
  if (!rows.length) {
    const reason = records.some((r) => r.source === "ci")
      ? "최근 CI 기록에 통과한 테스트 묶음이 없다"
      : settings.workflow
        ? (readNotified(repo).empty_reason ?? "아직 CI 수집 결과가 없다")
        : "test_times.workflow 설정이 없다"
    console.log(next(`TEST-TIMES-NONE ${reason.replace(/\s+/g, " ")}`, TEST_TIMES_NEXT))
  }
  for (const row of rows) console.log(`${row.medianSec}s ${row.path} (${row.count}회)`)
  return 0
}

function check(repo: string): number {
  const s = testTimesSettings(loadConfig(repo))
  const j = judge(readRecords(repo), s, Date.now())
  const why = (reasons: Parameters<typeof reasonText>[0][]) => reasons.map((r) => reasonText(r, s)).join(", ")
  if (j.total) console.log(next(`TEST-TIMES-SLOW 전체 ${j.total.medianSec}s ${why(j.total.reasons)}`, TEST_TIMES_NEXT))
  for (const file of j.files) console.log(next(`TEST-TIMES-SLOW ${file.path} ${file.medianSec}s ${why(file.reasons)}`, TEST_TIMES_NEXT))
  if (!j.total && !j.files.length) console.log(`${j.recent < s.minSamples ? "TEST-TIMES-PENDING" : "TEST-TIMES-OK"} 최근 ${j.recent}회`)
  return 0
}

export async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({ args: expandArgs(argv, OPTIONS), options: OPTIONS, allowPositionals: true })
  } catch (e) {
    process.stderr.write(`orch-test-times: ${(e as Error).message}\n${USAGE}\n다음: orch test-times <동작> --help 로 옵션을 확인한다\n`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    const doc = { record: TEST_TIMES_RECORD, top: TEST_TIMES_TOP, check: TEST_TIMES_CHECK }[positionals[0] ?? ""]
    console.log(doc ? renderHelp(doc) : USAGE)
    return 0
  }
  const repoArg = values.repo ?? "."
  const problem = repoArgProblem(repoArg)
  if (problem) {
    process.stderr.write(`orch-test-times: ${problem}\n`)
    return 2
  }
  const repo = mainCheckout(real(repoArg))
  const [verb, ...rest] = positionals
  try {
    if (rest.length) throw new Usage(`모르는 인자: ${rest.join(" ")}`)
    if (verb === "record") return await record(repo, values)
    if (verb === "top") return top(repo, values.limit)
    if (verb === "check") return check(repo)
    throw new Usage(`모르는 동작: ${verb ?? "(없음)"}`)
  } catch (e) {
    process.stderr.write(`orch-test-times: ${(e as Error).message.replace(/\s+/g, " ")}\n${e instanceof Usage ? `${USAGE}\n다음: orch test-times <동작> --help 로 옵션을 확인한다\n` : ""}`)
    return 2
  }
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e) => {
      process.stderr.write(`${(e as Error)?.stack ?? String(e)}\n`)
      process.exitCode = 1
    },
  )
}
