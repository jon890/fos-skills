// 보드 동기화(board-sync)와 아침 정리(board-tidy)가 항목의 worker, 열린 PR, 바꿀 상태를 정하는 결과를 두 명령으로 본다.
// 두 명령이 다르게 정하는 자리도 지금 동작 그대로 고정한다. 인자마다 다른 결과는 끝의 itemActivity 절이 본다. 준비 도구는 board-sync-world.ts 에 있다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, test } from "node:test"
import type { MemoryGitHub } from "../../tests/fixtures/github-memory-model.ts"
import { git, gitRepo, run, states, step, tmp, worker, type Json } from "../../tests/helpers/board-sync-world.ts"
import { github } from "../lib/github/port.ts"
import { currentBranch, itemActivity, type ActivityInput, type PrSnapshot } from "./board-activity.ts"
import { main as syncMain } from "./board-sync.ts"
import { main as tidyMain } from "./board-tidy.ts"

let file: string
beforeEach(() => {
  gitRepo()
  file = join(tmp, ".orch/board.json")
  mkdirSync(join(tmp, ".orch"), { recursive: true })
})

const save = (...items: Json[]) => {
  writeFileSync(join(tmp, "state.json"), JSON.stringify(states))
  writeFileSync(file, JSON.stringify({ items }))
}
const items = (): Json[] => JSON.parse(readFileSync(file, "utf8")).items
const byId = (id: string) => items().find((item) => item.id === id)!
const change = (id: string, rest: Json) => save(...items().map((item) => (item.id === id ? { ...item, ...rest } : item)))
const ask = (id: string, rest: Json = {}): Json => ({ id, title: `일 ${id}`, status: "wait", createdAt: "2026-12-20T09:00:00+09:00", details: [step("1. [wait: 사용자] 답", false)], ...rest })

// 명령 하나를 돌리고 PR 상태를 물은 번호를 함께 낸다
async function call(main: (argv: string[]) => number | Promise<number>, args: string[] = [], code = 0) {
  let viewed: string[] = []
  const command = async (argv: string[]): Promise<number> => {
    const model = github() as unknown as MemoryGitHub
    try {
      return await main(argv)
    } finally {
      viewed = model.calls.filter(({ method, args }) => method === "pulls.viewJson" && args[1] === "state,isDraft").map(({ args }) => String(args[0]))
    }
  }
  const result = await run([...args, "--repo", tmp, "--board", file], { command, env: { ORCH_MACHINE_CONFIG: join(tmp, "machine.json") } })
  assert.equal(result.code, code, result.stdout + result.stderr)
  return { ...result, viewed }
}
const sync = (args: string[] = []) => call(syncMain, args)
const tidy = (args: string[] = [], code = 0) => call(tidyMain, args, code)

// 두 항목 a, b 를 사용자가 고른 묶음으로 합친다. 합친 항목은 a 다. before 는 제안을 보인 뒤 고르기 전에 돈다
async function pick(before: () => void = () => {}, code = 0) {
  await tidy()
  writeFileSync(join(tmp, "groups.json"), JSON.stringify([{ title: "묶음", items: ["a", "b"], reason: "같은 화면을 고친다" }]))
  await tidy(["propose", join(tmp, "groups.json")])
  before()
  return tidy(["pick", "1"], code)
}

