// 원격 브랜치 삭제:
//     지울 이름은 PR 의 head 브랜치, upstream, `branch.<b>.merge`, 로컬 이름이다. 이름마다 기준 브랜치, `release/*`,
//     오래 쓰는 브랜치와 저장소의 기본 브랜치(prs.ts 의 longLivedReason), 다른 열린 PR 의 base 는 지우지 않는다.
//     원격 끝점이 머지된 PR HEAD(PR 이 없으면 로컬 브랜치 끝점)와 다르면 그 뒤에 커밋이 더해진 것이므로 지우지 않는다.
//     확인한 끝점을 --force-with-lease 로 걸어 지운다. fork 에서 온 PR 의 head 이름은 쓰지 않는다.
//
//     --remote-branches 는 판정한 원격 끝점을 --force-with-lease 로 걸어 지운다. 기본은 미리 보기고 --apply 에서만 지운다.
//
//       차례  조건                                                         걸리면
//       1     읽지 못한 PR·Git·진행 중인 작업의 목록이 있다                 이 저장소의 원격 정리를 건너뛴다
//       2     이름을 공유하는 내 fork PR, 오래 쓰는 이름, 기준·기본 브랜치  남긴다
//       3     워크트리, 로컬 upstream, 작업 기록, 열린 PR 이 쓰는 이름      남긴다
//       4     내 PR 의 원격 끝점이 모든 PR head 와 다르다                   남긴다
//       5     닫힌 내 PR 의 남김 표시가 유효하거나 읽지 못했다              남긴다
//       6     원격 끝점과 같은 MERGED 또는 CLOSED PR 이 있다                지운다
//       7     PR 이력 없이 내 커밋으로만 작업한 7일 지난 브랜치다           기준 트리에 변경이 모두 있고 worker 의 커밋과 겹치지 않으면 지운다
//       8     나머지                                                      남긴다
//
//     내가 만든 닫힌 PR 은 작성자로 읽고, PR 이력이 없는지는 후보마다 작성자 제한 없이 모든 상태에서 그 이름을 조회한다.
//     작성자 목록이 잘렸을 수 있으면 삭제할 브랜치 이름으로 다시 읽어 예전 PR 의 남김 표시도 확인한다.
//     PR 이 없는 브랜치는 끝 커밋을 이 저장소에 보관한 뒤 지운다. 지운 이름, 끝 커밋과 복원 명령을 정리 기록에 적는다.
import { appendFileSync, statSync } from "node:fs"
import { realPath, savedText, saveText } from "../../lib/fs.ts"
import { git as gitExact, gitMayFind } from "../../lib/git.ts"
import { stateFile } from "../../lib/state-layout.ts"
import { withOwnerLock } from "../../lib/owner-lock.ts"
import { sendNotice } from "../../lib/coordinator/run-notice.ts"
import { unfinishedClouds } from "../../lib/cloud/records.ts"
import { isLive } from "../../lib/worker/worker-state.ts"
import { rowHandles, workerWorktree } from "../../lib/cleanup/ownership.ts"
import { branchesOf, branchUnreadable } from "../../lib/spec/spec.ts"
import { remoteKeepReason, remotePrState } from "../../lib/cleanup/remote-keep.ts"
import type { RemoteBranchDeletion } from "../../lib/cleanup/remote-branches-history.schema.ts"
import { parseRemoteBranchNotices } from "../../lib/cleanup/remote-branches-notified.schema.ts"
import { shQuote } from "../../lib/py.ts"
import { branchChangesRemain } from "../remove-worktree.ts"
import { queuedSpecPaths } from "./specs.ts"
import { brokenOwnerReason } from "../../lib/cleanup/owner-records.ts"
import { listedWorktrees } from "../../lib/cleanup/verify-records.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import type { PrListQuery } from "../../lib/github/types.ts"
import { github, jsonResult } from "../../lib/github/port.ts"
import { fetchBase, git, lines, readText } from "./shared.ts"
import { hasCommit, isAncestor, longLivedReason } from "./prs.ts"
import { isObject } from "../../core/json.ts"

// --remote-branches 가 읽는 닫힌 PR 의 필드. --state closed 는 MERGED 와 CLOSED 를 함께 준다
const CLOSED_FIELDS = "number,state,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt,body"
const CLOSED_PR_LIMIT = 100

const OPEN_PR_LIMIT = 1000
const MIN_AGE_SECONDS = 7 * 24 * 60 * 60
const TASK_BRANCH = /^(?:feat|feature|fix|bugfix|refactor|perf)\/.+/

