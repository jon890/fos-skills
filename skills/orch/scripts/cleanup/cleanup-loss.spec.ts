// 자동 정리가 아직 저장되지 않은 작업과 열린 PR 의 브랜치를 지우지 않는지 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { describe } from "node:test"
import {
  branches,
  calls,
  exists,
  finishedVerify,
  freshGoneBranch,
  fx,
  hook,
  git,
  gone,
  has,
  inWorld,
  lacks,
  launched,
  remoteBranches,
  runSweep,
  save,
  squashMerge,
  worktree,
} from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { answerNotPushed, breakLaunch, commitIn, onRemover, plantRepo } from "../../tests/fixtures/temp-worktrees.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { stateFile } from "../lib/state-layout.ts"
import { withCleanupGitHub } from "../../tests/fixtures/cleanup-github.ts"
import type { StepContext, StepState } from "./steps/context.ts"
import { prepare } from "./steps/prepare.ts"

// macOS 의 git 은 등록할 때 쓴 대소문자를 그대로 낸다. 그 워크트리를 wts 대신 WTS 로 등록한 것처럼 git worktree list 의 출력을 바꾼다.
// 대소문자를 가리는 디스크에서는 WTS 를 같은 폴더를 가리키는 링크로 흉내 낸다. 바뀐 경로를 돌려준다
function listedInOtherCase(path: string): string {
  const wts = join(fx.tmp, "WTS")
  if (!existsSync(wts)) symlinkSync(fx.wts, wts)
  const other = join(wts, relative(fx.wts, path))
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => {
    const done = run(args, call)
    return args.join(" ").endsWith("worktree list --porcelain") ? { ...done, stdout: done.stdout.replace(`worktree ${path}\n`, `worktree ${other}\n`) } : done
  }
  return other
}

describe("Run 범위로 좁힌 정리", () => {
  test("대소문자가 다른 경로로 등록한 워크트리도 범위에 든다", async () => {
    const path = worktree("feat-scoped")
    const listedPath = listedInOtherCase(path)
    worktree("feat-other")
    const args = { base: "main", apply: false, specsDir: fx.tmp, guardWorktrees: new Map([[fx.repo, new Set([path])]]) }
    save()
    const ctx = { repo: fx.repo, args, workers: [], terminals: [], log: () => {} } as unknown as StepContext
    const { listed } = await inWorld(() => withCleanupGitHub(fx.env, () => prepare(ctx, {} as StepState)))
    assert.deepEqual(listed, [[listedPath, "feat-scoped"]])
  })
})

