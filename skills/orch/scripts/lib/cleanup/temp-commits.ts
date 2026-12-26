// 임시 워크트리의 커밋이 지금 원격에 있는지 본다. 설계: docs/features/orch/orphan-cleanup/design.md 의 「원격에 없는 커밋」 1번과 2번.
// 부르는 쪽은 fetchRemoteHeads 를 한 번 부르고, 성공했을 때만 커밋마다 commitOnRemote 를 부른다.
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

// origin 의 브랜치를 받아 두는 전용 자리. 임시 워크트리의 근거로만 쓴다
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

// 그 커밋이 원격에 있는지. fetchRemoteHeads 가 받은 브랜치의 이력을 먼저 보고, 없으면 그 커밋이 든 PR 의 head 를 본다.
// 머지 뒤 브랜치를 지운 PR 의 커밋은 PR head 에만 남는다. 하나라도 확인하지 못했고 있는 곳을 찾지 못했으면 모름이다
export function commitOnRemote(repo: string, sha: string): RemoteCheck {
  const heads = git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", REMOTE_HEADS])
  if (heads.code !== 0) return unsure(`받은 브랜치의 이력을 읽지 못했다: ${gitError(heads)}`)
  if (heads.stdout.trim()) return { on: true }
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
