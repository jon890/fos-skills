// lib/cleanup/temp-commits.ts 의 원격 확인과 남은 커밋 찾기. 설계: docs/features/orch/orphan-cleanup/design.md 의 「원격에 없는 커밋」.
// 받기의 옵션이 실제 git 에서 refs/remotes/ 와 태그를 바꾸지 않는 것은 modules/testkit/tests/git-memory-contract.json 의 기록이 함께 지킨다.

import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { TempWorld } from "../../../tests/helpers/temp-worktree-world.ts"
import { commitOnRemote, fetchRemoteHeads, LEFT_MAX, localCommits, MISS_MAX, pullsHolding, type LocalCommits, type RemoteCheck } from "./temp-commits.ts"

let world: TempWorld

beforeEach(() => {
  world = new TempWorld()
})
afterEach(() => rmSync(world.tmp, { recursive: true, force: true }))

// 원격 브랜치를 받고 그 커밋을 확인한다. 받지 못했으면 그 이유를 낸다
async function check(sha: string): Promise<RemoteCheck> {
  let found: RemoteCheck = { on: null, why: "부르지 않았다" }
  await world.run(() => {
    const unread = fetchRemoteHeads(world.repo)
    found = unread === null ? commitOnRemote(world.repo, sha) : { on: null, why: unread }
    return 0
  })
  return found
}

const why = (found: RemoteCheck): string => (found.on === null ? found.why : assert.fail(`모름이어야 한다: ${JSON.stringify(found)}`))

