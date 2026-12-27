// 정리가 오래 쓰는 브랜치와, 끝점을 확인한 뒤 push 된 원격 브랜치와, 이름이 같은 원격 태그를 남기는지 본다.
// 가짜 실행 파일, 상태와 공통 도우미는 tests/fixtures/cleanup-sweep.ts 가 소유한다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { beforeEach, describe, test } from "node:test"
import { CLEANUP_GUIDE, CLEANUP_NEXT } from "../../lib/help/cleanup.ts"
import { nextAction } from "../../lib/help/next.ts"
import { withCleanupGitHub } from "../../../tests/fixtures/cleanup-github.ts"
import { callMain } from "../../../tests/fixtures/in-process.ts"
import { deleteRemote, forgetLookups, prefetchHeads, prList, remotePlan } from "./prs.ts"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../../lib/github/port.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { withRun } from "../../lib/proc.ts"
import {
  branches,
  exists,
  finishedVerify,
  freshGoneBranch,
  fx,
  git,
  gone,
  handedOver,
  has,
  inWorld,
  lacks,
  launched,
  remoteBranches,
  route,
  runSweep,
  save,
  SCRIPT,
  squashMerge,
  worktree,
} from "../../../tests/fixtures/cleanup-sweep.ts"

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
    if (!late && args.includes("push") && args.includes("--delete") && args.includes("refs/heads/feat-race")) {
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

// 메모리 git 은 --delete 에 이름만 주면 브랜치로 읽는다. 실제 git 처럼 원격의 브랜치와 태그에서 찾게 한다.
// 둘 다 있으면 거절하고, 태그만 있으면 태그를 지운다(git 2.43 의 임시 저장소에서 확인했다)
function deleteLikeGit(name: string, gone: boolean): void {
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => {
    if (!args.includes("push") || !args.includes("--delete")) return run(args, call)
    if (gone) run(["-C", fx.repo, "push", "-q", "origin", `:refs/heads/${name}`], call)
    // 브랜치가 이미 없으면 실제 git 은 --force-with-lease 의 값이 다르다고 거절한다
    if (args.at(-1) !== name) return gone ? { code: 1, stdout: "", stderr: ` ! [rejected]        (delete) -> ${name} (stale info)\n`, timedOut: false } : run(args, call)
    const found = remoteRefs(name)
    if (found.length !== 1) return { code: 1, stdout: "", stderr: `error: dst refspec ${name} matches more than one\n`, timedOut: false }
    return run(["-C", fx.repo, "push", "-q", "origin", `:${found[0]}`], call)
  }
}

function remoteRefs(name: string): string[] {
  return git("-C", fx.repo, "ls-remote", "origin", `refs/heads/${name}`, `refs/tags/${name}`)
    .split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t")[1])
}

describe("이름이 같은 원격 태그", () => {
  beforeEach(() => {
    fx.ghUser = "me"
  })

  for (const [where, local, args, kept] of [
    ["로컬 브랜치 정리", true, ["--apply"], "원격 브랜치 남김 feat-tag: 확인한 뒤 원격 끝점이 바뀌었다"],
    ["--remote-branches", false, ["--remote-branches", "--apply"], "원격 브랜치 삭제 실패 feat-tag"],
  ] as const) {
    for (const gone of [false, true]) {
      test(`${where} 가 태그를 남긴다: ${gone ? "지우기 직전에 브랜치가 없어졌다" : "브랜치가 남아 있다"}`, async () => {
        const oid = mergedBranch("feat-tag", local)
        git("-C", fx.repo, "push", "-q", "origin", `${oid}:refs/tags/feat-tag`)
        deleteLikeGit("feat-tag", gone)
        const out = await runSweep([...args])
        assert.deepEqual(remoteRefs("feat-tag"), ["refs/tags/feat-tag"], out)
        has(out, gone ? kept : "원격 브랜치 삭제 feat-tag")
      })
    }
  }

  test("직접 지우라는 안내도 브랜치만 지우는 명령이다", () => {
    const command = "git push origin --delete refs/heads/<브랜치>"
    has(CLEANUP_GUIDE, command)
    has(nextAction("원격 브랜치 삭제 실패 feat-tag: 오류", CLEANUP_NEXT) ?? "", command)
  })
})

const FETCH_FAILED = { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false }
const BASE_REF = "+refs/heads/main:refs/remotes/origin/main"
const STALE = "기준 브랜치를 맞추지 않는다: origin/main 을 받지 못했다"

// 고른 fetch 만 실패시킨다. 돌려준 함수는 되돌린다
function failFetch(hit: (args: string[]) => boolean): () => void {
  const run = fx.git.run
  fx.git.run = (args, call) => (args.includes("fetch") && hit(args) ? FETCH_FAILED : run.call(fx.git, args, call))
  return () => void (fx.git.run = run)
}

describe("기준 브랜치를 받지 못한 회차", () => {
  // name 의 커밋은 이 저장소의 origin/main 에만 있다. 원격의 main 은 그 커밋을 뺀 채 다시 쓰였다
  function rewritten(name: string): string {
    const before = git("-C", fx.repo, "rev-parse", "origin/main")
    const oid = pushCommit("main", "origin/main")
    git("-C", fx.repo, "fetch", "-q", "origin", BASE_REF)
    git("-C", fx.repo, "branch", name, oid)
    const elsewhere = `${fx.tmp}/elsewhere`
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), elsewhere)
    git("-C", elsewhere, "push", "-q", "--force", "origin", `${before}:refs/heads/main`)
    assert.equal(git("-C", fx.repo, "rev-parse", "origin/main"), oid)
    return oid
  }

  const cases: [string, string, () => void][] = [
    [
      "upstream 이 사라진 브랜치",
      "feat-gone",
      () => {
        git("-C", fx.repo, "config", "branch.feat-gone.remote", "origin")
        git("-C", fx.repo, "config", "branch.feat-gone.merge", "refs/heads/feat-gone")
      },
    ],
    ["worker 검사용 브랜치", "feat-w-clean", () => inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_w", branch: "feat-w", worktree: worktree("feat-w"), terminal: null, run: null }))],
    ["리뷰 브랜치", "pr-7", () => void (fx.prViews["7"] = { state: "CLOSED", headRefOid: "f".repeat(40) })],
  ]
  for (const [what, name, prepare] of cases) {
    test(`옛 기준에만 커밋이 있는 ${what}를 지우지 않고, 이유를 한 줄로 알린다`, async () => {
      rewritten(name)
      prepare()
      failFetch(() => true)
      const out = await runSweep(["--apply"])
      assert.ok(branches().has(name), out)
      assert.equal(out.split(STALE).length, 2, out)
    })
  }

  test("Run 이 끝난 워크트리도 옛 기준으로 머지됐다고 보지 않는다", async () => {
    const oid = rewritten("unused")
    const path = `${fx.wts}/feat-orphan`
    git("-C", fx.repo, "worktree", "add", "-q", "-b", "feat-orphan", path, oid)
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_o", branch: "feat-orphan", worktree: path, terminal: null, run: "old" }))
    fx.runs = { current: [], old: [{ dispatchId: "ctx_o", dispatchStatus: "completed" }] }
    failFetch(() => true)
    const out = await runSweep(["--run", "current", "--apply"])
    exists(path, out)
    has(out, "origin/main 을 받지 못해")
  })

  test("다음 회차에 받으면 다시 판단해 유예에 맡긴다", async () => {
    const path = freshGoneBranch("feat-next")
    const restore = failFetch(() => true)
    exists(path, await runSweep(["--apply"]))
    restore()
    handedOver(path, await runSweep(["--apply"]))
  })

  test("전체 fetch 만 실패하고 기준 브랜치는 받았으면 그 회차에 판단한다", async () => {
    const path = freshGoneBranch("feat-partial")
    failFetch((args) => args.at(-1) !== BASE_REF)
    const out = await runSweep(["--apply"])
    lacks(out, STALE)
    handedOver(path, out)
  })

  test("PR 로 머지를 확인한 워크트리는 지금처럼 지운다", async () => {
    const path = launched(worktree("feat-pr"))
    fx.prs["feat-pr"] = ["MERGED", git("-C", path, "rev-parse", "HEAD")]
    failFetch(() => true)
    gone(path, await runSweep(["--apply"]))
  })
})

