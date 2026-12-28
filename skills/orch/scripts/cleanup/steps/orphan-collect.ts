// 주인 없는 워크트리와 브랜치를 판정할 값을 모은다. 읽기만 한다(origin 의 기준 브랜치 fetch 는 한다. 임시 워크트리나 기준에 없는 커밋이 있으면 origin 의 브랜치를 전용 자리에도 받는다).
// 대상은 주 checkout 을 뺀 브랜치 워크트리와, 어느 워크트리도 쓰지 않는 로컬 브랜치, 임시 워크트리다. 기준, release/*, 열린 PR 의 base 는 뺀다.
// 임시 워크트리는 브랜치 없는 워크트리에서 리뷰와 검증 워크트리(worktrees.ts 가 지운다)를 뺀 나머지다. 커밋은 기준이 아니라 원격에 있는지 본다(lib/cleanup/temp-commits.ts).
// develop, staging 처럼 오래 쓰는 브랜치와 저장소의 기본 브랜치도 뺀다(prs.ts 의 longLivedReason). 사람이 이름을 준 확인(only)은 빼지 않는다.
// 조건은 docs/features/orch/orphan-cleanup/design.md 의 "삭제 조건" 이 갖고, 우선순위는 lib/cleanup/orphan-judge.ts 가 갖는다.
// 조회에 실패한 확인은 모름이다. 주인이나 표시가 확인되면 그 대상의 나머지 확인은 하지 않는다.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { peekFollowups } from "../../lib/advance/followups.ts"
import { classifyIgnored, ignoresFolder, inScratch, REBUILDABLE_DIRS, REBUILDABLE_FILE } from "../../lib/cleanup/disposable.ts"
import { finishedReclaims, orphanContainers, reclaimCandidates, sharedProjects, type Runner } from "../../lib/cleanup/docker.ts"
import { cleanupDockerRunner } from "../../lib/cleanup/docker-endpoint.ts"
import { lateReason } from "../../lib/cleanup/late-records.ts"
import { releaseGraceAt } from "../../lib/cleanup/orphan-record.ts"
import { brokenOwnerRecords } from "../../lib/cleanup/owner-records.ts"
import { nestedReposCheck } from "../../lib/cleanup/nested-repos.ts"
import { bundlesLocal, keptRef, type Save } from "../../lib/cleanup/orphan-bundle.ts"
import { closeHint, exitedTab, holderRows, idleShellVerdict, loginShell } from "../../lib/cleanup/idle-shells.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { block, CHECKS, judge, PASS, unknown, worst, type Check, type CheckName, type Checks, type Verdict } from "../../lib/cleanup/orphan-judge.ts"
import { blocker, listedTerminals, LookupError, rowHandles, workerWorktree, type WorkerRow } from "../../lib/cleanup/ownership.ts"
import { commitOnRemote, fetchRemoteHeads, lastMove, LEFT_MAX, localCommits, onRemoteBranch, type RemoteCheck } from "../../lib/cleanup/temp-commits.ts"
import { cutDispatches, endingOf, type Ending } from "../../lib/cleanup/temp-judge.ts"
import { tempRecordAt } from "../../lib/cleanup/temp-records.ts"
import type { TempRecord } from "../../lib/cleanup/temp-worktrees.schema.ts"
import { throwawayOf } from "../../lib/cleanup/throwaway.ts"
import { brokenVerifyRecord, verifyRecordAt } from "../../lib/cleanup/verify-records.ts"
import { sideCheck } from "../../lib/cleanup/side-commits.ts"
import { gitPlace, ownRefsCheck, worktreeRefs } from "../../lib/cleanup/worktree-refs.ts"
import { readKeys } from "../../core/config-zone.ts"
import { loadConfig } from "../../lib/config.ts"
import { inside, realPath } from "../../lib/fs.ts"
import { launchWaits, type LaunchWait } from "../../lib/launch/launch-queue.ts"
import { allLaunches } from "../../lib/launch/launched.ts"
import type { Launch } from "../../lib/launch/launched-workers.schema.ts"
import { relaunchHoldAt } from "../../lib/launch/relaunch-hold.ts"
import { cwdAll } from "../../lib/process.ts"
import { git as gitExact } from "../../lib/git.ts"
import { run } from "../../lib/proc.ts"
import { branchesOf } from "../../lib/spec/spec.ts"
import { heldDispatches, isLive } from "../../lib/worker/worker-state.ts"
import { rewrittenInto, stoppedGit, type StoppedGit } from "../remove-worktree.ts"
import { startedOutsideOrca } from "./processes.ts"
import { ensureCommit, hasCommit, isAncestor, longLivedReason, lookupOf, prCandidates, prList, sameChangesInBase, type Belongs } from "./prs.ts"
import { fetchBase, git, lines, readText, truthy, unquoteGit, type Pr, type Terminal } from "./shared.ts"
import { externalLaunched, launchedOwn } from "./terminals.ts"

// 이 시간 안에 출력이 있던 터미널은 사용 중이다
export const RECENT_OUTPUT_MS = 60 * 60 * 1000

// 임시 워크트리에만 있는 사실
export type TempFacts = {
  // 낡지 않은 생성 기록. 없거나 읽지 못하면 null
  record: TempRecord | null
  // 생성 기록의 PR 이나 dispatch 가 끝나, 모두 통과하면 하루를 기다리지 않는다
  finished: boolean
  // 이 워크트리에서 일하던, 끊기거나 실패한 dispatch(temp-judge.ts 의 cutDispatches). worker 목록을 읽지 못했으면 null
  cut: string[] | null
  // 지우면 되찾을 수 없는 커밋과, 원격에 있는지 확인하지 못한 커밋(temp-commits.ts 의 LocalCommits)
  left: string[]
  rest: string[]
  // 멈춘 git 작업에서 읽지 못한 것. 커밋 안 된 변경이 함께 있으면 판정은 남은 작업이라, 버리는 명령(discard)이 거부하게 따로 적는다
  unread: string | null
}

