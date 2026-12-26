// lib/cleanup/temp-commits.ts 의 원격 확인. 설계: docs/features/orch/orphan-cleanup/design.md 의 「원격에 없는 커밋」 1번과 2번.
// 받기의 옵션이 실제 git 에서 refs/remotes/ 와 태그를 바꾸지 않는 것은 modules/testkit/tests/git-memory-contract.json 의 기록이 함께 지킨다.

import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { afterEach, beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { TempWorld } from "../../../tests/helpers/temp-worktree-world.ts"
import { commitOnRemote, fetchRemoteHeads, type RemoteCheck } from "./temp-commits.ts"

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
