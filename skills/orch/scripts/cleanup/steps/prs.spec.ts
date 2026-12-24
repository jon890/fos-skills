// 정리가 오래 쓰는 브랜치를 남기는지와, 끝점을 확인한 뒤 push 된 원격 브랜치를 남기는지 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { beforeEach, describe, test } from "node:test"
import { branches, fx, git, has, lacks, remoteBranches, runSweep } from "../../../tests/fixtures/cleanup-sweep.ts"

const LONG_LIVED = ["master", "develop", "dev", "staging", "production", "alpha", "beta", "release/1.0"]

// parent 위에 빈 커밋을 하나 만들어 origin 의 name 으로 push 한다
function pushCommit(name: string, parent: string): string {
  const tree = git("-C", fx.repo, "rev-parse", `${parent}^{tree}`)
  const oid = git("-C", fx.repo, "commit-tree", tree, "-p", parent, "-m", `${name} 커밋`)
  git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/${name}`)
  return oid
}

// 머지된 PR 의 head 브랜치. local 이면 워크트리 없는 로컬 브랜치도 둔다
function mergedBranch(name: string, local: boolean): string {
  const oid = pushCommit(name, "origin/main")
  if (local) git("-C", fx.repo, "branch", name, oid)
  fx.prs[name] = ["MERGED", oid]
  fx.closedPrs.push({
    number: 1,
    state: "MERGED",
    headRefName: name,
    headRefOid: oid,
    baseRefName: "main",
    isCrossRepository: false,
    mergedAt: "2026-10-01T00:00:00Z",
    author: "me",
  })
  return oid
}

describe("오래 쓰는 브랜치 보호", () => {
  beforeEach(() => {
    fx.ghUser = "me"
  })

  for (const name of LONG_LIVED) {
    test(`머지된 PR 의 head 여도 로컬과 원격 ${name} 을 남긴다`, async () => {
      mergedBranch(name, true)
      const out = await runSweep(["--apply"])
      assert.ok(branches().has(name), out)
      assert.ok(remoteBranches().has(name), out)
    })

    test(`--remote-branches 가 원격 ${name} 을 이유와 함께 남긴다`, async () => {
      mergedBranch(name, false)
      const out = await runSweep(["--remote-branches", "--apply"])
      has(out, `원격 브랜치 남김 ${name}: 보호 브랜치다`)
      assert.ok(remoteBranches().has(name), out)
    })
  }

  test("작업 브랜치의 upstream 이 develop 이면 작업 브랜치만 지우고 develop 은 이유와 함께 남긴다", async () => {
    const oid = mergedBranch("feat-up", true)
    git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/heads/develop`)
    git("-C", fx.repo, "config", "branch.feat-up.remote", "origin")
    git("-C", fx.repo, "config", "branch.feat-up.merge", "refs/heads/develop")
    const out = await runSweep(["--apply"])
    has(out, "원격 브랜치 남김 develop: 오래 쓰는 브랜치")
    assert.ok(remoteBranches().has("develop"), out)
    assert.ok(!remoteBranches().has("feat-up"), out)
  })

  test("이름 목록에 없어도 origin/HEAD 가 가리키는 기본 브랜치는 남긴다", async () => {
    mergedBranch("trunk", true)
    git("-C", fx.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
    const out = await runSweep(["--base", "main", "--remote-branches", "--apply"])
    has(out, "원격 브랜치 남김 trunk: 보호 브랜치다")
    assert.ok(branches().has("trunk"), out)
    assert.ok(remoteBranches().has("trunk"), out)
  })

  test("보호하는 이름으로 시작하기만 하는 작업 브랜치는 지금처럼 지운다", async () => {
    for (const name of ["feat-a", "develop-login", "dev/login"]) mergedBranch(name, true)
    const out = await runSweep(["--apply"])
    for (const name of ["feat-a", "develop-login", "dev/login"]) {
      assert.ok(!branches().has(name), out)
      assert.ok(!remoteBranches().has(name), out)
      has(out, `원격 브랜치 삭제 ${name}`)
    }
  })
})

test("끝점을 확인한 뒤 새 커밋이 push 되면 원격 브랜치를 남긴다", async () => {
  const oid = mergedBranch("feat-race", true)
  const run = fx.git.run.bind(fx.git)
  let late = ""
  fx.git.run = (args, call) => {
    // 정리가 끝점을 확인하고 삭제를 부르기 직전에 다른 사람이 push 한 상황이다
    if (!late && args.includes("push") && args.includes("--delete") && args.includes("feat-race")) {
      late = "pushing"
      late = pushCommit("feat-race", oid)
    }
    return run(args, call)
  }
  const out = await runSweep(["--apply"])
  assert.match(late, /^[0-9a-f]{40}$/, "삭제를 시도하지 않았다")
  has(git("-C", fx.repo, "ls-remote", "--heads", "origin", "refs/heads/feat-race"), late)
  has(out, "원격 브랜치 남김 feat-race: 확인한 뒤 원격 끝점이 바뀌었다")
  lacks(out, "원격 브랜치 삭제")
})