describe("임시 워크트리 커밋의 원격 확인", () => {
  test("원격 브랜치의 이력에 있으면 GitHub 에 묻지 않고 있다고 본다", async () => {
    const old = world.git(["rev-parse", "HEAD"])
    world.commit()
    world.git(["push", "-q", "origin", "HEAD:refs/heads/topic"])
    assert.deepEqual(await check(old), { on: true })
    assert.deepEqual(world.github.calls, [])
  })

  test("push 한 적 없는 커밋은 422 를 조회 실패가 아니라 PR 없음으로 본다", async () => {
    const sha = world.commit()
    world.notPushed(sha)
    assert.deepEqual(await check(sha), { on: false })
  })

  test("머지 뒤 브랜치가 지워진 PR 의 커밋은 PR head 를 받아 있다고 본다", async () => {
    const inside = world.commit()
    const head = world.commit()
    world.remoteRef("refs/pull/7/head", head)
    world.pullsOf(inside, [7])
    assert.deepEqual(await check(inside), { on: true })
    assert.deepEqual(await check(inside), { on: true })
  })

  test("이 저장소에 없는 PR head 는 받아서 본다", async () => {
    const other = `${world.tmp}/other`
    const base = world.commit()
    world.git(["push", "-q", "origin", "HEAD:refs/heads/topic"])
    world.git(["clone", "-q", world.origin, other], world.tmp)
    world.git(["checkout", "-q", "--detach", base], other)
    world.git(["commit", "-q", "--allow-empty", "-m", "다른 곳의 커밋"], other)
    const head = world.git(["rev-parse", "HEAD"], other)
    world.git(["push", "-q", "origin", "HEAD:refs/heads/carry"], other)
    world.git(["update-ref", "refs/pull/8/head", head], world.origin)
    world.git(["push", "-q", "origin", "--delete", "carry"])
    world.git(["push", "-q", "origin", "--delete", "topic"])
    world.pullsOf(base, [8])
    assert.deepEqual(await check(base), { on: true })
    assert.ok(!world.refs("refs/").includes(head), "PR head 는 참조로 남기지 않는다")
  })

  test("강제 push 로 PR 에서 빠진 커밋은 GitHub 가 PR 로 답해도 없다고 본다", async () => {
    const dropped = world.commit()
    world.git(["reset", "-q", "--hard", "origin/main"])
    world.remoteRef("refs/pull/9/head", world.commit())
    world.pullsOf(dropped, [9])
    assert.deepEqual(await check(dropped), { on: false })
  })

  test("원격에서 지워진 옛 추적 브랜치에만 있으면 없다고 보고, 추적 브랜치와 로컬 태그는 그대로 둔다", async () => {
    const sha = world.commit()
    world.git(["update-ref", "refs/remotes/origin/gone", sha])
    world.git(["update-ref", "refs/tags/local-only", sha])
    const before = [world.refs("refs/remotes/"), world.refs("refs/tags/")]
    world.pullsOf(sha, [])
    assert.deepEqual(await check(sha), { on: false })
    assert.deepEqual([world.refs("refs/remotes/"), world.refs("refs/tags/")], before)
  })

  test("원격 브랜치와 PR head 를 받아도 사용자의 FETCH_HEAD 를 바꾸지 않는다", async () => {
    world.git(["fetch", "-q", "origin", "main"])
    const mine = world.git(["rev-parse", "FETCH_HEAD"])
    const other = `${world.tmp}/other`
    world.git(["clone", "-q", world.origin, other], world.tmp)
    world.git(["commit", "-q", "--allow-empty", "-m", "다른 곳의 커밋"], other)
    world.git(["push", "-q", "origin", "HEAD:refs/heads/aaa"], other)
    world.git(["commit", "-q", "--allow-empty", "-m", "PR 의 커밋"], other)
    world.git(["push", "-q", "origin", "HEAD:refs/heads/carry"], other)
    world.git(["update-ref", "refs/pull/8/head", world.git(["rev-parse", "HEAD"], other)], world.origin)
    world.git(["push", "-q", "origin", "--delete", "carry"])
    const sha = world.commit()
    world.pullsOf(sha, [8])
    assert.deepEqual(await check(sha), { on: false })
    assert.equal(world.git(["rev-parse", "FETCH_HEAD"]), mine)
  })

  test("옛 추적 브랜치와 이름이 부딪치는 새 원격 브랜치도 받고, 원격에서 지운 브랜치는 근거에서 뺀다", async () => {
    const sha = world.commit()
    world.git(["push", "-q", "origin", "HEAD:refs/heads/feat"])
    world.git(["update-ref", "refs/remotes/origin/feat", sha])
    assert.deepEqual(await check(sha), { on: true })
    world.git(["push", "-q", "origin", "--delete", "feat"])
    world.git(["update-ref", "refs/remotes/origin/feat", sha])
    const next = world.commit()
    world.git(["push", "-q", "origin", "HEAD~1:refs/heads/feat/x"])
    assert.deepEqual(await check(sha), { on: true })
    world.notPushed(next)
    assert.deepEqual(await check(next), { on: false })
    world.git(["push", "-q", "origin", "--delete", "feat/x"])
    world.pullsOf(sha, [])
    assert.deepEqual(await check(sha), { on: false })
  })

  test("받기, PR 조회, PR head 확인이 실패하면 이유와 함께 모름이다", async () => {
    const failed = { code: 128, stdout: "", stderr: "fatal: unable to access\n", timedOut: false }
    const sha = world.commit()
    world.intercept = (args) => (args.includes("fetch") ? failed : null)
    assert.match(why(await check(sha)), /origin 의 브랜치를 받지 못했다: fatal: unable to access/)
    world.intercept = () => null
    world.github.failNext("repos.rest", { kind: "exit", code: 1, stderr: "gh: Server Error (HTTP 502)\n" })
    assert.match(why(await check(sha)), /커밋이 든 PR 을 조회하지 못했다.*502/)
    world.pullsOf(sha, [7])
    world.intercept = (args) => (args.includes("ls-remote") ? failed : null)
    assert.match(why(await check(sha)), /refs\/pull\/7\/head 를 읽지 못했다/)
    world.intercept = () => null
    assert.match(why(await check(sha)), /원격에 refs\/pull\/7\/head 가 없다/)
  })

  test("PR 하나를 확인하지 못해도 다른 PR 의 head 에 있으면 있다고 본다", async () => {
    const sha = world.commit()
    world.remoteRef("refs/pull/8/head", sha)
    world.pullsOf(sha, [7, 8])
    assert.deepEqual(await check(sha), { on: true })
  })
})

