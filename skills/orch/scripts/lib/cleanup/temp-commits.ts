// 임시 워크트리의 커밋이 지금 원격에 있는지, 없으면 다시 만들 수 있는 병합인지 본다. 설계: docs/features/orch/orphan-cleanup/design.md 의 「원격에 없는 커밋」.
// 부르는 쪽은 fetchRemoteHeads 를 한 번 부르고, 성공했을 때만 커밋 하나를 볼 commitOnRemote 나 워크트리를 볼 localCommits 를 부른다.
//
// 원격 추적 브랜치(refs/remotes/)를 근거로 쓰지 않는다. 원격에서 사라진 옛 브랜치가 남아 있을 수 있다.
// 전용 자리에만 받고 refs/remotes/ 와 로컬 태그는 바꾸지 않는다. `--prune` 으로 받으면 옛 추적 브랜치만 가리키던 커밋을 잃기 때문이다.

import { isObject } from "../../core/json.ts"
import { apiTarget } from "../github/gh.ts"
import { failureText, github } from "../github/port.ts"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import { retryRefLock } from "../pr/pr-files.ts"
import type { RunResult } from "../proc.ts"
import { sshEnv } from "../verification/remote-target.ts"

// origin 의 브랜치를 받아 두는 전용 자리. 커밋이 원격에 있다는 근거로만 쓴다
export const REMOTE_HEADS = "refs/orch/remote-heads/"
const REMOTE_MS = 120_000

// on 이 null 이면 확인하지 못한 것이고 why 가 그 이유다
export type RemoteCheck = { on: boolean } | { on: null; why: string }

const unsure = (why: string): RemoteCheck => ({ on: null, why: oneLine(why, 300) })

function remote(repo: string, args: string[]): RunResult {
  return git(repo, args, { env: { GIT_TERMINAL_PROMPT: "0", ...sshEnv(repo) }, input: "", timeoutMs: REMOTE_MS })
}

const gitError = (done: RunResult): string => (done.timedOut ? "시간 초과" : oneLine(done.stderr) || `종료 코드 ${done.code}`)

// origin 의 브랜치를 모두 전용 자리에 받는다. 받지 못했으면 그 이유다.
// --refmap= 은 저장소 설정의 refspec 으로 추적 브랜치까지 옮기지 않게 하고, pruneTags=false 는 --prune 이 로컬 태그를 지우지 않게 한다.
// --no-write-fetch-head 는 사용자가 받아 둔 FETCH_HEAD 를 덮어쓰지 않게 한다
export function fetchRemoteHeads(repo: string): string | null {
  const done = retryRefLock(() =>
    remote(repo, ["-c", "remote.origin.pruneTags=false", "fetch", "--prune", "--no-tags", "--refmap=", "--no-write-fetch-head", "origin", `+refs/heads/*:${REMOTE_HEADS}*`]),
  )
  return done.code === 0 ? null : oneLine(`origin 의 브랜치를 받지 못했다: ${gitError(done)}`, 300)
}

// GitHub 가 그 커밋이 들었다고 답한 PR 의 번호. push 한 적 없는 커밋은 422 로 답하는데, 조회 실패가 아니라 PR 이 없는 것이다
function pullsWith(repo: string, sha: string): { numbers: number[] } | { why: string } {
  const info = github().repos.info(null, "url", { cwd: repo })
  if (!info.ok) return { why: failureText(info.failure) }
  const target = isObject(info.value) && typeof info.value.url === "string" ? apiTarget(info.value.url) : null
  if (!target) return { why: "GitHub 저장소 주소를 읽지 못했다" }
  const got = github().repos.rest(target.host, `repos/${target.slug}/commits/${sha}/pulls?per_page=100`, { cwd: repo, cache: false }, true)
  if (!got.ok) return got.failure.kind === "exit" && /\(HTTP 422\)/.test(got.failure.stderr) ? { numbers: [] } : { why: failureText(got.failure) }
  const numbers = (Array.isArray(got.value) ? got.value.flat() : [null]).map((row) => (isObject(row) ? row.number : null))
  return numbers.every((n) => typeof n === "number") ? { numbers } : { why: "커밋이 든 PR 목록의 형식이 다르다" }
}

