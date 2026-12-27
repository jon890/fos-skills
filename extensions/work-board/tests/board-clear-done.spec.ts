// clear-done 의 단계 정리를 저장소 interface(transact)로 본다. 건너뛴 이유의 글과 사용법 오류는 runIn 으로 본다
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { test } from "node:test"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, valueOf } from "./board-tx.ts"

const json = (stdout: string) => JSON.parse(stdout)
const row = (file: string, id: string) => itemOf(file, id) as Record<string, any>

test("보드 확장에서도 다른 항목의 다음 단계에 적힌 대기 번호를 같은 저장에서 옮긴다", () => {
  const t = tempBoard()
  try {
    seed(
      t.file,
      {
        id: "a",
        status: "doing",
        details: [
          { text: "1. 준비", done: true },
          { text: "3. 작업", done: false },
        ],
      },
      { id: "b", status: "wait", next: [{ text: "1. [wait: a 3번 완료] 검토", done: false }] },
    )
    const result = runIn(t.file, ["clear-done", "a"])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(row(t.file, "b").next, [{ text: "1. [wait: a 1번 완료] 검토", done: false }])
    assert.deepEqual(row(`${t.file}.bak`, "b").next, [{ text: "1. [wait: a 3번 완료] 검토", done: false }])
  } finally {
    t.cleanup()
  }
})

test("끝난 단계를 지우고 남은 단계를 1번부터 다시 매기며 stages 와 worker 줄 stages 를 새 번호로 바꾼다", () => {
  const t = tempBoard()
  try {
    seed(t.file, {
      id: "a",
      status: "doing",
      stages: "pr=1,merge=2,deploy=3",
      details: [
        { text: "1. [pr] PR", done: true },
        { text: "2. [merge] 머지", done: true },
        { text: "참고", done: true },
        { text: "3. [deploy] 배포", done: false },
        { text: "4) [auto] 확인 (#12 merge)", done: false },
        { text: "5. 후속 PR", done: true },
        { text: "6. 후속 머지", done: false },
      ],
      workers: [
        { role: "impl", worktree: "wa" },
        { role: "follow", worktree: "wb", stages: "pr=5,merge=6" },
      ],
    })
    const before = readFileSync(t.file, "utf8")
    const result = tx(t.file, { kind: "clear-done", id: "a" })
    assert.equal(kindOf(result), "ok", JSON.stringify(result))
    assert.deepEqual(valueOf(result), {
      cleared: [
        {
          id: "a",
          removed: 3,
          progress: [0, 3],
          renumbered: [
            { from: 3, to: 1, was: "3. [deploy] 배포", now: "1. [deploy] 배포" },
            { from: 4, to: 2, was: "4) [auto] 확인 (#12 merge)", now: "2) [auto] 확인 (#12 merge)" },
            { from: 6, to: 3, was: "6. 후속 머지", now: "3. 후속 머지" },
          ],
        },
      ],
      skipped: [],
    })
    const after = row(t.file, "a")
    assert.deepEqual(after.details, [
      { text: "참고", done: true },
      { text: "1. [deploy] 배포", done: false },
      { text: "2) [auto] 확인 (#12 merge)", done: false },
      { text: "3. 후속 머지", done: false },
    ])
    assert.equal(after.stages, "deploy=1")
    assert.deepEqual(after.workers, [
      { role: "impl", worktree: "wa" },
      { role: "follow", worktree: "wb", stages: "merge=3" },
    ])
    assert.equal(readFileSync(`${t.file}.bak`, "utf8"), before)
  } finally {
    t.cleanup()
  }
})

test("사건 단계가 모두 끝나 지워지면 stages 칸을 지우고, merge 단계를 잃은 worker 줄은 stages 를 지운다", () => {
  const t = tempBoard()
  try {
    seed(t.file, {
      id: "a",
      status: "doing",
      stages: "pr=1,merge=2",
      next: [
        { text: "1. [pr] PR", done: true },
        { text: "2. [merge] 머지", done: true },
        { text: "3. 사용자 확인", done: false },
      ],
      workers: [{ role: "follow", worktree: "wb", stages: "pr=3,merge=2" }],
    })
    assert.equal(kindOf(tx(t.file, { kind: "clear-done", id: "a" })), "ok")
    const after = row(t.file, "a")
    assert.deepEqual(after.next, [{ text: "1. 사용자 확인", done: false }])
    assert.equal("stages" in after, false)
    assert.deepEqual(after.workers, [{ role: "follow", worktree: "wb" }])
  } finally {
    t.cleanup()
  }
})

test("명시 진행률은 끝낸 수를 지워 0/<남은 수> 가 된다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "p", status: "doing", progress: "17/18" })
    assert.deepEqual(valueOf(tx(t.file, { kind: "clear-done", id: "p" }))?.cleared, [{ id: "p", removed: 17, progress: [0, 1], renumbered: [] }])
    assert.equal(row(t.file, "p").progress, "0/1")
  } finally {
    t.cleanup()
  }
})

