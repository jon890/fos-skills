// 머지 전 조건 확인, 머지와 원격 브랜치 정리.

import { reviewTrust } from "../../lib/pr/fallback-review.ts"
import { onSend } from "../../lib/pr/guarded-port.ts"
import { localPreflight, queueWrite, guardedGit, preflight, protectedRuntime } from "../../lib/pr/guarded-write.ts"
import { WriteHeld } from "../../lib/queue/protection.ts"
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { ConfigError } from "../../lib/config.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { clearHookUpdateLimit } from "../../lib/queue/hook-update-limit.ts"
import { clearUnreadHolds } from "../../lib/queue/unread-hold.ts"
import { apiTarget, GhRateLimit, isOwnPr, ownAuthors, withGhRateLimitErrors } from "../../lib/github/gh.ts"
import { github } from "../../lib/github/port.ts"
import { lateCommits, lateText } from "../../lib/cloud/late-commits.ts"
import { reviewCapAckLine } from "../../lib/review/review-bot.ts"
import { clearVerificationHold } from "../../lib/verification/holds.ts"
import { withVerificationLock } from "../../lib/verification/store.ts"
import { lastMerge, sameEvents, VERIFICATION_COMMANDS } from "../../core/verification.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { carriedCommit, carriedNote, onlyNeedsBase } from "../../core/merge-readiness.ts"
import type { Reason } from "../../core/merge-readiness.ts"
import { verificationCarryOverOf } from "../../core/queue-settings.ts"
import { loadConfig } from "../../lib/config.ts"
import type { ConditionKind } from "../../lib/pr/merge-readiness.ts"
import { oneLine, short } from "../../lib/output.ts"
import { makeParent, pathOf } from "../../lib/paths.ts"
import { NO_LIMIT_MS, RunDeadline, runInherit, stopping, withRunDeadline } from "../../lib/proc.ts"
import { shQuote } from "../../lib/py.ts"
import { TURN_PHASES } from "../../lib/queue/queue-turn.ts"
import { sortedCheckNames } from "./checks.ts"
import type { Judged } from "./checks.ts"
import { askReadiness, baseChanged, gateReasons, holdWith, loadPr, refuseMergeHold } from "./gate.ts"
import { LIMIT_WAITS, LimitStop, LimitWaits } from "./limit.ts"
import type { GateReason, GhPr, Pr, StepContext } from "./model.ts"
import { CheckStop, HeadChanged, NotReady, REJUDGE_LIMIT, Stop } from "./model.ts"
import type { StepState } from "./model.ts"
import { longLivedReason } from "../../cleanup/steps/prs.ts"
import { retryRefLock } from "../../lib/pr/pr-files.ts"
import { ownsQueueLock } from "../../lib/queue/queue-lock.ts"
import { blockUntilMoved, docsOnly, fetchOrigin, overlapFiles, overlapsDeferred, prFiles } from "./overlap.ts"
import { dropPending, notePending, rebasePending } from "./pending.ts"
import { eventContext, field, gatePr, prEnv, prInput, turn } from "./pr.ts"
import type { GatePr } from "./pr.ts"
import { checkReadHead, noteHandedUnread, refuseUnread, Unconfirmed, unreadCommits } from "./read-head.ts"
import { restBasedOn } from "./rest.ts"
import type { Seen } from "./rest.ts"
import { DEFAULT_MAX_WAIT, waitReview } from "./review.ts"
import { chomp, failed, git, log, nap, out, refuseWhenStopping, stop } from "./runtime.ts"
import { bringUpToDate, mergeForHook, remoteBase, riskyReason } from "./update.ts"
import { verifyMerged } from "./verify.ts"

export async function processPr(stepContext: StepContext, state: StepState, item: string): Promise<void> {
  const colon = item.indexOf(":")
  const n = colon >= 0 ? item.slice(0, colon) : item
  // `PR:명령` 은 이벤트가 아니라 before-merge 다음에 따로 돈다.
  // 콜론 뒤가 비면 일회성 명령은 돌리지 않는다. 콜론이 없으면 null 이다
  const prCommand = colon >= 0 ? item.slice(colon + 1) : null
  state.retryHeld.delete(n)
  const done = await judgeThroughLimits(stepContext, state, n, prCommand)
  if (!done) return
  recordMerged(state, done.kind, done.declined)
  try {
    await cleanMerged(stepContext, state)
  } catch (error) {
    if (!(error instanceof WriteHeld)) throw error
    out(`경고: ${n} 머지 뒤 정리 보류 · ${error.message}`)
  }
}

// 머지를 확인한 PR(state.pr)을 머지한 것으로 적는다. 큐 끝의 뒤처리와 정리가 읽을 값, 머지 기록, 풀린 보류를 함께 다룬다
export function recordMerged(state: StepState, kind: Merged["kind"], declined: string[]): void {
  log(`${state.p.n} MERGED`)
  noteMerged(state, state.p.n, state.p.base, kind)
  recordNotes(state, declined)
}

// 큐 끝의 after-queue 와 정리가 다룰 PR 로 적는다
export function noteMerged(state: StepState, n: string, base: string, kind: Merged["kind"]): void {
  state.merged.push([n, kind])
  state.mergedBases.set(n, base)
  state.sweepBases.add(base)
  notePending(state, n, base, kind, "merged")
}

// 머지한 PR(state.pr)을 확인하고 넘긴 이유를 머지 기록에 남기고, 머지해서 풀린 보류 기록을 지운다
export function recordNotes(state: StepState, declined: string[]): void {
  recordDeclined(state, declined)
  recordReviewCapAck(state)
  recordLocalAck(state)
  recordCarried(state)
  clearHolds(state)
}