describe("커밋이 지금 head 이력에 있는 PR 찾기", () => {
  async function holding(sha: string): Promise<ReturnType<typeof pullsHolding>> {
    let found: ReturnType<typeof pullsHolding> = { why: "부르지 않았다" }
    await world.run(() => ((found = pullsHolding(world.repo, sha)), 0))
    return found
  }

  // PR 7 의 head 이력에는 있고 PR 8 의 head 이력에는 없는 커밋
  function split(): string {
    const other = world.git(["rev-parse", "HEAD"])
    const sha = world.commit()
    world.remoteRef("refs/pull/7/head", world.commit())
    world.remoteRef("refs/pull/8/head", other)
    return sha
  }

  test("head 이력에 있는 PR 만 낸다", async () => {
    const sha = split()
    world.pullsOf(sha, [7, 8])
    assert.deepEqual(await holding(sha), { numbers: [7] })
  })

  test("PR 하나라도 head 를 확인하지 못하면 다른 PR 을 찾았어도 그 이유를 낸다", async () => {
    const sha = split()
    world.pullsOf(sha, [7, 9])
    assert.deepEqual(await holding(sha), { why: "원격에 refs/pull/9/head 가 없다" })
  })

  test("얕은 클론이면 head 이력에 없다는 답을 믿지 않는다", async () => {
    const sha = split()
    world.pullsOf(sha, [7, 8])
    world.intercept = (args) => (args.includes("--is-shallow-repository") ? { code: 0, stdout: "true\n", stderr: "", timedOut: false } : null)
    assert.deepEqual(await holding(sha), { why: "얕은 클론이라 PR #8 에 그 커밋이 있는지 확인하지 못했다" })
  })
})

