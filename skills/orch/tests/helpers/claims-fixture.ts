// 맡음과 인계 테스트(claims*.spec.ts, handoff*.spec.ts)와 이슈 추적 테스트(issues*.spec.ts, launch-issue.spec.ts)의 준비 도구다.
// GitHub 는 상태 파일의 메모리 모델(tests/fixtures/issues-github.ts)이다. 상태 꼴은 그 파일 머리 주석이 소유한다.
// git 과 잠금은 가짜로 두고 같은 프로세스에서 판단을 부른다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withLocker } from "../../scripts/lib/flock.ts"
import { withProbe } from "../../scripts/lib/distribution/multi-mac-policy.ts"
import { withRun, withRunAsync, type RunOptions, type RunResult } from "../../scripts/lib/proc.ts"
import { POLICY, sshConfigFake } from "../fixtures/multi-mac.ts"
import { withIssuesGitHub } from "../fixtures/issues-github.ts"
import { memoryLock } from "./heavy-slot-world.ts"
import type { IssuesState } from "../fixtures/issues-github.ts"
import { issuesState, ISSUE, KEY, ME } from "./claims-data.ts"

export { claimMarker, issuesState, ISSUE, KEY, ME, PEER } from "./claims-data.ts"

type State = IssuesState

const REMOTE = "git@github.com:jon890/fos-skills.git"

export function withClaimPorts<T>(f: ClaimFixture, action: () => T): T {
  const command = ([exe, ...args]: string[], opts: RunOptions = {}): RunResult => {
    if (exe === "git") return f.git.run(args, { cwd: opts.cwd ?? f.repo, input: opts.input })
    if (exe === "ssh" && args[0] === "-G") return { code: 0, stdout: sshConfigFake(args.slice(1)), stderr: "", timedOut: false }
    throw new Error(`이슈 테스트에서 처리하지 않은 명령: ${[exe, ...args].join(" ")}`)
  }
  return withRun(command, () =>
    withRunAsync(
      async (argv, opts) => command(argv, opts),
      () =>
        withGitExec(f.git.exec, () =>
          withLocker(f.lock, () =>
            withProbe((exe, args, opts) => {
              const result = command([exe, ...args], opts)
              return { status: result.code, stdout: result.stdout }
            }, action),
          ),
        ),
    ),
  )
}

// 환경을 한 번 적용한 뒤 그 안에서 같은 저장소에 대한 호출을 여럿 시작할 수 있다.
export async function inClaim<T>(f: ClaimFixture, action: () => T | Promise<T>): Promise<T> {
  const saved = process.env
  const cwd = process.cwd()
  process.env = { ...f.env }
  process.chdir(f.repo)
  try {
    return await withClaimPorts(f, () => withIssuesGitHub(f.state, action))
  } finally {
    process.chdir(cwd)
    process.env = saved
  }
}

// 저장소 하나, 보드 항목 feat-a(이슈 연결), GitHub 메모리 모델의 상태 파일, self 가 있는 머신 정책. state 를 주면 그 상태 파일을 함께 쓴다.
// env 의 GH 는 없는 경로라 포트를 거치지 않은 gh 호출은 실패한다
export type ClaimFixture = { root: string; repo: string; board: string; state: string; env: NodeJS.ProcessEnv; git: MemoryGit; lock: ReturnType<typeof memoryLock>["lock"] }

export function claimFixture(
  comments: Array<{ id?: number; login: string; body: string }> = [],
  extra: Partial<State> = {},
  item: Record<string, unknown> | null = {},
  opts: { self?: { id: string; name: string }; state?: string } = {},
): ClaimFixture {
  const root = mkdtempSync(join(tmpdir(), "claims-"))
  const repo = join(root, "repo")
  mkdirSync(join(repo, ".orch"), { recursive: true })
  const git = new MemoryGit()
  assert.equal(git.run(["init", "-q"], { cwd: repo }).code, 0)
  assert.equal(git.run(["remote", "add", "origin", REMOTE], { cwd: repo }).code, 0)
  // 실행 경로를 별도로 검사하는 launch-worker-checks 는 이 비어 있는 저장소에 실제로 커밋한다.
  mkdirSync(join(repo, ".git", "objects"), { recursive: true })
  mkdirSync(join(repo, ".git", "refs"), { recursive: true })
  writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n")
  writeFileSync(join(repo, ".git", "config"), `[remote "origin"]\n\turl = ${REMOTE}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`)
  const board = join(repo, ".orch", "board.json")
  writeFileSync(board, JSON.stringify({ items: item === null ? [] : [{ id: "feat-a", title: "기능 A", status: "wait", issue: ISSUE, ...item }] }))
  const state = opts.state ?? join(root, "gh-state.json")
  if (!opts.state) {
    let id = 1
    writeFileSync(state, JSON.stringify(issuesState({ [KEY]: { comments: comments.map((c) => ({ id: c.id ?? id++, login: c.login, body: c.body })) } }, extra)))
  }
  const policy = join(root, "peer-boundary.json")
  writeFileSync(policy, JSON.stringify({ ...POLICY, self: opts.self ?? ME }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GH: join(root, "no-gh"),
    GITHUB_ISSUES_STATE: state,
    ORCH_MULTI_MAC_POLICY: policy,
    ORCH_OUTPUT: "short",
    ORCH_PRIVATE_WORDS: join(root, "no-words.txt"),
  }
  for (const key of ["ORCA_TERMINAL_HANDLE", "ORCH_DIR", "GITHUB_ISSUES_LOGIN"]) delete env[key]
  return { root, repo, board, state, env, git, lock: memoryLock().lock }
}
