// 남긴 임시 워크트리의 알림(TEMP-WORKTREE-KEPT)과 orch cleanup discard 를 본다. 설계의 REQ13 이다.
// 판정 자체는 cleanup/steps/orphan-temp.spec.ts 가, orch doctor 의 줄은 doctor/orch-doctor-orphan.spec.ts 가 본다. 실제 Orca, gh, lsof, Docker 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../tests/helpers/repo-path-test.ts"
import { branches, calls, callIn, exists, finishedVerify, fx, git, gone, has, hook, idleShell, inWorld, lacks, runSweep, save, worktree } from "../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../tests/fixtures/orphan-git.ts"
import { ageTemps, answerNotPushed, breakLaunch, breakTempRecord, commitIn, dropTempRecordFile, emptyReflog, plainTemp, recordTemp } from "../../tests/fixtures/temp-worktrees.ts"
import { sendOrphanNotice, sendTempNotice } from "../lib/cleanup/orphan-notice.ts"
import { GRACE_MS, loadOrphans } from "../lib/cleanup/orphan-record.ts"
import { dedicatedFolder } from "../lib/cleanup/orphan-repos.ts"
import { readTempRecord } from "../lib/cleanup/temp-records.ts"
import { recordLaunch } from "../lib/launch/launched.ts"
import { noticeNext } from "../lib/help/notices.ts"
import { stateFile } from "../lib/state-layout.ts"

const DISCARD = join(import.meta.dirname, "discard.ts")
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["7"] = { state: "OPEN" }
  answerNotPushed()
})

type Sent = { kind: string; text: string; run: string | null }

const judge = () => runSweep(["--orphans", "--apply"])
const saved = () => inWorld(() => loadOrphans(fx.repo))
const temp = (name: string) => plainTemp(join(fx.wts, name))

function dirty(name: string): string {
  const path = temp(name)
  writeFileSync(join(path, "note.txt"), "x")
  return path
}

async function notify(sent: Sent[], { now = Date.now(), run = "run_main", fail = false }: { now?: number; run?: string | null; fail?: boolean } = {}): Promise<number> {
  return inWorld(() =>
    sendTempNotice(fx.repo, run, now, (kind, _pr, text, to) => {
      if (fail) throw new Error("보내지 못했다")
      sent.push({ kind, text, run: to })
    }),
  )
}

