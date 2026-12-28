// 테스트 시간 기록 파일 읽기와 쓰기, CI 기록 모으기, 보드 항목과 알림이다. 판단은 core/test-times.ts 가, run-tests 요약의 해석은 modules/test-summary.ts 가 소유한다.
// 스펙: docs/features/repo/test-speed/spec.md 의 REQ1 부터 REQ3, REQ10. 설계: docs/features/repo/test-speed/design.md.
//
// 파일(<orch 루트>/state 아래)
//   test-times.jsonl          기록 줄. 한 줄이 실행 하나다. 형식은 core/test-times.schema.ts 가 정의한다
//   test-times-skipped.json   건너뛴 CI 실행의 갱신 시각과 이유. 8주 뒤 또는 재시도 뒤에는 다시 확인한다. 형식은 test-times-skipped.schema.ts 가 정의한다
//   test-times-notified.json  CI 조회와 알림의 기록. 꼴은 test-times-notified.schema.ts 가 정한다
//   기록 파일은 루프와 로컬 실행기가 함께 쓴다. modules/file-lock.ts 의 잠금 안에서 읽고, 8주 지난 줄과 깨진 줄을 버리고, 더해 임시 파일로 바꾼다.
//   같은 run 의 CI 줄은 하나만 남긴다. 수집기가 이후 재시도를 읽으면 이 줄을 바꾼다
//
// CI 모으기(collectCi): 기준 브랜치의 끝난 push·schedule 실행을 gh run list 로 찾는다.
//   보존 기간 안에서 오래된 것부터 RUNS_PER_POLL 개까지만 내려받는다. 조회나 내려받기에 실패한 실행은 이 수에 넣지 않고, 실패를 더한 시도는 TRIES_PER_POLL 번까지다.
//   끊긴 실행: 결론이 cancelled 거나, gh run view 의 job 가운데 cancelled, timed_out 으로 끝난 것이 있거나, 받은 artifact 가 없거나,
//   run-tests 형식에서 끝 줄 없는 summary 가 있거나 끝 줄의 `shard I/N` 가운데 빠진 몫이 있으면 끊긴 실행이다(core/test-times.ts 의 allShards). 건너뜀 파일에 적는다.
//   skipped job 은 빠진 job 으로 본다. -attempt-N 이 붙은 artifact 는 같은 이름 묶음에서 가장 큰 N 만 읽는다
//   junit 형식은 몫 표시가 없어 받은 결과 파일 수를 세지 못한다. 실패한 shard 가 결과 파일을 올리지 못하면 남은 파일로 기록된다
//   gh run download 는 결과를 캐시하지 않고(cache: false), lib/github/gh-budget.ts 가 읽기로 세어 저장소 gh 캐시를 비우지 않는다. 조회나 내려받기 실패는 건너뜀에 적지 않고 다음 조회에 다시 한다
//
// 보드 반영(applyBoard): 항목 id 는 core/test-times.ts 의 BOARD_ITEM_ID 하나다. 판단 결과가 비면 건드리지 않는다.
//   없으면 wait 로 만들고, wait 면 하위 줄이 달라질 때만 set --detail 로 바꾸고, doing 같은 진행 상태는 맡은 쪽의 줄을 지키려고 건드리지 않는다.
//   done 이면 닫은 시각(항목의 stepAt) 뒤 CI 기록만으로 다시 판단해 걸릴 때만 wait 로 다시 연다. 그 닫은 시각을 test-times-notified.json 의 closed_at 에 기억해,
//   항목을 보드에서 지운 뒤에도 그 시각 뒤 기록으로만 판단해 새로 만든다. 만들거나 다시 열면 TEST-TIMES-SLOW 를 알린다.
//   알림 본문은 보내기 전에 slow_pending 에 남기고 보낸 뒤 지운다. 보내지 못하면 다음 조회가 다시 보낸다
//
// 틱(testTimesTick): 설정에 test_times.workflow 가 없으면 아무것도 하지 않는다. 30분에 한 번만 CI 를 조회하고 판단한다.
//   주간 알림은 마지막으로 보낸 지 7일이 지났고 CI 기록이 있으면 상위 10개와 마지막 로컬 전체 실행 한 줄을 TEST-TIMES-WEEKLY 로 보낸다

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import {
  allShards,
  BOARD_ITEM_ID,
  BOARD_TITLE,
  boardLines,
  DAY_MS,
  isEmpty,
  judge,
  KEEP_DAYS,
  mergeShards,
  parseJunit,
  parseRunTestsSummary,
  prune,
  testTimesSettings,
  topFiles,
  weeklyText,
} from "../../core/test-times.ts"
import type { Judgement, Shard, TestTimesSettings } from "../../core/test-times.ts"
import { parseRecord, type Machine, type TimesRecord } from "../../core/test-times.schema.ts"
import { boardPath, writeBoard } from "../board/board-file.ts"
import type { BoardOp } from "../../../../../modules/work-board/ops.ts"
import { readBoard } from "../board/board.ts"
import { loadConfig } from "../config.ts"
import { gh, ghJson } from "../github/gh.ts"
import { git } from "../git.ts"
import { jsonOf, textOf, withStateLock } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseTestTimesNotified, type TestTimesNotified } from "./test-times-notified.schema.ts"
import { parseSkippedRuns, type SkippedRun, type SkippedRuns } from "./test-times-skipped.schema.ts"
import { existsMoved } from "../folder-paths.ts"