// 머지한 PR(state.pr)에 남은 보류 기록을 지운다
export function clearHolds(state: StepState): void {
  const n = state.p.n
  try {
    clearHookUpdateLimit(state.repoDir, Number(n))
  } catch (e) {
    out(`경고: ${n} 합치기 요청 한도 기록을 지우지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
  try {
    clearUnreadHolds(state.repoDir, [Number(n)])
  } catch (e) {
    out(`경고: ${n} 읽지 않은 커밋의 보류 기록을 지우지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
  try {
    clearVerificationHold(state.repoDir, Number(n))
  } catch (e) {
    out(`경고: ${n} 독립 검증 보류 기록을 지우지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
}

// 큐가 꺼졌다 이어져도 같은 일을 두 번 하지 않게 단계마다 적는 자리. 묶음(steps/batch-after.ts)만 넘긴다
export type PostMarks = {
  // 원격 브랜치 정리를 앞 큐가 이미 마쳤다
  branchCleaned: boolean
  // after-merge 를 앞 큐가 이미 냈다(끝까지 돌지 않았어도 다시 내지 않는다)
  notified: boolean
  // 이미 읽은 머지 커밋. 읽지 못했으면 빈 글이다
  mergeCommit: string
  onBranchCleaned: () => void
  onNotifying: () => void
  onNotified: () => void
}

// 머지한 PR(state.pr)의 원격 브랜치를 정리하고 after-merge 를 낸다
export async function cleanMerged(stepContext: StepContext, state: StepState, marks?: PostMarks): Promise<void> {
  const { o, p } = state
  const n = p.n
  // 머지 뒤 원격 추적 브랜치를 갱신해야 remove-worktree.ts 가 워크트리 커밋을 원격에 있다고 본다
  // fetch.prune 과 remote.origin.pruneTags 를 함께 켠 저장소에서는 이 fetch 도 push 하지 않은 로컬 태그를 지운다. 이 실행에서만 끈다
  retryRefLock(() => git("-c", "remote.origin.pruneTags=false", "fetch", "-q", "origin"))
  // 머지한 뒤의 한도 대기는 원격 브랜치 정리와 머지 커밋 조회를 합쳐 PR 마다 LIMIT_WAITS 번이다. 머지 요청을 보낸 뒤라 asked 다
  const post = { limits: new LimitWaits(stepContext, state, n, true), waited: 0 }
  let branch: { retargeted: number[]; deleted: boolean } = { retargeted: [], deleted: false }
  if (protectedRuntime()) preflight({ kind: "delete", number: Number(n), oid: p.ph })
  if (marks?.branchCleaned) branch.deleted = !p.cross && remoteGone(p.branch)
  else {
    if (!o.keepBranch && !p.cross) branch = await cleanBranch(stepContext, state, post)
    marks?.onBranchCleaned()
  }
  if (branch.deleted || branchGone(state)) moveBase(state, p.branch, p.base)
  if (marks?.notified) return
  if (protectedRuntime() && state.hooks.has("after-merge")) stop(n + " 별도 머지 뒤 명령은 격리 확인 전까지 보류한다")
  marks?.onNotifying()
  await afterMerge(stepContext, state, branch, post, marks?.mergeCommit || undefined)
  marks?.onNotified()
}

const remoteGone = (branch: string): boolean => git("ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`).code === 2

// 앞에서 머지한 PR 의 base 였던 브랜치가 원격에 없는가. GitHub 가 머지하며 스스로 지우면 이 큐의 삭제는 실패로 보인다
function branchGone(state: StepState): boolean {
  const { branch, cross } = state.p
  return !cross && state.sweepBases.has(branch) && remoteGone(branch)
}

// 없어진 브랜치를 base 로 머지한 PR 을 이 PR 의 base 로 옮긴다. 뒤처리가 살아 있는 base 에서 한 번만 돌고 그 PR 번호도 함께 넘어간다.
// 쌓인 PR 은 아래부터 머지하므로 브랜치가 없어질 때마다 옮기면 마지막 base 까지 따라간다. 큐가 끝나도 이어지게 기록도 옮긴다
function moveBase(state: StepState, branch: string, base: string): void {
  state.sweepBases.delete(branch)
  const prs = [...state.mergedBases].filter(([, from]) => from === branch).map(([pr]) => pr)
  if (prs.length === 0) return
  for (const pr of prs) state.mergedBases.set(pr, base)
  rebasePending(state, prs, base)
  log(`${state.p.n} 앞에서 ${branch} 에 머지한 PR ${prs.join(" ")} 의 뒤처리를 ${base} 로 옮긴다`)
}

// 머지한 PR 하나의 뒤 처리가 함께 쓰는 한도 대기. waited 는 지금까지 기다린 횟수다(세지 않는 대기는 뺀다)
type PostMerge = { limits: LimitWaits; waited: number }

// 머지한 뒤의 GitHub 조회가 API 한도에 걸리면 judgeThroughLimits 와 같은 LimitWaits 로 기다렸다가 action 을 처음부터 다시 부른다.
// 잠금을 쥔 채 기다린다. 뒤 PR 의 판정도 같은 계정의 같은 한도를 써서, 먼저 포기해도 뒤 PR 이 빨라지지 않는다.
// 머지한 PR 은 보류로 바꾸지 않는다. 끝내 하지 못하면(다 기다렸거나 신호를 받았다) 이유를 돌려주고 부른 쪽이 남은 일을 알린다.
// onFirstWait 는 처음 기다리기 전에 부른다. 기다리다 큐가 끝나도 직접 할 일이 출력에 남게 하려는 것이다
async function afterMergeThroughLimits<T>(
  state: StepState,
  post: PostMerge,
  what: string,
  onFirstWait: () => void,
  action: (waited: boolean) => T | Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; why: string }> {
  const n = state.p.n
  for (let waited = false; ; waited = true) {
    try {
      return { ok: true, value: await withGhRateLimitErrors(async () => action(waited)) }
    } catch (error) {
      if (!(error instanceof GhRateLimit)) throw error
      // 대기를 다 썼으면 기다리지 않으므로 이어 한다고 알리지 않는다
      if (!waited && post.waited < LIMIT_WAITS) onFirstWait()
      // 머지한 PR 은 기다리다 큐가 끝나도 판정하지 못해 빠진 PR 이 아니다. 대기 동안 남은 PR 에서 뺀다
      const remaining = state.remaining
      state.remaining = remaining.filter((pr) => pr !== Number(n))
      try {
        if (await post.limits.wait(error, what)) post.waited += 1
      } catch (stopped) {
        if (!(stopped instanceof Stop)) throw stopped
        // Stop 의 메시지는 `<PR> <이유>` 다
        return { ok: false, why: stopped.message.slice(n.length + 1) }
      } finally {
        state.remaining = remaining
      }
      log(`${n} 머지 뒤 처리로 ${what}한다`)
    }
  }
}

// 아래 명령은 사용자가 복사해 셸에 붙인다. 브랜치 이름에는 셸이 해석하는 글자가 들 수 있어 값마다 shQuote 로 감싼다
const repoFlag = (p: Pr) => `--repo ${shQuote(`${p.apiHost}/${p.owner}/${p.repo}`)}`
// 원격 브랜치가 머지한 HEAD 그대로일 때만 지운다. 그 뒤에 올라온 커밋이 있으면 원격이 거절한다
const lease = (p: Pr) => `--force-with-lease=refs/heads/${p.branch}:${p.ph}`

// 기다리다 큐가 끝나면 돌지 않는 핸들러를 알린다. 그런 핸들러가 없으면 빈 문자열이다
const lostHooks = (state: StepState) => (["after-merge", "after-queue"] as const).filter((event) => state.hooks.has(event)).join(", ")
// 머지 커밋을 직접 읽는 명령
const readMergeCommit = (p: Pr) => `\`gh pr view ${p.n} ${repoFlag(p)} --json mergeCommit --jq .mergeCommit.oid\``

// 원격 브랜치를 정리한다. 한도에 걸리면 기다렸다가 열린 PR 조회부터 다시 한다. 앞 시도에서 base 를 옮긴 PR 번호는 이어 둔다
async function cleanBranch(stepContext: StepContext, state: StepState, post: PostMerge): Promise<{ retargeted: number[]; deleted: boolean }> {
  const p = state.p
  const retargeted: number[] = []
  // 짧은 출력은 들여 쓴 줄을 버리므로 명령도 줄마다 경고로 낸다
  const byHand = () => {
    out(`경고: ${p.n} 직접 1. 이 브랜치를 base 로 둔 열린 PR 을 본다: \`gh pr list ${repoFlag(p)} --state open --base ${shQuote(p.branch)} --json number,author,url\``)
    out(`경고: ${p.n} 직접 2. 모두 내 PR 이면 base 를 옮긴다: \`gh pr edit <번호> ${repoFlag(p)} --base ${shQuote(p.base)}\`. 다른 사람의 PR 이 있으면 브랜치를 남긴다`)
    out(`경고: ${p.n} 직접 3. 원격 브랜치를 지운다: \`git push ${shQuote(lease(p))} origin --delete ${shQuote(`refs/heads/${p.branch}`)}\``)
  }
  const done = await afterMergeThroughLimits(
    state,
    post,
    "원격 브랜치를 정리",
    () => {
      out(`경고: ${p.n} 머지는 끝났다. GitHub API 한도가 풀리면 원격 브랜치 ${p.branch} 정리를 이어 한다. 그 전에 큐가 끝나면 직접 한다`)
      byHand()
      const lost = lostHooks(state)
      if (lost) out(`경고: ${p.n} 그 전에 큐가 끝나면 ${lost} 핸들러도 돌지 않는다. 머지 커밋은 ${readMergeCommit(p)} 로 읽는다`)
    },
    (waited) => deleteBranch(stepContext, state, retargeted, waited),
  )
  if (done.ok) return done.value
  out(`경고: ${p.n} 머지는 끝났지만 원격 브랜치 ${p.branch} 를 정리하지 못하고 남긴다: ${done.why}. 한도가 풀린 뒤 직접 한다`)
  byHand()
  return { retargeted, deleted: false }
}

// 머지를 마친 PR 의 값. 머지한 뒤의 처리가 쓴다
type Merged = { pr: Pr; kind: "docs" | "code"; declined: string[] }

// 한도를 기다린 뒤 다시 판정할 때 넘겨받는 것. 판정 결과는 넘기지 않는다
type Resume = {
  // 기다리기 전에 검사하던 PR. HEAD 가 그 사이 바뀌었는지 보는 데만 쓴다
  seen: Pr | null
  // 큐나 GitHub 가 기준 브랜치를 합쳐 만든 HEAD. 새 CI 가 붙기를 기다린다
  freshHead: string | null
  followed: number
  // 머지 요청을 보냈으면 그때의 값. 다시 판정하기 전에 이미 머지된 것을 알면 이것으로 머지 뒤 처리를 한다
  asked: Merged | null
}

// 머지 요청이 한도로 거절됐고 PR 이 아직 열려 있다. 확인하면서 이미 기다렸으므로 바로 다시 판정한다
export class AskAgain extends Error {}

// 판정부터 머지 확인까지 한다. GitHub API 한도로 조회하지 못하면 풀리기를 기다린 뒤 처음부터 다시 판정한다(머리 주석의 「한도 대기」).
// 이미 머지된 PR 이면 null 이다. 머지한 뒤의 처리는 이 밖에서 한다. 그때의 한도로 머지된 PR 을 보류로 읽지 않게 하려는 것이다
async function judgeThroughLimits(stepContext: StepContext, state: StepState, n: string, prCommand: string | null): Promise<Merged | null> {
  const limits = new LimitWaits(stepContext, state, n)
  const resume: Resume = { seen: null, freshHead: null, followed: 0, asked: null }
  for (;;) {
    state.gateWait.review = 0
    try {
      const done = await withGhRateLimitErrors(() => judgeOnce(stepContext, state, n, prCommand, resume))
      state.limitGaveUp = false
      return done
    } catch (error) {
      if (error instanceof WriteHeld) stop(n + " " + error.message)
      if (!(error instanceof GhRateLimit || error instanceof AskAgain)) {
        if (!(error instanceof LimitStop)) state.limitGaveUp = false
        throw error
      }
      // 앞지르기 시도는 기다리지 않는다. 제 차례에 다시 본다
      if (state.mode === "quick") throw new NotReady("GitHub API 한도로 조회하지 못했다")
      const pr = state.pr
      // base 는 loadPr 이 마지막에 채운다. 덜 읽은 값이면 앞서 검사하던 PR 을 그대로 둔다
      if (pr?.n === n && pr.base) {
        resume.seen = pr
        resume.followed = pr.followed
        if (pr.followedHead === pr.ph) resume.freshHead = pr.ph
      }
      if (error instanceof GhRateLimit) await whileLimited(stepContext, state, n)
      if (error instanceof AskAgain) limits.spend("머지를 요청")
      else await limits.wait(error, "머지 조건을 조회")
      // 필수 체크도 다시 읽는다
      state.ruleChecks = null
    }
  }
}

// 한도가 풀리기를 기다리기 전에 뒤 PR 을 먼저 본다(머리 주석의 「한도 대기」). 한도는 이 PR 에 필요한 조회 하나에 걸린 것이라,
// REST 로 읽어 판정을 마칠 수 있는 뒤 PR 까지 세울 까닭이 없다. 필요한 값을 읽지 못한 PR 은 앞지르기에서도 머지되지 않는다.
// 머지 전 명령을 이미 낸 HEAD, 바꾼 파일을 읽지 못한 PR 에서는 보지 않는다. 앞 PR 에서 끝까지 기다려도 풀리지 않았으면 이 PR 은 바로 빠지므로 볼 것이 없다
async function whileLimited(stepContext: StepContext, state: StepState, n: string): Promise<void> {
  const p = state.pr
  const look = state.whileLimited
  if (!look || state.limitGaveUp || p?.n !== n || !p.base || p.commandHead !== null || p.hookMergedHead === p.ph) return
  const files = prFiles(stepContext, state)
  if (files === null) return
  const { mode } = state
  // 한 PR 에서 한 번만 본다
  state.whileLimited = null
  state.limitLook = true
  try {
    await look(n, files)
  } finally {
    state.limitLook = false
  }
  state.pr = p
  state.mode = mode
}

// 한도를 기다린 뒤 PR 을 다시 읽는다. 기다리는 사이 HEAD 가 바뀌었으면, 기준 브랜치만 합친 것일 때만 이어서 판정한다.
// 그 밖의 새 커밋은 이 큐에 걸 때 본 것이 아니라 뺀다. 정리 전 재판정에도 넣지 않는다. 원격을 받지 못해 가려내지 못했을 때만 재판정에 넣는다
async function rereadPr(stepContext: StepContext, state: StepState, seen: Pr, resume: Resume): Promise<GatePr> {
  state.pr = seen
  const now = await gatePr(stepContext, state, seen.n)
  if (now.state !== "OPEN" || now.headRefOid === seen.ph) return now
  const what = "GitHub API 한도가 풀리기를 기다리는 동안"
  const ours = now.headRefOid === seen.pushedHead || (resume.followed < REJUDGE_LIMIT && refuseUnread(state, what, seen.ph, now) === "base")
  if (!ours) throw unreadCommits(state, what, seen.ph, now)
  resume.freshHead = now.headRefOid
  state.followHead(seen.n, now.headRefOid)
  resume.followed += 1
  return now
}

async function judgeOnce(stepContext: StepContext, state: StepState, n: string, prCommand: string | null, resume: Resume): Promise<Merged | null> {
  const o = state.o
  const snapshot = resume.seen ? await rereadPr(stepContext, state, resume.seen, resume) : undefined
  if (snapshot?.state === "MERGED" && resume.asked) {
    state.pr = resume.asked.pr
    return resume.asked
  }
  if ((await startPr(stepContext, state, n, snapshot, resume.freshHead)) === "merged") return null
  state.p.followedHead = resume.freshHead
  state.p.followed = resume.followed
  // 마지막 판정과 머지 호출 사이에 기준 브랜치나 검증 기록이 바뀌면 다시 판정한다
  for (let judged = 1; ; judged++) {
    if (state.mode === "quick") {
      const clash = overlapsDeferred(stepContext, state)
      if (clash) blockUntilMoved(state, "clash", clash)
    }
    const declined = await readyToMerge(stepContext, state, prCommand)

    // 머지 뒤에는 merge-base 가 바뀌어 문서 PR 인지 다시 판정할 수 없다. 머지 전에 정한다
    const kind = o.docsGlob && docsOnly(stepContext, state) ? "docs" : "code"
    refuseWhenStopping(n)
    if (state.queueLock && !ownsQueueLock(state.queueLock, state.queueLockToken)) stop(`${n} 머지 큐 잠금을 잃었다`)
    if (await baseChanged(stepContext, state)) {
      if (judged >= REJUDGE_LIMIT) stop(`${n} 판정하는 동안 기준 브랜치가 ${REJUDGE_LIMIT}번 바뀌었다`)
      log(`${n} 판정한 뒤 PR 의 기준 브랜치가 바뀌었다. 처음부터 다시 판정한다`)
      // 필수 체크와 겹침, before-merge 의 입력이 모두 기준 브랜치에 달려 있어 PR 을 다시 읽는다
      state.ruleChecks = null
      if ((await startPr(stepContext, state, n)) === "merged") return null
      continue
    }
    const { events, needsBase, carriedBase } = await refuseMergeHold(stepContext, state, "merge")
    if (needsBase.length > 0) {
      if (judged >= REJUDGE_LIMIT) holdWith(state, needsBase)
      log(`${n} 판정한 뒤 기준 브랜치가 PR 과 같은 파일을 바꿨다. 기준 브랜치를 합치고 다시 판정한다`)
      continue
    }
    // 최신화에 쓴 기준과 이어 쓰기에 쓴 기준이 다르면 둘 다 다시 판정한다.
    const { judgedBase } = state.p
    const baseMoved = judgedBase && (carriedBase ?? remoteBase(stepContext, state)) !== judgedBase
    if (!baseMoved) turn(stepContext, state, TURN_PHASES.merge)
    const output = baseMoved ? "base-moved" : mergeLocked(stepContext, state, events, kind, carriedBase)
    if (output === "base-moved") {
      if (judged >= REJUDGE_LIMIT) stop(`${n} 다시 판정을 ${REJUDGE_LIMIT}번 했는데도 base(${state.p.base}) 가 계속 움직인다`)
      log(`${n} 머지 직전에 base(${state.p.base}) 가 움직였다. 새로 들어온 변경으로 다시 판정한다`)
      continue
    }
    if (output) {
      const merged: Merged = { pr: state.p, kind, declined }
      resume.asked = merged
      await confirmMerged(stepContext, state, output)
      return merged
    }
    if (judged >= REJUDGE_LIMIT) holdWith(state, [verificationReason(n, `판정하는 동안 독립 검증 기록이 ${REJUDGE_LIMIT}번 바뀌었다`)])
    // 같은 HEAD 라 before-merge 는 다시 내지 않는다
    log(`${n} 판정한 뒤 독립 검증 기록이 바뀌었다. 다시 판정한다`)
  }
}

// 머지 결과를 읽지 못하는 동안 경과 시간과 멈추는 명령을 알리는 간격(분). 인증 만료처럼 저절로 풀리지 않는 실패를 사람이 알아채게 한다
const UNREAD_NOTE_MIN = 5

// 머지 요청을 보낸 뒤 MERGED 인지 확인한다. 한도로 읽지 못하면 앞지르기 시도라도 그 자리에서 기다려 상태를 먼저 본다.
// 빈 응답은 머지되지 않은 것이 아니라 확인하지 못한 것이다. 상태를 읽을 때까지 이어 묻는다. 오래 걸리면 상주 루프가 QUEUE-STUCK 으로 알린다.
// 요청 자체가 한도로 거절됐고 PR 이 열려 있으면 AskAgain 이다. 거절된 요청이 실제로는 머지됐을 수 있어 확인 없이 다시 요청하지 않는다
// onOpen 은 머지되지 않은 것을 확인했을 때 앞서 적은 기록을 되돌린다
export async function confirmMerged(stepContext: StepContext, state: StepState, output: MergeOutput, onOpen = () => reopened(state, output)): Promise<void> {
  const n = state.p.n
  // 옛 명령은 stderr 를 stdout 에 합쳐 마지막 줄만 찍었다
  const last =
    chomp(output.stdout + output.stderr)
      .split("\n")
      .pop() ?? ""
  // 짧은 출력은 gh 의 줄을 따로 내지 않는다. 머지하지 못하면 아래 STOP 의 이유로 붙인다(설계 DECISION21)
  if (last && !short()) out(last)
  let limits = new LimitWaits(stepContext, state, n, true)
  let limited = output.limited
  let unread = 0
  let waited = 0
  let noted = 0
  const since = performance.now()
  for (;;) {
    try {
      if (limited) await limits.wait(limited, "머지 결과를 확인")
    } catch (error) {
      // 받아들여진 요청이면 한도도 확인하지 못한 것이다. 여기서 빼면 머지된 PR 의 뒤처리가 빠진다. 거절된 요청은 지금처럼 뺀다
      if (!(error instanceof LimitStop) || !output.ok) throw error
      out(`경고: ${n} 머지를 요청했지만 GitHub API 한도가 풀리지 않아 머지됐는지 확인하지 못했다. 확인할 때까지 기다린다. 그만 기다리려면 \`orch queue stop\` 을 쓴다`)
      limits = new LimitWaits(stepContext, state, n, true)
      continue
    }
    try {
      for (let open = 0; open < 3;) {
        await nap(stepContext, 5)
        waited += 5
        const seen = await field(stepContext, state, n, "state", ".state")
        if (seen === "MERGED") return
        if (seen) {
          open += 1
          continue
        }
        refuseWhenStopping(n)
        unread += 1
        if (unread === 1) out(`경고: ${n} 머지를 요청했지만 PR 상태를 읽지 못했다. 머지됐는지 읽을 때까지 다시 확인한다`)
        const minutes = Math.floor((stepContext.sleepScale === 1 ? (performance.now() - since) / 1000 : waited) / 60)
        if (minutes >= noted + UNREAD_NOTE_MIN) {
          noted = minutes
          out(`경고: ${n} 머지를 요청하고 ${minutes}분째 PR 상태를 읽지 못했다. GitHub 인증과 연결을 확인한다. 그만 기다리려면 \`orch queue stop\` 을 쓴다`)
        }
        if (unread % 3 === 0) {
          await nap(stepContext, 60)
          waited += 60
        }
      }
    } catch (error) {
      if (!(error instanceof GhRateLimit)) throw error
      limited = error
      continue
    }
    onOpen()
    if (output.limited) throw new AskAgain()
    stop(short() && last ? `${n} 머지 실패: ${oneLine(last)}` : `${n} 머지 실패`)
  }
}

function reopened(state: StepState, output: MergeOutput): void {
  dropPending(state, [state.p.n])
  // 호출은 성공했는데 머지되지 않았다. done 으로 두면 다음 등록이 이미 머지된 PR 로 보고 거절한다
  if (output.ok || output.limited) recordMergeFailed(state)
}

// 한도를 기다리기 전에 기준 브랜치만 합친 HEAD 에서 PR 이 처음 겹쳤으면, 앞 독립 검증을 이어 쓰는 PR 인지 아직 적히지 않았다(state.carrying).
// 체크가 없어도 되는 저장소는 그대로 판정하면 CI 가 붙기 전에 재검증으로 보류하므로, 이어 쓰는 PR 이면 이 HEAD 의 체크를 기다리게 적는다.
// 이어 쓰는 설정을 끈 저장소는 묻지 않는다
async function waitCarriedChecks(stepContext: StepContext, state: StepState): Promise<void> {
  state.carryOver ??= verificationCarryOverOf(loadConfig(state.repoDir)) !== null
  if (!state.carryOver || !state.allowNoChecks || state.carryHeads.has(state.p.ph)) return
  const { snapshot } = await askReadiness(stepContext, state, { only: ["verification"], mergesBase: true })
  if (carriedCommit(snapshot.facts)) state.carryHeads.add(state.p.ph)
}

// PR 을 읽고 머지할 수 없는 PR 을 먼저 뺀다. 이미 MERGED 면 merged 다. freshHead 는 한도를 기다리는 동안 따라간 HEAD 다
async function startPr(stepContext: StepContext, state: StepState, n: string, snapshot?: GatePr, freshHead: string | null = null): Promise<"open" | "merged"> {
  if ((await loadPr(stepContext, state, n, snapshot)) === "merged") return "merged"
  const p = state.p
  // 넘긴 PR 은 상주 루프가 판정한 HEAD 일 때만 머지한다. 그 뒤 push 된 커밋은 판정을 거치지 않았다(steps/join.ts)
  if (state.expectHead !== null && p.ph !== state.expectHead) {
    const unread = noteHandedUnread(state, state.expectHead) ? ". 읽지 않은 커밋이 있다" : ""
    throw new NotReady(`HEAD(${p.ph.slice(0, 8)}) 가 넘길 때 판정한 HEAD(${state.expectHead.slice(0, 8)}) 와 다르다${unread}`)
  }
  checkReadHead(state)
  if (freshHead === p.ph) await waitCarriedChecks(stepContext, state)
  await refuseMergeHold(stepContext, state, "start")
  return "open"
}

// limited 는 머지 요청 자체가 GitHub API 한도로 거절된 것이다. 실제로 머지됐는지는 모른다
export type MergeOutput = { ok: boolean; stdout: string; stderr: string; limited?: GhRateLimit }

const verificationReason = (n: string, text: string): GateReason => ({ kind: "verification", stage: "merge", text, next: `\`${VERIFICATION_COMMANDS.status(n)}\`` })

export const mergeEvent = (pr: { n: string; ph: string; carried?: string | null }, step: "attempt" | "done" | "failed"): VerificationEvent => ({
  id: randomUUID(),
  at: new Date().toISOString(),
  type: "merge",
  pr: Number(pr.n),
  head: pr.ph,
  step,
  ...(pr.carried ? { carried: pr.carried } : {}),
})

// 검증 기록을 잠근 채 머지한다. 판정에 쓴 사건(events)이 바뀌었으면 머지하지 않고 null 이다.
// 기준 브랜치를 합치지 않고 이어 쓸 때는 잠금을 얻은 뒤 기준 커밋을 다시 대조한다.
// 잠금을 기다린 등록은 여기서 적은 merge 사건을 보고 이미 머지된 PR 인지 안다(lib/verification/store.ts 의 registerVerification).
// attempt 를 적지 못하면 머지하지 않는다. 머지를 부른 뒤의 기록 실패는 경고만 낸다. 그때 보류로 끝내면 머지된 PR 의 정리가 빠진다
function mergeLocked(stepContext: StepContext, state: StepState, events: VerificationEvent[] | null, kind: Merged["kind"], carriedBase?: string): MergeOutput | "base-moved" | null {
  const { n, ph, branch } = state.p
  let called = false
  try {
    return withVerificationLock(state.repoDir, branch, (record) => {
      if (!sameEvents(record.events, events)) return null
      if (lastMerge(record.events ?? [], Number(n))?.step === "attempt") stop(n + " 앞 머지 요청의 접수를 확인 중이다")
      if (carriedBase && remoteBase(stepContext, state) !== carriedBase) return "base-moved"
      const prepare = () => {
        record.append(mergeEvent(state.p, "attempt"))
        called = true
        // 머지 호출 중에 큐가 끝나도 다음 큐가 머지됐는지 보고 after-queue 를 이어 한다
        notePending(state, n, state.p.base, kind, "asked")
      }
      localPreflight({ ...queueWrite(state.repoDir, state.p), kind: "merge", method: state.o.method })
      const output = onSend(prepare, () => callMerge(n, state.o.method, ph))
      // 한도로 거절됐으면 attempt 만 남겨 둔다. 결과는 confirmMerged 가 PR 상태를 보고 정한다
      if (output.limited) return output
      try {
        record.append(mergeEvent(state.p, output.ok ? "done" : "failed"))
      } catch (error) {
        out(`경고: ${n} 머지 결과를 독립 검증 기록에 적지 못했다: ${(error as Error).message}`)
      }
      return output
    })
  } catch (error) {
    if (error instanceof WriteHeld) stop(n + " " + error.message)
    if (called || error instanceof Stop) throw error
    return holdWith(state, [verificationReason(state.p.n, `독립 검증 기록을 잠그거나 쓰지 못해 머지하지 않았다: ${(error as Error).message}`)])
  }
}

// 확인한 HEAD 를 지정해 머지한다. API 한도로 거절되면 던지지 않고 limited 로 낸다
export function callMerge(n: string, method: string, matchHead: string): MergeOutput {
  try {
    const merge = github().pulls.merge(n, { method, matchHead })
    if (!merge.ok) {
      // 전송 오류의 문구를 열거하면 모르는 오류를 거절로 오판해 다시 보낸다.
      const rejected =
        merge.failure.kind === "exit" &&
        /^(?:GraphQL: (?:Base branch was modified|Pull Request is not mergeable|Head branch was modified|Head sha was modified).*\(mergePullRequest\)|gh: .*\(HTTP (?:400|401|403|404|405|409|422)\))$/im.test(
          merge.failure.stderr,
        )
      if (!rejected) throw new WriteHeld("머지 접수 확인 중이다")
    }
    const { stdout, stderr } = merge.ok ? merge.value : merge.failure
    return { ok: merge.ok, stdout, stderr }
  } catch (error) {
    if (error instanceof GhRateLimit) return { ok: false, stdout: "", stderr: "", limited: error }
    throw error
  }
}

function recordMergeFailed(state: StepState): void {
  try {
    withVerificationLock(state.repoDir, state.p.branch, (record) => record.append(mergeEvent(state.p, "failed")))
  } catch (error) {
    out(`경고: ${state.p.n} 머지 실패를 독립 검증 기록에 적지 못했다: ${(error as Error).message}`)
  }
}

function recordDeclined(state: StepState, notes: string[]): void {
  if (notes.length === 0) return
  for (const note of notes) out(note)
  const { n, ph } = state.p
  const file = join(pathOf("queue", state.repoDir), `merge-${n}.log`)
  try {
    makeParent(file, state.repoDir)
    appendFileSync(file, notes.map((note) => `${new Date().toISOString()} ${ph} ${note}\n`).join(""))
  } catch (error) {
    out(`경고: ${n} 반영하지 않기로 한 봇 지적을 머지 기록에 쓰지 못했다: ${oneLine(String(error))}`)
    state.notifyFailed = true
  }
}

function reportCapExceeded(notes: string[]): void {
  for (const note of notes) if (note.startsWith("REVIEW-CAP-EXCEEDED ")) out(note)
}

// 옵션이 있으면 상한을 넘겼는지와 관계없이 머지 기록에 남긴다. 상한 초과가 아니어도 이유를 남기려는 것이다.
function recordReviewCapAck(state: StepState): void {
  const reason = state.o.reviewCapAck?.trim() ?? ""
  if (reason) recordAck(state, reviewCapAckLine(state.p.n, reason), "재리뷰 상한 이유를")
}

// 로컬 변경을 넘기고 머지했으면 그 상태와 이유를 남긴다. 로컬 변경이 없어 쓰이지 않은 허용은 적지 않는다
function recordLocalAck(state: StepState): void {
  if (state.p.localAck) recordAck(state, state.p.localAck, "로컬 변경을 넘긴 이유를")
}

// 앞 독립 검증을 이어 쓰고 머지했으면 그 이유를 남긴다. 검증 기록의 merge 사건에도 같은 이유가 있다
function recordCarried(state: StepState): void {
  if (state.p.carried) recordAck(state, `VERIFICATION-CARRIED ${state.p.n} ${state.p.carried}`, "앞 독립 검증을 이어 쓴 이유를")
}

function recordAck(state: StepState, note: string, what: string): void {
  const { n, ph } = state.p
  out(note)
  const file = join(pathOf("queue", state.repoDir), `merge-${n}.log`)
  try {
    makeParent(file, state.repoDir)
    appendFileSync(file, `${new Date().toISOString()} ${ph} ${note}\n`)
  } catch (error) {
    out(`경고: ${n} ${what} 머지 기록에 쓰지 못했다: ${oneLine(String(error))}`)
    state.notifyFailed = true
  }
}

// 머지 직전까지의 확인을 끝낸다. 바로 머지로 판정한 뒤 base 가 움직였으면 다시 판정한다.
// 검사 중 HEAD 가 기준 브랜치 합치기로만 바뀌었으면 떨어뜨리지 않고 새 HEAD 로 처음부터 다시 본다(followBaseMerge)
export async function readyToMerge(stepContext: StepContext, state: StepState, prCommand: string | null): Promise<string[]> {
  for (;;) {
    try {
      return await readyOnce(stepContext, state, prCommand)
    } catch (e) {
      if (!(e instanceof HeadChanged)) throw e
      await followBaseMerge(stepContext, state, e)
    }
  }
}

// 검사 중 HEAD 가 바뀌었다. 새 커밋이 모두 기준 브랜치만 합친 것(머지 큐나 상주 루프 최신화의 update-branch,
// 다른 맥의 루프 포함)면 새 HEAD 를 검사 대상으로 삼고 돌아온다. 새 CI 가 붙기를 기다리고 before-merge 도 새 HEAD 에서 다시 낸다.
// 합치기 말고 다른 커밋이 섞였거나 합치며 내용을 바꿨으면 UnreadCommits 로 보류하고 다시 판정하지 않는다. 앞 커밋으로 되돌렸거나 REJUDGE_LIMIT 번 넘게 이어 갔으면 HeadChanged 로 보류해 정리 전에 한 번 더 본다.
// 원격을 받지 못해 가려내지 못한 것도 HeadChanged 다.
// 앞지르기 시도(quick)는 새 CI 를 기다리지 않으므로 아직 준비되지 않은 것으로 보고 제 차례에 다시 본다
async function followBaseMerge(stepContext: StepContext, state: StepState, error: HeadChanged): Promise<void> {
  const p = state.p
  // 큐가 합친 뒤의 확인에서 이미 원격을 받지 못했다. 검사하던 HEAD 부터 다시 보면 계약 합치기를 읽지 않은 커밋으로 본다
  if (error instanceof Unconfirmed) throw error
  const current = await gatePr(stepContext, state, p.n)
  if (current.state !== "OPEN" || current.headRefOid === p.ph) throw error
  if (refuseUnread(state, "검사 중", p.ph, current) !== "base" || p.followed >= REJUDGE_LIMIT) throw error
  if (state.mode === "quick") throw new NotReady(`기준 브랜치만 합친 새 HEAD(${current.headRefOid.slice(0, 8)}) 의 체크를 기다려야 한다`)
  log(`${p.n} 기준 브랜치만 합친 HEAD ${current.headRefOid.slice(0, 8)} 에서 검사를 이어 간다(검사하던 HEAD ${p.ph.slice(0, 8)})`)
  p.ph = current.headRefOid
  p.followedHead = current.headRefOid
  state.followHead(p.n, current.headRefOid)
  p.followed += 1
}

async function readyOnce(stepContext: StepContext, state: StepState, prCommand: string | null): Promise<string[]> {
  let moved = 0
  const o = state.o
  const p = state.p
  const n = p.n
  // 최신화한 뒤 기준 브랜치가 PR 과 같은 파일을 또 바꿔, 앞 독립 검증을 이어 쓰려면 다시 합쳐야 한다. 한도를 넘으면 false 이고 그 이유로 보류한다
  const updateAgain = (): boolean => {
    moved += 1
    if (moved > REJUDGE_LIMIT) return false
    log(`${n} 판정한 뒤 기준 브랜치가 PR 과 같은 파일을 바꿨다. 기준 브랜치를 합치고 다시 판정한다`)
    return true
  }
  for (;;) {
    let checks: Judged
    try {
      checks = await bringUpToDate(stepContext, state)
    } catch (e) {
      // 체크를 넘지 못해도 스레드, 충돌, 통합 테스트 기록에 걸리는지 함께 보고 이유를 한 번에 낸다
      if (e instanceof CheckStop) {
        const rest = await gateReasons(stepContext, state, "none", undefined, true)
        if (rest.reasons.length > 0) holdWith(state, [{ kind: "ci", stage: "ready", text: e.reason }, ...rest.reasons])
      }
      throw e
    }

    // 방금 기다리며 읽은 체크와, 그 체크를 맞춘 직후에 읽은 PR 로 이어서 판정한다.
    // 그 사이에 리뷰 한도나 필수 체크 규칙을 읽었으면 PR 은 비어 있고 판정이 다시 읽는다.
    // 머지 직전(아래 fresh)과 Draft, 기준 브랜치 재확인에는 이 PR 을 넘기지 않는다.
    let seen: Seen | undefined = checks?.rollup ? { rollup: checks.rollup, ...(checks.pr?.headRefOid === p.ph ? { pr: checks.pr } : {}) } : undefined
    // 한도로 실패한 리뷰 체크는 아래 알림 줄(자동 리뷰 한도, 코디네이터 리뷰로 대신)로 남는다
    const allowed = (checks?.allowedFailed ?? []).filter((name) => !checks?.quota.includes(name))
    for (const name of sortedCheckNames(allowed).flatMap((name) => name.split("\n"))) {
      if (name) out(`경고: ${n} 실패를 허용한 체크 ${name}`)
    }
    const gate = await waitForReview(stepContext, state, () => {
      const given = seen
      seen = undefined
      return askReadiness(stepContext, state, { requireQuotaConfirmation: true }, given)
    })
    log(`${n} ${gate.summary}`)
    reportCapExceeded(gate.notes)
    if (onlyNeedsBase(gate.reasons) && updateAgain()) continue
    if (gate.reasons.length > 0) holdWith(state, gate.reasons)
    // 통합 테스트를 생략한 모듈은 머지 출력에 경고로 남긴다. base 가 움직여 다시 판정해도 같은 HEAD 면 한 번만 낸다
    if (p.beforeHead !== p.ph)
      for (const note of gate.notes) {
        if (
          !note.startsWith("BOT-FINDING-DECLINED ") &&
          !note.startsWith("REVIEW-CAP-ACK ") &&
          !note.startsWith("REVIEW-CAP-EXCEEDED ") &&
          !note.startsWith("LOCAL-WORK-ACK ") &&
          carriedNote(note) === null
        )
          out(`경고: ${n} ${note}`)
      }

    p.ov = []
    if (o.overlap) {
      // 판정보다 먼저 base 를 적어, 그 뒤에 base 가 움직이면 아래와 머지 바로 앞의 대조가 다시 판정한다. 다시 판정할 때는 bringUpToDate 가 비운다.
      // 최신화 판정이 적은 값은 덮어쓰지 않는다. 덮어쓰면 두 판정 사이에 base 가 움직인 것을 놓친다
      p.judgedBase ??= remoteBase(stepContext, state)
      const ov = overlapFiles(stepContext, state)
      if (ov === null) stop(`${n} 겹침 판정 실패(PR HEAD 나 base 를 받지 못했다)`)
      p.ov = ov
      const listing = ov.join(" ")
      if (!state.verify) {
        if (ov.length > 0) stop(`${n} 겹침: ${listing}`)
      } else {
        if (ov.length > 0) log(`${n} 겹침: ${listing}`)
        if (o.verifyWhen !== "overlap" || ov.length > 0) {
          if (o.verifyWhen !== "always" && o.docsGlob && docsOnly(stepContext, state)) {
            log(`${n} 문서만 바꿨다(--docs-glob). 합친 사본 검사 없이 머지한다`)
          } else {
            turn(stepContext, state, TURN_PHASES.verify)
            await verifyMerged(stepContext, state)
          }
        }
      }
    }

    // 같은 HEAD 에는 한 번만 낸다. base 가 움직여 다시 판정해도 HEAD 가 같으면 다시 내지 않는다
    if (p.beforeHead !== p.ph) {
      const issues = prCommand !== null || state.hooks.has("before-merge")
      const done = state.commandsDone.get(n)
      const again = issues && done?.head === p.ph && done.base === p.base
      // 머지 요청은 GraphQL 이라 한도가 풀리기 전에는 거절될 수 있다. 머지하지 못한 채 기다릴 PR 의 명령을 미리 내지 않는다
      if (state.limitLook && issues && !again) throw new NotReady("머지 전 명령은 GitHub API 한도가 풀린 뒤 제 차례에 낸다")
      p.beforeHead = p.ph
      if (issues && !again) turn(stepContext, state, TURN_PHASES.before)
      // 한도로 머지하지 못했거나 앞지르기에서 돌아온 PR 이다. HEAD 와 base 이름이 같으면 이미 마친 명령을 다시 내지 않는다
      if (again) log(`${n} 머지 전 명령은 이 HEAD 에서 이미 마쳐 다시 내지 않는다`)
      const before = again ? { update: null } : await beforeMerge(stepContext, state, prCommand)
      // 핸들러가 base 합치기를 요청했다. 합친 뒤 HEAD 가 바뀌어 체크 대기부터 다시 돌고 새 HEAD 에서 before-merge 를 다시 낸다
      if (before.update !== null) {
        await mergeForHook(stepContext, state, before.update)
        continue
      }
      if (issues) state.commandsDone.set(n, { head: p.ph, base: p.base })
    }

    // 같은 HEAD 에 재실행만 생겨도 캐시의 완료 결과로 머지하지 않는다. 머지 전 명령 뒤에 체크를 캐시 없이 다시 읽는다(fresh).
    // 읽은 체크에 HEAD 가 붙어 있어, 검사한 뒤 HEAD 가 바뀌었으면 이 물음이 HeadChanged 를 던진다
    // 공개 지식 검사는 head 가 그대로여도 base 가 움직이면 결과가 바뀐다. 머지 직전에 최신 base 로 다시 본다
    const only: ConditionKind[] = ["ci", "migration", "plan", "review", "public", "verification"]
    if (reviewTrust()) only.push("threads")
    let latest = await askReadiness(stepContext, state, { only, fresh: true, requireQuotaConfirmation: true })
    if (latest.reasons.length > 0 && latest.reasons.every((reason) => reason.kind === "review")) {
      latest = await waitForReview(stepContext, state, () => askReadiness(stepContext, state, { fresh: true, requireQuotaConfirmation: true }))
    }
    reportCapExceeded(latest.notes)
    if (onlyNeedsBase(latest.reasons) && updateAgain()) continue
    if (latest.reasons.length) holdWith(state, latest.reasons)
    if (!p.cross) {
      // 이름만 적으면 git 이 같은 이름의 태그를 먼저 받아 origin/<브랜치> 가 옛 커밋에 남는다
      if (fetchOrigin("origin", `refs/heads/${p.branch}`).code !== 0) stop(`${n} 원격 브랜치 fetch 실패`)
      const rh = git("rev-parse", "-q", "--verify", `origin/${p.branch}`).stdout.trim()
      if (p.ph !== rh) stop(`${n} head 불일치 pr=${p.ph.slice(0, 8)} remote=${rh.slice(0, 8)}`)
    }
    const declined = latest.notes.filter((note) => note.startsWith("BOT-FINDING-DECLINED "))
    if (!p.judgedBase) return declined
    // 리뷰와 머지 전 명령을 기다리는 사이 위험한 라벨이 붙었을 수 있다
    if (p.riskSkipped && (await riskyReason(stepContext, state)) !== null) {
      moved += 1
      if (moved > REJUDGE_LIMIT) stop(`${n} 다시 판정을 ${REJUDGE_LIMIT}번 했는데도 최신화가 필요한지 정하지 못했다`)
      log(`${n} 판정한 뒤 최신화가 필요한 PR 이 되었다. 다시 판정한다`)
      continue
    }
    let unread: unknown = null
    try {
      if (remoteBase(stepContext, state) === p.judgedBase) return declined
    } catch (error) {
      unread = error
    }
    // 쌓인 PR 의 기준 브랜치가 머지되고 지워지면 PR 의 기준이 바뀐다. 없어진 브랜치 때문에 멈추지 않고, 새 기준으로 다시 판정하는 일은 judgeOnce 에 맡긴다.
    // PR 조회가 늘지 않게 기준 커밋이 다르거나 읽히지 않을 때만 묻는다
    if (await baseChanged(stepContext, state)) return declined
    if (unread) throw unread
    moved += 1
    if (moved > REJUDGE_LIMIT) stop(`${n} 다시 판정을 ${REJUDGE_LIMIT}번 했는데도 base(${p.base}) 가 계속 움직인다`)
    log(`${n} 판정한 뒤 base(${p.base}) 가 움직였다. 새로 들어온 변경으로 다시 판정한다`)
  }
}

// 검사 중인 gh 호출도 대기 한도 안에 끝낸다. 시간이 다 되면 마지막 판정의 보류 이유를 그대로 쓴다.
async function waitForReview<T extends { reasons: Reason[]; notes: string[] }>(stepContext: StepContext, state: StepState, read: () => Promise<T>): Promise<T> {
  let latest = await read()
  if (!latest.reasons.some((reason) => reason.kind === "review" && reason.code !== "review-quota-unconfirmed")) return latest
  const refresh = async () => (latest = await read())
  const waited = state.gateWait.review
  const left = Math.min(DEFAULT_MAX_WAIT, Number(state.o.reviewTimeout) * 60) - waited
  if (left <= 0) return latest
  if (stepContext.sleepScale !== 1) return waitReview(stepContext, state, latest, refresh)
  const start = performance.now()
  const deadline = start + left * 1000
  const context = { ...stepContext, waitLeft: () => Math.max(0, (deadline - performance.now()) / 1000) }
  try {
    return await withRunDeadline(deadline, () => waitReview(context, state, latest, refresh))
  } catch (error) {
    if (!(error instanceof RunDeadline)) throw error
    return latest
  } finally {
    state.gateWait.review = waited + (performance.now() - start) / 1000
  }
}

// before-merge 를 내고 `PR:명령` 을 돌린다. 핸들러가 base 합치기를 요청하면(update) `PR:명령` 을 돌리지 않고 그 이유를 update 로 돌려준다
// batchHead 는 이 PR 을 함께 머지할 묶음 PR 의 HEAD 다. 묶음이 아니면 주지 않는다
export async function beforeMerge(stepContext: StepContext, state: StepState, prCommand: string | null, batchHead?: string): Promise<{ update: string | null }> {
  const o = state.o
  const p = state.p
  const n = p.n
  const env = { ...prEnv(stepContext, state), GH_HOST: p.apiHost }
  if (prCommand || state.hooks.has("before-merge")) {
    preflight({ ...queueWrite(state.repoDir, p), kind: "update" })
    if (prCommand && protectedRuntime()) stop(n + " 격리된 실행기에서 임의 머지 명령은 보류한다")
  }
  if (state.hooks.has("before-merge")) {
    p.commandHead = p.ph
    const ctx = eventContext(stepContext, state)
    const input = {
      pr: prInput(stepContext, state),
      owner: p.owner,
      name: p.repo,
      last_of_task: o.lastOfTask.includes(n),
      has_pr_command: prCommand !== null,
      ...(batchHead ? { batch_head: batchHead } : {}),
    }
    const runtime = protectedRuntime()
    if (runtime && !runtime.beforeMerge) stop(n + " 격리된 머지 전 훅을 확인하지 못했다")
    const done = runtime ? await runtime.beforeMerge!(input) : await fire("before-merge", input, ctx)
    if (done.result === "reject") stop(`${n} HOOK-REJECT`)
    if (failed(done)) stop(`${n} HOOK-FAIL`)
    if (done.result === "update") return { update: done.reason }
  }
  if (!prCommand) return { update: null }
  p.commandHead = p.ph
  log(`${n} 머지 전 명령: ${prCommand}`)
  const done = await runInherit(["bash", "-c", prCommand], { env, timeoutMs: NO_LIMIT_MS })
  if (done.code !== 0) stop(`${n} 머지 전 명령 실패`)
  return { update: null }
}

// after-merge 를 낸다. PR 은 이미 머지됐으므로 실패해도 멈추지 않고 HOOK-FAIL 줄만 남긴다(종료 코드 3). known 은 이미 읽은 머지 커밋이다
export async function afterMerge(stepContext: StepContext, state: StepState, branch: { retargeted: number[]; deleted: boolean }, post: PostMerge, known?: string): Promise<void> {
  if (!state.hooks.has("after-merge")) return
  const p = state.p
  const read = readMergeCommit(p)
  const done =
    known !== undefined
      ? { ok: true as const, value: known }
      : await afterMergeThroughLimits(
          state,
          post,
          "머지 커밋을 조회",
          () => out(`경고: ${p.n} 머지는 끝났다. GitHub API 한도가 풀리면 after-merge 를 낸다. 그 전에 큐가 끝나면 ${lostHooks(state)} 핸들러는 돌지 않는다. 머지 커밋은 ${read} 로 읽는다`),
          () => field(stepContext, state, p.n, "mergeCommit", '.mergeCommit.oid // ""'),
        )
  if (!done.ok) out(`경고: ${p.n} 머지 커밋을 읽지 못해 after-merge 에 빈 값으로 넘긴다: ${done.why}. 직접 읽는다: ${read}`)
  const commit = done.ok ? done.value : ""
  const input = { pr: prInput(stepContext, state), merge_commit: commit || null, remote_branch_deleted: branch.deleted, retargeted: branch.retargeted }
  try {
    if (failed(await fire("after-merge", input, eventContext(stepContext, state)))) state.notifyFailed = true
  } catch (e) {
    // 설정 오류는 사용법 오류로 올린다. 그 밖의 오류로 머지된 PR 을 보류로 읽지 않는다
    if (e instanceof ConfigError) throw e
    process.stderr.write(`after-merge 를 내지 못했다: ${(e as Error)?.message ?? String(e)}\n`)
    out("HOOK-FAIL after-merge error")
    state.notifyFailed = true
  }
}

// 머지한 브랜치를 base 로 둔 열린 PR. 조회하지 못하면 null
export function basedOn(stepContext: StepContext, state: StepState): GhPr[] | null {
  const rest = restBasedOn(state, state.p.branch)
  if (rest) return rest
  const found = github().pulls.list({ state: "open", base: state.p.branch, fields: "number,author,url" }, { cache: false })
  return found.ok && Array.isArray(found.value) ? (found.value as GhPr[]) : null
}

// 「내 PR」 인지. 작성자 목록은 PR URL 의 호스트마다 한 번 읽는다. 정하지 못하면 null
export function ownPr(stepContext: StepContext, state: StepState, pr: GhPr): boolean | null {
  const host = apiTarget(pr.url)?.host
  if (!host) return null
  if (!state.authors.has(host)) state.authors.set(host, ownAuthors(state.repoDir, host))
  const authors = state.authors.get(host)
  if (!authors) return null
  return Boolean(pr.author?.login) && isOwnPr(pr as { author: { login: string } }, authors)
}

// 머지한 PR 의 원격 브랜치를 지운다. 그 브랜치를 base 로 둔 열린 PR 이 모두 내 PR 이면 먼저 머지한 PR 의 base 로 옮긴다.
// 지우면 그 브랜치를 base 로 둔 열린 PR 이 닫히므로, 다른 사람의 PR 이 있거나 조회나 옮기기가 실패하면 남긴다.
// 정리 명령이 지키는 브랜치(cleanup/steps/prs.ts 의 longLivedReason)는 남긴다. retargeted 에는 base 를 옮긴 PR 을 더한다.
// 이름만 적으면 브랜치가 이미 지워졌을 때 이름이 같은 원격 태그를 지우므로 refs/heads/ 로 지운다.
// 머지한 뒤 올라온 커밋을 지우지 않게 머지한 HEAD 그대로일 때만 지운다. waited 는 한도를 기다린 뒤인지다
export function deleteBranch(stepContext: StepContext, state: StepState, retargeted: number[] = [], waited = false): { retargeted: number[]; deleted: boolean } {
  const p = state.p
  const kept = (why: string) => {
    log(`${p.n} ${why} ${p.branch}`)
    return { retargeted, deleted: false }
  }
  const longLived = longLivedReason(state.repoDir, p.branch, p.base)
  if (longLived) return kept(`${longLived}라 남긴다`)
  const based = basedOn(stepContext, state)
  if (based === null) return kept("열린 PR 조회에 실패해 남긴다")
  if (based.length > 0) {
    const owns = based.map((pr) => ownPr(stepContext, state, pr))
    if (owns.includes(null)) return kept("쌓인 PR 의 작성자를 정하지 못해 남긴다")
    const others = based.filter((_, i) => !owns[i]).map((pr) => pr.number)
    if (others.length > 0) return kept(`다른 사람의 열린 PR(${others.join(" ")}) 의 base 라 남긴다`)
    for (const pr of based) {
      if (stopping()) return kept(`${stopping()} 를 받아 끝내는 중이라 남긴다`)
      localPreflight({ kind: "retarget", cwd: state.repoDir, repo: queueWrite(state.repoDir, p).repo, number: pr.number })
      if (!github().pulls.editBase(pr.number, p.base).ok) {
        return kept(`쌓인 PR ${pr.number} 의 base 를 옮기지 못해 남긴다`)
      }
      retargeted.push(pr.number)
      log(`${p.n} 쌓인 PR ${pr.number} 의 base 를 ${p.base} 로 옮겼다`)
    }
    // 옮기는 사이 새로 열린 PR 이 있으면 지우면서 닫는다. 다시 읽어 남은 것이 없을 때만 지운다
    const left = basedOn(stepContext, state)
    if (left === null || left.length > 0) return kept("다른 열린 PR 의 base 이거나 조회 실패라 남긴다")
  }
  if (stopping()) return kept(`${stopping()} 를 받아 끝내는 중이라 남긴다`)
  const deleted = guardedGit({ ...queueWrite(state.repoDir, p), kind: "delete" }, () => git("push", "-q", lease(p), "origin", "--delete", `refs/heads/${p.branch}`)).code === 0
  if (deleted) log(`${p.n} 원격 브랜치 삭제 ${p.branch}`)
  else if (waited) out(`경고: ${p.n} 원격 브랜치 ${p.branch} 를 지우지 못했다. 기다리는 동안 새 커밋이 올라왔거나 이미 지워졌을 수 있다`)
  else log(`${p.n} 원격 브랜치 ${p.branch} 를 지우지 못했다. 머지한 뒤 새 커밋이 올라왔거나 이미 지워졌을 수 있다`)
  // 위 processPr 의 fetch 처럼 로컬 태그를 지우지 않게 한다
  retryRefLock(() => git("-c", "remote.origin.pruneTags=false", "fetch", "-q", "--prune", "origin"))
  if (!deleted) tellLateCommits(state)
  return { retargeted, deleted }
}

// 머지한 HEAD 뒤에 올라온 커밋 때문에 원격 브랜치를 지우지 않았으면 그 커밋과 할 일을 낸다.
// Run 메시지는 상주 루프가 한 번 보낸다(loop/steps/merged.ts 의 「머지 뒤 커밋」)
function tellLateCommits(state: StepState): void {
  const p = state.p
  const tip = git("rev-parse", "-q", "--verify", `refs/remotes/origin/${p.branch}`).stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(tip) || tip === p.ph) return
  const late = lateCommits(state.repoDir, p.ph, tip, [`refs/remotes/origin/${p.base}`])
  if (late.ok && late.commits.length > 0) out(`경고: ${p.n} 머지한 뒤 ${lateText(late.commits)}가 올라와 원격 브랜치 ${p.branch} 를 지우지 않았다. 커밋을 읽고 필요한 고침이면 새 PR 로 연다`)
}