describe("동기화와 아침 정리가 같은 값을 내는 자리", () => {
  test("브랜치 워크트리가 남은 항목은 사람 차례뿐이어도 두 명령 모두 doing 으로 둔다", async () => {
    git(tmp, "worktree", "add", "-q", "-b", "feat/a", join(tmp, "wt"))
    save(ask("a", { branch: "feat/a" }), ask("b"))
    await sync()
    assert.deepEqual([byId("a").status, byId("b").status], ["doing", "wait"])
    await pick()
    assert.deepEqual([byId("a").absorbed, byId("a").status], [["b"], "doing"])
    await sync()
    assert.equal(byId("a").status, "doing")
  })

  for (const [name, isDraft, expected] of [
    ["draft 뿐이면 wait 로", true, "wait"],
    ["draft 가 아니면 doing 으로", false, "doing"],
  ] as [string, boolean, string][]) {
    test(`첫 단계가 사람 차례인 항목은 열린 PR 이 ${name} 두 명령이 똑같이 둔다`, async () => {
      states["5"] = { state: "OPEN", isDraft }
      save(ask("a", { pr: 5, stages: "merge=2", details: [step("1. [wait: 사용자] 답", false), step("2. PR #5 머지", false)] }), ask("b"))
      await sync()
      assert.deepEqual([byId("a").status, byId("b").status], [expected, "wait"])
      await pick()
      assert.deepEqual([byId("a").absorbed, byId("a").status], [["b"], expected])
      await sync()
      assert.equal(byId("a").status, expected)
    })
  }

  test("branch 칸이 빈 항목의 워크트리가 남아 있으면 합친 항목을 두 명령 모두 doing 으로 두고, 동기화한 뒤에도 정리를 되돌린다", async () => {
    git(tmp, "worktree", "add", "-q", "-b", "feat/a", join(tmp, "wt"))
    save(ask("a", { worktree: "wt", workers: [worker("impl", "wt", "d1", { status: "done", branch: null, endedAt: "2026-01-02" })] }), ask("b"))
    await pick()
    assert.deepEqual([byId("a").absorbed, byId("a").status], [["b"], "doing"])
    await sync()
    assert.equal(byId("a").status, "doing")
    assert.match((await tidy(["undo"])).stdout, /BOARD-TIDY-UNDO 1/)
    assert.deepEqual(
      items().map((item) => [item.id, item.absorbed]),
      [
        ["a", undefined],
        ["b", undefined],
      ],
    )
  })

  test("폴더 이름이 같은 워크트리가 둘이면 두 명령 모두 두 브랜치를 살아 있는 것으로 보고 항목을 닫지 않는다", async () => {
    git(tmp, "worktree", "add", "-q", "-b", "feat/first", join(tmp, "p/same"))
    git(tmp, "worktree", "add", "-q", "-b", "feat/second", join(tmp, "q/same"))
    const finished = { status: "doing", details: [step("1. 조사", true)] }
    save(
      ask("a", { branch: "feat/first" }),
      ask("b"),
      ask("second", { branch: "feat/second" }),
      ask("first-finished", { branch: "feat/first", ...finished }),
      ask("second-finished", { branch: "feat/second", ...finished }),
    )
    await sync()
    assert.deepEqual(
      items().map((item) => [item.id, item.status]),
      [
        ["a", "doing"],
        ["b", "wait"],
        ["second", "doing"],
        ["first-finished", "doing"],
        ["second-finished", "doing"],
      ],
    )
    await pick()
    assert.deepEqual([byId("a").absorbed, byId("a").status], [["b"], "doing"])
    await sync()
    assert.equal(byId("a").status, "doing")
  })
})

describe("동기화와 아침 정리가 다르게 정하는 자리", () => {
  test("이미 반영한 PR 은 동기화만 조회하고, 정리는 반영하지 않은 PR 을 실행마다 한 번씩만 조회한다", async () => {
    Object.assign(states, { 3: "MERGED", 5: "OPEN" })
    const kept = ask("k", { pr: 3, "merged-pr": 3, stages: "merge=1", details: [step("1. PR #3 머지", true), step("2. [wait: 사용자] 확인", false)] })
    save(kept, ask("a", { pr: 5 }), ask("b", { pr: 5 }))
    assert.deepEqual((await sync()).viewed, ["3", "5"])
    // 앞의 둘은 정리가 먼저 돌린 동기화의 것이다
    assert.deepEqual((await tidy()).viewed, ["3", "5", "5"])
  })

  test("PR 상태를 읽지 못하면 동기화는 상태를 그대로 두고, 정리는 합치지 않아 상태를 정하지 않는다", async () => {
    save(ask("a", { status: "doing", pr: 9 }), ask("b"))
    await sync()
    assert.equal(byId("a").status, "doing")
    const before = items()
    await tidy()
    writeFileSync(join(tmp, "groups.json"), JSON.stringify([{ title: "묶음", items: ["a", "b"], reason: "이유" }]))
    const result = await tidy(["propose", join(tmp, "groups.json")], 1)
    assert.match(result.stdout, /연결된 PR 의 상태를 조회하지 못했다/)
    assert.deepEqual(items(), before)
  })

  test("작업 중으로 적힌 줄의 워크트리가 없으면 동기화는 끊긴 worker 로, 정리는 작업 중인 worker 로 본다", async () => {
    save(ask("a"), ask("b"))
    const lost = { workers: [worker("impl", "없는-워크트리", "d1", { branch: null })] }
    const result = await pick(() => change("b", lost), 1)
    assert.match(result.stdout, /worker 가 작업 중이다/)
    await sync()
    assert.deepEqual([byId("b").status, (byId("b").workers as Json[])[0].status], ["wait", "lost"])
  })

  test("board.auto_advance 를 읽지 못하면 두 명령 모두 상태를 정하지 않고, 이유는 동기화만 알린다", async () => {
    save(ask("a", { status: "doing", details: [step("1. 구현", false)] }), ask("b"))
    const broken = () => writeFileSync(join(tmp, ".orch/config.json"), JSON.stringify({ board: { auto_advance: "no" } }))
    const result = await pick(() => {
      change("a", { details: [step("1. [ask] 확인", false)] })
      broken()
    })
    assert.equal(result.stderr, "")
    assert.deepEqual([byId("a").absorbed, byId("a").status], [["b"], "doing"])
    assert.match((await sync()).stderr, /board\.auto_advance 를 읽지 못해 사람 차례 상태를 바꾸지 않는다/)
    assert.equal(byId("a").status, "doing")
  })
})

