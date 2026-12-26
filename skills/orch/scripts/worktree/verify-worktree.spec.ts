// worktree/verify-worktree.ts(orch worktree verify-add, verify-remove)의 main 을 같은 프로세스에서 부르고, git 은 공용 메모리 가짜로 답한다.
// 스펙: docs/features/repo/verify-worktree/spec.md 의 REQ1, REQ2.
//
// 가짜 git 은 modules/testkit/git-memory.ts 의 MemoryGit 이다. 워크트리를 만들면 폴더와 `.git` 파일을 실제로 만들고, 지우면 폴더를 지운다.
// git 이 아닌 명령은 거절로 남아 spawned 에 쌓인다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { readVerifyRecord, writeVerifyRecord } from "../lib/cleanup/verify-records.ts"
import { stateFile } from "../lib/state-layout.ts"
import { main } from "./verify-worktree.ts"

let tmp = ""
let repo = ""
let git: RepoGit

// 저장소 하나를 공용 메모리 가짜로 둔다. 테스트가 커밋과 워크트리를 만들고 HEAD 를 읽는 도우미다
class RepoGit {
  readonly memory = new MemoryGit()
  readonly main: string

  constructor(main: string) {
    this.main = main
    this.run(["init", "-q", "-b", "main", main], dirname(main))
    this.commit()
  }

  run(args: string[], cwd = this.main): string {
    const done = this.memory.run(args, { cwd })
    assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
    return done.stdout.trim()
  }

  head(): string {
    return this.run(["rev-parse", "HEAD"])
  }

  commit(): string {
    this.run(["commit", "-q", "--allow-empty", "-m", "commit"])
    return this.head()
  }