// 그 커밋이 PR 의 지금 head 이력에 있는지. 강제 push 로 PR 에서 빠진 커밋은 GitHub 가 PR 로 답해도 여기에 없다.
// 함께 도는 다른 fetch 가 FETCH_HEAD 를 바꿀 수 있어, 원격에 물은 head 의 해시로 본다
function inPullHead(repo: string, sha: string, n: number): RemoteCheck {
  const ref = `refs/pull/${n}/head`
  const listed = remote(repo, ["ls-remote", "origin", ref])
  if (listed.code !== 0) return unsure(`${ref} 를 읽지 못했다: ${gitError(listed)}`)
  const head = listed.stdout.trim().split(/\s/)[0]
  if (!head) return unsure(`원격에 ${ref} 가 없다`)
  const has = () => git(repo, ["cat-file", "-e", `${head}^{commit}`]).code === 0
  if (!has()) {
    const done = retryRefLock(() => remote(repo, ["fetch", "--no-tags", "--refmap=", "--no-write-fetch-head", "origin", ref]))
    if (done.code !== 0) return unsure(`${ref} 를 받지 못했다: ${gitError(done)}`)
    if (!has()) return unsure(`${ref} 가 받는 사이에 바뀌었다`)
  }
  const inside = git(repo, ["merge-base", "--is-ancestor", sha, head])
  if (inside.code > 1) return unsure(`${ref} 의 이력을 읽지 못했다: ${gitError(inside)}`)
  return { on: inside.code === 0 }
}

// 그 커밋이 fetchRemoteHeads 가 받은 origin 의 브랜치 가운데 하나에라도 있는지
export function onRemoteBranch(repo: string, sha: string): RemoteCheck {
  const heads = git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", REMOTE_HEADS])
  if (heads.code !== 0) return unsure(`받은 브랜치의 이력을 읽지 못했다: ${gitError(heads)}`)
  return { on: heads.stdout.trim() !== "" }
}

// 그 커밋이 원격에 있는지. fetchRemoteHeads 가 받은 브랜치의 이력을 먼저 보고, 없으면 그 커밋이 든 PR 의 head 를 본다.
// 머지 뒤 브랜치를 지운 PR 의 커밋은 PR head 에만 남는다. 하나라도 확인하지 못했고 있는 곳을 찾지 못했으면 모름이다
export function commitOnRemote(repo: string, sha: string): RemoteCheck {
  const seen = onRemoteBranch(repo, sha)
  return seen.on === false ? inAnyPull(repo, sha) : seen
}

// 그 커밋이 든 PR 의 head 만 본다. 받은 브랜치(REMOTE_HEADS)를 새로 받지 않은 곳에서 부른다
export function inAnyPull(repo: string, sha: string): RemoteCheck {
  const pulls = pullsWith(repo, sha)
  if ("why" in pulls) return unsure(`커밋이 든 PR 을 조회하지 못했다: ${pulls.why}`)
  let missed: RemoteCheck = { on: false }
  for (const n of pulls.numbers) {
    const seen = inPullHead(repo, sha, n)
    if (seen.on) return seen
    if (seen.on === null) missed = seen
  }
  return missed
}

// 지금 head 이력에 그 커밋이 있는 PR 의 번호. 하나라도 확인하지 못하면 그 이유다.
// 얕은 클론은 이력이 끊겨 있어 들어 있는데도 없다고 답할 수 있으므로, 없다는 답을 믿지 않는다
export function pullsHolding(repo: string, sha: string): { numbers: number[] } | { why: string } {
  const pulls = pullsWith(repo, sha)
  if ("why" in pulls) return { why: `커밋이 든 PR 을 조회하지 못했다: ${pulls.why}` }
  const numbers: number[] = []
  for (const n of pulls.numbers) {
    const seen = inPullHead(repo, sha, n)
    if (seen.on === null) return { why: seen.why }
    if (seen.on) numbers.push(n)
    else if (git(repo, ["rev-parse", "--is-shallow-repository"]).stdout.trim() !== "false") return { why: `얕은 클론이라 PR #${n} 에 그 커밋이 있는지 확인하지 못했다` }
  }
  return { numbers }
}

