// 테스트 시간 기록 파일 읽기와 쓰기, CI 기록 모으기, 보드 항목과 알림이다. 해석과 판단은 core/test-times.ts 가 소유한다.
// 스펙: docs/features/test-speed/spec.md 의 REQ1 부터 REQ3, REQ10. 설계: docs/features/test-speed/design.md.
//
// 파일(<orch 루트>/state 아래)
//   test-times.jsonl          기록 줄. 한 줄이 실행 하나다. 꼴은 core/test-times.ts 머리 주석의 「기록 줄」
//   test-times-skipped.json   끊긴 실행으로 건너뛴 CI 실행 { <run>: <ISO> }. 8주 지나면 지운다. 다시 내려받지 않으려는 것이다
//   test-times-notified.json  { polled_at, weekly_at, closed_at, slow_pending }. CI 조회와 주간 알림을 마지막으로 한 시각, 기억한 닫은 시각, 아직 보내지 못한 TEST-TIMES-SLOW 본문이다
//   기록 파일은 루프와 로컬 실행기가 함께 쓴다. modules/file-lock.ts 의 잠금 안에서 읽고, 8주 지난 줄과 깨진 줄을 버리고, 더해 임시 파일로 바꾼다.
//   같은 run 의 CI 줄은 두 번 쓰지 않는다
//
// CI 모으기(collectCi): 기준 브랜치에 push 로 돈 끝난 실행을 gh run list 로 찾는다. 이미 기록했거나 건너뛴 run 은 보지 않는다.
//   한 번 조회에서 오래된 것부터 RUNS_PER_POLL 개까지만 내려받는다.
//   끊긴 실행: 결론이 cancelled 거나, gh run view 의 job 가운데 cancelled, skipped, timed_out 으로 끝난 것이 있거나, 받은 artifact 가 없거나,
//   run-tests 형식에서 끝 줄 없는 summary 가 있거나 끝 줄의 `shard I/N` 가운데 빠진 몫이 있으면 끊긴 실행이다(core/test-times.ts 의 allShards). 건너뜀 파일에 적는다.
//   job 이 skipped 로 끝나도 끊긴 실행이라, 기준 브랜치에서 늘 건너뛰는 job 이 있는 workflow 는 기록이 쌓이지 않는다. 결과 파일만 올리는 workflow 를 따로 두어 그 이름을 설정한다.
//   junit 형식은 몫 표시가 없어 받은 결과 파일 수를 세지 못한다. 실패한 shard 가 결과 파일을 올리지 못하면 남은 파일로 기록된다
//   gh run download 는 결과를 캐시하지 않고(cache: false), lib/gh-budget.ts 가 읽기로 세어 저장소 gh 캐시를 비우지 않는다. 조회나 내려받기 실패는 건너뜀에 적지 않고 다음 조회에 다시 한다
//
// 보드 반영(applyBoard): 항목 id 는 core/test-times.ts 의 BOARD_ITEM_ID 하나다. 판단 결과가 비면 건드리지 않는다.
//   없으면 wait 로 만들고, wait 면 하위 줄이 달라질 때만 set --detail 로 바꾸고, doing 같은 진행 상태는 맡은 쪽의 줄을 지키려고 건드리지 않는다.
//   done 이면 닫은 시각(항목의 stepAt) 뒤 CI 기록만으로 다시 판단해 걸릴 때만 wait 로 다시 연다. 그 닫은 시각을 test-times-notified.json 의 closed_at 에 기억해,
//   항목을 보드에서 지운 뒤에도 그 시각 뒤 기록으로만 판단해 새로 만든다. 만들거나 다시 열면 TEST-TIMES-SLOW 를 알린다.
//   알림 본문은 보내기 전에 slow_pending 에 남기고 보낸 뒤 지운다. 보내지 못하면 다음 조회가 다시 보낸다
//
// 틱(testTimesTick): 설정에 test_times.workflow 가 없으면 아무것도 하지 않는다. 30분에 한 번만 CI 를 조회하고 판단한다.
//   주간 알림은 마지막으로 보낸 지 7일이 지났고 CI 기록이 있으면 상위 10개와 마지막 로컬 전체 실행 한 줄을 TEST-TIMES-WEEKLY 로 보낸다

