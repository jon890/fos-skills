// 자동 정리가 아직 저장되지 않은 작업과 열린 PR 의 브랜치를 지우지 않는지 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative } from "node:path"
import { describe } from "node:test"
import { branches, calls, exists, fx, git, gone, has, inWorld, lacks, remoteBranches, runSweep, save, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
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
  // 저장소 밖 detached 워크트리와 PR 이 머지된 리뷰 워크트리
  const kinds: [string, () => string][] = [
    [
      "detached",
      () => {
        const path = join(fx.tmp, "outside")
        git("-C", fx.repo, "worktree", "add", "-q", "--detach", path, "origin/main")
        return path
      },
    ],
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

describe("머지된 PR 과 열린 PR 이 함께 쓰는 브랜치", () => {
  // 삭제 직전에 열린 PR 을 새로 읽는 조회의 필드. 이 조각으로 그 호출만 세거나 실패시킨다
  const FRESH = "headRefName,isCrossRepository"

  // 원격 브랜치가 남은 채 PR 이 머지된 브랜치
  function mergedBranch(name: string, keepWorktree: boolean): string {
    const path = worktree(name)
    fx.prs[name] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    if (!keepWorktree) git("-C", fx.repo, "worktree", "remove", path)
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
