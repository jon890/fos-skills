// 남김 표시(orch cleanup keep)가 정리의 삭제보다 앞서는지 본다. 실제 Orca 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { dirname, join } from "node:path"
import { beforeEach, describe, type TestContext } from "node:test"
import { fileURLToPath } from "node:url"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, callIn, calls, exists, fx, gone, has, inWorld, lacks, REMOVE, runSweep, save, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { KEEP_FILE, lockNow, readKeep, recordKeep, replaceKeep } from "../lib/cleanup/keep-records.ts"
import { lockText } from "../lib/cleanup/keep-until.ts"
import { tryTake } from "../lib/owner-lock.ts"
import { orphanGit, type OrphanGit } from "../../tests/fixtures/orphan-git.ts"
import { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { callMain } from "../../tests/fixtures/in-process.ts"
import { withGitHub } from "../lib/github/port.ts"
import { readRemoteKeep } from "../lib/cleanup/remote-keep.ts"

const KEEP = fileURLToPath(new URL("./keep-worktree.ts", import.meta.url))
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
})

const keep = (...args: string[]) => callIn(KEEP, ["--repo", fx.repo, ...args])

// 먼 날의 조건
const LATER = ["--until", "2999-01-02 03:04"]

describe("닫힌 PR 의 원격 브랜치 남김 표시 명령", () => {
  function githubPr(body: string): MemoryGitHub {
    const closed = { state: "CLOSED", title: "원래 제목", body, headRefName: "feat-kept", headRefOid: "a".repeat(40), isCrossRepository: false, url: "https://github.example/o/r/pull/7" }
    return new MemoryGitHub({ prs: { "7": closed, "11": { state: "OPEN" }, "12": { state: "MERGED" } } })
  }

  function runKeep(port: MemoryGitHub, ...args: string[]) {
    return inWorld(() => withGitHub(port, () => callMain(KEEP, ["--repo", fx.repo, ...args], { env: fx.env, cwd: fx.repo })))
  }

  function bodyOf(port: MemoryGitHub): string {
    const result = port.pulls.viewJson(7, "body")
    assert.ok(result.ok)
    return String(result.value.body)
  }

  test("다른 저장소를 적은 머지 조건은 PR 남김 표시와 워크트리 남김 표시에서 먼저 거절한다", async () => {
    const port = githubPr("원래 본문")
    const path = worktree("keep-local")
    for (const [args, condition] of [
      [["--pr", "7"], "#11 merge, git.example.com/example/tools#12 머지"],
      [[path], "PR https://git.example.com/example/tools/pull/12 머지"],
    ] as const) {
      const result = await runKeep(port, ...args, "--reason", "나중에 확인", "--until", condition)
      assert.equal(result.status, 2)
      assert.match(result.stderr, /표시를 건 저장소의 PR 만 기다릴 수 있다/)
    }
    assert.deepEqual(port.calls, [])
    assert.equal(world.locks.size, 0)
  })

  test("여러 PR 이 머지될 때까지 표시하고, 표시만 풀어 원래 본문과 제목을 되돌린다", async () => {
    const original = "원래 본문\n\n"
    const port = githubPr(original)
    const marked = await runKeep(port, "--pr", "7", "--reason", "후속 작업 --> 확인", "--until", "PR #11 머지, #12 merge")
    assert.equal(marked.status, 0, marked.stderr)
    const body = bodyOf(port)
    assert.ok(body.startsWith(original))
    assert.equal(body.match(/orch-keep-branch/g)?.length, 1)
    assert.deepEqual(readRemoteKeep(body)?.mark, { reason: "후속 작업 --> 확인", until: { prs: [11, 12] } })
    const edit = port.calls.find((call) => call.method === "pulls.edit")
    assert.ok(edit)
    assert.deepEqual(edit.args[2], { body })
    assert.equal((await runKeep(port, "--pr", "7", "--reason", "직접 확인", "--forever")).status, 0)
    assert.deepEqual(readRemoteKeep(bodyOf(port))?.mark, { reason: "직접 확인", until: { forever: true } })
    assert.equal((await runKeep(port, "--release-pr", "7")).status, 0)
    assert.equal(bodyOf(port), original)
    const after = port.pulls.viewJson(7, "title")
    assert.equal(after.ok && after.value.title, "원래 제목")
  })

  test("확인 사이 다른 곳에서 PR 본문을 수정했으면 그 본문을 덮지 않는다", async (t) => {
    const port = githubPr("처음 본 본문")
    const read = port.pulls.viewJson.bind(port.pulls)
    let seen = 0
    t.mock.method(port.pulls, "viewJson", (...args: Parameters<typeof read>) => {
      const got = read(...args)
      if (got.ok && args[0] === 7 && ++seen === 2) return { ...got, value: { ...got.value, body: "다른 곳에서 덧붙인 본문" } }
      return got
    })
    const marked = await runKeep(port, "--pr", "7", "--reason", "다시 볼 것", "--forever")
    assert.equal(marked.status, 1, marked.stderr)
    has(marked.stderr, "확인하는 사이 PR 이 바뀌었다")
    assert.ok(!port.calls.some((call) => call.method === "pulls.edit"))
  })
})

