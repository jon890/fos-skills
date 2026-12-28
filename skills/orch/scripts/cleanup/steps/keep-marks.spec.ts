// 조건이 찬 남김 표시를 정리(--orphans)가 푸는지, 풀리지 않는 표시를 한 번만 알리는지 본다. 조건의 판정은 lib/cleanup/keep-until.spec.ts 가 본다.
// 실제 Orca, GitHub 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { fileURLToPath } from "node:url"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { callIn, exists, fx, gone, has, inWorld, lacks, runSweep, save, sweepCalls, worktree } from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { ageOrphans } from "../../../tests/fixtures/temp-worktrees.ts"
import { MARK_NOTICE_MS } from "../../lib/cleanup/keep-until.ts"
import { sendTempNotice } from "../../lib/cleanup/orphan-notice.ts"
import { GRACE_MS, loadOrphans, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { noticeNext } from "../../lib/help/notices.ts"
import { sweepLine } from "./output.ts"
import { stateFile } from "../../lib/state-layout.ts"

const KEEP = fileURLToPath(new URL("../keep-worktree.ts", import.meta.url))
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["12"] = { state: "OPEN" }
})

const judge = (...args: string[]) => runSweep(["--orphans", "--apply", ...args])
const saved = () => inWorld(() => loadOrphans(fx.repo))

const history = (): Record<string, unknown>[] =>
  inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((path) => (existsSync(path) ? readFileSync(path, "utf8") : "")))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function keep(path: string, ...args: string[]): Promise<void> {
  save()
  const done = await callIn(KEEP, ["--repo", fx.repo, path, "--reason", "다시 볼 것", ...args])
  assert.equal(done.status, 0, done.stderr)
}

// 기준에 이미 들어간 워크트리. 표시가 없으면 스스로 지울 대상이다
const spent = (name: string) => worktree(name, { commits: 0 })

async function notices(now = Date.now()): Promise<string[]> {
  const texts: string[] = []
  await inWorld(() => sendTempNotice(fx.repo, "run_main", now, (_kind, _pr, text) => void texts.push(text)))
  return texts
}

function ageMarks(): void {
  inWorld(() => {
    const { entries, marks } = loadOrphans(fx.repo)
    const since = new Date(Date.now() - MARK_NOTICE_MS - 1000).toISOString()
    saveEntries(fx.repo, entries, { marks: Object.fromEntries(Object.entries(marks!).map(([path, mark]) => [path, { ...mark, since }])) })
  })
}

