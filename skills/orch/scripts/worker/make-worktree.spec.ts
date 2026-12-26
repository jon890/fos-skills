// make-worktree.ts 와 worktree-deny.ts 를 git 메모리 가짜(modules/testkit/git-memory.ts)의 저장소로 본다. 원격은 가짜 안의 bare 저장소다.
// 프로세스를 띄우지 않는다. 두 스크립트의 main 을 이 프로세스에서 부르고(tests/helpers/in-process.ts) git 은 메모리 가짜가 답한다.
// 작업 파일과 info/exclude 는 디스크의 실제 파일이라 설정 파일 복사, exclude 쓰기, 파일 쓰기 오류는 실제로 일어난다.
// Orca 의 표시 설정 조회는 아래 runner 가 답한다(정하지 않으면 실패해 읽지 못한 것으로 본다).
// 진입점(bin/orch.ts)이 `orch worker worktree`, `orch worker check`, `orch worker deny` 를 어느 스크립트로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { withGitExec } from "../../../../modules/kit/git-exec.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { registerRun } from "../lib/coordinator/loop.ts"
import type { RunOptions, RunResult, Runner } from "../lib/proc.ts"
import { main as makeWorktree } from "./make-worktree.ts"
import { addDenyRules, main as worktreeDeny } from "./worktree-deny.ts"

const DENY = ["Bash(pkill:*)", "Bash(killall:*)", "Bash(gh pr merge:*)"]
const ORCA = "fake-orca"

let tmp: string
let origin: string
let repo: string
let spec: string
let mem: MemoryGit
// Orca 의 externalWorktreeVisibility. null 이면 Orca 조회가 실패한다
let visibility: string | null
// 저장소의 post-checkout 훅이 실패하는지. Git 은 워크트리를 다 만든 뒤 훅의 종료 코드로 끝난다
let hookFails: boolean
let env: Record<string, string | undefined>
// 가짜보다 먼저 답하는 함수. null 을 내면 가짜가 답한다. 원격이 끊기거나 git 이 실패한 때를 꾸민다
let intercept: ((argv: string[]) => RunResult | null) | null

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "make-worktree-")))
  mem = new MemoryGit()
  visibility = null
  hookFails = false
  intercept = null
  env = { ORCA, ORCH_OUTPUT: undefined }
  origin = join(tmp, "repo-origin.git")
  repo = join(tmp, "repo")
  git("init", "-q", "--bare", "-b", "main", origin)
  git("clone", "-q", origin, repo)
  git("-C", repo, "commit", "-q", "--allow-empty", "-m", "init")
  git("-C", repo, "push", "-q", "-u", "origin", "main")
  spec = join(tmp, "spec-x.md")
  writeFileSync(spec, "# 지시서\n\n대상 저장소: `owner/repo`.\n브랜치: `feature/x`(최신 origin/main 에서).\n")
})

afterEach(() => rmSync(tmp, { recursive: true, force: true }))

function git(...args: string[]): string {
  const done = mem.run(args, { cwd: tmp })
  assert.equal(done.code, 0, `git ${args.join(" ")} 실패: ${done.stderr}`)
  return done.stdout.trim()
}

function gitCode(...args: string[]): number {
  return mem.run(args, { cwd: tmp }).code
}

// git 은 메모리 가짜, Orca 의 저장소 조회는 visibility 로 답한다. 그 밖의 명령은 거절로 남긴다
function runner(argv: string[], opts: RunOptions, refuse: Runner): RunResult {
  const answered = intercept?.(argv)
  if (answered) return answered
  if (argv[0] === "git") {
    // 메모리 가짜는 ls-remote 의 --exit-code 를 모른다. 찾은 ref 가 없으면 2 다
    if (argv.includes("--exit-code")) {
      const found = mem.run(
        argv.slice(1).filter((word) => word !== "--exit-code"),
        { cwd: opts.cwd },
      )
      return found.code === 0 && !found.stdout ? { ...found, code: 2 } : found
    }
    const done = mem.run(argv.slice(1), { cwd: opts.cwd })
    return hookFails && argv.includes("worktree") && argv.includes("add") && done.code === 0 ? { ...done, code: 1, stderr: "post-checkout 실패\n" } : done
  }
  if (argv[0] === ORCA) {
    if (visibility === null) return { code: 127, stdout: "", stderr: "orca: 없다\n", timedOut: false }
    return { code: 0, stdout: `${JSON.stringify({ result: { repo: { externalWorktreeVisibility: visibility } } })}\n`, stderr: "", timedOut: false }
  }
  return refuse(argv, opts)
}

type Result = { status: number; stdout: string; stderr: string }

