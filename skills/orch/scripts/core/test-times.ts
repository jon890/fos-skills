// 테스트 시간 기록의 해석과 판단이다. 파일과 네트워크를 만지지 않는다. 읽기, 쓰기, CI 조회와 보드 반영은 lib/test-times.ts 가 맡는다.
// 스펙: docs/features/test-speed/spec.md 의 REQ1 부터 REQ4, REQ9, REQ10. 설계: docs/features/test-speed/design.md 「기록 줄」, 「판단」.
//
// 결과 파일
//   run-tests  scripts/run-tests.ts 의 summary.txt. `통과 <이름> <초>s`, `실패 <이름> <초>s (<이유>) …` 줄과 끝 줄
//              `결과: 통과 P, 실패 F, 전체 T, 걸린 시간 Ss` 다. 끝 줄이 없으면 끊긴 shard 다. tsc, plugin test 같은 단계 줄은 파일이 아니라 뺀다
//   junit      JUnit XML. testsuite 하나가 묶음 하나다(Gradle 은 테스트 클래스, Playwright 는 spec 파일). 이름은 file 속성, 없으면 name 속성이다.
//              failures, errors 속성이 0 보다 크거나 안의 testcase 에 failure, error 가 있으면 실패다. 걸린 시간은 time 속성이다
//
// 기록 줄: { v: 1, source: ci | local, run, sha, at, totalSec, files: {<이름>: 초}, failed: [<이름>], machine }
//   totalSec 은 run-tests 면 shard 마다 끝 줄의 걸린 시간 합, junit 이면 묶음 시간의 합이다. 실패한 묶음은 files 에 넣지 않는다
//
// 판단(judge): source ci 줄만 본다. 시각 순으로 놓는다
//   최근    마지막 samples 개. 파일마다는 그 파일이 든 줄만 센다. since 를 주면 그 시각 뒤 줄만 최근으로 센다(닫힌 보드 항목 다시 열기)
//   4주 전  지금보다 28일 이상 앞선 줄 가운데 마지막 samples 개
//   절대    최근 줄이 min_samples 이상이면 중앙값을 file_sec, total_sec 과 비교한다
//   느려짐  최근 줄이 min_samples 이상이고 4주 전 줄이 samples 개 모두 있을 때만, 최근 중앙값이 4주 전 중앙값의 (1 + slowdown_pct/100) 배를 넘는지 본다
//
// core 경계: core 안의 상대 모듈만 import 한다(skills/orch/tests/core-boundary.spec.ts).

import { ConfigError, section, TEST_TIMES_KEYS } from './config.ts'
import type { Config } from './config.ts'
import { isObject } from './json.ts'

export const DAY_MS = 24 * 60 * 60 * 1000
// 사용자가 정한 고정값이라 설정 키로 열지 않는다(설계 「설정」)
export const KEEP_DAYS = 56
export const COMPARE_DAYS = 28
export const TOP_LIMIT = 10

export { TEST_TIMES_KEYS }

export type TimesFormat = 'run-tests' | 'junit'

export type TestTimesSettings = {
  workflow: string | null
  branch: string | null
  artifact: string
  format: TimesFormat
  fileSec: number
  totalSec: number
  slowdownPct: number
  samples: number
  minSamples: number
}

export const DEFAULT_TEST_TIMES: TestTimesSettings = {
  workflow: null,
  branch: null,
  artifact: 'test-times-*',
  format: 'run-tests',
  fileSec: 120,
  totalSec: 900,
  slowdownPct: 30,
  samples: 5,
  minSamples: 3,
}

export type Machine = { open: boolean; reason: string | null; cpuIdlePct: number; memFreePct: number } | null

export type TimesRecord = {
  v: 1
  source: 'ci' | 'local'
  run: string | null
  sha: string | null
  at: string
  totalSec: number
  files: Record<string, number>
  failed: string[]
  machine: Machine
}

// part 는 run-tests 끝 줄의 `, shard I/N` 이다. 없으면 null(나누지 않은 실행이나 junit)
export type Shard = { files: Record<string, number>; failed: string[]; totalSec: number; complete: boolean; part: { index: number; count: number } | null }