test("끝난 단계가 없는 항목, 모두 끝난 항목, done 항목은 건너뛰고 보드를 쓰지 않는다", () => {
  const t = tempBoard()
  try {
    seed(
      t.file,
      { id: "none", status: "doing", details: [{ text: "1. [merge] 머지 (#3 merge)", done: false }] },
      {
        id: "all",
        status: "doing",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: true },
        ],
      },
      {
        id: "closed",
        status: "done",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: false },
        ],
      },
      {
        id: "twice",
        status: "doing",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: false },
          { text: "2. c", done: false },
        ],
      },
    )
    const before = readFileSync(t.file, "utf8")
    for (const id of ["none", "all", "closed", "twice"]) {
      const result = tx(t.file, { kind: "clear-done", id })
      assert.equal(result.ok && result.saved, false, id)
      const value = valueOf(result) as { cleared: unknown[]; skipped: { id: string }[] }
      assert.deepEqual(value.cleared, [])
      assert.deepEqual(
        value.skipped.map((one) => one.id),
        [id],
      )
    }
    // 묶음은 지울 것이 없는 항목과 done 항목을 알리지 않는다
    const all = tx(t.file, { kind: "clear-done", all: true })
    assert.ok(all.ok)
    assert.equal(all.saved, false)
    assert.equal(all.outcomes.length, 1)
    const skipped = all.outcomes[0].value?.skipped as { id: string }[] | undefined
    assert.ok(skipped)
    assert.deepEqual(
      skipped.map((one) => one.id),
      ["all", "twice"],
    )
    assert.equal(readFileSync(t.file, "utf8"), before)
    assert.equal(existsSync(`${t.file}.bak`), false)
    assert.equal(kindOf(tx(t.file, { kind: "clear-done", id: "missing" })), "no-item")
  } finally {
    t.cleanup()
  }
})

test("건너뛴 항목의 결과 JSON 은 종료 코드 0 과 이유 글을 낸다", () => {
  const t = tempBoard()
  try {
    seed(
      t.file,
      { id: "none", status: "doing", details: [{ text: "1. [merge] 머지 (#3 merge)", done: false }] },
      {
        id: "all",
        status: "doing",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: true },
        ],
      },
      {
        id: "closed",
        status: "done",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: false },
        ],
      },
      {
        id: "twice",
        status: "doing",
        details: [
          { text: "1. a", done: true },
          { text: "2. b", done: false },
          { text: "2. c", done: false },
        ],
      },
    )
    for (const [id, reason] of [
      ["none", /끝난 단계가 없다/],
      ["all", /모든 단계가 끝난 항목/],
      ["closed", /done 항목/],
      ["twice", /같은 번호/],
    ] as const) {
      const result = runIn(t.file, ["clear-done", id])
      assert.equal(result.code, 0, result.stderr)
      const body = json(result.stdout)
      assert.deepEqual(body.cleared, [])
      assert.match(body.skipped[0].reason, reason)
    }
    assert.equal(runIn(t.file, ["clear-done", "missing"]).code, 1)
  } finally {
    t.cleanup()
  }
})

test("묶음은 done 이 아닌 모든 항목에 한 번에 적용하고 --except 항목은 건너뛴다", () => {
  const t = tempBoard()
  try {
    const steps = () => [
      { text: "1. a", done: true },
      { text: "2. b", done: false },
    ]
    seed(t.file, { id: "a", status: "doing", details: steps() }, { id: "b", status: "wait", next: steps() }, { id: "c", status: "doing", details: steps() })
    const value = valueOf(tx(t.file, { kind: "clear-done", all: true, except: ["c"] })) as { cleared: { id: string }[]; skipped: { id: string }[] }
    assert.deepEqual(
      value.cleared.map((one) => one.id),
      ["a", "b"],
    )
    assert.deepEqual(
      value.skipped.map((one) => one.id),
      ["c"],
    )
    assert.deepEqual(row(t.file, "b").next, [{ text: "1. b", done: false }])
    assert.deepEqual(row(t.file, "c").details, steps())
    // 건너뛴 이유 글은 CLI 결과 JSON 으로 본다. a, b 는 이미 정리돼 묶음이 알리지 않는다
    assert.deepEqual(json(runIn(t.file, ["clear-done", "--all", "--except", "c"]).stdout), { cleared: [], skipped: [{ id: "c", reason: "열린 단계 승인이 있다" }] })
  } finally {
    t.cleanup()
  }
})

test("사용법이 틀리면 2 다", () => {
  const t = tempBoard()
  try {
    seed(t.file, { id: "a", status: "doing" })
    for (const args of [["clear-done"], ["clear-done", "a", "--all"], ["clear-done", "a", "--except", "b"], ["clear-done", "a", "b"], ["del-done", "--all", "--except", "a"]])
      assert.equal(runIn(t.file, args).code, 2, args.join(" "))
  } finally {
    t.cleanup()
  }
})
