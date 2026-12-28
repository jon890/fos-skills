import { LINE_BREAK } from "../../lib/spec/spec.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"
import { isObject } from "../../core/json.ts"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { run as runCommand, type RunResult } from "../../lib/proc.ts"
import { realPath } from "../../lib/fs.ts"
import { defaultBase, git as gitExact } from "../../lib/git.ts"
import { baseRefspec, retryRefLock } from "../../lib/pr/merge-readiness.ts"

export const RUN_TIMEOUT_SEC = 120

export const BY_PR = "PR MERGED"

export const BY_NO_PR = "PR 없음, 끝난 dispatch, base 보다 앞선 커밋 0 개"

export type Json = Record<string, unknown>

export type Terminal = Json

export type Pr = Json & { number: number; state: string }

export type Log = (line: string) => void

// planned 는 미리 보기에서 지울 것으로 낸 워크트리다. byRemover 는 remove-worktree.ts 가 지울 것이라 그 compose 컨테이너도 함께 지운다는 뜻이다
export type Report = { removed: string[]; skipped: { path: string; reason: string }[]; planned?: { path: string; byRemover: boolean }[] }

export type Args = {
  guardWorktrees?: Map<string, Set<string>>
  notMain?: string
  base: string
  run: string | null
  specsDir: string | null
  killHolders: boolean
  closeOwnTakenOver: boolean
  // --remove-kept 로 준 워크트리 실경로. 끊긴 worker 의 남김을 넘어선다(worktrees.ts 파일 맨 위 설명의 「남기는 워크트리」)
  removeKept: Set<string>
  remoteBranches: boolean
  orphans: boolean
  // 루프가 꺼진 다른 저장소를 그 저장소 밖의 루프가 정리한다. orphans 단계와 알림만 돈다
  otherRepo: boolean
  // --other-repo 의 알림을 받을 메인이 없을 때 받을 Run
  noticeRun: string | null
  // --other-repo 에서 삭제를 새로 시작하지 않을 시각(epoch 밀리초). 없으면 null 이다
  until: number | null
  // 기한이 지났어도 주인 없는 것 하나를 지울 때까지는 이어 간다. 늘 기한에 걸리는 저장소를 앞 차례에서 미뤘을 때 준다
  atLeastOne: boolean
  trash: string
  apply: boolean
  wait: number
  pollInterval: number
  removeTimeoutSec: number
  // 다른 Run 의 worker 가 쥔 살아 있는 터미널 handle. --run 이 없거나 모든 Run 을 읽지 못하면 null 이다
  foreign: Set<unknown> | null
  allWorkers: () => Promise<WorkerRow[]>
  worktreeWorkers: (path: string, related?: (row: WorkerRow) => boolean) => Promise<WorkerRow[]>
  liveSpecs: Set<string> | null
  // 실제 삭제 후보의 전체 Run 지시서 확인. 틱의 다른 Run 정리와도 결과를 함께 쓴다.
  allLiveSpecs?: () => Promise<Set<string> | null>
}

// 저장소 하나를 읽지 못했다. main 이 stderr 에 내고 종료 코드를 2 로 하고 다음 저장소로 간다
export class RepoError extends Error {}

// Python 의 참거짓 판정. 옛 명령의 `if x` 와 `x or y` 를 같게 옮긴다. 빈 목록과 빈 객체도 거짓이다
export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (isObject(value)) return Object.keys(value).length > 0
  return value !== undefined && value !== null && value !== "" && value !== 0 && value !== false
}

export function resourceOf(row: Json): Json {
  return isObject(row.resource) ? row.resource : {}
}

export function lines(text: string): string[] {
  return text ? text.split(LINE_BREAK) : []
}