export type Reason = 'file_sec' | 'total_sec' | 'slowdown'
export type Judged = { path: string; medianSec: number; reasons: Reason[] }
export type Judgement = { files: Judged[]; total: { medianSec: number; reasons: Reason[] } | null; recent: number }

const END = /^결과: 통과 \d+, 실패 \d+, 전체 \d+, 걸린 시간 ([\d.]+)s(?:, shard (\d+)\/(\d+))?$/
const LINE = /^(통과|실패) (.+?) ([\d.]+)s(?: |$)/

// 단계 줄(tsc, plugin test, node 단계)은 파일이 아니다. 파일 이름에는 경로 구분자나 확장자가 있다
function isFileName(name: string): boolean {
  return !/\s/.test(name) && (name.includes('/') || /\.\w+$/.test(name))
}

export function parseRunTestsSummary(text: string): Shard {
  const shard: Shard = { files: {}, failed: [], totalSec: 0, complete: false, part: null }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const end = END.exec(line)
    if (end) {
      shard.totalSec = Number(end[1])
      shard.complete = true
      if (end[2]) shard.part = { index: Number(end[2]), count: Number(end[3]) }
      continue
    }
    const m = LINE.exec(line)
    if (!m || !isFileName(m[2])) continue
    if (m[1] === '통과') shard.files[m[2]] = Number(m[3])
    else if (!shard.failed.includes(m[2])) shard.failed.push(m[2])
  }
  for (const name of shard.failed) delete shard.files[name]
  return shard
}

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs)
  return m ? (m[2] ?? m[3]) : null
}

function unescapeXml(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e] as string)
}

export function parseJunit(xml: string): Shard {
  const shard: Shard = { files: {}, failed: [], totalSec: 0, complete: true, part: null }
  const suite = /<testsuite\b([^>]*?)(\/>|>([\s\S]*?)<\/testsuite>)/g
  for (const m of xml.matchAll(suite)) {
    const attrs = m[1]
    const raw = attr(attrs, 'file') ?? attr(attrs, 'name')
    if (!raw) continue
    const name = unescapeXml(raw)
    const time = Number(attr(attrs, 'time') ?? '0')
    const sec = Number.isFinite(time) ? time : 0
    shard.totalSec += sec
    const broken = Number(attr(attrs, 'failures') ?? '0') + Number(attr(attrs, 'errors') ?? '0') > 0 || /<(failure|error)\b/.test(m[3] ?? '')
    if (broken) {
      if (!shard.failed.includes(name)) shard.failed.push(name)
      delete shard.files[name]
    } else if (!shard.failed.includes(name)) {
      shard.files[name] = round((shard.files[name] ?? 0) + sec)
    }
  }
  shard.totalSec = round(shard.totalSec)
  return shard
}

export function round(n: number): number {
  return Math.round(n * 10) / 10
}

// 받은 요약이 모든 shard 를 갖췄는가. 끝 줄 없는 요약이 있거나, `shard I/N` 의 1..N 가운데 빠진 몫이 있으면 아니다.
// 몫 표시가 없는 요약(나누지 않은 실행, junit)은 개수를 셀 수 없어 끝 줄만 본다
export function allShards(shards: Shard[]): boolean {
  if (shards.length === 0 || shards.some((shard) => !shard.complete)) return false
  const parts = shards.map((shard) => shard.part).filter((part): part is { index: number; count: number } => part !== null)
  if (parts.length === 0) return true
  const count = parts[0].count
  const seen = new Set(parts.map((part) => part.index))
  return parts.every((part) => part.count === count) && seen.size === count && parts.length === shards.length
}

// shard 들을 기록 줄 하나로 합친다. 끊긴 shard 가 있는지는 부르는 쪽이 먼저 본다(allShards)
export function mergeShards(shards: Shard[], meta: { source: 'ci' | 'local'; run: string | null; sha: string | null; at: string; machine?: Machine }): TimesRecord {
  const files: Record<string, number> = {}
  const failed: string[] = []
  let total = 0
  for (const shard of shards) {
    total += shard.totalSec
    for (const name of shard.failed) if (!failed.includes(name)) failed.push(name)
    // 같은 묶음이 여러 결과 파일에 나오면(Playwright 의 브라우저별 파일) 시간을 더한다
    for (const [name, sec] of Object.entries(shard.files)) files[name] = round((files[name] ?? 0) + sec)
  }
  for (const name of failed) delete files[name]
  return { v: 1, source: meta.source, run: meta.run, sha: meta.sha, at: meta.at, totalSec: round(total), files, failed, machine: meta.machine ?? null }
}