describe("동기화가 넘기는 값", () => {
  // 항목 a 는 p/same 의 feat/first 이고, 다른 작업인 q/same 의 feat/second 에는 머지된 PR 8 이 있다
  const finishedRow = (rest: Json = {}) => ({ workers: [worker("impl", "same", "d1", { status: "done", branch: "feat/first", endedAt: "2026-01-02", ...rest })] })
  const sameFolders: [string, boolean, Json][] = [
    ["worktree 칸", false, {}],
    ["worker 줄", false, finishedRow()],
    ["단계 묶음이 있는 worker 줄", false, { ...finishedRow({ stages: "merge=2" }), stages: "merge=1", details: [step("1. 앞 PR 머지", false), step("2. 후속 PR 머지", false)] }],
    ["worktree 칸", true, {}],
    ["worker 줄", true, finishedRow()],
  ]
  for (const [name, detached, rest] of sameFolders) {
    const state = detached ? "둘이고 자기 폴더가 브랜치를 놓았으면(rebase 중)" : "둘이면"
    test(`폴더 이름이 같은 워크트리가 ${state} ${name}에 함께 적힌 브랜치를 지켜, 다른 작업의 머지된 PR 을 연결하거나 항목을 닫지 않는다`, async () => {
      git(tmp, "worktree", "add", "-q", ...(detached ? ["--detach"] : ["-b", "feat/first"]), join(tmp, "p/same"))
      git(tmp, "worktree", "add", "-q", "-b", "feat/second", join(tmp, "q/same"))
      Object.assign(states, { 8: "MERGED", "info:8": { title: "다른 작업", headRefName: "feat/second" }, list: [{ number: 8, headRefName: "feat/second", title: "다른 작업", state: "MERGED" }] })
      save(ask("a", { status: "doing", worktree: "same", branch: "feat/first", details: [step("1. 구현", true)], ...rest }))
      await sync()
      const { status, branch, pr } = byId("a")
      assert.deepEqual([status, branch, pr], ["doing", "feat/first", undefined])
    })
  }

  test("단계를 모두 끝낸 기능 항목은 worker 가 끝난 틱이 아니라 다음 틱에 닫는다", async () => {
    git(tmp, "worktree", "add", "-q", "-b", "feat/a", join(tmp, "wt"))
    save(ask("a", { status: "doing", feature: "x/y", "feature-final-report": "d0", details: [step("1. 구현", true)], workers: [worker("impl", "wt", "d1", { branch: null })] }))
    await sync(["--worker-ends", '{"d1":"done"}'])
    assert.equal(byId("a").status, "doing")
    await sync()
    assert.equal(byId("a").status, "done")
  })

  test("되돌린 PR 은 stages 가 없는 항목에서만 열린 PR 로 세지 않는다", async () => {
    states["5"] = "OPEN"
    const undone = { pr: 5, "auto-undone": ["5"] }
    save(ask("plain", undone), ask("staged", { ...undone, stages: "merge=2", details: [step("1. [wait: 사용자] 답", false), step("2. PR #5 머지", false)] }))
    await sync()
    assert.deepEqual([byId("plain").status, byId("staged").status], ["wait", "doing"])
  })
})