describe("워크트리와 함께 사라지는 다른 저장소와 전용 ref 가 있는 머지된 worker 워크트리", () => {
  function done(name: string): string {
    const path = worktree(name)
    squashMerge(name, path)
    fx.terminals = [{ handle: "term_done", worktreePath: path }]
    fx.workers = [{ dispatchId: "ctx_done", workerState: "succeeded", agentTerminalHandle: "term_done", resource: { worktreeId: `x::${path}` } }]
    return path
  }

  test("안에 다른 저장소가 있으면 터미널을 닫지 않고 남긴다", async () => {
    orphanGit(fx.git)
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "dist/\n")
    const path = done("feat-inner")
    plantRepo(join(path, "dist", "mine"))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 안에 다른 git 저장소가 있다: dist/mine`)
    lacks(calls(), "terminal close")
  })

  test("브랜치 밖에서 만든 커밋이 원격에 없으면 남긴다", async () => {
    orphanGit(fx.git)
    answerNotPushed()
    const path = done("feat-aside")
    git("-C", path, "checkout", "-q", "--detach")
    const sha = commitIn(path)
    git("-C", path, "checkout", "-q", "feat-aside")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 브랜치 밖에서 만든 커밋이 원격에 없다: ${sha.slice(0, 12)}`)
    lacks(calls(), "terminal close")
  })

  test("before-cleanup 핸들러나 삭제 명령이 도는 사이에 원격에 없는 커밋이 생기면 남긴다", async () => {
    const world = orphanGit(fx.git)
    answerNotPushed()
    const lonely = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
    const make: Record<string, (path: string, name: string) => void> = {
      ref: (path) => void world.ownRefs.set(path, { "refs/worktree/hook-work": `${lonely} commit` }),
      aside: (path, name) => {
        git("-C", path, "checkout", "-q", "--detach")
        commitIn(path)
        git("-C", path, "checkout", "-q", name)
      },
    }
    for (const [what, act] of Object.entries(make)) {
      const closed = () => calls().split("terminal close").length
      const before = closed()
      const hooked = done(`hook-${what}`)
      hook("before-cleanup", 0)
      const file = [...fx.hooks.keys()].at(-1)!
      fx.hooks.set(file, () => (act(hooked, `hook-${what}`), { code: 0, stdout: "" }))
      const out = await runSweep(["--run", "run_x", "--apply"])
      exists(hooked, out)
      has(out, `남김 ${hooked}: `)
      assert.equal(closed(), before, "터미널을 닫기 전에 남긴다")
      fx.hooks.set(file, () => ({ code: 0, stdout: "" }))
      git("-C", fx.repo, "worktree", "remove", "--force", hooked)

      const late = done(`late-${what}`)
      const changed = onRemover(late, () => act(late, `late-${what}`))
      const again = await runSweep(["--run", "run_x", "--apply"])
      assert.ok(changed())
      exists(late, again)
      has(again, "마지막 확인 뒤에")
      git("-C", fx.repo, "worktree", "remove", "--force", late)
    }
  })

  test("띄우기 기록을 읽지 못하면 머지된 worker 의 워크트리도 남기고, 파일을 고치면 지운다", async () => {
    const path = done("unread")
    launched(path)
    const file = breakLaunch("ctx_launched_unread")
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, file)
    exists(path, await runSweep(["--run", "run_x", "--remove-kept", path, "--apply"]))
    launched(path)
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("before-cleanup 핸들러나 삭제 명령이 도는 사이 띄우기 기록이 깨지면 워크트리와 브랜치를 남기고 파일 경로를 낸다", async () => {
    const hooked = done("hook-broken")
    launched(hooked)
    hook("before-cleanup", 0)
    const handler = [...fx.hooks.keys()].at(-1)!
    let file = ""
    fx.hooks.set(handler, () => ((file = breakLaunch("ctx_launched_hook-broken")), { code: 0, stdout: "" }))
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(hooked, out)
    assert.ok(branches().has("hook-broken"))
    has(out, `남김 ${hooked}: 살아 있는 worker 가 있는지 모른다. 읽지 못한 기록이 있다: ${file}`)
    lacks(calls(), "terminal close")
    launched(hooked)
    fx.hooks.set(handler, () => ({ code: 0, stdout: "" }))
    const changed = onRemover(hooked, () => void breakLaunch("ctx_launched_hook-broken"))
    const late = await runSweep(["--run", "run_x", "--apply"])
    assert.ok(changed())
    exists(hooked, late)
    assert.ok(branches().has("hook-broken"))
    has(late, file)
    launched(hooked)
    gone(hooked, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("띄우기 기록이나 다시 띄우기 보류 표시를 읽지 못하면 워크트리 없이 남은 머지된 브랜치를 로컬과 원격 모두 남긴다", async () => {
    const path = worktree("merged-only")
    fx.prs["merged-only"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    git("-C", fx.repo, "worktree", "remove", path)
    for (const dir of ["launched-workers", "relaunch-hold"] as const) {
      const file = inWorld(() => stateFile(fx.repo, dir, "ctx_other.json"))
      inWorld(() => file.write((at) => (mkdirSync(dirname(at), { recursive: true }), writeFileSync(at, "{"))))
      const out = await runSweep(["--apply"])
      assert.ok(branches().has("merged-only"), out)
      assert.ok(remoteBranches().has("merged-only"), out)
      has(out, `건너뜀 브랜치 merged-only: 살아 있는 worker 가 있는지 모른다. 읽지 못한 기록이 있다: ${file}`)
      inWorld(() => file.write((at) => rmSync(at)))
    }
    const out = await runSweep(["--apply"])
    assert.ok(!branches().has("merged-only"), out)
    assert.ok(!remoteBranches().has("merged-only"), out)
  })

  test("검증 worker 의 워크트리를 확인하는 사이 띄우기 기록이 깨져도 남긴다", async () => {
    const path = finishedVerify(join(fx.wts, "verify-late"))
    const changed = onRemover(path, () => void breakLaunch("ctx_verify_verify-late"), "rev-parse HEAD")
    const out = await runSweep(["--apply"])
    assert.ok(changed(), out)
    exists(path, out)
    has(out, "읽지 못한 기록이 있다")
  })

  test("경로가 띄우기 기록에만 있는 살아 있는 worker 가 머지된 워크트리를 이어 쓰면 남긴다", async () => {
    const path = done("reused")
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_live", terminal: null, worktree: path, run: null, spec: null }))
    const live = { dispatchId: "ctx_live", runId: "run_a", dispatchStatus: "dispatched", workerState: "working", projection: {} }
    const others = fx.allWorkers
    fx.allWorkers = [...fx.workers, live]
    for (const more of [[], ["--remove-kept", path]]) {
      const out = await runSweep(["--run", "run_x", "--apply", ...more])
      exists(path, out)
      has(out, "살아 있는 dispatch 가 경로를 쓴다 (ctx_live)")
    }
    fx.allWorkers = others
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("띄우기 기록을 읽지 못하면 끝난 검증 worker 의 워크트리도 남긴다", async () => {
    const path = finishedVerify(join(fx.wts, "verify-unread"))
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_other", terminal: null, worktree: join(fx.wts, "x"), run: null, spec: null }))
    breakLaunch("ctx_other")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `남김 ${path}: 살아 있는 worker 가 있는지 모른다`)
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_other", terminal: null, worktree: join(fx.wts, "x"), run: null, spec: null }))
    gone(path, await runSweep(["--apply"]))
  })

  test("브랜치 밖에서 만든 커밋이 다른 PR 의 head 에만 있으면 지우고, PR 을 조회하지 못하면 남긴다", async () => {
    orphanGit(fx.git)
    const path = done("feat-next")
    // 함께 작업한 other 는 squash 머지되어 원격과 로컬 브랜치가 없다
    git("-C", path, "checkout", "-q", "-b", "other", "origin/main")
    const sha = commitIn(path)
    git("-C", path, "push", "-q", "origin", "HEAD:refs/pull/2/head")
    git("-C", path, "checkout", "-q", "feat-next")
    git("-C", fx.repo, "branch", "-D", "other")
    fx.ghFailOn = ["/pulls?per_page"]
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 브랜치 밖에서 만든 커밋 ${sha.slice(0, 12)} 이 원격에 있는지 확인하지 못했다`)
    fx.ghFailOn = []
    fx.rest[`repos/owner/repo/commits/${sha}/pulls?per_page=100`] = [[{ number: 2 }]]
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })

  test("전용 ref 의 커밋이 머지된 PR 에 없으면 남기고, 있으면 지운다", async () => {
    const world = orphanGit(fx.git)
    answerNotPushed()
    const path = done("feat-refs")
    const lonely = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
    world.ownRefs.set(path, { "refs/worktree/keep": `${lonely} commit` })
    const out = await runSweep(["--run", "run_x", "--apply"])
    exists(path, out)
    has(out, `건너뜀 ${path}: 이 워크트리에만 있는 ref 의 커밋이 원격에 없다: refs/worktree/keep`)
    lacks(calls(), "terminal close")
    world.ownRefs.set(path, { "refs/worktree/keep": `${git("-C", path, "rev-parse", "HEAD")} commit` })
    gone(path, await runSweep(["--run", "run_x", "--apply"]))
  })
})

describe("안에 다른 워크트리가 있는 머지된 워크트리", () => {
  // 머지된 워크트리의 무시된 폴더 안에 커밋 안 된 파일이 있는 detached 워크트리를 둔다
  function outerWithInner(name: string): { outer: string; note: string } {
    const outer = worktree(name, { push: false })
    writeFileSync(join(outer, ".gitignore"), ".claude/worktrees/\n")
    git("-C", outer, "add", "-A")
    git("-C", outer, "commit", "-q", "-m", "ignore agent worktrees")
    git("-C", outer, "push", "-q", "-u", "origin", name)
    squashMerge(name, outer)
    const inner = join(outer, ".claude/worktrees/agent-1")
    mkdirSync(dirname(inner), { recursive: true })
    git("-C", fx.repo, "worktree", "add", "-q", "--detach", inner, "origin/main")
    const note = join(inner, "note.txt")
    writeFileSync(note, "아직 커밋하지 않았다\n")
    return { outer, note }
  }

  test("터미널을 닫지 않고 바깥과 안쪽을 모두 남긴다", async () => {
    const { outer, note } = outerWithInner("feat-outer")
    fx.terminals = [{ handle: "term_outer", worktreePath: outer }]
    fx.workers = [{ dispatchId: "ctx_outer", workerState: "succeeded", agentTerminalHandle: "term_outer", resource: { worktreeId: `x::${outer}` } }]
    has(await runSweep(["--run", "run_x"]), `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(out, `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    exists(note, out)
    lacks(calls(), "terminal close")
  })

  test("바깥에 Orca 터미널이 있거나 안쪽만 쓰이고 있으면 --kill-holders 여도 프로세스와 dispatch 를 그대로 두고 남긴다", async () => {
    const { outer, note } = outerWithInner("feat-outer")
    fx.workers = [{ dispatchId: "ctx_outer", workerState: "succeeded", agentTerminalHandle: "term_outer", resource: { worktreeId: `x::${outer}` } }]
    const untouched = async () => {
      const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
      has(out, `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
      exists(note, out)
      for (const call of ["kill ", "terminal close", "worker-release"]) lacks(calls(), call)
    }
    fx.terminals = [{ handle: "term_outer", worktreePath: outer }]
    fx.processes = [{ pid: 900_000_852, ppid: 1, cwd: outer, command: "node plugin.js" }]
    await untouched()
    fx.terminals = []
    fx.processes = [{ pid: 900_000_851, ppid: 1, cwd: dirname(note), command: "claude" }]
    await untouched()
  })

  test("--kill-holders 로 바깥의 프로세스를 끈 뒤에도 남긴다", async () => {
    const { outer, note } = outerWithInner("feat-outer")
    fx.workers = [{ dispatchId: "ctx_outer", workerState: "succeeded", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${outer}`, releaseState: "released" } }]
    fx.processes = [{ pid: 900_000_852, ppid: 1, cwd: outer, command: "node plugin.js" }]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    has(calls(), "kill -TERM 900000852")
    has(out, `건너뜀 ${outer}: 안에 다른 워크트리가 있다`)
    exists(note, out)
  })

  test("대소문자가 다른 경로로 등록한 안쪽 워크트리의 프로세스는 끄지 않는다", async () => {
    const { outer, note } = outerWithInner("feat-o")
    listedInOtherCase(join(outer, ".claude/worktrees/agent-1"))
    fx.workers = [{ dispatchId: "ctx_o", workerState: "succeeded", agentTerminalHandle: "term_gone", resource: { worktreeId: `x::${outer}`, releaseState: "released" } }]
    fx.processes = [
      { pid: 900_000_851, ppid: 1, cwd: join(outer, ".claude/worktrees/agent-1"), command: "claude" },
      { pid: 900_000_852, ppid: 1, cwd: outer, command: "node plugin.js" },
    ]
    const out = await runSweep(["--run", "run_x", "--kill-holders", "--apply"])
    const kills = calls()
      .split("\n")
      .filter((line) => line.startsWith("kill "))
    assert.deepEqual(kills, ["kill -TERM 900000852"], out)
    exists(note, out)
  })

  test("이름이 앞부분만 같은 옆 워크트리는 막지 않는다", async () => {
    const path = worktree("feat-a")
    squashMerge("feat-a", path)
    worktree("feat-a-next")
    gone(path, await runSweep(["--apply"]))
  })
})

describe("리뷰 워크트리의 커밋", () => {
  // PR head 를 detached 로 꺼낸 리뷰 워크트리
  function reviewWorktree(n: number): { path: string; head: string } {
    const other = join(fx.tmp, `pr-${n}-clone`)
    git("clone", "-q", join(fx.tmp, "repo-origin.git"), other)
    git("-C", other, "commit", "-q", "--allow-empty", "-m", `pr ${n}`)
    git("-C", other, "push", "-q", "origin", `HEAD:refs/pull/${n}/head`)
    const path = join(fx.wts, `review-pr-${n}`)
    git("-C", fx.repo, "worktree", "add", "-q", "-b", `review/pr-${n}`, path, "origin/main")
    git("-C", path, "fetch", "-q", "origin", `refs/pull/${n}/head`)
    git("-C", path, "checkout", "-q", "--detach", "FETCH_HEAD")
    return { path, head: git("-C", other, "rev-parse", "HEAD") }
  }

  test("원격 브랜치에도 PR head 에도 없는 커밋이 있으면 남긴다", async () => {
    const { path, head } = reviewWorktree(71)
    fx.prViews["71"] = { state: "MERGED", headRefOid: head }
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "리뷰하며 만든 커밋")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#71): HEAD 가 원격 브랜치나 PR head 에 있는지 확인하지 못했다. 다음: `)
    has(out, `\`git worktree remove ${path}\` 로 직접 지운다`)
  })

  test("그 커밋을 원격 브랜치에 올렸으면 지운다", async () => {
    const { path, head } = reviewWorktree(72)
    fx.prViews["72"] = { state: "MERGED", headRefOid: head }
    git("-C", path, "commit", "-q", "--allow-empty", "-m", "리뷰하며 만든 커밋")
    git("-C", path, "push", "-q", "origin", "HEAD:refs/heads/review-fix")
    gone(path, await runSweep(["--apply"]))
  })

  test("PR head 를 확인하는 사이에 생긴 커밋이 있으면 남긴다", async () => {
    const { path, head } = reviewWorktree(74)
    fx.prViews["74"] = { state: "MERGED", headRefOid: head }
    const run = fx.git.run.bind(fx.git)
    let late = ""
    fx.git.run = (args, call) => {
      const done = run(args, call)
      if (!late && args.includes("merge-base") && args.includes(head)) {
        assert.equal(run(["-C", path, "commit", "-q", "--allow-empty", "-m", "늦게 생긴 커밋"]).code, 0)
        late = run(["-C", path, "rev-parse", "HEAD"]).stdout.trim()
      }
      return done
    }
    const out = await runSweep(["--apply"])
    assert.notEqual(late, "")
    exists(path, out)
    has(out, `건너뜀 리뷰 워크트리 ${path} (#74): HEAD 가 확인한 뒤 바뀌었다`)
  })

  test("PR 을 읽지 못하면 남긴다", async () => {
    const { path } = reviewWorktree(73)
    exists(path, await runSweep(["--apply"]))
  })
})

describe("브랜치 없는 워크트리의 사라질 작업", () => {
  // 끝난 PR 전 검증 워크트리와 PR 이 머지된 리뷰 워크트리
  const kinds: [string, () => string][] = [
    ["검증", () => finishedVerify(join(fx.tmp, "outside"))],
    [
      "리뷰",
      () => {
        const path = join(fx.wts, "review-pr-81")
        git("-C", fx.repo, "worktree", "add", "-q", "-b", "review/pr-81", path, "origin/main")
        git("-C", path, "checkout", "-q", "--detach", "origin/main")
        fx.prViews["81"] = { state: "MERGED", headRefOid: git("-C", path, "rev-parse", "HEAD") }
        return path
      },
    ],
  ]
  for (const [name, make] of kinds) {
    test(`${name} 워크트리의 무시된 폴더 안에 다른 워크트리가 있으면 둘 다 남긴다`, async () => {
      const outer = make()
      writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".claude/worktrees/\n")
      const inner = join(outer, ".claude/worktrees/agent-1")
      mkdirSync(dirname(inner), { recursive: true })
      git("-C", fx.repo, "worktree", "add", "-q", "-b", "inner-work", inner, "origin/main")
      const note = join(inner, "note.txt")
      writeFileSync(note, "아직 커밋하지 않았다\n")
      for (const args of [[], ["--apply"]]) {
        const out = await runSweep(args)
        exists(note, out)
        has(out, "안에 다른 워크트리가 있다")
        lacks(out, `지울 것 ${outer}`)
      }
    })

    test(`${name} 워크트리에서 rebase 가 멈춰 있으면 남긴다`, async () => {
      const path = make()
      // git rebase 는 커밋 안 된 변경을 이 파일이 가리키는 커밋에만 담아 둔다. 그동안 git status 는 깨끗하고 HEAD 는 원격에 있다
      const autostash = join(fx.repo, ".git", "worktrees", basename(path), "rebase-merge", "autostash")
      mkdirSync(dirname(autostash), { recursive: true })
      writeFileSync(autostash, "1".repeat(40))
      const out = await runSweep(["--apply"])
      exists(path, out)
      exists(autostash, out)
      has(out, "진행 중인 rebase")
    })

    test(`${name} 워크트리 안쪽 워크트리의 폴더가 없어지고 잠긴 등록만 남았으면 막지 않는다`, async () => {
      const path = make()
      // 실제 git 의 worktree prune 은 잠긴 등록을 남긴다. 메모리 git 은 폴더가 없으면 지우므로 목록에 끼워 넣는다
      const entry = `worktree ${join(path, "in/agent")}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/inner\nlocked claude agent\n\n`
      const run = fx.git.run.bind(fx.git)
      fx.git.run = (args, call) => {
        const done = run(args, call)
        return args.join(" ").endsWith("worktree list --porcelain") ? { ...done, stdout: `${done.stdout.trimEnd()}\n\n${entry}` } : done
      }
      gone(path, await runSweep(["--apply"]))
    })
  }
})

describe("머지 커밋에만 있는 변경", () => {
  function commitTo(path: string, file: string, text: string, message: string): string {
    writeFileSync(join(path, file), text)
    git("-C", path, "add", "-A")
    git("-C", path, "commit", "-q", "-m", message)
    return git("-C", path, "rev-parse", "HEAD")
  }

  // squash 머지된 PR 의 브랜치에 그 squash 를 아직 담지 않은 옛 main 을 합치며 새 내용을 더했다. 워크트리는 없다.
  // squash 까지 합치면 git cherry 가 원래 커밋을 base 에 없는 것으로 세므로 이 문제가 나타나지 않는다
  function branchWithMerge(name: string): string {
    const path = worktree(name)
    const head = squashMerge(name, path)
    const older = commitTo(fx.repo, "other.txt", "다른 PR\n", "다른 PR")
    commitTo(fx.repo, `${name}0.txt`, name, `${name} squash`)
    git("-C", fx.repo, "push", "-q", "origin", "main")
    writeFileSync(join(path, "other.txt"), "다른 PR\n")
    commitTo(path, "only-in-merge.txt", "머지하며 고친 내용\n", "머지 커밋의 트리")
    const tree = git("-C", path, "rev-parse", "HEAD^{tree}")
    const merge = git("-C", path, "commit-tree", tree, "-p", head, "-p", older, "-m", "Merge main")
    git("-C", path, "reset", "-q", "--hard", merge)
    git("-C", fx.repo, "worktree", "remove", path)
    // 고치기 전 판정이 본 값이다. 머지 커밋은 여기에 나오지 않는다
    assert.equal(git("-C", fx.repo, "cherry", "origin/main", name), `- ${head}`)
    return merge
  }

  test("워크트리 없는 로컬 브랜치를 남긴다", async () => {
    const merge = branchWithMerge("feat-merge")
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-merge"), out)
    assert.equal(git("-C", fx.repo, "rev-parse", "feat-merge"), merge)
  })

  test("worker 검사용 브랜치도 남긴다", async () => {
    branchWithMerge("feat-scratch-clean")
    const path = worktree("feat-scratch")
    recordLaunch(fx.repo, { dispatch: "ctx_s", branch: "feat-scratch", worktree: path, terminal: null, run: null })
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-scratch-clean"), out)
    has(out, "건너뜀 브랜치 feat-scratch-clean: worker 검사용 브랜치지만 base 에 없는 변경이 있다")
  })
})

describe("worker 검사용 브랜치(<worker 브랜치>-clean)", () => {
  // worker 가 띄워진 feat 와 그 검사용 브랜치 feat-clean. 검사용 브랜치에는 워크트리가 없다
  function scratch(push = false): void {
    recordLaunch(fx.repo, { dispatch: "ctx_s", branch: "feat", worktree: worktree("feat"), terminal: null, run: null })
    git("-C", fx.repo, "worktree", "remove", worktree("feat-clean", { push }))
  }

  // 그 브랜치의 변경을 해시가 다른 커밋으로 기준 브랜치에 넣는다
  function pickIntoBase(name: string, subject = git("-C", fx.repo, "log", "-1", "--format=%s", name)): void {
    const parent = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "앞선 커밋")
    const picked = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", `${name}^{tree}`), "-p", parent, "-m", subject)
    git("-C", fx.repo, "push", "-q", "origin", `${picked}:refs/heads/main`)
  }

  test("기준 브랜치에 없는 변경이 있으면 남기고, 모든 변경이 다른 커밋으로 들어갔으면 지운다", async () => {
    scratch()
    const kept = await runSweep(["--apply"])
    has(kept, "건너뜀 브랜치 feat-clean: worker 검사용 브랜치지만 base 에 없는 변경이 있다")
    assert.ok(branches().has("feat-clean"), kept)
    pickIntoBase("feat-clean")
    const out = await runSweep(["--apply"])
    has(out, "브랜치 삭제 feat-clean (worker 검사용 브랜치, 모든 변경이 main 에 있다)")
    assert.ok(!branches().has("feat-clean"), out)
  })

  test("원격에도 있거나 원격에 있는지 읽지 못하면 모든 변경이 기준 브랜치에 있어도 남긴다", async () => {
    scratch(true)
    pickIntoBase("feat-clean")
    const pushed = await runSweep(["--apply"])
    assert.ok(branches().has("feat-clean"), pushed)
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "feat-clean")
    git("-C", fx.repo, "branch", "--unset-upstream", "feat-clean")
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("ls-remote") && args.includes("refs/heads/feat-clean") ? { code: 128, stdout: "", stderr: "fatal: 연결 실패\n", timedOut: false } : run(args, call))
    const unread = await runSweep(["--apply"])
    assert.ok(branches().has("feat-clean"), unread)
  })

  test("같은 변경을 기준 브랜치에 넣을 때 커밋 제목을 바꿨으면 검사용 브랜치도 남긴다", async () => {
    scratch()
    pickIntoBase("feat-clean", "다른 제목")
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-clean"), out)
    has(out, "같은 변경으로 보이지만 확인하지 못했다")
  })

  test("이름이 맞지 않는 브랜치는 변경이 모두 기준 브랜치에 있어도 검사용으로 보지 않는다", async () => {
    scratch()
    git("-C", fx.repo, "update-ref", "refs/heads/notes", "origin/main")
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("notes"), out)
  })
})