// 스크립트의 main 을 cwd 에서 부른다. lib/proc.ts 를 거치지 않는 git(modules/kit/git-exec.ts)도 메모리 가짜가 답한다
async function call(main: (argv: string[]) => number, args: string[], cwd = tmp): Promise<Result> {
  const r = await inProcess(() => withGitExec(mem.exec, () => main(args)), { cwd, env, runner })
  assert.deepEqual(r.spawned, [], "가짜가 모르는 명령")
  return { status: r.code, stdout: r.stdout, stderr: r.stderr }
}

const node = (script: "make" | "deny", args: string[], cwd?: string) => call(script === "make" ? makeWorktree : worktreeDeny, args, cwd)

async function runScript(args: string[], code = 0): Promise<string> {
  const done = await node("make", args)
  assert.equal(done.status, code, done.stdout + done.stderr)
  return done.stdout + done.stderr
}

function make(extra: string[] = [], code = 0): Promise<string> {
  return runScript(["--repo", repo, "--spec", spec, "--name", "x", ...extra], code)
}

const wt = () => join(repo, "worktrees", "repo", "x")

const failed = (stderr: string, code = 128): RunResult => ({ code, stdout: "", stderr, timedOut: false })
const localBranch = (name: string) => gitCode("-C", repo, "rev-parse", "--verify", "-q", `refs/heads/${name}`) === 0

function fakeOrca(value: string): void {
  visibility = value
}

// 메모리 가짜는 info 폴더만 만들고 exclude 파일은 처음 쓸 때 생긴다
function addToExclude(line: string): void {
  const exclude = join(repo, ".git/info/exclude")
  writeFileSync(exclude, `${existsSync(exclude) ? readFileSync(exclude, "utf8") : ""}${line}\n`)
}

function settings(): { model?: string; permissions: { allow?: string[]; deny: string[] } } {
  return JSON.parse(readFileSync(join(wt(), ".claude/settings.local.json"), "utf8"))
}