  // 실제 git 은 remote add 가 remote.origin.fetch 를 적지만 메모리 가짜는 적지 않는다
  addOrigin(url: string): void {
    this.run(["remote", "add", "origin", url])
    this.run(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"])
  }

  // 명령이 부른 fetch 의 수와, 주면 fetch 가 내는 실패 답
  fetches = 0
  fetchFails: RunResult | null = null
  // fetch 가 끝난 바로 뒤에 다른 세션이 한 일
  afterFetch: (() => void) | null = null

  // git worktree add --detach <path> <커밋>. 이미 있으면 false
  addWorktree(path: string, at: string): boolean {
    return this.memory.run(["worktree", "add", "-q", "--detach", path, at], { cwd: this.main }).code === 0
  }

  // 워크트리 안에서 커밋해 HEAD 를 옮긴다
  commitIn(path: string): void {
    this.run(["commit", "-q", "--allow-empty", "-m", "commit"], path)
  }

  // 주면 그 워크트리의 git status 가 이 오류로 실패한다. 첫 줄만 이유에 보여야 한다
  statusError: string | null = null

  // git 의 워크트리 목록에 있는 연결 워크트리의 HEAD. 없으면 undefined
  headOf(path: string): string | undefined {
    const blocks = this.run(["worktree", "list", "--porcelain"]).split("\n\n")
    const key = existsSync(path) ? realpathSync(path) : path
    const block = blocks.find((b) => b.split("\n")[0] === `worktree ${key}` && key !== this.main)
    return block
      ?.split("\n")
      .find((line) => line.startsWith("HEAD "))
      ?.slice("HEAD ".length)
  }

  // HEAD 가 거쳐 간 커밋 가운데 지금 HEAD 앞의 것. null 이면 reflog 를 읽지 못한다
  passed: string[] | null = []

  // 메모리 git 은 커밋과 시각을 담은 reflog, 서브모듈 옵션을 모른다. 그 두 꼴만 여기서 답한다
  runner(refuse: Runner): Runner {
    return (argv: string[], opts: RunOptions = {}): RunResult => {
      if (argv[0] !== "git") return refuse(argv, opts)
      if (argv.includes("fetch")) {
        this.fetches += 1
        if (this.fetchFails) return this.fetchFails
        const done = this.memory.run(argv.slice(1), { cwd: opts.cwd })
        this.afterFetch?.()
        return done
      }
      if (this.statusError && argv.includes("status")) return { code: 128, stdout: "", stderr: this.statusError, timedOut: false }
      if (!argv.includes("--format=%H %gd"))
        return this.memory.run(
          // 열쇠마다 값이 하나라 --get-all 의 답이 --get 과 같다
          argv
            .slice(1)
            .filter((arg) => arg !== "--ignore-submodules=none")
            .map((arg) => (arg === "--get-all" ? "--get" : arg)),
          { cwd: opts.cwd },
        )
      if (!this.passed) return { code: 128, stdout: "", stderr: "fatal", timedOut: false }
      const lines = [this.run(["rev-parse", "HEAD"], argv[2]), ...this.passed].map((sha) => `${sha} HEAD@{1700000000}\n`)
      return { code: 0, stdout: lines.join(""), stderr: "", timedOut: false }
    }
  }
}

async function verifyIn(cwdRepo: string, ...args: string[]): Promise<InProcessResult> {
  const done = await inProcess(() => main([...args, "--repo", cwdRepo]), {
    env: { CLAUDE_CODE_SESSION_ID: "sess-test", ORCA_TERMINAL_HANDLE: undefined, ORCH_DIR: undefined },
    runner: (argv, opts, refuse) => git.runner(refuse)(argv, opts),
  })
  assert.deepEqual(done.spawned, [], `가짜 git 이 모르는 명령을 불렀다: ${JSON.stringify(done.spawned)}`)
  return done
}

const verify = (...args: string[]) => verifyIn(repo, ...args)

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "verify-worktree-")))
  repo = join(tmp, "repo")
  git = new RepoGit(repo)
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe("orch worktree verify-add", () => {
  test("지정한 커밋에 detached 워크트리를 만들고 경로, SHA, 시각, 세션을 기록한다", async () => {
    const first = git.head()
    git.commit()
    const r = await verify("add", "--name", "pr1", "--sha", first)
    assert.equal(r.code, 0, r.stderr)
    const path = join(repo, "worktrees", "repo", "verify-pr1")
    assert.match(r.stdout, new RegExp(`^VERIFY-WORKTREE ${path} ${first}$`, "m"))
    assert.match(r.stdout, /의존성은 이 워크트리 안에서 lockfile 로 설치한다/)
    assert.equal(git.headOf(path), first)
    const record = readVerifyRecord(repo, "pr1")
    assert.ok(record, "기록이 있어야 한다")
    assert.equal(record.path, path)
    assert.equal(record.sha, first)
    assert.equal(record.session, "sess-test")
    assert.ok(Math.abs(Date.parse(record.at) - Date.now()) < 60_000)
  })

  test("워크트리 안에서 불러도 주 checkout 의 worktrees 폴더에 만든다", async () => {
    const other = join(tmp, "other-wt")
    git.addWorktree(other, git.head())
    const r = await verifyIn(other, "add", "--name", "w", "--sha", "HEAD")
    assert.equal(r.code, 0, r.stderr)
    assert.ok(existsSync(join(repo, "worktrees", "repo", "verify-w")))
  })

  test("이름이 이미 verify- 로 시작하면 폴더 이름에 접두사를 다시 붙이지 않고, 같은 이름으로 지울 수 있다", async () => {
    const r = await verify("add", "--name", "verify-login", "--sha", "HEAD")
    assert.equal(r.code, 0, r.stderr)
    const path = join(repo, "worktrees", "repo", "verify-login")
    assert.ok(existsSync(path), "verify-login 폴더가 있어야 한다")
    assert.ok(!existsSync(join(repo, "worktrees", "repo", "verify-verify-login")), "verify-verify-login 폴더가 생기면 안 된다")
    assert.equal(readVerifyRecord(repo, "verify-login")?.path, path)
    assert.equal((await verify("remove", "--name", "verify-login")).code, 0)
    assert.ok(!existsSync(path))
  })

  test("같은 이름이 이미 있으면 1 로 거부한다", async () => {
    assert.equal((await verify("add", "--name", "dup", "--sha", "HEAD")).code, 0)
    const r = await verify("add", "--name", "dup", "--sha", "HEAD")
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-EXISTS /m)
  })

  test("없는 커밋은 1, 경로를 벗어나는 이름은 사용법 오류 2 로 거부한다", async () => {
    assert.equal((await verify("add", "--name", "x", "--sha", "deadbeef")).code, 1)
    assert.equal((await verify("add", "--name", "../x", "--sha", "HEAD")).code, 2)
    assert.equal((await verify("add", "--name", "x")).code, 2)
  })
})