// 남은 커밋으로 적는 수. 하나만 있어도 지우지 않으므로 더 찾느라 커밋마다 GitHub 에 묻지 않는다
export const LEFT_MAX = 10
// 이만큼 확인에 실패하면 나머지 커밋은 묻지 않고 확인하지 못한 것으로 둔다. 남은 커밋을 덜 찾을 수 있지만 남기는 것은 같다. GitHub 가 죽었을 때 커밋마다 물으면 정리의 제한 시간을 넘긴다
export const MISS_MAX = 3

// 워크트리를 지우면 되찾을 수 없는 커밋. HEAD 와 HEAD 가 거쳐 간 커밋(reflog)에서 찾는다
//   left   확인된 커밋. 최근 것부터이고 LEFT_MAX 개까지다
//   rest   원격에 있는지 확인하지 못했거나 LEFT_MAX 를 넘어 확인하지 않은 커밋. 버리기 전에 사람에게 보인다
//   unsure 확인하지 못한 이유. left 가 있어도 있을 수 있다
//   stuck  reflog 가 비어 거쳐 간 커밋을 알 길이 없다. 기다려도 풀리지 않는다
//   last   reflog 의 마지막 줄. 읽지 못했으면 빈 글이다. 다른 커밋으로 옮겼다 돌아온 것을 알아보는 데 쓴다
export type LocalCommits = { left: string[]; rest: string[]; unsure: string | null; stuck: boolean; last: string }

// HEAD 가 거쳐 간 커밋. 겹치는 것은 뺀다
function visited(path: string): Omit<LocalCommits, "left" | "rest"> & { shas: string[] } {
  const head = git(path, ["rev-parse", "--verify", "HEAD^{commit}"])
  const log = git(path, ["reflog", "show", "--format=%H %gd", "--date=unix", "HEAD"])
  const now = head.code === 0 ? head.stdout.trim() : ""
  const rows = log.code === 0 ? log.stdout.split("\n").filter(Boolean) : []
  const shas = rows.map((row) => row.split(" ")[0])
  const all = [...new Set([now, ...shas].filter(Boolean))]
  const last = rows[0] ?? ""
  if (!now) return { shas: all, last, stuck: false, unsure: `HEAD 를 읽지 못했다: ${gitError(head)}` }
  if (log.code !== 0) return { shas: all, last, stuck: false, unsure: `HEAD 를 옮긴 기록(reflog)을 읽지 못했다: ${gitError(log)}` }
  // 마지막 줄이 지금 HEAD 가 아니면 옮긴 기록이 빠져 있다
  if (shas[0] !== now) return { shas: all, last, stuck: true, unsure: "HEAD 를 옮긴 기록(reflog)이 비었거나 빠져 거쳐 간 커밋을 모른다" }
  return { shas: all, last, stuck: false, unsure: null }
}

// 지금 reflog 의 마지막 줄(LocalCommits 의 last). GitHub 에 묻는 동안 HEAD 가 움직였는지 보는 데 쓴다
export function lastMove(path: string): string {
  return visited(path).last
}

