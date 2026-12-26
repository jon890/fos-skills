// worker 줄 동작을 임시 보드로 본다. 상태 규칙은 저장소 interface(tx)로, 사용법 오류와 읽기 출력은 runIn 으로 본다
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { linesRev } from "../../../modules/work-board/item.ts"
import { transact } from "../../../modules/work-board/store.ts"
import { tempBoard } from "./board-run.ts"
import { runIn } from "./board-main-run.ts"
import { itemOf, kindOf, seed, tx, type BoardOp } from "./board-tx.ts"

type Add = Extract<BoardOp, { kind: "worker-add" }>
const saved = (file: string) => itemOf(file, "a")!
const workers = (file: string) => saved(file).workers as Record<string, unknown>[]

const ok = (file: string, ...ops: BoardOp[]) => {
  const r = tx(file, ...ops)
  assert.equal(kindOf(r), "ok", JSON.stringify(r))
  return r
}

const add = (role: string, worktree: string, extra: Partial<Omit<Add, "fields">> & { fields?: Omit<Add["fields"], "worktree"> } = {}): BoardOp => {
  const { fields, ...rest } = extra
  return { kind: "worker-add", id: "a", role, fields: { worktree, ...fields }, ...rest }
}

test("기능 저장소가 비어 있는 옛 항목에도 worker를 붙이고 저장소를 채운다", () => {
  const b = tempBoard()
  try {
    const feature = "docs/features/a"
    const attach = (worktree: string, repo: string, folder = feature) => tx(b.file, add("impl", worktree, { featureStages: ["기능 verify"], fields: { feature: folder, "feature-repo": repo } }))
    for (const featureRepo of [undefined, ""]) {
      seed(b.file, { id: "a", status: "doing", feature, "feature-repo": featureRepo })
      const result = attach("w", "/repo")
      assert.equal(kindOf(result), "ok", JSON.stringify(result))
      assert.equal(saved(b.file)["feature-repo"], "/repo")
      assert.equal(workers(b.file)[0].worktree, "w")
    }
    const before = readFileSync(b.file, "utf8")
    // 다른 기능이 연결된 항목에는 붙이지 않는다
    assert.equal(kindOf(attach("w2", "/other")), "invalid")
    assert.equal(kindOf(attach("w2", "/repo", "docs/features/b")), "invalid")
    assert.equal(readFileSync(b.file, "utf8"), before)
  } finally {
    b.cleanup()
  }
})

test("worker 줄의 추가, 재시도, 끝남과 대표 칸", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", stepAt: "old", details: ["1. 구현"] })
    const rev = linesRev(saved(b.file))
    ok(b.file, add("impl", "w1", { fields: { branch: "b1" }, dispatch: "d1" }))
    ok(b.file, add("follow", "w2", { fields: { branch: "b2" }, dispatch: "d2" }))
    ok(b.file, add("review", "r1", { fields: { pr: "#5" } }))
    assert.equal(saved(b.file).worktree, "w2")
    assert.equal(saved(b.file).stepAt, "old")
    assert.equal(linesRev(saved(b.file)), rev)
    ok(b.file, add("verify", "w2", { fields: { branch: "b9" }, dispatch: "d3" }))
    assert.equal(workers(b.file).length, 3)
    assert.equal(workers(b.file)[1].role, "follow")
    assert.equal(workers(b.file)[1].branch, "b9")
    // item 조회 출력에도 worker 줄이 보인다
    const shown = runIn(b.file, ["item", "a"])
    assert.equal(shown.code, 0, shown.stderr)
    assert.equal(JSON.parse(shown.stdout).workers.length, 3)
    ok(b.file, { kind: "worker-end", id: "a", result: "done", dispatch: "d3" })
    assert.equal(saved(b.file).worktree, "w1")
    const before = readFileSync(b.file, "utf8")
    ok(b.file, { kind: "worker-end", id: "a", result: "done", dispatch: "missing" })
    assert.equal(readFileSync(b.file, "utf8"), before)
    ok(b.file, { kind: "worker-end", id: "a", result: "lost", worktree: "w1", clear: true })
    assert.equal(saved(b.file).worktree, undefined)
    ok(b.file, { kind: "set", id: "a", status: "done", fields: { title: "T" } })
    ok(b.file, add("review", "r2"))
    ok(b.file, { kind: "step", id: "a", number: 1 })
    assert.equal(saved(b.file).status, "done")
    assert.equal(workers(b.file).length, 4)
  } finally {
    b.cleanup()
  }
})