export type Target = {
  // 워크트리는 실경로, 브랜치는 `branch:<이름>`
  key: string
  path: string | null
  // 임시 워크트리면 빈 글이고 tip 은 HEAD 다
  branch: string
  tip: string
  // 임시 워크트리가 아니면 null
  temp: TempFacts | null
  // 열린 PR 을 찾은 브랜치와, 그 PR 이 자기 것인지 견준 커밋. 임시 워크트리는 거기 띄운 worker 의 브랜치다
  heads: { branch: string; tip: string }[]
  // 저절로 풀리지 않는 모름의 이유. 사람이 보고 버릴 수 있다(cleanup discard)
  stuck: string[]
  verdict: Verdict
  checks: Checks
  // 아래는 주인이나 표시가 확인되면 모으지 않는다
  ahead: number | null
  dirtyCount: number | null
  lastCommitAt: string | null
  keptIgnored: string[]
  // 이름으로 통째로 버리는 폴더
  droppedDirs: string[]
  // 멈춘 git 작업과, 그 작업이 치워 둔 변경의 커밋, 멈춘 cherry-pick 이나 revert 의 차례(remove-worktree.ts 의 StoppedGit).
  // 치워 둔 변경은 git stash list 에 나오지 않아 워크트리를 지우면 되찾기 어렵다
  stopped: StoppedGit["name"]
  autostash: string[]
  sequence: StoppedGit["sequence"]
  // 끊긴 dispatch. 이어 가거나 반납할 때 쓴다
  lost: string[]
  // 이 워크트리에만 있는 ref 와 그 커밋(lib/cleanup/worktree-refs.ts). 없으면 빈 글이다
  refs: string
  // 기준 브랜치에 없어 지우기 전에 보관할 커밋(lib/cleanup/orphan-bundle.ts). 브랜치의 끝과, 워크트리와 함께 사라지는 전용 ref 와 브랜치 밖의 커밋이다.
  // squash 머지처럼 같은 변경이 기준에 있는 끝 커밋과 임시 워크트리의 커밋은 넣지 않는다. 직전 확인(recheck)에서는 비어 있다
  saves: Save[]
  // 폴더가 사라진 워크트리의 커밋이 이 컴퓨터에만 있다고 확인되지 않았는지. 지우는 근거로는 쓰지 않고 하루 셈의 까닭을 가르는 데만 쓴다
  pushed: boolean
  fingerprint: string
  releaseGrace?: "wait" | "skip"
}

export type Collected = { ok: true; targets: Target[] } | { ok: false; reason: string }

export type CollectInput = {
  repo: string
  base: string
  allWorkers: () => Promise<WorkerRow[]>
  now?: number
  // 앞 판정에서 끊긴 것으로 본 dispatch. Orca 목록에서 사라져도 이어받아 끝난 것으로 보지 않게 함께 확인한다
  cutBefore?: (key: string) => readonly string[]
  // 이 대상만 본다(cleanup discard, orphan-delete.ts)
  only?: { path?: string; branch?: string }
  // 판정한 뒤 지우기 직전의 확인(orphan-delete.ts). only 와 함께 쓴다. 커밋이 어디에 있는지는 다시 묻지 않고 끝 커밋과 워크트리 전용 ref 가 판정 때와 같은지만 본다. 원격에만 있는 커밋은 orphan-delete.ts 가 보관하면서 새로 확인한다.
  // 오래 쓰는 브랜치는 only 여도 뺀다
  recheck?: { tip: string; refs: string }
  // 폴더가 사라진 워크트리의 브랜치를 워크트리 없는 브랜치의 조건으로 판정한다. prune 하지 않는 다른 저장소(--other-repo)에서 쓴다
  missingAsBranch?: boolean
  // 저장소 폴더 안의 `verify-` 워크트리를 건너뛴다. 쓰는 중인지 알 수 없는 다른 저장소(--other-repo)에서 쓴다
  skipVerify?: boolean
  // 안에 든 다른 저장소, 워크트리 전용 ref, 브랜치 밖의 커밋, 기준에 없는 커밋이 원격의 다른 브랜치에 있는지, 읽지 못한 주인 기록을 보지 않는다. 사람이 보고 버리는 discard 만 쓴다. 그 확인값과 거부하는 조건은 이것들에 달라지지 않는다
  skipUnseen?: boolean
}

type Listed = { path: string; branch: string; head: string; locked: string | null }

function listWorktrees(repo: string): Listed[] | null {
  const done = git(repo, "worktree", "list", "--porcelain")
  if (done.code !== 0) return null
  const items: Listed[] = []
  for (const line of lines(done.out)) {
    if (line.startsWith("worktree ")) items.push({ path: realPath(line.slice("worktree ".length)), branch: "", head: "", locked: null })
    const last = items.at(-1)
    if (!last) continue
    if (line.startsWith("branch refs/heads/")) last.branch = line.slice("branch refs/heads/".length)
    else if (line.startsWith("HEAD ")) last.head = line.slice("HEAD ".length)
    else if (line === "locked" || line.startsWith("locked ")) last.locked = unquoteGit(line.slice("locked ".length))
  }
  return items
}

// 읽기를 한 번만 하고, 실패하면 그 이유를 모름으로 돌려 쓴다
type Once<T> = () => { ok: true; value: T } | { ok: false; reason: string }

export function once<T>(what: string, read: () => T | null): Once<T> {
  let box: ReturnType<Once<T>> | null = null
  return () => {
    if (box) return box
    try {
      const value = read()
      box = value === null ? { ok: false, reason: `${what} 조회 실패` } : { ok: true, value }
    } catch (e) {
      box = { ok: false, reason: `${what} 조회 실패 (${(e as Error).message.split("\n")[0]})` }
    }
    return box
  }
}

async function attempt<T>(what: string, read: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  try {
    return { ok: true, value: await read() }
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    return { ok: false, reason: `${what} 조회 실패 (${e.message})` }
  }
}

function psRows(): Map<string, [string, string]> | null {
  const done = run(["ps", "-axo", "pid=,ppid=,command="])
  if (done.code !== 0) return null
  const rows = new Map<string, [string, string]>()
  for (const line of lines(done.stdout)) {
    const m = /^\s*(\S+)\s+(\S+)\s+(\S.*)$/.exec(line)
    if (m) rows.set(m[1], [m[2], m[3]])
  }
  return rows
}

// `-f` 로 주는 docker-compose-dev.yml, dev-compose.yml 같은 이름도 맞는다
const COMPOSE = /(^|\/)([^/]*[-_.])?compose([-_.][^/]*)?\.ya?ml$/

// 추적 파일이나 맨 위 폴더에 compose 파일이 있는지. 추적 파일 목록을 읽지 못하면 던진다
export function hasCompose(path: string): boolean {
  // -z 가 없으면 한글 경로가 따옴표로 감싸여 나와 이름이 맞지 않는다
  const tracked = git(path, "ls-files", "-z")
  if (tracked.code !== 0) throw new Error("추적 파일 목록을 읽지 못했다")
  const names = [...tracked.out.split("\0"), ...readdirSync(path)]
  return names.some((name) => COMPOSE.test(name))
}

// 없다고 확인한 것만 없는 것으로 본다. 읽지 못한 폴더는 뒤 확인이 실패해 모름이 된다
function isMissing(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined
  } catch {
    return false
  }
}

type Mark = (value: string) => void