describe("조건이 찬 남김 표시", () => {
  test("PR 이 머지되면 표시가 풀리고, 유예를 처음부터 센 뒤에야 지운다", async () => {
    const path = spent("held")
    await judge()
    ageOrphans()
    await judge()
    assert.ok(saved().entries[path].would_delete_at, "표시하기 전에 지울 예정이던 것")
    await keep(path, "--until", "PR #12 머지")
    lacks(await judge(), "남김 표시 풂")
    assert.ok(world.locks.has(path), "열린 PR 이면 기다린다")

    fx.prViews["12"] = { state: "MERGED" }
    const out = await judge()
    has(out, `남김 표시 풂 ${path}: PR #12 머지`)
    assert.ok(!world.locks.has(path))
    assert.equal(saved().entries[path], undefined, "앞의 처음 본 시각과 지울 예정이 남지 않는다")
    assert.equal(saved().marks, undefined)
    const row = history().at(-1)!
    assert.deepEqual([row.event, row.key, row.branch, row.reason], ["unmarked", path, "held", "남김 표시의 조건이 찼다: PR #12 머지"])

    await judge()
    exists(path, "푼 다음 차례")
    const entry = saved().entries[path]
    assert.equal(entry.would_delete_at, undefined)
    assert.ok(Date.now() - Date.parse(entry.first_seen!) < GRACE_MS)
    ageOrphans()
    await judge()
    gone(path, await judge())
  })

  test("정한 시각이 지나면 GitHub 를 부르지 않고 푼다", async () => {
    const path = spent("dated")
    world.locks.set(path, "다시 볼 것 [orch-until: 2026-01-02 03:04]")
    has(await judge(), `남김 표시 풂 ${path}: 2026-01-02 03:04`)
    assert.ok(!world.locks.has(path))
  })

  test("푼 것을 다음 하루 알림에 한 번 적는다", async () => {
    const path = spent("told")
    world.locks.set(path, "다시 볼 것 [orch-until: 2026-01-02 03:04]")
    await judge()
    const [text, ...more] = await notices()
    assert.equal(more.length, 0)
    has(text, `- ${path}: 2026-01-02 03:04 (표시한 이유: 다시 볼 것)`)
    assert.deepEqual(await notices(Date.now() + GRACE_MS + 1000), [])
  })

  test("미리 보기는 풀지도 적지도 않는다", async () => {
    const path = spent("dry")
    world.locks.set(path, "a [orch-until: 2026-01-02 03:04]")
    has(await runSweep(["--orphans"]), `남김 표시를 풀 것 ${path}: 2026-01-02 03:04`)
    assert.ok(world.locks.has(path))
    assert.deepEqual(saved(), { entries: {} })
  })

  test("확인하는 사이 사람이 다시 표시했으면 풀지 않는다", async () => {
    const path = spent("raced")
    await keep(path, "--until", "PR #12 머지")
    fx.prViews["12"] = { state: "MERGED" }
    // 표시한 때를 읽느라 등록 자리를 찾는 git 은 판정할 목록을 읽은 뒤, 풀기 직전에 다시 읽기 앞에 부른다
    const run = fx.git.run
    let judged = false
    fx.git.run = (args, call) => {
      if (args.includes("refs/heads")) judged = true
      if (judged && args.includes("--git-common-dir")) world.locks.set(path, "사람이 새로 적은 이유")
      return run.call(fx.git, args, call)
    }
    has(await judge(), `남김 표시를 풀지 않는다 ${path}: 확인하는 사이 표시가 바뀌었다`)
    assert.equal(world.locks.get(path), "사람이 새로 적은 이유")
  })

  test("PR 이 닫히기만 했거나 조회에 실패하면 풀지 않는다", async () => {
    const path = spent("closed")
    await keep(path, "--until", "PR #12 머지")
    delete fx.prViews["12"]
    await judge()
    assert.ok(world.locks.has(path), "읽지 못한 PR")
    assert.equal(saved().marks![path].stuck, undefined, "읽지 못한 것은 닫힌 것으로 적지 않는다")
    fx.prViews["12"] = { state: "CLOSED" }
    await judge()
    assert.ok(world.locks.has(path), "닫힌 PR")
    ageMarks()
    const [text] = await notices()
    has(text, `- ${path}: 다시 볼 것`)
    has(text, "PR #12 이 머지하지 않고 닫혔다")
  })

  test("다른 도구가 건 lock 은 조건처럼 읽히는 글이 있어도 그대로 둔다", async () => {
    const locks = { tool: "PR #12 머지", dated: "2026-01-02 03:04", empty: "" }
    fx.prViews["12"] = { state: "MERGED" }
    const paths = Object.entries(locks).map(([name, reason]) => {
      const path = spent(name)
      world.locks.set(path, reason)
      return path
    })
    lacks(await judge(), "남김 표시 풂")
    assert.deepEqual(
      paths.map((path) => world.locks.get(path)),
      Object.values(locks),
    )
  })

  test("이미 읽은 PR 은 다시 묻지 않고, 나머지 번호는 한 번에 묻는다", async () => {
    const paths = ["one", "two", "three"].map(spent)
    for (const [i, path] of paths.entries()) {
      fx.prViews[String(20 + i)] = { state: "OPEN" }
      await keep(path, "--until", `PR #${20 + i} 머지`)
      fx.prViews[String(20 + i)] = { state: "MERGED" }
    }
    // 가짜 GitHub 가 브랜치 이름으로 주는 PR 의 번호는 1 이다
    const known = spent("known")
    fx.prs.known = ["MERGED", ""]
    world.locks.set(known, "a [orch-until: PR #1 머지]")
    rmSync(fx.logFile, { force: true })
    await judge()
    assert.equal(world.locks.size, 0)
    const asked = sweepCalls("pulls.byNumbers")
    assert.equal(asked.length, 1, sweepCalls("pulls.").join("\n"))
    assert.deepEqual(JSON.parse(/\[[\d,]+\]/.exec(asked[0])![0]).sort(), [20, 21, 22])
    assert.equal(sweepCalls("pulls.view").length, 0)
  })
})

describe("오래 남은 남김 표시", () => {
  test("조건 없는 옛 표시는 7일 뒤 한 묶음으로 한 번만 알린다", async () => {
    const [a, b] = [spent("old-a"), spent("old-b")]
    world.locks.set(a, "측정 결과가 들어 있다")
    world.locks.set(b, "")
    await judge()
    assert.deepEqual(await notices(), [], "7일이 지나지 않았다")
    ageMarks()
    const texts = await notices(Date.now() + GRACE_MS + 1000)
    assert.equal(texts.length, 1)
    for (const part of ["남김 표시 2개", `- ${a}: 측정 결과가 들어 있다`, `- ${b}: (이유 없음)`, "풀리는 조건이 없다", `cleanup keep --release ${a} --repo ${fx.repo}`]) has(texts[0], part)
    await judge()
    assert.deepEqual(await notices(Date.now() + 3 * GRACE_MS), [], "알린 표시는 다시 알리지 않는다")
    assert.match(noticeNext("TEMP-WORKTREE-KEPT 0 x") ?? "", /7일 넘은 남김 표시/)
  })

  test("보내지 못하면 다음 차례에 다시 알린다", async () => {
    world.locks.set(spent("failed"), "a")
    await judge()
    ageMarks()
    await assert.rejects(
      inWorld(() =>
        sendTempNotice(fx.repo, "run_main", Date.now(), () => {
          throw new Error("보내지 못했다")
        }),
      ),
    )
    assert.equal((await notices()).length, 1)
  })
})

test("짧은 출력은 푼 표시와 풀 표시를 가른다", () => {
  const ctx = { path: null }
  assert.equal(sweepLine("남김 표시 풂 /w/a b: PR #12 머지", ctx), "UNMARKED /w/a b PR #12 머지")
  assert.equal(sweepLine("남김 표시를 풀 것 /w/a: PR #12 머지", ctx), "WOULD-UNMARK /w/a PR #12 머지")
  assert.equal(sweepLine("남김 표시 풀기 실패 /w/a: fatal: x", ctx), "FAILED unmark:/w/a fatal: x")
})