test("옛 대표를 옮기고 역할과 dispatch 를 보존한다", () => {
  const b = tempBoard()
  try {
    for (const [role, dispatch, worktree, expected] of [
      ["impl", "d0", "old", "working"],
      ["impl", "", "old", "done"],
      ["review", "d0", "old", "working"],
    ]) {
      seed(b.file, { id: "a", status: "done", worktree, branch: "feat/old" })
      ok(b.file, add("follow", "new", { keepCurrent: role, ...(dispatch ? { keepDispatch: dispatch } : {}) }))
      const rows = workers(b.file)
      assert.equal(rows[0].role, role)
      assert.equal(rows[0].status, expected)
      assert.equal(rows[0].dispatch, dispatch || null)
      assert.equal(rows.length, 2)
    }
    seed(b.file, { id: "a", worktree: "old" })
    ok(b.file, add("follow", "old", { keepCurrent: "impl" }))
    assert.equal(workers(b.file).length, 1)
  } finally {
    b.cleanup()
  }
})

test("대표가 빈 옛 항목에는 빈 구현 줄을 만들지 않는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "done", worktree: "", branch: "old" })
    ok(b.file, add("review", "review", { keepCurrent: "impl", keepDispatch: "old" }))
    const rows = workers(b.file)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].role, "review")
    assert.equal(rows[0].worktree, "review")
  } finally {
    b.cleanup()
  }
})

test("끝난 옛 대표는 dispatch 를 이어받지 않으면 끝난 줄로 남는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", worktree: "old", details: ["1. 구현"] })
    ok(b.file, add("review", "review", { keepCurrent: "impl" }))
    const rows = workers(b.file)
    assert.equal(rows[0].status, "done")
    assert.equal(rows[0].dispatch, null)
    assert.equal(typeof rows[0].endedAt, "string")
  } finally {
    b.cleanup()
  }
})

test("worker 명령의 잘못된 옵션을 거절한다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a" })
    for (const args of [
      ["worker-add", "a", "unknown", "--worktree", "w"],
      ["worker-add", "a", "impl"],
      ["worker-add", "a", "impl", "--worktree", "w", "--keep-current", "unknown"],
      ["worker-end", "a", "done", "--dispatch", "d", "--worktree", "w"],
      ["set", "a", "--dispatch", "d"],
      ["worker-add", "a", "impl", "--worktree", "w", "--clear"],
    ])
      assert.equal(runIn(b.file, args).code, 2, args.join(" "))
  } finally {
    b.cleanup()
  }
})

test("대표로 바뀐 줄의 브랜치가 없으면 옛 브랜치를 지운다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", branch: "old" })
    ok(b.file, add("impl", "w1", { dispatch: "d1" }))
    assert.equal(saved(b.file).branch, undefined)
    ok(b.file, add("follow", "w2", { fields: { branch: "b2" }, dispatch: "d2" }))
    assert.equal(saved(b.file).branch, "b2")
    ok(b.file, { kind: "worker-end", id: "a", result: "done", dispatch: "d2" })
    assert.equal(saved(b.file).worktree, "w1")
    assert.equal(saved(b.file).branch, undefined)
  } finally {
    b.cleanup()
  }
})

test("같은 대표 워크트리의 재시도에서 브랜치를 못 읽으면 기존 값을 둔다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", worktree: "w1", branch: "feat/kept", workers: [{ role: "impl", worktree: "w1", branch: null, dispatch: "old", status: "working", at: "2026-01-01" }] })
    ok(b.file, add("impl", "w1", { dispatch: "retry" }))
    assert.equal(saved(b.file).branch, "feat/kept")
    assert.equal(workers(b.file)[0].dispatch, "retry")
  } finally {
    b.cleanup()
  }
})

