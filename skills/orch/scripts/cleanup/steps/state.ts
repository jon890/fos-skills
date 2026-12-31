// 워크트리와 브랜치 정리 뒤, 기한이 지난 큐 로그와 상태 파일을 휴지통으로 옮긴다.
// 루프도 cleanup sweep 을 부른다. 조회에 실패하거나 아직 쓰는 파일은 다음 정리까지 남긴다.

import { existsSync, lstatSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { isObject } from "../../core/json.ts"
import { loadConfig } from "../../lib/config.ts"
import { readKeys } from "../../core/config-zone.ts"
import { realPath, savedText } from "../../lib/fs.ts"
import { handOverStatePath, readState, stateFile, writeState, type StateName } from "../../lib/state-layout.ts"
import {
  dataCandidates,
  expireApprovals,
  handoffCandidates,
  heldDataFolderNames,
  itemStatuses,
  keepNames,
  liveSpecHold,
  moveRetained,
  nfc,
  PREVIEW_GRACE_MS,
  previewCandidates,
  reasonText,
  prsOf,
} from "../../lib/cleanup/folder-retention.ts"
import type { RetentionCandidate } from "../../lib/cleanup/folder-retention.ts"
import { approvalsShared, readApprovals } from "../../lib/board/approvals.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import { readLaunch } from "../../lib/launch/launched.ts"
import { readBoard } from "../../lib/board/board.ts"
import { ledgerSynced } from "../../lib/distribution/distribute.ts"
import { openRows, readLedger } from "../../lib/distribution/handoff-ledger.ts"
import { migrateLegacyHandoff, pruneMoves } from "../../lib/cleanup/legacy-handoff.ts"
import { readRecords } from "../../lib/distribution/handoff-records.ts"
import { relayCleanupCandidates } from "../../lib/distribution/relay-records.ts"
import { LookupError } from "../../lib/cleanup/ownership.ts"
import { allLiveSpecPaths } from "../../lib/spec/spec.ts"
import { orchDir, pathOf } from "../../lib/paths.ts"
import { harvestKeep } from "../../lib/records/knowledge-harvest.ts"
import { publicDataDir } from "../../lib/records/knowledge-public-read.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import { routingPending, routingStart, withRoutingRound } from "../../lib/queue/routing-retry.ts"
import { FINISH_HOLD_MS } from "../../lib/usage/routing-log.ts"
import { finishRunning } from "../../lib/queue/finish-claim.ts"
import { claimFile } from "../../lib/queue/pr-claim.ts"
import { pruneMerged } from "../../lib/pr/pr-lookup.ts"
import { pidFileAlive } from "../../lib/process.ts"
import { closedPr, RETENTION_DAY_MS, lsofOpenedBy, oldFiles, queueLogCandidates, trashRetainedFile } from "../../lib/queue/queue-logs.ts"
import { hasUnlinked, sameEvents } from "../../core/verification.ts"
import { readVerification, verificationFile, withVerificationLock } from "../../lib/verification/store.ts"
import { isFinished } from "../../lib/worker/worker-state.ts"
import { migrateLegacyNotices } from "../legacy-notices.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { sweepFinishedState, trashFolder } from "./finished-state.ts"
import { livePrHold, livePrs } from "./live-prs.ts"
import { lookupOf, prCandidates } from "./prs.ts"
import { git, lines, rebasingBranch } from "./shared.ts"
import { livePath } from "../../lib/folder-paths.ts"

// 현재 큐의 종료 알림이 아직 로그를 읽을 수 있다. 기록을 읽지 못한 경우에는 로그 폴더 전체를 남긴다.
function activeAutoLog(repo: string): string | null | undefined {
  try {
    const text = savedText(stateFile(repo, "auto-merge.json"))
    if (text === null) return null
    const state: unknown = JSON.parse(text)
    if (!isObject(state)) return undefined
    if (state.queue === null || state.queue === undefined) return null
    return isObject(state.queue) && typeof state.queue.log === "string" && state.queue.log ? livePath(resolve(state.queue.log)) : undefined
  } catch {
    return undefined
  }
}

// 기한이 지난 띄우기 기록 가운데 끝났거나 Orca 가 이미 잊은 dispatch 의 것을 고른다.
// 재개, 후속 보내기, 넘겨받기는 Orca 가 아는 dispatch 에만 쓰고, 리뷰와 다시 띄우기는 없으면 launch-history.jsonl 을 읽는다.
// 그래서 끝나지 않은 dispatch 와 워크트리가 남은 기록, 브랜치에 열린 PR 이 있는 기록만 남긴다.
// 브랜치 칸이 없는 옛 기록은 열린 PR 을 확인할 수 없지만 워크트리가 없고 기한이 지났으면 옮긴다(2026-11-27 실측: 이 둘이 한 달 넘게 쌓였다)
async function launchCandidates(ctx: StepContext, state: StepState, dir: string, cutoff: number): Promise<string[]> {
  const files = oldFiles(dir, /^[\w-][\w.-]*\.json$/, cutoff)
  if (!files.length) return []
  const { args, repo } = ctx
  try {
    const workers = await args.allWorkers()
    const unfinished = new Set(workers.filter((row) => !isFinished(row)).map((row) => row.dispatchId))
    const eligible = files.filter(({ name }) => !unfinished.has(name.slice(0, -5)))
    if (!eligible.length) return []
    const openHeads = lookupOf(repo).openHeads()
    if (!openHeads) return []
    const worktrees = new Set(state.listed.map(([worktree]) => realPath(worktree)))
    const openByBranch = new Map<string, boolean>()
    return eligible.flatMap(({ file, name }) => {
      const launch = readLaunch(repo, name.slice(0, -5))
      // 재개와 지시서 정리는 워크트리가 남아 있는 동안 띄우기 기록을 읽는다.
      if (!launch || worktrees.has(realPath(launch.worktree))) return []
      const branch = launch.branch
      if (!branch) return [file]
      if (!openByBranch.has(branch)) {
        openByBranch.set(branch, openHeads.size > 0 && prCandidates(repo, branch).some(([head]) => openHeads.has(head)))
      }
      return openByBranch.get(branch) ? [] : [file]
    })
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    return []
  }
}

// 대기 파일을 먼저 옮기면 죽은 소유자의 실행권 파일만 남아 나머지 표시를 영영 치우지 못한다.
function sweepFinishMarks(ctx: StepContext, state: StepState, now: number, cutoff: number, trash: (file: string, name: string) => void): void {
  const { repo, args, log } = ctx
  const groups = new Map<number, Array<{ file: string; folder: string; mtime: number; ino: number }>>()
  for (const folder of ["finish-started", "routing-retry", "finish-wait"] as const) {
    const pattern = folder === "routing-retry" ? /^[1-9]\d*\.json$/ : /^[1-9]\d*$/
    for (const { name, file, mtime } of oldFiles(handOverStatePath(repo, folder), pattern, cutoff)) {
      const n = Number.parseInt(name, 10)
      const stat = lstatSync(file, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.mtimeMs !== mtime || !Number.isSafeInteger(n)) continue
      const group = groups.get(n) ?? []
      group.push({ file, folder, mtime, ino: stat.ino })
      groups.set(n, group)
    }
  }
  if (!groups.size) return
  const branches = new Set(
    state.listed
      .map(([path, branch]) => branch || rebasingBranch(path))
      .filter((branch) => branch && branch !== args.base)
      .flatMap((branch) => prCandidates(repo, branch).map(([head]) => head)),
  )
  const prs = lookupOf(repo).details([...groups.keys()], branches.size > 0)
  for (const [n, files] of groups) {
    const pr = prs.get(n)
    if (!pr || !closedPr(pr.state) || (branches.size && (!pr.head || branches.has(pr.head)))) continue
    const name = String(n)
    try {
      let merged = -Infinity
      if (pr.state === "MERGED") {
        // 번호 묶음 조회에는 머지 시각이 없다. 한 시간 이상 지난 머지 확인 기록이 있으면 추가 조회를 아낀다.
        const confirmed = Date.parse(savedText(stateFile(repo, "merged-at", name)) ?? "")
        if (confirmed + FINISH_HOLD_MS <= now) merged = confirmed
        else {
          const detail = jsonResult<unknown>(github().pulls.viewJson(name, "state,mergedAt", { cwd: repo, cache: false }))
          if (!detail.ok || !isObject(detail.data) || detail.data.state !== "MERGED" || typeof detail.data.mergedAt !== "string") continue
          merged = Date.parse(detail.data.mergedAt)
          if (!Number.isFinite(merged)) continue
        }
      }
      const move = () => {
        if (routingPending(repo, n)) return
        if (pr.state === "MERGED" && Math.max(merged, routingStart(repo, n) ?? -Infinity) + FINISH_HOLD_MS > now) return
        const waiting = stateFile(repo, "finish-wait", name).read((file) => lstatSync(file, { throwIfNoEntry: false }))
        if (
          waiting
            ? !waiting.isFile() || finishRunning(repo, n)
            : pidFileAlive(join(pathOf("queue", repo), `finish-${name}.pid`)) || claimFile(repo, "finish", name).read((file) => !!lstatSync(file, { throwIfNoEntry: false }))
        )
          return
        for (const { file, mtime, ino } of files) {
          const stat = lstatSync(file, { throwIfNoEntry: false })
          if (!stat?.isFile() || stat.ino !== ino || stat.mtimeMs !== mtime) return
        }
        for (const { file, folder } of files) trash(file, folder)
      }
      if (args.apply) withRoutingRound(repo, n, move)
      else move()
    } catch (error) {
      log(`PR ${n} 마무리 표시 유지: ${(error as Error).message}`)
    }
  }
}

function directory(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

// 옮길 것을 알리거나(미리 보기) 휴지통으로 옮긴다. label 은 로그의 대상 이름(주격), object 는 목적격, folder 는 휴지통 안의 폴더다.
// 줄 꼴은 짧은 출력 규칙(output.ts 의 sweepLine)과 맞춘다. 옮기지 못하고 남은 후보를 돌려준다
function trashRetained(ctx: StepContext, candidates: RetentionCandidate[], label: string, object: string, folder: string, days: number): RetentionCandidate[] {
  const { args, log } = ctx
  const failed: RetentionCandidate[] = []
  for (const candidate of candidates) {
    const why = reasonText(candidate, days)
    if (!args.apply) {
      log(`${object} 휴지통으로 옮길 것 ${candidate.path}: ${why}`)
      continue
    }
    try {
      log(`${label} 옮김 ${candidate.path} -> ${moveRetained(candidate, args.trash, folder)}: ${why}`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`${object} 남긴다 ${candidate.path}: ${(e as Error).message}`)
        failed.push(candidate)
      }
    }
  }
  return failed
}

// 옛 handoff/ 를 from-workers/ 나 휴지통으로 옮긴다(lib/cleanup/legacy-handoff.ts). 정리할 것은 from-workers 와 같은 규칙으로 고르고,
// PR 상태를 읽지 못하면 모두 새 자리로 옮긴다
function sweepLegacyHandoff(ctx: StepContext, state: StepState, now: number, handoffDays: number): void {
  const { repo, args, log } = ctx
  const lookup = lookupOf(repo)
  const worktrees = new Set(state.listed.map(([worktree]) => basename(worktree)))
  migrateLegacyHandoff(repo, {
    apply: args.apply,
    trash: args.trash,
    log,
    judge: (dir) => {
      try {
        return handoffCandidates(dir, { now, days: handoffDays, worktrees, prStates: (numbers) => lookup.states(numbers) })
      } catch (e) {
        if (!(e instanceof LookupError)) throw e
        log(`옛 handoff 는 휴지통 판정 없이 새 자리로 옮긴다: ${e.message}`)
        return null
      }
    },
    why: (candidate) => reasonText(candidate, handoffDays),
  })
}

// from-workers 의 끝난 산출물. 판정은 lib/cleanup/folder-retention.ts 가 소유한다
async function sweepHandoff(ctx: StepContext, state: StepState, now: number, handoffDays: number): Promise<void> {
  const { repo, args, log } = ctx
  const dir = pathOf("from-workers", repo)
  // from-workers 가 없으면 GitHub 를 부르지 않는다
  if (!directory(dir)) return
  const lookup = lookupOf(repo)
  const worktrees = new Set(state.listed.map(([worktree]) => basename(worktree)))
  // 옮기지 않은 지식 파일이 있으면 from-workers/knowledge 를 남긴다(docs/features/knowledge/knowledge-harvest/design.md 「지식 파일 거두기」)
  const { keep, warning } = harvestKeep(orchDir(repo))
  if (warning) log(warning)
  try {
    const candidates = handoffCandidates(dir, { now, days: handoffDays, worktrees, prStates: (numbers) => lookup.states(numbers), keep })
    const live = candidates.length ? await (args.allLiveSpecs ?? allLiveSpecPaths)() : null
    const ended = new Set(candidates.flatMap(prsOf))
    const owned = await livePrs(repo, state.listed, ended, args.worktreeWorkers, ctx.terminals)
    const free = candidates.filter((candidate) => {
      const why = liveSpecHold(candidate, live) || livePrHold(candidate, owned)
      if (why) log(`from-workers 산출물을 남긴다 ${candidate.path}: ${why}`)
      return !why
    })
    trashRetained(ctx, free, "from-workers 산출물", "from-workers 산출물을", "from-workers", handoffDays)
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    log(`from-workers 산출물은 남긴다: ${e.message}`)
  }
}

// 보드 파일의 항목 id 와 상태(lib/cleanup/folder-retention.ts 의 itemStatuses). 정상 보드의 빈 목록은 빈 Map, 파일이 없거나 읽지 못하면 null 이다
function boardStatuses(repo: string): { statuses: Map<unknown, unknown> | null; error: string | null } {
  try {
    const board: unknown = JSON.parse(readFileSync(boardPath(repo), "utf8"))
    const items = isObject(board) && Array.isArray(board.items) ? board.items : null
    if (!items) return { statuses: null, error: "items 목록이 없다" }
    return { statuses: itemStatuses(items), error: null }
  } catch (e) {
    return { statuses: null, error: (e as Error).message }
  }
}

// 보드에서 지웠거나 끝난 항목인지. 다른 항목에 합친 항목은 합친 항목이 끝나야 끝난다
const itemOver =
  (statuses: ReadonlyMap<unknown, unknown>) =>
  (item: string): boolean =>
    !statuses.has(nfc(item)) || statuses.get(nfc(item)) === "done"

function protectedDataNames(ctx: StepContext, dir: string, now: number, config: ReturnType<typeof loadConfig>): ReadonlySet<string> | null {
  const { repo, log } = ctx
  const { statuses, error } = boardStatuses(repo)
  if (!statuses) {
    log(`data 폴더는 남긴다: 보드를 읽지 못했다 (${error})`)
    return null
  }
  let entries
  try {
    entries = readApprovals(repo).entries
  } catch (e) {
    log(`data 폴더는 남긴다: 승인 파일을 읽지 못했다 (${(e as Error).message})`)
    return null
  }
  let folderDays
  try {
    folderDays = readKeys(config, "cleanup", ["folder_days"]).folder_days
  } catch (e) {
    log(`data 폴더는 남긴다: 승인 카드 보존 기간을 읽지 못했다 (${(e as Error).message})`)
    return null
  }
  const names = heldDataFolderNames(dir, entries, { now, graceMs: PREVIEW_GRACE_MS, folderDays })
  // 공개 지식의 처리 기록과 남긴 본문은 기한으로 지우지 않는다. 지우면 다시 온 후보의 앞 결과를 모른다
  names.add(basename(publicDataDir(repo)))
  for (const [id, status] of statuses) {
    if (typeof id !== "string") continue
    if (status === "doing" || status === "wait" || status === "decide") names.add(id)
  }
  return names
}

function sweepData(ctx: StepContext, now: number, handoffDays: number, config: ReturnType<typeof loadConfig>): void {
  const dir = join(orchDir(ctx.repo), "data")
  if (!directory(dir)) return
  const protectedNames = protectedDataNames(ctx, dir, now, config)
  trashRetained(ctx, dataCandidates(dir, { now, days: handoffDays, protectedNames }), "data 자료", "data 자료를", "data", handoffDays)
}

// previews/ 의 끝난 미리보기와 누른 뒤 기한이 지난 승인 카드(lib/cleanup/folder-retention.ts 의 previewCandidates).
// 승인 파일을 읽지 못하면 남긴다. 보드 파일을 읽지 못하면 미리보기를 모두 남기고, 보드 파일이 없으면 지킬 항목이 없다고 본다.
// --apply 면 폴더를 옮긴 뒤 만료 카드를 닫고(lib/cleanup/folder-retention.ts 의 expireApprovals) 카드마다 APPROVAL-EXPIRED 줄을 낸다. 미리 보기는 줄만 낸다
function sweepPreviews(ctx: StepContext, now: number, folderDays: number): void {
  const { repo, args, log } = ctx
  const dir = pathOf("previews", repo)
  let entries
  try {
    entries = readApprovals(repo).entries
  } catch (e) {
    log(`미리보기는 남긴다: 승인 파일을 읽지 못했다 (${(e as Error).message})`)
    return
  }
  const board = boardStatuses(repo)
  const statuses = board.error !== null && !existsSync(boardPath(repo)) ? new Map<unknown, unknown>() : board.statuses
  // previews 폴더 자체가 링크여도 본다. 옮길 후보는 그 안의 진짜 폴더와 파일뿐이다
  let keep: Set<string>
  try {
    keep = keepNames(dir)
  } catch (e) {
    log(`미리보기는 남긴다: .keep 을 읽지 못했다 (${(e as Error).message})`)
    return
  }
  const found = previewCandidates(dir, entries, statuses, keep, { now, graceMs: PREVIEW_GRACE_MS, folderDays, sharedApprovals: approvalsShared(repo) })
  if (!statuses && directory(realPath(dir))) log(`미리보기는 남긴다: 보드를 읽지 못했다 (${board.error})`)
  for (const { path, id, status } of found.live) log(`미리보기를 남긴다 ${path}: 보드 항목 ${id} 가 아직 끝나지 않았다(${String(status ?? "상태 없음")})`)
  const failed = new Set(trashRetained(ctx, found.candidates, "미리보기", "미리보기를", "previews", folderDays).map(({ rel }) => rel))
  expireApprovals(repo, found.expired, failed, folderDays, args.apply, log)
}

// 질문 전달 기록(상태 폴더의 relay/. 자리는 lib/state-layout.ts 가 정한다). 그 기능이 끝난 뒤 state_days 가 지난 기록만 옮긴다(lib/distribution/relay-records.ts 의 relayCleanupCandidates).
// 원격 쪽은 보드 항목이 없거나 끝났거나 가져오기로 넘긴 기능, 맥 쪽은 넘김 장부의 그 인계 줄이 끝난 기능이다. 보드나 기록을 읽지 못하면 옮기지 않는다
function relayCandidates(repo: string, cutoff: number): string[] {
  try {
    const statuses = itemStatuses(readBoard(boardPath(repo)))
    const received = readRecords(repo).filter((r) => r.role === "receive")
    const ledger = readLedger()
    // 장부를 잃었거나 읽지 못하면 빈 장부로 온다. 그때 줄이 없는 것은 끝났다는 뜻이 아니다
    const synced = ledgerSynced(repo, ledger)
    const open = new Set(openRows(ledger).map((row) => row.handoff))
    return relayCleanupCandidates(repo, cutoff, {
      itemDone: itemOver(statuses),
      pulled: (handoff) => received.some((r) => r.id === handoff && r.pullDoneAt !== undefined),
      handoffEnded: (handoff) => synced && !open.has(handoff),
    })
  } catch {
    return []
  }
}

// 검증 사건이 있는 독립 검증 기록을 남기는 일수. 상태 파일의 기본 기한(state_days)보다 길게 두어 머지한 뒤에도 근거를 찾을 수 있게 한다
const VERIFICATION_DAYS = 30

// 독립 검증 기록(lib/verification/store.ts). 파일에 든 PR 이 모두 MERGED 로 확인되고 기한이 지난 것만 옮긴다.
// 머지 큐는 검증을 맡기지 않은 PR 에도 merge 사건을 적는다. merge 사건만 있는 기록은 cutoff(state_days)를, 검증 사건이 하나라도 있으면 VERIFICATION_DAYS 를 따른다.
// 머지 없이 닫은 PR 은 다시 열 수 있고, PR 에 연결하지 못한 사건은 다음 PR 의 검증이라 남긴다. 읽지 못한 기록과 조회하지 못한 PR 도 남긴다.
// PR 상태는 묶음으로만 묻는다. 묶음이 실패하면 남기고 다음 정리가 다시 묻는다
function sweepVerifications(ctx: StepContext, { now, cutoff }: { now: number; cutoff: number }, trash: (file: string) => void): void {
  const { repo, args, log } = ctx
  const verificationCutoff = now - VERIFICATION_DAYS * RETENTION_DAY_MS
  const records = oldFiles(handOverStatePath(repo, "verifications"), /^[0-9a-f]{32}\.json$/, Math.max(cutoff, verificationCutoff)).flatMap(({ file, mtime }) => {
    try {
      const data: unknown = JSON.parse(readFileSync(file, "utf8"))
      const branch = isObject(data) && typeof data.branch === "string" ? data.branch : ""
      const read = readVerification(repo, branch)
      if (String(verificationFile(repo, branch)) !== file || !read.ok || !read.events?.length || hasUnlinked(read.events)) return []
      if (mtime >= (read.events.every((event) => event.type === "merge") ? cutoff : verificationCutoff)) return []
      return [{ file, branch, events: read.events, prs: [...new Set(read.events.flatMap((event) => event.pr ?? []))] }]
    } catch {
      return []
    }
  })
  if (records.length === 0) return
  const states = lookupOf(repo).batchStates(records.flatMap(({ prs }) => prs))
  for (const { file, branch, events, prs } of records) {
    if (!prs.every((pr) => states.get(pr) === "MERGED")) continue
    if (!args.apply) {
      trash(file)
      continue
    }
    try {
      // 고른 뒤 옮기기 전에 붙은 등록을 함께 옮기지 않게 잠금 안에서 다시 대조한다
      withVerificationLock(repo, branch, (record) => {
        if (sameEvents(record.events, events)) trash(file)
      })
    } catch (e) {
      log(`독립 검증 기록을 남긴다 ${file}: ${(e as Error).message}`)
    }
  }
}

async function sweepRetention(ctx: StepContext, state: StepState): Promise<void> {
  const { repo, args, log } = ctx
  // 일수의 값 꼴(0 이상)과 기본값은 키 정의 표(core/config-keys.ts 의 CLEANUP)가 정한다. 지금처럼 쓰기 직전에 키마다 읽어,
  // 뒤에 읽는 키(handoff_days, folder_days)가 틀려도 앞 단계는 돈다
  const config = loadConfig(repo)
  const { queue_days: queueDays, state_days: stateDays, gh_log_days: ghDays } = readKeys(config, "cleanup", ["queue_days", "state_days", "gh_log_days"])
  const now = Date.now()
  const host = { now: () => now, openedBy: lsofOpenedBy, prStates: (numbers: number[]) => lookupOf(repo).states(numbers) }
  const trash = (file: string, subdir: string) => trashRetainedFile(file, subdir, args.trash, args.apply, log)
  // 후보 경로는 고를 때의 자리다. 그사이 상태가 옮겨졌으면 그 자리에 파일이 없어 남고, 다음 정리가 새 자리에서 다시 고른다
  const trashState = (file: string, name: string) => writeState(repo, () => trash(file, trashFolder(name)))
  const at = (name: StateName, ...rest: string[]) => handOverStatePath(repo, name, ...rest)

  for (const file of queueLogCandidates({ dir: pathOf("queue", repo), host, days: queueDays })) trash(file, "queue")
  const handoffDays = readKeys(config, "cleanup", ["handoff_days"]).handoff_days
  sweepLegacyHandoff(ctx, state, now, handoffDays)
  await sweepHandoff(ctx, state, now, handoffDays)
  if (args.apply) pruneMoves(repo)
  sweepData(ctx, now, handoffDays, config)
  sweepPreviews(ctx, now, readKeys(config, "cleanup", ["folder_days"]).folder_days)
  if (!readState(repo, (section) => section.exists)) return
  const cutoff = now - stateDays * RETENTION_DAY_MS
  const active = activeAutoLog(repo)
  if (active !== undefined) {
    for (const file of queueLogCandidates({ dir: at("auto-merge"), host, days: stateDays, kind: "auto-merge" })) {
      if (resolve(file) !== active) trashState(file, "auto-merge")
    }
  }
  // 봇 PR 단계(loop/steps/bot-prs.ts)의 큐 로그. 그 PR 이 열려 있으면 보류 알림이 읽을 수 있어 닫힌 PR 의 로그만 옮긴다
  for (const file of queueLogCandidates({ dir: at("bot-prs"), host, days: stateDays, kind: "auto-merge" })) trashState(file, "bot-prs")
  for (const file of await launchCandidates(ctx, state, at("launched-workers"), cutoff)) trashState(file, "launched-workers")
  sweepFinishMarks(ctx, state, now, cutoff, trashState)
  for (const file of relayCandidates(repo, cutoff)) trashState(file, "relay")
  // 아침 안내 훅이 세션마다 남긴 입력 안내 표시(hooks/night-log-morning.ts). state_days 가 지난 것만 옮긴다
  for (const { file } of oldFiles(at("night-log-hook"), /^[A-Za-z0-9._-]+$/, cutoff)) trashState(file, "night-log-hook")
  for (const { file } of oldFiles(at("board-tidy-hook"), /^[A-Za-z0-9._-]+$/, cutoff)) trashState(file, "board-tidy-hook")
  // 머지 확인 시각(lib/queue/finish-marks.ts 의 markMergedAt). 세션 마무리는 오늘 파일만 본다. state_days 가 지난 것만 옮긴다
  for (const { file } of oldFiles(at("merged-at"), /^[1-9]\d*$/, cutoff)) trashState(file, "merged-at")
  sweepVerifications(ctx, { now, cutoff }, (file) => trashState(file, "verifications"))
  const { statuses } = boardStatuses(repo)
  await sweepFinishedState(ctx, { now, cutoff, itemDone: statuses && itemOver(statuses) })
  if (directory(at("gh"))) {
    for (const { file, name } of oldFiles(at("gh", "logs"), /^\d{4}-\d\d-\d\d\.jsonl$/, now - ghDays * RETENTION_DAY_MS)) {
      if (name !== `${new Date(now).toISOString().slice(0, 10)}.jsonl`) trashState(file, "gh/logs")
    }
  }
}

export async function cleanupState(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { repo, args, log } = ctx
  await sweepRetention(ctx, state)
  migrateLegacyNotices(repo, args.trash, args.apply, log)
  pruneMerged(repo, new Set(lines(git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/").out)))
  return {}
}