// 지문에 파일의 크기와 수정 시각을 넣는다. 폴더 항목은 안의 파일마다 넣고, 안에 든 다시 만들 수 있는 것은 뺀다.
// 읽지 못하면 던져 그 대상이 모름이 된다. 파일이 아주 많을 수 있어 배열로 모으지 않는다
// ignored 는 걷기를 시작한 폴더가 무시되는지다. 무시되면 그 아래는 모두 무시되므로 git 에 다시 묻지 않는다
function stamp(path: string, rel: string, rebuildable: ReadonlySet<string>, mark: Mark, inner = false, ignored = false): void {
  let stat
  try {
    stat = lstatSync(join(path, rel))
  } catch (e) {
    // 폴더를 파일로 바꾸면 그 안이던 경로는 ENOTDIR 이다
    const code = (e as NodeJS.ErrnoException).code
    if (code !== "ENOENT" && code !== "ENOTDIR") throw e
    return mark(`${rel}:없음`)
  }
  if (!stat.isDirectory()) return inner && !inScratch(rel) && REBUILDABLE_FILE.test(basename(rel)) ? undefined : mark(`${rel}:${stat.size}:${stat.mtimeMs}`)
  const dir = rel.replace(/\/$/, "")
  const isIgnored = () => ignoresFolder(path, dir) === true
  if (inner && !inScratch(dir) && rebuildable.has(basename(dir)) && (ignored || isIgnored())) return
  const below = inner ? ignored : isIgnored()
  mark(`${dir}/`)
  for (const name of readdirSync(join(path, dir)).sort()) stamp(path, `${dir}/${name}`, rebuildable, mark, true, below)
}

// `ls-files -v -z` 에서 assume-unchanged(소문자)와 skip-worktree(S) 로 표시한 파일
export function hiddenFiles(out: string): string[] {
  return out
    .split("\0")
    .filter((line) => /^[a-zS] /.test(line))
    .map((line) => line.slice(2))
}

