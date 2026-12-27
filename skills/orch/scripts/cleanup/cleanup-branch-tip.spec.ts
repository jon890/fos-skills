// 정리 명령이 지워도 된다고 확인한 뒤 브랜치에 생긴 커밋을 잃지 않는지 본다. 지우는 함수는 lib/cleanup/delete-branch.ts 다.
// `orch cleanup worktree` 의 같은 확인과 git 이 거절하는 경우는 remove-worktree.spec.ts 가 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe } from "node:test"
import { branches, callIn, fx, git, has, inWorld, lacks, launched, remoteBranches, runSweep, save, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { deleteBranch } from "../lib/cleanup/delete-branch.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { stateFile } from "../lib/state-layout.ts"

const MOVED = "확인한 뒤 끝 커밋이 바뀌었다"

// when 에 맞는 첫 git 호출의 앞이나 뒤에 다른 세션이 branch 에 커밋을 더한 것처럼 만든다. 더한 커밋을 낸다
function lateCommit(branch: string, at: "before" | "after", when: (args: string[]) => boolean): { sha: string } {
  const real = fx.git.run.bind(fx.git)
  const ask = (...args: string[]) => {
    const done = real(["-C", fx.repo, ...args])
    assert.equal(done.code, 0, done.stderr)
    return done.stdout.trim()
  }
  const made = { sha: "" }
  const commit = () => {
    const old = ask("rev-parse", `refs/heads/${branch}`)
    made.sha = ask("commit-tree", ask("rev-parse", `${old}^{tree}`), "-p", old, "-m", "늦게 생긴 커밋")
    ask("update-ref", `refs/heads/${branch}`, made.sha)
  }
  fx.git.run = (args, call) => {
    const hit = !made.sha && when(args)
    if (hit && at === "before") commit()
    const done = real(args, call)
    if (hit && at === "after") commit()
    return done
  }
  return made
}

function kept(branch: string, made: { sha: string }, out: string): void {
  assert.match(made.sha, /^[0-9a-f]{40}$/, `커밋을 더하지 못했다:\n${out}`)
  assert.ok(branches().has(branch), out)
  assert.equal(git("-C", fx.repo, "rev-parse", `refs/heads/${branch}`), made.sha)
}

// 원격 브랜치가 남은 채 PR 이 머지됐고 워크트리는 없는 브랜치
function mergedBranch(name: string): void {
  const path = worktree(name)
  fx.prs[name] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
  git("-C", fx.repo, "worktree", "remove", path)
}

test("다른 브랜치를 가리키는 별칭은 지우지 않는다", () => {
  worktree("feat-new")
  git("-C", fx.repo, "symbolic-ref", "refs/heads/feat-old", "refs/heads/feat-new")
  const tip = git("-C", fx.repo, "rev-parse", "refs/heads/feat-new")
  const done = inWorld(() => deleteBranch(fx.repo, "feat-old", tip))
  assert.deepEqual(done, { kind: "refused", reason: "refs/heads/feat-new 를 가리키는 별칭이다" })
  assert.ok(branches().has("feat-new"))
})

async function discard(...argv: string[]): Promise<{ code: number; out: string }> {
  save()
  const done = await callIn(join(import.meta.dirname, "discard.ts"), [...argv, "--repo", fx.repo])
  return { code: done.status, out: `${done.stdout}${done.stderr}` }
}

// 워크트리 없는 브랜치를 만들고 미리 보기가 낸 지문을 돌려준다
async function discardConfirm(name: string): Promise<string> {
  orphanGit(fx.git)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  git("-C", fx.repo, "worktree", "remove", worktree(name))
  const { out } = await discard(name)
  return /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? assert.fail(out)
}

// 삭제 바로 앞에 다른 실행이 branch 를 먼저 지운 것처럼 만든다
function deletedFirst(branch: string): void {
  const real = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => {
    if (args.includes(`:refs/heads/${branch}`)) real(["-C", fx.repo, "update-ref", "-d", `refs/heads/${branch}`])
    return real(args, call)
  }
}

describe("확인한 뒤 브랜치에 생긴 커밋을 자동 정리가 잃지 않는다", () => {
  test("머지된 브랜치는 로컬과 원격을 모두 남긴다", async () => {
    mergedBranch("feat-late")
    const made = lateCommit("feat-late", "after", (args) => args.includes("rev-list") && args.includes("feat-late") && args.includes("--remotes"))
    const out = await runSweep(["--apply"])
    has(out, `브랜치 남김 feat-late: ${MOVED}`)
    lacks(out, "브랜치 삭제 feat-late")
    kept("feat-late", made, out)
    assert.ok(remoteBranches().has("feat-late"), out)
  })

  test("worker 검사용 브랜치를 남긴다", async () => {
    const path = worktree("feat-scratch-clean", { push: false })
    git("-C", fx.repo, "push", "-q", "origin", "feat-scratch-clean:main")
    git("-C", fx.repo, "worktree", "remove", path)
    recordLaunch(fx.repo, { dispatch: "ctx_s", branch: "feat-scratch", worktree: fx.repo, terminal: null, run: null })
    const made = lateCommit("feat-scratch-clean", "after", (args) => args.includes("--is-ancestor") && args.includes("refs/heads/feat-scratch-clean"))
    const out = await runSweep(["--apply"])
    has(out, `브랜치 남김 feat-scratch-clean: ${MOVED}`)
    kept("feat-scratch-clean", made, out)
  })

  test("끝난 리뷰의 브랜치를 남긴다", async () => {
    git("-C", fx.repo, "branch", "review/pr-12", "origin/main")
    fx.prViews["12"] = { state: "CLOSED", headRefOid: git("-C", fx.repo, "rev-parse", "origin/main") }
    const tip = git("-C", fx.repo, "rev-parse", "review/pr-12")
    const made = lateCommit("review/pr-12", "after", (args) => args.includes("--is-ancestor") && args.includes(tip))
    const out = await runSweep(["--apply"])
    has(out, `리뷰 브랜치 남김 review/pr-12: ${MOVED}`)
    kept("review/pr-12", made, out)
  })

  test("끝난 PR 전 검증의 워크트리는 지우고 그것을 만든 브랜치는 남긴다", async () => {
    const specs = join(fx.repo, ".orch", "specs")
    mkdirSync(specs, { recursive: true })
    const spec = join(specs, "spec-verify-late.md")
    writeFileSync(spec, "# 인수 검증\n\nworker 역할: 검증\n보드 항목 id: late\n브랜치: `verify/late`\n")
    const path = join(fx.wts, "verify-late")
    git("-C", fx.repo, "worktree", "add", "-q", "--no-track", "-b", "verify/late", path, "origin/main")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    recordLaunch(fx.repo, { dispatch: "ctx_v", branch: null, worktree: path, terminal: null, run: null, spec })
    const made = lateCommit("verify/late", "after", (args) => args.includes("rev-list") && args.includes("refs/heads/verify/late"))
    const out = await runSweep(["--apply"])
    has(out, `검증 워크트리 삭제 ${path}`)
    has(out, `검증 브랜치 남김 verify/late: ${MOVED}`)
    kept("verify/late", made, out)
  })

  test("orch cleanup discard 는 삭제 바로 앞에 생긴 커밋도 지우지 않고 1 로 끝난다", async () => {
    const confirm = await discardConfirm("feat-discard")
    // 끝 커밋을 비교한 뒤 따로 지우면 그 사이에 생긴 이 커밋이 사라진다
    const made = lateCommit("feat-discard", "before", (args) => args.includes("-D") || args.includes(":refs/heads/feat-discard"))
    const { code, out } = await discard("feat-discard", "--confirm", confirm)
    assert.equal(code, 1, out)
    has(out, `브랜치 남김 feat-discard: ${MOVED}`)
    kept("feat-discard", made, out)
  })
})

describe("로컬 브랜치를 지우지 못한 정리", () => {
  test("멈춘 rebase 가 함께 옮길 브랜치는 실패로 알리고 원격 브랜치도 남긴다", async () => {
    mergedBranch("feat-rebase")
    const state = join(fx.repo, ".git", "rebase-merge")
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, "update-refs"), `refs/heads/feat-rebase\n${"1".repeat(40)}\n${"0".repeat(40)}\n`)
    const out = await runSweep(["--apply"])
    has(out, "브랜치 삭제 실패 feat-rebase: 진행 중인 rebase 가 함께 옮길 브랜치다")
    assert.ok(branches().has("feat-rebase") && remoteBranches().has("feat-rebase"), out)
  })

  test("워크트리를 지우면서 남긴 브랜치도 원격 브랜치를 남긴다", async () => {
    const path = launched(worktree("feat-tree"))
    fx.prs["feat-tree"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    const made = lateCommit("feat-tree", "after", (args) => args.includes("worktree") && args.includes("remove") && args.includes(path))
    const out = await runSweep(["--apply"])
    has(out, `removed ${path}`)
    kept("feat-tree", made, out)
    assert.ok(remoteBranches().has("feat-tree"), out)
  })
})

describe("다른 실행이 먼저 지운 브랜치", () => {
  test("자동 정리는 남겼다거나 실패했다고 알리지 않고 원격 브랜치를 이어서 지운다", async () => {
    mergedBranch("feat-gone")
    deletedFirst("feat-gone")
    const out = await runSweep(["--apply"])
    has(out, "브랜치 이미 없음 feat-gone")
    lacks(out, "브랜치 삭제 실패")
    assert.ok(!remoteBranches().has("feat-gone"), out)
  })

  test("orch cleanup discard 는 0 으로 끝나고 이력에 남겼다고 적지 않는다", async () => {
    const confirm = await discardConfirm("feat-gone")
    deletedFirst("feat-gone")
    const { code, out } = await discard("feat-gone", "--confirm", confirm)
    assert.equal(code, 0, out)
    has(out, "브랜치 이미 없음 feat-gone")
    const history = inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((file) => readFileSync(file, "utf8")))
    has(history, '"event":"discarded"')
    lacks(history, "브랜치 남김")
  })
})
