// `orch cleanup discard` 가 하나를 버릴 때의 판정, 미리 보기, 지문, 삭제. discard.ts 와 discard-ended.ts 가 함께 쓴다.
// 조건과 삭제 순서는 docs/features/orch/orphan-cleanup/design.md 의 "명령" 이 갖는다.
// 버리면 안 되는 이유는 Refused 로 던진다. 출력은 명령의 표준 출력에 바로 쓴다.

import { createHash } from "node:crypto"
import { statSync } from "node:fs"
import { deleteBranch } from "../../lib/cleanup/delete-branch.ts"
import { closeRechecked, closeTerminal, holderRows, idleShellVerdict, orcaTerminals } from "../../lib/cleanup/idle-shells.ts"
import { lookAt } from "../../lib/cleanup/last-look.ts"
import { otherRepos } from "../../lib/cleanup/nested-repos.ts"
import { CHECKS, type CheckName } from "../../lib/cleanup/orphan-judge.ts"
import { appendHistory, loadEntries, saveEntries, withOrphanLock } from "../../lib/cleanup/orphan-record.ts"
import { allWorkers, LookupError, rowHandles, type WorkerRow } from "../../lib/cleanup/ownership.ts"
import { sideCommits } from "../../lib/cleanup/side-commits.ts"
import { commitOnRemote, fetchRemoteHeads } from "../../lib/cleanup/temp-commits.ts"
import { dropTempRecord } from "../../lib/cleanup/temp-records.ts"
import { worktreeRefs } from "../../lib/cleanup/worktree-refs.ts"
import { fire } from "../../lib/coordinator/events.ts"
import { realPath } from "../../lib/fs.ts"
import { git as gitIn } from "../../lib/git.ts"
import { github } from "../../lib/github/port.ts"
import { withNext } from "../../lib/help/next.ts"
import { NO_LIMIT_MS, run } from "../../lib/proc.ts"
import { cwdHolders } from "../../lib/process.ts"
import { LIVE_DISPATCH } from "../../lib/worker/workers.ts"
import { rewrittenInto, stoppedContent } from "../remove-worktree.ts"
import { collectOrphans, countsAsOwn, hiddenFiles, ownCandidates, statusEntries, unread, type Target } from "./orphan-collect.ts"
import { forgetLookups, hasCommit, isAncestor, lookupOf } from "./prs.ts"
import type { Pr } from "./shared.ts"
import { releaseDispatches } from "./terminals.ts"

// 빈 셸을 닫은 뒤 그 셸이 끝나기를 기다리는 시간(초)
const IDLE_GRACE = 10
// 버리는 폴더 줄에 이름을 적는 수
const DROPPED_SHOWN = 10

const out = (line: string) => process.stdout.write(`${line}\n`)
const err = (line: string) => process.stderr.write(`${line}\n`)
const git = (repo: string, ...args: string[]) => gitIn(repo, args, { timeoutMs: NO_LIMIT_MS })
const rows = (text: string) => text.split("\n").filter(Boolean)

export class Refused extends Error {}

export type Where = { path: string } | { branch: string }

type WorktreeLoss = { repos: string[]; refs: { name: string; sha: string; line: string }[]; side: { sha: string; line: string }[] }

// content 는 멈춘 git 작업의 내용(stoppedContent). loss 는 워크트리와 함께 사라지는 저장소와 refs, 브랜치 밖의 커밋이다.
export type Seen = Target & { content: string | null; loss: WorktreeLoss | null }

export function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