type Deletion = { name: string; tip: string; pr?: ClosedPr }
type Unmerged = { name: string; tip: string; why: string }
type WorkerCommits = { heads: string[]; paths: string[] }

type ClosedPr = { body?: unknown; number: number; state: string; headRefName: string; headRefOid: string; baseRefName: string; isCrossRepository: boolean }

// `gh pr list` 의 JSON 목록. 실패하거나 목록이 아니면 이유 문자열이다
function ghList(repo: string, query: PrListQuery, apply: boolean): unknown[] | string {
  const done = jsonResult<unknown>(github().pulls.list(query, { cwd: repo, cache: !apply, refresh: apply, repoFromCwd: true }))
  if (!done.ok) return done.error
  if (Array.isArray(done.data)) return done.data
  const author = query.author === undefined ? "" : ` --author ${query.author}`
  return `gh pr list --state ${query.state}${author} --limit ${query.limit} --json ${query.fields} 의 출력이 목록이 아니다`
}

function isClosedPr(pr: unknown): pr is ClosedPr {
  return (
    isObject(pr) &&
    Number.isInteger(pr.number) &&
    (pr.state === "MERGED" || pr.state === "CLOSED") &&
    typeof pr.headRefName === "string" &&
    pr.headRefName !== "" &&
    typeof pr.headRefOid === "string" &&
    pr.headRefOid !== "" &&
    typeof pr.baseRefName === "string" &&
    typeof pr.isCrossRepository === "boolean"
  )
}

// 작성자마다 닫힌 PR 을 읽는다. 하나라도 실패하거나 형식이 다르면 이유 문자열이다
function closedPrs(repo: string, authors: string[], apply: boolean): { prs: ClosedPr[]; limited: boolean } | string {
  const prs: ClosedPr[] = []
  let limited = false
  for (const author of authors) {
    const listed = ghList(repo, { state: "closed", author, limit: CLOSED_PR_LIMIT, fields: CLOSED_FIELDS }, apply)
    if (typeof listed === "string") return listed
    limited ||= listed.length >= CLOSED_PR_LIMIT
    for (const pr of listed) {
      if (!isClosedPr(pr)) return `gh pr list --author ${author} 의 PR 형식이 다르다`
      prs.push(pr)
    }
  }
  return { prs, limited }
}

function completeClosedHistory(repo: string, name: string, ours: ClosedPr[], apply: boolean): ClosedPr[] | string {
  const listed = ghList(repo, { state: "closed", head: name, limit: CLOSED_PR_LIMIT, fields: CLOSED_FIELDS }, apply)
  if (typeof listed === "string") return listed
  const history = listed.filter(isClosedPr)
  if (listed.length >= CLOSED_PR_LIMIT || history.length !== listed.length || history.some((pr) => pr.headRefName !== name)) return `${name} 의 닫힌 PR 목록을 다 읽지 못했다`
  if (ours.some((one) => !history.some((pr) => pr.number === one.number && pr.headRefOid === one.headRefOid && pr.state === one.state))) {
    return `${name} 의 닫힌 PR 목록이 확인하는 사이 바뀌었다`
  }
  return history
}

// 원격 브랜치 이름에서 끝점으로
function remoteHeads(repo: string): Map<string, string> | string {
  const done = git(repo, "ls-remote", "--heads", "origin")
  if (done.code !== 0) return `git ls-remote 실패: ${done.err}`
  const heads = new Map<string, string>()
  for (const line of lines(done.out)) {
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+refs\/heads\/(\S+)$/.exec(line)
    if (!match || heads.has(match[2])) return "원격 브랜치 목록의 형식이 다르다"
    heads.set(match[2], match[1])
  }
  return heads
}

// 열린 PR 의 base 와 head 이름. 열린 PR 의 head 는 지우면 그 PR 이 닫히므로 함께 남긴다
// limit 만큼 읽혔으면 뒤가 잘렸을 수 있다. 잘린 목록으로는 열린 PR 의 base 와 head 를 지켜 주지 못한다
function openRefs(repo: string, apply: boolean): { bases: Set<string>; heads: Set<string> } | string {
  const listed = ghList(repo, { state: "open", limit: OPEN_PR_LIMIT, fields: "baseRefName,headRefName" }, apply)
  if (typeof listed === "string") return listed
  if (listed.length >= OPEN_PR_LIMIT) return `열린 PR 이 ${OPEN_PR_LIMIT} 개 이상이라 목록을 다 읽었는지 알 수 없다`
  const bases = new Set<string>()
  const heads = new Set<string>()
  for (const pr of listed) {
    if (!isObject(pr) || typeof pr.baseRefName !== "string" || typeof pr.headRefName !== "string") return "열린 PR 목록의 형식이 다르다"
    bases.add(pr.baseRefName)
    heads.add(pr.headRefName)
  }
  return { bases, heads }
}