export const POLL_MS = 30 * 60 * 1000
export const WEEK_MS = 7 * DAY_MS
export const RUNS_PER_POLL = 3
// 실패를 더해 한 번 조회에서 시도하는 실행 수의 상한. 모두 실패할 때 틱이 길어지지 않게 묶는다
const TRIES_PER_POLL = RUNS_PER_POLL * 2

const recordsFile = (repo: string) => stateFile(repo, "test-times.jsonl")
const skippedFile = (repo: string) => stateFile(repo, "test-times-skipped.json")
const notifiedFile = (repo: string) => stateFile(repo, "test-times-notified.json")

function parseLines(text: string): TimesRecord[] {
  return text
    .split("\n")
    .map((line) => (line.trim() ? parseRecord(line) : null))
    .filter((r): r is TimesRecord => r !== null)
}

export function readRecords(repo: string): TimesRecord[] {
  return parseLines(textOf(recordsFile(repo)) ?? "")
}

// 수동 기록은 같은 run 이 있으면 건너뛴다. 자동 수집은 더 늦게 끝난 시도로 바꿀 수 있다
export function appendRecord(repo: string, record: TimesRecord, now = Date.now(), refresh = false): boolean {
  return withStateLock(recordsFile(repo), (path) => {
    const records = prune(readRecords(repo), now)
    const index = record.source === "ci" && record.run !== null ? records.findIndex((r) => r.source === "ci" && r.run === record.run) : -1
    const added = index === -1 || (refresh && Date.parse(record.at) > Date.parse(records[index].at))
    if (index === -1) records.push(record)
    else if (added) records[index] = record
    writeFileAtomic(path, records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : ""))
    return added
  })
}

function readSkipped(repo: string, now: number): SkippedRuns {
  return parseSkippedRuns(jsonOf(skippedFile(repo)), now - KEEP_DAYS * DAY_MS)
}

function markSkipped(repo: string, run: string, entry: SkippedRun, now: number): void {
  withStateLock(skippedFile(repo), (path) => {
    const skipped = readSkipped(repo, now)
    if (Date.parse(skipped[run]?.updatedAt ?? "") > Date.parse(entry.updatedAt)) return
    skipped[run] = entry
    writeFileAtomic(path, JSON.stringify(skipped))
  })
}

export function readNotified(repo: string): TestTimesNotified {
  return parseTestTimesNotified(jsonOf(notifiedFile(repo)))
}

function writeNotified(repo: string, patch: TestTimesNotified): void {
  withStateLock(notifiedFile(repo), (path) => writeFileAtomic(path, JSON.stringify({ ...readNotified(repo), ...patch })))
}