// 지금 상태를 새로 읽는다. 버리면 안 되는 이유가 있으면 Refused 를 던진다.
// workers 는 모든 Run 의 worker 행이다. 여럿을 미리 볼 때만 cached(allWorkers) 를 넘기고, 지울 때는 늘 새로 읽는다
export async function inspect(repo: string, base: string, where: Where, workers: () => Promise<WorkerRow[]> = allWorkers, lossSeen?: WorktreeLoss): Promise<Seen> {
  forgetLookups()
  const branch = "branch" in where ? where.branch : git(where.path, "branch", "--show-current").stdout.trim()
  // 브랜치가 없으면 임시 워크트리다. 브랜치를 지우지 않으므로 기준과 열린 PR 의 base 를 보지 않는다
  if (branch === base || branch.startsWith("release/")) throw new Refused(`기준 브랜치와 release/* 는 버리지 않는다: ${branch}`)
  const bases = branch ? lookupOf(repo).openBases() : new Set<string>()
  if (!bases) throw new Refused("열린 PR 의 base 를 읽지 못했다")
  if (bases.has(branch)) throw new Refused(`열린 PR 의 base 브랜치다: ${branch}`)
  const collected = await collectOrphans({ repo, base, allWorkers: workers, only: where, skipUnseen: true })
  if (!collected.ok) throw new Refused(collected.reason)
  const target = collected.targets[0]
  if (!target) throw new Refused(branch ? "대상을 찾지 못했다" : "리뷰나 검증 워크트리는 대상이 아니다. 끝나면 orch cleanup sweep 이 지운다")
  if (target.verdict.kind === "owned" || target.verdict.kind === "marked") throw new Refused(target.verdict.reasons.join(", "))
  const names = Object.keys(CHECKS) as CheckName[]
  const stopped = names.flatMap((name) => {
    const check = target.checks[name]
    if (check?.state === "unknown") return target.stuck.includes(check.reason) ? [] : [check.reason]
    // 남은 작업(work)은 사람이 버리겠다고 한 것이라 막지 않는다
    return check?.state === "block" && CHECKS[name] !== "work" ? [check.reason] : []
  })
  const missing = names.filter((name) => !target.checks[name])
  if (stopped.length) throw new Refused([...new Set(stopped)].join(", "))
  if (target.temp?.unread) throw new Refused(target.temp.unread)
  if (missing.length) throw new Refused(`확인하지 않은 것이 있다: ${missing.join(", ")}`)
  // 지문이 없으면 다 읽지 못한 것이다. 남은 작업에 가려져 위에서 걸리지 않았을 수 있다
  if (!target.fingerprint) throw new Refused(`내용을 모두 읽지 못했다${target.checks.commits?.state === "pass" ? "" : ` (${target.checks.commits?.reason})`}`)
  // 위의 기준과 열린 PR 의 base 확인은 처음 읽은 브랜치로 했다
  if (target.branch !== branch) throw new Refused("워크트리의 브랜치가 바뀌었다. 다시 실행한다")
  const content = target.path ? stoppedContent(target.path) : { value: null }
  if ("failed" in content) throw new Refused(withNext(`멈춘 git 작업의 내용을 읽지 못했다 (${content.failed})`, "같은 명령을 다시 실행한다"))
  const loss = target.path ? (lossSeen ?? worktreeLoss(repo, base, target.path, !!target.temp)) : null
  return { ...target, content: content.value, loss }
}

type Emit = (line: string) => void

function listed(emit: Emit, title: string, items: string[]): void {
  if (!items.length) return
  emit(`${title} ${items.length}개:`)
  // 이름을 보지 못한 것이 지워지지 않게 모두 낸다
  for (const item of items) emit(`  ${item}`)
}

// 이름만으로 버리는 판단이 틀렸으면 지우기 전에 알 수 있게 폴더를 한 줄로 낸다
function droppedLine(emit: Emit, dirs: string[]): void {
  if (!dirs.length) return
  const shown = dirs.slice(0, DROPPED_SHOWN).map((dir) => `${dir}/`)
  const rest = dirs.length - shown.length
  emit(`다시 만들 수 있어 버리는 폴더: ${shown.join(", ")}${rest ? ` 외 ${rest}개` : ""}`)
}

// 미리 보기에 낼 git 출력. 읽지 못한 것을 "사라질 것이 없다" 로 보이지 않게 거부한다
export function shown(what: string, dir: string, ...args: string[]): string {
  const done = git(dir, ...args)
  if (done.code !== 0) throw new Refused(withNext(`${what}을 읽지 못했다 (${done.stderr.trim().split("\n")[0]})`, "같은 명령을 다시 실행한다"))
  return done.stdout
}