export function worktreeStatus(path: string) {
  return gitExact(path, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"])
}

// `status --porcelain -z` 의 경로. 이름 바꿈(R, C)은 옛 경로가 다음 항목이다
export function statusEntries(out: string): { line: string; path: string }[] {
  const parts = out.split("\0").filter(Boolean)
  const entries: { line: string; path: string }[] = []
  for (let i = 0; i < parts.length; i++) {
    entries.push({ line: parts[i], path: parts[i].slice(3) })
    if (/^[RC]|^.[RC]/.test(parts[i])) i++
  }
  return entries
}

export async function collectOrphans({
  repo,
  base,
  allWorkers,
  now = Date.now(),
  cutBefore = () => [],
  only,
  recheck,
  missingAsBranch = false,
  skipVerify = false,
  skipUnseen = false,
}: CollectInput): Promise<Collected> {
  const worktrees = listWorktrees(repo)
  if (!worktrees?.length) return { ok: false, reason: "git worktree 목록을 읽지 못했다" }
  const [main, ...others] = worktrees
  // short 는 같은 이름의 태그가 있으면 heads/ 를 붙인다
  const branches = git(repo, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")
  if (branches.code !== 0) return { ok: false, reason: "로컬 브랜치 목록을 읽지 못했다" }

  const excluded = (branch: string) => branch === base || branch.startsWith("release/") || ((!only || recheck !== undefined) && longLivedReason(repo, branch, base) !== null)
  const used = new Set(worktrees.map((w) => w.branch))
  // rebase 중인 워크트리는 detached 로 보이지만 그 브랜치를 쓰고 있다
  const rebasing = new Set<string>()
  for (const tree of others) {
    if (tree.branch) continue
    for (const dir of ["rebase-merge", "rebase-apply"]) {
      const at = git(tree.path, "rev-parse", "--path-format=absolute", "--git-path", `${dir}/head-name`)
      const name = at.code === 0 ? readText(at.out)?.trim() : null
      if (name?.startsWith("refs/heads/")) rebasing.add(name.slice("refs/heads/".length))
    }
  }

  let workersRead: ReturnType<typeof attempt<WorkerRow[]>> | null = null
  const readWorkers = () => (workersRead ??= attempt("worker 목록", allWorkers))
  const launches = once<Launch[]>("띄우기 기록", () => {
    // 읽지 못한 기록이 살아 있는 worker 의 자리를 가리킬 수 있어, 모든 대상의 주인을 모르는 것으로 본다
    const broken = skipUnseen ? [] : brokenOwnerRecords(repo)
    if (broken.length) throw new Error(`읽지 못한 기록이 있다: ${broken.join(", ")}`)
    return allLaunches(repo)
  })

  // 임시 워크트리로 볼지. 낡지 않은 검증 기록이 있는 것은 worktrees.ts 가 맡는다. 같은 경로를 worker 가 다시 썼으면 그 기록은 낡았다
  const isTemp = async (path: string): Promise<boolean> => {
    if (skipVerify && basename(path).startsWith("verify-") && inside(path, main.path)) return false
    // temp-add 로 만든 자리에 리뷰 worker 를 띄웠어도 생성 기록의 조건이 끝나기 전에는 지우지 않는다
    if (tempRecordAt(repo, path) !== "none") return true
    if (throwawayOf(repo, path) !== null) return false
    if (verifyRecordAt(repo, path) === null) return true
    const recorded = launches()
    if (recorded.ok && recorded.value.some((launch) => realPath(launch.worktree) === path)) return true
    const rows = await readWorkers()
    if (rows.ok && rows.value.some((row) => workerWorktree(row) === path)) return true
    // 검증 기록이 낡았는지 모른다. 대상에서 빼면 임시 워크트리로 적어 둔 시각이 지워진다
    if (!recorded.ok || !rows.ok) throw new Error(!recorded.ok ? recorded.reason : (rows as { reason: string }).reason)
    return false
  }
  type Candidate = { path: string | null; branch: string; locked: string | null; temp: boolean; problem?: string }
  const temps: Candidate[] = []
  for (const tree of others) {
    // 폴더 없이 등록만 남은 것은 판정하지 않는다
    if (tree.branch || (only && (only.path === undefined || tree.path !== realPath(only.path))) || isMissing(tree.path)) continue
    const candidate: Candidate = { path: tree.path, branch: "", locked: tree.locked, temp: true }
    try {
      if (await isTemp(tree.path)) temps.push(candidate)
    } catch (e) {
      temps.push({ ...candidate, problem: `어떤 워크트리인지 확인하지 못했다 (${(e as Error).message.split("\n")[0]})` })
    }
  }

  const local: Candidate[] = [
    ...others.filter((tree) => tree.branch && !excluded(tree.branch)).map((tree) => ({ path: tree.path, branch: tree.branch, locked: tree.locked, temp: false })),
    ...lines(branches.out)
      .filter((branch) => branch && !used.has(branch) && !excluded(branch))
      .map((branch) => ({ path: null, branch, locked: null, temp: false })),
  ].filter((c) => !only || (only.path !== undefined ? c.path === realPath(only.path) : c.branch === only.branch))
  // 볼 것이 없는 저장소에서는 gh 와 fetch 를 부르지 않는다
  if (!local.length && !temps.length) return { ok: true, targets: [] }
  const bases = local.length ? lookupOf(repo).openBases() : new Set<string>()
  const owned = local.filter((c) => bases?.has(c.branch) !== true)
  const candidates = [...owned, ...temps]
  if (!candidates.length) return { ok: true, targets: [] }

  if (owned.length) lookupOf(repo).prefetch(owned.flatMap((c) => prCandidates(repo, c.branch).map(([name]) => name)))

  const workers = await readWorkers()
  const terminals = await attempt("터미널 목록", listedTerminals)
  const waits = once<LaunchWait[]>("띄우기 대기 목록", () => launchWaits(repo))
  const followups = once("후속 검증 파일", () => peekFollowups(repo))
  const stashes = once<string[]>("stash 목록", () => {
    const done = git(repo, "stash", "list", "--format=%gs")
    return done.code === 0 ? lines(done.out) : null
  })
  const holders = once("프로세스", () => {
    const listed = cwdAll()
    return listed.ok ? listed.holders.map((h) => ({ pid: String(h.pid), cwd: h.cwd })) : null
  })
  const processes = once("프로세스", psRows)
  // 이름만 적으면 이름이 같은 태그를 받고 origin/<기준> 은 옛 커밋으로 남는다
  const fetched = once("origin fetch", () => (fetchBase(repo, base).code === 0 ? true : null))
  // 임시 워크트리나 기준에 없는 커밋이 있을 때만 부른다
  const heads = once("origin 의 브랜치", () => {
    const failed = fetchRemoteHeads(repo)
    if (failed) throw new Error(failed)
    return true
  })
  const config = once("설정", () => loadConfig(repo))
  const extraRebuildable = once("cleanup.orphan.rebuildable 설정", () => readKeys(loadConfig(repo), "cleanup", ["orphan"]).orphan?.rebuildable ?? [])
  // 대상마다 같은 docker 조회를 되풀이하지 않는다
  const selectedDocker = cleanupDockerRunner()
  const dockerMemo = new Map<string, ReturnType<Runner>>()
  const docker: Runner = (args) => {
    const key = JSON.stringify(args)
    let done = dockerMemo.get(key)
    if (!done) dockerMemo.set(key, (done = selectedDocker(args)))
    return done
  }

  const targets: Target[] = []
  for (const candidate of candidates) {
    const { path, branch } = candidate
    const tipOf = (name: string) => git(repo, "rev-parse", "--verify", "-q", `refs/heads/${name}^{commit}`).out
    const headOf = () => git(path!, "rev-parse", "--verify", "-q", "HEAD^{commit}").out
    const tip = candidate.temp ? headOf() : tipOf(branch)
    const outside = path !== null && !inside(path, realPath(dedicatedFolder(repo)))
    const missing = path !== null && isMissing(path)
    const releaseGrace = path !== null && !skipUnseen ? releaseGraceAt(repo, path) : "none"
    const checks: Checks = {}
    const target: Target = {
      // 그 저장소의 루프가 켜지면 등록을 prune 해 워크트리 없는 브랜치가 된다. 처음 본 시각이 이어지게 같은 키를 쓴다
      key: path === null || (missing && missingAsBranch) ? `branch:${branch}` : path,
      path,
      branch,
      tip,
      temp: candidate.temp ? { record: null, finished: false, cut: null, left: [], rest: [], unread: null } : null,
      heads: [],
      stuck: [],
      checks,
      verdict: { kind: "keep", unknown: true, reasons: [] },
      ahead: null,
      dirtyCount: null,
      lastCommitAt: null,
      keptIgnored: [],
      droppedDirs: [],
      stopped: null,
      autostash: [],
      sequence: null,
      lost: [],
      refs: "",
      saves: [],
      pushed: false,
      fingerprint: "",
      ...(releaseGrace !== "none" && { releaseGrace: "wait" as const }),
    }
    targets.push(target)
    const { temp, stuck } = target
    const settle = () => {
      target.verdict = judge(checks, { outside })
    }

    // 한 대상을 읽다 난 오류가 다른 대상의 판정을 막지 않는다. 그 대상은 모름이다
    try {
      const late = skipUnseen ? null : lateReason(repo, { path, branch })
      if (candidate.locked !== null) checks.mark = block(candidate.locked ? `남김 표시 (${candidate.locked})` : "남김 표시")
      else checks.mark = late === null ? PASS : block(late)

      const here: Terminal[] = !path || !terminals.ok ? [] : terminals.value.filter((t) => typeof t.worktreePath === "string" && inside(realPath(t.worktreePath), path))
      const records = launches()
      const recorded = records.ok ? records.value.filter((l) => (path ? realPath(l.worktree) === path : l.branch === branch)) : []
      const dispatches = new Set(recorded.map((l) => l.dispatch))
      let mine: WorkerRow[] = []
      if (!workers.ok) checks.liveWorker = unknown(workers.reason)
      else if (!records.ok) checks.liveWorker = unknown(records.reason)
      else {
        const handles = new Set<unknown>(here.map((t) => t.handle))
        const matched = attemptSync(() =>
          workers.value.filter((row) => {
            if (dispatches.has(String(row.dispatchId ?? ""))) return true
            if ([...rowHandles(row)].some((handle) => handles.has(handle))) return true
            const at = workerWorktree(row)
            return path !== null && at !== null && inside(at, path)
          }),
        )
        if (!matched.ok) checks.liveWorker = unknown(matched.reason)
        else {
          mine = matched.value
          if (temp) temp.cut = cutDispatches(repo, [...cutBefore(target.key), ...dispatches, ...mine.map((row) => String(row.dispatchId ?? "?"))], workers.value)
          const live = mine.filter(isLive)
          checks.liveWorker = live.length ? block(`살아 있는 dispatch (${live.map((row) => String(row.dispatchId ?? "?")).join(", ")})`) : PASS
        }
      }

      const held = heldDispatches(mine)
      const unsure = held.find((h) => h.kind === "unknown")
      checks.disconnect = unsure ? block(`끊김을 확인하지 못한 dispatch ${unsure.dispatch} (${unsure.detail})`) : PASS
      target.lost = held.filter((h) => h.kind === "lost").map((h) => h.dispatch)

      checks.launchWait = launchWaitCheck(repo, path, branch, waits, now)
      const agents = here.filter((t) => truthy(t.agentIdentity)).map((t) => t.handle)
      checks.agentTerminal = !path ? PASS : !terminals.ok ? unknown(terminals.reason) : agents.length ? block(`에이전트 터미널이 있다(${agents.join(", ")}). ${closeHint(agents)}`) : PASS

      // 여기까지에서 주인이나 표시가 확인되면 더 읽지 않는다
      if (Object.values(checks).some((check) => check?.state === "block")) {
        settle()
        continue
      }

      // 임시 워크트리에 worker 를 띄운 기록이 있으면 그 worker 가 브랜치를 놓은 것이라 그 브랜치의 PR 을 본다
      const names = temp ? [...new Set(recorded.flatMap((l) => (l.branch && l.branch !== base && !l.branch.startsWith("release/") ? [l.branch] : [])))] : [branch]
      target.heads = names.map((name) => ({ branch: name, tip: temp ? tipOf(name) || tip : tip }))
      const prs = joinPrs(target.heads.map((head) => openPrCheck(repo, base, head.branch, head.tip, bases === null)))
      const ending = path === null || missing ? null : recordCheck(repo, path, workers, stuck)
      const broken = temp && !ending && !mine.length && !recorded.length ? brokenVerifyRecord(repo, path!) : null
      if (broken) stuck.push(`읽지 못하는 검증 기록이 있다: ${broken}`)
      if (temp && ending) Object.assign(temp, { record: ending.record, finished: ending.finished })
      // 저절로 풀리지 않는 모름은 뒤에 둔다. 앞의 모름이 가려지면 사람이 확인하지 못한 채 버린다
      checks.openPr = worst(candidate.problem ? unknown(candidate.problem) : PASS, prs.check, ending?.check ?? PASS, broken ? unknown(stuck.at(-1)!) : PASS)
      const waiting = names.length ? followups() : ({ ok: true, value: [] } as const)
      if (!waiting.ok) checks.followup = unknown(waiting.reason)
      else {
        const numbers = new Set(prs.prs.map((pr) => Number(pr.number)))
        const due = waiting.value.find((f) => numbers.has(f.pr) && !f.done_at)
        // 이 브랜치의 것인지 모르는 PR 의 후속 검증도 끝나지 않았으면 없는 것으로 세지 않는다
        const unsure = prs.unsure.find((pr) => waiting.value.some((f) => f.pr === Number(pr.number) && !f.done_at))
        checks.followup = due ? block(`PR #${due.pr} 의 후속 검증 대기`) : unsure ? unknown(`후속 검증 대기인 ${unread(repo, unsure)}`) : PASS
      }
      if (checks.openPr.state === "block" || checks.followup.state === "block") {
        settle()
        continue
      }

      if (missing && !missingAsBranch) {
        checks.changes = unknown("워크트리 폴더가 없다. git worktree prune 을 실행한다")
        settle()
        continue
      }

      let seenMove: string | null = null
      let place = path
      if (temp) {
        // stash 는 저장소에 남아 워크트리를 지워도 사라지지 않는다
        checks.stash = PASS
        const got = recheck ? null : heads()
        if (!got) checks.commits = tipCheck(tip, recheck!.tip)
        else if (!got.ok) checks.commits = unknown(got.reason)
        else {
          const local = localCommits(repo, path!, temp.record?.on_remote ? temp.record.sha : null)
          Object.assign(temp, { left: local.left, rest: local.rest })
          seenMove = local.last
          const count = `${local.left.length}개${local.left.length === LEFT_MAX && local.rest.length ? " 이상" : ""}`
          checks.commits = local.left.length ? block(`원격에 없는 커밋 ${count}${local.unsure ? `. ${local.unsure}` : ""}`) : local.unsure ? unknown(local.unsure) : PASS
          if (local.stuck) stuck.push(local.unsure!)
        }
      } else {
        checks.stash = stashCheck(stashes, branch)
        checks.commits = recheck ? tipCheck(tip, recheck.tip) : commitsCheck(repo, base, branch, tip, prs, fetched)
        // 기준에 없는 커밋도 지금 원격의 브랜치에 있으면 잃지 않는다. 기준을 받지 못했으면 원격도 확인할 수 없다.
        // 폴더가 사라진 워크트리는 고친 파일이 없는지 알 수 없고, 옮긴 것이면 등록을 지웠을 때 git worktree repair 로 살릴 수 없어 지우지 않는다
        if (!recheck && !skipUnseen && checks.commits.state !== "pass" && tip && fetched().ok) {
          const got = heads()
          const seen: RemoteCheck = got.ok ? onRemoteBranch(repo, tip) : { on: null, why: got.reason }
          if (missing) target.pushed = seen.on !== false
          else if (seen.on === null) checks.commits = unknown(seen.why)
          else if (seen.on || (checks.commits.state === "block" && bundlesLocal(repo))) {
            target.saves.push({ sha: tip, ref: `refs/heads/${branch}`, local: !seen.on })
            checks.commits = PASS
          }
        }
        const ahead = git(repo, "rev-list", "--count", `origin/${base}..refs/heads/${branch}`)
        target.ahead = ahead.code === 0 ? Number(ahead.out) : null
      }
      if (path !== null && !skipUnseen) {
        const own = worktreeRefs(repo, path, missing)
        target.refs = own.ok ? own.refs.map(({ sha, name }) => `${sha} ${name}`).join("\n") : ""
        const kept = (sha: string): RemoteCheck => {
          if (!temp && isAncestor(repo, sha, `refs/remotes/origin/${base}`) === true) return { on: true }
          const got = heads()
          const seen: RemoteCheck = got.ok ? commitOnRemote(repo, sha) : { on: null, why: got.reason }
          if (temp || recheck || seen.on === null || (!seen.on && !bundlesLocal(repo))) return seen
          if (!target.saves.some((save) => save.ref === keptRef(sha))) target.saves.push({ sha, ref: keptRef(sha), local: !seen.on })
          return { on: true }
        }
        const same = recheck && (target.refs === recheck.refs ? PASS : unknown("판정한 뒤 이 워크트리에만 있는 ref 가 바뀌었다"))
        const ownCheck = !own.ok ? unknown(own.reason) : (same ?? ownRefsCheck(own.refs, kept))
        checks.commits = worst(checks.commits!, ownCheck)
        if (ownCheck.state === "block") target.pushed = false
        if (!temp) {
          place = gitPlace(repo, path, missing)
          seenMove = place ? lastMove(place) : ""
          // 직전 확인은 원격에 다시 묻지 않는다. 그 사이 HEAD 가 움직였으면 지문이 다르다
          if (place && !recheck) {
            const side = sideCheck(repo, place, kept, (sha, tips) => rewrittenInto(repo, sha, tips))
            checks.commits = worst(checks.commits, side)
            if (side.state === "block") target.pushed = false
          }
        }
      }
      const at = git(repo, "log", "-1", "--format=%ct", tip)
      target.lastCommitAt = at.code === 0 && Number(at.out) ? new Date(Number(at.out) * 1000).toISOString() : null

      const hash = createHash("sha256")
      const mark: Mark = (value) => void hash.update(value).update("\0")
      mark(tip)
      if (target.refs) mark(target.refs)
      if (!path || missing) {
        checks.terminals = checks.processes = checks.containers = checks.submodules = checks.changes = checks.ignored = checks.repos = PASS
        checks.nested = rebasing.has(branch) ? block("이 브랜치를 rebase 중인 워크트리가 있다") : PASS
      } else {
        const settings = config()
        // 사용 중. 파일 상태는 삭제 직전 확인에서 가장 늦게 읽어야 해서 이것을 먼저 본다. 여기서 실패해도 남은 작업은 읽는다
        try {
          checks.nested = worktrees.some((tree) => tree.path !== path && inside(tree.path, path)) ? block("안에 다른 워크트리가 있다") : PASS
          checks.terminals = await terminalCheck(repo, path, mine, here, terminals, holders, allWorkers, now)
          checks.processes = processCheck(path, here, holders, processes)
          if (!workers.ok || !settings.ok) checks.containers = unknown(!workers.ok ? workers.reason : (settings as { reason: string }).reason)
          else {
            const own = finishedReclaims(reclaimCandidates(repo, { worktree: path }), workers.value, () => true)
            checks.containers = orphanContainers(path, hasCompose(path), own, docker, { sharedProjects: sharedProjects(settings.value) })
          }
        } catch (e) {
          fail(checks, unknown(`확인하지 못했다 (${(e as Error).message.split("\n")[0]})`))
        }

        // 폴더를 모두 훑어 오래 걸리므로 파일 상태보다 먼저 본다
        checks.repos = skipUnseen ? PASS : nestedReposCheck(path)
        if (checks.repos.state === "block") mark(checks.repos.reason)

        // 커밋 안 된 변경
        // 첫 항목의 앞 공백이 잘리면 경로가 어긋나므로 trim 하지 않는 git 으로 읽는다
        const status = worktreeStatus(path)
        const flagged = gitExact(path, ["ls-files", "-v", "-z"])
        const entries = status.code === 0 ? statusEntries(status.stdout) : []
        const hidden = flagged.code === 0 ? hiddenFiles(flagged.stdout) : []
        target.dirtyCount = status.code === 0 ? entries.length : null
        checks.changes =
          status.code !== 0 || flagged.code !== 0
            ? unknown("커밋 안 된 변경을 확인하지 못했다")
            : entries.length
              ? block(`커밋 안 된 변경 ${entries.length}개`)
              : hidden.length
                ? block(`status 에 안 보이게 표시한 파일 ${hidden.length}개`)
                : PASS
        // rebase 나 bisect 중인 브랜치 워크트리도 브랜치 없이 보이고, 멈춘 동안 status 는 깨끗할 수 있다
        const stopped = stoppedGit(path)
        const left = checks.changes.state === "block" ? `${checks.changes.reason}, ` : ""
        const label = (name: string) => (name === "am" ? "git am" : name === "notes" ? "git notes merge" : name)
        const working = (name: string) => block(`${left}진행 중인 ${label(name)}${"notes" in stopped && stopped.notes && name !== "notes" ? `, ${label("notes")}` : ""}`)
        if (temp) {
          if ("failed" in stopped) temp.unread = `진행 중인 git 작업이 있는지 확인하지 못했다 (${stopped.failed})`
          else temp.unread = stopped.unread ?? stopped.notesUnread
          if ("failed" in stopped) checks.changes = worst(checks.changes, unknown(temp.unread!))
          else if (stopped.name) checks.changes = working(stopped.name)
          else if (stopped.unread) checks.changes = worst(checks.changes, unknown(stopped.unread))
        } else if ("failed" in stopped) checks.changes = worst(checks.changes, unknown(`진행 중인 git 작업이 있는지 확인하지 못했다 (${stopped.failed})`))
        else if (stopped.unread) checks.changes = unknown(stopped.unread)
        else if (stopped.name) checks.changes = working(stopped.sequence?.name ?? stopped.name)
        if (!("failed" in stopped)) {
          const { name, autostash, sequence, notesUnread } = stopped
          if (notesUnread) checks.changes = worst(checks.changes, unknown(notesUnread))
          Object.assign(target, { stopped: name, autostash, sequence })
          // 브랜치를 쥔 채 멈추고 남은 차례는 git 폴더에만 있다. 없을 때는 지문이 전과 같아야 세던 유예가 이어진다
          if (sequence) mark(JSON.stringify(sequence))
          // 임시 워크트리는 discard 의 확인값이 이 둘을 따로 섞는다
          if (!temp && name && (!sequence || autostash.length)) mark(JSON.stringify([name, autostash]))
        }

        // index 의 내용. `MM` 처럼 status 글자가 그대로인 변경과 서브모듈을 여기서 읽는다
        const staged = gitExact(path, ["ls-files", "--stage", "-z"])
        checks.submodules = submoduleCheck(path, staged)

        const extra = extraRebuildable()
        const ignored = extra.ok ? classifyIgnored({ worktree: path, main: main.path, rebuildable: extra.value }) : extra
        target.keptIgnored = ignored.ok ? ignored.keep : []
        target.droppedDirs = ignored.ok ? ignored.dropped : []
        checks.ignored = !ignored.ok ? unknown(ignored.reason) : ignored.keep.length ? block(`남길 무시 파일 ${ignored.keep.length}개`) : PASS
        mark(status.stdout)
        mark(staged.stdout)
        const rebuildable = new Set([...REBUILDABLE_DIRS, ...(extra.ok ? extra.value : [])])
        for (const list of [entries.map((e) => e.path), hidden, target.keptIgnored]) for (const rel of list) stamp(path, rel, rebuildable, mark)
      }
      let traced = true
      if (temp) {
        // GitHub 에 묻고 파일을 읽는 동안 커밋하고 돌아왔으면 그 커밋을 확인하지 않은 것이다. 그래서 가장 늦게 다시 읽는다
        const move = lastMove(path!)
        if ((seenMove !== null && move !== seenMove) || headOf() !== tip) checks.commits = unknown("확인하는 동안 HEAD 가 움직였다")
        traced = move !== "" || stuck.length > 0
        mark(move)
      } else {
        const mineStash = stashes()
        if (mineStash.ok) for (const title of mineStash.value) if (stashOf(title, branch)) mark(title)
        // 브랜치 밖에서 커밋하거나 커밋을 되돌리고 오면 끝 커밋이 같다. 그것도 쓴 것이다
        const move = place && !skipUnseen ? lastMove(place) : ""
        if (seenMove !== null && move !== seenMove) checks.commits = unknown("확인하는 동안 HEAD 가 움직였다")
        if (move) mark(move)
      }
      target.fingerprint = traced ? hash.digest("hex").slice(0, 16) : ""
      settle()
      if (
        releaseGrace === "recent" &&
        path &&
        !missing &&
        target.verdict.kind === "delete" &&
        !target.saves.length &&
        terminals.ok &&
        !here.length &&
        fetched().ok &&
        isAncestor(repo, tip, `refs/remotes/origin/${base}`) === true &&
        headOf() === tip &&
        processesAbsent(path, holders) &&
        orphanContainers(path, false, [], docker, { requireReadable: true }).state === "pass"
      )
        target.releaseGrace = "skip"
    } catch (e) {
      fail(checks, unknown(`확인하지 못했다 (${(e as Error).message.split("\n")[0]})`))
      settle()
    }
  }
  return { ok: true, targets }
}

function processesAbsent(path: string, holders: Once<{ pid: string; cwd: string }[]>): boolean {
  const listed = holders()
  return listed.ok && !listed.value.some((holder) => inside(holder.cwd, path))
}

function holdsFiles(dir: string): boolean {
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true && readdirSync(dir).length > 0
}

// `git worktree remove` 가 거절하는 조건보다 넓게 본다. --force 는 git 의 보호를 넘으므로 먼저 본다.
// 서브모듈 안에만 있는 커밋과 무시 파일은 바깥 status 에 나오지 않는다
function submoduleCheck(path: string, staged: { code: number; stdout: string }): Check {
  const dir = git(path, "rev-parse", "--absolute-git-dir")
  if (dir.code !== 0 || staged.code !== 0) return unknown("서브모듈을 확인하지 못했다")
  const byHand = "안의 커밋과 파일을 직접 확인해 옮긴 뒤 git worktree remove --force 로 지운다"
  const links = staged.stdout.split("\0").filter((row) => row.startsWith("160000 "))
  // 초기화하지 않은 서브모듈 폴더의 파일은 status 에 안 나오고 git 은 그 워크트리를 그냥 지운다. 그래서 `.git` 이 아니라 빈 폴더인지 본다
  const filled = links.map((row) => row.slice(row.indexOf("\t") + 1)).filter((rel) => holdsFiles(join(path, rel)))
  if (filled.length) return block(`서브모듈 폴더에 파일이 있다: ${filled.join(", ")}. ${byHand}`)
  // deinit 하거나 지운 서브모듈의 저장소는 이 워크트리의 git 폴더에 남는다
  const modules = join(dir.out, "modules")
  return existsSync(modules) && readdirSync(modules).length ? block(`워크트리의 git 폴더에 서브모듈 저장소가 남아 있다. ${byHand}`) : PASS
}

// 이미 확인한 값(특히 남은 작업)은 덮지 않고, 아직 못 읽은 확인에 실패를 넣는다. 모두 읽었으면 통과 하나를 바꾼다
function fail(checks: Checks, failed: Check): void {
  const names = Object.keys(CHECKS) as CheckName[]
  const slot = names.find((name) => !checks[name]) ?? names.find((name) => checks[name]?.state === "pass")
  if (slot) checks[slot] = failed
}

function attemptSync<T>(read: () => T): { ok: true; value: T } | { ok: false; reason: string } {
  try {
    return { ok: true, value: read() }
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    return { ok: false, reason: `worker 행 확인 실패 (${e.message})` }
  }
}

export function launchWaitCheck(repo: string, path: string | null, branch: string, waits: Once<LaunchWait[]>, now: number): Check {
  const listed = waits()
  if (!listed.ok) return unknown(listed.reason)
  for (const row of listed.value) {
    if (row.outcome) continue
    if (path && row.worktree === path) return block(`worker 띄우기 대기 중 (${row.id})`)
    if (!row.spec) continue
    const text = readText(row.spec)
    if (text === null) return unknown(`대기 중인 지시서를 읽지 못했다 (${row.id})`)
    if (branchesOf(text).includes(branch)) return block(`worker 띄우기 대기 중 (${row.id})`)
  }
  if (path && relaunchHoldAt(repo, path, now)) return block("다시 띄우기를 기다리는 중")
  return PASS
}

// PR 을 찾을 head 이름. upstream 이 기준이나 release 브랜치인 작업 브랜치는 그 이름의 PR 이 자기 것이 아니다
export function ownCandidates(repo: string, base: string, branch: string): [string, boolean][] {
  return prCandidates(repo, branch).filter(([name]) => name === branch || (name !== base && !name.startsWith("release/")))
}

// 그 PR 을 이 브랜치의 것으로 셀지. fork 의 PR 은 세지 않고, 확실하지 않은 이름은 끝 커밋이 조상 관계일 때만 센다.
// head 를 받지 못해 조상 관계를 모르면 unknown 이다. PR 상태와 상관없이 같고, 막을지는 부르는 쪽이 정한다
export function countsAsOwn(repo: string, tip: string, pr: Pr, exact: boolean): Belongs {
  if (truthy(pr.isCrossRepository)) return "other"
  ensureCommit(repo, pr)
  if (exact) return "own"
  const head = truthy(pr.headRefOid) ? String(pr.headRefOid) : ""
  const related = [isAncestor(repo, tip, head), isAncestor(repo, head, tip)]
  return related.includes(true) ? "own" : related.includes(null) ? "unknown" : "other"
}

// 이 브랜치의 것인지 모르는 PR 의 이유. 다음 회차가 다시 본다
export function unread(repo: string, pr: Pr): string {
  if (hasCommit(repo, String(pr.headRefOid ?? ""))) return `PR #${pr.number} 과 커밋 관계를 확인하지 못했다`
  return `PR #${pr.number} 의 head 를 받지 못했다`
}

// 그 브랜치의 PR 을 찾는다. upstream, branch.<b>.merge, 로컬 이름은 커밋이 달라도 세고, 이름 변형은 끝 커밋이 조상 관계일 때만 센다
// unsure 는 head 를 받지 못해 이 브랜치의 것인지 모르는 PR 이다
type OwnPrs = { check: Check; prs: Pr[]; unsure: Pr[]; failed: boolean }

function openPrCheck(repo: string, base: string, branch: string, tip: string, basesUnknown: boolean): OwnPrs {
  const prs: Pr[] = []
  const unsure: Pr[] = []
  let failed = basesUnknown
  for (const [name, exact] of ownCandidates(repo, base, branch)) {
    const listed = prList(repo, name)
    if (!listed.ok) {
      failed = true
      continue
    }
    for (const pr of listed.prs) {
      const belongs = countsAsOwn(repo, tip, pr, exact)
      if (belongs === "own") prs.push(pr)
      else if (belongs === "unknown") unsure.push(pr)
    }
  }
  const open = prs.find((pr) => pr.state === "OPEN")
  const maybe = unsure.find((pr) => pr.state === "OPEN")
  const check = open ? block(`열린 PR #${open.number}`) : failed ? unknown("PR 조회 실패") : maybe ? unknown(`열린 ${unread(repo, maybe)}`) : PASS
  return { check, prs, unsure, failed }
}

// 이름이 하나면 그 결과 그대로다
function joinPrs(found: OwnPrs[]): OwnPrs {
  return {
    check: worst(...found.map((one) => one.check)),
    prs: found.flatMap((one) => one.prs),
    unsure: found.flatMap((one) => one.unsure),
    failed: found.some((one) => one.failed),
  }
}

// `temp-add` 의 표식이 있는 워크트리의 끝나는 조건. 표식이 없으면 null 이다. 기다려도 풀리지 않는 이유는 stuck 에 더한다
function recordCheck(repo: string, path: string, workers: Awaited<ReturnType<typeof attempt<WorkerRow[]>>>, stuck: string[]): (Ending & { record: TempRecord | null }) | null {
  const record = tempRecordAt(repo, path)
  if (record === "none") return null
  if ("why" in record) {
    if (record.stuck) stuck.push(record.why)
    return { check: unknown(record.why), finished: false, record: null }
  }
  return { ...endingOf(repo, record, workers), record }
}

function stashOf(title: string, branch: string): boolean {
  return title.startsWith(`WIP on ${branch}:`) || title.startsWith(`On ${branch}:`)
}

function stashCheck(stashes: Once<string[]>, branch: string): Check {
  const listed = stashes()
  if (!listed.ok) return unknown(listed.reason)
  return listed.value.some((title) => stashOf(title, branch)) ? block("이 브랜치의 stash 가 있다") : PASS
}

// 판정한 커밋 그대로인지. 그렇다면 그 커밋이 기준이나 원격에 있다는 판정도 그대로다
function tipCheck(tip: string, judged: string): Check {
  return tip !== "" && tip === judged ? PASS : unknown("판정한 뒤 끝 커밋이 바뀌었다")
}

// 기준의 조상, 기준으로 MERGED 된 PR 의 head 에 포함, 또는 기준에서 같은 변경을 확인한 커밋만 통과한다.
function commitsCheck(repo: string, base: string, branch: string, tip: string, { prs, unsure, failed }: OwnPrs, fetched: Once<boolean>): Check {
  if (!tip) return unknown("끝 커밋을 읽지 못했다")
  const origin = fetched()
  if (!origin.ok) return unknown(origin.reason)
  const ancestor = (a: string, b: string) => git(repo, "merge-base", "--is-ancestor", a, b).code === 0
  if (ancestor(tip, `refs/remotes/origin/${base}`)) return PASS
  const merged = prs.filter((pr) => pr.state === "MERGED" && ancestor(tip, String(pr.headRefOid ?? "")))
  if (merged.some((pr) => pr.baseRefName === base)) return PASS
  const change = sameChangesInBase(repo, branch, base)
  if (change.kind === "same") return PASS
  if (change.kind === "unverified") return block(change.why)
  if (change.kind !== "missing") return unknown("base 에 없는 커밋을 확인하지 못했다")
  if (failed) return unknown("PR 조회 실패")
  if (merged.some((pr) => !truthy(pr.baseRefName))) return unknown("머지된 PR 의 base 를 읽지 못했다")
  // 받지 못한 head 가 이 커밋을 담고 있을 수 있다. 사람이 보고 버릴 수 있게 남은 작업으로 알리고 그 사정을 덧붙인다
  const lost = [...prs, ...unsure].find((pr) => pr.state === "MERGED" && !hasCommit(repo, String(pr.headRefOid ?? "")))
  return block(`base 에 없는 커밋이 있다${lost ? `(머지된 ${unread(repo, lost)})` : ""}`)
}

async function terminalCheck(
  repo: string,
  path: string,
  mine: WorkerRow[],
  here: Terminal[],
  terminals: { ok: boolean; reason?: string },
  holders: Once<{ pid: string; cwd: string }[]>,
  allWorkers: () => Promise<WorkerRow[]>,
  now: number,
): Promise<Check> {
  if (!terminals.ok) return unknown(String(terminals.reason))
  if (!here.length) return PASS
  const own = new Set([...launchedOwn(repo, mine, here, path), ...externalLaunched(repo, mine)])
  const owner = await blocker(path, own, allWorkers)
  if (owner) return owner.includes("실패") ? unknown(owner) : block(owner)
  const listed = holders()
  if (!listed.ok) return unknown(listed.reason)
  const rows = holderRows(listed.value.filter((h) => inside(h.cwd, path)).map((h) => h.pid))
  if (!rows) return unknown("프로세스 조회 실패")
  const verdict = idleShellVerdict({ path, terminals: here.map((t) => ({ ...t, worktreePath: path })), holders: rows })
  if ("keep" in verdict) return block(verdict.keep)
  // 셸이 끝난 탭은 더 쓸 수 없어 마지막 출력을 보지 않는다. 재부팅한 뒤 남은 탭에는 그 시각도 없다
  const open = here.filter((t) => !exitedTab(t))
  const silent = open.filter((t) => typeof t.lastOutputAt !== "number").map((t) => t.handle)
  if (silent.length) return unknown(`터미널의 마지막 출력 시각을 알 수 없다(${silent.join(", ")}). ${closeHint(silent)}`)
  const recent = open.filter((t) => now - (t.lastOutputAt as number) < RECENT_OUTPUT_MS).map((t) => t.handle)
  if (recent.length) return block(`최근 1시간 안에 출력이 있는 터미널이 있다(${recent.join(", ")}). ${closeHint(recent)}`)
  return PASS
}

// 쓰는 프로세스가 없거나, Orca 가 띄운 자식 없는 로그인 셸뿐이고 그 수가 끝난 탭을 뺀 터미널 수와 같아야 한다
function processCheck(path: string, here: Terminal[], holders: Once<{ pid: string; cwd: string }[]>, processes: Once<Map<string, [string, string]>>): Check {
  const listed = holders()
  if (!listed.ok) return unknown(listed.reason)
  const using = listed.value.filter((h) => inside(h.cwd, path))
  if (!using.length) return PASS
  const table = processes()
  if (!table.ok) return unknown(table.reason)
  const rows = table.value
  const parents = new Set([...rows.values()].map(([ppid]) => ppid))
  const cwds = new Map(using.map((h) => [h.pid, h.cwd]))
  const busy = using.filter((h) => !loginShell(rows.get(h.pid)?.[1] ?? "") || parents.has(h.pid) || startedOutsideOrca(h.pid, rows, cwds))
  if (busy.length) return block(`그 경로를 쓰는 프로세스 ${busy.length}개`)
  return using.length === here.filter((t) => !exitedTab(t)).length ? PASS : block("그 경로를 쓰는 셸 수가 터미널 수와 다르다")
}