export function defaultBranch(repo: string): string {
  const head = git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
  const name = head.code === 0 ? head.stdout.trim().replace(/^origin\//, "") : ""
  return name || "main"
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
export function readShards(paths: string[], format: TestTimesSettings["format"]): Shard[] {
  return paths.map((file) => {
    const text = readFileSync(file, "utf8")
    return format === "junit" ? parseJunit(text) : parseRunTestsSummary(text)
  })
}

type RunRow = { databaseId: number; headSha: string; conclusion: string; updatedAt: string }
type Job = { name?: string; conclusion?: string }
export type Collected = { recorded: string[]; skipped: string[]; error: string | null; emptyReason?: string }

const BROKEN_JOB = new Set(["cancelled", "timed_out"])

function latestArtifacts(dir: string): string[] {
  const newest = new Map<string, { name: string; attempt: number }>()
  for (const name of readdirSync(dir)) {
    const suffix = /-attempt-(\d+)$/.exec(name)
    const group = suffix ? name.slice(0, suffix.index) : name
    const attempt = suffix ? Number(suffix[1]) : 0
    if (attempt > (newest.get(group)?.attempt ?? -1)) newest.set(group, { name, attempt })
  }
  return [...newest.values()].map(({ name }) => join(dir, name)).sort()
}

// 머리 주석의 「CI 모으기」
export function collectCi(repo: string, s: TestTimesSettings, now = Date.now()): Collected {
  const got: Collected = { recorded: [], skipped: [], error: null }
  const branch = s.branch ?? defaultBranch(repo)
  const cutoff = now - KEEP_DAYS * DAY_MS
  const rows: RunRow[] = []
  for (const event of ["push", "schedule"]) {
    const list = ghJson<RunRow[]>(
      ["run", "list", "--workflow", s.workflow as string, "--branch", branch, "--event", event, "--status", "completed", "--limit", "10", "--json", "databaseId,headSha,conclusion,updatedAt"],
      { cwd: repo },
    )
    if (list.ok) rows.push(...list.data.filter((row) => Date.parse(row.updatedAt) >= cutoff))
    else got.error = list.error
  }
  const records = readRecords(repo).filter((r) => r.source === "ci")
  const recordedAt = new Map(records.map((r) => [r.run, Date.parse(r.at)]))
  const skipped = readSkipped(repo, now)
  // 한 번 조회에서 내려받는 실행 수를 줄여 빠른 틱을 오래 막지 않는다. 남은 실행은 다음 조회가 받는다
  const waiting = rows
    .filter((row) => {
      const id = String(row.databaseId)
      const updatedAt = Date.parse(row.updatedAt)
      return updatedAt > (recordedAt.get(id) ?? -Infinity) && updatedAt > (skipped[id] ? Date.parse(skipped[id].updatedAt) : -Infinity)
    })
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
  // 오래된 것부터 받는다. 그것들이 실패하면 남은 시도는 최근 실행에 쓴다. 계속 실패하는 실행이 여럿이어도 새 기록이 모인다
  const fresh = [...waiting.slice(0, RUNS_PER_POLL), ...waiting.slice(RUNS_PER_POLL).reverse()].slice(0, TRIES_PER_POLL)
  // 실패가 이어지는 오래된 실행이 자리를 모두 차지하면 뒤 실행을 영영 받지 못한다. 그래서 실패는 몫에서 뺀다
  let handled = 0
  for (const row of fresh) {
    if (handled === RUNS_PER_POLL) break
    handled++
    const id = String(row.databaseId)
    const skip = (reason: string) => {
      const entry = { updatedAt: row.updatedAt, reason }
      markSkipped(repo, id, entry, now)
      skipped[id] = entry
      got.skipped.push(id)
    }
    if (BROKEN_JOB.has(row.conclusion)) {
      skip(`실행이 ${row.conclusion} 상태로 끝났다`)
      continue
    }
    const view = ghJson<{ jobs?: Job[] }>(["run", "view", id, "--json", "jobs"], { cwd: repo })
    if (!view.ok) {
      got.error = view.error
      handled--
      continue
    }
    const broken = (view.data.jobs ?? []).find((job) => BROKEN_JOB.has(job.conclusion ?? ""))
    if (broken) {
      skip(`${broken.name ?? "job"}이 ${broken.conclusion} 상태로 끝났다`)
      continue
    }
    const dir = mkdtempSync(join(tmpdir(), "test-times-"))
    try {
      const down = gh(["run", "download", id, "--pattern", s.artifact, "--dir", dir], { cwd: repo, cache: false })
      if (down.code !== 0) {
        if (/no (valid )?artifacts?|no artifact matches/i.test(`${down.stderr}\n${down.stdout}`)) skip(`${s.artifact}에 맞는 artifact가 없다`)
        else {
          got.error = `gh run download ${id} 가 종료 코드 ${down.code} 로 끝났다: ${(down.stderr || down.stdout).trim()}`
          handled--
        }
        continue
      }
      const match = s.format === "junit" ? (name: string) => name.endsWith(".xml") : (name: string) => name === "summary.txt"
      // gh run download --pattern 은 하나만 받아도 artifact 이름별로 디렉터리를 만든다
      const files = latestArtifacts(dir).flatMap((artifact) => filesUnder(artifact, match))
      const shards = readShards(files, s.format)
      if (!allShards(shards)) {
        skip(files.length ? "끝 줄이 없거나 빠진 shard가 있다" : `artifact에 ${s.format} 결과 파일이 없다`)
        continue
      }
      if (appendRecord(repo, mergeShards(shards, { source: "ci", run: id, sha: row.headSha || null, at: row.updatedAt }), now, true)) got.recorded.push(id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  if (records.length === 0 && got.recorded.length === 0) {
    const reasons = rows.flatMap((row) => skipped[String(row.databaseId)]?.reason ?? [])
    got.emptyReason = got.error ?? ([...new Set(reasons)].join(" / ") || `${branch} 브랜치에 보존 기간 안에 완료된 push·schedule 실행이 없다`)
  }
  return got
}

export type BoardAction = "created" | "updated" | "reopened" | "kept" | "none" | "no-board"
// closedAt 은 보드에서 본 done 항목의 닫은 시각이다. 항목이 지워진 뒤에도 그 시각 뒤 기록으로만 판단하려고 기억한다
export type BoardResult = { action: BoardAction; count: number; error: string | null; closedAt?: string | null }

function detailTexts(item: Record<string, unknown>): string[] {
  const details = Array.isArray(item.details) ? item.details : []
  return details.map((line) => (typeof line === "string" ? line : line && typeof line === "object" ? String((line as { text?: unknown }).text ?? "") : "")).filter(Boolean)
}

// 머리 주석의 「보드 반영」
export function applyBoard(repo: string, j: Judgement, records: TimesRecord[], s: TestTimesSettings, now = Date.now(), lastClosed: number | null = null): BoardResult {
  if (isEmpty(j)) return { action: "none", count: 0, error: null }
  let file: string
  try {
    file = boardPath(repo)
  } catch (e) {
    return { action: "none", count: 0, error: `보드 경로를 정하지 못했다: ${(e as Error).message}` }
  }
  if (!existsMoved(file)) return { action: "no-board", count: 0, error: null }
  const set = (lines: string[], extra: { status?: string; title?: string } = {}): BoardOp => ({
    kind: "set",
    id: BOARD_ITEM_ID,
    ...(extra.status ? { status: extra.status } : {}),
    fields: extra.title ? { title: extra.title } : {},
    detail: lines.length ? lines : undefined,
  })
  const write = (op: BoardOp, action: BoardAction, count: number): BoardResult => {
    const done = writeBoard(file, [op])
    return done.code === 0 ? { action, count, error: null } : { action: "none", count: 0, error: `보드 ${BOARD_ITEM_ID}: ${done.stderr.replace(/\s+/g, " ").trim()}` }
  }
  const item = readBoard(file).find((entry) => entry.id === BOARD_ITEM_ID)
  if (!item) {
    // 닫은 항목을 보드에서 지웠으면 기억한 닫은 시각 뒤 기록으로만 판단한다. 닫기 전 기록으로 바로 다시 만들지 않는다
    const fresh = lastClosed === null ? j : judge(records, s, now, lastClosed)
    if (isEmpty(fresh)) return { action: "kept", count: 0, error: null }
    const made = write(set(boardLines(fresh, s), { status: "wait", title: BOARD_TITLE }), "created", fresh.files.length)
    // 만들지 못했으면 기억한 닫은 시각을 그대로 둔다. 지우면 다음 조회가 닫기 전 기록까지 판단한다
    return made.error ? made : { ...made, closedAt: null }
  }
  if (item.status === "wait") {
    const lines = boardLines(j, s)
    if (JSON.stringify(detailTexts(item)) === JSON.stringify(lines)) return { action: "kept", count: j.files.length, error: null }
    return write(set(lines), "updated", j.files.length)
  }
  if (item.status !== "done") return { action: "kept", count: j.files.length, error: null }
  const closedText = String(item.stepAt ?? item.updatedAt ?? "")
  const closed = Date.parse(closedText)
  const closedAt = Number.isNaN(closed) ? null : new Date(closed).toISOString()
  const again = judge(records, s, now, Number.isNaN(closed) ? null : closed)
  if (isEmpty(again)) return { action: "kept", count: 0, error: null, closedAt }
  const reopened = write(set(boardLines(again, s), { status: "wait" }), "reopened", again.files.length)
  return { ...reopened, closedAt: reopened.error ? closedAt : null }
}

export type Notify = (kind: "TEST-TIMES-SLOW" | "TEST-TIMES-WEEKLY", text: string) => void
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
  writeNotified(repo, { polled_at: new Date(now).toISOString(), empty_reason: out.collected.emptyReason ?? null })
  const records = readRecords(repo)
  const j = judge(records, s, now)
  const lastClosed = state.closed_at ? Date.parse(state.closed_at) : NaN
  out.board = applyBoard(repo, j, records, s, now, Number.isNaN(lastClosed) ? null : lastClosed)
  if (out.board.error) out.errors.push(out.board.error)
  if (out.board.closedAt !== undefined && out.board.closedAt !== (state.closed_at ?? null)) writeNotified(repo, { closed_at: out.board.closedAt })
  // 만들거나 다시 연 알림은 보내기 전에 남겨, 보내지 못하면 다음 조회가 다시 보낸다
  let pending = state.slow_pending ?? null
  if (out.board.action === "created" || out.board.action === "reopened") {
    pending = out.board.count ? `${out.board.count}개, 항목 ${BOARD_ITEM_ID}` : `전체 시간, 항목 ${BOARD_ITEM_ID}`
    writeNotified(repo, { slow_pending: pending })
  }
  if (pending) {
    notify("TEST-TIMES-SLOW", pending)
    writeNotified(repo, { slow_pending: null })
  }
  const top = topFiles(records, s)
  if (top.length && (!state.weekly_at || now - Date.parse(state.weekly_at) >= WEEK_MS)) {
    notify("TEST-TIMES-WEEKLY", weeklyText(top, records))
    writeNotified(repo, { weekly_at: new Date(now).toISOString() })
    out.weekly = true
  }
  return out
}

// 로컬 전체 실행의 기록. 실행기가 끝에 부른다(설계 「기록 줄」)
export function recordLocal(repo: string, summary: string, machine: Machine, now = Date.now()): "recorded" | "incomplete" {
  const shard = parseRunTestsSummary(readFileSync(summary, "utf8"))
  if (!shard.complete) return "incomplete"
  const sha = git(repo, ["rev-parse", "HEAD"])
  appendRecord(repo, mergeShards([shard], { source: "local", run: null, sha: sha.code === 0 ? sha.stdout.trim() : null, at: new Date(now).toISOString(), machine }), now)
  return "recorded"
}