// 두 부모를 다시 합쳐 병합 커밋과 같은지. 다르면 손으로 고친 내용이 들어 있다
function sameMerge(repo: string, sha: string, [ours, theirs]: string[]): { same: boolean } | { why: string } {
  const tree = git(repo, ["rev-parse", `${sha}^{tree}`])
  if (tree.code !== 0) return { why: `병합 커밋 ${sha.slice(0, 8)} 를 읽지 못했다: ${gitError(tree)}` }
  const again = git(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", ours, theirs])
  const made = again.stdout.split("\n")[0]
  if ((again.code !== 0 && again.code !== 1) || !/^[0-9a-f]{40,64}$/.test(made)) return { why: `병합 커밋 ${sha.slice(0, 8)} 를 다시 합쳐 보지 못했다: ${gitError(again)}` }
  return { same: again.code === 0 && made === tree.stdout.trim() }
}

// checkedOut 은 낡지 않은 생성 기록에 만들 때 원격에 있었다고 적힌, 처음 꺼낸 커밋이다. 그 커밋과 조상은 지금 원격에 없어도 버린다.
// 다만 그것을 부모로 삼은 병합에서는 원격에 있는 부모로 치지 않는다. 부모가 사라지면 그 병합을 다시 만들 수 없다
export function localCommits(repo: string, path: string, checkedOut: string | null): LocalCommits {
  const { shas, ...seen } = visited(path)
  const done = (left: string[], rest: string[], unsure: string | null): LocalCommits => ({ ...seen, left, rest, unsure: unsure ?? seen.unsure, stuck: seen.stuck && unsure === null })
  if (!shas.length) return done([], [], null)
  const listed = git(repo, ["rev-list", "--topo-order", "--reverse", "--parents", ...shas, "--not", `--glob=${REMOTE_HEADS}*`])
  if (listed.code !== 0) return done([], [], `거쳐 간 커밋의 이력을 읽지 못했다: ${gitError(listed)}`)

  // 받은 브랜치에 없는 커밋과 그 부모. 부모가 먼저 온다
  const parents = new Map(
    listed.stdout
      .split("\n")
      .filter(Boolean)
      .map((row) => row.split(" "))
      .map(([sha, ...up]) => [sha, up] as const),
  )
  const withAncestors = (into: Set<string>, from: string) => {
    for (const queue = [from]; queue.length;) {
      const sha = queue.pop()!
      if (into.has(sha) || !parents.has(sha)) continue
      into.add(sha)
      queue.push(...parents.get(sha)!)
    }
  }
  const dropped = new Set<string>()
  if (checkedOut) withAncestors(dropped, checkedOut)
  const inPull = new Set<string>()
  const missed = new Map<string, string>()
  const absent = new Set<string>()
  const ask = (sha: string) => {
    if (inPull.has(sha) || absent.has(sha) || missed.has(sha)) return
    if (missed.size >= MISS_MAX) return void missed.set(sha, [...missed.values()][0])
    const found = inAnyPull(repo, sha)
    if (found.on) withAncestors(inPull, sha)
    else if (found.on === null) missed.set(sha, found.why)
    else absent.add(sha)
  }

  // 최근 것부터 물으면 PR 하나를 통째로 꺼낸 워크트리는 한 번만 묻는다. 부모가 둘이 아닌 것은 PR 에 없으면 바로 남은 커밋이다
  const order = [...parents.keys()].reverse()
  const left: string[] = []
  for (const sha of order) {
    if (dropped.has(sha) || inPull.has(sha)) continue
    if (left.length === LEFT_MAX) {
      return done(
        left,
        order.filter((other) => !dropped.has(other) && !inPull.has(other) && !left.includes(other)),
        null,
      )
    }
    ask(sha)
    if (absent.has(sha) && parents.get(sha)!.length !== 2) left.push(sha)
  }

  const again = new Set<string>()
  const merges: string[] = []
  let unsure: string | null = null
  for (const [sha, up] of parents) {
    if (dropped.has(sha) || inPull.has(sha) || left.includes(sha)) continue
    if (up.length !== 2) {
      unsure ??= missed.get(sha) ?? null
      continue
    }
    for (const parent of up) if (dropped.has(parent)) ask(parent)
    const good = (parent: string) => !parents.has(parent) || inPull.has(parent) || again.has(parent)
    const bad = up.filter((parent) => !good(parent))
    if (!bad.length) {
      const result = sameMerge(repo, sha, up)
      if ("why" in result) missed.set(sha, result.why)
      else if (result.same) {
        again.add(sha)
        continue
      }
      // 부모를 확인하지 못했을 뿐이면 남은 커밋으로 단정하지 않는다
    } else if (bad.every((parent) => missed.has(parent))) missed.set(sha, missed.get(bad[0])!)
    const why = missed.get(sha)
    if (why === undefined) merges.push(sha)
    else unsure ??= why
  }
  const all = order.filter((sha) => left.includes(sha) || merges.includes(sha))
  const missing = order.filter((sha) => missed.has(sha) && !dropped.has(sha) && !inPull.has(sha))
  return done(all.slice(0, LEFT_MAX), [...all.slice(LEFT_MAX), ...missing], unsure)
}
