// 멈춘 PR 알림: 열린 내 PR 가운데 한 시간 넘게 아무도 움직이지 않은 것을 이유별로 묶어 주 Run 에 STUCK-PRS 하나로 알린다.
//     알리기만 한다. PR 을 Ready 로 바꾸거나, 검증을 띄우거나, 머지하지 않는다.
//     이유의 순서는 core/stuck-prs.schema.ts 가, 판정, 알림 글, 되풀이 억제는 core/stuck-prs.ts 가 소유하고 이 단계는 값을 모아 넘긴다.
//     GitHub 를 부르지 않는다. 이번 틱이 이미 읽은 PR 목록, CI 판정, 스레드 수, 충돌과 이 컴퓨터의 기록(검증, 보드, 머지 큐, 클라우드)만 쓴다.
//     - 충돌은 충돌 처리(conflicts.ts)의 결과다. 그 단계가 실패했거나 기준 브랜치가 다르거나 그 사이 HEAD 가 바뀐 PR 은 모르는 것으로 본다
//     - 큐에 든 PR 은 도는 머지 큐의 차례 기록과 자동 머지가 건 큐, 넘긴 PR, 살아 있는 프로세스가 머지 큐 실행권을 쥔 PR 이다.
//         앞 큐를 기다리는 큐는 차례 기록이 없고 실행권만 있다. 큐가 도는데 어느 PR 을 맡았는지 모르면 모르는 것으로 본다
//     - 클라우드 세션에 고치라고 보낸 시각도 마지막 움직임이다. 그때부터 다시 한 시간을 센다(메인 결정 2026-12-25).
//         갔는지 모르는 것도 세고, 보내지 못한 것은 세지 않는다. 세면 아무도 고치지 않는 PR 의 알림이 늦어진다.
//         뒤 지시를 보내지 못했으면 그 앞에 보낸 시각(order 의 priorSentAt)을 센다
//     - PR 을 잡고 있는 쪽은 아래와 같다. 잡은 쪽이 없고 읽지 못한 것이 있으면 모르는 것으로 본다
//         그 PR 이 걸린 보드 항목이 wait 이나 decide 다. 그 PR 을 제외한 항목(orch board ignore)은 세지 않는다. 되돌린 PR(auto-undone)은 제외한 PR 이 아니다
//         클라우드 세션이 아직 고치는 중이다. PR 을 열고 첫 CI 결과까지 알린 세션은 세지 않는다. 그 기록은 머지될 때까지 남아, 세면 클라우드 PR 을 하나도 알리지 못한다
//         워크트리가 한 시간 안에 바뀌었다. 맡은 Run 밖에서 일하는 중일 수 있다
//         살아 있는 worker 가 일하는 중이다. 판정은 움직임 확인과 같은 judgeWorker 다. 질문의 답을 기다리거나 일시 중지했거나 --hold 로 대기시킨 worker 도 든다
//     기록은 state/stuck-prs.json 이고 전송에 성공한 뒤에만 알린 것으로 적는다. 실패하면 다음 틱이 다시 보낸다.
//     상대 맥이 맡은 PR 은 보지 않는다. 주 Run 이 없거나 열린 PR 을 읽지 못한 틱은 아무것도 하지 않는다.

import { existsSync } from "node:fs"
import { basename } from "node:path"
import { isObject, objectOr } from "../../core/json.ts"
import { readStuckRecord, stuckRecordText } from "../../core/stuck-prs.schema.ts"
import { ciRunning, judgeStuck, lastMove, planNotice, STUCK_MIN, STUCK_MS } from "../../core/stuck-prs.ts"
import type { StuckFacts } from "../../core/stuck-prs.ts"
import { verificationState } from "../../core/verification.ts"
import { judgeWorker, lastCommitMs, latestMtime, screenMarks, workerHold } from "../../lib/advance/movement.ts"
import { findBoardItems, readBoard } from "../../lib/board/board.ts"
import { boardPath } from "../../lib/board/board-file.ts"
import { peekFollowState } from "../../lib/board/board-follow-state.ts"
import { ignoredPrs } from "../../lib/board/board-unmatched.ts"
import { unfinishedClouds } from "../../lib/cloud/records.ts"
import type { CloudRecord } from "../../lib/cloud/records.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { jsonOf, saveText } from "../../lib/fs.ts"
import { peek } from "../../lib/owner-lock.ts"
import { claimFile, holderLiveness } from "../../lib/queue/pr-claim.ts"
import { repoQueues } from "../../lib/queue/queue-process.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { readVerification } from "../../lib/verification/store.ts"
import { pauseReason } from "../../lib/worker/pause.ts"
import { LIVE_DISPATCH, worktreePaths } from "../../lib/worker/workers.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { ownedPrs } from "../pr-ownership.ts"
import { reporter } from "./errors.ts"
import { processes, queueTurns } from "./queue-turns.ts"
import { log, oneLine, ownerOf, rowsOf } from "./shared.ts"
import type { OwnPr } from "./shared.ts"