const recordFile = (path: string) => join(readFileSync(join(path, ".git"), "utf8").trim().replace("gitdir: ", ""), KEEP_FILE)

function merged(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  return path
}

describe("남김 표시", () => {
  test("표시하면 목록에 이유가 보이고 풀면 사라진다", async () => {
    const path = worktree("held")
    const marked = await keep(path, "--reason", "측정 결과가 들어 있다", ...LATER)
    assert.equal(marked.status, 0, marked.stderr)
    has((await keep()).stdout, `${realpathSync(path)}  측정 결과가 들어 있다 (풀리는 조건: 2999-01-02 03:04)`)
    assert.equal((await keep("--release", path)).status, 0)
    has((await keep()).stdout, "남김 표시한 워크트리가 없다")
  })

  test("조건을 주면 관리 기록을 남기고 목록에 이유와 조건을 나눠 보인다", async () => {
    const [byPr, byTime] = [worktree("by-pr"), worktree("by-time")]
    fx.prViews["12"] = { state: "OPEN" }
    save()
    assert.equal((await keep(byPr, "--reason", "다시 볼 것", "--until", "#12 merge")).status, 0)
    assert.equal((await keep(byTime, "--reason", "다시 볼 것", "--until", "2999-01-02 03:04")).status, 0)
    assert.equal(world.locks.get(realpathSync(byPr)), "다시 볼 것 [orch-until: PR #12 머지]")
    const listed = (await keep()).stdout
    has(listed, `${realpathSync(byPr)}  다시 볼 것 (풀리는 조건: PR #12 머지)`)
    has(listed, `${realpathSync(byTime)}  다시 볼 것 (풀리는 조건: 2999-01-02 03:04)`)
    const { ino, mtime_ns, ...record } = JSON.parse(readFileSync(recordFile(byPr), "utf8"))
    assert.deepEqual(record, { path: realpathSync(byPr), reason: "다시 볼 것", until: { pr: 12, host: "github.example", slug: "owner/repo" } })
    const { ino: seen, mtimeNs } = statSync(join(dirname(recordFile(byPr)), "locked"), { bigint: true })
    assert.deepEqual([ino, mtime_ns], [String(seen), String(mtimeNs)])
  })

  test("관리 기록을 쓰지 못하면 표시는 남기고 조건으로 풀리지 않는다고 알린다", async () => {
    const path = worktree("unrecorded")
    // 기록할 자리에 폴더가 있어 쓰기가 실패한다
    mkdirSync(join(recordFile(path), "x"), { recursive: true })
    const done = await keep(path, "--reason", "다시 볼 것", "--until", "2999-01-02 03:04")
    assert.equal(done.status, 1)
    has(done.stdout, "남김 표시했다")
    has(done.stderr, "조건이 차도 저절로 풀리지 않는다")
    assert.ok(world.locks.has(realpathSync(path)))
    lacks((await keep()).stdout, "풀리는 조건:")
  })

  test("읽을 수 없는 조건과 조건 자리에 섞인 이유는 사용법 오류다", async () => {
    const path = worktree("misused")
    for (const args of [
      [path, "--reason", "a", "--until", "배포 뒤"],
      [path, "--reason", "a", "--until", "2026-12-31"],
      [path, "--until", "PR #12 머지"],
      ["--release", path, "--until", "PR #12 머지"],
      [path, "--reason", "a [orch-until: PR #12 머지]"],
    ])
      assert.equal((await keep(...args)).status, 2, args.join(" "))
    assert.equal(world.locks.size, 0)
  })

  test("이미 찼거나 찰 수 없거나 확인하지 못한 조건으로는 표시하지 않는다", async () => {
    const path = worktree("refused")
    Object.assign(fx.prViews, { "1": { state: "MERGED" }, "2": { state: "CLOSED" } })
    save()
    for (const [until, why] of [
      ["2026-01-02 03:04", "이미 지난 시각이다"],
      ["PR #1 머지", "이미 머지됐다"],
      ["PR #2 머지", "이미 머지하지 않고 닫혔다"],
      ["PR #3 머지", "PR #3 의 상태를 읽지 못했다"],
    ]) {
      const done = await keep(path, "--reason", "a", "--until", until)
      assert.equal(done.status, 1, until)
      has(done.stderr, why)
    }
    assert.equal(world.locks.size, 0)
  })

  test("다른 도구가 이유 없이 건 lock 도 목록에 보인다", async () => {
    const path = worktree("locked")
    world.locks.set(realpathSync(path), "")
    has((await keep()).stdout, `${realpathSync(path)}  (이유 없음)`)
  })

  test("이유 없는 표시, 없는 표시 풀기, 주 checkout 은 거절한다", async () => {
    const path = worktree("twice")
    assert.equal((await keep(path)).status, 2)
    assert.equal((await keep(fx.repo, "--reason", "a", ...LATER)).status, 1)
    assert.equal((await keep("--release", path)).status, 1)
    assert.equal((await keep("--release", path, "--reason", "a", ...LATER)).status, 1)
    assert.equal(world.locks.size, 0)
  })

  test("git 이 표시하지 못했거나 막는 명령을 이유 없이 넘으려 하면 표시했다고 알리지 않는다", async () => {
    const path = worktree("unlockable")
    const guarded = await keep(path, "--reason", "a", ...LATER, "--not-main", " ")
    assert.equal(guarded.status, 2, guarded.stderr)
    assert.equal(world.locks.size, 0)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("lock") ? { code: 128, stdout: "", stderr: "fatal: 표시할 수 없다\n", timedOut: false } : run(args, call))
    const failed = await keep(path, "--reason", "a", ...LATER)
    assert.equal(failed.status, 1, failed.stdout)
    has(failed.stderr, "fatal: 표시할 수 없다")
    assert.equal(failed.stdout, "")
  })

  test("머지된 워크트리도 표시하면 정리가 남기고 브랜치를 지우지 않는다", async () => {
    const path = merged("kept")
    assert.equal((await keep(path, "--reason", "다시 볼 것", "--forever")).status, 0)
    fx.terminals = [{ handle: "term_kept", worktreePath: path }]
    const out = await runSweep(["--apply"])
    has(out, "남김 표시 (다시 볼 것)")
    exists(path, out)
    assert.ok(branches().has("kept"))
    lacks(calls(), "terminal close")
  })

  test("조건 없이 표시하려 하면 거절하고 두 예를 보인다", async () => {
    const path = worktree("open-ended")
    for (const args of [
      [path, "--reason", "다시 볼 것"],
      ["--release", path, "--reason", "다시 볼 것"],
    ]) {
      const done = await keep(...args)
      assert.equal(done.status, 2, done.stdout)
      for (const part of ["--until 이나 --forever 가운데 하나", '--until "PR #12 머지"', "--forever\n"]) has(done.stderr, part)
    }
    assert.equal((await keep(path, "--reason", "a", "--forever", ...LATER)).status, 2, "둘 다 준 것")
    assert.equal((await keep(path, "--forever")).status, 2, "이유 없는 --forever")
    assert.equal(world.locks.size, 0)
  })

  test("--forever 로 표시하면 끝이 없다고 적고 목록에 보인다", async () => {
    const path = worktree("daily")
    const done = await keep(path, "--reason", "날마다 도는 확인 폴더", "--forever")
    assert.equal(done.status, 0, done.stderr)
    assert.equal(world.locks.get(realpathSync(path)), "날마다 도는 확인 폴더")
    assert.deepEqual(JSON.parse(readFileSync(recordFile(path), "utf8")).until, { forever: true })
    has((await keep()).stdout, `${realpathSync(path)}  날마다 도는 확인 폴더 (풀리는 조건: 없음(--forever))`)
  })

  test("--remove-kept 는 남김 표시를 넘지 않는다", async () => {
    const path = merged("kept-removed")
    assert.equal((await keep(path, "--reason", "다시 볼 것", "--forever")).status, 0)
    const out = await runSweep(["--apply", "--remove-kept", path])
    has(out, "남김 표시 (다시 볼 것)")
    exists(path, out)
  })

  test("cleanup worktree 는 표시한 워크트리를 거부하고 풀면 지운다", async () => {
    const path = worktree("manual", { push: true })
    assert.equal((await keep(path, "--reason", "손으로 지우지 말 것", "--forever")).status, 0)
    save()
    const refused = await callIn(REMOVE, [path])
    assert.equal(refused.status, 1)
    has(refused.stdout, "남김 표시 (손으로 지우지 말 것)")
    exists(path, refused.stdout)
    await keep("--release", path)
    const removed = await callIn(REMOVE, [path])
    assert.equal(removed.status, 0, removed.stdout + removed.stderr)
    gone(path, removed.stdout)
  })
})