import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileLock } from '../../../../modules/file-lock.ts'
import {
  allShards, BOARD_ITEM_ID, BOARD_TITLE, boardLines, DAY_MS, isEmpty, judge, KEEP_DAYS, mergeShards, parseJunit, parseRecord, parseRunTestsSummary, prune, testTimesSettings,
  topFiles, weeklyText,
} from '../core/test-times.ts'
import type { Judgement, Machine, Shard, TestTimesSettings, TimesRecord } from '../core/test-times.ts'
import { BOARD_BIN, boardPath } from './board-file.ts'
import { readBoard } from './board.ts'
import { loadConfig } from './config.ts'
import { gh, ghJson } from './gh.ts'
import { git } from './git.ts'
import { makeParent, pathOf } from './paths.ts'
import { run, scriptCommand } from './proc.ts'

export const POLL_MS = 30 * 60 * 1000
export const WEEK_MS = 7 * DAY_MS
export const RUNS_PER_POLL = 3

const recordsFile = (repo: string) => join(pathOf('state', repo), 'test-times.jsonl')
const skippedFile = (repo: string) => join(pathOf('state', repo), 'test-times-skipped.json')
const notifiedFile = (repo: string) => join(pathOf('state', repo), 'test-times-notified.json')

function readJson(file: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function writeAtomic(file: string, text: string): void {
  writeFileSync(`${file}.tmp`, text)
  renameSync(`${file}.tmp`, file)
}

function parseLines(text: string): TimesRecord[] {
  return text.split('\n').map((line) => (line.trim() ? parseRecord(line) : null)).filter((r): r is TimesRecord => r !== null)
}

export function readRecords(repo: string): TimesRecord[] {
  try {
    return parseLines(readFileSync(recordsFile(repo), 'utf8'))
  } catch {
    return []
  }
}

// 기록 줄 하나를 더한다. 같은 run 의 CI 줄이 이미 있으면 더하지 않고 false 다
export function appendRecord(repo: string, record: TimesRecord, now = Date.now()): boolean {
  const file = recordsFile(repo)
  makeParent(file, repo)
  return withFileLock(file, () => {
    let records: TimesRecord[] = []
    try {
      records = parseLines(readFileSync(file, 'utf8'))
    } catch { /* 처음 쓴다 */ }
    records = prune(records, now)
    const duplicate = record.source === 'ci' && record.run !== null && records.some((r) => r.source === 'ci' && r.run === record.run)
    if (!duplicate) records.push(record)
    writeAtomic(file, records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''))
    return !duplicate
  })
}

function readSkipped(repo: string, now: number): Record<string, string> {
  const raw = readJson(skippedFile(repo))
  return Object.fromEntries(Object.entries(raw).filter(([, at]) => typeof at === 'string' && Date.parse(at) >= now - KEEP_DAYS * DAY_MS)) as Record<string, string>
}

function markSkipped(repo: string, run: string, now: number): void {
  const file = skippedFile(repo)
  makeParent(file, repo)
  withFileLock(file, () => {
    const skipped = readSkipped(repo, now)
    skipped[run] = new Date(now).toISOString()
    writeAtomic(file, JSON.stringify(skipped))
  })
}

type Notified = { polled_at?: string; weekly_at?: string; closed_at?: string | null; slow_pending?: string | null }

export function readNotified(repo: string): Notified {
  return readJson(notifiedFile(repo)) as Notified
}

function writeNotified(repo: string, patch: Notified): void {
  const file = notifiedFile(repo)
  makeParent(file, repo)
  withFileLock(file, () => writeAtomic(file, JSON.stringify({ ...readNotified(repo), ...patch })))
}

export function defaultBranch(repo: string): string {
  const head = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  const name = head.code === 0 ? head.stdout.trim().replace(/^origin\//, '') : ''
  return name || 'main'
}

function filesUnder(dir: string, match: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, match))
    else if (match(name)) out.push(full)
  }
  return out.sort()
}

// 결과 파일을 형식대로 shard 로 읽는다
export function readShards(paths: string[], format: TestTimesSettings['format']): Shard[] {
  return paths.map((file) => {
    const text = readFileSync(file, 'utf8')
    return format === 'junit' ? parseJunit(text) : parseRunTestsSummary(text)
  })
}

type RunRow = { databaseId: number; headSha: string; conclusion: string; updatedAt: string }
type Job = { name?: string; conclusion?: string }
export type Collected = { recorded: string[]; skipped: string[]; error: string | null }

const BROKEN_JOB = new Set(['cancelled', 'skipped', 'timed_out'])