// 읽지 못한 값은 null 이다. 이유는 로그에 남긴다
function known<T>(what: string, read: () => T): T | null {
  try {
    return read()
  } catch (error) {
    log(`orch-loop: 멈춘 PR 확인에서 ${what} 읽지 못했다: ${oneLine(error)}`)
    return null
  }
}

// 처음 쓸 때 한 번만 읽는다
function once<T>(read: () => T): () => T {
  let got: { value: T } | undefined
  return () => {
    got ??= { value: read() }
    return got.value
  }
}

// 머지 큐가 맡은 PR. 도는 큐가 어느 PR 을 맡았는지 모르면 null 이다
function queuedPrs(repo: string): Set<number> | null {
  const list = processes()
  if (!list) return null
  const turns = queueTurns(repo, list)
  const queued = new Set(turns.flatMap((turn) => (turn.pr === null ? turn.prs : [...turn.prs, turn.pr])))
  let read = turns.length > 0
  const running = (record: Record<string, unknown>) => list.some((one) => one.pid === record.pid && one.command.includes("merge-with-finish."))
  const record = objectOr(jsonOf(stateFile(repo, "auto-merge.json")))
  const queue = objectOr(record.queue)
  // 차례 기록이 있으면 그 큐가 이미 뺀 PR 을 다시 넣지 않는다
  if (!read && running(queue) && Array.isArray(queue.prs)) {
    read = true
    for (const pr of queue.prs) queued.add(Number(pr))
  }
  for (const join of Array.isArray(record.joins) ? record.joins.filter(isObject) : []) if (running(join)) queued.add(Number(join.pr))
  return !read && repoQueues(list, repo).length > 0 ? null : queued
}

// 머지 큐 실행권을 살아 있는 프로세스가 쥐었는가. 확인하지 못했으면 null 이다
function queueClaimed(repo: string, pr: number): boolean | null {
  const seen = claimFile(repo, "queue", pr).read((file) => peek(file))
  const holder = seen === null ? "dead" : holderLiveness(seen.owner)
  return typeof holder === "string" ? holder === "live" : null
}

function conflictOf(state: StepState, pr: OwnPr): boolean | null {
  const { found } = state
  const same = (one: { number: number; headRefOid: string }) => one.number === pr.number && one.headRefOid === pr.head
  if (!found) return null
  if (found.found.some((one) => same(one.pr))) return true
  return found.clean.some(same) ? false : null
}

function ciOf(state: StepState, pr: OwnPr): StuckFacts["ci"] {
  const entry = state.ci?.[String(pr.number)]
  if (!entry || entry.head !== pr.head || state.ciStale.has(pr.number)) return null
  if (entry.state !== "pending") return entry.state
  return ciRunning(pr.rollup, pr.head) ? "running" : "waiting"
}

// 참이 하나라도 있으면 뒤를 보지 않는다. 참이 없고 모르는 것이 있으면 null 이다
function anyHeld(checks: (() => boolean | null)[]): boolean | null {
  let unknown = false
  for (const check of checks) {
    const got = check()
    if (got) return true
    if (got === null) unknown = true
  }
  return unknown ? null : false
}

function workerBusy(ctx: StepContext, state: StepState, pr: OwnPr, screens: () => ReturnType<typeof screenMarks>, now: number): boolean | null {
  const { lookup } = ctx
  lookup.paths ??= worktreePaths(ctx.repo)
  // 목록이 통째로 비었으면 git 이 실패한 것일 수 있다
  if (lookup.paths.size === 0) return null
  const path = lookup.paths.get(pr.branch)
  if (!path) return false
  const mtime = latestMtime(path)
  const commit = lastCommitMs(path)
  if (Math.max(mtime ?? 0, commit ?? 0) > now - STUCK_MS) return true
  const owner = ownerOf(path, lookup)
  const broken = lookup.runs.some(({ run }) => {
    const rows = rowsOf(run ?? "", lookup)
    return rows.ok && rows.shapeOk === false
  })
  if (!owner.ok || broken) return null
  const row = owner.found?.row
  if (!row || !LIVE_DISPATCH.has(String(row.dispatchStatus))) return false
  const dispatch = String(row.dispatchId)
  const run = owner.found?.run ?? ""
  const asked = state.waiting.get(run)
  if (!asked) return null
  const waits = asked.dispatches.has(dispatch) || asked.terminals.has(String(row.agentTerminalHandle ?? ""))
  const waiting = waits ? "질문의 답을 기다린다" : (pauseReason(dispatch) ?? workerHold(dispatch))
  const verdict = judgeWorker({ run, row, now, settings: { idleMin: STUCK_MIN, exited: true }, mtime, commit, screen: screens()[dispatch], waiting })
  if (verdict.reason !== null) return false
  return verdict.waiting === null && verdict.movedAt === null ? null : true
}

// 이 작업의 세션에 지금 PR 을 고치라고 보낸 시각(ms). PR 번호가 바뀌면 problems 는 지워지지만 order 는 남아, 지금 PR 을 찾기 전에 보낸 order 는 뺀다
function orderedAt(row: CloudRecord): number[] {
  const sentAt = (sent: { at: number; outcome: string } | undefined) => (sent && sent.outcome !== "failed" ? [sent.at] : [])
  const orders = [...sentAt(row.order), row.order?.priorSentAt ?? []].flat().filter((at) => at >= (row.prAt ?? 0))
  return [...orders, ...Object.values(row.problems ?? {}).flatMap(sentAt)]
}