test("worker-add --stages 를 저장하고 다시 쓸 때 주지 않으면 그대로 둔다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", stages: "pr=1,merge=2", details: ["1. PR", "2. 머지"] })
    ok(b.file, add("follow", "w2", { fields: { branch: "b2", stages: "pr=3,merge=4" } }))
    assert.equal(workers(b.file)[0].stages, "pr=3,merge=4")
    ok(b.file, add("follow", "w2", { dispatch: "again" }))
    assert.equal(workers(b.file)[0].stages, "pr=3,merge=4")
    assert.equal(workers(b.file)[0].dispatch, "again")
  } finally {
    b.cleanup()
  }
})

test("worker-add --stages 는 「PR 머지」 한 줄 묶음의 merge=M 도 받는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a", status: "doing", stages: "merge=1", details: ["1. PR #7 머지", "2. PR 머지 (w2)"] })
    ok(b.file, add("follow", "w2", { fields: { branch: "b2", stages: "merge=2" } }))
    assert.equal(workers(b.file)[0].stages, "merge=2")
  } finally {
    b.cleanup()
  }
})

test("worker-add --todo-steps 를 저장하고 재시도에서 그대로 두며 clear-done 이 번호를 다시 매긴다", () => {
  const b = tempBoard()
  try {
    seed(b.file, {
      id: "a",
      status: "doing",
      details: [
        { text: "1. 옛 일", done: true },
        { text: "2. 조사", done: false },
        { text: "3. 정리", done: false },
      ],
    })
    ok(b.file, add("impl", "w", { todoSteps: "1=2,2=3" }))
    assert.equal(workers(b.file)[0]["todo-steps"], "1=2,2=3")
    ok(b.file, add("impl", "w", { dispatch: "retry" }))
    assert.equal(workers(b.file)[0]["todo-steps"], "1=2,2=3")
    ok(b.file, { kind: "clear-done", id: "a" })
    assert.equal(workers(b.file)[0]["todo-steps"], "1=1,2=2")
    // 꼴이 틀린 --todo-steps 는 사용법 오류다
    assert.equal(runIn(b.file, ["worker-add", "a", "impl", "--worktree", "w", "--todo-steps", "1=x"]).code, 2)
  } finally {
    b.cleanup()
  }
})

test("worker-add 의 잘못된 --stages 와 worker-set 의 잘못된 인자는 종료 코드 2 다", () => {
  const b = tempBoard()
  try {
    seed(b.file, { id: "a" })
    for (const args of [
      ["worker-add", "a", "follow", "--worktree", "w", "--stages", "pr=3"],
      ["worker-add", "a", "follow", "--worktree", "w", "--stages", "pr=3,merge=4,deploy=5"],
      ["worker-add", "a", "follow", "--worktree", "w", "--stages", "x"],
      ["worker-set", "a"],
      ["worker-set", "a", "--pr", "7"],
    ])
      assert.equal(runIn(b.file, args).code, 2, args.join(" "))
  } finally {
    b.cleanup()
  }
})

test("worker-set 은 줄의 pr 만 바꾸고 끝난 줄의 status 와 대표 칸을 건드리지 않는다", () => {
  const b = tempBoard()
  try {
    seed(b.file, {
      id: "a",
      status: "doing",
      worktree: "w2",
      branch: "b2",
      stepAt: "old",
      details: ["1. 구현"],
      workers: [
        { role: "impl", worktree: "w1", branch: "b1", dispatch: "d1", status: "done", pr: null, at: "2026-01-01", endedAt: "2026-01-02" },
        { role: "follow", worktree: "w2", branch: "b2", dispatch: "d2", status: "working", pr: null, at: "2026-01-03", endedAt: null },
      ],
    })
    ok(b.file, { kind: "worker-set", id: "a", worktree: "w1", pr: "#7" })
    const rows = workers(b.file)
    assert.equal(rows[0].pr, 7)
    assert.equal(rows[0].status, "done")
    assert.equal(rows[1].pr, null)
    assert.equal(saved(b.file).worktree, "w2")
    assert.equal(saved(b.file).stepAt, "old")
    const before = readFileSync(b.file, "utf8")
    // 맞는 줄이 없으면 거절하지 않고 바뀐 것 없이 끝나며 저장하지 않는다
    const none = ok(b.file, { kind: "worker-set", id: "a", worktree: "missing", pr: "9" })
    assert.deepEqual(none.ok && [none.outcomes[0].changed, none.saved], [false, false])
    assert.equal(readFileSync(b.file, "utf8"), before)
  } finally {
    b.cleanup()
  }
})