// 기록 줄 하나를 읽는다. 꼴이 틀리면 null 이다(읽을 때 건너뛰고 쓸 때 버린다)
export function parseRecord(line: string): TimesRecord | null {
  let data: unknown
  try {
    data = JSON.parse(line)
  } catch {
    return null
  }
  if (!isObject(data) || data.v !== 1 || (data.source !== 'ci' && data.source !== 'local')) return null
  if (typeof data.at !== 'string' || Number.isNaN(Date.parse(data.at)) || typeof data.totalSec !== 'number' || !isObject(data.files)) return null
  if (!Object.values(data.files).every((sec) => typeof sec === 'number')) return null
  const failed = Array.isArray(data.failed) ? data.failed.filter((name): name is string => typeof name === 'string') : []
  return {
    v: 1,
    source: data.source,
    run: typeof data.run === 'string' ? data.run : null,
    sha: typeof data.sha === 'string' ? data.sha : null,
    at: data.at,
    totalSec: data.totalSec,
    files: data.files as Record<string, number>,
    failed,
    machine: isObject(data.machine) ? (data.machine as Machine) : null,
  }
}

// 8주보다 오래된 줄을 뺀다(스펙 REQ10)
export function prune(records: TimesRecord[], now: number): TimesRecord[] {
  return records.filter((r) => Date.parse(r.at) >= now - KEEP_DAYS * DAY_MS)
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2)
}

function ciSorted(records: TimesRecord[]): TimesRecord[] {
  return records.filter((r) => r.source === 'ci').sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

// 머리 주석의 「판단」
export function judge(records: TimesRecord[], s: TestTimesSettings, now: number, since: number | null = null): Judgement {
  const ci = ciSorted(records)
  const recentPool = since === null ? ci : ci.filter((r) => Date.parse(r.at) > since)
  const oldPool = ci.filter((r) => Date.parse(r.at) <= now - COMPARE_DAYS * DAY_MS)
  const factor = 1 + s.slowdownPct / 100
  const reasonsOf = (recent: number[], old: number[], limit: number, absolute: Reason): Reason[] => {
    const reasons: Reason[] = []
    if (recent.length < s.minSamples) return reasons
    const now = median(recent)
    if (now > limit) reasons.push(absolute)
    if (old.length === s.samples && now > median(old) * factor) reasons.push('slowdown')
    return reasons
  }
  const recent = recentPool.slice(-s.samples)
  const totalReasons = reasonsOf(recent.map((r) => r.totalSec), oldPool.slice(-s.samples).map((r) => r.totalSec), s.totalSec, 'total_sec')
  const total = totalReasons.length ? { medianSec: median(recent.map((r) => r.totalSec)), reasons: totalReasons } : null
  const names = new Set(recent.flatMap((r) => Object.keys(r.files)))
  const files: Judged[] = []
  for (const name of names) {
    const mine = recentPool.filter((r) => name in r.files).slice(-s.samples).map((r) => r.files[name])
    const old = oldPool.filter((r) => name in r.files).slice(-s.samples).map((r) => r.files[name])
    const reasons = reasonsOf(mine, old, s.fileSec, 'file_sec')
    if (reasons.length) files.push({ path: name, medianSec: median(mine), reasons })
  }
  files.sort((a, b) => b.medianSec - a.medianSec || a.path.localeCompare(b.path))
  return { files, total, recent: recent.length }
}

export function isEmpty(j: Judgement): boolean {
  return j.files.length === 0 && j.total === null
}

export type TopFile = { path: string; medianSec: number; count: number }

// 최근 중앙값이 큰 파일 순서. 판단과 달리 기록 수가 모자라도 있는 만큼으로 낸다
export function topFiles(records: TimesRecord[], s: TestTimesSettings, limit = TOP_LIMIT): TopFile[] {
  const ci = ciSorted(records)
  const names = new Set(ci.slice(-s.samples).flatMap((r) => Object.keys(r.files)))
  const out: TopFile[] = []
  for (const name of names) {
    const mine = ci.filter((r) => name in r.files).slice(-s.samples).map((r) => r.files[name])
    out.push({ path: name, medianSec: median(mine), count: mine.length })
  }
  return out.sort((a, b) => b.medianSec - a.medianSec || a.path.localeCompare(b.path)).slice(0, limit)
}

export function reasonText(reason: Reason, s: TestTimesSettings): string {
  if (reason === 'file_sec') return `${s.fileSec}초 초과`
  if (reason === 'total_sec') return `전체 ${s.totalSec}초 초과`
  return `4주 전보다 ${s.slowdownPct}% 넘게 느려짐`
}

export const BOARD_ITEM_ID = 'test-speed-slow'
export const BOARD_TITLE = '느린 테스트 줄이기'
export const BOARD_FIRST_LINE = 'test-speed 스킬로 원인을 분류하고 줄인다'

// 보드 항목의 하위 줄(설계 「보드 항목과 알림」)
export function boardLines(j: Judgement, s: TestTimesSettings): string[] {
  const why = (reasons: Reason[]) => reasons.map((r) => reasonText(r, s)).join(', ')
  return [
    BOARD_FIRST_LINE,
    ...(j.total ? [`전체 중앙값 ${j.total.medianSec}s (${why(j.total.reasons)})`] : []),
    ...j.files.map((f) => `${f.path} 중앙값 ${f.medianSec}s (${why(f.reasons)})`),
  ]
}

// 주간 알림 본문. 상위 목록과 마지막 로컬 전체 실행 한 줄이다(스펙 DECISION7, DECISION17)
export function weeklyText(top: TopFile[], records: TimesRecord[]): string {
  const lines = [`느린 테스트 상위 ${top.length}개(최근 중앙값)`, ...top.map((t, i) => `${i + 1}. ${t.path} ${t.medianSec}s`)]
  const local = records.filter((r) => r.source === 'local').sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1)
  if (local) {
    const machine = local.machine ? (local.machine.open ? '맥 열림' : `맥 닫힘(${local.machine.reason ?? '까닭 모름'})`) : '맥 상태 모름'
    lines.push(`마지막 로컬 전체 실행: ${local.totalSec}s, ${machine}, ${local.at}`)
  }
  return lines.join('\n')
}