// 옛 명령의 run 과 같게 stdout 과 stderr 의 앞뒤 공백을 지운다. 시간을 넘기면 1 과 그 이유다
export function run(argv: string[], opts: { cwd?: string; timeoutSec?: number; env?: Record<string, string | undefined> } = {}): { code: number; out: string; err: string } {
  const seconds = opts.timeoutSec ?? RUN_TIMEOUT_SEC
  const done = runCommand(argv, { cwd: opts.cwd, timeoutMs: seconds * 1000, env: opts.env })
  // 1 로 내면 merge-base --is-ancestor 의 "아님" 과 구별되지 않는다
  if (done.timedOut) return { code: 124, out: "", err: `${argv.join(" ")} 가 ${seconds}초 안에 끝나지 않았다` }
  return { code: done.code, out: done.stdout.trim(), err: done.stderr.trim() }
}

// 이번 실행에서 받지 못한 `<저장소>\0<기준 브랜치>`. 그 origin/<기준> 은 옛 커밋이고, 원격에서 다시 쓰였으면 거기서 빠진 커밋이 아직 들어 있다
const staleBases = new Set<string>()
const baseKey = (repo: string, base: string): string => `${repo}\0${base}`

export function baseIsStale(repo: string, base: string): boolean {
  return staleBases.has(baseKey(repo, base))
}

export function markBase(repo: string, base: string, fresh: boolean): void {
  if (fresh) staleBases.delete(baseKey(repo, base))
  else staleBases.add(baseKey(repo, base))
}

// 저장소마다 이번 실행의 전체 fetch 가 갱신한 원격 추적 ref. `/` 로 끝나면 그 아래 전부다. 적지 않은 저장소는 받지 않고 있는 것을 쓴다
const ALL_REMOTES = "refs/remotes/"
const fetchedRefs = new Map<string, string[]>()
// 전체 fetch 는 성공했지만 remote.origin.fetch 가 모든 브랜치를 받지 않는 저장소
const narrowRemotes = new Set<string>()

export function markRemotes(repo: string, refs: string[] | null, narrow = false): void {
  if (refs) fetchedRefs.set(repo, refs)
  else fetchedRefs.delete(repo)
  if (narrow) narrowRemotes.add(repo)
  else narrowRemotes.delete(repo)
}

// 커밋이 원격에 있다는 근거로 써도 되는 ref. 받지 못한 원격 브랜치는 이미 지워졌거나 다시 쓰였을 수 있어 뺀다. 기준만 따로 받았으면 기준은 든다
export function trustedRefs(repo: string, base: string): string[] {
  const refs = fetchedRefs.get(repo) ?? [ALL_REMOTES]
  if (refs.includes(ALL_REMOTES)) return refs
  const own = `${ALL_REMOTES}origin/${base}`
  return [...refs.filter((ref) => ref !== own), ...(baseIsStale(repo, base) ? [] : [own])]
}

export function trustsAllRemotes(repo: string, base: string): boolean {
  return trustedRefs(repo, base).includes(ALL_REMOTES)
}

// 이번 실행이 받은 ref. 받지 않은 저장소면 빈 목록이다. remove-worktree.ts 에 넘겨 다시 받지 않게 한다.
// 그 명령은 구체적인 이름만 받으므로, 모두 믿는 회차에는 refs/remotes/ 바로 아래의 이름으로 풀어 준다
export function receivedRefs(repo: string, base: string): string[] {
  if (!fetchedRefs.has(repo)) return []
  const refs = trustedRefs(repo, base)
  if (!refs.includes(ALL_REMOTES)) return refs
  const names = lines(git(repo, "for-each-ref", "--format=%(refname)", ALL_REMOTES).out).map((ref) => /^refs\/remotes\/[^/]+\/?/.exec(ref)?.[0] ?? ref)
  return [...new Set([`${ALL_REMOTES}origin/`, ...names])]
}

