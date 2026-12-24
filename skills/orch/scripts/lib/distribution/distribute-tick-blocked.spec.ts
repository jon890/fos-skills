// 분배가 상한, 동시 예약, 장부 잠금, 넘길 수 없는 기능, 커밋하지 않은 변경 때문에 넘기지 않거나 기다리는 경우를 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { claimMarker, ISSUE, KEY } from "../../../tests/helpers/claims-fixture.ts"
import { B, MIN, T0, handoff, reserve, world, gitA, tick, waitFile, waits, enqueue, items, setItems, box, patchGh, ledger, kinds } from "../../../tests/helpers/distribute-tick-world.ts"
import type { World } from "../../../tests/helpers/distribute-tick-world.ts"

describe("기다린 기능을 다른 인스턴스로 넘긴다", () => {
  test("인스턴스가 상한에 차면 넘기지 않고 기다리다가, 넘긴 기능의 이슈가 닫히면 다음 기능을 넘긴다", async () => {
    const w = world()
    writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, max: 1 }] } }))
    setItems(w.a, [...items(w.a), { id: "feat-b", title: "둘째 기능", status: "wait" }])
    enqueue(w.a, "w1", "feat-a", 0)
    enqueue(w.a, "w2", "feat-b", 1)
    assert.match((await tick(w.a, 20)).notices[0].text, /^feat-a env-b /, "한 틱에 한 기능만, 먼저 등록한 기능부터 넘긴다")
    assert.equal(waits(w.a).length, 1)
    const full = await tick(w.a, 21)
    assert.deepEqual(kinds(full), ["DISTRIBUTE-HELD"])
    assert.match(full.notices[0].text, /^feat-b full .*env-b 1\/1/)
    assert.equal(waits(w.a)[0].distributeNote?.split(" ")[0], "full")
    assert.deepEqual((await tick(w.a, 22)).notices, [], "상한에 찬 동안 같은 이유를 다시 알리지 않는다")
    assert.equal(box(w).length, 1)

    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    const next = await tick(w.a, 30)
    assert.deepEqual(kinds(next), ["DISTRIBUTED"])
    assert.match(next.notices[0].text, /^feat-b env-b /)
    assert.equal(ledger(w.a).find((row) => row.item === "feat-a")?.endReason, "issue-closed")
    assert.equal(ledger(w.a).filter((row) => !row.endedAt).length, 1)
  })

  test("여러 저장소가 같은 인스턴스에 예약을 요청하면 장부에 상한만큼만 남긴다", async () => {
    const w = world()
    const picks = []
    for (const repo of ["repo-1", "repo-2", "repo-3", "repo-4", "repo-5", "repo-6"]) {
      const picked = await reserve(w.a, repo, "feat-a", 2)
      picks.push("instance" in picked ? picked.instance.id : picked.reason)
    }
    assert.deepEqual(picks, ["env-b", "env-b", "full", "full", "full", "full"])
    assert.equal(ledger(w.a).length, 2)
  })

  test("다른 저장소가 넘긴 기능의 장부 줄은 이 저장소의 인계 기록에 없어도 끝내지 않는다", async () => {
    const w = world()
    mkdirSync(join(w.a.machine, "distribute"), { recursive: true })
    const at = new Date(T0 - 60 * MIN).toISOString()
    writeFileSync(
      join(w.a.machine, "distribute", "ledger.json"),
      JSON.stringify({
        id: "g1",
        rows: [
          { instance: B.id, repo: w.b.repo, item: "other-a", handoff: "ho-other", recordedAt: at },
          { instance: B.id, repo: w.b.repo, item: "other-b", recordedAt: at },
        ],
      }),
    )
    await tick(w.a, 15)
    assert.deepEqual(
      ledger(w.a).map((row) => [row.item, row.endedAt ?? null]),
      [
        ["other-a", null],
        ["other-b", null],
      ],
    )
  })

  test("없어진 저장소가 넘긴 기능의 장부 줄은 이슈가 닫혔을 때만 끝내고, 열려 있거나 읽지 못하면 남긴다", async () => {
    const w = world()
    mkdirSync(join(w.a.machine, "distribute"), { recursive: true })
    const at = new Date(T0 - 60 * MIN).toISOString()
    const gone = join(w.root, "gone")
    writeFileSync(
      join(w.a.machine, "distribute", "ledger.json"),
      JSON.stringify({
        id: "g1",
        rows: [
          { instance: B.id, repo: gone, item: "gone-a", issue: ISSUE, handoff: "ho-gone-a", recordedAt: at },
          { instance: B.id, repo: gone, item: "gone-b", issue: ISSUE.replace(/7$/, "404"), handoff: "ho-gone-b", recordedAt: at },
        ],
      }),
    )
    const ends = () => ledger(w.a).map((row) => [row.item, row.endReason ?? null])
    await tick(w.a, 15)
    assert.deepEqual(ends(), [
      ["gone-a", null],
      ["gone-b", null],
    ])
    patchGh(w, (state) => {
      state.issues[KEY].state = "closed"
    })
    await tick(w.a, 30)
    assert.deepEqual(ends(), [
      ["gone-a", "issue-closed"],
      ["gone-b", null],
    ])
  })

  test("죽은 프로세스가 오래전에 남긴 장부 잠금은 회수하고 예약한다", async () => {
    const w = world()
    const dir = join(String(w.a.env.ORCH_MACHINE_DIR), "distribute")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "lock"), JSON.stringify({ pid: 999_999, identity: "gone", token: "t" }))
    const old = (Date.now() - 60_000) / 1000
    utimesSync(join(dir, "lock"), old, old)
    const picked = await reserve(w.a, "repo-1", "feat-a", 2)
    assert.deepEqual(picked, { instance: { id: B.id, max: 2 } })
    assert.equal(ledger(w.a).length, 1)
  })

  const refusals: Array<[string, (w: World) => void | Promise<void>, RegExp]> = [
    ["이 맥에서 일하는 worker 가 있는 기능", (w) => setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: join(w.root, "none"), role: "impl", status: "working" }] }]), /^feat-a working /],
    [
      "push 하지 않은 로컬 브랜치가 있는 기능",
      (w) => {
        gitA(w, w.a.repo, "branch", "feat/local")
        setItems(w.a, [{ ...items(w.a)[0], branch: "feat/local" }])
      },
      /^feat-a unpushed GitHub 에 feat\/local 브랜치가 없다/,
    ],
    [
      "다른 인스턴스가 이슈를 맡은 기능",
      (w) =>
        patchGh(w, (state) => {
          state.issues[KEY].comments = [{ id: 1, ...claimMarker("jon890", B) }] as never
        }),
      /^feat-a not-ours /,
    ],
    [
      "이어 띄우는 요청",
      (w) => {
        writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map((row) => ({ ...row, command: "resume", resumeDispatch: "ctx_1" }))))
      },
      /^feat-a not-new /,
    ],
    [
      "보드 항목을 찾지 못한 띄우기",
      (w) => {
        writeFileSync(waitFile(w.a), JSON.stringify(waits(w.a).map(({ item: _item, ...row }) => row)))
      },
      /^w1 no-item /,
    ],
    [
      "인계 준비 표시가 있는 기능",
      async (w) => {
        const prepared = await handoff(w.a, "feat-a", "--on", B.environment, "--prepare")
        assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr)
      },
      /^feat-a handoff /,
    ],
    ["기능 폴더가 다른 저장소에 있는 기능", (w) => setItems(w.a, [{ ...items(w.a)[0], "feature-repo": w.b.repo }]), /^feat-a other-repo /],
  ]
  for (const [name, arrange, expected] of refusals) {
    test(`넘길 수 없는 기능은 넘기지 않고 이유를 한 번 알린다: ${name}`, async () => {
      const w = world()
      enqueue(w.a, "w1", "feat-a")
      await arrange(w)
      const held = await tick(w.a, 15)
      assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
      assert.match(held.notices[0].text, expected)
      assert.equal(box(w).length, 0)
      assert.equal(waits(w.a).length, 1)
      assert.deepEqual((await tick(w.a, 16)).notices, [])
    })
  }

  test("커밋하지 않은 변경이 있는 기능 워크트리가 있으면 넘기지 않는다", async () => {
    const w = world()
    const worktree = join(w.root, "wt-a")
    gitA(w, w.a.repo, "worktree", "add", "-q", "-b", "feat/a", worktree)
    writeFileSync(join(worktree, "dirty.txt"), "x")
    enqueue(w.a, "w1", "feat-a", 0, { worktree })
    assert.match((await tick(w.a, 15)).notices[0].text, /^feat-a dirty /)
  })

  test("끝난 worker 가 다른 브랜치의 워크트리에 커밋하지 않은 변경을 남겼으면 넘기지 않는다. 보드는 워크트리를 폴더 이름으로만 적는다", async () => {
    const w = world()
    const worktree = join(w.root, "wt-old")
    gitA(w, w.a.repo, "worktree", "add", "-q", "-b", "feat/old", worktree)
    writeFileSync(join(worktree, "dirty.txt"), "x")
    setItems(w.a, [{ ...items(w.a)[0], workers: [{ worktree: "wt-old", branch: "feat/old", role: "impl", status: "done" }] }])
    enqueue(w.a, "w1", "feat-a")
    const held = await tick(w.a, 15)
    assert.deepEqual(kinds(held), ["DISTRIBUTE-HELD"])
    assert.match(held.notices[0].text, /^feat-a dirty /)
    assert.equal(box(w).length, 0)
  })
})
