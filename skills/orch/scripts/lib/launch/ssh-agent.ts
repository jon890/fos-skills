// Codex worker 의 워크트리가 코디네이터의 ssh-agent 를 쓰게 하는 설정이다.
//
// Codex 는 사용자의 `shell_environment_policy.inherit = "core"` 설정이 있으면 자식 셸의 환경 변수에서 SSH_AUTH_SOCK 을 뺀다.
// 그러면 worker 의 git fetch, push 가 `Permission denied (publickey)` 로 막힌다(2026-11-01 실측).
// Orca 의 worker-start 에는 Codex 실행 인자(-c)를 넘길 옵션이 없다. 소켓 경로는 워크트리 단위 Git 설정에 둔다.
//
//     configureSshAgent(worktree, sock)   워크트리 단위 설정(`git config --worktree`)에 core.sshCommand 를 둔다
//     configureShellSshAgent(worktree, sock)   일반 ssh 명령이 읽을 orch.sshAgentSocket 을 둔다
//     worktreeSshAgentLines(repo, apply, sock)   doctor 와 loop start 에서 낡은 워크트리 소켓을 찾고 갱신한다
//
// 공유 설정(.git/config)에는 sshCommand 를 쓰지 않는다. 다른 워크트리와 주 checkout 의 ssh 가 바뀌면 안 된다.
// 워크트리 단위 설정은 `extensions.worktreeConfig` 가 켜져 있어야 해서, 꺼져 있으면 공유 설정에서 켠다(lib/launch/worktree-config.ts 의 enableWorktreeConfig).
// 사용자가 이미 core.sshCommand 를 정했으면(어느 범위든) 덮지 않는다. 이 함수가 앞서 둔 값(`ssh -o IdentityAgent=` 로 시작하거나, 저장한 orch.sshAgentSocket 으로 만든 명령과 같다)만 새 소켓으로 갱신한다.
// core.bare 나 core.worktree 가 공유 설정에 있으면 extensions.worktreeConfig 를 켜지 않고 건너뛴다. 그 판정은 lib/launch/worktree-config.ts 가 소유한다.

import { statSync } from "node:fs"
import { run } from "../proc.ts"
import { git } from "../git.ts"
import { shQuote } from "../py.ts"
import { enableWorktreeConfig, setGitConfig } from "./worktree-config.ts"

export type SshAgentResult = { status: "set"; command: string } | { status: "skipped"; reason: string } | { status: "failed"; reason: string }

const OURS = /^ssh -o IdentityAgent=/
const SHELL_SOCKET_KEY = "orch.sshAgentSocket"
const SHELL_SSH_AGENT_ENV = `SSH_AUTH_SOCK="\${SSH_AUTH_SOCK:-$(git config --worktree --get ${SHELL_SOCKET_KEY})}"`

// `ssh -o IdentityAgent=<sock>` 한 줄. git 이 이 값을 셸로 풀고, ssh 는 -o 값을 설정 파일 문법으로 읽는다.
// 그래서 공백이 든 경로는 ssh 쪽 큰따옴표와 셸 쪽 작은따옴표를 모두 입힌다. 큰따옴표와 줄바꿈이 든 경로는 만들지 않는다(null).
export function sshCommandFor(sock: string): string | null {
  if (!sock || /["\r\n\0]/.test(sock)) return null
  const option = /\s/.test(sock) ? `IdentityAgent="${sock}"` : `IdentityAgent=${sock}`
  return `ssh -o ${shQuote(option)}`
}

// 앞서 저장한 소켓으로 만든 명령. 공백이 든 소켓은 따옴표가 붙어 앞부분만으로는 사용자가 정한 명령과 구분하지 못한다
function savedCommand(worktree: string): string | null {
  return sshCommandFor(git(worktree, ["config", "--worktree", "--get", SHELL_SOCKET_KEY]).stdout.replace(/\r?\n$/, ""))
}

export function configureSshAgent(worktree: string, sock: string | undefined): SshAgentResult {
  if (!sock) return { status: "skipped", reason: "SSH_AUTH_SOCK 이 없다" }
  const command = sshCommandFor(sock)
  if (command === null) return { status: "skipped", reason: "SSH_AUTH_SOCK 값에 큰따옴표나 줄바꿈이 있어 설정으로 옮길 수 없다" }
  const inside = git(worktree, ["rev-parse", "--is-inside-work-tree"])
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return { status: "skipped", reason: "git 작업 트리가 아니다" }

  const existing = git(worktree, ["config", "--get", "core.sshCommand"])
  const current = existing.stdout.trim()
  if (existing.code === 0 && current && !OURS.test(current) && current !== savedCommand(worktree)) return { status: "skipped", reason: `core.sshCommand 가 이미 있다: ${current}` }

  const enabled = enableWorktreeConfig(worktree)
  if (!enabled.ok) return { status: enabled.status, reason: enabled.reason }
  const done = setGitConfig(worktree, ["--worktree", "core.sshCommand", command])
  if (done.code !== 0) return { status: "failed", reason: `core.sshCommand 를 쓰지 못했다: ${done.stderr.trim()}` }
  return { status: "set", command }
}

export function configureShellSshAgent(worktree: string, sock: string | undefined): SshAgentResult {
  const inside = git(worktree, ["rev-parse", "--is-inside-work-tree"])
  if (inside.code !== 0 || inside.stdout.trim() !== "true") return { status: "skipped", reason: "git 작업 트리가 아니다" }

  if (!sock || /[\r\n\0]/.test(sock)) {
    // --worktree 는 확장이 꺼져 있으면 --local 로 동작한다. 그때는 공유 설정을 건드리지 않는다.
    const enabled = git(worktree, ["config", "--local", "--type=bool", "--get", "extensions.worktreeConfig"])
    if (enabled.stdout.trim() === "true") {
      const removed = setGitConfig(worktree, ["--worktree", "--unset-all", SHELL_SOCKET_KEY])
      if (removed.code !== 0 && removed.code !== 5) return { status: "failed", reason: `${SHELL_SOCKET_KEY} 를 지우지 못했다: ${removed.stderr.trim()}` }
    }
    return { status: "skipped", reason: "쓸 수 있는 SSH_AUTH_SOCK 이 없다" }
  }

  const enabled = enableWorktreeConfig(worktree)
  if (!enabled.ok) return { status: enabled.status, reason: enabled.reason }
  const done = setGitConfig(worktree, ["--worktree", "--replace-all", SHELL_SOCKET_KEY, sock])
  if (done.code !== 0) return { status: "failed", reason: `${SHELL_SOCKET_KEY} 를 쓰지 못했다: ${done.stderr.trim()}` }
  return { status: "set", command: SHELL_SSH_AGENT_ENV }
}

function isSocket(path: string): boolean | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isSocket() ?? false
  } catch {
    return undefined
  }
}