describe("이미 한 표시를 다시 표시하기", () => {
  const record = (path: string) => inWorld(() => readKeep(fx.repo, realpathSync(path)).record)
  const lockFile = (path: string) => join(dirname(recordFile(path)), "locked")
  // 등록 자리에 쓰다 만 파일이 없는지 본다
  const leftovers = (path: string) => readdirSync(dirname(recordFile(path))).filter((name) => name.endsWith(".tmp"))

  test("orch 가 건 표시면 이유와 조건을 한 번에 바꾼다. 그사이 git 으로 풀지 않는다", async () => {
    const path = worktree("again")
    fx.prViews["12"] = { state: "OPEN" }
    save()
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const run = fx.git.run.bind(fx.git)
    fx.git.run = (args, call) => (args.includes("unlock") || args.includes("lock") ? assert.fail(`표시를 풀었다: ${args.join(" ")}`) : run(args, call))
    const done = await keep(path, "--reason", "나중", "--until", "PR #12 머지")
    assert.equal(done.status, 0, done.stderr)
    has(done.stdout, "남김 표시를 바꿨다")
    has(done.stdout, "앞의 표시: 처음")
    assert.equal(readFileSync(lockFile(path), "utf8"), "나중 [orch-until: PR #12 머지]\n")
    assert.deepEqual([record(path)?.reason, record(path)?.until], ["나중", { pr: 12, host: "github.example", slug: "owner/repo" }])
    assert.equal((await keep(path, "--reason", "늘 도는 것", "--forever")).status, 0)
    assert.deepEqual(record(path)?.until, { forever: true })
    assert.deepEqual(leftovers(path), [])
  })

  test("바꾸려는 조건이 이미 찼거나 읽을 수 없으면 앞의 표시와 조건이 그대로다", async () => {
    const path = worktree("still")
    fx.prViews["1"] = { state: "MERGED" }
    save()
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const before = readFileSync(recordFile(path), "utf8")
    for (const until of ["PR #1 머지", "PR #3 머지", "2026-01-02 03:04"]) {
      const done = await keep(path, "--reason", "나중", "--until", until)
      assert.equal(done.status, 1, until)
      has(done.stderr, "앞의 표시는 그대로다")
    }
    assert.equal((await keep(path, "--reason", "나중")).status, 2)
    assert.equal(readFileSync(recordFile(path), "utf8"), before)
    assert.ok(record(path))
  })

  test("조건을 기록하지 못하면 바꾸지 않고, 표시와 앞의 조건을 남긴다", async () => {
    const path = worktree("record-fails")
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const text = readFileSync(recordFile(path), "utf8")
    // 기록의 임시 파일 자리에 폴더가 있어 쓰기가 실패한다
    mkdirSync(join(`${recordFile(path)}.${process.pid}.tmp`, "x"), { recursive: true })
    const done = await keep(path, "--reason", "나중", "--forever")
    assert.equal(done.status, 1, done.stdout)
    has(done.stderr, "앞의 표시는 건드리지 않았다")
    has(readFileSync(lockFile(path), "utf8"), "처음")
    assert.equal(readFileSync(recordFile(path), "utf8"), text)
    assert.equal(record(path)?.reason, "처음")
  })

  test("바꾸는 사이 다른 쪽이 다시 표시했으면 그 표시를 덮지 않고, 새 조건의 기록을 남기지 않는다", async () => {
    const path = realpathSync(worktree("raced"))
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const mine = inWorld(() => lockNow(fx.repo, path))
    fx.git.run(["-C", fx.repo, "worktree", "unlock", path])
    fx.git.run(["-C", fx.repo, "worktree", "lock", "--reason", "다른 도구", path])
    assert.throws(() => inWorld(() => replaceKeep(fx.repo, path, mine, "나중", { forever: true })), /그 사이 표시가 바뀌었거나 풀렸다/)
    has(readFileSync(lockFile(path), "utf8"), "다른 도구")
    assert.equal(record(path), null)
    fx.git.run(["-C", fx.repo, "worktree", "unlock", path])
    assert.throws(() => inWorld(() => replaceKeep(fx.repo, path, null, "나중", { forever: true })), /그 사이 표시가 바뀌었거나 풀렸다/)
    assert.ok(!existsSync(lockFile(path)), "풀린 표시를 다시 만들지 않는다")
  })

  // file 로 이름을 바꾸기의 앞이나 뒤에 act 를 한 번 부른다
  function aroundRename(t: TestContext, file: string, act: () => void, after: boolean): () => boolean {
    const rename = fs.renameSync
    let done = false
    const run = () => {
      done = true
      act()
    }
    const mocked = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      const first = !done && String(to) === file
      if (first && !after) run()
      rename(from, to)
      if (first && after) run()
    })
    syncBuiltinESMExports()
    t.after(() => {
      mocked.mock.restore()
      syncBuiltinESMExports()
    })
    return () => done
  }

  const keepLock = () => join(fx.repo, ".git", "orch-keep.lock")

  // 잠금을 기다리는 시간을 실제로 보내지 않는다
  function skipWait(t: TestContext): void {
    let now = Date.now()
    t.mock.method(Date, "now", () => (now += 6000))
  }

  test("표시를 바꾸는 사이 다른 keep 이 같은 표시를 바꾸려 하면 끼어들지 못하고, 먼저 한 쪽의 조건이 남는다", async (t) => {
    const path = realpathSync(worktree("serial"))
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const mine = inWorld(() => lockNow(fx.repo, path))
    const raced = aroundRename(
      t,
      recordFile(path),
      () => {
        skipWait(t)
        assert.throws(() => inWorld(() => replaceKeep(fx.repo, path, mine, "둘째", { at: "2999-05-06 07:08" })), /잠금을 .*초 안에 잡지 못했다/)
      },
      false,
    )
    inWorld(() => replaceKeep(fx.repo, path, mine, "첫째", { at: "2999-03-04 05:06" }))
    assert.ok(raced())
    assert.deepEqual([record(path)?.reason, record(path)?.until], ["첫째", { at: "2999-03-04 05:06" }])
  })

  test("다른 keep 이 고치는 중이면 처음 표시하기와 풀기, 바꾸기가 모두 기다리다 실패하고 아무것도 바꾸지 않는다", async (t) => {
    const [fresh, marked] = [realpathSync(worktree("busy-mark")), realpathSync(worktree("busy-release"))]
    assert.equal((await keep(marked, "--reason", "처음", ...LATER)).status, 0)
    // 살아 있는 프로세스가 쥔 잠금
    assert.ok(tryTake(keepLock(), `${process.pid} other`))
    skipWait(t)
    for (const [args, said] of [
      [[fresh, "--reason", "a", ...LATER], "표시하지 않았다"],
      [["--release", marked], "표시를 풀지 않았다"],
      [[marked, "--reason", "나중", "--forever"], "앞의 표시는 건드리지 않았다"],
    ] as const) {
      const done = await keep(...args)
      assert.equal(done.status, 1, done.stdout)
      has(done.stderr, said)
    }
    assert.deepEqual([...world.locks.keys()], [marked])
    assert.equal(record(marked)?.reason, "처음")
  })

  const waited: [string, (path: string) => string[], string][] = [
    ["풀기는 새 표시를 풀지", (path) => ["--release", path], "표시를 풀지 않았다"],
    ["누가 건 것이든 바꾸기는 새 표시를 덮지", (path) => ["--release", path, "--reason", "나중", "--forever"], "앞의 표시는 건드리지 않았다"],
    ["바꾸기는 새 표시를 덮지", (path) => [path, "--reason", "나중", "--forever"], "앞의 표시는 건드리지 않았다"],
  ]
  for (const [name, args, said] of waited)
    test(`잠금을 기다리는 사이 다른 keep 이 표시를 바꿨으면 ${name} 않고 이유와 다시 부를 명령을 알린다`, async (t) => {
      const path = realpathSync(worktree("waited"))
      assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
      const until = { at: "2999-05-06 07:08" }
      // 이 명령이 표시를 읽고 잠금을 얻기 바로 앞에 앞선 명령이 바꾸기를 끝낸다
      const raced = aroundRename(t, keepLock(), () => inWorld(() => replaceKeep(fx.repo, path, lockNow(fx.repo, path), "둘째", until)), false)
      const done = await keep(...args(path))
      assert.ok(raced())
      assert.equal(done.status, 1, done.stdout)
      for (const part of [said, "그 사이 표시가 바뀌었거나 풀렸다", "다음: ", `cleanup keep --release ${path}`]) has(done.stderr, part)
      assert.equal(world.locks.has(path), true)
      assert.deepEqual([record(path)?.reason, record(path)?.until], ["둘째", until])
    })

  test("잠금을 기다리는 사이 다른 keep 이 먼저 표시했으면 새로 표시하지 않고 그 표시와 조건을 남긴다", async (t) => {
    const path = realpathSync(worktree("first-mark"))
    const until = { at: "2999-05-06 07:08" }
    const raced = aroundRename(
      t,
      keepLock(),
      () => {
        fx.git.run(["-C", fx.repo, "worktree", "lock", "--reason", lockText("둘째", until), path])
        inWorld(() => recordKeep(fx.repo, path, "둘째", until))
      },
      false,
    )
    const done = await keep(path, "--reason", "나중", "--forever")
    assert.ok(raced())
    assert.equal(done.status, 1, done.stdout)
    for (const part of ["표시하지 않았다(그 사이 표시가 바뀌었거나 풀렸다)", "다음: "]) has(done.stderr, part)
    assert.equal(record(path)?.reason, "둘째")
  })

  test("바꾸다 실패했을 때 기록이 자기가 쓴 것이 아니면 되돌리지 않아 새 표시의 조건이 남는다", async (t) => {
    const path = realpathSync(worktree("not-mine"))
    assert.equal((await keep(path, "--reason", "처음", ...LATER)).status, 0)
    const mine = inWorld(() => lockNow(fx.repo, path))
    const until = { at: "2999-05-06 07:08" }
    // 잠금을 모르는 옛 버전이 그사이 풀고 다시 표시했다
    const raced = aroundRename(
      t,
      recordFile(path),
      () => {
        fx.git.run(["-C", fx.repo, "worktree", "unlock", path])
        fx.git.run(["-C", fx.repo, "worktree", "lock", "--reason", lockText("둘째", until), path])
        inWorld(() => recordKeep(fx.repo, path, "둘째", until))
      },
      true,
    )
    assert.throws(() => inWorld(() => replaceKeep(fx.repo, path, mine, "첫째", { forever: true })), /그 사이 표시가 바뀌었거나 풀렸다/)
    assert.ok(raced())
    assert.deepEqual([record(path)?.reason, record(path)?.until], ["둘째", until])
  })

  test("조건 없이 하던 때의 표시와 다른 도구의 lock 은 바꾸지 않고, 바꾸는 명령을 알린다", async () => {
    const path = realpathSync(worktree("other-tool"))
    fx.git.run(["-C", fx.repo, "worktree", "lock", "--reason", "다른 도구", path])
    const done = await keep(path, "--reason", "나중", ...LATER)
    assert.equal(done.status, 1, done.stdout)
    has(done.stderr, `cleanup keep --release ${path} --repo ${fx.repo} --reason <이유> --until <조건>`)
    assert.equal(world.locks.get(path), "다른 도구")
    assert.ok(!existsSync(recordFile(path)))
    const changed = await keep("--release", path, "--reason", "나중", ...LATER)
    assert.equal(changed.status, 0, changed.stderr)
    has(changed.stdout, "앞의 표시: 다른 도구")
    assert.equal(record(path)?.reason, "나중")
  })
})