describe("REQ13: TEMP-WORKTREE-KEPT", () => {
  test("하루가 지난 것을 까닭마다 묶어 한 번에 보내고, 24시간 안에는 새 항목이 생겨도 보내지 않는다", async () => {
    const work = recordTemp(dirty("temp-a"))
    fx.prViews["7"] = { state: "CLOSED" }
    const sha = commitIn(work)
    const outside = plainTemp(join(fx.tmp, "elsewhere", "verify-x"))
    await judge()
    const sent: Sent[] = []
    assert.equal(await notify(sent), 0, "처음 본 날에는 알리지 않는다")
    ageTemps()
    await judge()
    assert.equal(await notify(sent), 2)
    assert.deepEqual([sent.length, sent[0].kind, sent[0].run], [1, "TEMP-WORKTREE-KEPT", "run_main"])
    for (const part of [
      `- ${work}: 만든 Run run_maker, 용도 합쳐 보기`,
      `원격에 없는 커밋: ${sha.slice(0, 12)}`,
      `- ${outside}`,
      "[남은 작업이 있다]",
      "[orch 전용 폴더 밖이라 스스로 지우지 않는다]",
      `cleanup discard ${work} --repo ${fx.repo}`,
      `cleanup keep ${work} --repo ${fx.repo} --reason <이유>`,
    ])
      has(sent[0].text, part)
    dirty("temp-new")
    await judge()
    ageTemps()
    await judge()
    assert.equal(await notify(sent, { run: "run_other" }), 0, "메인이 바뀌어도 24시간 안에는 다시 보내지 않는다")
    assert.equal(await notify(sent, { now: Date.now() + GRACE_MS + 1000 }), 3)
    assert.equal(sent.length, 2)
  })

  test("보내지 못했거나 Run 이 없으면 시각을 적지 않고 다음 차례에 다시 보낸다", async () => {
    dirty("temp-a")
    await judge()
    ageTemps()
    await assert.rejects(notify([], { fail: true }))
    assert.equal(await notify([], { run: null }), 0)
    assert.equal(saved().temp_notified_at, undefined)
    const sent: Sent[] = []
    assert.equal(await notify(sent), 1)
    assert.ok(saved().temp_notified_at)
  })

  test("PR 상태를 처음부터 하루 넘게 조회하지 못한 것은 알리고, 확인하던 것이 한 번 실패한 것은 알리지 않는다", async () => {
    recordTemp(temp("temp-a"))
    delete fx.prViews["7"]
    await judge()
    const sent: Sent[] = []
    assert.equal(await notify(sent), 0)
    ageTemps()
    assert.equal(await notify(sent), 1)
    has(sent[0].text, "[하루 넘게 확인하지 못했다]")
    has(sent[0].text, "PR #7 조회 실패")
  })

  test("어제까지 확인하던 것이 한 번 실패하면 알리지 않고, 마지막 확인에서 하루가 지나면 알린다", async () => {
    const path = temp("temp-a")
    await judge()
    ageTemps()
    fx.git.run = (
      (run) => (args, call) =>
        args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: 끊겼다\n", timedOut: false } : run(args, call)
    )(fx.git.run.bind(fx.git))
    await judge()
    assert.equal(saved().entries[path].verdict, "keep", saved().entries[path].reasons.join())
    assert.equal(await notify([]), 0)
    ageTemps(true)
    assert.equal(await notify([]), 1)
  })

  test("유예만 기다리거나 지울 예정인 것, 주인이나 남김 표시가 있는 것은 알리지 않는다", async () => {
    temp("temp-clean")
    recordTemp(temp("temp-a"))
    world.locks.set(dirty("temp-held"), "보관")
    await judge()
    ageTemps()
    await judge()
    assert.equal(await notify([]), 0)
  })

  test("before-cleanup 이 거절해 지우지 못한 것은 하루 뒤 까닭과 함께 알린다", async () => {
    const path = recordTemp(temp("temp-a"))
    fx.prViews["7"] = { state: "MERGED" }
    hook("before-cleanup", 10, "배포 확인 전이다")
    await judge()
    await judge()
    const sent: Sent[] = []
    assert.equal(await notify(sent), 0)
    ageTemps()
    await judge()
    assert.equal(await notify(sent), 1)
    has(sent[0].text, "[지우려다 막혔다]")
    has(sent[0].text, `- ${path}`)
    has(sent[0].text, "저장소 핸들러 거부 (배포 확인 전이다)")
  })

  test("하루 넘게 사용 중인 것은 알린다", async () => {
    fx.held = [temp("temp-a")]
    await judge()
    ageTemps()
    await judge()
    const sent: Sent[] = []
    assert.equal(await notify(sent), 1)
    has(sent[0].text, "[사용 중이다]")
  })

  test("임시 워크트리는 ORPHAN-KEPT 에 넣지 않고, 알림에는 다음에 할 일이 있다", async () => {
    dirty("temp-a")
    await judge()
    ageTemps()
    assert.equal(await inWorld(() => sendOrphanNotice(fx.repo, "run_main", Date.now() + GRACE_MS, () => assert.fail("ORPHAN-KEPT 를 보냈다"))), 0)
    const next = noticeNext("TEMP-WORKTREE-KEPT", "임시 워크트리 1개") ?? ""
    for (const part of ["먼저 `orch cleanup discard --ended", "메인 세션이 목록을 읽고", "다시 만들 수 없는 파일이 있는 것은 버려도 되는지 사용자에게 묻는다", "버리기 명령으로 사라질 것을 보고"])
      has(next, part)
  })
})

describe("읽지 못한 띄우기 기록이 있을 때의 알림", () => {
  test("살아 있는 worker 의 것일 수 있어 버리는 명령을 적지 않는다", async () => {
    const path = dirty("temp-a")
    await judge()
    ageTemps()
    await judge()
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_live", terminal: null, worktree: path, run: null, spec: null }))
    breakLaunch("ctx_live")
    const sent: Sent[] = []
    assert.equal(await notify(sent), 1)
    has(sent[0].text, path)
    lacks(sent[0].text, "cleanup discard")
  })
})