// 미리 보기에 적을 커밋의 짧은 해시와 제목을 읽는다.
function commitLine(repo: string, sha: string, what: string): string {
  return shown(what, repo, "log", "-1", "--format=%h %s", sha).trimEnd()
}

function worktreeLoss(repo: string, base: string, path: string, temp: boolean): WorktreeLoss {
  const nested = otherRepos(path)
  if (!nested.ok) throw new Refused(nested.reason)
  const own = worktreeRefs(repo, path, false)
  if (!own.ok) throw new Refused(own.reason)
  const refs = own.refs.map(({ name, sha, type }) => ({
    name,
    sha,
    line: type === "commit" ? commitLine(repo, sha, `워크트리 전용 ref ${name} 의 커밋`) : `${sha.slice(0, 12)} (${type})`,
  }))
  // 임시 워크트리의 HEAD 기록은 collectOrphans 의 원격에 없는 커밋에서 이미 읽는다.
  if (temp) return { repos: nested.found, refs, side: [] }
  let fetchError: string | null | undefined
  const kept = (sha: string) => {
    if (isAncestor(repo, sha, `refs/remotes/origin/${base}`) === true) return { on: true as const }
    if (fetchError === undefined) fetchError = fetchRemoteHeads(repo)
    return fetchError === null ? commitOnRemote(repo, sha) : { on: null, why: fetchError }
  }
  const side = sideCommits(repo, path, kept, (sha, tips) => rewrittenInto(repo, sha, tips))
  if (side.unread) throw new Refused(side.unread)
  return {
    repos: nested.found,
    refs,
    side: side.lost.map((sha) => ({ sha, line: commitLine(repo, sha, "브랜치 밖에서 만든 커밋") })),
  }
}

// 미리 보기를 확인했다는 값. 임시 워크트리는 미리 보기의 내용이 원격의 상태로도 달라지므로 그것을 섞는다.
// 멈춘 git 작업이 있으면 그 내용도 섞는다. 이름이 같은 다른 작업으로 바뀐 것을 모르고 지우지 않으려는 것이다.
// 유예를 세는 지문에 넣으면 조회 결과나 작업의 내용이 달라질 때마다 하루를 다시 센다
export function confirmation({ fingerprint, temp, autostash, stuck, checks, droppedDirs, content, loss }: Seen): string {
  const hasLoss = loss && (loss.repos.length || loss.refs.length || loss.side.length)
  if (!temp && content === null && !hasLoss) return fingerprint
  const seen: unknown[] = temp ? [fingerprint, temp.left, temp.rest, autostash.length ? autostash : null, stuck, checks.changes, droppedDirs] : [fingerprint]
  if (content !== null) seen.push(content)
  if (hasLoss) seen.push({ repos: loss.repos, refs: loss.refs.map(({ name, sha }) => [name, sha]), side: loss.side.map(({ sha }) => sha) })
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex").slice(0, 16)
}