// 남은 로컬 브랜치가 쓰는 원격 브랜치 이름에서 남길 이유로. worktreeBranches 는 정리 뒤 남은 워크트리의 브랜치다.
// 워크트리의 브랜치는 이름 자체와 upstream 을, 워크트리 없는 로컬 브랜치는 upstream 만 본다. 읽지 못하면 이유 문자열이다
function usedRemoteNames(repo: string, worktreeBranches: ReadonlySet<string>): Map<string, string> | string {
  const listed = git(repo, "for-each-ref", "--format=%(refname:short)%00%(upstream)", "refs/heads/")
  if (listed.code !== 0) return `로컬 브랜치를 읽지 못했다: ${listed.err}`
  const used = new Map([...worktreeBranches].map((name) => [name, "워크트리가 쓴다"]))
  const remote = "refs/remotes/origin/"
  for (const line of lines(listed.out)) {
    const [branch, upstream = ""] = line.split("\0")
    const name = upstream.startsWith(remote) ? upstream.slice(remote.length) : ""
    if (worktreeBranches.has(branch)) {
      used.set(branch, "워크트리가 쓴다")
      if (name) used.set(name, "워크트리가 쓴다")
    } else if (name && !used.has(name)) {
      used.set(name, "로컬 브랜치가 쓴다")
    }
  }
  return used
}

// 이 저장소의 대기열과 끝나지 않은 클라우드 기록이 쓰는 브랜치.
function queuedBranches(repo: string): Set<string> | string {
  try {
    const cloud = unfinishedClouds(repo)
    const branches = new Set(cloud.flatMap(({ branch, specBranch }) => [branch, specBranch].filter(Boolean)))
    for (const path of new Set(queuedSpecPaths(repo))) {
      const text = readText(path)
      if (text === null || branchUnreadable(text)) return `대기 중인 작업의 지시서에서 브랜치를 읽지 못했다: ${path}`
      const names = branchesOf(text)
      if (!names.length && !cloud.some((row) => realPath(row.spec) === path && row.specBranch)) return `대기 중인 작업의 지시서에 브랜치가 없다: ${path}`
      for (const name of names) branches.add(name)
    }
    return branches
  } catch (e) {
    return `대기 중인 작업의 지시서 목록을 읽지 못했다: ${(e as Error).message}`
  }
}

const workerGitEnv = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1" }

// PR 없는 브랜치의 끝 커밋과 비교할 HEAD 및 다른 작업 폴더를 모은다.
async function workerCommits({ repo, args, terminals }: StepContext): Promise<WorkerCommits | string> {
  const local = listedWorktrees(repo)
  if (!local?.length) return "이 저장소의 워크트리 HEAD 를 읽지 못했다"
  const localPaths = new Set(local.map(({ path }) => path))
  const terminalPaths = new Map(terminals.flatMap(({ handle, worktreePath }) => (typeof worktreePath === "string" && worktreePath ? [[handle, realPath(worktreePath)] as const] : [])))
  const paths = new Set<string>()
  try {
    for (const worker of (await args.allWorkers()).filter(isLive)) {
      const known = [workerWorktree(worker), ...[...rowHandles(worker)].map((handle) => terminalPaths.get(handle))]
      if (!known.some(Boolean)) return "진행 중인 worker 의 작업 폴더를 확인하지 못했다"
      for (const path of known) if (path && !localPaths.has(path)) paths.add(path)
    }
  } catch (e) {
    return `진행 중인 worker 목록을 읽지 못했다: ${(e as Error).message}`
  }
  const gitPaths: string[] = []
  for (const path of paths) {
    try {
      if (!statSync(path).isDirectory()) return `진행 중인 worker 의 작업 폴더를 읽지 못했다: ${path}`
    } catch {
      return `진행 중인 worker 의 작업 폴더를 읽지 못했다: ${path}`
    }
    const dir = gitExact(path, ["rev-parse", "--absolute-git-dir"], { env: workerGitEnv })
    if (dir.code === 0) gitPaths.push(path)
    // 끊어진 .git 파일이나 읽기 오류는 Git 저장소가 없는 폴더와 구분한다.
    else if (!dir.stderr.startsWith("fatal: not a git repository (or any ") || gitMayFind(path)) {
      return `진행 중인 worker 의 작업 폴더를 읽지 못했다: ${path}`
    }
  }
  return { heads: [...new Set(local.map(({ sha }) => sha))], paths: gitPaths }
}