// --fetched 로 받을 수 있는 이름. 로컬 브랜치나 범위(`..`), 여러 원격을 한꺼번에 가리키는 값은 커밋이 원격에 있다는 근거가 못 된다
export function isRemoteRef(ref: string): boolean {
  return /^refs\/remotes\/[^/]/.test(ref) && !/\.\.|\/\/|@\{|[\s~^:?*[\\]/.test(ref)
}

// 받은 원격 브랜치에 what 이 없을 때의 이유. 다른 원격 브랜치에는 있을 수 있으면 그 까닭을 적는다
export function notReceived(repo: string, base: string, what: string): string {
  if (trustsAllRemotes(repo, base)) return `${what} 원격에 없다`
  if (narrowRemotes.has(repo)) return `${what} 이번에 받은 원격 브랜치에 없다. remote.origin.fetch 가 모든 브랜치를 받지 않아 다른 원격 브랜치에 있는지는 확인하지 못했다`
  return `원격 브랜치를 모두 받지 못해 ${what} 원격에 있는지 확인하지 못했다`
}

// trustedRefs 를 rev-list 와 log 의 인자로 바꾼다
export function revArgs(refs: string[]): string[] {
  return refs.map((ref) => (ref === ALL_REMOTES ? "--remotes" : ref.endsWith("/") ? `--remotes=${ref.slice(ALL_REMOTES.length, -1)}` : ref))
}

// 커밋이 기준에 들어갔는지 묻는 명령. 받지 못한 기준으로 답하지 않게 git 이 실패로 돌려준다.
// 부르는 단계(branches.ts, reviews.ts, worktrees.ts)는 이 명령이 실패하면 지우지 않는다
const ASKS_BASE = new Set(["merge-base", "cherry", "rev-list"])

function asksStaleBase(repo: string, args: string[]): boolean {
  if (!staleBases.size || !ASKS_BASE.has(args[0])) return false
  return args.some((arg) => arg.split("..").some((rev) => /^(?:refs\/remotes\/)?origin\//.test(rev) && baseIsStale(repo, rev.replace(/^(?:refs\/remotes\/)?origin\//, ""))))
}

export function git(repo: string, ...args: string[]): { code: number; out: string; err: string } {
  if (asksStaleBase(repo, args)) return { code: 128, out: "", err: "기준 브랜치를 받지 못해 옛 커밋으로 판단하지 않는다" }
  return run(["git", "-C", repo, ...args])
}

// origin 에서 받는다. 다른 git 명령과 같은 제한 시간을 쓰고, ref 잠금 충돌이면 다시 받는다
export function fetchOrigin(repo: string, ...args: string[]): RunResult {
  return retryRefLock(() => gitExact(repo, ["fetch", "-q", ...args], { timeoutMs: RUN_TIMEOUT_SEC * 1000 }))
}

// origin/<기준> 을 받고 이번 실행에서 믿어도 되는지 적는다
export function fetchBase(repo: string, base: string): RunResult {
  const done = fetchOrigin(repo, "origin", baseRefspec(base))
  markBase(repo, base, done.code === 0)
  return done
}

// refspec 한쪽(`*` 는 하나까지)이 이름에 맞으면 `*` 자리의 글자, 아니면 null 이다
function captured(pattern: string, name: string): string | null {
  const at = pattern.indexOf("*")
  if (at < 0) return pattern === name ? "" : null
  const [head, tail] = [pattern.slice(0, at), pattern.slice(at + 1)]
  return name.length >= head.length + tail.length && name.startsWith(head) && name.endsWith(tail) ? name.slice(head.length, name.length - tail.length) : null
}

// 그 원격의 전체 fetch 가 방금 갱신한 원격 추적 ref. all 이면 그 원격의 모든 브랜치가 들어 있다. 함께 적은 다른 항목(PR head 같은 것)이 갱신한 ref 도 넣는다.
// 빼는 refspec(^)에 걸린 브랜치의 ref 는 fetch 도 --prune 도 건드리지 않아 옛 값이라 넣지 않는다. 기호 참조는 가리키는 ref 로 충분해 뺀다
function updatedRefs(repo: string, remote: string): { all: boolean; refs: string[] } {
  const listed = git(repo, "config", "--get-all", `remote.${remote}.fetch`)
  const specs = listed.code === 0 ? lines(listed.out).map((spec) => spec.trim().replace(/^\+/, "")) : []
  const skipped = specs.filter((spec) => spec.startsWith("^")).map((spec) => spec.slice(1))
  const pairs = specs.map((spec) => spec.split(":")).filter(([src, dst]) => src && !src.startsWith("^") && dst)
  // 빼는 항목이 없으면 `<폴더>/*` 로 받는 폴더는 통째로 새것이다. 원격에 없는 것은 --prune 이 지운다. PR 마다 있는 ref 를 하나씩 적으면 인자가 너무 길어진다
  const folders = skipped.length ? [] : pairs.map(([, dst]) => dst).filter((dst) => dst.startsWith(ALL_REMOTES) && dst.indexOf("*") === dst.length - 1 && dst.endsWith("/*"))
  const whole = [...new Set(folders.map((dst) => dst.slice(0, -1)))]
  const updated = (ref: string): boolean =>
    !whole.some((folder) => ref.startsWith(folder)) &&
    pairs.some(([src, dst]) => {
      const middle = captured(dst, ref)
      if (middle === null) return false
      const name = src.split("*").join(middle)
      const from = name.startsWith("refs/") ? name : `refs/heads/${name}`
      return !skipped.some((pattern) => captured(pattern, from) !== null)
    })
  const rows = lines(git(repo, "for-each-ref", "--format=%(refname) %(symref)", ALL_REMOTES).out).map((row) => row.split(" "))
  const all = !skipped.length && specs.includes(`refs/heads/*:${ALL_REMOTES}${remote}/*`)
  return { all, refs: [...whole, ...rows.filter(([ref, symref]) => !symref && updated(ref)).map(([ref]) => ref)] }
}

// failed 는 전체 fetch 가 실패한 이유, baseFailed 는 끝내 기준을 받지 못한 이유다. all 이 아니어도 refs 는 이번에 받은 것이다
type Received = { all: boolean; refs: string[]; failed: string | null; baseFailed: string | null; timedOut: boolean }

// 원격 하나를 받고 사라진 원격 추적 ref 를 지운다. 사용자가 pruneTags 를 켜 두었으면 --prune 이 원격에 없는 로컬 태그까지 지워,
// 그 태그만 가리키던 커밋을 잃는다. 그 설정만 끈다. remote.<이름>.pruneTags 는 fetch.pruneTags 를 이기므로 하나로 충분하고 --no-prune-tags 와 같다
function fetchPruned(repo: string, remote: string): RunResult {
  return retryRefLock(() => gitExact(repo, ["-c", `remote.${remote}.pruneTags=false`, "fetch", "-q", "--prune", remote], { timeoutMs: RUN_TIMEOUT_SEC * 1000 }))
}

// 원격 하나의 브랜치를 모두 받는다. base 를 주면 전체 fetch 가 실패했거나 기준을 담지 않을 때 기준만 다시 받는다
function receive(repo: string, remote: string, base: string | null): Received {
  const done = fetchPruned(repo, remote)
  const failed = done.code === 0 ? null : fetchError(done)
  const got = { ...(done.code === 0 ? updatedRefs(repo, remote) : { all: false, refs: [] }), failed, baseFailed: null, timedOut: done.timedOut }
  const own = `${ALL_REMOTES}${remote}/${base}`
  if (base === null || got.all || got.refs.includes(own)) return got
  // 다른 브랜치만 받는 클론에서는 전체 fetch 가 성공해도 기준이 옛 값이라 기준만 받는다.
  // 다른 ref 때문에 늘 실패하는 저장소에서 정리가 멈추지 않게 하려는 것이기도 하다. 시간을 넘겼으면 다시 기다리지 않는다
  const again = done.timedOut ? done : fetchBase(repo, base)
  return again.code === 0 ? { ...got, refs: [...got.refs, own] } : { ...got, baseFailed: fetchError(again), timedOut: again.timedOut }
}

function fetchError(done: RunResult): string {
  return done.timedOut ? "시간 초과" : done.stderr.trim().split("\n")[0] || `종료 코드 ${done.code}`
}

function remotesOf(repo: string): string[] {
  const names = lines(git(repo, "remote").out)
  return [...names.filter((name) => name === "origin"), ...names.filter((name) => name !== "origin")]
}

// 정리 회차의 처음에 origin 을 받고 무엇을 믿을지 적는다. 기준 브랜치를 받지 못했으면 그 이유다
export function fetchAll(repo: string, base: string): string | null {
  const got = receive(repo, "origin", base)
  markBase(repo, base, got.baseFailed === null)
  // 모든 브랜치를 받은 회차에는 다른 원격의 ref 도 있는 것을 쓴다
  markRemotes(repo, got.all ? [ALL_REMOTES] : got.refs, !got.all && got.failed === null)
  return got.baseFailed
}

// Run 범위로 좁힌 정리처럼 처음에 받지 않은 회차가 처음 필요할 때 한 번 받는다. 실패해도 그 회차에는 다시 받지 않는다. 이번에 받다가 실패했으면 그 이유다
export function fetchOnce(repo: string, base: string): string | null {
  return fetchedRefs.has(repo) ? null : fetchAll(repo, base)
}

// 워크트리 하나를 직접 지우는 명령(remove-worktree.ts, verify-worktree.ts)이 잃을 커밋을 찾는 자리.
// 지금 있는 원격 추적 ref 로도 잃을 것이 있으면 받지 않는다. 없으면 원격을 받아 보고, 받은 ref 만 근거로 다시 찾는다.
// 원격마다 한 번만 받고, origin 에서 찾았으면 다른 원격은 받지 않는다. received 를 주면 부른 쪽이 방금 받은 것이라 받지 않는다
export class RemoteProof {
  private readonly repo: string
  private refs: string[]
  private remotes: string[] | null
  private readonly why: string[] = []
  // 지금까지 받은 횟수. 받는 동안 워크트리가 바뀔 수 있어, 늘었으면 부르는 쪽이 앞에서 본 것을 다시 본다
  fetches = 0

  constructor(repo: string, received: string[] = []) {
    this.repo = repo
    this.refs = [...received]
    this.remotes = received.length ? [] : null
  }

  // find 는 그 ref 들에 없어 잃을 것을 내고, 없으면 null 이다. 모두 원격에 있으면 null 을 돌려준다.
  // why 는 더 받지 못한 까닭이고, 있으면 잃는지 모르는 것이다
  lost<T>(find: (refs: string[]) => T | null): { left: T | null; why: string | null } | null {
    let left = this.remotes?.length === 0 ? null : find([ALL_REMOTES])
    if (left !== null) return { left, why: null }
    this.remotes ??= remotesOf(this.repo)
    for (;;) {
      if (this.refs.length) {
        left = find(this.refs)
        if (left === null) return null
      }
      const remote = this.remotes.shift()
      if (remote === undefined) break
      this.fetches++
      const got = receive(this.repo, remote, remote === "origin" ? (defaultBase(this.repo) ?? "main") : null)
      this.refs.push(...got.refs)
      if (got.failed !== null) this.why.push(`원격을 받지 못했다: ${remote}: ${got.failed}`)
      else if (!got.all) this.why.push(`remote.${remote}.fetch 가 모든 브랜치를 받지 않는다`)
      // 네트워크가 끊겼으면 원격마다 제한 시간을 다시 기다리지 않는다
      if (got.timedOut) this.remotes = []
    }
    return { left, why: this.why.join(", ") || (this.refs.length ? null : "받을 원격이 없다") }
  }
}

// 기본 체크아웃을 뺀 [경로, 브랜치] 목록. 브랜치가 없으면 빈 문자열이다.
export function worktrees(repo: string): [string, string][] {
  const listed = git(repo, "worktree", "list", "--porcelain")
  if (listed.code !== 0) throw new RepoError(`git worktree list 실패: ${repo}`)
  const items: [string, string][] = []
  let path: string | null = null
  let branch = ""
  for (const line of [...lines(listed.out), ""]) {
    if (line.startsWith("worktree ")) {
      path = line.slice("worktree ".length)
      branch = ""
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length)
      branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref
    } else if (!line && path) {
      items.push([path, branch])
      path = null
    }
  }
  return items.slice(1)
}

// rebase 로 멈춘 워크트리의 브랜치. 그동안 git 은 브랜치 대신 detached 를 내고 이름은 워크트리의 git 폴더에만 적는다. rebase 중이 아니거나 읽지 못하면 빈 문자열이다
export function rebasingBranch(path: string): string {
  const linked = readText(join(path, ".git"))
  const gitDir = linked === null ? join(path, ".git") : resolve(path, linked.replace(/^gitdir: /, "").trim())
  const head = readText(join(gitDir, "rebase-merge/head-name")) ?? readText(join(gitDir, "rebase-apply/head-name"))
  return /^refs\/heads\/(.+)$/.exec(head?.trim() ?? "")?.[1] ?? ""
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 }

// git 이 따옴표로 감싼 값(core.quotePath)을 되돌린다. 한글 lock 이유는 바이트마다 8진수로 온다
export function unquoteGit(text: string): string {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return text
  const bytes: number[] = []
  for (const [part, octal, letter] of text.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g)) {
    if (octal) bytes.push(parseInt(octal, 8))
    else if (letter) bytes.push(ESCAPES[letter] ?? letter.charCodeAt(0))
    else bytes.push(...Buffer.from(part))
  }
  return Buffer.from(bytes).toString("utf8")
}

// 남김 표시(git worktree lock). 워크트리 실경로에서 이유다. 다른 도구가 건 lock 도 표시로 본다. 읽지 못하면 null 이다
export function lockedWorktrees(repo: string): Map<string, string> | null {
  const listed = git(repo, "worktree", "list", "--porcelain")
  if (listed.code !== 0) return null
  const locks = new Map<string, string>()
  let path = ""
  for (const line of lines(listed.out)) {
    if (line.startsWith("worktree ")) path = realPath(line.slice("worktree ".length))
    else if (line === "locked" || line.startsWith("locked ")) locks.set(path, unquoteGit(line.slice("locked ".length)))
  }
  return locks
}

export function keepMarkReason(reason: string): string {
  return reason ? `남김 표시 (${reason})` : "남김 표시"
}

// 커밋 안 된 변경을 읽은 결과. unread 는 git status 가 실패한 것이고, line 은 오류의 첫 줄이다
export type DirtyState = { kind: "clean" } | { kind: "dirty" } | { kind: "unread"; line: string }

function firstErrorLine(text: string): string {
  return (
    text
      .split("\n")
      .find((row) => row.trim() !== "")
      ?.trim() || "오류 글이 없다"
  )
}

// 커밋 안 된 변경. 상태를 읽지 못하면 변경이 있다고 하지 않고 오류의 첫 줄을 돌려준다
export function dirty(path: string): DirtyState {
  const done = git(path, "status", "--porcelain")
  if (done.code !== 0) return { kind: "unread", line: firstErrorLine(done.err) }
  return { kind: done.out === "" ? "clean" : "dirty" }
}

export function under(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`)
}

export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

export function err(line: string): void {
  process.stderr.write(`${line}\n`)
}

// 「내 PR」 의 작성자 목록. 읽지 못했으면 null 이다
export type Owners = () => string[] | null

// HEAD 가 겹친 검증 워크트리(lib/cleanup/verify-records.ts 의 noteOverlaps). 워크트리 목록을 읽지 못했으면 null 이다
export type VerifyOverlaps = { paths: Set<string>; saved: boolean }

export type Sweep = {
  repo: string
  args: Args
  workers: WorkerRow[]
  specsDir: string | null
  log: Log
  report: Report
  owners: Owners
  marks: Map<string, string> | null
  overlaps?: VerifyOverlaps | null
}