// 머리 주석의 「CI 모으기」
export function collectCi(repo: string, s: TestTimesSettings, now = Date.now()): Collected {
  const got: Collected = { recorded: [], skipped: [], error: null }
  const branch = s.branch ?? defaultBranch(repo)
  const list = ghJson<RunRow[]>(['run', 'list', '--workflow', s.workflow as string, '--branch', branch, '--event', 'push', '--status', 'completed', '--limit', '10', '--json', 'databaseId,headSha,conclusion,updatedAt'], { cwd: repo })
  if (!list.ok) return { ...got, error: list.error }
  const known = new Set([...readRecords(repo).filter((r) => r.source === 'ci').map((r) => r.run), ...Object.keys(readSkipped(repo, now))])
  // 한 번 조회에서 내려받는 실행 수를 줄여 빠른 틱을 오래 막지 않는다. 남은 실행은 다음 조회가 받는다
  const fresh = list.data.filter((row) => !known.has(String(row.databaseId))).sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt)).slice(0, RUNS_PER_POLL)
  for (const row of fresh) {
    const id = String(row.databaseId)
    const skip = () => {
      markSkipped(repo, id, now)
      got.skipped.push(id)
    }
    if (row.conclusion === 'cancelled') {
      skip()
      continue
    }
    const view = ghJson<{ jobs?: Job[] }>(['run', 'view', id, '--json', 'jobs'], { cwd: repo })
    if (!view.ok) {
      got.error = view.error
      continue
    }
    if ((view.data.jobs ?? []).some((job) => BROKEN_JOB.has(job.conclusion ?? ''))) {
      skip()
      continue
    }
    const dir = mkdtempSync(join(tmpdir(), 'test-times-'))
    try {
      const down = gh(['run', 'download', id, '--pattern', s.artifact, '--dir', dir], { cwd: repo, cache: false })
      if (down.code !== 0) {
        if (/no (valid )?artifacts?|no artifact matches/i.test(`${down.stderr}\n${down.stdout}`)) skip()
        else got.error = `gh run download ${id} 가 종료 코드 ${down.code} 로 끝났다: ${(down.stderr || down.stdout).trim()}`
        continue
      }
      const files = filesUnder(dir, s.format === 'junit' ? (name) => name.endsWith('.xml') : (name) => name === 'summary.txt')
      const shards = readShards(files, s.format)
      if (!allShards(shards)) {
        skip()
        continue
      }
      appendRecord(repo, mergeShards(shards, { source: 'ci', run: id, sha: row.headSha || null, at: row.updatedAt }), now)
      got.recorded.push(id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return got
}

export type BoardAction = 'created' | 'updated' | 'reopened' | 'kept' | 'none' | 'no-board'
// closedAt 은 보드에서 본 done 항목의 닫은 시각이다. 항목이 지워진 뒤에도 그 시각 뒤 기록으로만 판단하려고 기억한다
export type BoardResult = { action: BoardAction; count: number; error: string | null; closedAt?: string | null }

function detailTexts(item: Record<string, unknown>): string[] {
  const details = Array.isArray(item.details) ? item.details : []
  return details.map((line) => (typeof line === 'string' ? line : line && typeof line === 'object' ? String((line as { text?: unknown }).text ?? '') : '')).filter(Boolean)
}

// 머리 주석의 「보드 반영」
export function applyBoard(repo: string, j: Judgement, records: TimesRecord[], s: TestTimesSettings, now = Date.now(), lastClosed: number | null = null): BoardResult {
  if (isEmpty(j)) return { action: 'none', count: 0, error: null }
  let file: string
  try {
    file = boardPath(repo)
  } catch (e) {
    return { action: 'none', count: 0, error: `보드 경로를 정하지 못했다: ${(e as Error).message}` }
  }
  if (!existsSync(file)) return { action: 'no-board', count: 0, error: null }
  const bin = process.env.BOARD_BIN || BOARD_BIN
  const call = (argv: string[]) => run(scriptCommand(bin, [...argv, '--file', file]), { cwd: repo, timeoutMs: 60_000 })
  const details = (lines: string[]) => lines.flatMap((line) => ['--detail', line])
  const write = (argv: string[], action: BoardAction, count: number): BoardResult => {
    const done = call(argv)
    return done.code === 0 ? { action, count, error: null } : { action: 'none', count: 0, error: `보드 ${BOARD_ITEM_ID}: ${done.stderr.replace(/\s+/g, ' ').trim()}` }
  }
  const item = readBoard(file).find((entry) => entry.id === BOARD_ITEM_ID)
  if (!item) {
    // 닫은 항목을 보드에서 지웠으면 기억한 닫은 시각 뒤 기록으로만 판단한다. 닫기 전 기록으로 바로 다시 만들지 않는다
    const fresh = lastClosed === null ? j : judge(records, s, now, lastClosed)
    if (isEmpty(fresh)) return { action: 'kept', count: 0, error: null }
    return { ...write(['set', BOARD_ITEM_ID, 'wait', '--title', BOARD_TITLE, ...details(boardLines(fresh, s))], 'created', fresh.files.length), closedAt: null }
  }
  if (item.status === 'wait') {
    const lines = boardLines(j, s)
    if (JSON.stringify(detailTexts(item)) === JSON.stringify(lines)) return { action: 'kept', count: j.files.length, error: null }
    return write(['set', BOARD_ITEM_ID, ...details(lines)], 'updated', j.files.length)
  }
  if (item.status !== 'done') return { action: 'kept', count: j.files.length, error: null }
  const closedText = String(item.stepAt ?? item.updatedAt ?? '')
  const closed = Date.parse(closedText)
  const closedAt = Number.isNaN(closed) ? null : new Date(closed).toISOString()
  const again = judge(records, s, now, Number.isNaN(closed) ? null : closed)
  if (isEmpty(again)) return { action: 'kept', count: 0, error: null, closedAt }
  return { ...write(['set', BOARD_ITEM_ID, 'wait', ...details(boardLines(again, s))], 'reopened', again.files.length), closedAt: null }
}

export type Notify = (kind: 'TEST-TIMES-SLOW' | 'TEST-TIMES-WEEKLY', text: string) => void
export type TickOutcome = { ran: boolean; collected: Collected | null; board: BoardResult | null; weekly: boolean; errors: string[] }

// 머리 주석의 「틱」. force 면 30분 간격을 보지 않는다
export function testTimesTick(repo: string, notify: Notify, now = Date.now(), force = false): TickOutcome {
  const out: TickOutcome = { ran: false, collected: null, board: null, weekly: false, errors: [] }
  const s = testTimesSettings(loadConfig(repo))
  if (!s.workflow) return out
  const state = readNotified(repo)
  if (!force && state.polled_at && now - Date.parse(state.polled_at) < POLL_MS) return out
  out.ran = true
  out.collected = collectCi(repo, s, now)
  if (out.collected.error) out.errors.push(out.collected.error)
  writeNotified(repo, { polled_at: new Date(now).toISOString() })
  const records = readRecords(repo)
  const j = judge(records, s, now)
  const lastClosed = state.closed_at ? Date.parse(state.closed_at) : NaN
  out.board = applyBoard(repo, j, records, s, now, Number.isNaN(lastClosed) ? null : lastClosed)
  if (out.board.error) out.errors.push(out.board.error)
  if (out.board.closedAt !== undefined && out.board.closedAt !== (state.closed_at ?? null)) writeNotified(repo, { closed_at: out.board.closedAt })
  // 만들거나 다시 연 알림은 보내기 전에 남겨, 보내지 못하면 다음 조회가 다시 보낸다
  let pending = state.slow_pending ?? null
  if (out.board.action === 'created' || out.board.action === 'reopened') {
    pending = out.board.count ? `${out.board.count}개, 항목 ${BOARD_ITEM_ID}` : `전체 시간, 항목 ${BOARD_ITEM_ID}`
    writeNotified(repo, { slow_pending: pending })
  }
  if (pending) {
    notify('TEST-TIMES-SLOW', pending)
    writeNotified(repo, { slow_pending: null })
  }
  const top = topFiles(records, s)
  if (top.length && (!state.weekly_at || now - Date.parse(state.weekly_at) >= WEEK_MS)) {
    notify('TEST-TIMES-WEEKLY', weeklyText(top, records))
    writeNotified(repo, { weekly_at: new Date(now).toISOString() })
    out.weekly = true
  }
  return out
}

// 로컬 전체 실행의 기록. 실행기가 끝에 부른다(설계 「기록 줄」)
export function recordLocal(repo: string, summary: string, machine: Machine, now = Date.now()): 'recorded' | 'incomplete' {
  const shard = parseRunTestsSummary(readFileSync(summary, 'utf8'))
  if (!shard.complete) return 'incomplete'
  const sha = git(repo, ['rev-parse', 'HEAD'])
  appendRecord(repo, mergeShards([shard], { source: 'local', run: null, sha: sha.code === 0 ? sha.stdout.trim() : null, at: new Date(now).toISOString(), machine }), now)
  return 'recorded'
}

