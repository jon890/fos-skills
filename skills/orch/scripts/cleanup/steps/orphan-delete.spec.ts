// 지울 예정으로 적은 주인 없는 것의 삭제(orphan-delete.ts)를 정리 명령으로 본다.
// 설계 docs/features/orch/orphan-cleanup/design.md 의 「확인할 예외」 가운데 삭제의 항목이다. 판정 하나하나는 orphan-collect.spec.ts 가 본다.
// 루프가 꺼진 저장소의 삭제는 cleanup-sweep-other-repo.spec.ts 가 본다. 실제 Orca, gh, lsof, Docker 와 워크트리는 건드리지 않는다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import {
  branches,
  calls,
  deadTab,
  exists,
  fx,
  git,
  gone,
  has,
  hook,
  idleShell,
  inWorld,
  lacks,
  remoteBranches,
  runSweep,
  squashMerge,
  worktree,
  type Row,
} from "../../../tests/fixtures/cleanup-sweep.ts"
import { orphanGit, type OrphanGit } from "../../../tests/fixtures/orphan-git.ts"
import { startFolderMove } from "../../../tests/helpers/moved-folder.ts"
import {
  afterLastConfirm,
  ageOrphans,
  ageTemps,
  answerNotPushed,
  beforeConfirm,
  breakLaunch,
  commitIn,
  onRemover,
  orphanConfig,
  plainTemp,
  plantRepo,
  recordTemp,
  saveNow,
} from "../../../tests/fixtures/temp-worktrees.ts"
import { loadEntries, saveEntries } from "../../lib/cleanup/orphan-record.ts"
import type { OrphanHistory } from "../../lib/cleanup/orphan-history.schema.ts"
import { dedicatedFolder } from "../../lib/cleanup/orphan-repos.ts"
import type { Entry } from "../../lib/cleanup/orphans.schema.ts"
import { savedText } from "../../lib/fs.ts"
import { recordLaunch } from "../../lib/launch/launched.ts"
import { holdRelaunch, HOLD_MS } from "../../lib/launch/relaunch-hold.ts"
import { limitStateWait, stateFile } from "../../lib/state-layout.ts"
import { DELETE_LIMIT, deletionOff } from "./orphan-delete.ts"
import { sweepLine } from "./output.ts"

let world: OrphanGit

beforeEach(() => {
  world = orphanGit(fx.git)
  fx.wts = dedicatedFolder(fx.repo)
  fx.answers.set(join(fx.bin, "docker"), () => ({ code: 0, stdout: "", stderr: "", timedOut: false }))
  fx.prViews["7"] = { state: "OPEN" }
  answerNotPushed()
})

const sweep = () => runSweep(["--orphans", "--apply"])
const entries = () => inWorld(() => loadEntries(fx.repo))

const history = () =>
  inWorld(() =>
    (savedText(stateFile(fx.repo, "orphan-history.jsonl")) ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as OrphanHistory),
  )

const tipOf = (branch: string) => git("-C", fx.repo, "rev-parse", `refs/heads/${branch}`)
const configFile = () => join(fx.repo, ".orch", "config.json")

// 머지됐고 띄우기 기록이 없어 앞 단계가 지우지 않는 워크트리
function merged(name: string): string {
  const path = worktree(name)
  squashMerge(name, path, false)
  return path
}

// 워크트리 없이 남은, 기준에 다 들어간 브랜치
function branch(name: string): string {
  git("-C", fx.repo, "branch", name, "origin/main")
  return name
}