export function worktreeSshAgentLines(repo: string, apply: boolean, sock = process.env.SSH_AUTH_SOCK): string[] {
  const enabled = git(repo, ["config", "--local", "--type=bool", "--get", "extensions.worktreeConfig"])
  if (enabled.stdout.trim() !== "true") return []
  const listed = git(repo, ["worktree", "list", "--porcelain", "-z"])
  if (listed.code !== 0) return []
  const command = apply && sock && isSocket(sock) ? sshCommandFor(sock) : null
  const lines: string[] = []
  for (const field of listed.stdout.split("\0")) {
    if (!field.startsWith("worktree ")) continue
    const worktree = field.slice("worktree ".length)
    const saved = git(worktree, ["config", "--worktree", "--get", SHELL_SOCKET_KEY])
    const old = saved.stdout.replace(/\r?\n$/, "")
    if (saved.code !== 0 || !old || isSocket(old) !== false) continue
    if (!command || !sock) {
      lines.push(`SSH-SOCKET-STALE ${worktree} ${old}`)
      continue
    }
    // orch 가 저장한 소켓과 정확히 짝이 맞는 명령만 갱신한다. 사용자가 지정한 명령은 그대로 둔다.
    const current = git(worktree, ["config", "--worktree", "--get", "core.sshCommand"])
    if (current.code === 0 && current.stdout.replace(/\r?\n$/, "") === sshCommandFor(old)) {
      const updated = setGitConfig(worktree, ["--worktree", "core.sshCommand", command])
      if (updated.code !== 0) {
        lines.push(`SSH-SOCKET-UPDATE-FAIL ${worktree} core.sshCommand ${updated.stderr.trim()}`)
        continue
      }
    }
    const updated = configureShellSshAgent(worktree, sock)
    if (updated.status === "set") lines.push(`SSH-SOCKET-UPDATED ${worktree} ${sock}`)
    else lines.push(`SSH-SOCKET-UPDATE-FAIL ${worktree} ${updated.reason}`)
  }
  return lines
}

// doctor 를 실행한 셸에서 일반 ssh 가 쓰는 에이전트를 확인한다. git 의 core.sshCommand 는 이 검사에 영향을 주지 않는다.
// ssh-add 출력에는 키 정보가 있으므로 출력하지 않고 종료 코드만 읽는다. 로그인이나 원격 접속은 하지 않는다.
export function shellSshAgentLines(env: NodeJS.ProcessEnv = process.env): string[] {
  const help = `git 의 core.sshCommand 는 일반 ssh 에 적용되지 않는다. 로컬 Codex worker 는 워크트리에서 \`${SHELL_SSH_AGENT_ENV} orch doctor\` 로 다시 확인한다. Access 로그인 만료로 단정하지 않는다`
  if (!env.SSH_AUTH_SOCK) return [`SSH-AGENT-MISSING 이 셸에 SSH_AUTH_SOCK 이 없다. ${help}`]
  const checked = run(["ssh-add", "-l"], { env, timeoutMs: 3_000 })
  if (checked.code === 0) return []
  if (checked.code === 1) return ["SSH-AGENT-NO-KEY 이 셸의 에이전트에 키가 없다. 필요한 키를 에이전트에 등록한 뒤 다시 확인한다"]
  return [`SSH-AGENT-UNAVAILABLE 이 셸에서 ssh-agent 연결을 확인하지 못했다(종료 코드 ${checked.code}). ${help}`]
}