// 무엇이 사라지는지 한 줄씩 낸다
export function describe(repo: string, base: string, target: Seen, emit: Emit): void {
  const { temp, autostash, loss } = target
  const remoteLines = (shas: string[]) => shas.map((sha) => commitLine(repo, sha, "원격에 없는 커밋"))
  const commits = temp ? remoteLines(temp.left) : rows(shown("기준에 없는 커밋", repo, "log", "--format=%h %s", `origin/${base}..refs/heads/${target.branch}`))
  const unchecked = temp ? remoteLines(temp.rest) : []
  const status = target.path ? shown("커밋 안 된 파일", target.path, "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none") : ""
  const flagged = target.path ? shown("status 에 안 보이게 표시한 파일", target.path, "ls-files", "-v", "-z") : ""
  const name = temp ? `${target.path} (임시 워크트리${temp.record ? `, ${temp.record.reason}` : ""})` : target.path ? `${target.path} (브랜치 ${target.branch})` : `브랜치 ${target.branch}`
  emit(`버릴 대상: ${name}, 끝 커밋 ${target.tip.slice(0, 12)}`)
  for (const reason of target.stuck) emit(`확인할 수 없는 것: ${reason}`)
  if ((temp || target.stopped) && target.checks.changes?.state === "block") emit(`남은 작업: ${target.checks.changes.reason}`)
  if (target.sequence) listed(emit, `멈춘 ${target.sequence.name} 의 차례`, target.sequence.steps)
  listed(emit, temp ? "원격에 없는 커밋" : "기준에 없는 커밋", commits)
  listed(emit, "원격에 있는지 확인하지 못한 커밋", unchecked)
  if (loss) {
    if (loss.repos.length) emit(`안에 든 다른 git 저장소 ${loss.repos.length}개: ${loss.repos.map((dir) => `${dir}/`).join(", ")}. 그 안의 커밋이 원격에 있는지는 보지 않았다`)
    listed(
      emit,
      "워크트리 전용 ref",
      loss.refs.map(({ name, line }) => `${name} ${line}`),
    )
    listed(
      emit,
      "브랜치 밖에서 만든 커밋",
      loss.side.map(({ line }) => line),
    )
  }
  // 빈 값도 치워 둔 변경이 있다는 뜻이라, 아래에서 읽지 못해 거부하게 둔다
  for (const stash of autostash) {
    // 둘째 부모는 index 다. git add 한 뒤 작업 파일만 되돌린 변경은 거기에만 있다
    const changed = (to: string) => rows(shown("멈춘 작업이 치워 둔 변경", repo, "-c", "core.quotePath=false", "diff", "--name-only", `${stash}^1`, to))
    emit(`멈춘 작업이 치워 둔 변경: autostash ${stash}`)
    listed(emit, "치워 둔 파일", [...new Set([...changed(stash), ...changed(`${stash}^2`)])])
  }
  if (target.path) {
    listed(
      emit,
      "커밋 안 된 파일",
      statusEntries(status).map((entry) => entry.line),
    )
    listed(emit, "status 에 안 보이게 표시한 파일", hiddenFiles(flagged))
    listed(emit, "함께 지워지는 남길 무시 파일", target.keptIgnored)
    droppedLine(emit, target.droppedDirs)
  }
}

function pause(): void {
  const done = run(["sleep", "1"])
  if (done.code !== 0) throw new Error(`sleep 1 이 종료 코드 ${done.code} 로 끝났다: ${done.stderr.trim()}`)
}

function cwdUsers(path: string): number[] {
  const found = cwdHolders(path)
  if (!found.ok) throw new Refused("cwd 프로세스 조회 실패")
  return found.holders.map((h) => h.pid)
}

// 그 워크트리의 Orca 빈 셸을 닫고 프로세스가 빠지기를 기다린다
async function closeShells(path: string): Promise<void> {
  const all = orcaTerminals()
  if (all === null) throw new Refused("터미널 목록 조회 실패")
  const terminals = all.map((t) => (typeof t.worktreePath === "string" ? { ...t, worktreePath: realPath(t.worktreePath) } : t))
  if (!terminals.some((t) => t.worktreePath === path)) {
    if (cwdUsers(path).length) throw new Refused("그 경로를 쓰는 프로세스가 있다")
    return
  }
  const holders = holderRows(cwdUsers(path).map(String))
  if (holders === null) throw new Refused("프로세스 조회 실패")
  const live = (await allWorkers()).filter((row) => LIVE_DISPATCH.has(String(row.dispatchStatus)))
  const verdict = idleShellVerdict({ path, terminals, holders, claimed: new Set(live.flatMap((row) => [...rowHandles(row)])) })
  if ("keep" in verdict) throw new Refused(verdict.keep)
  const done = closeRechecked(verdict, (handles) => {
    for (const handle of handles) {
      if (!closeTerminal(handle)) throw new Refused(`터미널을 닫지 못했다: ${handle}`)
      out(`빈 셸 터미널 닫음 ${handle}`)
    }
  })
  if ("keep" in done) throw new Refused(done.keep)
  for (let waited = 0; cwdUsers(path).length; waited++) {
    if (waited >= IDLE_GRACE) throw new Refused("터미널을 닫은 뒤에도 그 경로를 쓰는 프로세스가 남았다")
    pause()
  }
}