describe("워크트리를 지우면 되찾을 수 없는 커밋", () => {
  let path: string
  beforeEach(() => {
    path = join(world.tmp, "temp")
    world.git(["worktree", "add", "-q", "--detach", path, "main"])
  })
  const at = (...args: string[]) => world.git(args, path)
  const head = () => at("rev-parse", "HEAD")
  const commit = (file: string, text = file): string => {
    writeFileSync(join(path, file), text)
    at("add", "-A")
    at("commit", "-q", "-m", file)
    return head()
  }
  // base 에서 갈라진 커밋 하나. 원격 브랜치로 올린다
  const pushed = (name: string, text = name): string => {
    at("checkout", "-q", "--detach", "origin/main")
    const sha = commit(name, text)
    at("push", "-q", "origin", `${sha}:refs/heads/${name.replace(".", "-")}`)
    return sha
  }
  const merge = (...revs: string[]): string => {
    for (const rev of revs) at("merge", "-q", "--no-ff", "-m", "합쳐 본다", rev)
    return head()
  }
  // 부모와 트리를 정해 병합 커밋을 만들어 꺼낸다. 메모리 git 은 충돌한 상태와 --amend 를 다루지 않는다
  const forged = (tree: string, ...parents: string[]): string => {
    const sha = at("commit-tree", at("rev-parse", `${tree}^{tree}`), ...parents.flatMap((parent) => ["-p", parent]), "-m", "손으로 푼 병합")
    at("checkout", "-q", "--detach", sha)
    return sha
  }
  async function look(checkedOut: string | null = null): Promise<LocalCommits> {
    let found: LocalCommits | undefined
    await world.run(() => {
      assert.equal(fetchRemoteHeads(world.repo), null)
      found = localCommits(world.repo, path, checkedOut)
      return 0
    })
    return found!
  }
  const asked = () => world.github.calls.filter((call) => JSON.stringify(call).includes("/pulls?")).length
  // 묻지 않은 커밋은 모두 PR 이 없는 것으로 답한다
  const noPulls = (...shas: string[]) => shas.forEach((sha) => world.pullsOf(sha, []))

  test("꺼낸 커밋이 원격 브랜치에 있으면 남은 커밋이 없고 GitHub 에 묻지 않는다", async () => {
    const found = await look()
    assert.deepEqual([found.left, found.unsure, found.stuck], [[], null, false])
    assert.match(found.last, new RegExp(`^${head()} HEAD@`))
    assert.equal(asked(), 0)
  })

  test("HEAD 를 옮겨 reflog 에만 남은 로컬 커밋도 남은 커밋이다", async () => {
    const lost = commit("a.txt")
    at("checkout", "-q", "--detach", "origin/main")
    noPulls(lost)
    assert.deepEqual((await look()).left, [lost])
  })

  test("머지 뒤 브랜치가 지워진 PR 의 head 를 꺼냈으면 원격에 있는 것이고, 조상은 다시 묻지 않는다", async () => {
    commit("a.txt")
    commit("b.txt")
    const tip = commit("c.txt")
    world.remoteRef("refs/pull/7/head", tip)
    world.pullsOf(tip, [7])
    const found = await look()
    assert.deepEqual([found.left, found.unsure], [[], null])
    assert.equal(asked(), 1)
  })

  test("push 한 적 없는 깨끗한 병합은 GitHub 가 422 를 내도 통과한다", async () => {
    const [one, two] = [pushed("one.txt"), pushed("two.txt")]
    at("checkout", "-q", "--detach", one)
    world.notPushed(merge(two))
    const found = await look()
    assert.deepEqual([found.left, found.unsure], [[], null])
  })

  test("PR 셋을 차례로 충돌 없이 합친 것은 통과한다", async () => {
    const [one, two, three] = [pushed("one.txt"), pushed("two.txt"), pushed("three.txt")]
    at("checkout", "-q", "--detach", "origin/main")
    const shas = [one, two, three].map((sha) => merge(sha))
    noPulls(...shas)
    const found = await look()
    assert.deepEqual([found.left, found.unsure], [[], null])
  })

  test("가운데 병합에서만 충돌을 풀었으면 그 병합과 그 위의 병합이 남은 커밋이다", async () => {
    const [one, two, three] = [pushed("one.txt"), pushed("two.txt"), pushed("three.txt")]
    const clash = pushed("clash.txt")
    at("checkout", "-q", "--detach", "origin/main")
    const first = merge(one)
    noPulls(first)
    // two 와 다시 합치면 clash 의 파일이 없다. 손으로 더한 내용이다
    const middle = forged(clash, first, two)
    const last = merge(three)
    noPulls(middle, last)
    assert.deepEqual((await look()).left, [last, middle])
  })

  test("한쪽 파일이 서로 다르게 바뀌어 충돌하는 병합은 남은 커밋이다", async () => {
    const base = commit("v.txt", "처음\n")
    at("push", "-q", "origin", `${base}:refs/heads/main`)
    world.git(["fetch", "-q", "origin", "main"])
    const [ours, theirs] = ["우리\n", "저쪽\n"].map((text, i) => {
      at("checkout", "-q", "--detach", base)
      const sha = commit("v.txt", text)
      at("push", "-q", "origin", `${sha}:refs/heads/side-${i}`)
      return sha
    })
    const solved = forged(ours, ours, theirs)
    noPulls(solved)
    assert.deepEqual((await look()).left, [solved])
  })

  test("부모가 셋인 병합은 남은 커밋이다", async () => {
    const [one, two, three] = [pushed("one.txt"), pushed("two.txt"), pushed("three.txt")]
    const octopus = forged(one, one, two, three)
    noPulls(octopus)
    assert.deepEqual((await look()).left, [octopus])
  })

  describe("명령으로 꺼낸 커밋이 강제 push 로 사라졌을 때", () => {
    let gone: string
    beforeEach(() => {
      commit("base.txt")
      gone = commit("gone.txt")
      noPulls(gone, at("rev-parse", "HEAD~1"))
    })

    test("만들 때 원격에 있었으면 그 커밋과 조상은 남은 커밋이 아니고, 아니었으면 남은 커밋이다", async () => {
      assert.deepEqual((await look(gone)).left, [])
      assert.equal((await look(null)).left.length, 2)
    })

    test("그 위에 커밋을 더했으면 남은 커밋이다", async () => {
      const mine = commit("mine.txt")
      noPulls(mine)
      assert.deepEqual((await look(gone)).left, [mine])
    })

    test("그 위에 깨끗한 병합을 더했어도 남은 커밋이다", async () => {
      const other = pushed("other.txt")
      at("checkout", "-q", "--detach", gone)
      const mine = merge(other)
      noPulls(mine)
      assert.deepEqual((await look(gone)).left, [mine])
    })

    test("처음 꺼낸 커밋이 PR 에 있으면 그 위의 깨끗한 병합은 통과한다", async () => {
      const other = pushed("other.txt")
      at("checkout", "-q", "--detach", gone)
      noPulls(merge(other))
      world.remoteRef("refs/pull/7/head", gone)
      world.pullsOf(gone, [7])
      assert.deepEqual((await look(gone)).left, [])
    })
  })

  test("원격에서 지워진 커밋이 옛 추적 브랜치에만 있으면 남은 커밋이고, 추적 브랜치와 로컬 태그는 그대로다", async () => {
    const sha = commit("a.txt")
    noPulls(sha)
    world.git(["update-ref", "refs/remotes/origin/gone", sha])
    world.git(["update-ref", "refs/tags/local-only", sha])
    const before = [world.refs("refs/remotes/"), world.refs("refs/tags/"), world.refs("refs/heads/")]
    assert.deepEqual((await look()).left, [sha])
    assert.deepEqual([world.refs("refs/remotes/"), world.refs("refs/tags/"), world.refs("refs/heads/")], before)
  })

  test("reflog 가 비었거나 HEAD 까지 이어지지 않으면 기다려도 풀리지 않는 모름이고, 읽지 못한 것은 보통의 모름이다", async () => {
    const reflog = (code: number, stdout: string) => (args: string[]) => (args.includes("reflog") ? { code, stdout, stderr: "fatal: 읽지 못했다\n", timedOut: false } : null)
    world.intercept = reflog(0, "")
    const empty = await look()
    assert.deepEqual([empty.left, empty.stuck, empty.last], [[], true, ""])
    assert.match(empty.unsure!, /reflog/)
    world.intercept = reflog(0, `${"1".repeat(40)} HEAD@{1}\n`)
    assert.equal((await look()).unsure !== null, true)
    world.intercept = reflog(128, "")
    const failed = await look()
    assert.equal(failed.stuck, false)
    assert.match(failed.unsure!, /읽지 못했다/)
  })

  test("reflog 가 비었어도 지금 HEAD 가 원격에 없으면 남은 커밋으로 적는다", async () => {
    const sha = commit("a.txt")
    noPulls(sha)
    world.intercept = (args) => (args.includes("reflog") ? { code: 0, stdout: "", stderr: "", timedOut: false } : null)
    assert.deepEqual((await look()).left, [sha])
  })

  test("merge-tree --write-tree 를 모르는 git 이면 모름이다", async () => {
    const [one, two] = [pushed("one.txt"), pushed("two.txt")]
    at("checkout", "-q", "--detach", one)
    noPulls(merge(two))
    world.intercept = (args) => (args.includes("merge-tree") ? { code: 129, stdout: "", stderr: "usage: git merge-tree <base-tree> <branch1> <branch2>\n", timedOut: false } : null)
    const found = await look()
    assert.deepEqual([found.left, found.stuck], [[], false])
    assert.match(found.unsure!, /다시 합쳐 보지 못했다/)
  })

  test("PR 을 조회하지 못한 커밋은 남은 커밋으로 단정하지 않고, 확인된 다른 남은 커밋은 함께 낸다", async () => {
    const lost = commit("a.txt")
    at("checkout", "-q", "--detach", "origin/main")
    const mine = commit("b.txt")
    noPulls(lost)
    world.github.failNext("repos.rest", { kind: "exit", code: 1, stderr: "gh: Server Error (HTTP 502)\n" })
    const found = await look()
    assert.deepEqual(found.left, [lost])
    assert.match(found.unsure!, /502/)
    assert.ok(!found.left.includes(mine))
  })

  test("PR 조회가 계속 실패하면 정한 수까지만 묻고 나머지도 확인하지 못한 커밋으로 낸다", async () => {
    const shas = Array.from({ length: MISS_MAX + 3 }, (_, i) => commit(`${i}.txt`))
    for (let i = 0; i < shas.length; i++) world.github.failNext("repos.rest", { kind: "exit", code: 1, stderr: "gh: Server Error (HTTP 502)\n" })
    const found = await look()
    assert.deepEqual([found.left, found.rest], [[], [...shas].reverse()])
    assert.match(found.unsure!, /502/)
    assert.equal(asked(), MISS_MAX)
  })

  test("남은 커밋이 많으면 정한 수까지만 묻고 더 있다고 적는다", async () => {
    const shas = Array.from({ length: LEFT_MAX + 3 }, (_, i) => commit(`${i}.txt`))
    noPulls(...shas)
    const found = await look()
    assert.deepEqual([found.left, found.rest], [shas.slice(-LEFT_MAX).reverse(), shas.slice(0, -LEFT_MAX).reverse()])
    assert.equal(asked(), LEFT_MAX)
  })
})
