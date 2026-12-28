// 지울 예정으로 적은 주인 없는 워크트리, 브랜치, 임시 워크트리를 지운다. orphans.ts 가 판정을 적은 뒤 같은 잠금 안에서 부른다.
// 순서와 규칙은 docs/features/orch/orphan-cleanup/design.md 의 "자동 삭제의 순서" 가 갖는다.
//   확인 -> before-cleanup -> 확인 -> 기준에 없는 커밋 보관 -> 빈 셸 닫기 -> 확인 -> 워크트리(삭제 명령이 지우기 바로 앞에서 다시 본다) -> 브랜치 -> 기록 -> dispatch 반납
// 확인마다 모든 조건을 캐시 없이 다시 모으고, 판정 때와 하나라도 다르거나 모르는 것이 있으면 남긴다.
// 프로세스를 끄지 않고, --force 로 지우지 않고, 원격 브랜치를 지우지 않는다.

import { existsSync } from "node:fs"
import { readKeys } from "../../core/config-zone.ts"
import { deleteBranch } from "../../lib/cleanup/delete-branch.ts"
import { closeRechecked, closeTerminal, exitedTab, holderRows, idleShellVerdict, orcaTerminals } from "../../lib/cleanup/idle-shells.ts"
import { lookAt } from "../../lib/cleanup/last-look.ts"
import { bundle, bundlesLocal, restoreCommand } from "../../lib/cleanup/orphan-bundle.ts"
import { appendHistory, loadOrphans, RELEASED, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import { liveRepoMain, noteRemoved, pendingRemoved } from "../../lib/cleanup/orphan-removed.ts"
import { loopPresent } from "../../lib/cleanup/orphan-repos.ts"
import type { Entries, RemovedCause } from "../../lib/cleanup/orphans.schema.ts"
import { allWorkers, LookupError, rowHandles, sessionBase } from "../../lib/cleanup/ownership.ts"
import { commitOnRemote, fetchRemoteHeads, onRemoteBranch, REMOTE_HEADS } from "../../lib/cleanup/temp-commits.ts"
import { dropTempRecord } from "../../lib/cleanup/temp-records.ts"
import { loadConfig } from "../../lib/config.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { inside, realPath } from "../../lib/fs.ts"
import { git } from "../../lib/git.ts"
import { github } from "../../lib/github/port.ts"
import { oneLine } from "../../lib/output.ts"
import { NO_LIMIT_MS, run } from "../../lib/proc.ts"
import { cwdHolders } from "../../lib/process.ts"
import { shQuote } from "../../lib/py.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import type { StepContext, StepState } from "./context.ts"
import { collectOrphans, countsAsOwn, ownCandidates, RECENT_OUTPUT_MS, unread, type Target } from "./orphan-collect.ts"
import { forgetLookups, isAncestor, openHeadsNow } from "./prs.ts"
import type { Pr } from "./shared.ts"
import { releaseDispatches } from "./terminals.ts"
import { removeWorktree } from "./worktrees.ts"
import { folderDoubt } from "../../lib/folder-place.ts"

// 한 차례에 저장소 하나에서 지우는 수. 판정에 결함이 있을 때 한 번에 모두 잃지 않게 한다. 근거는 설계의 "한 차례의 상한" 이 갖는다
export const DELETE_LIMIT = 5
// 삭제를 새로 시작할 수 있는 시간. 뒤의 정리 단계와 다음 틱을 늦추지 않게 한다
export const DELETE_WINDOW_MS = 120_000
// 빈 셸을 닫은 뒤 그 셸이 끝나기를 기다리는 시간(초)
const IDLE_GRACE = 10

// 이 대상을 남긴다. blocked 면 지우려다 막힌 것이라 기록에 적는다. 거짓이면 판정이 달라졌거나 조회하지 못한 것이다
class Kept extends Error {
  readonly blocked: boolean
  constructor(reason: string, blocked = false) {
    super(reason)
    this.blocked = blocked
  }
}

// 이 저장소에서 더 지우지 않는다
class Stopped extends Error {}

type Job = { ctx: StepContext; state: StepState; base: string; entries: Entries }

// 지우지 않는 이유. 지워도 되면 null 이다. 설정이 틀렸거나 읽지 못하면 지우지 않는다
export function deletionOff(repo: string): string | null {
  // 폴더를 정하지 못하면 띄운 기록이 비어 보여 살아 있는 worker 의 것을 지울 수 있다
  const doubt = folderDoubt(repo)
  if (doubt !== null) return doubt
  try {
    return readKeys(loadConfig(repo), "cleanup", ["orphan"]).orphan?.delete === false ? "설정 cleanup.orphan.delete 가 false 다" : null
  } catch (e) {
    return `설정 cleanup.orphan 을 읽지 못했다: ${oneLine((e as Error).message)}`
  }
}

// 열린 PR 을 캐시 없이 다시 본다. 이름이 확실하지 않은 PR 은 커밋 관계로 이 브랜치의 것인지 가린다
function openPrNow(repo: string, base: string, target: Target): void {
  if (!target.heads.length) return
  const open = openHeadsNow(repo)
  if (!open) throw new Kept("열린 PR 을 다시 읽지 못했다")
  for (const { branch, tip } of target.heads) {
    for (const [name, exact] of ownCandidates(repo, base, branch)) {
      if (!open.has(name)) continue
      if (exact) throw new Kept(`열린 PR 이 있다: ${name}`)
      const query = { state: "open", head: name, fields: "number,headRefName,state,headRefOid,isCrossRepository", limit: 100 } as const
      const found = github().pulls.list(query, { cwd: repo, cache: false, refresh: true, repoFromCwd: true })
      if (!found.ok || !Array.isArray(found.value)) throw new Kept("열린 PR 을 다시 읽지 못했다")
      for (const pr of found.value as Pr[]) {
        const belongs = countsAsOwn(repo, tip, pr, exact)
        if (belongs === "own") throw new Kept(`열린 PR 이 있다: ${name}`)
        if (belongs === "unknown") throw new Kept(`열린 ${unread(repo, pr)}`)
      }
    }
  }
}

// 직전 확인. 판정 때와 다르거나 지우면 안 되면 던진다. 파일 상태를 가장 늦게 읽게 GitHub 와 메인을 먼저 본다.
// 돌려주는 값은 다른 저장소에서 지운 것을 알릴 메인이다
async function confirm({ ctx, base }: Job, target: Target): Promise<string | null> {
  const { repo, args } = ctx
  const off = deletionOff(repo)
  if (off) throw new Stopped(off)
  if (target.saves.some((save) => save.local) && !bundlesLocal(repo)) throw new Kept("이 컴퓨터에만 있는 커밋이 있고 설정 cleanup.orphan.bundle_local 이 꺼졌다")
  const main = args.otherRepo ? mainOf(repo) : null
  forgetLookups()
  openPrNow(repo, base, target)
  const { path, branch, tip, temp } = target
  const collected = await collectOrphans({
    repo,
    base,
    allWorkers: () => allWorkers(),
    only: path === null ? { branch } : { path },
    recheck: { tip, refs: target.refs },
    missingAsBranch: args.otherRepo,
    skipVerify: args.otherRepo,
    cutBefore: () => temp?.cut ?? [],
  })
  if (!collected.ok) throw new Kept(collected.reason)
  const now = collected.targets.find((one) => one.key === target.key)
  if (!now) throw new Kept("판정한 대상이 그 자리에 없다")
  if (now.verdict.kind !== "delete") throw new Kept(now.verdict.reasons.join(", "))
  if (target.releaseGrace === "skip" && now.releaseGrace === "wait") throw new Kept(RELEASED)
  if (now.branch !== branch || now.tip !== tip) throw new Kept("판정한 뒤 끝 커밋이 바뀌었다")
  if (!now.fingerprint || now.fingerprint !== target.fingerprint) throw new Kept("판정한 뒤 내용이 바뀌었다")
  if (temp) {
    if (temp.finished && !now.temp?.finished) throw new Kept("생성 기록의 끝나는 조건이 풀렸다")
    // 새로 끊긴 dispatch 는 곧 이어 띄울 수 있어 하루를 다시 세야 한다
    if (!temp.cut || !now.temp?.cut || now.temp.cut.some((id) => !temp.cut!.includes(id))) throw new Kept("판정한 뒤 끊긴 dispatch 가 생겼다")
  }
  if (args.otherRepo) stopIfLoop(repo)
  return main
}

// 확인하는 사이 그 저장소의 루프가 켜졌으면 그 루프가 맡는다
function stopIfLoop(repo: string): void {
  const present = loopPresent(repo)
  if (present) throw new Stopped(present)
}

// 지운 것을 알릴, 살아 있는 메인. 없으면 null 이다. 조회하지 못하면 알릴 수 있는지 몰라 지우지 않는다
function mainOf(repo: string): string | null {
  try {
    pendingRemoved(repo)
    return liveRepoMain(repo)
  } catch (e) {
    throw new Stopped(`지운 것을 알릴 메인 코디네이터를 확인하지 못했다: ${oneLine((e as Error).message)}`)
  }
}

type Archive = { file: string; refs: string[]; cause: RemovedCause }

// 기준에 없는 커밋을 보관하고 그 파일을 돌려준다. 보관할 것이 없으면 null 이다. 보관하지 못하면 던진다.
// 판정 때 원격에 있던 커밋은 원격을 새로 받아 아직 있는지 다시 본다. 근거가 된 원격 브랜치가 그사이 지워졌을 수 있다
function archive({ ctx, base }: Job, { branch, tip, saves }: Target): Archive | null {
  if (!saves.length) return null
  const { repo, args } = ctx
  const failed = fetchRemoteHeads(repo)
  if (failed) throw new Kept(failed)
  const fresh = `${REMOTE_HEADS}${base}`
  const left = saves.filter(({ sha }) => isAncestor(repo, sha, fresh) !== true)
  if (!left.length) return null
  for (const { sha, ref, local } of left) {
    if (local) continue
    // 브랜치의 끝은 판정처럼 원격의 브랜치만 근거로 삼는다
    const seen = ref.startsWith("refs/heads/") ? onRemoteBranch(repo, sha) : commitOnRemote(repo, sha)
    if (seen.on === null) throw new Kept(seen.why)
    if (!seen.on) throw new Kept(`판정한 뒤 원격에서 커밋 ${sha.slice(0, 12)} 이 사라졌다`)
  }
  // 끝 커밋이 squash 머지로 들어간 브랜치면 그 커밋은 기준에 없다. 되살리는 명령이 git 의 정리 뒤에도 돌게 함께 담는다
  const own = left.some((save) => save.ref === `refs/heads/${branch}`)
  const all = own || isAncestor(repo, tip, fresh) === true ? left : [{ sha: tip, ref: `refs/heads/${branch}`, local: false }, ...left]
  const done = bundle(repo, args.trash, `${tip.slice(0, 12)}-${branch}`, all, fresh)
  // 휴지통에 쓸 수 없는 것처럼 저절로 풀리지 않는 까닭일 수 있어 막힌 것으로 적는다
  if ("why" in done) throw new Kept(`지우기 전에 커밋을 보관하지 못했다: ${done.why}`, true)
  return { file: done.file, refs: all.map((save) => save.ref), cause: left.some((save) => save.local) ? "local" : own ? "remote" : "base" }
}

const WHY: Record<RemovedCause, string> = {
  base: "주인이 없고 커밋이 모두 기준 브랜치에 있다",
  remote: "주인이 없고 커밋이 모두 원격에 있다",
  local: "주인이 없고 이 컴퓨터에만 있는 커밋을 보관했다",
}

function cwdUsers(path: string): string[] {
  const found = cwdHolders(path)
  if (!found.ok) throw new Kept(found.error)
  return found.holders.map((h) => String(h.pid))
}

// 그 워크트리의 Orca 빈 셸을 닫고 프로세스가 빠지기를 기다린다
async function closeShells(path: string, log: (line: string) => void): Promise<void> {
  const all = orcaTerminals()
  if (all === null) throw new Kept("터미널 목록 조회 실패")
  const here = all.filter((t) => typeof t.worktreePath === "string" && inside(realPath(t.worktreePath), path)).map((t) => ({ ...t, worktreePath: path }) as Record<string, unknown>)
  const users = cwdUsers(path)
  if (!here.length) {
    if (users.length) throw new Kept("그 경로를 쓰는 프로세스가 있다")
    return
  }
  const now = Date.now()
  const open = here.filter((t) => !exitedTab(t))
  if (open.some((t) => typeof t.lastOutputAt !== "number" || now - t.lastOutputAt < RECENT_OUTPUT_MS)) throw new Kept("최근 1시간 안에 출력이 있는 터미널이 있다")
  const holders = holderRows(users)
  if (holders === null) throw new Kept("프로세스 조회 실패")
  const live = (await allWorkers()).filter((row) => LIVE_DISPATCH.has(String(row.dispatchStatus)))
  const verdict = idleShellVerdict({ path, terminals: here, holders, claimed: new Set(live.flatMap((row) => [...rowHandles(row)])) })
  if ("keep" in verdict) throw new Kept(verdict.keep)
  if (holders.length !== open.length) throw new Kept("그 경로를 쓰는 셸 수가 터미널 수와 다르다")
  const kept = closeRechecked(verdict, (handle) => {
    if (!closeTerminal(handle)) throw new Kept(`빈 셸 터미널을 닫지 못했다: ${handle}`, true)
    log(`주인 없음 빈 셸 터미널 닫음 ${handle} (${path})`)
  })
  if (kept) throw new Kept(kept)
  for (let waited = 0; cwdUsers(path).length; waited++) {
    if (waited >= IDLE_GRACE) throw new Kept("터미널을 닫은 뒤에도 그 경로를 쓰는 프로세스가 남았다", true)
    run(["sleep", "1"])
  }
}

function lookNow(repo: string, path: string, missing: boolean): string {
  const look = lookAt(repo, path, missing)
  if (!look.ok) throw new Kept(look.reason)
  return look.value
}

// look 은 마지막 확인을 시작하기 전에 읽은 값이다(lib/cleanup/last-look.ts)
async function dropWorktree({ ctx }: Job, { path, tip, branch, releaseGrace }: Target, missing: boolean, look: string): Promise<void> {
  const { repo, args, log } = ctx
  if (missing) {
    if (existsSync(path!)) throw new Kept("없던 워크트리 폴더가 다시 생겼다")
    if (look !== lookNow(repo, path!, true)) throw new Kept("마지막 확인 뒤에 등록에 남은 커밋의 기록이 바뀌었다")
    // 폴더 없이 남은 등록 하나만 지운다. prune 은 옮긴 저장소에서 되살릴 다른 등록까지 지운다
    const done = git(repo, ["-c", "status.showUntrackedFiles=all", "worktree", "remove", path!], { timeoutMs: NO_LIMIT_MS })
    if (done.code !== 0) throw new Kept(oneLine(done.stderr) || "워크트리 등록을 지우지 못했다", true)
    log(`주인 없음 등록 지움 ${path} (${branch})`)
    return
  }
  // 이 명령은 프로세스가 끝나기를 오래 기다린다. 하나도 없을 때만 부른다
  if (cwdUsers(path!).length) throw new Kept("그 경로를 쓰는 프로세스가 있다")
  const given = [
    path!,
    "--skip-event",
    "--merged-head",
    tip,
    "--look",
    look,
    "--keep-ignored",
    ...(args.otherRepo ? ["--other-repo"] : []),
    ...(args.notMain === undefined ? [] : ["--not-main", args.notMain]),
  ]
  const done = await removeWorktree(given, args.removeTimeoutSec, releaseGrace === "skip")
  const said = (done.out || done.err).split("\n").filter(Boolean)
  // 지운 뒤에 시간을 넘긴 것은 지운 것이다
  if (done.code !== 0 && existsSync(path!)) {
    const why = oneLine(said.at(-1) ?? `종료 코드 ${done.code}`)
    // `남김:` 은 터미널의 주인, 남김 표시, 마지막 확인 뒤의 변화를 보고 남긴 것이고, 그 밖은 지우지 못한 것이다
    throw new Kept(why, !why.startsWith("남김:"))
  }
  // 워크트리를 지웠다는 줄은 settle 이 브랜치와 함께 한 번 낸다
  for (const line of said) if (!line.startsWith("removed ")) log(`  ${line}`)
}

// 지웠다. 뒷일이 실패해도 지운 것은 되돌리지 않고 나머지를 이어 간다
async function settle({ ctx, state, entries }: Job, target: Target, missing: boolean, left: string | null, main: string | null, kept: Archive | null): Promise<void> {
  const { repo, log } = ctx
  const { key, path, branch, tip, temp } = target
  const cause = kept?.cause ?? (temp ? "remote" : "base")
  const reason = left ? `${WHY[cause]}, 브랜치 남김: ${left}` : WHY[cause]
  // 남은 브랜치는 되살릴 것이 없다
  const refs = (kept?.refs ?? []).filter((ref) => !left || ref !== `refs/heads/${branch}`)
  const restore = [
    ...(kept && refs.length ? [restoreCommand(repo, kept.file, refs)] : []),
    ...(branch && !left && !refs.includes(`refs/heads/${branch}`) ? [`git -C ${shQuote(repo)} branch ${shQuote(branch)} ${tip}`] : []),
  ].join(" && ")
  const attempt = (what: string, act: () => void) => {
    try {
      act()
    } catch (e) {
      log(`주인 없음 ${what} 실패 ${key} (끝 커밋 ${tip}): ${oneLine((e as Error).message)}`)
    }
  }
  log(`주인 없음 지움 ${key}${path && branch ? ` (브랜치 ${branch})` : ""}: 끝 커밋 ${tip}${kept ? `, 보관 ${kept.file}` : ""}${left ? `, 브랜치 남김: ${left}` : ""}`)
  if (path && !missing) {
    state.report.removed.push(path)
    state.report.skipped = state.report.skipped.filter((one) => realPath(one.path) !== path)
  }
  const at = new Date().toISOString()
  attempt("이력 적기", () => appendHistory(repo, [{ at, event: "deleted", key, branch, tip, reason, path, ...(restore && { restore }), ...(kept && { bundle: kept.file }) }]))
  if (main) attempt("알림 적기", () => noteRemoved(repo, { at, path, branch, tip, reason, ...(left && { branch_left: true }), ...(restore && { restore }) }))
  attempt("기록 고치기", () => {
    if (temp?.record) dropTempRecord(repo, temp.record.name)
    delete entries[key]
    const counted = loadOrphans(repo).removed ?? { base: 0, remote: 0, local: 0, restore: [] }
    saveEntries(repo, entries, { removed: { ...counted, [cause]: counted[cause] + 1, restore: [...counted.restore, ...(kept && restore ? [restore] : [])] } })
  })
  if (!target.lost.length) return
  try {
    releaseDispatches(
      (await allWorkers()).filter((row) => target.lost.includes(String(row.dispatchId))),
      true,
      log,
      "",
    )
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    log(`주인 없음 dispatch ${target.lost.join(", ")} 를 반납하지 못했다: ${e.message}`)
  }
}

async function deleteOne(job: Job, target: Target): Promise<void> {
  const { ctx, base } = job
  const { repo, args, log } = ctx
  const { path, branch, tip } = target
  // 폴더가 사라진 워크트리는 워크트리 없는 브랜치의 키를 쓴다(orphan-collect.ts 의 missingAsBranch)
  const missing = path !== null && target.key !== path
  const session = path && !missing ? sessionBase(path) : ""
  if (session) throw new Kept(session)

  await confirm(job, target)
  if (path && !missing) {
    const verdict = await fire("before-cleanup", { worktree: path, branch }, { repo, base, run: args.otherRepo ? null : args.run, out: log })
    if (verdict.result !== "pass" && verdict.result !== "none") throw new Kept(`저장소 핸들러 거부${verdict.reason ? ` (${oneLine(verdict.reason)})` : ""}`, true)
  }
  await confirm(job, target)
  // 보관하지 못하면 셸도 닫지 않는다. 이 뒤에 생긴 커밋은 아래의 확인이 끝 커밋과 지문으로 알아본다
  const kept = archive(job, target)
  // 유예를 건너뛴 작업의 터미널이 새로 보이면 직전 확인에서 멈춘다.
  if (path && !missing && target.releaseGrace !== "skip") await closeShells(path, log)
  // 확인이 보지 못한 뒤의 변화는 지우는 쪽이 이 값으로 알아본다. 그래서 확인보다 먼저 읽는다
  const look = path ? lookNow(repo, path, missing) : ""
  const main = await confirm(job, target)

  if (path) await dropWorktree(job, target, missing, look)
  const done = branch ? deleteBranch(repo, branch, tip) : null
  const left = done && done.kind !== "deleted" && done.kind !== "gone" ? done.reason : null
  // 브랜치만 있던 대상이면 지운 것이 없다
  if (left && !path) throw new Kept(left, done!.kind === "refused")
  await settle(job, target, missing, left, main, kept)
}

// 오래 막힌 것이 다른 것의 차례를 막지 않게, 시도한 적이 없는 것과 오래전에 시도한 것부터 본다
function ordered(targets: readonly Target[], entries: Entries): Target[] {
  const at = (text: string | undefined) => (text ? Date.parse(text) : 0)
  return [...targets].sort((a, b) => {
    const [x, y] = [entries[a.key], entries[b.key]]
    return at(x?.tried_at) - at(y?.tried_at) || at(x?.would_delete_at) - at(y?.would_delete_at)
  })
}

// 지울 예정인 대상을 상한과 기한 안에서 지운다. entries 는 방금 저장한 기록이고, 지우거나 막힐 때마다 고쳐 저장한다
export async function deleteOrphans(ctx: StepContext, state: StepState, base: string, targets: readonly Target[], entries: Entries): Promise<void> {
  const { repo, args, log } = ctx
  const job: Job = { ctx, state, base, entries }
  const start = Date.now()
  const until = Math.min(args.until ?? Infinity, start + DELETE_WINDOW_MS)
  const queue = ordered(targets, entries)
  let deleted = 0
  for (const [i, target] of queue.entries()) {
    if (deleted >= DELETE_LIMIT) return log(`주인 없음 다음 차례로 넘김: 한 차례에 ${DELETE_LIMIT}개까지 지운다. ${queue.length - i}개가 남았다`)
    const now = Date.now()
    // 늘 기한에 걸리는 저장소도 줄어들게, --at-least-one 이면 하나를 지울 때까지는 이어 간다
    if (now >= until && !(args.atLeastOne && deleted === 0 && now < start + DELETE_WINDOW_MS)) {
      return log(args.otherRepo ? `ORPHAN-DEFERRED ${repo}: 기한이 지나 ${queue.length - i}개를 다음 차례로 넘긴다` : `주인 없음 다음 차례로 넘김: 기한이 지났다. ${queue.length - i}개가 남았다`)
    }
    try {
      await deleteOne(job, target)
      deleted += 1
    } catch (e) {
      if (e instanceof Stopped) return log(`주인 없음 삭제 멈춤: ${e.message}`)
      const reason = oneLine((e as Error).message)
      log(`주인 없음 지우지 않음 ${target.key}: ${reason}`)
      const entry = entries[target.key]
      if (!entry) continue
      entry.tried_at = new Date().toISOString()
      // 뜻밖의 오류도 지우지 못한 것이다. 조회 실패는 다음 차례에 풀릴 수 있어 적지 않고, 앞에 막혔던 까닭도 지운다
      delete entry.blocked
      if (e instanceof Kept ? e.blocked : !(e instanceof LookupError)) entry.blocked = reason
      saveEntries(repo, entries)
    }
  }
}