// reflog 의 시각이 앞의 것과 다르게 10초 뒤에 한 일로 적는다
const later = (path: string, ...args: string[]) => void fx.git.run(["-C", path, ...args], { env: { GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 10} +0000` } })

// 브랜치를 떠나 커밋하고 돌아온다. 끝 커밋과 상태는 그대로이고 HEAD reflog 만 그 커밋을 가리킨다
function aside(path: string, name: string): string {
  git("-C", path, "checkout", "-q", "--detach")
  const sha = commitIn(path)
  later(path, "checkout", "-q", name)
  return sha
}

// 하루가 지나 지울 예정으로 적힌 데까지. 다음 정리가 지운다
async function planned(...keys: string[]): Promise<void> {
  await sweep()
  ageOrphans()
  ageTemps()
  await sweep()
  for (const key of keys) assert.ok(entries()[key]?.would_delete_at, `${key} ${JSON.stringify(entries()[key])}`)
}

const row = (path: string, dispatch: string, over: Row = {}): Row => ({
  dispatchId: dispatch,
  dispatchStatus: "failed",
  workerState: "abandoned",
  runId: "run_a",
  resource: { worktreeId: `x::${path}` },
  projection: { stage: { detail: "terminal_missing" } },
  ...over,
})

const working: Row = { dispatchStatus: "dispatched", workerState: "working", projection: {} }

describe("지울 예정인 것을 지운다", () => {
  test("워크트리와 그 브랜치를 지우고, 원격 브랜치는 두고, 되살릴 수 있게 이력에 적는다", async () => {
    const path = worktree("done")
    squashMerge("done", path, false)
    git("-C", fx.repo, "push", "-q", "origin", "done")
    const tip = tipOf("done")
    await planned(path)
    exists(path)
    const confirms = beforeConfirm(99, () => {})
    const out = await sweep()
    assert.equal(confirms(), 3, "삭제 직전 확인은 세 번이다")
    gone(path, out)
    has(out, `주인 없음 지움 ${path} (브랜치 done): 끝 커밋 ${tip}`)
    assert.ok(!branches().has("done"))
    assert.ok(remoteBranches().has("done"))
    assert.equal(entries()[path], undefined)
    const [last] = history().slice(-1)
    assert.deepEqual([last.event, last.key, last.path, last.branch, last.tip], ["deleted", path, path, "done", tip])
    assert.match(last.reason, /주인이 없고/)
    git("-C", fx.repo, "branch", last.branch, last.tip)
    assert.equal(tipOf("done"), tip)
    assert.deepEqual(
      fx.gitCalls.filter((call) => call.includes("worktree remove") && /--force| -f/.test(call)),
      [],
    )
  })

  test("워크트리 없는 브랜치는 브랜치만 지우고 이력의 경로는 비운다", async () => {
    branch("plain")
    const tip = tipOf("plain")
    await planned("branch:plain")
    const out = await sweep()
    assert.ok(!branches().has("plain"), out)
    const [last] = history().slice(-1)
    assert.deepEqual([last.event, last.key, last.path, last.branch, last.tip], ["deleted", "branch:plain", null, "plain", tip])
  })

  test("임시 워크트리는 워크트리와 생성 기록을 지우고 이력에 끝 커밋을 적는다", async () => {
    const path = recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    const tip = git("-C", path, "rev-parse", "HEAD")
    await sweep()
    const out = await sweep()
    gone(path, out)
    const [last] = history().slice(-1)
    assert.deepEqual([last.event, last.key, last.path, last.branch, last.tip], ["deleted", path, path, "", tip])
    lacks(await sweep(), "임시 워크트리 기록 정리 a")
  })

  test("워크트리 안의 링크를 따라가지 않아 밖의 파일과 orch 가 건 설정의 원본은 남는다", async () => {
    const outside = join(fx.tmp, "shared")
    mkdirSync(outside)
    writeFileSync(join(outside, "keep.txt"), "x")
    writeFileSync(join(fx.repo, ".env"), "A=1")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env\nnode_modules\n", { flag: "a" })
    symlinkSync(outside, join(fx.repo, "node_modules"))
    const path = merged("linked")
    symlinkSync(join(fx.repo, ".env"), join(path, ".env"))
    symlinkSync(join(fx.repo, "node_modules"), join(path, "node_modules"))
    await planned(path)
    gone(path, await sweep())
    assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "x")
    assert.equal(readFileSync(join(fx.repo, ".env"), "utf8"), "A=1")
  })

  test("설정 링크가 실제 파일로 바뀌어 있으면 하루가 지나도 남긴다", async () => {
    writeFileSync(join(fx.repo, ".env"), "A=1")
    writeFileSync(join(fx.repo, ".git", "info", "exclude"), ".env\n", { flag: "a" })
    const path = merged("changed")
    writeFileSync(join(path, ".env"), "A=2")
    await planned()
    exists(path, await sweep())
    assert.equal(entries()[path].verdict, "notify")
  })

  test("출력이 1시간 넘게 없는 빈 셸은 닫고 지운다", async () => {
    const path = merged("shell")
    const shell = idleShell(path)
    fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt: Date.now() - 2 * 60 * 60 * 1000 }]
    fx.processes = shell.processes
    await planned(path)
    lacks(calls(), "terminal close")
    const out = await sweep()
    has(out, `주인 없음 빈 셸 터미널 닫음 ${shell.handle}`)
    gone(path, out)
  })

  test("재부팅한 뒤 셸이 끝난 탭만 남은 워크트리는 그 탭을 닫고 지운다", async () => {
    const path = merged("dead-tab")
    fx.terminals = [deadTab(path)]
    await planned(path)
    lacks(calls(), "terminal close")
    const out = await sweep()
    has(out, "주인 없음 빈 셸 터미널 닫음 term_dead")
    gone(path, out)
  })

  test("끝난 탭과 빈 셸이 섞여 있으면 셸만 프로세스와 견주고 함께 닫는다", async () => {
    const path = merged("mixed")
    const shell = idleShell(path)
    fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt: Date.now() - 2 * 60 * 60 * 1000 }, deadTab(path)]
    fx.processes = shell.processes
    await planned(path)
    const out = await sweep()
    gone(path, out)
    for (const handle of [shell.handle, "term_dead"]) has(calls(), `terminal close --terminal ${handle}`)
  })

  test("끊긴 것을 확인한 worker 의 깨끗한 워크트리는 지우고 dispatch 를 반납한다", async () => {
    const path = merged("lost")
    fx.allWorkers = [row(path, "ctx_lost")]
    await planned(path)
    lacks(calls(), "worker-release --dispatch ctx_lost")
    gone(path, await sweep())
    has(calls(), "worker-release --dispatch ctx_lost")
  })

  test("--remove-kept 로 지목한 끊긴 worker 의 깨끗한 워크트리는 유예 없이 지운다", async () => {
    const path = merged("lost")
    fx.allWorkers = [row(path, "ctx_lost")]
    exists(path, await sweep())
    gone(path, await runSweep(["--orphans", "--remove-kept", path, "--apply"]))
  })

  test("--remove-kept 로 지목한 끊긴 worker 의 워크트리에 셸이 끝난 탭만 있으면 그 탭을 닫고 지운다", async () => {
    const path = merged("lost-tab")
    fx.allWorkers = [row(path, "ctx_lost")]
    fx.terminals = [deadTab(path)]
    gone(path, await runSweep(["--orphans", "--remove-kept", path, "--apply"]))
    has(calls(), "terminal close --terminal term_dead")
  })
})

describe("새 버전이 처음 본 뒤의 유예", () => {
  // auto_since 가 없는, 옛 버전이 적은 기록으로 되돌린다
  function oldRecord(key: string): void {
    inWorld(() => {
      const all = loadEntries(fx.repo)
      const { auto_since: _, ...old } = all[key]
      all[key] = { ...old, would_delete_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString() } as Entry
      saveEntries(fx.repo, all)
    })
  }

  test("옛 버전이 적은 지울 예정 시각으로는 지우지 않고 하루를 다시 센다", async () => {
    const path = merged("old")
    await planned(path)
    oldRecord(path)
    for (let i = 0; i < 2; i++) exists(path, await sweep())
    assert.equal(entries()[path].would_delete_at, undefined)
    assert.ok(entries()[path].auto_since)
    ageOrphans()
    exists(path, await sweep())
    gone(path, await sweep())
  })

  test("끝나는 조건이 채워진 임시 워크트리도 한 차례는 지울 예정으로만 적고, 옛 기록이면 거기서부터 센다", async () => {
    const path = recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    has(await sweep(), `주인 없음 지울 예정 ${path}`)
    exists(path)
    oldRecord(path)
    has(await sweep(), `주인 없음 지울 예정 ${path}`)
    exists(path)
    gone(path, await sweep())
  })
})

describe("설정 cleanup.orphan.delete", () => {
  for (const [name, orphan] of Object.entries({ 거짓이면: { delete: false }, "형식이 틀리면": { delete: "no" }, "옆 값의 형식이 틀리면": { rebuildable: "build" } })) {
    test(`${name} 지우지 않고 기록만 한다`, async () => {
      branch("plain")
      await planned("branch:plain")
      orphanConfig(orphan)
      const out = await sweep()
      assert.ok(branches().has("plain"), out)
      has(out, "주인 없음 지우지 않고 기록만 한다: 설정 cleanup.orphan")
      assert.ok(entries()["branch:plain"].would_delete_at)
    })
  }

  test("설정 파일을 읽지 못하면 지우지 않는다", async () => {
    branch("plain")
    await planned("branch:plain")
    mkdirSync(join(fx.repo, ".orch"), { recursive: true })
    writeFileSync(configFile(), "{")
    await sweep().catch(() => {})
    assert.ok(branches().has("plain"))
  })

  test("판정한 뒤 직전 확인 사이에 끄면 남은 것을 모두 멈춘다", async () => {
    const paths = [merged("one"), merged("two")]
    await planned(...paths)
    hook("before-cleanup", 0)
    const file = [...fx.hooks.keys()].at(-1)!
    fx.hooks.set(file, () => (orphanConfig({ delete: false }), { code: 0, stdout: "" }))
    const out = await sweep()
    for (const path of paths) exists(path, out)
    has(out, "주인 없음 삭제 멈춤: 설정 cleanup.orphan.delete 가 false 다")
  })
})

// 삭제 직전 확인마다 하나씩 끼워 넣는다. 어느 단계에서 생겨도 남는다
describe("직전 확인 사이에 생긴 변화", () => {
  const PLACE = ["판정과 첫 확인 사이", "before-cleanup 과 둘째 확인 사이", "빈 셸을 닫은 뒤 셋째 확인 사이"]
  type Change = (path: string) => void
  const forWorktree: Record<string, Change> = {
    파일: (path) => writeFileSync(join(path, "draft.txt"), "x"),
    커밋: (path) => void commitIn(path),
    프로세스: (path) => void (fx.held = [path]),
    주인: (path) => void (fx.allWorkers = [row(path, "ctx_new", working)]),
    "남김 표시": (path) => void world.locks.set(path, "보관"),
    // 무시 폴더 안이라 git status 는 깨끗하다
    "안쪽 저장소": (path) => plantRepo(join(path, "node_modules", "mine")),
    "전용 ref": (path) => void world.ownRefs.set(path, { "refs/worktree/keep": `${git("-C", fx.repo, "rev-parse", "origin/main")} commit` }),
  }
  const forTemp: Record<string, Change> = {
    ...forWorktree,
    "커밋하고 돌아온 것": (path) => {
      const start = git("-C", path, "rev-parse", "HEAD")
      commitIn(path)
      later(path, "checkout", "-q", "--detach", start)
    },
  }
  Object.assign(forWorktree, {
    "브랜치 밖에서 커밋하고 돌아온 것": (path: string) => aside(path, "kept"),
    "커밋하고 되돌린 것": (path: string) => {
      commitIn(path)
      later(path, "reset", "-q", "--hard", "HEAD~1")
    },
  })
  const forBranch: Record<string, Change> = {
    커밋: () => {
      const tree = git("-C", fx.repo, "rev-parse", "refs/heads/kept^{tree}")
      git("-C", fx.repo, "update-ref", "refs/heads/kept", git("-C", fx.repo, "commit-tree", tree, "-p", "refs/heads/kept", "-m", "새 커밋"))
    },
    stash: () => void world.stashes.push("WIP on kept: 1234567 고치던 것"),
    워크트리: () => void git("-C", fx.repo, "worktree", "add", "-q", join(fx.wts, "again"), "kept"),
  }

  beforeEach(() => writeFileSync(join(fx.repo, ".git", "info", "exclude"), "node_modules/\n"))

  for (const [i, place] of PLACE.entries()) {
    for (const [what, change] of Object.entries(forWorktree)) {
      test(`워크트리: ${place}에 ${what} 생기면 남긴다`, async () => {
        const path = merged("kept")
        const shell = idleShell(path)
        fx.terminals = [{ handle: shell.handle, worktreePath: path, lastOutputAt: Date.now() - 2 * 60 * 60 * 1000 }]
        fx.processes = shell.processes
        await planned(path)
        let changed = false
        const confirms = beforeConfirm(i + 1, () => {
          changed = true
          change(path)
        })
        const out = await sweep()
        assert.ok(changed)
        assert.equal(confirms(), i + 1, out)
        exists(path, out)
        assert.ok(branches().has("kept"))
        has(out, `주인 없음 지우지 않음 ${path}: `)
        assert.equal(calls().includes(`terminal close --terminal ${shell.handle}`), i === 2, "셸은 둘째 확인 뒤에만 닫는다")
      })
    }
    for (const [what, change] of Object.entries(forTemp)) {
      test(`임시 워크트리: ${place}에 ${what} 생기면 남긴다`, async () => {
        const path = plainTemp()
        await planned(path)
        const confirms = beforeConfirm(i + 1, () => change(path))
        const out = await sweep()
        assert.equal(confirms(), i + 1, out)
        exists(path, out)
        has(out, `주인 없음 지우지 않음 ${path}: `)
      })
    }
    for (const [what, change] of Object.entries(forBranch)) {
      test(`브랜치: ${place}에 ${what} 생기면 남긴다`, async () => {
        branch("kept")
        await planned("branch:kept")
        const confirms = beforeConfirm(i + 1, () => change(""))
        const out = await sweep()
        assert.equal(confirms(), i + 1, out)
        assert.ok(branches().has("kept"), out)
        has(out, "주인 없음 지우지 않음 branch:kept: ")
      })
    }
  }

  test("확인하는 사이 PR 이 열리면 남긴다", async () => {
    const path = merged("kept")
    await planned(path)
    hook("before-cleanup", 0)
    const file = [...fx.hooks.keys()].at(-1)!
    fx.hooks.set(file, () => ((fx.openHeads = ["kept"]), saveNow(), { code: 0, stdout: "" }))
    const out = await sweep()
    exists(path, out)
    has(out, `주인 없음 지우지 않음 ${path}: 열린 PR 이 있다`)
  })

  test("생성 기록의 PR 이 다시 열린 임시 워크트리는 남긴다", async () => {
    const path = recordTemp(plainTemp())
    fx.prViews["7"] = { state: "MERGED" }
    await sweep()
    assert.ok(entries()[path].would_delete_at)
    beforeConfirm(1, () => (fx.prViews["7"] = { state: "OPEN" }))
    exists(path, await sweep())
  })

  test("판정 뒤에 작업 폴더의 이름을 바꾸기 시작하면 기다리지 않고 멈추고, 워크트리와 브랜치를 남긴다", async () => {
    const path = merged("moving")
    await planned(path)
    const record = join(fx.repo, ".orch/store-gate/folder-move.json")
    limitStateWait(50)
    try {
      beforeConfirm(1, () => void startFolderMove(fx.repo))
      exists(path, await runSweep(["--orphans", "--apply"], { code: 1 }))
      assert.ok(branches().has("moving"))
      assert.equal(existsSync(record), true)
      assert.match(inWorld(() => deletionOff(fx.repo)) ?? "", /^작업 폴더의 이름을 바꾸는 중이다/)
    } finally {
      limitStateWait(30_000)
    }
  })

  test("작업 폴더를 옮기는 사이 옛 버전이 띄운 기록에 적힌 워크트리와 브랜치는 하루가 지나도 남기고, 기록을 치우면 지운다", async () => {
    const [path, other] = [merged("late"), merged("late-other")]
    await planned(path)
    const late = join(fx.repo, ".orch/store-gate/late-1766900000000")
    mkdirSync(join(late, "state/launched-workers"), { recursive: true })
    writeFileSync(join(late, "state/launched-workers/ctx_late.json"), JSON.stringify({ dispatch: "ctx_late", worktree: path, branch: "late" }))
    exists(path, await sweep())
    assert.ok(branches().has("late"))
    assert.equal(existsSync(other), false, "기록에 없는 워크트리는 그대로 지운다")
    git("-C", fx.repo, "worktree", "remove", "--force", path)
    for (let n = 0; n < 3; n++) {
      await sweep()
      ageOrphans()
    }
    assert.ok(branches().has("late"), "워크트리가 없어도 브랜치를 남긴다")
    rmSync(late, { recursive: true })
    await sweep()
    assert.ok(!branches().has("late"), "머지된 PR 의 브랜치라 바로 지운다")
  })

  test("판정 뒤에 새로 끊긴 dispatch 가 있는 임시 워크트리는 하루를 다시 세게 남긴다", async () => {
    const path = plainTemp()
    await planned(path)
    beforeConfirm(1, () => (fx.allWorkers = [row(path, "ctx_cut")]))
    const out = await sweep()
    exists(path, out)
    has(out, "판정한 뒤 끊긴 dispatch 가 생겼다")
  })
})

// 확인이 모두 끝나고 삭제 명령이 돌기 시작한 뒤에 생긴 것. git 은 이것들을 막지 않는다
describe("마지막 확인 뒤 삭제 명령이 도는 사이에 생긴 변화", () => {
  const lonely = () => git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
  const CHANGES: Record<string, (path: string, name: string) => void> = {
    "남길 무시 파일": (path) => {
      mkdirSync(join(path, "data"))
      writeFileSync(join(path, "data", "local-notes.txt"), "x")
    },
    "전용 ref": (path) => void world.ownRefs.set(path, { "refs/worktree/late": `${lonely()} commit` }),
    "브랜치 밖의 커밋": (path, name) => {
      const start = git("-C", path, "rev-parse", "HEAD")
      git("-C", path, "checkout", "-q", "--detach")
      commitIn(path)
      later(path, "checkout", "-q", ...(name ? [name] : ["--detach", start]))
    },
    "안쪽 저장소": (path) => plantRepo(join(path, "node_modules", "mine")),
    커밋: (path) => void commitIn(path),
  }

  const refused = ["안쪽 저장소", "커밋"]

  beforeEach(() => writeFileSync(join(fx.repo, ".git", "info", "exclude"), "node_modules/\ndata/\n"))

  for (const [what, change] of Object.entries(CHANGES)) {
    for (const [kind, make] of [
      ["워크트리", () => merged("late")],
      ["임시 워크트리", () => plainTemp()],
    ] as const) {
      test(`${kind}: ${what} 이 생기면 남기고, 다음 차례에 다시 판정한다`, async () => {
        const path = make()
        await planned(path)
        const changed = onRemover(path, () => change(path, kind === "워크트리" ? "late" : ""))
        const out = await sweep()
        assert.ok(changed())
        exists(path, out)
        has(out, `주인 없음 지우지 않음 ${path}: `)
        // 삭제 명령의 첫 확인도 아는 것은 거부하고, 나머지는 마지막 확인이 바뀐 것으로 알아본다
        assert.equal(entries()[path].blocked === undefined, !refused.includes(what), out)
        exists(path, await sweep())
        assert.equal(entries()[path].would_delete_at, undefined)
      })
    }
  }
})

test("마지막 확인이 이미 읽은 뒤에 생긴 전용 ref 도 삭제 명령의 비교에 걸린다", async () => {
  const path = merged("late")
  await planned(path)
  const sha = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
  const changed = afterLastConfirm(() => void world.ownRefs.set(path, { "refs/worktree/late": `${sha} commit` }))
  const out = await sweep()
  assert.ok(changed())
  exists(path, out)
  has(out, "마지막 확인 뒤에")
})

describe("읽지 못한 주인 기록", () => {
  // worker 목록의 행에는 경로가 없고 띄우기 기록에만 있다
  const LIVE: Row = { dispatchId: "ctx_live", runId: "run_a", ...working }

  function launchedAt(path: string): void {
    inWorld(() => recordLaunch(fx.repo, { dispatch: "ctx_live", terminal: null, worktree: path, run: null, spec: null }))
    fx.allWorkers = [LIVE]
  }

  test("띄우기 기록이 깨지면 그 저장소에서 아무것도 지우지 않고 파일 경로를 낸다. 고치면 다시 지운다", async () => {
    // 머지된 PR 의 워크트리는 앞 단계가 다르게 다루므로 PR 이 없는 것으로 본다
    const paths = [worktree("mine", { commits: 0, push: false }), merged("other"), plainTemp()]
    branch("plain")
    await planned(...paths, "branch:plain")
    launchedAt(paths[0])
    const file = breakLaunch("ctx_live")
    const out = await sweep()
    for (const path of paths) exists(path, out)
    assert.ok(branches().has("plain"))
    has(out, file)
    has(out, "적힌 파일의 내용을 되살리거나")
    lacks(out, "주인 없음 지움")
    launchedAt(paths[0])
    const fixed = await sweep()
    exists(paths[0], fixed)
    assert.equal(entries()[paths[0]], undefined, "주인이 있다")
    for (const path of paths.slice(1)) gone(path, fixed)
  })

  test("판정한 뒤 직전 확인 사이에 깨져도 남긴다", async () => {
    const path = merged("mine")
    await planned(path)
    launchedAt(join(fx.wts, "elsewhere"))
    beforeConfirm(3, () => {
      launchedAt(path)
      breakLaunch("ctx_live")
    })
    const out = await sweep()
    exists(path, out)
    has(out, `주인 없음 지우지 않음 ${path}: 띄우기 기록 조회 실패`)
  })

  test("다시 띄우는 동안의 표시가 깨져도 지우지 않는다. 24시간이 지난 표시는 막지 않는다", async () => {
    const path = merged("mine")
    await planned(path)
    inWorld(() => holdRelaunch(fx.repo, { dispatch: "ctx_old", worktree: path, spec: null }))
    const file = inWorld(() => stateFile(fx.repo, "relaunch-hold", "ctx_old.json"))
    inWorld(() => file.write((at) => writeFileSync(at, "{")))
    const out = await sweep()
    exists(path, out)
    has(out, `${file}`)
    const past = new Date(Date.now() - HOLD_MS - 1000)
    inWorld(() => file.write((at) => utimesSync(at, past, past)))
    gone(path, await sweep())
  })
})

describe("git 의 마지막 방어", () => {
  const onRemove = (act: () => void) => {
    const run = fx.git.run
    fx.git.run = (args, call) => {
      if (args.join(" ").includes("worktree remove")) act()
      return run.call(fx.git, args, call)
    }
  }

  test("마지막 확인 뒤 파일이 생기면 git 이 거절해 남고 까닭을 적는다", async () => {
    const path = merged("late")
    await planned(path)
    onRemove(() => writeFileSync(join(path, "late.txt"), "x"))
    const out = await sweep()
    exists(path, out)
    assert.ok(branches().has("late"))
    assert.ok(entries()[path].blocked, out)
    has(fx.gitCalls.join("\n"), "-c status.showUntrackedFiles=all worktree remove")
  })

  test("워크트리를 지우는 사이 브랜치에 커밋이 더해지면 브랜치는 남기고 이력에 적는다", async () => {
    const path = merged("late")
    await planned(path)
    onRemove(() => {
      const tree = git("-C", fx.repo, "rev-parse", "refs/heads/late^{tree}")
      const sha = git("-C", fx.repo, "commit-tree", tree, "-p", "refs/heads/late", "-m", "새 커밋")
      git("-C", fx.repo, "update-ref", "refs/heads/late", sha)
    })
    const out = await sweep()
    assert.ok(branches().has("late"), out)
    if (!existsSync(path)) assert.match(history().at(-1)!.reason, /브랜치 남김/)
  })
})

describe("지우지 않는 것", () => {
  test("막혔던 것이 다음 차례에는 다른 까닭으로 남으면 옛 까닭을 지운다", async () => {
    const path = merged("hooked")
    await planned(path)
    hook("before-cleanup", 10, "배포 확인 전이다")
    await sweep()
    assert.ok(entries()[path].blocked)
    beforeConfirm(1, () => (fx.held = [path]))
    exists(path, await sweep())
    assert.equal(entries()[path].blocked, undefined)
  })

  test("before-cleanup 이 거절하면 남기고 까닭을 적는다. 다음에 허락하면 지우고 까닭도 지운다", async () => {
    for (const make of [() => merged("hooked"), () => plainTemp()]) {
      const path = make()
      fx.hooks.clear()
      await planned(path)
      hook("before-cleanup", 10, "배포 확인 전이다")
      const out = await sweep()
      exists(path, out)
      has(out, `주인 없음 지우지 않음 ${path}: 저장소 핸들러 거부 (배포 확인 전이다)`)
      assert.match(entries()[path].blocked!, /배포 확인 전이다/)
      assert.ok(entries()[path].tried_at)
      hook("before-cleanup", 0)
      gone(path, await sweep())
      assert.equal(entries()[path], undefined)
    }
  })

  test("루프가 1시간 넘게 멈췄다가 돌면 유예가 지났어도 첫 1시간은 남긴다", async () => {
    const path = merged("stalled")
    await planned(path)
    const set = (patch: Partial<Entry>) =>
      inWorld(() => {
        const all = loadEntries(fx.repo)
        Object.assign(all[path], patch)
        saveEntries(fx.repo, all)
      })
    set({ checked_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() })
    for (let i = 0; i < 2; i++) exists(path, await sweep())
    assert.ok(entries()[path].resumed_at)
    set({ resumed_at: new Date(Date.now() - 61 * 60 * 1000).toISOString() })
    gone(path, await sweep())
  })

  test("squash 머지 뒤 커밋을 더한 브랜치, stash 가 있는 브랜치, 기준 아닌 브랜치로 머지한 PR 의 브랜치는 하루가 지나도 남긴다", async () => {
    const more = merged("more")
    commitIn(more, "after.txt")
    branch("stashed")
    world.stashes.push("WIP on stashed: 1234567 고치던 것")
    const other = worktree("other-base")
    fx.prs["other-base"] = ["MERGED", git("-C", other, "rev-parse", "HEAD"), false, "feature/parent"]
    git("-C", fx.repo, "push", "-q", "origin", "--delete", "other-base")
    git("-C", fx.repo, "worktree", "remove", other)
    await planned()
    const out = await sweep()
    exists(more, out)
    for (const name of ["more", "stashed", "other-base"]) assert.ok(branches().has(name), `${name}\n${out}`)
    for (const key of [more, "branch:stashed", "branch:other-base"]) assert.equal(entries()[key].verdict, "notify", key)
  })

  test("연결만 끊긴 터미널, 에이전트 터미널, 살아 있는 worker 의 터미널은 하루가 지나도 남기고 막은 터미널을 적는다", async () => {
    const path = merged("held")
    await planned(path)
    const cases: [string, Row, Row[], string[]][] = [
      ["연결만 끊긴 터미널", { handle: "term_x", worktreePath: path, connected: false, lastOutputAt: null }, [], ["연결만 끊겼거나", "(터미널 term_x)", "orca terminal close --terminal term_x"]],
      ["셸이 끝난 에이전트 터미널", deadTab(path, "term_x", { agentIdentity: "claude" }), [], []],
      ["살아 있는 worker 의 터미널", deadTab(path, "term_x"), [row(path, "ctx_live", { ...working, agentTerminalHandle: "term_x" })], []],
    ]
    for (const [name, terminal, workers, parts] of cases) {
      fx.terminals = [terminal]
      fx.allWorkers = workers
      exists(path, `${name}\n${await sweep()}`)
      // 에이전트나 살아 있는 worker 가 있으면 주인이 있어 적지 않는다
      const entry = entries()[path]
      for (const part of parts) has(entry.reasons.join("\n"), part)
      assert.equal(entry?.would_delete_at, undefined, name)
    }
    lacks(calls(), "terminal close")
  })

  test("쓰는 중인 터미널, 작업 폴더를 옮긴 터미널, Orca 밖의 셸이 있으면 닫지 않고 남긴다", async () => {
    const path = merged("busy")
    await planned(path)
    const shell = idleShell(path)
    const old = Date.now() - 2 * 60 * 60 * 1000
    for (const [terminals, processes] of [
      [[{ handle: shell.handle, worktreePath: path, lastOutputAt: Date.now() - 60_000 }], shell.processes],
      [[{ handle: shell.handle, worktreePath: path, lastOutputAt: old }], []],
      [[], shell.processes],
    ] as const) {
      fx.terminals = [...terminals]
      fx.processes = [...processes]
      exists(path, await sweep())
    }
    lacks(calls(), "terminal close")
  })

  test("볼륨이 붙은 멈춘 컨테이너가 있으면 남긴다", async () => {
    const path = merged("volume")
    await planned(path)
    const container = { Id: "c1", Name: "/db", State: { Running: false }, Config: { Labels: { "com.docker.compose.project.working_dir": path } }, Mounts: [{ Type: "volume", Name: "data" }] }
    fx.answers.set(join(fx.bin, "docker"), (args) => ({ code: 0, stdout: args[0] === "ps" ? "c1\n" : JSON.stringify([container]), stderr: "", timedOut: false }))
    exists(path, await sweep())
  })
})

describe("워크트리와 함께 사라지는 다른 저장소와 전용 ref", () => {
  // 폴더마다 git status 가 깨끗한 까닭이 다르다. 추적 파일이 있는 폴더는 실제 git 이 안의 저장소를 알리지 않는다
  const PLACES: [string, string, boolean][] = [
    ["이름으로 버리는 무시 폴더 안", "dist/mine", false],
    ["의존성 폴더 안", "node_modules/mine", false],
    ["무시 폴더 안의 bare", "dist/mine.git", true],
  ]
  for (const [where, rel, bare] of PLACES) {
    test(`${where} 저장소가 있으면 워크트리와 임시 워크트리를 하루가 지나도 남기고 알린다`, async () => {
      writeFileSync(join(fx.repo, ".git", "info", "exclude"), "node_modules/\ndist/\n")
      const paths = [merged("kept"), plainTemp()]
      for (const path of paths) plantRepo(join(path, rel), bare)
      await sweep()
      ageOrphans()
      ageTemps()
      await sweep()
      const out = await sweep()
      for (const path of paths) {
        exists(path, out)
        assert.deepEqual([entries()[path].verdict, entries()[path].reasons], ["notify", [`안에 다른 git 저장소가 있다: ${rel}`]])
      }
      assert.ok(branches().has("kept"))
    })
  }

  test("브랜치 밖에서 만든 커밋이 원격에 없으면 남기고 알린다. 원격에 있으면 지운다", async () => {
    const path = merged("kept")
    const sha = aside(path, "kept")
    await sweep()
    ageOrphans()
    await sweep()
    exists(path, await sweep())
    assert.deepEqual([entries()[path].verdict, entries()[path].reasons], ["notify", [`브랜치 밖에서 만든 커밋이 원격에 없다: ${sha.slice(0, 12)}`]])
    git("-C", path, "push", "-q", "origin", `${sha}:refs/heads/saved`)
    exists(path, await sweep())
    ageOrphans()
    exists(path, await sweep())
    assert.ok(entries()[path].would_delete_at)
    gone(path, await sweep())
  })

  test("전용 ref 의 커밋이 원격에 없으면 남기고 알린다. 원격에 있으면 지운다", async () => {
    const lonely = git("-C", fx.repo, "commit-tree", git("-C", fx.repo, "rev-parse", "origin/main^{tree}"), "-p", "origin/main", "-m", "나만 있다")
    const paths = [merged("kept"), plainTemp()]
    for (const path of paths) world.ownRefs.set(path, { "refs/worktree/keep": `${lonely} commit` })
    await sweep()
    ageOrphans()
    ageTemps()
    await sweep()
    let out = await sweep()
    for (const path of paths) {
      exists(path, out)
      assert.deepEqual([entries()[path].verdict, entries()[path].reasons], ["notify", ["이 워크트리에만 있는 ref 의 커밋이 원격에 없다: refs/worktree/keep"]])
      world.ownRefs.set(path, { "refs/worktree/keep": `${git("-C", fx.repo, "rev-parse", "origin/main")} commit` })
    }
    await planned(...paths)
    out = await sweep()
    for (const path of paths) gone(path, out)
  })
})

describe("한 차례의 상한", () => {
  test(`한 차례에 ${DELETE_LIMIT}개까지 지우고 나머지는 다음 차례가 지운다`, async () => {
    const names = Array.from({ length: DELETE_LIMIT + 2 }, (_, i) => branch(`old-${i}`))
    await planned(...names.map((name) => `branch:${name}`))
    const left = () => names.filter((name) => branches().has(name)).length
    const out = await sweep()
    assert.equal(left(), 2, out)
    has(out, `주인 없음 다음 차례로 넘김: 한 차례에 ${DELETE_LIMIT}개까지 지운다. 2개가 남았다`)
    await sweep()
    assert.equal(left(), 0)
    assert.equal(history().filter((one) => one.event === "deleted").length, names.length)
  })

  test("막힌 것이 상한을 채우지 않고, 다음 차례에는 뒤로 간다", async () => {
    const stuck = merged("a-stuck")
    const names = Array.from({ length: DELETE_LIMIT }, (_, i) => branch(`z-${i}`))
    await planned(stuck, ...names.map((name) => `branch:${name}`))
    hook("before-cleanup", 10, "거절")
    const out = await sweep()
    exists(stuck, out)
    assert.deepEqual(
      names.filter((name) => branches().has(name)),
      [],
    )
  })
})

describe("앞 단계가 바로 지우지 않고 넘기는 것", () => {
  test("PR 이 없거나 기준 아닌 브랜치로 머지된 브랜치는 정리 명령 하나로 지워지지 않는다", async () => {
    branch("no-pr")
    const other = worktree("other-base")
    fx.prs["other-base"] = ["MERGED", git("-C", other, "rev-parse", "HEAD"), false, "feature/parent"]
    git("-C", fx.repo, "worktree", "remove", other)
    const out = await runSweep(["--apply"])
    for (const name of ["no-pr", "other-base"]) assert.ok(branches().has(name), out)
    has(out, "건너뜀 브랜치 other-base: PR MERGED. 바로 지우지 않고 주인 없는 것의 판정(--orphans)에 맡긴다")
  })

  test("기준으로 머지된 PR 의 브랜치는 전처럼 바로 지운다", async () => {
    git("-C", fx.repo, "worktree", "remove", merged("done"))
    const out = await runSweep(["--apply"])
    assert.ok(!branches().has("done"), out)
  })
})

describe("짧은 출력(orch cleanup sweep)의 줄", () => {
  for (const [line, want] of [
    ["주인 없음 지움 /w/a (브랜치 a): 끝 커밋 abc", "REMOVED /w/a 끝 커밋 abc"],
    ["주인 없음 지움 branch:a: 끝 커밋 abc", "REMOVED branch:a 끝 커밋 abc"],
    ["주인 없음 지우지 않음 /w/a: 저장소 핸들러 거부", "KEPT /w/a 저장소 핸들러 거부"],
    ["주인 없음 다음 차례로 넘김: 한 차례에 5개까지 지운다. 2개가 남았다", "ORPHAN-HOLD 한 차례에 5개까지 지운다. 2개가 남았다"],
    ["주인 없음 지우지 않고 기록만 한다: 설정이다", "ORPHAN-HOLD 설정이다"],
  ])
    test(line, () => assert.equal(sweepLine(line, { path: null }), want))
})