function workerKeepReason(repo: string, tip: string, workers: WorkerCommits | string): string | null {
  if (typeof workers === "string") return workers
  for (const head of workers.heads) {
    if (head === tip) return "워크트리 HEAD 가 끝 커밋과 같다"
    const contains = isAncestor(repo, tip, head)
    const extendsHead = contains === false ? isAncestor(repo, head, tip) : false
    if (contains || extendsHead) return "워크트리 HEAD 와 끝 커밋이 이어져 있다"
    if (contains === null || extendsHead === null) return "워크트리 HEAD 와의 커밋 관계를 읽지 못했다"
  }
  for (const path of workers.paths) {
    const object = gitExact(path, ["cat-file", "-e", tip], { env: workerGitEnv })
    if (object.code === 0) return `진행 중인 worker 의 작업 폴더에 끝 커밋이 있다: ${path}`
    if (object.code === 1 && !object.stderr) continue
    // 객체 형식이 다른 저장소에서는 Git 이 해시를 유효한 객체 이름으로 읽지 못한다.
    if (object.code === 128 && object.stderr.trimEnd() === `fatal: Not a valid object name ${tip}`) continue
    return `진행 중인 worker 의 작업 폴더에서 끝 커밋을 확인하지 못했다: ${path}`
  }
  return null
}

function readBase(repo: string, base: string, tip: string | undefined): string | null {
  if (!tip) return null
  const ref = `refs/remotes/origin/${base}`
  if (git(repo, "rev-parse", "--verify", "-q", ref).out !== tip && fetchBase(repo, base).code !== 0) return null
  return git(repo, "rev-parse", "--verify", "-q", ref).out === tip && hasCommit(repo, tip) ? tip : null
}

function commitKeepReason(repo: string, tip: string, base: string, emails: ReadonlySet<string>, now: number): string | null {
  const format = "--format=%at%x00%ct%x00%ae"
  const got = git(repo, "log", format, tip, "--not", base)
  const missing = "끝 커밋의 작성자나 시각을 읽지 못했다"
  if (got.code !== 0) return missing
  // 기준의 커밋은 누가 브랜치를 만들었는지 알려주지 않는다.
  if (!got.out) return "이 브랜치만의 커밋이 없어 만든 사람을 확인하지 못했다"
  for (const line of lines(got.out)) {
    const [authored, committed, email, extra] = line.split("\0")
    if (!authored || !committed || !email || extra !== undefined) return missing
    const address = email.toLowerCase().replace(/^\d+\+(?=[^@]+@users\.noreply\.github\.com$)/, "")
    if (!emails.has(address) && !emails.has(email.toLowerCase())) return "내가 작성한 커밋인지 확인하지 못했다"
    const dates = [Number(authored), Number(committed)]
    if (!dates.every((date) => Number.isSafeInteger(date) && date > 0)) return missing
    if (dates.some((date) => now / 1000 - date < MIN_AGE_SECONDS)) return "커밋 뒤 7일이 지나지 않았다"
  }
  return null
}

function notices(ctx: StepContext, heads: ReadonlyMap<string, string>, unmerged: Unmerged[]): void {
  const {
    repo,
    args: { apply, run },
    log,
  } = ctx
  const title = "기준에 없는 커밋이 있는 오래된 PR 없는 원격 브랜치"
  const notify = (entries: Unmerged[]): void => {
    if (!entries.length) return
    if (apply && run) sendNotice("REMOTE-BRANCH-KEPT", null, [`${title} (${repo})`, ...entries.map(({ name, why }) => `- ${name}: ${why}`)].join("\n"), run, repo)
    log(title)
    for (const { name, why } of entries) log(`원격 브랜치 남김 ${name}: PR 없이 오래 남았다 (${why})`)
  }
  if (!apply) return notify(unmerged)
  const file = stateFile(repo, "remote-branches-notified.json")
  try {
    if (!unmerged.length && savedText(file) === null) return
    withOwnerLock(file.beside(".lock"), () => {
      const text = savedText(file)
      const stored = text === null ? {} : parseRemoteBranchNotices(JSON.parse(text))
      if (!stored) throw new Error("알림 기록 형식이 다르다")
      const previous = new Map(Object.entries(stored))
      const next = new Map([...previous].filter(([name, tip]) => heads.get(name) === tip))
      const due = unmerged.filter(({ name, tip }) => next.get(name) !== tip)
      notify(due)
      for (const { name, tip } of due) next.set(name, tip)
      if (due.length || next.size !== previous.size) saveText(file, `${JSON.stringify(Object.fromEntries(next))}\n`)
    })
  } catch (e) {
    log(`원격 브랜치 알림 기록 실패: ${(e as Error).message}`)
  }
}