test("후속 묶음 단계는 사건 단계라 step-mark 가 거절한다", () => {
  const b = tempBoard()
  try {
    seed(b.file, {
      id: "a",
      status: "doing",
      stages: "pr=1,merge=2",
      details: ["1. PR", "2. 머지", "3. PR (wb)", "4. 머지 (wb)", "5. 확인"],
      workers: [{ role: "follow", worktree: "wb", branch: "b", dispatch: "d", status: "working", pr: null, stages: "pr=3,merge=4", at: "2026-01-03", endedAt: null }],
    })
    assert.equal(kindOf(tx(b.file, { kind: "step-mark", id: "a", number: 3, mark: "auto" })), "invalid")
    assert.equal(kindOf(tx(b.file, { kind: "step-mark", id: "a", number: 4, mark: "ask" })), "invalid")
    ok(b.file, { kind: "step-mark", id: "a", number: 5, mark: "ask" })
    // worker 줄의 stages 가 가리키는 단계의 글을 바꾸면 경고한다
    const edit = tx(b.file, { kind: "step-edit", id: "a", number: 3, text: "3. PR 바뀜" })
    assert.equal(
      edit.warnings.some((one) => one.kind === "stage-text"),
      true,
      JSON.stringify(edit),
    )
  } finally {
    b.cleanup()
  }
})

test("worker-link 는 줄의 pr 과 항목 pr 칸을 한 번에 쓰고 맞는 줄이 없으면 아무것도 쓰지 않고 거절한다", () => {
  const b = tempBoard()
  try {
    seed(b.file, {
      id: "a",
      status: "doing",
      pr: 78,
      stepAt: "old",
      details: ["1. 구현"],
      workers: [{ role: "follow", worktree: "wb", branch: "b", dispatch: "d", status: "done", pr: null, at: "2026-01-03", endedAt: "2026-01-04" }],
    })
    // 트랜잭션 한 번이 줄의 pr 과 항목 pr 칸을 함께 바꾼다
    const linked = transact(b.file, () => [{ kind: "worker-link", id: "a", worktree: "wb", pr: "#77" }], { recompute: false })
    assert.deepEqual(linked.ok && [linked.saved, linked.outcomes.length], [true, 1])
    assert.equal(saved(b.file).pr, "78, 77")
    const rows = workers(b.file)
    assert.equal(rows[0].pr, 77)
    assert.equal(rows[0].status, "done")
    assert.equal(saved(b.file).stepAt, "old")
    const before = readFileSync(b.file, "utf8")
    ok(b.file, { kind: "worker-link", id: "a", worktree: "wb", pr: "77" })
    assert.equal(readFileSync(b.file, "utf8"), before)
    // 맞는 줄이 없으면 거절하고 줄과 항목 pr 칸 둘 다 그대로다
    assert.equal(kindOf(tx(b.file, { kind: "worker-link", id: "a", worktree: "missing", pr: "9" })), "invalid")
    assert.equal(readFileSync(b.file, "utf8"), before)
    for (const args of [
      ["worker-link", "a", "--worktree", "wb"],
      ["worker-link", "a", "--pr", "9"],
      ["worker-link", "a", "--worktree", "wb", "--pr", "1, 2"],
    ])
      assert.equal(runIn(b.file, args).code, 2, args.join(" "))
  } finally {
    b.cleanup()
  }
})