function unchanged(target: Seen, confirm: string): Seen {
  if (confirmation(target) !== confirm) throw new Refused("미리 본 뒤 내용이 바뀌었다. --confirm 없이 다시 보고 확인한다")
  return target
}

function readLastLook(repo: string, path: string): string {
  const look = lookAt(repo, path)
  if (!look.ok) throw new Refused(look.reason)
  return look.value
}

// 삭제 직전에는 캐시 없이 열린 PR 을 다시 본다. 읽지 못했거나 이 브랜치의 것인지 모르는 PR 이 있어도 남긴다.
// 임시 워크트리는 거기 띄운 worker 의 브랜치를 본다. 생성 기록의 PR 은 inspect 가 늘 캐시 없이 조회한다
function freshOpenPr(repo: string, base: string, target: Target): void {
  const asked = target.heads.flatMap(({ branch, tip }) => ownCandidates(repo, base, branch).map(([name, exact]) => ({ name, exact, tip })))
  for (const { name, exact, tip } of asked) {
    const query = { state: "open", head: name, fields: "number,headRefName,state,headRefOid,isCrossRepository", limit: 100 } as const
    const found = github().pulls.list(query, { cwd: repo, cache: false, refresh: true, repoFromCwd: true })
    if (!found.ok || !Array.isArray(found.value)) throw new Refused("열린 PR 을 다시 읽지 못했다")
    const open = (found.value as Pr[]).filter((pr) => pr.state === "OPEN").map((pr) => ({ pr, belongs: countsAsOwn(repo, tip, pr, exact) }))
    if (open.some(({ belongs }) => belongs === "own")) throw new Refused(`열린 PR 이 있다: ${name}`)
    const unsure = open.find(({ belongs }) => belongs === "unknown")?.pr
    if (unsure) {
      const fetch = hasCommit(repo, String(unsure.headRefOid ?? ""))
        ? "얕은 클론이면 `git fetch --unshallow` 로 이력을 받고"
        : `\`git fetch origin refs/pull/${unsure.number}/head\` 가 되는지 확인하고`
      throw new Refused(withNext(`열린 ${unread(repo, unsure).replace(/^(PR #\d+)/, `$1(${name})`)}. 이 브랜치의 것인지 몰라 지우지 않는다`, `${fetch} 같은 명령을 다시 실행한다`))
    }
  }
}

// 지운 뒤에 기록을 쓰지 못하는 일이 없게 먼저 읽어 본다
function readableRecord(repo: string): void {
  try {
    loadEntries(repo)
  } catch (e) {
    throw new Refused(`주인 없는 대상 기록을 읽지 못한다: ${(e as Error).message.split("\n")[0]}`)
  }
}

function record(repo: string, target: Target, deleted: boolean): void {
  try {
    appendHistory(repo, [
      {
        at: new Date().toISOString(),
        event: "discarded",
        key: target.key,
        branch: target.branch,
        tip: target.tip,
        reason: [...target.verdict.reasons, ...(deleted ? [] : ["브랜치 남김"])].join(", "),
        path: target.path,
        ignored: target.keptIgnored,
      },
    ])
    if (target.temp?.record) dropTempRecord(repo, target.temp.record.name)
    const entries = loadEntries(repo)
    delete entries[target.key]
    if (deleted && target.branch) delete entries[`branch:${target.branch}`]
    saveEntries(repo, entries)
  } catch (e) {
    // 지우기는 끝났다. 남은 뒷일(이벤트, dispatch 반납)은 이어 간다
    err(`cleanup discard: 기록을 쓰지 못했다 (끝 커밋 ${target.tip}): ${(e as Error).message}`)
  }
}

