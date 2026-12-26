// 루프가 꺼진 다른 저장소의 정리(cleanup sweep --other-repo)를 본다. 판정하고 기록하고 알리기만 하고 아무것도 지우지 않는다.
// fx.repo 가 루프가 꺼진 저장소다. 실제 Orca, gh, lsof, Docker 와 다른 저장소는 건드리지 않는다.

import assert from "node:assert/strict"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, calls, exists, fx, git, has, inWorld, lacks, makeRepo, runSweep, runSweepFull, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { OrcaRuns } from "../../tests/fixtures/orca-runs.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ProcessTable } from "../../tests/fixtures/process-table.ts"
import { ageTemps, answerNotPushed, commitIn, plainTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { GRACE_MS, loadEntries, saveEntries } from "../lib/cleanup/orphan-record.ts"
import { loopFile } from "../lib/coordinator/loop.ts"
import { saveText } from "../lib/fs.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"

const LOOP = 900_004_100
let table: ProcessTable
let orca: OrcaRuns

beforeEach(() => {
  orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.env.ORCH_MACHINE_DIR = fx.tmp
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  table = new ProcessTable()
  table.add(process.pid, "node cleanup-sweep.ts --other-repo", LOOP)
  table.add(LOOP, "node orch-loop.ts --tick --slow")
  fx.answers.set(join(fx.bin, "ps"), (args) => table.ps(args))
  writeFileSync(join(fx.tmp, "orphan-repos.lock"), String(LOOP))
  git("-C", fx.repo, "remote", "set-head", "origin", "main")
  orca = new OrcaRuns().install()
  orca.coordinator("run_loop")
})

const OPTIONS = ["--other-repo", "--orphans", "--apply", "--notice-run", "run_loop"]
const sweep = () => table.within(() => runSweep(OPTIONS))
const entries = () => inWorld(() => loadEntries(fx.repo))
const refused = async (args = OPTIONS) => (await table.within(() => runSweepFull(args, { code: 1 }))).stderr

const loopIn = (repo: string, pid: number) =>
  inWorld(() => saveText(loopFile(repo), JSON.stringify({ pid: table.add(pid, "node orch-loop.ts --foreground"), run: "run_own", tick_sec: 60, alive_at: new Date().toISOString() })))

function merged(name: string): string {
  const path = worktree(name)
  squashMerge(name, path)
  return path
}

// 남은 작업이 있는 워크트리. 머지된 뒤 커밋 안 된 파일이 남았다
function leftover(name: string): string {
  const path = merged(name)
  writeFileSync(join(path, "draft.txt"), "x")
  return path
}

// 기록의 처음 시각을 유예 앞으로 당긴다
function age(): void {
  inWorld(() => {
    const all = loadEntries(fx.repo)
    for (const entry of Object.values(all)) entry.first_seen = new Date(Date.now() - GRACE_MS - 1000).toISOString()
    saveEntries(fx.repo, all)
  })
}

describe("루프가 꺼진 다른 저장소의 정리", () => {
  test("유예가 지난 깨끗한 워크트리는 지울 예정으로 적기만 하고 워크트리, 브랜치, 등록을 남긴다", async () => {
    const path = merged("done")
    const before = git("-C", fx.repo, "worktree", "list", "--porcelain")
    await sweep()
    assert.equal(entries()[path].would_delete_at, undefined)
    age()
    const out = await sweep()
    has(out, `주인 없음 지울 예정 ${path}`)
    assert.ok(entries()[path].would_delete_at)
    exists(path, out)
    assert.ok(branches().has("done"))
    assert.equal(git("-C", fx.repo, "worktree", "list", "--porcelain"), before)
    assert.deepEqual(
      fx.gitCalls.filter((call) => /worktree (remove|prune)|branch -[dD]|push|merge --ff/.test(call)),
      [],
    )
    lacks(calls(), "terminal close")
    assert.deepEqual(orca.sent, [])
  })

  test("남은 작업은 유예가 지나면 저장소 경로와 함께 한 번만 알리고 다음 차례에는 보내지 않는다", async () => {
    const path = leftover("left")
    await sweep()
    assert.deepEqual(orca.sent, [])
    age()
    has(await sweep(), "주인 없음 알림: 1개")
    assert.equal(orca.sent.length, 1)
    assert.equal(orca.sent[0].run, "run_loop")
    has(orca.sent[0].body, `저장소 ${fx.repo}\n`)
    has(orca.sent[0].body, path)
    assert.ok(entries()[path].notified_at)
    await sweep()
    assert.equal(orca.sent.length, 1)
    exists(path)
  })

  test("REQ11: 기록 없는 verify- 워크트리는 저장소 폴더 안이면 지우지도 알리지도 않고, 밖이면 다른 임시 워크트리처럼 알린다", async () => {
    answerNotPushed()
    const inside = plainTemp(join(fx.wts, "verify-old"))
    writeFileSync(join(inside, "note.txt"), "x")
    const outside = plainTemp(join(fx.tmp, "scratch", "verify-old"))
    const other = plainTemp(join(fx.wts, "temp-a"))
    commitIn(other)
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/gone", "HEAD")
    const refs = () => git("-C", fx.repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/", "refs/tags/", "refs/heads/")
    const before = refs()
    await sweep()
    assert.deepEqual(Object.keys(entries()).sort(), [other, outside].sort())
    ageTemps()
    has(await sweep(), "주인 없음 알림: 2개")
    assert.deepEqual(
      orca.sent.map(({ run }) => run),
      ["run_loop"],
    )
    has(JSON.stringify(orca.sent[0]), "TEMP-WORKTREE-KEPT")
    has(orca.sent[0].body, `저장소 ${fx.repo}\n`)
    has(orca.sent[0].body, outside)
    lacks(orca.sent[0].body, inside)
    await sweep()
    assert.equal(orca.sent.length, 1)
    assert.equal(refs(), before)
    for (const path of [inside, outside, other]) exists(path)
  })

  test("기준 브랜치는 origin/HEAD 이고 main 이 아니어도 지울 후보에 넣지 않는다", async () => {
    git("-C", fx.repo, "branch", "develop")
    git("-C", fx.repo, "push", "-q", "origin", "develop")
    git("-C", fx.repo, "remote", "set-head", "origin", "develop")
    merged("done")
    await sweep()
    assert.ok(!("branch:develop" in entries()))
  })

  test("origin/HEAD 를 읽지 못하는 저장소는 거절하고 기록을 만들지 않는다", async () => {
    const plain = makeRepo("no-head")
    const done = await table.within(() => runSweepFull(OPTIONS, { code: 1, repos: [plain] }))
    has(done.stderr, "origin/HEAD 를 읽지 못해")
    assert.deepEqual(
      inWorld(() => loadEntries(plain)),
      {},
    )
  })

  test("볼 브랜치가 없으면 gh 와 git fetch 를 부르지 않는다", async () => {
    git("-C", fx.repo, "branch", "release/1")
    fx.gitCalls.length = 0
    has(await sweep(), "주인 없음 합계 지울대상=0")
    assert.deepEqual(
      fx.gitCalls.filter((call) => /\bfetch\b/.test(call)),
      [],
    )
    lacks(calls(), "gh ")
  })
})

describe("--other-repo 의 거절과 멈춤", () => {
  test("루프가 부르지 않으면 --apply 가 없어도 거절하고 기록을 쓰지 않는다", async () => {
    leftover("left")
    table.add(process.pid, "node cleanup-sweep.ts", 1)
    has(await refused(), "다른 저장소를 맡은 루프만 부른다")
    has(await refused(["--other-repo", "--orphans"]), "다른 저장소를 맡은 루프만 부른다")
    assert.deepEqual(entries(), {})
  })

  test("--orphans 가 없거나 --run 을 주면 사용법 오류다", async () => {
    await table.within(() => runSweepFull(["--other-repo", "--apply"], { code: 2 }))
    await table.within(() => runSweepFull([...OPTIONS, "--run", "run_a"], { code: 2 }))
  })

  test("대상의 루프가 켜져 있으면 거절한다", async () => {
    loopIn(fx.repo, 900_004_300)
    has(await refused(), "루프가 돈다")
  })

  test("판정과 알림 사이에 대상의 루프가 켜지면 알리지 않고, 처음 본 시각과 알린 시각은 그 루프가 이어 쓴다", async () => {
    const path = leftover("left")
    await sweep()
    age()
    const seen = entries()[path].first_seen
    // 알림을 보낼 곳을 찾는 조회 사이에 루프가 켜진다
    const answer = fx.answers.get(join(fx.bin, "orca"))!
    fx.answers.set(join(fx.bin, "orca"), (args, env) => {
      if (args[1] === "run-list" && !table.rows.has(900_004_300)) loopIn(fx.repo, 900_004_300)
      return answer(args, env)
    })
    has(await sweep(), "주인 없음 알림 실패: 루프가 돈다")
    assert.deepEqual(orca.sent, [])
    assert.equal(entries()[path].notified_at, undefined)
    await runSweep(["--orphans", "--apply"])
    assert.equal(entries()[path].first_seen, seen)
  })
})

describe("폴더가 사라진 워크트리 등록", () => {
  test("전용 폴더 안이고 커밋이 모두 들어갔으면 지울 예정으로 적고 등록은 남긴다", async () => {
    const path = merged("gone")
    rmSync(path, { recursive: true, force: true })
    await sweep()
    age()
    const out = await sweep()
    has(out, "주인 없음 지울 예정 branch:gone")
    has(git("-C", fx.repo, "worktree", "list", "--porcelain"), path)
  })

  test("전용 폴더 안이고 커밋이 남았으면 그 등록만 되살리는 명령으로 알린다", async () => {
    const path = worktree("gone")
    rmSync(path, { recursive: true, force: true })
    await sweep()
    age()
    await sweep()
    assert.equal(orca.sent.length, 1)
    has(orca.sent[0].body, `worktree remove ${path} || true; } && `)
    lacks(orca.sent[0].body, "prune")
  })

  test("전용 폴더 밖이면 커밋이 모두 들어갔어도 알림 대상이다", async () => {
    fx.wts = join(fx.tmp, "old-place")
    const path = merged("moved")
    rmSync(path, { recursive: true, force: true })
    await sweep()
    assert.equal(entries()["branch:moved"].verdict, "notify")
    has(entries()["branch:moved"].reasons.join(), "전용 폴더 밖")
  })

  test("대상의 루프가 켜져 등록을 prune 해도 처음 본 시각이 이어진다", async () => {
    rmSync(worktree("gone"), { recursive: true, force: true })
    await sweep()
    age()
    const seen = entries()["branch:gone"].first_seen
    await runSweep(["--orphans", "--apply"])
    lacks(git("-C", fx.repo, "worktree", "list", "--porcelain"), "gone")
    assert.equal(entries()["branch:gone"].first_seen, seen)
  })
})
