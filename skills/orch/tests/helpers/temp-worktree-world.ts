// 임시 워크트리 테스트의 세계. git 은 공용 메모리 가짜(origin 과 checkout 하나), GitHub 는 메모리 모델, orca 는 worker 행으로 답한다.
// lib/cleanup/temp-commits.spec.ts 와 worktree/temp-worktree.spec.ts 가 함께 쓴다.

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withGitHub } from "../../scripts/lib/github/port.ts"
import type { RunResult } from "../../scripts/lib/proc.ts"
import { MemoryGitHub } from "../fixtures/github-memory-model.ts"
import { inProcess, type InProcessResult } from "./in-process.ts"

const SLUG = "owner/repo"
const answer = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })

export class TempWorld {
  readonly tmp = realpathSync(mkdtempSync(join(tmpdir(), "temp-worktree-")))
  readonly repo = join(this.tmp, "repo")
  readonly origin = join(this.tmp, "origin.git")
  readonly memory = new MemoryGit()
  readonly github = new MemoryGitHub()
  // dispatch id 에서 worker 행. 없는 id 는 orca 가 거절한다
  readonly workers: Record<string, Record<string, unknown>> = {}
  // git 명령을 가로챈다. null 이면 메모리 가짜가 답한다
  intercept: (args: string[]) => RunResult | null = () => null

  constructor() {
    this.git(["init", "-q", "--bare", "-b", "main", this.origin], this.tmp)
    this.git(["init", "-q", "-b", "main", this.repo], this.tmp)
    this.git(["remote", "add", "origin", this.origin])
    // 실제 git 의 remote add 가 적는 값. 가짜는 적지 않는다
    this.git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"])
    this.commit()
    this.git(["push", "-q", "-u", "origin", "main"])
    this.github.state.repo.url = `https://github.com/${SLUG}`
  }

  git(args: string[], cwd = this.repo): string {
    const done = this.memory.run(args, { cwd })
    assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
    return done.stdout.trim()
  }

  commit(): string {
    this.git(["commit", "-q", "--allow-empty", "-m", "commit"])
    return this.git(["rev-parse", "HEAD"])
  }

  // 원격에만 있는 참조를 둔다. GitHub 의 refs/pull/<번호>/head 도 이렇게 만든다
  remoteRef(ref: string, sha: string): void {
    this.git(["push", "-q", "origin", `${sha}:refs/heads/carry`])
    this.git(["update-ref", ref, sha], this.origin)
    this.git(["push", "-q", "origin", "--delete", "carry"])
  }

  // 그 커밋이 든 PR 로 GitHub 가 답할 번호. 주지 않은 커밋은 push 한 적 없는 커밋처럼 422 다
  pullsOf(sha: string, numbers: number[]): void {
    this.github.state.rest[this.pullsEndpoint(sha)] = [numbers.map((number) => ({ number }))]
  }

  notPushed(sha: string): void {
    this.github.failNext("repos.rest", { kind: "exit", code: 1, stderr: `gh: No commit found for SHA: ${sha} (HTTP 422)\n` })
  }

  private pullsEndpoint(sha: string): string {
    return `repos/${SLUG}/commits/${sha}/pulls?per_page=100`
  }

  // git 의 참조와 그 커밋. 바뀌지 않았는지 볼 때 쓴다
  refs(prefix: string): string {
    return this.git(["for-each-ref", "--format=%(refname) %(objectname)", prefix])
  }

  private orca(args: string[]): RunResult {
    const at = (flag: string) => args[args.indexOf(flag) + 1]
    if (args[1] === "worker-show") {
      const row = this.workers[at("--dispatch")]
      if (!row) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "not_found", message: "dispatch 가 없다" } }), stderr: "", timedOut: false }
      return answer({ dispatch: { id: row.dispatchId, runId: row.runId, status: row.dispatchStatus }, worker: {} })
    }
    assert.equal(args[1], "worker-list")
    return answer({ scope: { source: "flag" }, workers: Object.values(this.workers).filter((row) => row.runId === at("--run")), page: {} })
  }

  // 가짜는 열쇠마다 값이 하나라 여러 값은 줄바꿈이 든 값 하나로 둔다. 실제 git 처럼 --get-all 은 모두, --get 은 마지막 값만 낸다
  private config(args: string[], cwd?: string): RunResult | null {
    const [name, option] = args.slice(-3)
    if (name !== "config" || (option !== "--get" && option !== "--get-all")) return null
    const all = this.memory.run([...args.slice(0, -2), "--get", args.at(-1) as string], { cwd })
    return option === "--get-all" || all.code !== 0 ? all : { ...all, stdout: `${all.stdout.slice(0, -1).split("\n").at(-1)}\n` }
  }

  // action 을 이 세계에서 같은 프로세스로 부른다
  async run(action: () => Promise<number> | number, cwd = this.repo): Promise<InProcessResult> {
    const done = await inProcess(() => withGitHub(this.github, action), {
      cwd,
      env: { CLAUDE_CODE_SESSION_ID: "sess-test", ORCA_TERMINAL_HANDLE: undefined, ORCH_DIR: undefined, ORCA: undefined },
      runner: (argv, opts, refuse) => {
        if (argv[0] === "orca") return this.orca(argv.slice(1))
        if (argv[0] !== "git") return refuse(argv, opts)
        const args = argv.slice(1)
        return this.intercept(args) ?? this.config(args, opts.cwd) ?? this.memory.run(args, { cwd: opts.cwd })
      },
    })
    assert.deepEqual(done.spawned, [], `가짜가 모르는 명령을 불렀다: ${JSON.stringify(done.spawned)}`)
    return done
  }
}