// 설정의 test_times 절. 키가 없으면 기본값이고 절이 없으면 workflow 가 null 이라 기록 단계가 꺼진다
export function testTimesSettings(config: Config): TestTimesSettings {
  const body = section<Record<string, unknown>>(config, 'test_times', TEST_TIMES_KEYS)
  const text = (key: string): string | null => {
    const value = body[key]
    if (value === undefined || value === null || value === '') return null
    if (typeof value !== 'string') throw new ConfigError(`설정 파일의 test_times.${key} 는 문자열이어야 한다`)
    return value
  }
  const num = (key: string, fallback: number, int: boolean): number => {
    const value = body[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || (int && !Number.isInteger(value))) {
      throw new ConfigError(`설정 파일의 test_times.${key} 는 ${int ? '양의 정수' : '양수'}여야 한다`)
    }
    return value
  }
  const format = body.format ?? DEFAULT_TEST_TIMES.format
  if (format !== 'run-tests' && format !== 'junit') throw new ConfigError('설정 파일의 test_times.format 은 run-tests 나 junit 이어야 한다')
  const samples = num('samples', DEFAULT_TEST_TIMES.samples, true)
  const minSamples = num('min_samples', DEFAULT_TEST_TIMES.minSamples, true)
  if (minSamples > samples) throw new ConfigError(`설정 파일의 test_times.min_samples(${minSamples}) 가 samples(${samples}) 보다 클 수 없다`)
  return {
    workflow: text('workflow'),
    branch: text('branch'),
    artifact: text('artifact') ?? DEFAULT_TEST_TIMES.artifact,
    format,
    fileSec: num('file_sec', DEFAULT_TEST_TIMES.fileSec, false),
    totalSec: num('total_sec', DEFAULT_TEST_TIMES.totalSec, false),
    slowdownPct: num('slowdown_pct', DEFAULT_TEST_TIMES.slowdownPct, false),
    samples,
    minSamples,
  }
}