describe("REQ13: 임시 워크트리를 버리는 명령", () => {
  async function discard(...argv: string[]): Promise<{ code: number; out: string }> {
    save()
    const done = await callIn(DISCARD, [...argv, "--repo", fx.repo])
    return { code: done.status, out: `${done.stdout}${done.stderr}` }
  }
  // 미리 보고 그 지문으로 버린다. 미리 보기의 출력을 돌려준다
  async function thrown(path: string): Promise<string> {
    const { code, out } = await discard(path)
    assert.equal(code, 0, out)
    exists(path, out)
    const done = await discard(path, "--confirm", /--confirm ([0-9a-f]{16})/.exec(out)?.[1] ?? assert.fail(out))
    assert.equal(done.code, 0, done.out)
    gone(path, done.out)
    return out
  }

  test("원격에 없는 커밋과 커밋 안 된 파일을 보이고, 확인하면 워크트리와 기록만 지운다. 알린 시각은 남는다", async () => {
    const path = recordTemp(temp("temp-a"))
    fx.prViews["7"] = { state: "MERGED" }
    const sha = commitIn(path)
    writeFileSync(join(path, "note.txt"), "x")
    await judge()
    ageTemps()
    assert.equal(await notify([]), 1)
    const before = [...branches()]
    hook("before-cleanup", 0)
    const out = await thrown(path)
    for (const part of [`${path} (임시 워크트리, 합쳐 보기)`, "원격에 없는 커밋 1개", "mine.txt", "note.txt"]) has(out, part)
    assert.deepEqual([...branches()], before)
    const event = JSON.parse(readFileSync(fx.hookLog, "utf8").trim())
    assert.deepEqual([event.worktree, event.branch], [path, ""])
    assert.equal(
      inWorld(() => readTempRecord(fx.repo, "a")),
      "none",
    )
    assert.deepEqual(saved().entries, {})
    assert.ok(saved().temp_notified_at)
    const history = inWorld(() => stateFile(fx.repo, "orphan-history.jsonl").read((file) => readFileSync(file, "utf8")))
    has(history, sha)
  })

  for (const [what, make, reason] of [
    ["reflog 가 비었어도", (path: string) => emptyReflog(path), /reflog/],
    ["생성 기록이 깨졌어도", (path: string) => (recordTemp(path), breakTempRecord()), /a\.json/],
    ["표식만 남았어도", (path: string) => (recordTemp(path), dropTempRecordFile()), /표식만 있고/],
  ] as const) {
    test(`${what} 그 사실을 보이고 확인을 받아 지운다`, async () => {
      const path = temp("temp-a")
      make(path)
      const out = await thrown(path)
      assert.match(out, /확인할 수 없는 것: /)
      assert.match(out, reason)
    })
  }

  test("전용 폴더 밖의 것과, 원격에서 사라진 커밋이 옛 추적 브랜치에만 있는 것도 보고 버릴 수 있다", async () => {
    const path = plainTemp(join(fx.tmp, "elsewhere", "x"))
    const sha = commitIn(path)
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/gone", sha)
    has(await thrown(path), "원격에 없는 커밋 1개")
    assert.equal(git("-C", fx.repo, "rev-parse", "refs/remotes/origin/gone"), sha)
  })

  test("생성 기록의 PR 이 열려 있거나 조회하지 못했거나, 원격을 받지 못했거나, 쓰는 프로세스가 있으면 거부한다", async () => {
    const path = recordTemp(temp("temp-a"))
    const refused = async (reason: string) => {
      const { code, out } = await discard(path)
      assert.equal(code, 1, out)
      has(out, "거부:")
      has(out, reason)
      lacks(out, "--confirm")
      exists(path, out)
    }
    await refused("PR #7 이 열려 있다")
    delete fx.prViews["7"]
    await refused("PR #7 조회 실패")
    fx.prViews["7"] = { state: "MERGED" }
    fx.held = [path]
    await refused("그 경로를 쓰는 프로세스")
    fx.held = []
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("fetch") ? { code: 128, stdout: "", stderr: "fatal: 끊겼다\n", timedOut: false } : run.call(fx.git, args, call))
    await refused("받지 못했다")
  })

  test("reflog 가 비었어도 다른 조건을 확인하지 못했으면 거부한다", async () => {
    const path = temp("temp-a")
    emptyReflog(path)
    fx.scope = "bound"
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    lacks(out, "--confirm")
  })

  test("미리 본 뒤 커밋했으면 지우지 않는다", async () => {
    const path = temp("temp-a")
    const { out } = await discard(path)
    commitIn(path)
    const done = await discard(path, "--confirm", /--confirm ([0-9a-f]{16})/.exec(out)![1])
    assert.equal(done.code, 1, done.out)
    has(done.out, "내용이 바뀌었다")
    exists(path, done.out)
  })

  // 미리 보기의 지문으로 확인한다. 거부해야 하는 경우에 쓴다
  async function confirmed(path: string, preview: string): Promise<string> {
    const { code, out } = await discard(path, "--confirm", /--confirm ([0-9a-f]{16})/.exec(preview)?.[1] ?? assert.fail(preview))
    assert.equal(code, 1, out)
    exists(path, out)
    return out
  }

  test("미리 본 뒤 원격 브랜치가 지워져 되찾을 수 없는 커밋이 생겼으면 지우지 않는다", async () => {
    const path = temp("temp-a")
    git("-C", path, "push", "-q", "origin", `${commitIn(path)}:refs/heads/theirs`)
    const { out } = await discard(path)
    lacks(out, "원격에 없는 커밋")
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "theirs")
    has(await confirmed(path, out), "내용이 바뀌었다")
    has(await thrown(path), "원격에 없는 커밋 1개")
  })

  test("worker 가 브랜치를 놓은 워크트리는 미리 본 뒤 그 브랜치의 PR 이 다시 열렸으면 지우지 않는다", async () => {
    const path = worktree("feat-w")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_w", terminal: null, worktree: path, run: null, branch: "feat-w" }))
    fx.prs["feat-w"] = ["CLOSED", head]
    const { out } = await discard(path)
    // 60초 캐시에는 CLOSED 가 남고, 캐시 없는 조회만 열린 것을 본다
    fx.lateOpen = ["feat-w"]
    has(await confirmed(path, out), "열린 PR 이 있다: feat-w")
  })

  test("멈춘 rebase 가 치워 둔 변경의 파일을 보이고, 미리 본 뒤 달라졌으면 지우지 않는다", async () => {
    const path = temp("temp-a")
    // autostash 는 부모가 HEAD 와 index 인 커밋이다. staged.txt 는 index 에만 있다
    const base = git("-C", path, "rev-parse", "HEAD")
    const index = commitIn(path, "staged.txt")
    git("-C", path, "checkout", "-q", "--detach", base)
    const tree = git("-C", path, "rev-parse", `${commitIn(path, "draft.txt")}^{tree}`)
    git("-C", path, "checkout", "-q", "--detach", base)
    const stash = git("-C", path, "commit-tree", tree, "-p", base, "-p", index, "-m", "autostash")
    const dir = join(git("-C", path, "rev-parse", "--absolute-git-dir"), "rebase-merge")
    mkdirSync(dir)
    const { out } = await discard(path)
    writeFileSync(join(dir, "autostash"), `${stash}\n`)
    has(await confirmed(path, out), "내용이 바뀌었다")
    const again = (await discard(path)).out
    has(again, `멈춘 작업이 치워 둔 변경: autostash ${stash}\n치워 둔 파일 2개:\n  draft.txt\n  staged.txt`)
  })

  for (const [name, head] of [
    ["cherry-pick", "CHERRY_PICK_HEAD"],
    ["revert", "REVERT_HEAD"],
  ]) {
    test(`멈춘 ${name} 의 차례를 보이고, 미리 본 뒤 멈췄거나 차례가 달라졌으면 지우지 않는다`, async () => {
      const path = temp("temp-a")
      const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
      const verb = name === "revert" ? "revert" : "pick"
      const { out } = await discard(path)
      writeFileSync(join(dir, head), `${"a".repeat(40)}\n`)
      has(await confirmed(path, out), "내용이 바뀌었다")
      const one = (await discard(path)).out
      has(one, `남은 작업: 진행 중인 ${name}\n멈춘 ${name} 의 차례 1개:\n  ${verb} ${"a".repeat(40)}`)
      mkdirSync(join(dir, "sequencer"))
      writeFileSync(join(dir, "sequencer", "todo"), `${verb} aaa 하나\n${verb} bbb 둘\n`)
      has(await confirmed(path, one), "내용이 바뀌었다")
      has(await thrown(path), `멈춘 ${name} 의 차례 2개:\n  ${verb} aaa 하나\n  ${verb} bbb 둘`)
    })
  }

  test("rebase 를 멈춘 사이에 한 cherry-pick 도 차례를 보이고 옛 확인값을 거부한다. rebase 가 스스로 둔 표시는 아니다", async () => {
    const path = temp("temp-a")
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    mkdirSync(join(dir, "rebase-merge"))
    for (const file of ["REBASE_HEAD", "CHERRY_PICK_HEAD"]) writeFileSync(join(dir, file), `${"b".repeat(40)}\n`)
    const { out } = await discard(path)
    has(out, "남은 작업: 진행 중인 rebase")
    lacks(out, "의 차례")
    writeFileSync(join(dir, "CHERRY_PICK_HEAD"), `${"a".repeat(40)}\n`)
    has(await confirmed(path, out), "내용이 바뀌었다")
    const one = (await discard(path)).out
    has(one, `남은 작업: 진행 중인 rebase\n멈춘 cherry-pick 의 차례 1개:\n  pick ${"a".repeat(40)}`)
    mkdirSync(join(dir, "sequencer"))
    writeFileSync(join(dir, "sequencer", "todo"), "pick aaa 하나\npick bbb 둘\n")
    has(await confirmed(path, one), "내용이 바뀌었다")
  })

  test("미리 본 뒤 이름으로 버리는 폴더가 생겼으면 지우지 않고 다시 보인다", async () => {
    const path = temp("temp-a")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), "node_modules/\n")
    const { out } = await discard(path)
    mkdirSync(join(path, "node_modules"))
    writeFileSync(join(path, "node_modules", "a.js"), "x")
    has(await confirmed(path, out), "내용이 바뀌었다")
    has(await thrown(path), "다시 만들 수 있어 버리는 폴더: node_modules/")
  })

  test("치워 둔 변경이나 reflog 를 읽지 못하면, 남은 작업이 함께 있어도 거부한다", async () => {
    const path = temp("temp-a")
    writeFileSync(join(path, "note.txt"), "x")
    const stash = join(git("-C", path, "rev-parse", "--absolute-git-dir"), "rebase-merge", "autostash")
    // 파일 자리에 폴더가 있으면 읽지 못한다
    mkdirSync(stash, { recursive: true })
    const refused = async (reason: string) => {
      const { code, out } = await discard(path)
      assert.equal(code, 1, out)
      has(out, reason)
      lacks(out, "--confirm")
    }
    await refused("autostash)을 읽지 못했다")
    rmdirSync(stash)
    commitIn(path)
    const run = fx.git.run
    fx.git.run = (args, call) => (args.includes("reflog") ? { code: 128, stdout: "", stderr: "fatal: 읽기 오류\n", timedOut: false } : run.call(fx.git, args, call))
    await refused("reflog)을 읽지 못했다")
  })

  test("생성 기록을 지금 읽지 못하면 표식만 남은 것으로 보지 않고 거부한다", async () => {
    const path = recordTemp(temp("temp-a"))
    // 폴더 자리에 파일이 있으면 읽기가 ENOENT 가 아닌 오류로 실패한다
    dropTempRecordFile()
    inWorld(() => stateFile(fx.repo, "temp-worktrees").write((dir) => (rmdirSync(dir), writeFileSync(dir, ""))))
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "생성 기록을 읽지 못했다")
    lacks(out, "--confirm")
  })

  test("빈 셸 터미널만 있으면 닫고 지운다", async () => {
    const path = temp("temp-a")
    const shell = idleShell(path)
    fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt: Date.now() - 2 * 60 * 60 * 1000 }]
    fx.processes = shell.processes
    await thrown(path)
    has(calls(), "terminal close")
  })

  test("리뷰와 검증 worker 의 워크트리는 정리가 맡으므로 거부한다", async () => {
    const path = finishedVerify(join(fx.wts, "by-worker"))
    const { code, out } = await discard(path)
    assert.equal(code, 1, out)
    has(out, "orch cleanup sweep 이 지운다")
    exists(path, out)
  })
})
