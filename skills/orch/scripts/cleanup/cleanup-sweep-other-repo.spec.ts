// 루프가 꺼진 다른 저장소의 정리(cleanup sweep --other-repo)를 본다. 판정하고 기록하고, 지울 예정으로 적은 것을 다음 차례에 지우고, 알린다.
// fx.repo 가 루프가 꺼진 저장소다. 실제 Orca, gh, lsof, Docker 와 다른 저장소는 건드리지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { REMOVE, branches, callIn, calls, exists, fx, git, has, hook, inWorld, lacks, makeRepo, runSweep, runSweepFull, squashMerge, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { OrcaRuns } from "../../tests/fixtures/orca-runs.ts"
import { orphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ProcessTable } from "../../tests/fixtures/process-table.ts"
import { afterLastConfirm, ageOrphans, ageTemps, answerNotPushed, beforeConfirm, commitIn, orphanConfig, plainTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { loadEntries, withOrphanLock } from "../lib/cleanup/orphan-record.ts"
import { loopFile, registerRun } from "../lib/coordinator/loop.ts"
import { sendRemovedNotice } from "../lib/cleanup/orphan-removed.ts"
import { saveText } from "../lib/fs.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"

const LOOP = 900_004_100
let table: ProcessTable
let orca: OrcaRuns
let world: ReturnType<typeof orphanGit>

beforeEach(() => {
  world = orphanGit(fx.git)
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
  squashMerge(name, path, false)
  return path
}

// 남은 작업이 있는 워크트리. 머지된 뒤 커밋 안 된 파일이 남았다
function leftover(name: string): string {
  const path = merged(name)
  writeFileSync(join(path, "draft.txt"), "x")
  return path
}

describe("루프가 꺼진 다른 저장소의 정리", () => {
  test("유예가 지난 깨끗한 워크트리는 그 차례에는 지울 예정으로 적기만 하고 워크트리, 브랜치, 등록을 남긴다", async () => {
    const path = merged("done")
    const before = git("-C", fx.repo, "worktree", "list", "--porcelain")
    await sweep()
    assert.equal(entries()[path].would_delete_at, undefined)
    ageOrphans()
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
    ageOrphans()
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
    ageOrphans()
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
    ageOrphans()
    const out = await sweep()
    has(out, "주인 없음 지울 예정 branch:gone")
    has(git("-C", fx.repo, "worktree", "list", "--porcelain"), path)
  })

  test("전용 폴더 안이고 커밋이 남았으면 그 등록만 되살리는 명령으로 알린다", async () => {
    const path = worktree("gone")
    rmSync(path, { recursive: true, force: true })
    await sweep()
    ageOrphans()
    await sweep()
    assert.equal(orca.sent.length, 1)
    has(orca.sent[0].body, `worktree remove ${path} || true; } && `)
    lacks(orca.sent[0].body, "prune")
  })

  test("커밋이 원격에 있으면 하루 셈에서 이 컴퓨터에만 있는 커밋으로 세지 않는다", async () => {
    for (const path of [worktree("pushed"), worktree("mine", { push: false })]) rmSync(path, { recursive: true, force: true })
    await sweep()
    const seen = ["pushed", "mine"].map((name) => entries()[`branch:${name}`])
    assert.deepEqual(
      seen.map((entry) => [entry.verdict, entry.cause]),
      [
        ["notify", "work"],
        ["notify", "commits"],
      ],
    )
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
    ageOrphans()
    const seen = entries()["branch:gone"].first_seen
    await runSweep(["--orphans", "--apply"])
    lacks(git("-C", fx.repo, "worktree", "list", "--porcelain"), "gone")
    assert.equal(entries()["branch:gone"].first_seen, seen)
  })
})

describe("루프가 꺼진 저장소의 삭제", () => {
  // 하루가 지나 지울 예정으로 적힌 데까지. 다음 차례가 지운다
  async function planned(...keys: string[]): Promise<void> {
    await sweep()
    ageOrphans()
    ageTemps()
    await sweep()
    for (const key of keys) assert.ok(entries()[key]?.would_delete_at, `${key} ${JSON.stringify(entries()[key])}`)
  }
  const registered = () => git("-C", fx.repo, "worktree", "list", "--porcelain")
  // 멈춘 루프가 남긴 loop.json. 루프는 없고 메인만 살아 있는 저장소다
  const stoppedLoop = (state: Record<string, unknown>) => inWorld(() => saveText(loopFile(fx.repo), JSON.stringify({ pid: 999, alive_at: "2026-12-01T00:00:00Z", ...state })))
  const removedNotices = () => orca.sent.filter((message) => message.subject.includes("ORPHAN-REMOVED"))
  const plainBranch = (name: string) => (git("-C", fx.repo, "branch", name, "origin/main"), `branch:${name}`)

  test("메인이 없으면 알리지 않고 워크트리와 브랜치를 지운다. 메인이 아니라고 거절하지 않는다", async () => {
    const path = merged("done")
    await planned(path)
    const out = await sweep()
    has(out, `주인 없음 지움 ${path}`)
    lacks(out, "NOT-MAIN")
    lacks(registered(), path)
    assert.ok(!branches().has("done"))
    assert.deepEqual(removedNotices(), [])
    // 받을 곳이 없던 것을 뒤에 온 메인에게 보내지 않는다
    stoppedLoop({ bound_run: orca.coordinator("run_main") })
    await sweep()
    assert.deepEqual(removedNotices(), [])
  })

  for (const [name, set] of Object.entries({
    "루프가 죽었고 메인이 등록돼 있으면": () => inWorld(() => registerRun(fx.repo, orca.coordinator("run_main"), null)),
    "loop stop 으로 등록이 지워졌어도 남은 loop.json 의 메인이 살아 있으면": () => stoppedLoop({ bound_run: "run_ended", run: orca.coordinator("run_main") }),
  })) {
    test(`${name} 지운 것을 되살리는 명령과 함께 한 번 알린다`, async () => {
      const path = merged("done")
      const tip = git("-C", fx.repo, "rev-parse", "refs/heads/done")
      const key = plainBranch("plain")
      const pushed = worktree("pushed")
      set()
      await planned(path, key, pushed)
      await sweep()
      assert.equal(removedNotices().length, 1)
      const [{ run, body }] = removedNotices()
      assert.equal(run, "run_main")
      has(body, `저장소 ${fx.repo}\n`)
      has(body, path)
      has(body, `branch done ${tip}`)
      has(body, "branch plain ")
      assert.match(body, /되살리기: git -C \S+ fetch \S+-pushed\.bundle refs\/heads\/pushed:refs\/heads\/pushed/)
      await sweep()
      assert.equal(removedNotices().length, 1)
    })
  }

  test("루프가 멈췄고 메인도 끝났으면 알리지 않고 지운다", async () => {
    const key = plainBranch("plain")
    stoppedLoop({ bound_run: "run_ended", run: "run_ended" })
    await planned(key)
    await sweep()
    assert.ok(!branches().has("plain"))
    assert.deepEqual(removedNotices(), [])
  })

  test("메인이 살아 있는지 조회하지 못하면 지우지 않는다", async () => {
    const key = plainBranch("plain")
    stoppedLoop({ bound_run: "run_main" })
    await planned(key)
    orca.runListFails = true
    has(await sweep(), "주인 없음 삭제 멈춤: 지운 것을 알릴 메인 코디네이터를 확인하지 못했다")
    assert.ok(branches().has("plain"))
    orca.runListFails = false
    await sweep()
    assert.ok(!branches().has("plain"))
  })

  test("지운 것을 보내지 못했으면 다음 차례가 한 번만 다시 보낸다", async () => {
    const key = plainBranch("plain")
    stoppedLoop({ bound_run: orca.coordinator("run_main") })
    await planned(key)
    orca.refuses.add("run_main")
    has(await sweep(), "주인 없음 알림 실패")
    assert.ok(!branches().has("plain"))
    assert.deepEqual(removedNotices(), [])
    orca.refuses.clear()
    await sweep()
    await sweep()
    assert.equal(removedNotices().length, 1)
    has(removedNotices()[0].body, "branch plain ")
  })

  test("보내지 못한 채 그 저장소의 루프가 켜지면 그 루프의 Run 이 이어 받는다", async () => {
    const key = plainBranch("plain")
    stoppedLoop({ bound_run: orca.coordinator("run_main") })
    await planned(key)
    orca.refuses.add("run_main")
    await sweep()
    const sent: (string | null)[] = []
    const send = (_kind: string, _pr: unknown, body: string, run: string | null) => {
      has(body, "branch plain ")
      sent.push(run)
    }
    const notify = () => inWorld(() => sendRemovedNotice(fx.repo, "run_own", send as Parameters<typeof sendRemovedNotice>[2]))
    assert.deepEqual([await notify(), await notify()], [1, 0])
    assert.deepEqual(sent, ["run_own"])
  })

  for (const nth of [1, 2, 3]) {
    test(`${nth}번째 직전 확인 앞에 그 저장소의 루프가 켜지면 멈춘다`, async () => {
      const path = merged("done")
      await planned(path)
      const confirms = beforeConfirm(nth, () => loopIn(fx.repo, 900_004_300))
      const out = await sweep()
      assert.equal(confirms(), nth, out)
      has(out, "주인 없음 삭제 멈춤: 루프가 돈다")
      exists(path, out)
      assert.ok(branches().has("done"))
    })
  }

  test("그 저장소의 cleanup.orphan.delete 가 거짓이면 지우지 않고 기록만 한다", async () => {
    const path = merged("done")
    await planned(path)
    orphanConfig({ delete: false })
    const out = await sweep()
    exists(path, out)
    has(out, "주인 없음 지우지 않고 기록만 한다: 설정 cleanup.orphan.delete 가 false 다")
  })

  test("그 저장소의 before-cleanup 이 거절하면 남긴다", async () => {
    const path = merged("done")
    await planned(path)
    hook("before-cleanup", 10, "저장소가 남긴다")
    const out = await sweep()
    exists(path, out)
    assert.match(entries()[path].blocked!, /저장소가 남긴다/)
  })

  test("기한이 지났으면 넘겼다고 내고, --at-least-one 이면 하나는 지운다", async () => {
    const keys = [plainBranch("one"), plainBranch("two")]
    await planned(...keys)
    const late = [...OPTIONS, "--until", String(Date.now() - 1)]
    const left = () => ["one", "two"].filter((name) => branches().has(name)).length
    has(await table.within(() => runSweep(late)), `ORPHAN-DEFERRED ${fx.repo}: `)
    assert.equal(left(), 2)
    has(await table.within(() => runSweep([...late, "--at-least-one"])), `ORPHAN-DEFERRED ${fx.repo}: `)
    assert.equal(left(), 1)
  })

  test("폴더만 지워 등록이 남은 워크트리는 그 등록과 브랜치만 지운다. 옮긴 저장소의 옛 등록은 남아 되살릴 수 있다", async () => {
    const path = merged("gone")
    const moved = worktree("moved")
    const aside = join(fx.tmp, "aside")
    renameSync(moved, aside)
    rmSync(path, { recursive: true, force: true })
    await planned("branch:gone")
    has(await sweep(), "주인 없음 지움 branch:gone")
    assert.ok(!branches().has("gone"))
    lacks(registered(), path)
    has(registered(), moved)
    assert.ok(branches().has("moved"))
    assert.deepEqual(
      fx.gitCalls.filter((call) => call.includes("worktree prune")),
      [],
    )
    renameSync(aside, moved)
    assert.equal(git("-C", moved, "rev-parse", "--abbrev-ref", "HEAD"), "moved")
  })

  for (const [what, why, change] of [
    ["폴더가 다시 생기면", "없던 워크트리 폴더가 다시 생겼다", (path: string) => mkdirSync(path)],
    [
      "등록에 전용 ref 가 생기면",
      "마지막 확인 뒤에 등록에 남은",
      (_path: string, place: string) => {
        const sha = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
        world.ownRefs.set(place, { "refs/worktree/late": `${sha} commit` })
      },
    ],
  ] as const)
    test(`폴더 없는 등록도 마지막 확인 뒤에 ${what} 남긴다`, async () => {
      const path = merged("gone")
      // 가짜 git 은 등록 자리를 디스크에 두지 않는다
      const place = join(fx.repo, ".git", "worktrees", "gone")
      mkdirSync(place, { recursive: true })
      writeFileSync(join(place, "gitdir"), join(path, ".git"))
      rmSync(path, { recursive: true, force: true })
      await planned("branch:gone")
      const changed = afterLastConfirm(() => change(path, place))
      const out = await sweep()
      assert.ok(changed(), out)
      has(out, why)
      has(registered(), path)
      assert.ok(branches().has("gone"))
    })

  test("지운 것이 없으면 after-cleanup 을 내지 않는다. 다른 정리가 잠금을 쥐고 있을 때도 같다", async () => {
    hook("after-cleanup", 0)
    const called: unknown[] = []
    fx.hooks.set([...fx.hooks.keys()].at(-1)!, (input) => (called.push(input), { code: 0, stdout: "" }))
    const path = merged("done")
    await planned(path)
    const out = await inWorld(() => withOrphanLock(fx.repo, () => sweep()))
    has(out!.value, "다른 실행이 판정하고 있다")
    assert.deepEqual(called, [])
    await sweep()
    assert.equal(called.length, 1)
  })

  test("remove-worktree 의 --other-repo 는 다른 저장소를 맡은 루프가 부르지 않으면 거절한다", async () => {
    const path = merged("done")
    table.add(process.pid, "node remove-worktree.ts", 1)
    const done = await table.within(() => callIn(REMOVE, [path, "--other-repo"]))
    assert.notEqual(done.status, 0)
    has(done.stderr, "다른 저장소를 맡은 루프만 부른다")
    exists(path)
  })
})