describe("머지된 PR 과 열린 PR 이 함께 쓰는 브랜치", () => {
  // 삭제 직전에 열린 PR 을 새로 읽는 조회의 필드. 이 조각으로 그 호출만 세거나 실패시킨다
  const FRESH = "headRefName,isCrossRepository"

  // 원격 브랜치가 남은 채 PR 이 머지된 브랜치
  function mergedBranch(name: string, keepWorktree: boolean): string {
    const path = worktree(name)
    fx.prs[name] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    if (keepWorktree) launched(path)
    else git("-C", fx.repo, "worktree", "remove", path)
    return path
  }

  test("워크트리를 치워도 원격과 로컬 브랜치를 남긴다", async () => {
    const path = mergedBranch("feat-both", true)
    fx.openHeads = ["feat-both"]
    fx.lateOpen = ["feat-both"]
    const out = await runSweep(["--apply"])
    gone(path, out)
    has(out, "브랜치 남김 feat-both: PR 이 열려 있다")
    has(out, "원격 브랜치 남김 feat-both: 열린 PR 의 head 다 (feat-both)")
    assert.ok(remoteBranches().has("feat-both"), out)
    assert.ok(branches().has("feat-both"), out)
  })

  test("워크트리 없는 브랜치도 원격과 로컬을 남기고, dry-run 은 지울 것으로 내지 않는다", async () => {
    mergedBranch("feat-both", false)
    fx.openHeads = ["feat-both"]
    lacks(await runSweep(), "지울 것 feat-both")
    const out = await runSweep(["--apply"])
    has(out, "건너뜀 브랜치 feat-both: 열린 PR 의 head 다 (feat-both)")
    assert.ok(remoteBranches().has("feat-both") && branches().has("feat-both"), out)
  })

  test("열린 PR 을 다시 읽지 못하면 남긴다", async () => {
    mergedBranch("feat-tree", true)
    mergedBranch("feat-local", false)
    fx.ghFailOn = [FRESH]
    const out = await runSweep(["--apply"])
    has(out, "원격 브랜치 남김 feat-tree: 열린 PR 을 다시 읽지 못했다. 다음: `orch cleanup sweep --remote-branches`")
    has(out, "건너뜀 브랜치 feat-local: 열린 PR 을 다시 읽지 못했다")
    assert.ok(remoteBranches().has("feat-tree") && remoteBranches().has("feat-local"), out)
    assert.ok(branches().has("feat-local"), out)
  })

  test("열린 PR 목록이 한도에서 잘렸으면 목록에 없는 브랜치도 남긴다", async () => {
    mergedBranch("feat-tree", true)
    mergedBranch("feat-local", false)
    fx.openHeads = Array.from({ length: 1000 }, (_, i) => `other-${i}`)
    const out = await runSweep(["--apply"])
    assert.ok(remoteBranches().has("feat-tree") && remoteBranches().has("feat-local"), out)
    assert.ok(branches().has("feat-local"), out)
  })

  test("이름을 바꿔 본 원격 브랜치는 끝 커밋이 같아도 이 브랜치의 것으로 보고 지우지 않는다", async () => {
    const path = mergedBranch("me/fix-login", true)
    const head = git("-C", path, "rev-parse", "HEAD")
    for (const name of ["fix-login", "fix/login"]) git("-C", fx.repo, "push", "-q", "origin", `${head}:refs/heads/${name}`)
    const out = await runSweep(["--apply"])
    gone(path, out)
    assert.deepEqual(
      ["me/fix-login", "fix-login", "fix/login"].map((name) => remoteBranches().has(name)),
      [false, true, true],
      out,
    )
  })

  test("기준 브랜치에 들어갔는지 견주지 못하면 원격이 사라진 브랜치도 남긴다", async () => {
    git("-C", fx.repo, "worktree", "remove", freshGoneBranch("feat-uncompared"))
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("cherry") ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-uncompared"), out)
  })

  test("기준 브랜치에 없는 머지 커밋을 세지 못하면 원격이 사라진 브랜치도 남긴다", async () => {
    git("-C", fx.repo, "worktree", "remove", freshGoneBranch("feat-uncounted"))
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) =>
      args.includes("rev-list") && !args.includes("--no-merges") && args.includes("refs/remotes/origin/main..refs/heads/feat-uncounted")
        ? { code: 128, stdout: "", stderr: "fatal: 실패\n", timedOut: false }
        : run(args, call)
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-uncounted"), out)
  })

  test("지울 브랜치가 여럿이어도 단계마다 한 번만 조회하고 모두 지운다", async () => {
    const names = ["feat-1", "feat-2", "feat-3", "feat-4", "feat-5", "feat-6"]
    names.forEach((name, i) => mergedBranch(name, i < 3))
    const out = await runSweep(["--apply"])
    for (const name of names) assert.ok(!remoteBranches().has(name) && !branches().has(name), out)
    const asked = calls()
      .split("\n")
      .filter((line) => line.startsWith("pulls.list") && line.includes(FRESH))
    assert.equal(asked.length, 2, asked.join("\n"))
  })

  test("지울 것이 없으면 조회하지 않는다", async () => {
    worktree("feat-idle")
    await runSweep(["--apply"])
    lacks(calls(), FRESH)
  })
})
