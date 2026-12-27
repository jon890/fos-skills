// 임시 워크트리(브랜치 없는 워크트리에서 리뷰와 검증 워크트리를 뺀 것)의 판정과 기록.
// 설계 docs/features/orch/orphan-cleanup/design.md 의 「확인할 예외」 가운데 임시 워크트리의 REQ10, REQ11 과 REQ12 를 정리 명령으로 본다.
// 커밋 하나하나의 확인은 lib/cleanup/temp-commits.spec.ts 가, 알림은 cleanup/temp-worktree-kept.spec.ts 가 본다.

import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { beforeEach, describe, mock } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { branches, exists, finishedVerify, freshGoneBranch, fx, git, has, inWorld, lacks, runSweep, worktree, type Row } from "../../../tests/fixtures/cleanup-sweep.ts"
import { CleanupGitHub } from "../../../tests/fixtures/cleanup-github.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { ageTemps, answerNotPushed, breakTempRecord, commitIn, dropTempRecordFile, emptyReflog, orphanConfig, plainTemp, recordTemp } from "../../../tests/fixtures/temp-worktrees.ts"
import { recordDispatchLink } from "../../lib/board/dispatch-links.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import { GRACE_MS, loadEntries } from "../../lib/cleanup/orphan-record.ts"
import type { Entry } from "../../lib/cleanup/orphans.schema.ts"
import { readTempRecord, writeTempRecord } from "../../lib/cleanup/temp-records.ts"
import type { TempRecord } from "../../lib/cleanup/temp-worktrees.schema.ts"
import { writeVerifyRecord } from "../../lib/cleanup/verify-records.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { stateFile } from "../../lib/state-layout.ts"

const PATH = () => join(fx.wts, "temp-a")
let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["7"] = { state: "OPEN" }
  answerNotPushed()
  // 판정과 기록만 본다. 지우는 것은 orphan-delete.spec.ts 가 본다
  orphanConfig({ delete: false })
})

const entries = () => inWorld(() => loadEntries(fx.repo))

// 정리를 한 번 돌린 뒤의 항목. 항목이 없으면 주인이나 표시가 있거나 이 판정의 대상이 아니다
async function judge(path = PATH()): Promise<Entry | undefined> {
  await runSweep(["--orphans", "--apply"])
  exists(path)
  return entries()[path]
}

async function kept(path = PATH()): Promise<Entry> {
  const entry = await judge(path)
  assert.ok(entry?.temp, `임시 워크트리의 항목이 없다: ${JSON.stringify(entry)}`)
  return entry
}

// 하루가 지난 뒤의 판정
async function later(path = PATH()): Promise<Entry | undefined> {
  await judge(path)
  ageTemps()
  return judge(path)
}

const why = (entry: Entry | undefined) => entry?.reasons.join(" / ") ?? "항목 없음"

function row(dispatch: string, over: Row = {}): Row {
  return {
    dispatchId: dispatch,
    dispatchStatus: "failed",
    workerState: "abandoned",
    runId: "run_a",
    resource: { worktreeId: "x::/elsewhere" },
    projection: { stage: { detail: "terminal_missing" } },
    ...over,
  }
}

const working: Row = { dispatchStatus: "dispatched", workerState: "working", projection: {} }

// 원격 브랜치 theirs 에 올린 남의 커밋
function theirs(): string {
  const sha = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "남의 커밋")
  git("-C", fx.repo, "push", "-q", "origin", `${sha}:refs/heads/theirs`)
  return sha
}