function removeRemote(repo: string, { name, tip, pr }: Deletion, apply: boolean, log: StepContext["log"]): void {
  const tag = pr ? `(#${pr.number} ${pr.state})` : "(PR 없음)"
  if (!apply) {
    log(`원격 브랜치를 지울 것 ${name} ${tag}`)
    return
  }
  const ref = `refs/heads/${name}`
  const saved = `refs/orch/remote-cleanup/${tip}`
  if (!pr) {
    // squash 는 끝 커밋 자체를 기준에 남기지 않는다. 나중에 Git 이 객체를 정리해도 복원할 수 있게 먼저 보관한다.
    const written = git(repo, "update-ref", saved, tip)
    if (written.code !== 0) {
      log(`원격 브랜치 남김 ${name}: 끝 커밋을 보관하지 못했다 (${written.err})`)
      return
    }
  }
  const done = git(repo, "push", "-q", `--force-with-lease=${ref}:${tip}`, "origin", "--delete", ref)
  if (done.code !== 0) {
    log(`원격 브랜치 삭제 실패 ${name}: ${done.err}`)
    return
  }
  const from = pr ? tip : saved
  const fetch = pr ? `git fetch origin refs/pull/${pr.number}/head && ` : ""
  const restore = `${fetch}git push ${shQuote(`--force-with-lease=${ref}:`)} origin ${shQuote(`${from}:${ref}`)}`
  log(`원격 브랜치 삭제 ${name} ${tag} ${tip}. 복원 명령 ${restore}`)
  try {
    const record: RemoteBranchDeletion = { at: new Date().toISOString(), name, tip, pr: pr?.number ?? null, restore }
    stateFile(repo, "remote-branches-history.jsonl").write((file) => appendFileSync(file, `${JSON.stringify(record)}\n`))
  } catch (e) {
    log(`원격 브랜치 삭제 기록 실패 ${name}: ${(e as Error).message}`)
  }
}

