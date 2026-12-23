// 끝난 일의 상태 파일을 cleanup.state_days 가 지난 뒤 휴지통으로 옮긴다. state.ts 의 sweepRetention 이 띄우기 기록을 정리한 뒤 부른다.
// 기한만 지났다고 옮기지 않고 끝났다는 근거를 함께 본다. 근거를 읽지 못하면 남긴다. GitHub 는 새로 조회하지 않는다.
//
//   bot-review-requests, gate-waits  안에 적힌 커밋이 열린 PR 의 HEAD 가 아니다. 읽는 쪽은 지금 HEAD 와 같은 기록만 쓴다.
//                                    이 실행이 열린 PR 목록을 읽은 적이 없으면 모두 남긴다(lib/pr/pr-lookup.ts 의 knownOpenOids)
//   requests                         닫혔고, 보낼 것이 남지 않았고, 받은 보드 항목이 끝났다. 내용은 requests/closed.json 에 남긴다.
//                                    오늘 끝낸 일 보고가 읽으므로 하루는 기한이 짧아도 지킨다
//   resume                           dispatch 가 끝났고, 잠금의 프로세스가 죽었고, 결과 터미널이 닫혔다
//   handoffs                         보낸 인계는 넘김 장부의 줄이 끝났고, 받은 인계는 보드 항목이 끝났거나 되돌려 보냈다. 열린 질문이 있으면 남긴다.
//                                    되돌아온 기능의 이슈를 닫을 때 두 기록을 함께 읽으므로, 이슈 기록에서 닫지 않은 이슈의 인계도 남긴다
//   notice-digest, done-seen, unanswered, decision-pending
//                                    루프에 등록되지 않았고, 코디네이터 터미널이 없고, 끝나지 않은 worker 도 없는 Run 의 파일이다
//   compact                          압축 직후 훅이 한 번 읽는다. 기한만 본다
//   pr-claims, requests/closing      놓은 실행권의 묘비와 남은 임시 폴더다. 늦은 회수를 막는 한 시간은 기한이 짧아도 지킨다
//   relaunch-hold                    보존 표시의 유효 시간(HOLD_MS)이 지났다
//
// 빈 폴더: 오래 바뀌지 않은 EMPTY_DIRS 만 지운다. 두 폴더는 빼는데, 폴더를 만든 직후 지우면 되돌릴 수 없는 일이 생기기 때문이다.
//   relaunch-lock  잠금을 만드는 중에 지우면 잠금 없이 실패한다
//   finish-rerun   다시 돌기 표시를 쓰는 중에 지우면 마무리를 다시 돌라는 요청을 잃는다

import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync } from "node:fs"
import { basename, join } from "node:path"
import { issueKey } from "../../core/issue-text.ts"
import { isObject } from "../../core/json.ts"
import { readIssues } from "../../lib/board/issues.ts"
import { LookupError } from "../../lib/cleanup/ownership.ts"
import { moveRetained } from "../../lib/cleanup/folder-retention.ts"
import { runCoordinators } from "../../lib/coordinator/main-coordinator.ts"
import { archiveRequest, archivableRequests } from "../../lib/coordinator/requests.ts"
import { ledgerSynced } from "../../lib/distribution/distribute.ts"
import { openRows, readLedger } from "../../lib/distribution/handoff-ledger.ts"
import { finished, readRecords } from "../../lib/distribution/handoff-records.ts"
import { readRelays } from "../../lib/distribution/relay-records.ts"
import { HOLD_MS } from "../../lib/launch/relaunch-hold.ts"
import { LOCK } from "../../lib/launch/resume.ts"
import { LEFTOVER, LEFTOVER_MS } from "../../lib/owner-lock.ts"
import { alive } from "../../lib/process.ts"
import { handOverStatePath, stateFile, writeState, type StateName } from "../../lib/state-layout.ts"
import { oldFiles, RETENTION_DAY_MS } from "../../lib/queue/queue-logs.ts"
import { isFinished } from "../../lib/worker/worker-state.ts"
import type { StepContext } from "./context.ts"
import { lookupOf } from "./prs.ts"

const RUN_DIRS = ["notice-digest", "done-seen", "unanswered", "decision-pending"] as const
const RUN_FILE = /^(run_[a-z0-9]+)(?:\.network)?\.json$/i
const EMPTY_DIRS = ["relaunch-hold", "queue-turn", "queue-join", "loop-events", "hooks"] as const

const TRASH_ROOT = "state"
// 휴지통 안의 자리. 배치가 바뀌어도 같은 이름에 모은다
export const trashFolder = (name: string): string => `${TRASH_ROOT}/${name}`

