import { LINE_BREAK } from "../../lib/spec/spec.ts"
import type { WorkerRow } from "../../lib/cleanup/ownership.ts"
import { isObject } from "../../core/json.ts"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { run as runCommand, type RunResult } from "../../lib/proc.ts"
import { realPath } from "../../lib/fs.ts"
import { git as gitExact } from "../../lib/git.ts"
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
  agentGlob: string
  closeOwnTakenOver: boolean
  // --remove-kept 로 준 워크트리 실경로. 끊긴 worker 의 남김을 넘어선다(worktrees.ts 파일 맨 위 설명의 「남기는 워크트리」)
  removeKept: Set<string>
  remoteBranches: boolean
  orphans: boolean
  // 루프가 꺼진 다른 저장소를 그 저장소 밖의 루프가 정리한다. orphans 단계와 알림만 돈다
  otherRepo: boolean
  // --other-repo 의 알림을 받을 메인이 없을 때 받을 Run
  noticeRun: string | null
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
export function run(argv: string[], opts: { cwd?: string; timeoutSec?: number } = {}): { code: number; out: string; err: string } {
  const seconds = opts.timeoutSec ?? RUN_TIMEOUT_SEC
  const done = runCommand(argv, { cwd: opts.cwd, timeoutMs: seconds * 1000 })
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

export function markRemotes(repo: string, refs: string[] | null): void {
  if (refs) fetchedRefs.set(repo, refs)
  else fetchedRefs.delete(repo)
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

export function dirty(path: string): boolean {
  const done = git(path, "status", "--porcelain")
  return done.code !== 0 || done.out !== ""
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
