// worktree/temp-worktree.ts(orch worktree temp-add)의 main 을 같은 프로세스에서 부른다. git, GitHub, orca 는 tests/helpers/temp-worktree-world.ts 의 가짜다.
// 스펙: docs/features/orch/orphan-cleanup/spec.md 의 REQ9.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { TempWorld } from "../../tests/helpers/temp-worktree-world.ts"
import { readTempRecord, tempRecordAt } from "../lib/cleanup/temp-records.ts"
import type { TempRecord } from "../lib/cleanup/temp-worktrees.schema.ts"
import { stateFile } from "../lib/state-layout.ts"
import { main } from "./temp-worktree.ts"

const FAILED = { code: 128, stdout: "", stderr: "fatal: 하지 못한다\n", timedOut: false }
let world: TempWorld

beforeEach(() => {
  world = new TempWorld()
  world.github.state.prs["7"] = { state: "OPEN" }
})
afterEach(() => rmSync(world.tmp, { recursive: true, force: true }))

const pathOf = (name: string) => join(world.repo, "worktrees", "repo", `temp-${name}`)

const asked = (name: string, more: Record<string, string> = {}) =>
  Object.entries({ name, sha: "main", for: "7", reason: "합쳐 보기", repo: world.repo, ...more }).flatMap(([key, value]) => [`--${key}`, value])

const add = (name: string, more: Record<string, string> = {}, cwd?: string): Promise<InProcessResult> => world.run(() => main(asked(name, more)), cwd)

async function look<T>(read: () => T): Promise<T> {
  let found: T | undefined
  await world.run(() => {
    found = read()
    return 0
  })
  return found as T
}

const recordOf = (name: string) => look(() => readTempRecord(world.repo, name))

// 워크트리, git 등록(표식은 등록과 함께 있다), 기록이 하나도 없는지
async function nothingLeft(name: string): Promise<void> {
  assert.ok(!existsSync(pathOf(name)), "폴더가 남았다")
  assert.ok(!world.git(["worktree", "list", "--porcelain"]).includes(pathOf(name)), "git 등록이 남았다")
  const registered = join(world.repo, ".git", "worktrees")
  assert.deepEqual(existsSync(registered) ? readdirSync(registered) : [], [])
  assert.equal(await recordOf(name), "none")
}