async function sweepRemoteBranches(ctx: StepContext, state: StepState): Promise<string | null> {
  const {
    repo,
    args: { apply, base },
    log,
  } = ctx
  const skipped = (why: string): string => {
    log(`원격 브랜치 정리 건너뜀: ${why}`)
    return `원격 브랜치 정리 건너뜀: ${why}`
  }
  const authors = state.owners()
  if (!authors) return skipped("내 PR 의 작성자를 정하지 못했다")
  const closed = closedPrs(repo, authors, apply)
  if (typeof closed === "string") return skipped(closed)
  const { prs, limited } = closed
  const heads = remoteHeads(repo)
  if (typeof heads === "string") return skipped(heads)
  const open = openRefs(repo, apply)
  if (typeof open === "string") return skipped(open)
  const used = usedRemoteNames(repo, state.remaining)
  if (typeof used === "string") return skipped(used)
  const queued = queuedBranches(repo)
  if (typeof queued === "string") return skipped(queued)
  const byName = new Map<string, ClosedPr[]>()
  for (const pr of prs) byName.set(pr.headRefName, [...(byName.get(pr.headRefName) ?? []), pr])
  const prStates = new Map<number, string | undefined>(prs.map((pr) => [pr.number, pr.state]))
  const stateOf = (n: number): string | undefined => {
    if (!prStates.has(n)) prStates.set(n, remotePrState(repo, n))
    return prStates.get(n)
  }
  const emails = new Set(authors.map((author) => `${author.toLowerCase()}@users.noreply.github.com`))
  const localEmail = git(repo, "config", "--get", "user.email")
  if (localEmail.code === 0 && localEmail.out) emails.add(localEmail.out.toLowerCase())
  const now = Date.now()
  const deletions: Deletion[] = []
  const unmerged: Unmerged[] = []
  let baseTip: string | null | undefined
  let workers: WorkerCommits | string | undefined
  for (const [name, tip] of heads) {
    const group = byName.get(name) ?? []
    let reason: string | undefined
    if (group.some((pr) => pr.isCrossRepository)) reason = "fork 의 브랜치다"
    else if (longLivedReason(repo, name, base)) reason = "보호 브랜치다"
    else if (used.has(name)) reason = used.get(name)
    else if (queued.has(name)) reason = "대기열이나 클라우드 작업이 쓴다"
    else if (open.bases.has(name)) reason = "열린 PR 의 base 다"
    else if (open.heads.has(name)) reason = "열린 PR 의 head 다"
    if (reason) {
      if (group.length || !apply) log(`원격 브랜치 남김 ${name}: ${reason}`)
      continue
    }
    if (group.length) {
      const same = group.filter((pr) => pr.headRefOid === tip)
      const pr = same.find((one) => one.state === "MERGED") ?? same[0]
      if (!pr) {
        log(`원격 브랜치 남김 ${name}: 원격 끝점이 PR head 와 다르다`)
        continue
      }
      const history = limited ? completeClosedHistory(repo, name, group, apply) : group
      if (typeof history === "string") return skipped(history)
      const marked = history.some((one) => one.isCrossRepository)
        ? "fork 의 브랜치다"
        : history
            .filter((one) => one.state === "CLOSED")
            .map((one) => remoteKeepReason(one.body, stateOf, now))
            .find(Boolean)
      if (marked) log(`원격 브랜치 남김 ${name}: ${marked}`)
      else deletions.push({ name, tip, pr })
      continue
    }
    if (!TASK_BRANCH.test(name)) {
      if (!apply) log(`원격 브랜치 남김 ${name}: 작업 브랜치 이름을 확인하지 못했다`)
      continue
    }
    if (baseTip === undefined) baseTip = readBase(repo, base, heads.get(base))
    const keep = !baseTip ? "원격 기준 브랜치를 받지 못했다" : !hasCommit(repo, tip) ? "원격 끝 커밋을 받지 못했다" : commitKeepReason(repo, tip, baseTip, emails, now)
    if (keep || !baseTip) {
      if (!apply && keep) log(`원격 브랜치 남김 ${name}: ${keep}`)
      continue
    }
    // 끝 커밋이 내 것이어도 다른 사람이 만든 PR 이 하나라도 있으면 PR 없는 지우기 대상으로 보지 않는다.
    const history = ghList(repo, { state: "all", head: name, limit: 1, fields: "number" }, apply)
    if (typeof history === "string") return skipped(history)
    if (history.length) {
      if (!apply) log(`원격 브랜치 남김 ${name}: 같은 이름의 PR 이력이 있다`)
      continue
    }
    const ancestor = isAncestor(repo, tip, baseTip)
    if (ancestor === false && branchChangesRemain(repo, tip, baseTip)) {
      workers ??= await workerCommits(ctx)
      const protectedBy = workerKeepReason(repo, tip, workers)
      if (protectedBy) log(`원격 브랜치 남김 ${name}: ${protectedBy}`)
      else deletions.push({ name, tip })
    } else if (ancestor === false) unmerged.push({ name, tip, why: "기준에 모든 변경이 들어갔는지 확인하지 못했다" })
    else if (!apply) log(`원격 브랜치 남김 ${name}: 기준과의 커밋 관계를 읽지 못했다`)
  }
  const openBeforeDelete = apply && deletions.length ? openRefs(repo, true) : open
  if (typeof openBeforeDelete === "string") return skipped(openBeforeDelete)
  for (const entry of deletions) {
    const unread = brokenOwnerReason(repo, { branch: entry.name })
    if (unread) log(`원격 브랜치 남김 ${entry.name}: ${unread}`)
    else if (openBeforeDelete.bases.has(entry.name) || openBeforeDelete.heads.has(entry.name)) log(`원격 브랜치 남김 ${entry.name}: 열린 PR 이 쓴다`)
    else removeRemote(repo, entry, apply, log)
  }
  notices(ctx, heads, unmerged)
  return null
}

export async function cleanupRemoteBranches(ctx: StepContext, state: StepState): Promise<StepResult> {
  if (!ctx.args.remoteBranches) return {}
  const failure = await sweepRemoteBranches(ctx, state)
  // 작성자를 정하지 못한 이유는 prepare.ts 가 원인과 함께 이미 넣었다
  if (failure !== null && (state.owners() !== null || state.failures.length === 0)) state.failures.push(failure)
  return {}
}