describe("원격 브랜치를 모두 받지 못한 회차의 검증 워크트리", () => {
  const FETCH = "remote.origin.fetch"
  const detachedAt = (name: string, ref: string) => finishedVerify(`${fx.wts}/${name}`, ref)
  // HEAD 는 원격 브랜치 feat-only 에만 있고, 원격에서는 그 브랜치가 지워졌다. 이 저장소는 아직 모른다
  function onDeleted(): string {
    const oid = pushCommit("feat-only", "origin/main")
    git("-C", fx.repo, "fetch", "-q", "origin", "+refs/heads/feat-only:refs/remotes/origin/feat-only")
    const elsewhere = `${fx.tmp}/elsewhere`
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), elsewhere)
    git("-C", elsewhere, "push", "-q", "origin", "--delete", "feat-only")
    return detachedAt("on-deleted", oid)
  }

  test("원격 main 이 다시 쓰였고 fetch 가 실패하면 옛 origin/main 에만 있는 커밋을 지우지 않는다", async () => {
    const before = git("-C", fx.repo, "rev-parse", "origin/main")
    const oid = pushCommit("main", "origin/main")
    git("-C", fx.repo, "fetch", "-q", "origin", BASE_REF)
    const elsewhere = `${fx.tmp}/elsewhere`
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), elsewhere)
    git("-C", elsewhere, "push", "-q", "--force", "origin", `${before}:refs/heads/main`)
    const path = detachedAt("on-main", oid)
    failFetch(() => true)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 검증 워크트리 ${path} (spec-verify-on-main.md): 원격 브랜치를 모두 받지 못해`)
  })

  for (const [what, hit] of [
    ["모두 실패하면", () => true],
    ["기준만 성공하면", (args: string[]) => args.at(-1) !== BASE_REF],
  ] as const) {
    test(`fetch 가 ${what} 지워진 원격 브랜치에만 있는 커밋을 지우지 않는다`, async () => {
      const path = onDeleted()
      failFetch(hit)
      exists(path, await runSweep(["--apply"]))
    })
  }

  test("기준만 받았어도 HEAD 가 그 기준에 있으면 지운다", async () => {
    const path = detachedAt("in-main", "origin/main")
    failFetch((args) => args.at(-1) !== BASE_REF)
    gone(path, await runSweep(["--apply"]))
  })

  test("다른 브랜치만 받는 클론에서는 전체 fetch 가 성공해도 기준을 따로 받아 판단한다", async () => {
    const before = git("-C", fx.repo, "rev-parse", "origin/main")
    const oid = pushCommit("main", "origin/main")
    git("-C", fx.repo, "fetch", "-q", "origin", BASE_REF)
    git("-C", fx.repo, "branch", "feat-narrow", oid)
    git("-C", fx.repo, "config", "branch.feat-narrow.remote", "origin")
    git("-C", fx.repo, "config", "branch.feat-narrow.merge", "refs/heads/feat-narrow")
    const elsewhere = `${fx.tmp}/elsewhere`
    git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), elsewhere)
    git("-C", elsewhere, "push", "-q", "--force", "origin", `${before}:refs/heads/main`)
    git("-C", fx.repo, "config", FETCH, "+refs/heads/other:refs/remotes/origin/other")
    // 메모리 가짜는 remote.origin.fetch 를 읽지 않는다. 전체 fetch 가 성공하지만 기준은 그대로인 것을 여기서 흉내 낸다
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("--prune") ? { code: 0, stdout: "", stderr: "", timedOut: false } : run.call(fx.git, args, call))
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("feat-narrow"), out)
    assert.equal(git("-C", fx.repo, "rev-parse", "origin/main"), before)
  })

  // 메모리 가짜는 remote.origin.fetch 를 읽지 않는다. 실제 git 처럼 전체 fetch 가 updated 인 ref 만 갱신하고 지우게 한다
  function narrowFetch(specs: string[], updated: (ref: string) => boolean): void {
    git("-C", fx.repo, "config", FETCH, specs.join("\n"))
    const run = fx.git.run
    const refs = () =>
      new Map(
        git("-C", fx.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin/")
          .split("\n")
          .map((row) => row.split(" ") as [string, string]),
      )
    fx.git.run = (args, call) => {
      if (!args.includes("--prune")) return run.call(fx.git, args, call)
      const before = refs()
      const done = run.call(fx.git, args, call)
      const after = refs()
      for (const [ref, oid] of before) if (!updated(ref) && !ref.endsWith("/HEAD") && after.get(ref) !== oid) git("-C", fx.repo, "update-ref", ref, oid)
      for (const ref of after.keys()) if (!updated(ref) && !ref.endsWith("/HEAD") && !before.has(ref)) git("-C", fx.repo, "update-ref", "-d", ref)
      return done
    }
  }
  const EXCLUDED = ["+refs/heads/*:refs/remotes/origin/*", "^refs/heads/tmp/*"]
  const notTmp = (ref: string) => !ref.startsWith("refs/remotes/origin/tmp/")

  for (const [what, specs, updated] of [
    ["빼는 항목이 있으면 그 이름만 빼고", EXCLUDED, notTmp],
    ["앞부분으로 고른 브랜치만 받으면 그 이름을", ["+refs/heads/feat*:refs/remotes/origin/feat*"], (ref: string) => ref.startsWith("refs/remotes/origin/feat")],
  ] as const) {
    test(`fetch 설정에 ${what} 믿고 받은 브랜치에 있는 커밋을 지운다`, async () => {
      const path = detachedAt("on-live", pushCommit("feat-live", "origin/main"))
      narrowFetch([...specs], updated)
      const out = await runSweep(["--apply"])
      gone(path, out)
      lacks(out, "원격 브랜치를 모두 받지 못해")
    })
  }

  test("fetch 에서 뺀 이름의 옛 ref 에만 있는 커밋은 남기고, 받지 못했다고 적지 않는다", async () => {
    const oid = pushCommit("tmp/x", "origin/main")
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/tmp/x", oid)
    const path = detachedAt("on-tmp", oid)
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "tmp/x")
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/tmp/x", oid)
    narrowFetch(EXCLUDED, notTmp)
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, `건너뜀 검증 워크트리 ${path} (spec-verify-on-tmp.md): HEAD 가 이번에 받은 원격 브랜치에 없다. remote.origin.fetch 가 모든 브랜치를 받지 않아`)
    lacks(out, "원격 브랜치를 모두 받지 못해")
  })

  test("빼는 항목이 있어도 지워진 원격 브랜치에만 있는 커밋은 지우지 않는다", async () => {
    const path = onDeleted()
    narrowFetch(EXCLUDED, notTmp)
    exists(path, await runSweep(["--apply"]))
  })

  test("모든 브랜치를 받는 설정이면 기준을 한 번 더 받지 않는다", async () => {
    await runSweep(["--apply"])
    assert.ok(!fx.gitCalls.some((call) => call.endsWith(BASE_REF)), fx.gitCalls.join("\n"))
  })
})

describe("닫힌 PR 과 열린 PR 이 함께 있는 브랜치", () => {
  // 원격 브랜치가 사라졌고 커밋은 모두 기준에 있다. 같은 이름의 PR 이 둘이다
  const row = (number: number, state: string, headRefOid: string) => ({ number, state, headRefName: "me/both", headRefOid, baseRefName: "main", isCrossRepository: false })
  function both(closed: string, open: { oid?: string; commits?: boolean; last?: boolean }): { path: string; local: string } {
    const path = freshGoneBranch("me/both")
    const tip = git("-C", path, "rev-parse", "HEAD")
    const oid = open.oid ?? tip
    const rows = [row(5, "OPEN", oid), row(3, closed, tip)]
    fx.ghRaw["me/both"] = JSON.stringify(open.last ? rows.reverse() : rows)
    return { path, local: tip }
  }

  for (const closed of ["CLOSED", "MERGED"]) {
    test(`열린 PR 의 head 를 받지 못하면 ${closed} PR 이 있어도 남긴다`, async () => {
      const { path } = both(closed, { oid: "f".repeat(40) })
      const out = await runSweep(["--apply"])
      exists(path, out)
      assert.ok(branches().has("me/both"), out)
    })

    test(`열린 PR 의 커밋 목록 조회가 실패하면 ${closed} PR 이 있어도 남긴다`, async () => {
      const { path } = both(closed, { oid: pushCommit("ahead", "origin/main") })
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, "#5 이 이 브랜치의 것인지 확인하지 못했다")
    })

    test(`이 브랜치의 열린 PR 이면 ${closed} PR 이 있어도 남긴다`, async () => {
      const { path } = both(closed, {})
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, "PR OPEN")
    })
  }

  test("다시 연 옛 PR 이 목록의 뒤에 있어도 먼저 나온 닫힌 PR 만 보고 지우지 않는다", async () => {
    for (const closed of ["CLOSED", "MERGED"]) {
      const { path } = both(closed, { last: true })
      const out = await runSweep(["--apply"])
      exists(path, out)
      has(out, "PR OPEN")
      git("-C", fx.repo, "worktree", "remove", path)
      git("-C", fx.repo, "branch", "-D", "me/both")
    }
  })

  test("워크트리 없는 로컬 브랜치도 남긴다", async () => {
    const { path } = both("CLOSED", { oid: "f".repeat(40) })
    git("-C", fx.repo, "worktree", "remove", path)
    const out = await runSweep(["--apply"])
    assert.ok(branches().has("me/both"), out)
  })
})

describe("PR 을 읽지 못한 브랜치", () => {
  test("열린 PR 의 head 와 조상 관계를 확인하지 못하면 다른 브랜치의 PR 로 보지 않고 남긴다", async () => {
    const path = worktree("feat-noancestor")
    const head = squashMerge("feat-noancestor", path)
    // 커밋이 기준에 모두 들어가 PR 만이 남길 이유다
    writeFileSync(`${fx.repo}/feat-noancestor0.txt`, "feat-noancestor")
    git("-C", fx.repo, "add", "-A")
    git("-C", fx.repo, "commit", "-q", "-m", "squash")
    git("-C", fx.repo, "push", "-q", "origin", "main")
    const later = pushCommit("later", head)
    fx.prs["feat-noancestor"] = ["OPEN", later]
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("--is-ancestor") && args.at(-1) === later ? { code: 128, stdout: "", stderr: "fatal: unable to read\n", timedOut: false } : run(args, call))
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "PR #1 이 이 브랜치의 것인지 확인하지 못했다")
  })

  // 원격 브랜치가 사라졌고 커밋은 모두 기준에 있어 PR 만이 남길 이유인 워크트리
  test("이름이 비슷한 열린 PR 의 head 를 받지 못하면 PR 이 없다고 보지 않는다", async () => {
    const path = freshGoneBranch("me/unsure")
    fx.prs.unsure = ["OPEN", "f".repeat(40)]
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "PR #1 이 이 브랜치의 것인지 확인하지 못했다")
  })

  test("이름으로 찾는 PR 조회가 실패하면 PR 이 없다고 보지 않는다", async () => {
    const path = freshGoneBranch("feat-nogh")
    for (const name of ["feat-nogh", "feat/nogh"]) fx.ghRaw[name] = "null"
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "PR 조회 실패")
  })
})

describe("열린 PR 의 base 목록이 잘린 저장소", () => {
  // 원격 브랜치가 사라졌고 커밋이 모두 기준에 있어, 다른 열린 PR 의 base 인지만이 남길 이유다
  beforeEach(() => {
    // 목록을 한 번에 읽는 조회(lib/pr/pr-lookup.ts 의 openBases)만 실패시키고 이름 하나를 묻는 조회는 둔다
    fx.ghFailOn = ["baseRefName,headRefName,headRefOid"]
  })

  test("이름마다 물어 열린 PR 의 base 면 그 이유로 남긴다", async () => {
    const parent = freshGoneBranch("parent")
    const plain = freshGoneBranch("plain")
    fx.openBases = ["parent"]
    const out = await runSweep(["--apply"])
    exists(parent, out)
    has(out, "다른 열린 PR 의 base 이거나 조회 실패 (parent)")
    handedOver(plain, out)
  })

  test("이름마다 묻는 조회도 실패하면 남긴다", async () => {
    const path = freshGoneBranch("parent")
    fx.ghFailOn.push("--base parent")
    const out = await runSweep(["--apply"])
    exists(path, out)
    has(out, "다른 열린 PR 의 base 이거나 조회 실패 (parent)")
  })
})

test("로컬 브랜치의 끝 커밋을 읽지 못하면 원격 브랜치를 끝점 확인 없이 지우지 않는다", async () => {
  const oid = pushCommit("feat-noread", "origin/main")
  git("-C", fx.repo, "branch", "feat-noread", "origin/main")
  const run = fx.git.run.bind(fx.git)
  fx.git.run = (args, call) => (args.includes("rev-parse") && args.at(-1) === "refs/heads/feat-noread" ? { ...FETCH_FAILED } : run(args, call))
  const said: string[] = []
  save()
  forgetLookups()
  await inWorld(() => withCleanupGitHub(fx.env, async () => deleteRemote(fx.repo, remotePlan(fx.repo, "feat-noread", null), new Set(), "main", true, (line) => said.push(line))))
  has(git("-C", fx.repo, "ls-remote", "--heads", "origin", "refs/heads/feat-noread"), oid)
  has(said.join("\n"), "원격 브랜치 남김 feat-noread")
})

test("--remote-branches 는 base 를 다른 git 명령과 같은 120초까지 받는다", async () => {
  fx.ghUser = "me"
  const oid = pushCommit("feat-slow", "origin/main")
  const elsewhere = `${fx.tmp}/elsewhere`
  git("clone", "-q", git("-C", fx.repo, "remote", "get-url", "origin"), elsewhere)
  git("-C", elsewhere, "commit", "-q", "--allow-empty", "-m", "앞선 base")
  git("-C", elsewhere, "push", "-q", "origin", "HEAD:refs/heads/main")
  fx.closedPrs.push({ number: 1, state: "CLOSED", headRefName: "feat-slow", headRefOid: oid, baseRefName: "main", isCrossRepository: false, author: "me" })
  failFetch((args) => args.includes("--prune"))
  const limits: unknown[] = []
  const spy: typeof route = (argv, opts) => {
    if (argv.at(-1) === BASE_REF) limits.push(opts?.timeoutMs)
    return route(argv, opts)
  }
  save()
  const argv = ["--repo", fx.repo, "--trash", `${fx.tmp}/trash`, "--wait", "0.01", "--poll-interval", "0.01", "--remote-branches"]
  await inWorld(() => withRun(spy, () => withCleanupGitHub(fx.env, () => callMain(SCRIPT, argv, { env: fx.env, cwd: fx.tmp }))))
  assert.ok(limits.length > 0)
  assert.deepEqual([...new Set(limits)], [120_000])
})

test("이미 읽은 이름을 빼고 물을 이름이 하나면 묶지 않고, 둘이면 그 둘만 묶는다", (t) => {
  forgetLookups()
  t.after(forgetLookups)
  const memory = new MemoryGitHub({ repo: { url: "https://github.example/owner/repo" } })
  const asked = (names: string[]) => {
    const from = memory.calls.length
    withGitHub(memory, () => {
      prefetchHeads("/repo", names)
      for (const name of names) assert.deepEqual(prList("/repo", name), { ok: true, prs: [] })
    })
    return memory.calls.slice(from).map(({ method, args }) => (method === "pulls.byHeads" ? [method, args[1]] : [method]))
  }
  assert.deepEqual(asked(["read"]), [["pulls.list"]])
  assert.deepEqual(asked(["read", "one", "one"]), [["pulls.list"]], "저장소 주소도 묻지 않는다")
  assert.deepEqual(asked(["read", "one", "two", "three"]), [["repos.info"], ["pulls.byHeads", ["two", "three"]]])
  assert.deepEqual(asked(["read", "one", "two", "three"]), [])
})