describe("orch worktree temp-add 로 만들기", () => {
  test("지정한 커밋에 detached 워크트리를 만들고 기록과 표식을 남긴다", async () => {
    const first = world.git(["rev-parse", "HEAD"])
    world.commit()
    const r = await add("pr7", { sha: first, run: "run_1", reason: "PR 7 과\n합쳐 보기" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^TEMP-WORKTREE ${pathOf("pr7")} ${first}$`, "m"))
    assert.match(r.stdout, /끝나는 조건은 PR #7 이다\. 그 전에 다 썼으면 git worktree remove /)
    assert.match(world.git(["worktree", "list", "--porcelain"]), new RegExp(`worktree ${pathOf("pr7")}\nHEAD ${first}\ndetached`))
    const record = (await recordOf("pr7")) as TempRecord
    const { at, marker, ...rest } = record
    assert.deepEqual(rest, { name: "pr7", path: pathOf("pr7"), sha: first, on_remote: true, session: "sess-test", run: "run_1", reason: "PR 7 과 합쳐 보기", until: { pr: 7 } })
    assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60_000)
    assert.ok(marker)
    assert.deepEqual(await look(() => tempRecordAt(world.repo, pathOf("pr7"))), record)
  })

  test("살아 있는 dispatch 를 끝나는 조건으로 받고, Run 이 없으면 비워 둔다", async () => {
    world.workers.ctx_1 = { dispatchId: "ctx_1", runId: "run_9", dispatchStatus: "dispatched", workerState: "working" }
    const r = await add("d", { for: "ctx_1" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const record = (await recordOf("d")) as TempRecord
    assert.deepEqual([record.until, record.run], [{ dispatch: "ctx_1" }, null])
  })

  test("워크트리 안에서 불러도 주 checkout 아래에 만들고, temp- 로 시작하는 이름에 접두사를 다시 붙이지 않는다", async () => {
    const other = join(world.tmp, "other")
    world.git(["worktree", "add", "-q", "--detach", other, "HEAD"])
    const r = await add("temp-w", { repo: other }, other)
    assert.equal(r.code, 0, r.stdout + r.stderr)
    assert.ok(existsSync(pathOf("w")))
    assert.equal(((await recordOf("w")) as TempRecord).path, pathOf("w"))
  })

  test("원격에 없는 커밋과 확인하지 못한 커밋은 만들되 원격에 없던 것으로 적는다", async () => {
    world.notPushed(world.commit())
    const local = await add("local")
    assert.equal(local.code, 0, local.stderr)
    assert.doesNotMatch(local.stdout, /확인하지 못해/)
    assert.equal(((await recordOf("local")) as TempRecord).on_remote, false)
    world.intercept = (args) => (args.includes("fetch") ? FAILED : null)
    const unread = await add("unread", { sha: "main" })
    assert.equal(unread.code, 0, unread.stderr)
    assert.match(unread.stdout, /원격에 있는지 확인하지 못해 없던 것으로 적었다: origin 의 브랜치를 받지 못했다/)
    assert.equal(((await recordOf("unread")) as TempRecord).on_remote, false)
  })
})

describe("orch worktree temp-add 가 만들지 않는 경우", () => {
  async function refused(name: string, until: string, reason: RegExp): Promise<void> {
    const r = await add(name, { for: until })
    assert.equal(r.code, 1, r.stdout)
    assert.match(r.stdout, reason)
    assert.match(r.stdout, /^TEMP-WORKTREE-REFUSED .*\. 다음: \S/m)
    await nothingLeft(name)
  }

  test("끝난 PR 과 조회하지 못한 PR", async () => {
    world.github.state.prs["8"] = { state: "MERGED" }
    world.github.state.prs["9"] = { state: "CLOSED" }
    await refused("a", "8", /PR #8 이 이미 끝났다\(MERGED\)/)
    await refused("a", "9", /PR #9 이 이미 끝났다\(CLOSED\)/)
    await refused("a", "10", /PR #10 의 상태를 조회하지 못했다/)
  })

  test("끝났거나 실패했거나 끊긴 dispatch 와 조회하지 못한 dispatch", async () => {
    const row = (dispatchId: string, dispatchStatus: string, workerState: string, detail?: string) => {
      world.workers[dispatchId] = { dispatchId, runId: "run_9", dispatchStatus, workerState, projection: { stage: { detail } } }
    }
    row("ctx_done", "completed", "succeeded")
    row("ctx_ready", "completed", "ready")
    row("ctx_failed", "failed", "failed", "worker_failed")
    row("ctx_canceled", "canceled", "stopped")
    row("ctx_lost", "dispatched", "abandoned")
    await refused("a", "ctx_done", /ctx_done 가 이미 끝났다\(completed\)/)
    await refused("a", "ctx_ready", /ctx_ready 가 이미 끝났다\(completed\)/)
    await refused("a", "ctx_failed", /ctx_failed 가 (?:실패했거나 멈췄다|끊겼거나)/)
    await refused("a", "ctx_canceled", /ctx_canceled 가 실패했거나 멈췄다\(canceled\)/)
    await refused("a", "ctx_lost", /ctx_lost 가 끊겼거나 끊긴 것인지 알 수 없다/)
    await refused("a", "ctx_none", /ctx_none 의 상태를 조회하지 못했다/)
  })

  test("빠진 옵션과 잘못된 값은 사용법 오류 2 이고, 없는 커밋은 1 이다", async () => {
    for (const key of ["name", "sha", "for", "reason"]) {
      const r = await add("a", { [key]: "" })
      assert.equal(r.code, 2, key)
      assert.match(r.stderr, /다음: orch worktree temp-add --help/)
    }
    for (const bad of [{ name: "../x" }, { for: "0" }, { for: "#7" }, { for: "-1" }]) assert.equal((await add("a", bad)).code, 2, JSON.stringify(bad))
    assert.equal((await add("a", { sha: "deadbeef" })).code, 1)
    await nothingLeft("a")
  })

  test("워크트리마다 다른 이름과 식은 거절하고 해시를 달라고 한다", async () => {
    const other = join(world.tmp, "other")
    world.git(["worktree", "add", "-q", "--detach", other, "HEAD"])
    world.git(["update-ref", "refs/bisect/bad", "HEAD"])
    world.git(["update-ref", "refs/stash", "HEAD"])
    world.git(["update-ref", "refs/heads/HEAD", "HEAD"])
    world.git(["fetch", "-q", "origin", "main"])
    for (const sha of [
      "HEAD",
      "head",
      "FETCH_HEAD",
      "fetch_head",
      "bisect/bad",
      "refs/bisect/bad",
      "stash",
      "@",
      "@{1}",
      "HEAD~1",
      "main~1",
      "main^",
      "main-worktree/HEAD",
      world.git(["rev-parse", "HEAD"]).slice(0, 8),
    ]) {
      const r = await add("a", { sha }, other)
      assert.equal(r.code, 1, sha)
      assert.match(r.stderr, /git rev-parse 로 얻은 해시로 준다/, sha)
    }
    assert.equal(await recordOf("a"), "none")
    assert.ok(!existsSync(pathOf("a")))
  })

  test("브랜치, 원격 추적 브랜치, 태그의 이름과 해시를 받는다", async () => {
    const first = world.git(["rev-parse", "HEAD"])
    world.git(["update-ref", "refs/tags/v1", first])
    world.git(["update-ref", "refs/heads/HEAD", first])
    world.git(["update-ref", "refs/tags/20261226", first])
    world.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
    for (const branch of ["main-old/x", "build-v1-3-g0123abc", "work_head"]) world.git(["branch", branch, first])
    const last = world.commit()
    world.git(["update-ref", `refs/tags/${first}`, last])
    const names: [string, string][] = [
      [first, first],
      ["main", last],
      ["refs/heads/main", last],
      ["heads/main", last],
      ["origin/main", first],
      ["v1", first],
      ["tags/v1", first],
      ["refs/heads/HEAD", first],
      ["build-v1-3-g0123abc", first],
      ["20261226", first],
      ["origin", first],
      [last, last],
    ]
    for (const [i, [sha, want]] of names.entries()) {
      const r = await add(`n${i}`, { sha })
      assert.equal(r.code, 0, `${sha}: ${r.stderr}`)
      assert.equal(((await recordOf(`n${i}`)) as TempRecord).sha, want, sha)
    }
    assert.equal((await add("folder", { sha: "main-old" })).code, 1, "브랜치 폴더 이름은 브랜치가 아니다")
    const head = await add("w", { sha: "work_head" })
    assert.equal(head.code, 1)
    assert.match(head.stderr, /브랜치면 refs\/heads\/work_head 로 준다/)
    assert.equal((await add("w", { sha: "refs/heads/work_head" })).code, 0)
  })

  test("겹친 이름은 거절하고 전체 이름을 받는다", async () => {
    const first = world.git(["rev-parse", "HEAD"])
    const digest = "0a".repeat(32)
    for (const ref of ["refs/tags/v1", "refs/stash", "refs/remotes/upstream/HEAD", `refs/tags/${digest}`]) world.git(["update-ref", ref, first])
    const last = world.commit()
    for (const [name, other] of [
      ["v1", "refs/tags/v1"],
      ["stash", "refs/stash"],
      [digest, `refs/tags/${digest}`],
      ["upstream", "refs/remotes/upstream/HEAD"],
    ]) {
      world.git(["branch", name, last])
      const both = await add("a", { sha: name })
      assert.equal(both.code, 1, name)
      assert.ok(both.stderr.includes(`${name} 라는 이름이 겹친다(refs/heads/${name}, ${other})`), both.stderr)
      assert.equal((await add(name, { sha: `refs/heads/${name}` })).code, 0, name)
      assert.equal(((await recordOf(name)) as TempRecord).sha, last, name)
    }
    assert.equal(await recordOf("a"), "none")
    assert.ok(!existsSync(pathOf("a")))
    assert.equal((await add("t", { sha: "refs/tags/v1" })).code, 0)
    assert.equal(((await recordOf("t")) as TempRecord).sha, first)
  })

  test("원격 추적 브랜치가 원격의 지금 끝과 다르면 두 해시를 보이고 만들지 않는다", async () => {
    const old = world.git(["rev-parse", "HEAD"])
    const other = join(world.tmp, "other")
    world.git(["push", "-q", "origin", "main:refs/heads/feat"])
    world.git(["fetch", "-q", "origin"])
    world.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"])
    world.git(["clone", "-q", world.origin, other], world.tmp)
    world.git(["commit", "-q", "--allow-empty", "-m", "다른 곳의 커밋"], other)
    const now = world.git(["rev-parse", "HEAD"], other)
    for (const branch of ["feat", "main"]) world.git(["push", "-q", "origin", `HEAD:refs/heads/${branch}`], other)
    for (const sha of ["origin/feat", "refs/remotes/origin/feat", "origin"]) {
      const r = await add("a", { sha })
      assert.equal(r.code, 1, sha)
      assert.ok(r.stderr.includes(old) && r.stderr.includes(now), r.stderr)
      assert.match(r.stderr, /원하는 커밋의 40자리 해시를 --sha 로 준다/)
      await nothingLeft("a")
    }
    assert.equal(world.git(["rev-parse", "origin/feat"]), old, "추적 브랜치는 옮기지 않는다")
    for (const sha of [old, now]) {
      assert.equal((await add(sha.slice(0, 6), { sha })).code, 0)
      assert.equal(((await recordOf(sha.slice(0, 6))) as TempRecord).sha, sha)
    }
  })

  test("원격 추적 브랜치를 원격과 비교하지 못하면 까닭을 알리고 만들지 않는다", async () => {
    const old = world.git(["rev-parse", "HEAD"])
    for (const ref of ["refs/remotes/origin/gone", "refs/remotes/upstream/main", "refs/tags/v1"]) world.git(["update-ref", ref, old])
    const refused = async (sha: string, why: RegExp) => {
      const r = await add("a", { sha })
      assert.equal(r.code, 1, sha)
      assert.match(r.stderr, why)
      assert.ok(r.stderr.includes(old), r.stderr)
      await nothingLeft("a")
    }
    await refused("origin/gone", /지금 origin 에 gone 브랜치가 없다/)
    await refused("upstream/main", /origin 의 브랜치만 받아/)
    world.intercept = (args) => (args.includes("fetch") ? FAILED : null)
    await refused("origin/main", /원격의 지금 끝과 비교하지 못했다.*origin 의 브랜치를 받지 못했다/)
    for (const [i, sha] of ["main", "v1", old].entries()) assert.equal((await add(`n${i}`, { sha })).code, 0, sha)
  })

  test("remote.origin.fetch 가 기본값 하나가 아니면 원격 추적 브랜치를 비교하지 않고 거절한다", async () => {
    const old = world.git(["rev-parse", "HEAD"])
    const now = world.commit()
    // 원격의 x 는 이름만 같은 다른 브랜치이고 끝이 옛 커밋과 같다. y 는 끝이 다르다
    for (const [sha, branch] of [
      [old, "x"],
      [now, "team/x"],
      [now, "y"],
    ])
      world.git(["push", "-q", "origin", `${sha}:refs/heads/${branch}`])
    for (const name of ["x", "y", "main", "pr/7"]) world.git(["update-ref", `refs/remotes/origin/${name}`, old])
    const standard = "refs/heads/*:refs/remotes/origin/*"
    const refused = async (sha: string, what: string) => {
      const r = await add("a", { sha })
      assert.equal(r.code, 1, what)
      assert.match(r.stderr, /원격의 지금 끝과 비교하지 못했다.*remote\.origin\.fetch.*40자리 해시를 --sha 로 준다/, what)
      assert.ok(r.stderr.includes(old) && !r.stderr.includes(now), `${what}: ${r.stderr}`)
      await nothingLeft("a")
    }
    const set = (value: string) => world.git(["config", "remote.origin.fetch", value])
    set("+refs/heads/team/*:refs/remotes/origin/*")
    await refused("origin/x", "이름만 같은 브랜치의 끝이 옛 커밋과 같다")
    await refused("origin/y", "이름만 같은 브랜치의 끝이 다르다")
    const pulls = "+refs/pull/*/head:refs/remotes/origin/pr/*"
    for (const value of [`+${standard}\n${pulls}`, `${pulls}\n+${standard}`, `\n+${standard}`, `+${standard}\n`]) {
      set(value)
      await refused("origin/pr/7", `PR 을 함께 받거나 빈 값이 섞였다: ${JSON.stringify(value)}`)
      await refused("origin/main", `값이 여럿이다: ${JSON.stringify(value)}`)
    }
    set("+refs/heads/main:refs/remotes/origin/main")
    await refused("origin/main", "한 브랜치만 받는다")
    world.git(["config", "--unset", "remote.origin.fetch"])
    await refused("origin/main", "값이 없다")
    assert.equal((await add("hash", { sha: old })).code, 0)
    for (const [i, value] of [standard, `+${standard}`].entries()) {
      set(value)
      assert.equal((await add(`n${i}`, { sha: "origin/main" })).code, 0, value)
    }
  })

  test("커밋을 찾지 못하면 PR head 를 받는 방법을 알려 준다", async () => {
    world.workers.ctx_1 = { dispatchId: "ctx_1", runId: "run_9", dispatchStatus: "dispatched", workerState: "working" }
    for (const [until, ref] of [
      ["7", "refs/pull/7/head"],
      ["ctx_1", "refs/pull/<PR 번호>/head"],
    ]) {
      const r = await add("a", { sha: "d".repeat(40), for: until })
      assert.equal(r.code, 1)
      assert.ok(r.stderr.includes(`커밋을 찾지 못했다: ${"d".repeat(40)}. PR 의 커밋이면 먼저 git fetch origin ${ref} 로 받는다`), r.stderr)
    }
    await nothingLeft("a")
  })

  test("이미 있는 폴더, 남은 git 등록, 다른 자리로 옮긴 워크트리의 기록을 덮어쓰지 않는다", async () => {
    const taken = async (why: RegExp) => {
      const r = await add("a")
      assert.equal(r.code, 1, r.stdout)
      assert.match(r.stdout, new RegExp(`^TEMP-WORKTREE-EXISTS ${pathOf("a")}$`, "m"))
      assert.match(r.stderr, why)
      assert.match(r.stderr, /다음: /)
    }
    mkdirSync(pathOf("a"), { recursive: true })
    writeFileSync(join(pathOf("a"), "mine.txt"), "x")
    await taken(/워크트리가 아닌 것이 이미 있다/)
    assert.deepEqual(readdirSync(pathOf("a")), ["mine.txt"])
    rmSync(pathOf("a"), { recursive: true })
    assert.equal((await add("a")).code, 0)
    const record = await recordOf("a")
    await taken(/같은 이름의 워크트리가 이미 있다.*\n?.*git worktree remove /)
    renameSync(pathOf("a"), join(world.tmp, "aside"))
    await taken(/등록이 남아 있다/)
    assert.deepEqual(await recordOf("a"), record)
  })

  test("워크트리가 아닌 폴더, 파일, 링크에는 git worktree remove 를 권하지 않는다", async () => {
    const other = join(world.tmp, "other")
    world.git(["worktree", "add", "-q", "--detach", other, "HEAD"])
    const path = pathOf("a")
    mkdirSync(dirname(path), { recursive: true })
    const put: [string, () => void][] = [
      ["폴더", () => mkdirSync(path)],
      ["파일", () => writeFileSync(path, "x")],
      ["다른 워크트리를 가리키는 링크", () => symlinkSync(other, path)],
      ["끊긴 링크", () => symlinkSync(join(world.tmp, "none"), path)],
    ]
    for (const [what, make] of put) {
      make()
      const r = await add("a")
      assert.equal(r.code, 1, what)
      assert.match(r.stdout, new RegExp(`^TEMP-WORKTREE-EXISTS ${path}$`, "m"))
      assert.doesNotMatch(r.stdout + r.stderr, /git worktree remove/, what)
      assert.match(r.stderr, /내용을 보고 직접 치우거나 다른 이름을 준다/, what)
      rmSync(path, { recursive: true })
    }
    // 등록만 남고 폴더는 다른 것으로 바뀌었다
    assert.equal((await add("a")).code, 0)
    renameSync(path, join(world.tmp, "aside"))
    mkdirSync(path)
    assert.doesNotMatch((await add("a")).stderr, /git worktree remove/)
  })

  test("폴더와 git 등록이 모두 없으면 옛 기록을 덮어쓴다", async () => {
    assert.equal((await add("a")).code, 0)
    const old = (await recordOf("a")) as TempRecord
    world.git(["worktree", "remove", "--force", pathOf("a")])
    assert.deepEqual(await recordOf("a"), old)
    const r = await add("a", { reason: "다시" })
    assert.equal(r.code, 0, r.stdout + r.stderr)
    const record = (await recordOf("a")) as TempRecord
    assert.equal(record.reason, "다시")
    assert.notEqual(record.marker, old.marker)
  })
})

describe("orch worktree temp-add 의 되돌리기", () => {
  // 기록 폴더 자리에 파일을 두어 기록 쓰기를 실패시킨다
  function blockRecords(): void {
    stateFile(world.repo, "temp-worktrees").write((folder) => {
      mkdirSync(dirname(folder), { recursive: true })
      writeFileSync(folder, "")
    })
  }

  test("기록을 쓰지 못하면 만든 워크트리를 되돌린다", async () => {
    blockRecords()
    const r = await add("a")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /만든 것을 모두 되돌렸다/)
    assert.doesNotMatch(r.stdout, /TEMP-WORKTREE/)
    assert.ok(!existsSync(pathOf("a")))
    assert.ok(!world.git(["worktree", "list", "--porcelain"]).includes(pathOf("a")))
    assert.deepEqual(readdirSync(join(world.repo, ".git", "worktrees")), [])
  })

  test("git 이 워크트리를 만들지 못하면 먼저 만든 폴더도 남기지 않는다", async () => {
    world.intercept = (args) => (args.includes("add") ? FAILED : null)
    const r = await add("a")
    assert.equal(r.code, 1)
    assert.match(r.stderr, /워크트리를 만들지 못했다\(종료 코드 128\): fatal: 하지 못한다/)
    await nothingLeft("a")
  })

  test("git 이 등록까지 하고 실패로 끝나도(post-checkout 훅) 되돌린다", async () => {
    world.intercept = (args) => {
      if (!args.includes("add")) return null
      world.memory.run(args, { cwd: world.repo })
      return FAILED
    }
    assert.equal((await add("a")).code, 1)
    await nothingLeft("a")
  })

  test("되돌리기도 실패하면 무엇이 남았는지 알린다", async () => {
    blockRecords()
    world.intercept = (args) => (args.includes("remove") ? FAILED : null)
    const r = await add("a")
    assert.equal(r.code, 1)
    assert.match(r.stdout, new RegExp(`^TEMP-WORKTREE-LEFT ${pathOf("a")}: 폴더\\(.*git 등록과 표식.*다음: `, "m"))
    assert.match(r.stderr, /만든 것을 다 되돌리지 못했다/)
    assert.ok(existsSync(pathOf("a")))
  })
})

test("진입점은 temp-add 를 이 스크립트로 보낸다", async () => {
  const r = await throughEntry((start) => orch(["worktree", "temp-add", ...asked("a")], start), world.tmp)
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.started[0].script, "worktree/temp-worktree.ts")
  assert.deepEqual(r.started[0].args.slice(0, asked("a").length), asked("a"))
})