type Workers = { dispatches: Set<string>; runs: Set<string> }
export type FinishedFacts = {
  now: number
  cutoff: number
  // 그 보드 항목이 끝났거나 없는가. 보드를 읽지 못했으면 null
  itemDone: ((item: string) => boolean) | null
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown
  } catch {
    return undefined
  }
}

// 바로 아래의 진짜 폴더 가운데 안의 파일까지 cutoff 전에 바뀐 것
function oldDirs(dir: string, pattern: RegExp, cutoff: number): string[] {
  try {
    if (!lstatSync(dir).isDirectory()) return []
    return readdirSync(dir)
      .filter((name) => pattern.test(name))
      .sort()
      .map((name) => join(dir, name))
      .filter((path) => {
        try {
          return lstatSync(path).isDirectory() && [path, ...readdirSync(path).map((name) => join(path, name))].every((entry) => lstatSync(entry).mtimeMs < cutoff)
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

function headFiles(dir: string, pattern: RegExp, cutoff: number, headOf: (file: string) => unknown, open: ReadonlySet<string>): string[] {
  return oldFiles(dir, pattern, cutoff).flatMap(({ file }) => {
    const head = headOf(file)
    return typeof head === "string" && /^[0-9a-f]{40}$/.test(head) && !open.has(head) ? [file] : []
  })
}

function reviewHead(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").split("\n")[0]
  } catch {
    return undefined
  }
}

function gateHead(file: string): unknown {
  const saved = readJson(file)
  return isObject(saved) ? saved.head : undefined
}

// 끝나지 않은 worker 의 dispatch 와 Run. 모든 Run 을 읽지 못하면 null 이다
async function unfinished(ctx: StepContext): Promise<Workers | null> {
  try {
    const rows = (await ctx.args.allWorkers()).filter((row) => !isFinished(row))
    return { dispatches: new Set(rows.map((row) => String(row.dispatchId))), runs: new Set(rows.map((row) => String(row.runId))) }
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    return null
  }
}

function resumeDirs(dirs: string[], workers: Workers, terminals: ReadonlySet<unknown>): string[] {
  return dirs.filter((dir) => {
    if (workers.dispatches.has(basename(dir))) return false
    const lock = join(dir, LOCK)
    if (!existsSync(lock)) return true
    const held = readJson(lock)
    if (!isObject(held) || !Number.isInteger(held.pid)) return false
    return !alive(Number(held.pid)) && !(held.terminal && terminals.has(held.terminal))
  })
}

function handoffFiles(repo: string, facts: FinishedFacts): string[] {
  try {
    const old = readRecords(repo).filter((record) => finished(record) && Date.parse(record.updatedAt) < facts.cutoff)
    if (!old.length) return []
    const asked = new Set(
      readRelays(repo)
        .filter((relay) => relay.state === "open")
        .map((relay) => relay.handoff),
    )
    const ledger = readLedger()
    const synced = ledgerSynced(repo, ledger)
    const open = new Set(openRows(ledger).map((row) => row.handoff))
    const issueClosed = new Set(ledger.rows.filter((row) => row.endReason === "issue-closed").map((row) => issueKey(row.issue)))
    const issues = readIssues(repo)
    const unclosed = new Set(
      Object.values(issues.items)
        .filter((item) => item.state !== "skipped")
        .map((item) => issueKey(item.issue))
        .filter((key) => key !== null && !issues.closures[key]?.closed && !issueClosed.has(key)),
    )
    return old
      .filter((record) => {
        if (asked.has(record.id)) return false
        // 처음 받아 되돌려 보낸 쪽은 이슈를 닫지 않으므로 이슈를 기다리지 않는다
        const givenBack = record.role === "receive" && !record.returned && record.pullDoneAt !== undefined
        if (!givenBack && unclosed.has(issueKey(record.issue))) return false
        if (record.role === "receive") return record.pullDoneAt !== undefined || (facts.itemDone?.(record.item) ?? false)
        // 장부를 잃었거나 다른 저장소가 새로 만들었으면 보낸 기록으로 줄을 다시 만들어야 하므로 남긴다
        return synced && !open.has(record.id) && (!record.pullRequestedAt || record.pullSettledAt !== undefined)
      })
      .map((record) => handOverStatePath(repo, "handoffs", `${record.id}.json`))
  } catch {
    return []
  }
}

type RunFile = { file: string; dir: string; run: string }

function endedRuns(ctx: StepContext, old: RunFile[], workers: Workers): RunFile[] {
  let registered: Set<string>
  try {
    // 읽지 못한 등록 파일의 Run 도 지키려고 파일 이름을 본다
    const names = stateFile(ctx.repo, "loop-runs").read((dir) => (existsSync(dir) ? readdirSync(dir) : []))
    registered = new Set(names.map((name) => name.replace(/\.json$/, "")))
  } catch {
    return []
  }
  const ended = old.filter(({ run }) => !registered.has(run) && !workers.runs.has(run))
  if (!ended.length) return []
  const coordinators = runCoordinators()
  if (typeof coordinators === "string") return []
  const terminals = new Set(ctx.terminals.map((terminal) => terminal.handle))
  return ended.filter(({ run }) => !terminals.has(coordinators.get(run)))
}

function sweepEmpty(ctx: StepContext, cutoff: number): void {
  for (const name of EMPTY_DIRS) {
    writeState(ctx.repo, (state) => {
      const dir = state.at(name)
      try {
        const stat = lstatSync(dir)
        if (!stat.isDirectory() || stat.mtimeMs >= cutoff || readdirSync(dir).length) return
        if (ctx.args.apply) rmdirSync(dir)
        ctx.log(ctx.args.apply ? `빈 폴더 삭제 ${dir}` : `빈 폴더를 지울 것 ${dir}`)
      } catch {
        /* 없거나 그 사이 파일이 생겼다 */
      }
    })
  }
}

export async function sweepFinishedState(ctx: StepContext, facts: FinishedFacts): Promise<void> {
  const { repo, args, log } = ctx
  const { now, cutoff } = facts
  const at = (name: StateName, ...rest: string[]) => handOverStatePath(repo, name, ...rest)
  const move = (path: string, folder: string) => {
    if (!args.apply) {
      log(`보존 기한이 지난 파일을 휴지통으로 옮길 것 ${path}`)
      return
    }
    try {
      // 고른 뒤 상태가 옮겨졌으면 이 자리에 파일이 없어 남는다. 다음 정리가 새 자리에서 다시 고른다
      const moved = writeState(repo, () => moveRetained({ path, rel: basename(path), reason: "stale", pr: null }, args.trash, trashFolder(folder)))
      log(`보존 기한이 지난 파일 옮김 ${path} -> ${moved}`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log(`보존 기한이 지난 파일을 남긴다 ${path}: ${(e as Error).message}`)
    }
  }
  const moveAll = (paths: string[], folder: string) => {
    for (const path of paths) move(path, folder)
  }

  const open = lookupOf(repo).knownOpenOids()
  if (open) {
    moveAll(headFiles(at("bot-review-requests"), /^[0-9a-f]{64}$/, cutoff, reviewHead, open), "bot-review-requests")
    moveAll(headFiles(at("gate-waits"), /^[0-9a-f]{64}\.json$/, cutoff, gateHead, open), "gate-waits")
  }

  const { itemDone } = facts
  const requestCutoff = Math.min(cutoff, now - RETENTION_DAY_MS)
  if (itemDone) {
    for (const { number, file } of archivableRequests(repo, requestCutoff, itemDone)) {
      if (!args.apply) {
        move(file, "requests")
        continue
      }
      try {
        archiveRequest(repo, number, requestCutoff, itemDone, () => move(file, "requests"))
      } catch (e) {
        log(`보존 기한이 지난 파일을 남긴다 ${file}: ${(e as Error).message}`)
      }
    }
  }

  const resumes = oldDirs(at("resume"), /^[\w-][\w.-]*$/, cutoff)
  const runs = RUN_DIRS.flatMap((dir) => oldFiles(at(dir), RUN_FILE, cutoff).map(({ file, name }) => ({ file, dir, run: RUN_FILE.exec(name)![1] })))
  // 모든 Run 의 worker 는 볼 것이 있을 때만 읽는다
  const workers = resumes.length || runs.length ? await unfinished(ctx) : null
  if (workers) {
    moveAll(resumeDirs(resumes, workers, new Set(ctx.terminals.map((terminal) => terminal.handle))), "resume")
    for (const { file, dir } of endedRuns(ctx, runs, workers)) move(file, dir)
  }
  moveAll(handoffFiles(repo, facts), "handoffs")
  moveAll(
    oldFiles(at("compact"), /^[A-Za-z0-9_-]+\.json$/, cutoff).map(({ file }) => file),
    "compact",
  )
  const leftover = Math.min(cutoff, now - LEFTOVER_MS)
  moveAll(oldDirs(at("pr-claims"), LEFTOVER, leftover), "pr-claims")
  moveAll(oldDirs(at("requests", "closing"), LEFTOVER, leftover), "requests/closing")
  moveAll(
    oldFiles(at("relaunch-hold"), /^[\w-][\w.-]*\.json$/, Math.min(cutoff, now - HOLD_MS)).map(({ file }) => file),
    "relaunch-hold",
  )
  sweepEmpty(ctx, cutoff)
}
