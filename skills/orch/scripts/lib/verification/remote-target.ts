// PR 전 검증의 대상이 원격에 있는지 등록하기 전에 확인한다. 검증 worker 는 원격 브랜치에서 커밋을 받으므로(launch-worker 의 prepareVerify),
// push 하지 않은 커밋을 등록하면 대기열에서 차례가 온 뒤에야 뜨지 못한 것을 안다.
// 원격에 없는 것과 원격을 읽지 못한 것은 다음에 할 일이 달라 문구를 나눈다. 둘 다 던진다.

import { createHash } from "node:crypto"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import type { RunResult } from "../proc.ts"

// ssh 나 인증이 물으면 멈추지 않고 읽지 못한 것으로 본다
const REMOTE_MS = 20_000
const FETCH_MS = 600_000

export function requirePushed(repo: string, { branch, head }: { branch: string; head: string | null }): void {
  const remote = (args: string[], timeoutMs: number) =>
    git(repo, args, {
      env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || "ssh -o BatchMode=yes" },
      input: "",
      timeoutMs,
    })
  const unread = (done: RunResult) => new Error(`원격을 읽지 못해 검증 대상 커밋을 확인하지 못했다(origin/${branch}): ${oneLine(done.stderr) || `종료 코드 ${done.code}`}`)
  const pushFirst = (what: string) => new Error(`${what}. 그 커밋을 가진 쪽이 먼저 push 한 뒤 다시 한다`)

  // origin 이 없는 저장소는 push 할 곳이 없어 보지 않는다. 뜨지 못하는 이유는 띄울 때 prepareVerify 가 알린다
  if (git(repo, ["remote", "get-url", "origin"]).code !== 0) return

  // --exit-code 는 찾은 ref 가 없으면 2 다
  const listed = remote(["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`], REMOTE_MS)
  if (listed.code === 2) throw pushFirst(`원격에 검증 대상 브랜치가 없다(origin/${branch})`)
  if (listed.code !== 0) throw unread(listed)
  if (!head || listed.stdout.startsWith(head)) return

  // 브랜치 끝이 아닌 커밋은 원격 브랜치를 받아 그 이력에 있는지 본다. prepareVerify 의 임시 ref 와 겹치지 않는 이름을 쓴다
  const ref = `refs/orch/verify-register/${createHash("sha256").update(branch).digest("hex").slice(0, 16)}`
  const fetched = remote(["fetch", "-q", "origin", `+refs/heads/${branch}:${ref}`], FETCH_MS)
  if (fetched.code !== 0) throw unread(fetched)
  const found = git(repo, ["rev-parse", "--verify", "-q", `${head}^{commit}`])
  const ancestor = found.code === 0 ? git(repo, ["merge-base", "--is-ancestor", found.stdout.trim(), ref]) : null
  git(repo, ["update-ref", "-d", ref])
  if (ancestor?.code === 0) return
  if (ancestor && ancestor.code !== 1) throw unread(ancestor)
  throw pushFirst(`검증 대상 커밋 ${head} 이 ${branch} 에 없다(원격 origin/${branch})`)
}