// 지운 워크트리를 저장소 핸들러에 알린다. 지우기는 끝났으므로 실패해도 결과를 바꾸지 않는다
export async function announce(repo: string, base: string, removed: string[], skipped: { path: string; reason: string }[] = []): Promise<void> {
  try {
    await fire("after-cleanup", { removed, skipped }, { repo, base, run: null, out })
  } catch (e) {
    err(`cleanup discard: after-cleanup 을 내지 못했다: ${(e as Error).message}`)
  }
}

export type RemoveSteps = {
  // 지문 말고 더 볼 것. 저장소 핸들러를 부르기 전과 지우기 직전에 부르고, 지우면 안 되면 Refused 를 던진다
  recheck?: (target: Seen) => void
  // 워크트리를 지운 뒤에 한 번 부른다
  removed: (path: string) => Promise<void>
}

// 지문이 confirm 과 같을 때만 하나를 지운다. 막히면 Refused 를 던진다. 돌려주는 값은 종료 코드다
export async function remove(repo: string, base: string, where: Where, confirm: string, { recheck = () => {}, removed: announced }: RemoveSteps): Promise<number> {
  readableRecord(repo)
  const again = async () => unchanged(await inspect(repo, base, where), confirm)
  let target = await again()
  const path = target.path
  recheck(target)
  if (path) {
    const verdict = await fire("before-cleanup", { worktree: path, branch: target.branch }, { repo, base, run: null, out })
    if (verdict.result !== "pass" && verdict.result !== "none") throw new Refused("저장소 핸들러 거부")
    await again()
    await closeShells(path)
    // 원격 조회를 끝내고 파일을 읽는다. 그동안 전용 ref 나 HEAD 기록이 바뀌었는지도 확인한다.
    freshOpenPr(repo, base, target)
    recheck(target)
    const before = readLastLook(repo, path)
    const loss = worktreeLoss(repo, base, path, !!target.temp)
    target = unchanged(await inspect(repo, base, where, allWorkers, loss), confirm)
    if (readLastLook(repo, path) !== before) throw new Refused("지우기 직전에 워크트리의 저장소나 Git 기록이 바뀌었다. 다시 보고 확인한다")
    // --force 한 번은 남김 표시(lock)한 워크트리를 지우지 않는다
    const removed = git(repo, "worktree", "remove", "--force", path)
    if (removed.code !== 0) throw new Refused(removed.stderr.trim().split("\n")[0])
    out(`removed ${path}`)
  } else freshOpenPr(repo, base, target)
  const done = target.temp ? null : deleteBranch(repo, target.branch, target.tip)
  // 다른 실행이 먼저 지웠어도 버리려던 것은 없어졌다. 임시 워크트리는 지울 브랜치가 없다
  const deleted = done === null || done.kind === "deleted" || done.kind === "gone"
  if (done === null) out(`HEAD 였던 커밋 ${target.tip}`)
  else if (done.kind === "deleted") out(`deleted branch ${target.branch} (${target.tip})`)
  else out(done.kind === "gone" ? `브랜치 이미 없음 ${target.branch}` : `브랜치 남김 ${target.branch}: ${done.reason}`)

  record(repo, target, deleted)

  if (path) await announced(path)
  if (target.lost.length) {
    try {
      releaseDispatches(
        (await allWorkers()).filter((row) => target.lost.includes(String(row.dispatchId))),
        true,
        out,
        "",
      )
    } catch (e) {
      if (!(e instanceof LookupError)) throw e
      err(`cleanup discard: dispatch ${target.lost.join(", ")} 를 반납하지 못했다: ${e.message}`)
    }
  }
  return deleted ? 0 : 1
}

// 루프의 판정과 겹치지 않게 잠금을 잡고 지운다
export async function locked(repo: string, work: () => Promise<number>): Promise<number> {
  const done = await withOrphanLock(repo, work)
  if (!done) throw new Refused("다른 실행이 주인 없는 대상을 판정하고 있다. 잠시 뒤 다시 한다")
  return done.value
}