describe("orch worktree verify-remove", () => {
  test("산출물이 있어도 워크트리를 디스크에서 지우고 기록도 지운다", async () => {
    assert.equal((await verify("add", "--name", "done", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-done")
    writeFileSync(join(path, "build.log"), "x")
    const r = await verify("remove", "--name", "done")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path))
    assert.equal(readVerifyRecord(repo, "done"), null)
    assert.ok(git.headOf(path) === undefined, "git 의 워크트리 목록에서도 빠져야 한다")
  })

  test("움직인 HEAD 가 원격에 없으면 커밋을 잃지 않게 1 로 거부한다", async () => {
    assert.equal((await verify("add", "--name", "moved", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-moved")
    git.commitIn(path)
    const r = await verify("remove", "--name", "moved")
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-MOVED /m)
    assert.ok(existsSync(path))
  })

  test("움직인 HEAD 가 원격 추적 브랜치에 있으면 지우고, 추적 파일 변경이 있으면 거부한다", async () => {
    const origin = join(tmp, "origin.git")
    git.run(["init", "-q", "--bare", "-b", "main", origin], tmp)
    git.addOrigin(origin)
    assert.equal((await verify("add", "--name", "pushed", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-pushed")
    writeFileSync(join(repo, "code.txt"), "a")
    git.run(["add", "code.txt"])
    const next = git.commit()
    git.run(["push", "-q", "-u", "origin", "main"])
    git.run(["checkout", "-q", "--detach", next], path)
    writeFileSync(join(path, "code.txt"), "b")
    const refused = await verify("remove", "--name", "pushed")
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /^VERIFY-WORKTREE-MOVED /m)
    assert.match(refused.stderr, /추적하는 파일에 변경이 있다/)
    assert.ok(existsSync(path))
    writeFileSync(join(path, "code.txt"), "a")
    writeFileSync(join(path, "build.log"), "x")
    const removed = await verify("remove", "--name", "pushed")
    assert.equal(removed.code, 0, removed.stderr)
    assert.ok(!existsSync(path))
    assert.equal(readVerifyRecord(repo, "pushed"), null)
  })

  test("움직인 HEAD 의 추적 변경을 읽지 못하면 변경이 있다고 하지 않고 오류 첫 줄과 함께 거부한다", async () => {
    const origin = join(tmp, "origin.git")
    git.run(["init", "-q", "--bare", "-b", "main", origin], tmp)
    git.addOrigin(origin)
    assert.equal((await verify("add", "--name", "unread", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-unread")
    writeFileSync(join(repo, "code.txt"), "a")
    git.run(["add", "code.txt"])
    const next = git.commit()
    git.run(["push", "-q", "-u", "origin", "main"])
    git.run(["checkout", "-q", "--detach", next], path)
    git.statusError = "fatal: index file corrupt\nwarning: 둘째 줄\n"
    const refused = await verify("remove", "--name", "unread")
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /^VERIFY-WORKTREE-MOVED /m)
    assert.match(refused.stderr, /git 이 추적하는 파일의 변경을 읽지 못했다 \(fatal: index file corrupt\)/)
    assert.doesNotMatch(refused.stderr, /추적하는 파일에 변경이 있다/)
    assert.doesNotMatch(refused.stderr, /둘째 줄/)
    assert.ok(existsSync(path))
  })

  test("HEAD 가 그대로면 추적 변경을 읽지 못해도 지운다", async () => {
    assert.equal((await verify("add", "--name", "still", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-still")
    git.statusError = "fatal: index file corrupt\n"
    const removed = await verify("remove", "--name", "still")
    assert.equal(removed.code, 0, removed.stderr)
    assert.ok(!existsSync(path))
  })

  describe("움직인 HEAD 의 원격 확인", () => {
    const FETCH_FAILED = { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false as const }

    // 워크트리에서 만든 커밋을 원격의 topic 에 올린다. 돌려준 값은 워크트리 경로다
    async function movedToTopic(name: string): Promise<string> {
      const origin = join(tmp, "origin.git")
      git.run(["init", "-q", "--bare", "-b", "main", origin], tmp)
      git.addOrigin(origin)
      git.run(["push", "-q", "-u", "origin", "main"])
      assert.equal((await verify("add", "--name", name, "--sha", "HEAD")).code, 0)
      const path = join(repo, "worktrees", "repo", `verify-${name}`)
      git.commitIn(path)
      git.run(["push", "-q", "origin", "HEAD:refs/heads/topic"], path)
      return path
    }

    test("원격에서 지워진 브랜치에만 있으면 받아 보고 거부한다", async () => {
      const path = await movedToTopic("stale")
      const other = join(tmp, "other")
      git.run(["clone", "-q", join(tmp, "origin.git"), other], tmp)
      git.run(["push", "-q", "origin", "--delete", "topic"], other)
      const r = await verify("remove", "--name", "stale")
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /^VERIFY-WORKTREE-MOVED /m)
      assert.match(r.stderr, /원격에 없는 커밋으로 움직였다/)
      assert.ok(existsSync(path))
      assert.ok(readVerifyRecord(repo, "stale"))
    })

    test("원격을 받지 못하면 이유와 다음 명령을 내고 거부한다", async () => {
      const path = await movedToTopic("offline")
      git.fetchFails = FETCH_FAILED
      const r = await verify("remove", "--name", "offline")
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /^VERIFY-WORKTREE-MOVED /m)
      assert.match(r.stderr, /원격에 있는지 확인하지 못했다\(원격을 받지 못했다: origin: fatal: unable to access\)/)
      assert.ok(r.stderr.includes(`git -C ${repo} fetch`), r.stderr)
      assert.ok(existsSync(path))
    })

    test("받는 동안 커밋이 생겼으면 거부하고 워크트리를 남긴다", async () => {
      const path = await movedToTopic("racing")
      git.afterFetch = () => git.commitIn(path)
      const r = await verify("remove", "--name", "racing")
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, /^VERIFY-WORKTREE-MOVED /m)
      assert.ok(existsSync(path))
      assert.ok(r.stderr.includes("원격에 없는 커밋으로 움직였다"), r.stderr)
    })

    test("원격에 그대로 있으면 한 번 받아 보고 지운다", async () => {
      const path = await movedToTopic("live")
      const r = await verify("remove", "--name", "live")
      assert.equal(r.code, 0, r.stderr)
      assert.ok(!existsSync(path))
      assert.equal(git.fetches, 1)
    })

    test("HEAD 가 움직이지 않았으면 네트워크가 끊겨도 받지 않고 지운다", async () => {
      assert.equal((await verify("add", "--name", "still", "--sha", "HEAD")).code, 0)
      git.addOrigin(join(tmp, "none.git"))
      git.fetchFails = FETCH_FAILED
      const r = await verify("remove", "--name", "still")
      assert.equal(r.code, 0, r.stderr)
      assert.equal(git.fetches, 0)
    })
  })

  test("워크트리에서 만든 커밋이 어느 브랜치에도 없거나 HEAD 기록을 읽지 못하면 거부한다", async () => {
    assert.equal((await verify("add", "--name", "stray", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-stray")
    const start = git.head()
    git.commitIn(path)
    const stray = git.run(["rev-parse", "HEAD"], path)
    git.run(["checkout", "-q", "--detach", start], path)
    git.passed = [stray, start]
    const refused = await verify("remove", "--name", "stray")
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, new RegExp(`거쳐 간 커밋 ${stray} 이 어느 브랜치에도 없다`))
    git.passed = null
    assert.equal((await verify("remove", "--name", "stray")).code, 1)
    assert.ok(existsSync(path))
    git.passed = [start]
    assert.equal((await verify("remove", "--name", "stray")).code, 0)
  })

  test("같은 커밋으로 만들면 양쪽 기록에 겹쳤다고 적고, 한쪽을 지워도 남는다", async () => {
    const sha = git.head()
    for (const name of ["a", "b"]) assert.equal((await verify("add", "--name", name, "--sha", "HEAD")).code, 0)
    assert.deepEqual(readVerifyRecord(repo, "a")?.shared, [sha])
    assert.deepEqual(readVerifyRecord(repo, "b")?.shared, [sha])
    assert.equal((await verify("remove", "--name", "a")).code, 0)
    assert.deepEqual(readVerifyRecord(repo, "b")?.shared, [sha])
  })

  test("만든 뒤 같은 커밋으로 옮겨 온 상대에게 지우기 전에 적고, 적지 못하면 지우지 않는다", async () => {
    const first = git.head()
    assert.equal((await verify("add", "--name", "a", "--sha", first)).code, 0)
    const second = git.commit()
    assert.equal((await verify("add", "--name", "b", "--sha", second)).code, 0)
    assert.deepEqual(readVerifyRecord(repo, "b")?.shared, [])
    git.run(["checkout", "-q", "--detach", first], join(repo, "worktrees", "repo", "verify-b"))
    // 원자적 쓰기의 임시 파일 자리를 폴더로 막아 기록을 쓰지 못하게 한다
    const blocked = stateFile(repo, "verify-worktrees", "b.json").write((file) => {
      mkdirSync(`${file}.${process.pid}.tmp`)
      return `${file}.${process.pid}.tmp`
    })
    const refused = await verify("remove", "--name", "a")
    assert.equal(refused.code, 1)
    assert.match(refused.stdout, /^VERIFY-WORKTREE-UNMARKED /m)
    assert.ok(existsSync(join(repo, "worktrees", "repo", "verify-a")))
    rmSync(blocked, { recursive: true })
    assert.equal((await verify("remove", "--name", "a")).code, 0)
    assert.deepEqual(readVerifyRecord(repo, "b")?.shared, [first])
  })

  test("처음 만든 커밋이 강제 푸시로 어느 브랜치에도 없어도 지운다", async () => {
    const origin = join(tmp, "origin.git")
    git.run(["init", "-q", "--bare", "-b", "main", origin], tmp)
    git.addOrigin(origin)
    const base = git.head()
    const first = git.commit()
    assert.equal((await verify("add", "--name", "forced", "--sha", first)).code, 0)
    git.run(["reset", "-q", "--hard", base])
    const next = git.commit()
    git.run(["push", "-q", "-u", "origin", "main"])
    git.run(["checkout", "-q", "--detach", next], join(repo, "worktrees", "repo", "verify-forced"))
    git.passed = [first]
    const r = await verify("remove", "--name", "forced")
    assert.equal(r.code, 0, r.stderr)
  })

  test("안쪽에 다른 워크트리가 있으면 거부한다", async () => {
    assert.equal((await verify("add", "--name", "outer", "--sha", "HEAD")).code, 0)
    const inner = join(repo, "worktrees", "repo", "verify-outer", "inner")
    git.addWorktree(inner, git.head())
    const r = await verify("remove", "--name", "outer")
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-INNER /m)
    assert.ok(existsSync(inner))
  })

  // 멈춘 동안 git status 는 깨끗할 수 있다. 커밋 안 된 변경은 워크트리의 git 폴더에 있는 이 파일들만 가리킨다
  for (const [work, state] of [
    ["rebase", "rebase-merge/autostash"],
    ["git am", "rebase-apply/applying"],
    ["merge", "MERGE_AUTOSTASH"],
    ["merge", "MERGE_HEAD"],
    ["bisect", "BISECT_LOG"],
    ["cherry-pick", "sequencer/todo"],
    ["revert", "REVERT_HEAD"],
  ]) {
    test(`멈춘 ${work} 가 있으면 담아 둔 변경을 잃지 않게 거부한다`, async () => {
      assert.equal((await verify("add", "--name", "stopped", "--sha", "HEAD")).code, 0)
      const path = join(repo, "worktrees", "repo", "verify-stopped")
      const file = join(git.run(["rev-parse", "--absolute-git-dir"], path), state)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${git.head()}\n`)
      const refused = await verify("remove", "--name", "stopped")
      assert.equal(refused.code, 1)
      assert.match(refused.stdout, /^VERIFY-WORKTREE-MOVED /m)
      assert.match(refused.stderr, new RegExp(`진행 중인 ${work}`))
      assert.match(refused.stderr, /돌아온 변경은 다음 실행이 지우므로/)
      assert.ok(existsSync(path))
      assert.ok(readVerifyRecord(repo, "stopped"))
    })
  }

  test("안쪽 워크트리의 폴더를 git 모르게 옮겼으면 옛 등록만 보여도 거부하고 옮긴 폴더를 남긴다", async () => {
    assert.equal((await verify("add", "--name", "outer", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-outer")
    git.addWorktree(join(path, "inner"), git.head())
    renameSync(join(path, "inner"), join(path, "moved"))
    const r = await verify("remove", "--name", "outer")
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, /^VERIFY-WORKTREE-INNER /m)
    assert.ok(existsSync(join(path, "moved")))
  })

  test("verify-add 기록이 없는 verify- 워크트리는 worker 것일 수 있어 1 로 거부하고 남긴다", async () => {
    const path = join(repo, "worktrees", "repo", "verify-live")
    git.addWorktree(path, git.head())
    writeFileSync(join(path, "work.txt"), "x")
    const r = await verify("remove", "--name", "live")
    assert.equal(r.code, 1)
    assert.match(r.stdout, /^VERIFY-WORKTREE-UNRECORDED /m)
    assert.ok(existsSync(join(path, "work.txt")))
  })

  test("접두사 규칙을 바꾸기 전에 verify-verify-<이름> 으로 만든 워크트리도 기록의 경로로 찾아 지운다", async () => {
    const path = join(repo, "worktrees", "repo", "verify-verify-old")
    git.addWorktree(path, git.head())
    writeVerifyRecord(repo, { name: "verify-old", path, sha: git.head(), at: new Date().toISOString(), session: "sess-test" })
    const r = await verify("remove", "--name", "verify-old")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-REMOVED /m)
    assert.ok(!existsSync(path), "옛 경로의 워크트리가 지워져야 한다")
    assert.equal(readVerifyRecord(repo, "verify-old"), null)
  })

  test("워크트리가 이미 없으면 기록만 지우고 0 이다", async () => {
    assert.equal((await verify("add", "--name", "gone", "--sha", "HEAD")).code, 0)
    const path = join(repo, "worktrees", "repo", "verify-gone")
    rmSync(path, { recursive: true, force: true })
    const r = await verify("remove", "--name", "gone")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /^VERIFY-WORKTREE-ABSENT /m)
    assert.equal(readVerifyRecord(repo, "gone"), null)
    assert.ok(git.headOf(path) === undefined, "prune 으로 git 의 워크트리 목록에서 빠져야 한다")
  })
})

describe("진입점", () => {
  test("진입점은 orch worktree verify-add 와 verify-remove 를 verify-worktree.ts 의 add, remove 로 넘긴다", async () => {
    const added = await throughEntry((start) => orch(["worktree", "verify-add", "--name", "x", "--sha", "HEAD", "--repo", repo], start), tmp)
    assert.equal(added.code, 0, added.stderr)
    const removed = await throughEntry((start) => orch(["worktree", "verify-remove", "--name", "x", "--repo", repo], start), tmp)
    assert.equal(removed.code, 0, removed.stderr)
    assert.deepEqual(
      [...added.started, ...removed.started].map((s) => [s.script, s.args]),
      [
        ["worktree/verify-worktree.ts", ["add", "--name", "x", "--sha", "HEAD", "--repo", repo]],
        ["worktree/verify-worktree.ts", ["remove", "--name", "x", "--repo", repo]],
      ],
    )
  })
})