describe("REQ10: 생성 기록이 있는 임시 워크트리", () => {
  test("PR 이 열려 있으면 주인이 있는 것이고, 닫히거나 머지되면 하루를 기다리지 않고 지울 예정으로 적는다", async () => {
    recordTemp(plainTemp())
    assert.equal(await judge(), undefined)
    for (const state of ["CLOSED", "MERGED"]) {
      fx.prViews["7"] = { state }
      const entry = await kept()
      assert.equal(entry.verdict, "delete", why(entry))
      assert.ok(entry.would_delete_at, state)
      assert.deepEqual([entry.temp?.run, entry.temp?.reason, entry.temp?.why], ["run_maker", "합쳐 보기", null])
      fx.prViews["7"] = { state: "OPEN" }
      assert.equal(await judge(), undefined, "다시 열리면 주인이 있는 것이다")
    }
  })

  test("PR 상태를 조회하지 못하면 하루가 지나도 남긴다", async () => {
    recordTemp(plainTemp())
    delete fx.prViews["7"]
    const entry = await later()
    assert.equal(entry?.verdict, "keep")
    assert.match(why(entry), /PR #7 조회 실패/)
    assert.equal(entry?.would_delete_at, undefined)
  })

  test("PR 이 닫혔어도 커밋 안 된 변경이 있으면 알릴 것으로, 도는 프로세스가 있으면 사용 중으로 남긴다", async () => {
    const path = recordTemp(plainTemp())
    fx.prViews["7"] = { state: "CLOSED" }
    writeFileSync(join(path, "note.txt"), "x")
    const dirty = await kept()
    assert.deepEqual([dirty.verdict, dirty.temp?.why], ["notify", "work"])
    git("-C", path, "add", "-A")
    git("-C", path, "reset", "-q", "--hard")
    fx.held = [path]
    const busy = await kept()
    assert.deepEqual([busy.verdict, busy.temp?.why], ["keep", "busy"], why(busy))
  })

  test("dispatch 가 살아 있거나 끊긴 것인지 모르면 주인이고, completed 면 바로, 끊김이나 포기면 하루 뒤에 지울 예정이다", async () => {
    recordTemp(plainTemp(), { dispatch: "ctx_1" })
    fx.allWorkers = [row("ctx_1", working)]
    assert.equal(await judge(), undefined)
    fx.allWorkers = [row("ctx_1", { projection: {} })]
    assert.equal(await later(), undefined)
    fx.allWorkers = [row("ctx_1", { dispatchStatus: "completed", workerState: "succeeded", projection: {} })]
    assert.ok((await kept()).would_delete_at)
    fx.allWorkers = [row("ctx_1", working)]
    await judge()
    for (const ended of [[row("ctx_1")], []]) {
      fx.allWorkers = ended
      const first = await kept()
      assert.equal(first.verdict, "delete", why(first))
      assert.equal(first.would_delete_at, undefined, "곧 이어 띄울 수 있어 하루를 기다린다")
    }
    ageTemps()
    assert.ok((await kept()).would_delete_at)
  })

  for (const [ending, until] of Object.entries({ "PR 이 머지됐어도": { pr: 7 }, "dispatch 가 completed 여도": { dispatch: "ctx_made" } })) {
    test(`${ending}, 그 자리의 다른 dispatch 가 끊기거나 실패, 포기로 닫혔으면 처음 본 때부터 하루를 기다린다`, async () => {
      const here = (dispatch: string, over: Row = {}) => row(dispatch, { resource: { worktreeId: `x::${PATH()}` }, ...over })
      const completed = { dispatchStatus: "completed", workerState: "succeeded", projection: {} }
      fx.prViews["7"] = { state: "MERGED" }
      const path = recordTemp(plainTemp(), until)
      const made = row("ctx_made", completed)
      fx.allWorkers = [made, here("ctx_ok", completed)]
      assert.ok((await kept()).would_delete_at, "끝난 worker 만 있으면 기다리지 않는다")
      for (const detail of ["terminal_missing", "process_exited", "settled", "process_stopped", "abandoned"]) {
        ageTemps()
        fx.allWorkers = [here(`ctx_${detail}`, { workerState: "stopped", projection: { stage: { detail } } }), made]
        const first = await kept()
        assert.deepEqual([first.verdict, first.would_delete_at], ["delete", undefined], detail)
        assert.equal((await kept()).would_delete_at, undefined, "하루가 지나기 전에는 다시 봐도 같다")
        ageTemps()
        assert.ok((await kept()).would_delete_at, detail)
      }
      // 띄운 기록은 있는데 Orca 목록에 없는 것도 끝난 것인지 모른다
      fx.allWorkers = [made]
      inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_gone", terminal: null, worktree: path, run: null, branch: "" }))
      assert.equal((await kept()).would_delete_at, undefined)
    })
  }

  test("끊긴 dispatch 를 새 dispatch 가 이어받아 completed 로 끝났으면 기다리지 않고, 이어받은 것도 끊겼으면 기다린다", async () => {
    recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    const here = (dispatch: string, over: Row = {}) => row(dispatch, { resource: { worktreeId: `x::${PATH()}` }, ...over })
    inWorld(() => recordDispatchLink(fx.repo, "ctx_1", "ctx_2"))
    fx.allWorkers = [here("ctx_2", { dispatchStatus: "completed", workerState: "succeeded", projection: {} }), here("ctx_1")]
    assert.ok((await kept()).would_delete_at)
    fx.allWorkers = [here("ctx_2"), here("ctx_1")]
    assert.equal((await kept()).would_delete_at, undefined)
    fx.allWorkers = []
    assert.equal((await kept()).would_delete_at, undefined, "목록에서 사라진 것은 이어받아 끝난 것이 아니다")
    fx.allWorkers = [here("ctx_2", working), here("ctx_1")]
    assert.equal(await judge(), undefined, "살아 있으면 주인이다")
  })

  test("이어 띄운 기록을 읽지 못하면 끊긴 dispatch 를 이어받아 끝난 것으로 보지 않는다", async () => {
    recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    fx.allWorkers = [row("ctx_1", { resource: { worktreeId: `x::${PATH()}` } })]
    inWorld(() => stateFile(fx.repo, "dispatch-links.jsonl").write((file) => writeFileSync(file, '{"before":"ctx_1","after":')))
    const entry = await kept()
    assert.deepEqual([entry.verdict, entry.would_delete_at], ["delete", undefined], why(entry))
  })

  test("이어 띄운 dispatch 가 살아 있으면 하루가 지나도 남기고, 이어 띄운 기록을 읽지 못하면 모름이다", async () => {
    recordTemp(plainTemp(), { dispatch: "ctx_1" })
    fx.allWorkers = [row("ctx_1"), row("ctx_2"), row("ctx_3", working)]
    inWorld(() => {
      recordDispatchLink(fx.repo, "ctx_1", "ctx_2")
      recordDispatchLink(fx.repo, "ctx_2", "ctx_3")
    })
    assert.equal(await later(), undefined)
    inWorld(() => stateFile(fx.repo, "dispatch-links.jsonl").write((file) => writeFileSync(file, '{"before":"ctx_1","after":')))
    const entry = await later()
    assert.equal(entry?.verdict, "keep")
    assert.match(why(entry), /이어 띄운 기록을 읽지 못했다/)
  })

  test("worker 목록을 읽지 못하면 dispatch 가 끝났다고 보지 않는다", async () => {
    recordTemp(plainTemp(), { dispatch: "ctx_1" })
    fx.scope = "bound"
    const entry = await later()
    assert.equal(entry?.verdict, "keep", why(entry))
  })

  test("기록이 있는 자리에 같은 커밋으로 명령 없이 다시 만든 것은 기록 없이 만든 것으로 본다", async () => {
    const path = recordTemp(plainTemp())
    git("-C", fx.repo, "worktree", "remove", path)
    plainTemp(path)
    const entry = await kept()
    assert.deepEqual([entry.verdict, entry.temp?.reason, entry.would_delete_at], ["delete", null, undefined], why(entry))
    ageTemps()
    assert.ok((await kept()).would_delete_at)
  })

  test("저장소를 옮겨 기록의 경로가 달라져도 PR 이 열려 있으면 남기고, 정리가 지금 경로를 적는다", async () => {
    recordTemp(plainTemp(), { pr: 7 }, { path: "/moved/away/temp-a" })
    assert.equal(await later(), undefined)
    const record = inWorld(() => readTempRecord(fx.repo, "a"))
    assert.equal(typeof record === "string" ? record : record.path, PATH())
  })

  test("워크트리가 사라지면 정리가 생성 기록을 지우고, 미리 보기와 Run 범위의 정리는 두고 본다", async () => {
    git("-C", fx.repo, "worktree", "remove", recordTemp(plainTemp()))
    has(await runSweep(), "임시 워크트리 기록을 지울 것 a")
    assert.notEqual(
      inWorld(() => readTempRecord(fx.repo, "a")),
      "none",
    )
    has(await runSweep(["--apply"]), "임시 워크트리 기록 정리 a: 워크트리가 없다")
    assert.equal(
      inWorld(() => readTempRecord(fx.repo, "a")),
      "none",
    )
  })

  test("PR 이 열려 있는 동안 reflog 가 비어도 주인이 있는 것이다", async () => {
    recordTemp(plainTemp())
    emptyReflog(PATH())
    assert.equal(await later(), undefined)
  })

  test("브랜치를 만들어도 PR 이 열려 있으면 --orphans 도, 머지된 것을 바로 지우는 정리도 남긴다", async () => {
    const path = recordTemp(freshGoneBranch("feat-a"))
    const out = await runSweep(["--orphans", "--apply"])
    exists(path, out)
    assert.ok(branches().has("feat-a"), out)
    has(out, `남김 ${path}: 생성 기록의 PR #7 이 열려 있다`)
    assert.equal(entries()[path], undefined)
    delete fx.prViews["7"]
    exists(path, await runSweep(["--orphans", "--apply"]))
    assert.equal(entries()[path].verdict, "keep")
    fx.prViews["7"] = { state: "MERGED" }
    assert.ok(!(await runSweep(["--orphans", "--apply"])).includes(`남김 ${path}: 생성 기록`))
  })
})

describe("REQ11: 명령 없이 만든 임시 워크트리", () => {
  test("낡은 검증 기록이 있는 자리를 worker 목록 조회 실패 때문에 대상에서 빼 시각을 잃지 않는다", async () => {
    const path = plainTemp(join(fx.wts, "x-reused"))
    inWorld(() => writeVerifyRecord(fx.repo, { name: "added", path, sha: git("-C", path, "rev-parse", "HEAD"), at: new Date().toISOString(), session: null }))
    fx.allWorkers = [
      { dispatchId: "ctx_1", dispatchStatus: "failed", workerState: "stopped", runId: "r", resource: { worktreeId: `x::${path}` }, projection: { stage: { detail: "process_stopped" } } },
    ]
    const before = (await kept(path)).temp!
    fx.scope = "bound"
    const after = await kept(path)
    assert.deepEqual([after.temp?.unowned_since, after.temp?.used_at], [before.unowned_since, before.used_at])
    assert.match(after.reasons.join(), /어떤 워크트리인지 확인하지 못했다/)
  })

  test("하루 동안 쓰지 않았고 잃을 것이 없으면 지울 예정이다", async () => {
    plainTemp()
    const first = await kept()
    assert.deepEqual([first.verdict, first.branch, first.first_seen, first.would_delete_at], ["delete", "", undefined, undefined], why(first))
    ageTemps()
    assert.ok((await kept()).would_delete_at)
  })

  test("다른 커밋으로 옮겼다 돌아왔으면 그때부터 하루를 센다", async () => {
    const path = plainTemp()
    const start = git("-C", path, "rev-parse", "HEAD")
    await judge()
    ageTemps()
    // reflog 의 시각은 초 단위라 같은 초에 돌아오면 마지막 줄이 같다
    for (const [i, ref] of [theirs(), start].entries()) {
      const env = { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 10 + i} +0000` }
      assert.equal(fx.git.run(["-C", path, "checkout", "-q", "--detach", ref], { env }).code, 0)
    }
    const entry = await kept()
    assert.deepEqual([entry.verdict, entry.would_delete_at], ["delete", undefined], why(entry))
    assert.ok(Date.now() - Date.parse(entry.temp!.used_at!) < 60_000)
    assert.ok(Date.now() - Date.parse(entry.temp!.unowned_since) > GRACE_MS, "알림에 넣을 때는 되돌리지 않는다")
  })

  test("남김 표시를 풀면 그때부터 하루를 센다", async () => {
    const path = plainTemp()
    await judge()
    ageTemps()
    world.locks.set(path, "보관")
    assert.equal(await judge(), undefined)
    world.locks.delete(path)
    const entry = await kept()
    assert.equal(entry.would_delete_at, undefined)
    assert.ok(Date.now() - Date.parse(entry.temp!.used_at!) < 60_000)
  })

  test("프로세스가 돌고 Docker 조회는 실패한 차례도 쓴 때로 센다", async () => {
    const path = plainTemp()
    git("-C", path, "push", "-q", "origin", `${commitIn(path, "compose.yml")}:refs/heads/theirs`)
    await judge()
    ageTemps()
    fx.held = [path]
    fx.answers.set(join(fx.bin, "docker"), () => ({ code: 1, stdout: "", stderr: "daemon 이 없다", timedOut: false }))
    const entry = await kept()
    assert.equal(entry.verdict, "keep", why(entry))
    assert.match(why(entry), /Docker/i)
    assert.ok(Date.now() - Date.parse(entry.temp!.used_at!) < 60_000)
  })

  test("멈춘 rebase, git am, bisect, 커밋하지 않은 merge 가 있으면 상태가 깨끗해도 남은 작업이다", async () => {
    const path = plainTemp()
    const dir = git("-C", path, "rev-parse", "--absolute-git-dir")
    for (const [file, name] of [
      ["rebase-merge/head-name", "rebase"],
      ["rebase-apply/applying", "git am"],
      ["BISECT_LOG", "bisect"],
      ["MERGE_HEAD", "merge"],
    ]) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      writeFileSync(join(dir, file), "x")
      const entry = await later()
      assert.deepEqual([entry?.verdict, entry?.temp?.why], ["notify", "work"], name)
      assert.match(why(entry), new RegExp(`진행 중인 ${name}`))
      rmSync(join(dir, file.split("/")[0]), { recursive: true })
    }
  })

  for (const name of ["cherry-pick", "revert"]) {
    test(`${name} 이 멈춰 있으면 커밋 하나든 여러 개든, 차례 하나를 커밋한 뒤든, 상태가 깨끗해도 남은 작업이다`, async () => {
      const dir = git("-C", plainTemp(), "rev-parse", "--absolute-git-dir")
      const head = join(dir, name === "revert" ? "REVERT_HEAD" : "CHERRY_PICK_HEAD")
      const verb = name === "revert" ? "revert" : "pick"
      const several = () => (mkdirSync(join(dir, "sequencer")), writeFileSync(join(dir, "sequencer", "todo"), `${verb} aaa 하나\n${verb} bbb 둘\n`))
      const single = () => writeFileSync(head, `${"a".repeat(40)}\n`)
      for (const [what, stop] of Object.entries({ "커밋 하나": single, "여러 개": () => (single(), several()), "하나를 커밋한 뒤": several })) {
        stop()
        const entry = await later()
        assert.deepEqual([entry?.verdict, entry?.temp?.why, entry?.would_delete_at], ["notify", "work", undefined], what)
        assert.match(why(entry), new RegExp(`진행 중인 ${name}`))
        for (const file of [head, join(dir, "sequencer")]) rmSync(file, { recursive: true, force: true })
      }
    })
  }

  test("reftable 저장소처럼 멈춘 커밋이 파일로 없어도 남은 작업이고, 읽지 못하면 모름이다. 브랜치 워크트리도 같다", async () => {
    const paths = [plainTemp(), worktree("feat-b", { commits: 0, push: false })]
    const run = fx.git.run
    for (const [name, work] of [
      ["CHERRY_PICK_HEAD", "cherry-pick"],
      ["REVERT_HEAD", "revert"],
    ]) {
      const answered = async (code: number, stdout: string) => {
        fx.git.run = (args, call) => (args.includes("--verify") && args.includes(name) ? { code, stdout, stderr: "", timedOut: false } : run.call(fx.git, args, call))
        await runSweep(["--orphans", "--apply"])
        return paths.map((path) => entries()[path])
      }
      for (const entry of await answered(0, `${"a".repeat(40)}\n`)) {
        assert.equal(entry.verdict, "notify", why(entry))
        assert.match(why(entry), new RegExp(`진행 중인 ${work}`))
      }
      for (const entry of await answered(128, "")) {
        assert.equal(entry.verdict, "keep", why(entry))
        assert.match(why(entry), new RegExp(`${name}\\)을 읽지 못했다`))
      }
      // 브랜치 워크트리에 멈춘 bisect 나 merge 가 함께 있어도 읽지 못한 것을 버리지 않는다
      for (const file of ["BISECT_LOG", "MERGE_HEAD"]) {
        const other = join(git("-C", paths[1], "rev-parse", "--absolute-git-dir"), file)
        writeFileSync(other, "x")
        const entry = (await answered(128, ""))[1]
        assert.equal(entry.verdict, "keep", `${file} ${why(entry)}`)
        rmSync(other)
      }
      for (const entry of await answered(1, "")) assert.equal(entry.verdict, "delete", why(entry))
    }
  })

  test("reftable 저장소처럼 merge 가 치워 둔 변경이 파일로 없어도 남은 작업이고, 읽지 못하면 모름이다. 브랜치 워크트리도 같다", async () => {
    // `git merge --squash --autostash` 를 한쪽으로 풀면 상태가 깨끗하고 MERGE_HEAD 도 없다
    const paths = [plainTemp(), worktree("feat-b", { commits: 0, push: false })]
    const run = fx.git.run
    const answered = async (code: number, fullName = "MERGE_AUTOSTASH\n") => {
      fx.git.run = (args, call) => {
        if (args.at(-1) !== "MERGE_AUTOSTASH") return run.call(fx.git, args, call)
        return { code, stdout: code ? "" : args.includes("--verify") ? `${"a".repeat(40)}\n` : fullName, stderr: "", timedOut: false }
      }
      await runSweep(["--orphans", "--apply"])
      return paths.map((path) => entries()[path])
    }
    for (const entry of await answered(0)) assert.deepEqual([entry.verdict, entry.reasons], ["notify", ["진행 중인 merge"]])
    for (const entry of await answered(128)) {
      assert.equal(entry.verdict, "keep", why(entry))
      assert.match(why(entry), /MERGE_AUTOSTASH\)을 읽지 못했다/)
    }
    const none = await answered(1)
    for (const entry of none) assert.equal(entry.verdict, "delete", why(entry))
    // 이름이 같은 태그는 치워 둔 변경이 아니다. 지문도 그대로라 세던 유예가 이어진다
    const tagged = await answered(0, "refs/tags/MERGE_AUTOSTASH\n")
    assert.deepEqual(
      tagged.map((entry) => [entry.verdict, entry.fingerprint]),
      none.map((entry) => ["delete", entry.fingerprint]),
    )
  })

  test("충돌로 멈춘 git notes merge 가 있으면 남은 작업이고, 끝낸 뒤 남는 빈 폴더는 세지 않는다. 브랜치 워크트리도 같다", async () => {
    const paths = [plainTemp(), worktree("feat-n", { commits: 0, push: false })]
    const trees = paths.map((path) => join(git("-C", path, "rev-parse", "--absolute-git-dir"), "NOTES_MERGE_WORKTREE"))
    const run = fx.git.run
    // NOTES_MERGE_REF 는 reftable 저장소에서 파일로 없다. 끝난 merge 에서는 종료 코드 1 이다
    const judged = async (code: number) => {
      fx.git.run = (args, call) => (args.at(-1) === "NOTES_MERGE_REF" ? { code, stdout: code ? "" : "refs/notes/commits\n", stderr: "", timedOut: false } : run.call(fx.git, args, call))
      await runSweep(["--orphans", "--apply"])
      return paths.map((path) => entries()[path])
    }
    const seen = (list: Entry[]) => list.map((entry) => [entry.verdict, entry.fingerprint])
    const none = await judged(1)
    for (const entry of none) assert.equal(entry.verdict, "delete", why(entry))
    for (const tree of trees) mkdirSync(tree)
    assert.deepEqual(seen(await judged(1)), seen(none))
    // 푼 노트를 모두 지워 폴더가 비었어도 끝내지 않았으면 센다
    for (const entry of await judged(0)) assert.deepEqual([entry.verdict, entry.reasons], ["notify", ["진행 중인 git notes merge"]])
    for (const entry of await judged(128)) {
      assert.equal(entry.verdict, "keep", why(entry))
      assert.match(why(entry), /멈춘 git notes merge 가 있는지 확인하지 못했다/)
    }
    for (const tree of trees) writeFileSync(join(tree, "1".repeat(40)), "푼 노트")
    for (const entry of await judged(1)) assert.deepEqual([entry.verdict, entry.reasons], ["notify", ["진행 중인 git notes merge"]])
    // 다른 작업과 함께 멈췄으면 둘 다 알린다
    for (const tree of trees) writeFileSync(join(dirname(tree), "BISECT_LOG"), "x")
    for (const entry of await judged(1)) assert.deepEqual(entry.reasons, ["진행 중인 bisect, git notes merge"])
    // 읽지 못해도 커밋 안 된 변경이 있다는 판정은 그대로다
    for (const tree of trees) rmSync(join(dirname(tree), "BISECT_LOG"))
    for (const path of paths) writeFileSync(join(path, "draft.txt"), "x")
    for (const entry of await judged(128)) assert.deepEqual([entry.verdict, entry.reasons], ["notify", ["커밋 안 된 변경 1개"]])
  })

  test("worker 가 브랜치를 놓고 끝난 워크트리는 그 브랜치의 PR 이 열려 있으면 남긴다", async () => {
    const path = worktree("feat-w")
    const head = git("-C", path, "rev-parse", "HEAD")
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    recordLaunch(fx.repo, { dispatch: "ctx_w", terminal: null, worktree: path, run: null, branch: "feat-w" })
    fx.prs["feat-w"] = ["OPEN", head]
    await runSweep(["--orphans", "--apply"])
    assert.equal(entries()[path], undefined)
    fx.ghFail = true
    const unread = await judge(path)
    assert.equal(unread?.verdict, "keep", why(unread))
  })

  test("리뷰와 검증 worker 의 워크트리, 기록이 있는 검증 워크트리는 판정하지 않는다", async () => {
    const verify = finishedVerify(join(fx.wts, "by-worker"))
    writeFileSync(join(verify, "note.txt"), "x")
    const added = plainTemp(join(fx.wts, "verify-added"))
    inWorld(() => writeVerifyRecord(fx.repo, { name: "added", path: added, sha: git("-C", added, "rev-parse", "HEAD"), at: new Date().toISOString(), session: null }))
    await runSweep(["--orphans", "--apply"])
    for (const path of [verify, added]) {
      exists(path)
      assert.equal(entries()[path], undefined)
    }
  })

  test("기록 없는 옛 verify- 워크트리도 같은 조건으로 보고, 로컬 커밋, 변경, 프로세스가 있으면 남긴다", async () => {
    const path = join(fx.wts, "verify-old")
    plainTemp(path)
    assert.ok((await later(path))?.would_delete_at)
    fx.held = [path]
    assert.equal((await judge(path))?.temp?.why, "busy")
    fx.held = []
    writeFileSync(join(path, "note.txt"), "x")
    assert.equal((await judge(path))?.temp?.why, "work")
    const sha = commitIn(path)
    const entry = await judge(path)
    assert.deepEqual([entry?.verdict, entry?.temp?.left], ["notify", [sha]], why(entry))
  })

  test("검증 기록이나 생성 기록의 파일이 깨졌거나 표식만 남았으면 기록이 없는 것으로 보지 않고 남긴다", async () => {
    const path = join(fx.wts, "verify-x")
    plainTemp(path)
    for (const name of ["x", "verify-x"]) {
      inWorld(() =>
        stateFile(fx.repo, "verify-worktrees", `${name}.json`).write((at) => {
          mkdirSync(dirname(at), { recursive: true })
          writeFileSync(at, "{")
        }),
      )
      const entry = await later(path)
      assert.equal(entry?.verdict, "keep", `${name} ${why(entry)}`)
      assert.match(entry!.stuck!.join(), new RegExp(`${name}\\.json`))
      inWorld(() => stateFile(fx.repo, "verify-worktrees", `${name}.json`).write((at) => rmSync(at)))
    }
    const made = recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    breakTempRecord()
    const broken = await later(made)
    assert.deepEqual([broken?.verdict, broken?.would_delete_at], ["keep", undefined])
    assert.match(broken!.stuck!.join(), /a\.json/)
    dropTempRecordFile()
    assert.match((await kept(made)).stuck!.join(), /표식만 있고/)
  })

  test("전용 폴더 밖의 것은 모두 통과해도 지울 예정으로 적지 않고 알릴 것으로 남긴다", async () => {
    const path = plainTemp(join(fx.tmp, "scratch", "verify-outside"))
    const entry = await later(path)
    assert.deepEqual([entry?.verdict, entry?.temp?.why, entry?.would_delete_at], ["notify", "outside", undefined], why(entry))
  })
})

describe("REQ12: 원격에 없는 커밋", () => {
  test("HEAD 를 옮겨 reflog 에만 남은 로컬 커밋이 있으면 남은 작업이고 그 커밋을 적는다", async () => {
    const path = plainTemp()
    const sha = commitIn(path)
    git("-C", path, "checkout", "-q", "--detach", "origin/main")
    const entry = await later()
    assert.deepEqual([entry?.verdict, entry?.temp?.why, entry?.temp?.left], ["notify", "work", [sha]], why(entry))
  })

  test("reflog 가 비었으면 거쳐 간 커밋을 몰라 남기고, 사람이 버릴 수 있는 모름으로 적는다", async () => {
    plainTemp()
    emptyReflog(PATH())
    const entry = await later()
    assert.deepEqual([entry?.verdict, entry?.temp?.why, entry?.stuck?.length], ["keep", "unsure", 1], why(entry))
  })

  test("명령으로 꺼낸 커밋이 강제 push 로 사라졌어도 만들 때 원격에 있었으면 지울 대상이고, 아니었거나 기록이 낡았으면 남긴다", async () => {
    const gone = theirs()
    const path = recordTemp(plainTemp(PATH(), gone))
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "theirs")
    fx.prViews["7"] = { state: "MERGED" }
    assert.equal((await kept()).verdict, "delete")
    inWorld(() => {
      const record = readTempRecord(fx.repo, "a") as TempRecord
      writeTempRecord(fx.repo, { ...record, on_remote: false })
    })
    assert.deepEqual((await kept()).temp?.left, [gone])
    inWorld(() => {
      const record = readTempRecord(fx.repo, "a") as TempRecord
      writeTempRecord(fx.repo, { ...record, on_remote: true })
    })
    git("-C", fx.repo, "worktree", "remove", path)
    plainTemp(path, gone)
    assert.deepEqual((await kept()).temp?.left, [gone], "낡은 기록의 말은 믿지 않는다")
  })

  test("GitHub 에 묻는 동안 커밋하고 돌아왔으면 그 커밋을 확인하지 않았으므로 지울 예정으로 적지 않는다", async () => {
    const path = plainTemp()
    // push 한 적 없는 깨끗한 병합은 GitHub 에 묻고, 원격에 없어도 다시 만들 수 있어 통과한다
    const side = theirs()
    git("-C", path, "push", "-q", "origin", `${commitIn(path)}:refs/heads/ours`)
    git("-C", path, "merge", "-q", "--no-ff", "-m", "합쳐 본다", side)
    const merged = git("-C", path, "rev-parse", "HEAD")
    assert.equal((await later())?.verdict, "delete")
    let asked = 0
    const model = CleanupGitHub.prototype as unknown as { failureOf(method: string, call: { args: string[] }): unknown }
    const real = model.failureOf
    const during = mock.method(model, "failureOf", function (this: typeof model, method: string, call: { args: string[] }) {
      if (call.args.join(" ").includes(`${merged}/pulls`) && asked++ === 0) {
        commitIn(path, "late.txt")
        // reflog 의 시각은 초 단위라 같은 초에 돌아오면 마지막 줄이 같다
        fx.git.run(["-C", path, "checkout", "-q", "--detach", merged], { env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 10} +0000` } })
      }
      return real.call(this, method, call)
    })
    try {
      const entry = await kept()
      assert.equal(asked, 1)
      assert.equal(git("-C", path, "rev-parse", "HEAD"), merged)
      assert.deepEqual([entry.verdict, entry.temp?.why], ["keep", "unsure"], why(entry))
      assert.match(why(entry), /확인하는 동안 HEAD 가 움직였다/)
    } finally {
      during.mock.restore()
    }
  })

  test("HEAD 를 읽은 뒤 커밋을 확인하기 전에 HEAD 가 움직였으면 지울 예정으로 적지 않는다", async () => {
    const path = plainTemp()
    const side = theirs()
    assert.equal((await later())?.verdict, "delete")
    const run = fx.git.run
    let moved = false
    fx.git.run = (args, call) => {
      const done = run.call(fx.git, args, call)
      // 판정이 HEAD 를 처음 읽은 바로 뒤다
      if (args.includes("-q") && args.includes("HEAD^{commit}") && !moved) {
        moved = true
        git("-C", path, "checkout", "-q", "--detach", side)
      }
      return done
    }
    const entry = await kept()
    assert.ok(moved)
    assert.equal(entry.verdict, "keep", why(entry))
    assert.match(why(entry), /확인하는 동안 HEAD 가 움직였다/)
  })

  test("판정만 돌리면 워크트리, 브랜치, 추적 브랜치, 태그, 열린 파일이 그대로다", async () => {
    const path = plainTemp()
    const mine = commitIn(path)
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/gone", mine)
    git("-C", fx.repo, "update-ref", "refs/tags/local-only", mine)
    const refs = (prefix: string) => git("-C", fx.repo, "for-each-ref", "--format=%(refname) %(objectname)", prefix)
    // 정리의 앞 단계는 지금도 추적 브랜치를 받아 정리한다. 임시 워크트리의 판정이 더하는 명령만 본다
    await runSweep(["--orphans"])
    git("-C", fx.repo, "update-ref", "refs/remotes/origin/gone", mine)
    const before = [refs("refs/heads/"), refs("refs/tags/"), git("-C", fx.repo, "worktree", "list", "--porcelain"), readFileSync(join(path, "mine.txt"), "utf8")]
    fx.gitCalls.length = 0
    await runSweep(["--orphans", "--apply"])
    assert.deepEqual([refs("refs/heads/"), refs("refs/tags/"), git("-C", fx.repo, "worktree", "list", "--porcelain"), readFileSync(join(path, "mine.txt"), "utf8")], before)
    lacks(fx.gitCalls.join("\n"), "worktree remove")
    assert.equal(git("-C", path, "rev-parse", "HEAD"), mine)
  })
})
