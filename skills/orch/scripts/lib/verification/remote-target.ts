// PR 전 검증의 대상이 원격에 있는지 등록하기 전에 확인한다. 검증 worker 는 원격 브랜치에서 커밋을 받으므로(launch-worker 의 prepareVerify),
// push 하지 않은 커밋을 등록하면 대기열에서 차례가 온 뒤에야 뜨지 못한 것을 안다.
// 원격에 없는 것과 원격을 읽지 못한 것은 다음에 할 일이 달라 문구를 나눈다. 둘 다 던진다.

import { randomUUID } from "node:crypto"
import { git } from "../git.ts"
import { oneLine } from "../output.ts"
import type { RunResult } from "../proc.ts"

// ssh 나 인증이 물으면 멈추지 않고 읽지 못한 것으로 본다
const REMOTE_MS = 20_000
const FETCH_MS = 600_000

// 저장소나 호출 환경이 정한 ssh 가 없을 때만 묻지 않는 ssh 를 넣는다. GIT_SSH_COMMAND 는 core.sshCommand 와 GIT_SSH 보다 앞서, 늘 넣으면 전용 키를 쓰는 저장소를 읽지 못한다
export function sshEnv(repo: string): Record<string, string> {
  const chosen = process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || git(repo, ["config", "--get", "core.sshCommand"]).code === 0
  return chosen ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }
}

export function requirePushed(repo: string, { branch, head }: { branch: string; head: string | null }): void {
  const remote = (args: string[], timeoutMs: number) =>
    git(repo, args, {
      env: { GIT_TERMINAL_PROMPT: "0", ...sshEnv(repo) },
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

  // 브랜치 끝이 아닌 커밋은 원격 브랜치를 받아 그 이력에 있는지 본다. 동시에 확인하는 등록이 서로의 임시 ref 를 지우지 않게 이름을 매번 새로 짓는다
  const ref = `refs/orch/verify-register/${randomUUID()}`
  // fetch 는 ref 를 쓴 뒤에도 실패할 수 있어 어느 길로 나가든 지운다. 서브모듈의 원격은 이 확인에 필요 없어 받지 않는다
  try {
    const fetched = remote(["-c", "fetch.recurseSubmodules=false", "fetch", "-q", "origin", `+refs/heads/${branch}:${ref}`], FETCH_MS)
    if (fetched.code !== 0) throw unread(fetched)
    const found = git(repo, ["rev-parse", "--verify", "-q", `${head}^{commit}`])
    const ancestor = found.code === 0 ? git(repo, ["merge-base", "--is-ancestor", found.stdout.trim(), ref]) : null
    if (ancestor?.code === 0) return
    if (ancestor && ancestor.code !== 1) throw new Error(`로컬 git 으로 검증 대상 커밋을 확인하지 못했다(merge-base): ${oneLine(ancestor.stderr) || `종료 코드 ${ancestor.code}`}`)
    // 얕은 clone 은 이력이 잘려 있어 이미 push 한 커밋도 없어 보인다
    if (git(repo, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") {
      throw new Error(`얕은 clone 이라 검증 대상 커밋 ${head} 이 origin/${branch} 에 있는지 확인하지 못했다. \`git fetch --unshallow\` 로 이력을 받은 뒤 다시 한다`)
    }
    throw pushFirst(`검증 대상 커밋 ${head} 이 ${branch} 에 없다(원격 origin/${branch})`)
  } finally {
    git(repo, ["update-ref", "-d", ref])
  }
}