describe("itemActivity", () => {
  const work = [step("1. 구현", false)]
  // 워크트리는 wt 하나만 남아 있다. asked 는 상태를 물은 PR 이다
  function look(item: Json, input: Partial<ActivityInput> = {}, prs: Record<string, PrSnapshot> = {}, autoAdvance: boolean | null = true) {
    const asked: string[] = []
    const snapshot = (pr: string): PrSnapshot => {
      asked.push(pr)
      return prs[pr] ?? { state: null, draft: false }
    }
    const repo = { branches: new Map<string, string[]>(), checkedOut: new Set(["feat/a"]), gone: (name: string) => name !== "wt", autoAdvance }
    return { ...itemActivity(repo, item, { skipPrs: new Set(), snapshot, ...input }), asked }
  }

  test("worker 를 적힌 줄, 도는 줄, 남은 폴더, 남은 브랜치로 나눠 낸다", () => {
    const none = { listed: false, working: false, folder: false, branch: false, alive: false }
    const row = (worktree: string, rest: Json = {}) => ({ workers: [worker("impl", worktree, "d1", { branch: null, ...rest })] })
    const cases: [string, Json, Partial<ActivityInput>, Partial<typeof none>][] = [
      ["아무것도 없다", {}, {}, {}],
      ["작업 중인 줄", row("wt"), {}, { listed: true, working: true, alive: true }],
      ["워크트리가 없어진 줄", row("없음"), {}, { listed: true }],
      ["이번에 끝나는 줄", row("wt"), { ends: { d1: "done" } }, { listed: true }],
      ["줄이 없는 옛 항목의 폴더", { worktree: "wt" }, {}, { listed: true, folder: true, alive: true }],
      ["끝난 줄이 있는 항목의 폴더", { worktree: "wt", ...row("wt", { status: "done" }) }, {}, { folder: true }],
      ["대표 브랜치의 워크트리", { branch: "feat/a" }, {}, { branch: true, alive: true }],
    ]
    for (const [name, item, input, expected] of cases) assert.deepEqual(look(ask("a", item), input).worker, { ...none, ...expected }, name)
  })

  test("브랜치는 worktree 의 워크트리가 연 것이고, 없으면 적힌 branch 다. 폴더 이름이 겹치면 적힌 branch 를 먼저 고른다", () => {
    const repo = {
      branches: new Map([
        ["wt", ["feat/open"]],
        ["same", ["feat/first", "feat/second"]],
        ["detached", ["", "feat/second"]],
      ]),
    }
    const cases: [Json, string][] = [
      [{ worktree: "wt", branch: "feat/a" }, "feat/open"],
      [{ worktree: "wt" }, "feat/open"],
      [{ worktree: "없음", branch: "feat/a" }, "feat/a"],
      [{ branch: "feat/a" }, "feat/a"],
      [{ worktree: "same", branch: "feat/first" }, "feat/first"],
      [{ worktree: "same", branch: "feat/second" }, "feat/second"],
      [{ worktree: "same", branch: "feat/a" }, "feat/a"],
      [{ worktree: "detached", branch: "feat/first" }, "feat/first"],
      [{ worktree: "detached" }, "feat/second"],
      [{ worktree: "same" }, "feat/second"],
      [{}, ""],
    ]
    for (const [item, expected] of cases) assert.equal(currentBranch(repo, item), expected, JSON.stringify(item))
  })

  test("뺀 PR 은 묻지 않고, 나머지 가운데 하나라도 읽지 못하면 상태를 정하지 않는다", () => {
    const open = { state: "OPEN", draft: false }
    const item = ask("a", { pr: "3, 5, 7" })
    const read = look(item, { skipPrs: new Set(["3"]) }, { 5: open, 7: { state: "CLOSED", draft: false } })
    assert.deepEqual(
      [read.asked, read.prs, read.status],
      [
        ["5", "7"],
        [
          { pr: "5", ...open },
          { pr: "7", state: "CLOSED", draft: false },
        ],
        "doing",
      ],
    )
    assert.equal(look(item, { skipPrs: new Set(["3"]) }, { 5: open }).status, null)
  })

  test("다른 저장소의 PR 은 묻지 않고 draft 가 아닌 열린 PR 로 센다", () => {
    const draft = { 5: { state: "OPEN", draft: true } }
    assert.equal(look(ask("a", { pr: 5 }), {}, draft).status, null)
    const read = look(ask("a", { pr: 5 }), { elsewhere: ["8"] }, draft)
    assert.deepEqual([read.asked, read.status], [["5"], "doing"])
    assert.equal(look(ask("a"), { elsewhere: ["8"] }).status, "doing")
    assert.equal(look(ask("a", { status: "doing" }), { elsewhere: ["8"] }).status, null)
  })

  test("이번에 닫는 단계를 빼고 사람 차례를 정한다", () => {
    const item = ask("a", { status: "doing", details: [step("1. 구현", false), step("2. [wait: 사용자] 답", false)] })
    assert.equal(look(item).status, null)
    assert.equal(look(item, { closing: new Set([1]) }).status, "wait")
  })

  test("자동 진행을 끄면 [ask] 를 작업 단계로 보고, 설정을 읽지 못하면 상태를 정하지 않는다", () => {
    const item = ask("a", { details: [step("1. [ask] 확인", false)] })
    assert.deepEqual(
      [true, false, null].map((autoAdvance) => look(item, {}, {}, autoAdvance).status),
      [null, "doing", null],
    )
    assert.equal(look(ask("a", { details: work }), {}, {}, null).status, null)
  })

  test("단계도 진행률도 없는 항목은 worker 가 살아 있어도 doing 으로 올리지 않고, decide 는 바꾸지 않는다", () => {
    assert.equal(look(ask("a", { details: undefined, worktree: "wt" })).status, null)
    assert.equal(look(ask("a", { details: undefined, worktree: "wt", progress: "0/2" })).status, "doing")
    assert.equal(look(ask("a", { status: "decide", details: work, worktree: "wt" })).status, null)
  })
})