function factsOf(ctx: StepContext, state: StepState, mine: readonly OwnPr[]): StuckFacts[] {
  const { repo } = ctx
  const now = Date.now()
  const board = boardPath(repo)
  const boardItems = once(() => known("보드를", () => (existsSync(board) ? readBoard(board) : [])))
  const links = once(() => known("보드의 연결 기록을", () => peekFollowState(repo).prs))
  const clouds = once(() => known("클라우드 작업 기록을", () => unfinishedClouds(repo)))
  const queued = once(() => known("머지 큐를", () => queuedPrs(repo)))
  const screens = once(() => screenMarks(repo))

  const boardHolds = (pr: OwnPr): boolean | null => {
    const items = boardItems()
    if (items === null) return null
    const holding = items.filter((item) => item.status === "wait" || item.status === "decide")
    if (holding.length === 0) return false
    const path = ctx.lookup.paths?.get(pr.branch)
    const ids = findBoardItems(board, String(pr.number), pr.branch, path ? basename(path) : null, repo)?.ids ?? []
    const linked = holding.filter((item) => ids.includes(String(item.id)))
    if (linked.length === 0) return false
    const records = links()
    if (records === null) return null
    return linked.some((item) => !ignoredPrs(repo, item, records).has(String(pr.number)))
  }
  const cloudsOf = (pr: OwnPr): CloudRecord[] | null => clouds()?.filter((row) => (row.pr === null ? [row.branch, row.specBranch].includes(pr.branch) : row.pr === pr.number)) ?? null
  const cloudWorks = (pr: OwnPr): boolean | null => cloudsOf(pr)?.some((row) => row.state !== "pr-open" || !row.notified.ci) ?? null

  return mine.map((pr) => {
    const read = readVerification(repo, pr.branch)
    const events = read.ok ? (read.events ?? []).filter((event) => event.pr === pr.number) : []
    const { status, round, commit } = verificationState(events, pr.number)
    const last = events.findLast((event) => event.type === "result" && event.round === round)
    // 클라우드 기록을 읽지 못했으면 보낸 시각을 모른다. held 가 모르는 것으로 보아 알리지 않는다
    const times = [...events.map((event) => event.at), ...(cloudsOf(pr) ?? []).flatMap(orderedAt)]
    return {
      number: pr.number,
      head: pr.head,
      draft: pr.draft,
      movedAt: lastMove(pr.updatedAt, pr.rollup, pr.head, times),
      ci: ciOf(state, pr),
      conflict: conflictOf(state, pr),
      threads: state.threads.get(pr.number) ?? null,
      verification: read.ok ? { status, failedCommit: last?.type === "result" ? last.commit : null, passedCommit: commit } : null,
      queued: () => anyHeld([() => queued()?.has(pr.number) ?? null, () => known("머지 큐 실행권을", () => queueClaimed(repo, pr.number))]),
      held: () => anyHeld([() => boardHolds(pr), () => cloudWorks(pr), () => known("worker 를", () => workerBusy(ctx, state, pr, screens, now))]),
    }
  })
}

export async function notifyStuckPrs(ctx: StepContext, state: StepState): Promise<StepResult> {
  const { report, errors } = reporter(ctx)
  const { prs } = state
  const { repo, primary } = ctx
  if (!prs.ok || !primary) return { errors }
  try {
    const { owned, unread, errors: failed } = ownedPrs(prs.mine, ctx.skipPeerPr)
    const file = stateFile(repo, "stuck-prs.json")
    const previous = readStuckRecord(jsonOf(file))
    // 앞 단계가 오래 걸렸어도 목록을 읽은 시각으로 센다. 그 사이의 새 커밋을 모르기 때문이다
    const judged = factsOf(ctx, state, owned).map((facts) => judgeStuck(facts, prs.at ?? Date.now(), previous.prs[facts.number]))
    const verdicts = [...judged, ...unread.map(({ number }) => ({ kind: "unknown" as const, number }))]
    const { kept, send } = planNotice(previous, verdicts, Date.now())
    let record = kept
    if (send) {
      log(`STUCK-PRS ${oneLine(send.text)}`)
      try {
        sendNotice("STUCK-PRS", null, send.text, primary, repo)
        record = send.sent
      } catch (error) {
        log(`orch-loop: Orca 알림을 보내지 못했다: ${oneLine(error)}`)
      }
    }
    // 멈춘 PR 이 없던 저장소에는 파일을 만들지 않는다
    if (stuckRecordText(record) !== stuckRecordText(previous)) saveText(file, stuckRecordText(record))
    // 새 오류 칸을 매 틱 더하지 않고, 실패했거나 앞 틱의 실패를 풀 때만 쓴다
    if (failed.length || Object.hasOwn(ctx.previous, `stuck-prs@${primary}`)) report("stuck-prs", failed.length ? failed.join("; ") : null)
  } catch (error) {
    report("stuck-prs", oneLine(error))
  }
  return { errors }
}