describe("워크트리 만들기", () => {
  test("지시서 브랜치를 최신 origin 기준 위에 upstream 없이 만든다", async () => {
    const other = join(tmp, "other")
    git("clone", "-q", origin, other)
    git("-C", other, "commit", "-q", "--allow-empty", "-m", "newer")
    git("-C", other, "push", "-q", "origin", "main")
    const r = await node("make", ["--repo", repo, "--spec", spec, "--name", "x", "--base", "origin/main"])
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout.trim(), wt())
    assert.equal(git("-C", wt(), "branch", "--show-current"), "feature/x")
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", other, "rev-parse", "HEAD"))
    // push 전에는 upstream 이 없다. 있으면 gone 으로 보여 정리 스크립트가 머지된 것으로 읽는다
    assert.notEqual(gitCode("-C", wt(), "rev-parse", "@{u}"), 0)
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("외부 워크트리를 숨기는 저장소는 만들기 전에 거부한다", async () => {
    fakeOrca("hide")
    const out = await make([], 1)
    assert.match(out, /externalWorktreeVisibility 가 hide/)
    assert.ok(out.includes(`orca repo set --repo path:${repo} --external-worktree-visibility show`), out)
    assert.equal(existsSync(join(repo, "worktrees")), false)
    assert.notEqual(gitCode("-C", repo, "rev-parse", "--verify", "-q", "refs/heads/feature/x"), 0)
  })

  test("보이거나 읽지 못한 표시 설정이면 이어 간다", async () => {
    fakeOrca("show")
    await make()
    assert.ok(existsSync(wt()))
  })

  test("--resume-remote 는 원격 끝에서 만들고 upstream 을 건다", async () => {
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "PR latest")
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    await make(["--resume-remote"])
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", repo, "rev-parse", "origin/feature/x"))
    assert.notEqual(git("-C", wt(), "rev-parse", "HEAD"), git("-C", repo, "rev-parse", "origin/main"))
    assert.equal(git("-C", wt(), "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"), "origin/feature/x")
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("post-checkout 훅이 실패해 워크트리만 남아도 deny 규칙을 두고, 실패로 끝내며 이어 띄울 경로를 알린다", async () => {
    hookFails = true
    const out = await make([], 1)
    assert.match(out, /post-checkout 실패/)
    assert.ok(out.includes(`--worktree path:${wt()}`), out)
    assert.deepEqual(settings().permissions.deny, DENY)
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("원격에서 지운 브랜치의 낡은 추적 ref 로 새 브랜치를 막거나 옛 기준 커밋에서 만들지 않는다", async () => {
    for (const name of ["feature/x", "old-base"]) {
      git("-C", repo, "push", "-q", "origin", `HEAD:${name}`)
      git("-C", repo, "fetch", "-q", "origin")
      git("-C", origin, "update-ref", "-d", `refs/heads/${name}`)
      assert.equal(gitCode("-C", repo, "rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`), 0)
    }
    assert.match(await make(["--base", "old-base"], 1), /origin\/old-base 가 없다/)
    await make()
    assert.equal(git("-C", wt(), "branch", "--show-current"), "feature/x")
  })

  test("기준 브랜치로 origin/HEAD 를 주면 원격의 기본 브랜치에서 만든다", async () => {
    // 메모리 가짜는 추적 ref 의 심볼릭 링크를 풀지 않는다. 같은 커밋을 가리키는 ref 로 둔다
    git("-C", repo, "update-ref", "refs/remotes/origin/HEAD", git("-C", repo, "rev-parse", "origin/main"))
    await make(["--base", "origin/HEAD"])
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", repo, "rev-parse", "origin/main"))
  })

  test("원격 브랜치가 이미 있어 거부할 때 --resume-remote 를 안내한다", async () => {
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    assert.match(await make([], 1), /이미 있다\. 그 브랜치를 이어 받으려면 --resume-remote/)
    assert.equal(existsSync(wt()), false)
  })

  test("--resume-remote 는 원격 브랜치가 없으면 거부한다", async () => {
    assert.match(await make(["--resume-remote"], 1), /이어 받을 원격 브랜치/)
    assert.equal(existsSync(wt()), false)
  })

  test("--resume-remote 는 로컬 브랜치를 덮어쓰지 않는다", async () => {
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    git("-C", repo, "branch", "feature/x")
    assert.match(await make(["--resume-remote"], 1), /로컬 브랜치/)
  })

  test("--resume-remote 는 지워진 원격 브랜치의 낡은 tracking ref 를 믿지 않는다", async () => {
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    git("-C", repo, "fetch", "origin")
    git("-C", origin, "update-ref", "-d", "refs/heads/feature/x")
    git("-C", repo, "rev-parse", "--verify", "origin/feature/x")
    assert.match(await make(["--resume-remote"], 1), /이어 받을 원격 브랜치/)
    assert.equal(existsSync(wt()), false)
    assert.notEqual(gitCode("-C", repo, "rev-parse", "--verify", "feature/x"), 0)
  })

  test("로컬 설정을 복사한다", async () => {
    mkdirSync(join(repo, ".claude"))
    writeFileSync(join(repo, ".claude/settings.local.json"), "{}")
    addToExclude("/.claude/")
    await make()
    assert.ok(existsSync(join(wt(), ".claude/settings.local.json")))
  })

  test("기존 원격 브랜치는 거부한다", async () => {
    git("-C", repo, "push", "-q", "origin", "main:feature/x")
    assert.match(await make([], 1), /origin\/feature\/x/)
    assert.equal(existsSync(wt()), false)
  })

  test("기존 로컬 브랜치는 거부한다", async () => {
    git("-C", repo, "branch", "feature/x")
    await make([], 1)
  })

  test("이미 있는 경로는 거부한다", async () => {
    mkdirSync(wt(), { recursive: true })
    assert.match(await make([], 1), /경로가 이미 있다/)
  })

  test("worker 워크트리에서 준 상대 저장소 경로는 주 checkout 옆의 저장소를 가리킨다", async () => {
    const sibling = join(tmp, "sibling")
    git("clone", "-q", origin, sibling)
    const worker = join(repo, "worktrees", "repo", "w1")
    git("-C", repo, "worktree", "add", "-q", "-b", "w1", worker, "origin/main")
    const done = await node("make", ["--repo", "../sibling", "--spec", spec, "--name", "x"], worker)
    assert.equal(done.status, 0, done.stdout + done.stderr)
    const made = join(sibling, "worktrees", "sibling", "x")
    assert.equal(done.stdout.trim(), made)
    assert.equal(git("-C", made, "branch", "--show-current"), "feature/x")
    assert.ok(!existsSync(join(repo, "worktrees", "repo", "sibling")))
  })

  test("worker 워크트리의 하위 폴더에서 준 상대 저장소 경로는 주 checkout 의 같은 하위 폴더에서 푼다", async () => {
    const sibling = join(tmp, "sibling")
    git("clone", "-q", origin, sibling)
    const worker = join(repo, "worktrees", "repo", "w1")
    git("-C", repo, "worktree", "add", "-q", "-b", "w1", worker, "origin/main")
    mkdirSync(join(worker, "docs"))
    const done = await node("make", ["--repo", "../../sibling", "--spec", spec, "--name", "x"], join(worker, "docs"))
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(done.stdout.trim(), join(sibling, "worktrees", "sibling", "x"))
  })

  test("git 저장소가 아닌 폴더를 주면 명령을 부른 작업 폴더의 저장소에 대신 만들지 않는다", async () => {
    const plain = join(tmp, "plain")
    mkdirSync(plain)
    const done = await node("make", ["--repo", plain, "--spec", spec, "--name", "x"], repo)
    assert.equal(done.status, 2, done.stdout + done.stderr)
    assert.match(done.stderr, /git 저장소가 아니다/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
    assert.equal(localBranch("feature/x"), false)
  })

  test("origin 을 받지 못하면 전에 받아 둔 낡은 기준 커밋에서 만들지 않는다", async () => {
    intercept = (argv) => (argv.includes("fetch") ? failed("fatal: Could not read from remote repository.\n") : null)
    assert.match(await make([], 1), /git fetch origin 실패/)
    assert.equal(existsSync(wt()), false)
    assert.equal(localBranch("feature/x"), false)
  })

  test("기준 브랜치를 주지 않으면 main 이 있어도 저장소의 기본 브랜치에서 만든다", async () => {
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "develop")
    git("-C", repo, "push", "-q", "origin", "HEAD:develop")
    git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop")
    await make()
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", origin, "rev-parse", "develop"))
    assert.notEqual(git("-C", wt(), "rev-parse", "HEAD"), git("-C", origin, "rev-parse", "main"))
  })

  test("기준 브랜치를 주지 않았고 저장소의 기본 브랜치도 읽지 못하면 main 에서 만든다", async () => {
    intercept = (argv) => (argv.includes("symbolic-ref") ? failed("fatal: ref refs/remotes/origin/HEAD is not a symbolic ref\n") : null)
    await make()
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", origin, "rev-parse", "main"))
  })

  test("원격의 기본 브랜치 이름이 바뀌었으면 옛 기본 브랜치의 낡은 커밋에서 만들지 않고, origin/HEAD 를 맞추는 명령을 알린다", async () => {
    // 원격의 master 를 main 으로 바꾼 뒤다. 로컬의 origin/HEAD 와 추적 ref 는 옛 이름으로 남는다
    git("-C", repo, "push", "-q", "origin", "HEAD:master")
    git("-C", repo, "fetch", "-q", "origin")
    git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master")
    git("-C", origin, "update-ref", "-d", "refs/heads/master")
    git("-C", repo, "commit", "-q", "--allow-empty", "-m", "newer")
    git("-C", repo, "push", "-q", "origin", "HEAD:main")
    const out = await make([], 1)
    assert.match(out, /origin\/master 가 없다/)
    assert.ok(out.includes(`git -C ${repo} remote set-head origin -a`), out)
    assert.equal(existsSync(wt()), false)
    assert.equal(localBranch("feature/x"), false)
    git("-C", repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    await make()
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", origin, "rev-parse", "main"))
  })

  test("원격을 읽지 못해 저장소의 기본 브랜치가 아직 있는지 모르면 없다고 하지 않고, 확인하지 못했다고 알리며 만든다", async () => {
    intercept = (argv) => (argv.includes("ls-remote") ? failed("fatal: Could not read from remote repository.\n") : null)
    const out = await make()
    assert.match(out, /경고: origin\/main 브랜치가 원격에 아직 있는지 확인하지 못했다/)
    assert.doesNotMatch(out, /가 없다/)
    assert.equal(git("-C", wt(), "rev-parse", "HEAD"), git("-C", repo, "rev-parse", "origin/main"))
  })

  test("기준 브랜치가 원격에서 지워졌어도 --resume-remote 는 원격에 있는 작업 브랜치를 이어 받는다", async () => {
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    await make(["--resume-remote", "--base", "merged-base"])
    assert.equal(git("-C", wt(), "branch", "--show-current"), "feature/x")
  })

  test("원격 브랜치를 다시 확인하지 못하면 받아 둔 같은 이름의 브랜치가 지워졌다고 보고 새로 만들지 않는다", async () => {
    git("-C", repo, "push", "-q", "origin", "HEAD:feature/x")
    intercept = (argv) => (argv.includes("ls-remote") ? failed("fatal: Could not read from remote repository.\n") : null)
    assert.match(await make([], 1), /원격 브랜치 origin\/feature\/x 가 이미 있다/)
    assert.equal(existsSync(wt()), false)
    assert.equal(localBranch("feature/x"), false)
  })

  test("방금 받은 기준 브랜치를 원격에서 다시 확인하지 못했다고 새 작업을 막지 않는다", async () => {
    intercept = (argv) => (argv.includes("ls-remote") ? failed("fatal: Could not read from remote repository.\n") : null)
    await make(["--base", "main"])
    assert.equal(git("-C", wt(), "branch", "--show-current"), "feature/x")
  })

  for (const [left, prepare] of [
    ["아무것도 남지 않으면", () => {}],
    ["빈 폴더만 남으면", () => mkdirSync(wt(), { recursive: true })],
  ] as const)
    test(`git worktree add 가 실패하고 ${left} 워크트리가 있는 것처럼 경로를 내거나 이어 띄우라고 하지 않는다`, async () => {
      intercept = (argv) => {
        if (!argv.includes("worktree") || !argv.includes("add")) return null
        prepare()
        return failed("fatal: 디스크가 찼다\n")
      }
      const done = await node("make", ["--repo", repo, "--spec", spec, "--name", "x"])
      assert.equal(done.status, 1, done.stdout + done.stderr)
      assert.equal(done.stdout, "")
      assert.match(done.stderr, /디스크가 찼다/)
      assert.doesNotMatch(done.stderr, /워크트리는 남았다/)
      assert.equal(existsSync(join(wt(), ".claude")), false)
    })

  test("info/exclude 의 마지막 줄에 줄바꿈이 없어도 그 무시 규칙을 깨지 않는다", async () => {
    writeFileSync(join(repo, ".git/info/exclude"), "/secret.env")
    writeFileSync(join(repo, "secret.env"), "x\n")
    await make()
    // 규칙이 붙어 한 줄이 되면 비밀 파일과 워크트리 폴더가 둘 다 추적하지 않는 파일로 보인다
    assert.equal(git("-C", repo, "status", "--porcelain"), "")
  })

  test("워크트리 이름을 빠뜨리면 워크트리들을 모아 두는 폴더 자체를 워크트리로 만들지 않는다", async () => {
    assert.match(await runScript(["--repo", repo, "--spec", spec], 2), /--repo 와 --name/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
    assert.equal(localBranch("feature/x"), false)
  })

  test("다른 Run 이 메인인 저장소에는 워크트리를 만들지 않고, 우회하는 이유를 주면 만든다", async () => {
    const registered = await inProcess(
      () =>
        withGitExec(mem.exec, () => {
          registerRun(repo, "main", null, false, "tm")
          return 0
        }),
      { cwd: tmp, env, runner },
    )
    assert.equal(registered.code, 0, registered.stderr)
    const answers: Record<string, unknown> = {
      "run-current": { run: { id: "other" } },
      "run-list": { runs: [{ id: "main", coordinator_handle: "tm" }] },
      list: { terminals: [{ handle: "tm", agentIdentity: "codex" }] },
      send: { message: { id: "notice" } },
    }
    intercept = (argv) => (argv[0] === ORCA && argv[2] in answers ? { code: 0, stdout: JSON.stringify({ ok: true, result: answers[argv[2]] }), stderr: "", timedOut: false } : null)
    assert.match(await make([], 1), /NOT-MAIN main=main caller=other/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
    assert.equal(localBranch("feature/x"), false)
    await make(["--not-main", "메인이 맡겼다"])
    assert.ok(existsSync(wt()))
  })

  test("주 checkout 에서 준 상대 저장소 경로는 작업 폴더 기준 그대로다", async () => {
    const done = await node("make", ["--repo", ".", "--spec", spec, "--name", "x"], repo)
    assert.equal(done.status, 0, done.stdout + done.stderr)
    assert.equal(done.stdout.trim(), wt())
  })
})

describe("deny 규칙", () => {
  test("새 워크트리에 다른 worker 의 자원을 빼앗는 명령을 막는 규칙을 둔다", async () => {
    await make()
    assert.deepEqual(settings().permissions.deny, DENY)
    // 새로 만든 설정 파일 때문에 워크트리가 dirty 해지면 remove-worktree 가 거부한다
    assert.equal(git("-C", wt(), "status", "--porcelain"), "")
  })

  test("복사한 설정의 키는 남기고 없는 규칙만 한 번 더한다", async () => {
    mkdirSync(join(repo, ".claude"))
    writeFileSync(join(repo, ".claude/settings.local.json"), JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(pkill:*)"] } }))
    addToExclude("/.claude/")
    await make()
    const again = await node("deny", [wt()])
    assert.equal(again.status, 0, again.stderr)
    const got = settings()
    assert.equal(got.model, "opus")
    assert.deepEqual(got.permissions.allow, ["Bash(ls:*)", "Bash(orch pr reply:*)"])
    assert.deepEqual(got.permissions.deny, DENY)
  })

  test("새 워크트리에서 worker 가 리뷰 회신 명령 orch pr reply 를 권한 확인 없이 부를 수 있게 allow 규칙을 둔다", async () => {
    await make()
    assert.deepEqual(settings().permissions.allow, ["Bash(orch pr reply:*)"])
    // 두 번 돌려도 같은 규칙을 다시 더하지 않는다
    assert.equal((await node("deny", [wt()])).status, 0)
    assert.deepEqual(settings().permissions.allow, ["Bash(orch pr reply:*)"])
  })

  test("allow 가 목록이 아니면 설정을 고치지 않고 2 로 끝난다", async () => {
    await make()
    const file = join(wt(), ".claude/settings.local.json")
    writeFileSync(file, JSON.stringify({ permissions: { allow: "Bash(ls:*)" } }))
    const done = await node("deny", [wt()])
    assert.equal(done.status, 2)
    assert.match(done.stderr, /permissions.allow 가 목록이 아니다/)
  })

  test("새 워크트리에 browser-driver reset 의 deny 규칙을 두지 않는다", async () => {
    await make()
    assert.ok(!settings().permissions.deny.includes("Bash(browser-driver reset:*)"))
  })

  test("이미 있는 browser-driver reset deny 줄만 지우고 나머지는 그대로 둔다", async () => {
    await make()
    const file = join(wt(), ".claude/settings.local.json")
    const stale = { model: "opus", permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(pkill:*)", "Bash(browser-driver reset:*)", "Bash(rm:*)"] } }
    writeFileSync(file, JSON.stringify(stale))
    const done = await node("deny", [wt()])
    assert.equal(done.status, 0, done.stderr)
    const got = settings()
    assert.equal(got.model, "opus")
    assert.deepEqual(got.permissions.allow, ["Bash(ls:*)", "Bash(orch pr reply:*)"])
    assert.deepEqual(got.permissions.deny, ["Bash(pkill:*)", "Bash(rm:*)", "Bash(killall:*)", "Bash(gh pr merge:*)"])
    // 두 번째는 바꾸지 않는다
    const before = readFileSync(file, "utf8")
    assert.equal((await node("deny", [wt()])).status, 0)
    assert.equal(readFileSync(file, "utf8"), before)
  })

  test("git 이 추적하는 설정 파일은 고치지 않는다", async () => {
    mkdirSync(join(repo, ".claude"))
    writeFileSync(join(repo, ".claude/settings.local.json"), "{}\n")
    git("-C", repo, "add", ".claude/settings.local.json")
    git("-C", repo, "commit", "-q", "-m", "track settings")
    const done = await node("deny", [repo])
    assert.equal(done.status, 1, done.stderr)
    assert.equal(readFileSync(join(repo, ".claude/settings.local.json"), "utf8"), "{}\n")
  })

  test("깨진 JSON 과 객체가 아닌 설정, 사용법 오류는 2 다", async () => {
    const dir = join(tmp, "plain")
    mkdirSync(join(dir, ".claude"), { recursive: true })
    for (const body of ["{broken", "[]", '{"permissions": []}', '{"permissions": {"deny": "x"}}']) {
      writeFileSync(join(dir, ".claude/settings.local.json"), body)
      const done = await node("deny", [dir])
      assert.equal(done.status, 2, `${body}: ${done.stderr}`)
      assert.equal(readFileSync(join(dir, ".claude/settings.local.json"), "utf8"), body)
    }
    assert.equal((await node("deny", [])).status, 2)
    assert.equal((await node("deny", ["a", "b"])).status, 2)
  })
})

describe("deny 규칙을 함수로 부를 때", () => {
  // 같은 처음 상태의 저장소 두 벌을 만들어 하나는 CLI, 하나는 함수로 돌린다
  function twin(name: string, prepare: (dir: string) => void): [string, string] {
    return (["cli", "fn"] as const).map((side) => {
      const dir = join(tmp, `${name}-${side}`)
      git("init", "-q", "-b", "main", dir)
      prepare(dir)
      return dir
    }) as [string, string]
  }

  function snapshot(dir: string): { settings: string | null; exclude: string } {
    const file = join(dir, ".claude/settings.local.json")
    const exclude = join(dir, ".git/info/exclude")
    return { settings: existsSync(file) ? readFileSync(file, "utf8") : null, exclude: existsSync(exclude) ? readFileSync(exclude, "utf8") : "" }
  }

  // 함수를 CLI 와 같은 가짜 git 으로 부른다
  async function inProcessCall(dir: string): Promise<{ code: number; stderr: string }> {
    let stderr = ""
    const r = await inProcess(
      () =>
        addDenyRules(dir, (line) => {
          stderr += `${line}\n`
        }),
      { cwd: tmp, env, runner },
    )
    assert.deepEqual(r.spawned, [])
    return { code: r.code, stderr }
  }

  const settingsFile = (dir: string) => join(dir, ".claude/settings.local.json")
  const cases: Record<string, (dir: string) => void> = {
    "설정 파일 없음": () => {},
    "낡은 규칙이 남은 설정": (dir) => {
      mkdirSync(join(dir, ".claude"))
      writeFileSync(settingsFile(dir), JSON.stringify({ permissions: { deny: ["Bash(browser-driver reset:*)", "Bash(rm:*)"] } }))
    },
    "깨진 JSON": (dir) => {
      mkdirSync(join(dir, ".claude"))
      writeFileSync(settingsFile(dir), "{broken")
    },
    "git 이 추적하는 설정 파일": (dir) => {
      mkdirSync(join(dir, ".claude"))
      writeFileSync(settingsFile(dir), "{}\n")
      git("-C", dir, "add", ".claude/settings.local.json")
    },
  }

  for (const [name, prepare] of Object.entries(cases)) {
    test(`${name}: addDenyRules 의 종료 코드, 이유 줄, 고친 파일이 worktree-deny CLI 와 같다`, async () => {
      const [cli, fn] = twin(name.replace(/\W+/g, "-"), prepare)
      const viaCli = await node("deny", [cli])
      const viaFn = await inProcessCall(fn)
      assert.deepEqual({ code: viaFn.code, stderr: viaFn.stderr.replaceAll(fn, "<dir>") }, { code: viaCli.status, stderr: viaCli.stderr.replaceAll(cli, "<dir>") })
      assert.equal(viaCli.stdout, "")
      assert.deepEqual(snapshot(fn), snapshot(cli))
    })
  }

  test("make-worktree 는 deny 규칙을 쓰다 파일 오류가 나도 경고 한 줄만 내고 워크트리를 낸다", async () => {
    // .claude 가 폴더가 아닌 파일이라 설정을 둘 폴더를 만들 때 예외가 난다. 권한으로 막으면 root 에서는 써진다
    writeFileSync(join(repo, ".claude"), "")
    git("-C", repo, "add", ".claude")
    git("-C", repo, "commit", "-q", "-m", "claude file")
    git("-C", repo, "push", "-q", "origin", "main")
    const done = await node("make", ["--repo", repo, "--spec", spec, "--name", "x"])
    assert.equal(done.status, 0, done.stderr)
    assert.equal(done.stdout.trim(), wt())
    assert.match(done.stderr, /경고: deny 규칙을 더하지 못했다: /)
  })

  test("make-worktree 는 deny 규칙을 더하지 못하면 경고 한 줄만 내고 워크트리를 낸다", async () => {
    mkdirSync(join(repo, ".claude"))
    writeFileSync(join(repo, ".claude/settings.local.json"), "{}\n")
    git("-C", repo, "add", ".claude/settings.local.json")
    git("-C", repo, "commit", "-q", "-m", "track settings")
    git("-C", repo, "push", "-q", "origin", "main")
    const done = await node("make", ["--repo", repo, "--spec", spec, "--name", "x"])
    assert.equal(done.status, 0, done.stderr)
    assert.equal(done.stdout.trim(), wt())
    assert.match(done.stderr, /경고: deny 규칙을 더하지 못했다: /)
    assert.doesNotMatch(done.stderr, /worktree-deny:/)
  })
})

describe("지시서의 브랜치 줄", () => {
  test("브랜치 줄이 없으면 사용법 오류다", async () => {
    writeFileSync(spec, "# 지시서\n\n브랜치 이름은 아직 없다.\n")
    assert.match(await make([], 2), /브랜치/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
  })

  test("백틱 없이 브랜치 이름을 쓰면 백틱을 안내한다", async () => {
    writeFileSync(spec, "# 지시서\n\n브랜치: feature/x\n")
    assert.match(await make([], 2), /브랜치.*백틱/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
  })

  test("문장 안의 언급은 브랜치 줄이 아니다", async () => {
    writeFileSync(spec, "# 지시서\n\n배경: 앞 작업은 브랜치: `feature/old` 에서 했다.\n\n- **브랜치**: `feature/x`\n")
    await make()
    assert.equal(git("-C", wt(), "branch", "--show-current"), "feature/x")
  })

  test("줄 머리 브랜치 줄이 둘이면 사용법 오류다", async () => {
    writeFileSync(spec, "# 지시서\n\n브랜치: `feature/a`\n  - 브랜치: `feature/b`\n")
    const out = await make([], 2)
    assert.match(out, /feature\/a/)
    assert.match(out, /feature\/b/)
    assert.equal(existsSync(join(repo, "worktrees")), false)
  })

  test("문장 안의 언급만 있으면 사용법 오류다", async () => {
    writeFileSync(spec, "# 지시서\n\n앞 작업은 브랜치: `feature/old` 에서 했다.\n")
    await make([], 2)
  })

  test("올바르지 않은 브랜치 이름과 없는 지시서, 빠진 옵션은 사용법 오류다", async () => {
    writeFileSync(spec, "브랜치: `bad..name`\n")
    assert.match(await make([], 2), /올바르지 않다/)
    assert.match(await runScript(["--repo", repo, "--spec", join(tmp, "none.md"), "--name", "x"], 2), /지시서가 없다/)
    writeFileSync(spec, "브랜치: `feature/x`\n")
    assert.match(await runScript(["--spec", spec, "--name", "x"], 2), /--repo 와 --name/)
    await runScript(["--repo", repo, "--name", "x"], 2)
  })
})

describe("--check", () => {
  test("같은 이름으로 push 했으면 일치다", async () => {
    await make()
    git("-C", wt(), "commit", "-q", "--allow-empty", "-m", "work")
    git("-C", wt(), "push", "-q", "-u", "origin", "HEAD")
    assert.match(await runScript(["--check", wt(), "--spec", spec]), /일치: feature\/x/)
  })

  test("다른 원격 브랜치로 push 했으면 불일치다", async () => {
    await make()
    git("-C", wt(), "commit", "-q", "--allow-empty", "-m", "work")
    git("-C", wt(), "push", "-q", "-u", "origin", "HEAD:dev/x")
    assert.match(await runScript(["--check", wt(), "--spec", spec], 1), /upstream origin\/dev\/x/)
  })

  test("짧은 출력은 MATCH, MISMATCH 판정 줄이다", async () => {
    await make()
    git("-C", wt(), "commit", "-q", "--allow-empty", "-m", "work")
    git("-C", wt(), "push", "-q", "-u", "origin", "HEAD:dev/x")
    env.ORCH_OUTPUT = "short"
    try {
      const out = await node("make", ["--check", wt(), "--spec", spec])
      assert.equal(out.status, 1)
      assert.match(out.stdout, /^MISMATCH upstream origin\/dev\/x origin\/feature\/x$/m)
      assert.ok(
        out.stdout
          .split("\n")
          .filter(Boolean)
          .every((l) => l.startsWith("MISMATCH ")),
        out.stdout,
      )
      git("-C", wt(), "push", "-q", "-u", "origin", "HEAD:feature/x")
      assert.match((await node("make", ["--check", wt(), "--spec", spec])).stdout, /^MATCH feature\/x [0-9a-f]{40}$/m)
    } finally {
      env.ORCH_OUTPUT = undefined
    }
  })

  test("다른 브랜치에서 지시서 브랜치로 push 했으면 원격이 같아도 브랜치 불일치만 낸다", async () => {
    await make()
    git("-C", wt(), "checkout", "-q", "-b", "feature/y")
    git("-C", wt(), "commit", "-q", "--allow-empty", "-m", "work")
    git("-C", wt(), "push", "-q", "-u", "origin", "HEAD:feature/x")
    assert.equal(await runScript(["--check", wt(), "--spec", spec], 1), "불일치: 브랜치 feature/y, 지시서 feature/x\n")
  })

  test("push 뒤에 더한 커밋이 원격에 없으면 원격 끝 불일치만 낸다", async () => {
    await make()
    git("-C", wt(), "push", "-q", "-u", "origin", "HEAD")
    const pushed = git("-C", wt(), "rev-parse", "HEAD")
    git("-C", wt(), "commit", "-q", "--allow-empty", "-m", "not pushed")
    assert.equal(await runScript(["--check", wt(), "--spec", spec], 1), `불일치: 원격 끝 ${pushed}, 지시서 ${git("-C", wt(), "rev-parse", "HEAD")}\n`)
  })

  test("push 전이면 불일치다", async () => {
    await make()
    assert.match(await runScript(["--check", wt(), "--spec", spec], 1), /\(없음\)/)
  })
})

describe("진입점", () => {
  const started = async (argv: string[]) => {
    const r = await throughEntry((start) => orch(argv, start), tmp)
    assert.equal(r.code, 0, r.stderr)
    return r.started.map((s) => [s.script, s.args])
  }

  test("orch worker worktree 는 make-worktree.ts 를 저장소, 지시서, 이름으로 부른다", async () => {
    assert.deepEqual(await started(["worker", "worktree", repo, "--spec", spec, "--name", "x"]), [["worker/make-worktree.ts", ["--repo", repo, "--spec", spec, "--name", "x"]]])
  })

  test("orch worker check 는 make-worktree.ts 를 --check 와 워크트리로 부른다", async () => {
    assert.deepEqual(await started(["worker", "check", wt(), "--spec", spec]), [["worker/make-worktree.ts", ["--check", wt(), "--spec", spec]]])
  })

  test("orch worker deny 는 worktree-deny.ts 를 워크트리로 부른다", async () => {
    assert.deepEqual(await started(["worker", "deny", wt()]), [["worker/worktree-deny.ts", [wt()]]])
  })
})
