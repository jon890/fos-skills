import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { MAX_PAGES, NewestDispatches, PAGE } from "./newest-dispatches.ts"

const row = (dispatchId: string, runId = "run_other") => ({ dispatchId, runId })
const fill = (name: string, count = PAGE) => Array.from({ length: count }, (_, i) => row(`${name}_${i}`))
const never = () => assert.fail("표식을 옮기지 않는다")

// 쪽 목록을 차례로 주는 조회. cursor 는 다음 쪽 번호다
function pages(list: Record<string, unknown>[][], source = "all") {
  const calls: string[][] = []
  const newest = new NewestDispatches(async (args) => {
    calls.push(args)
    const cursor = args.indexOf("--cursor")
    const at = cursor < 0 ? 0 : Number(args[cursor + 1])
    return { scope: { source }, workers: list[at], page: { nextCursor: at + 1 < list.length ? String(at + 1) : null } }
  })
  return { newest, calls }
}

describe("최신 dispatch 목록으로 저장분 확인", () => {
  test("표식 뒤로 그 Run 의 새 dispatch 가 없으면 저장분이 맞고, Run 이 여럿이어도 한 번만 조회한다", async () => {
    const { newest, calls } = pages([[row("new"), row("mark"), row("old", "run_a")]])
    assert.equal(await newest.mark(), "new")
    const got = await Promise.all(["run_a", "run_b", "run_c"].map((run) => newest.unchanged(run, [row("old")], "mark", never)))
    assert.deepEqual(got, [true, true, true])
    assert.equal(calls.length, 1)
  })

  test("저장 뒤 그 Run 에 생긴 dispatch 가 있으면 맞지 않는다", async () => {
    const { newest } = pages([[row("new", "run_a"), row("mark")]])
    assert.equal(await newest.unchanged("run_a", [row("old")], "mark", never), false)
  })

  test("표식이 다음 쪽에 있으면 이어 읽고, 새 표식으로 옮기게 한다", async () => {
    const { newest, calls } = pages([fill("a"), [row("mark")]])
    let moved = 0
    assert.equal(await newest.unchanged("run_a", [], "mark", () => moved++), true)
    assert.deepEqual([moved, calls.length], [1, 2])
  })

  test("첫 쪽 끝에 따로 붙은 원격 dispatch 는 표식으로 치지 않지만, 그 Run 의 새 dispatch 인지는 본다", async () => {
    const extra = pages([[...fill("a"), row("mark")], [row("hidden", "run_a")]])
    assert.equal(await extra.newest.unchanged("run_a", [], "mark", never), false, "다음 쪽에 있는 새 dispatch 를 놓치지 않는다")
    const remote = pages([[row("mark"), ...fill("a", PAGE - 1), row("remote", "run_a")]])
    assert.equal(await remote.newest.unchanged("run_a", [], "mark", never), false)
  })

  test("원격 dispatch 가 한 쪽만큼 붙으면 빠진 것이 있을 수 있어 맞다고 하지 않는다", async () => {
    const { newest } = pages([[row("mark"), ...fill("remote").map((each) => ({ ...each, server: "다른 컴퓨터" }))]])
    assert.equal(await newest.unchanged("run_a", [], "mark", never), false)
  })

  test("표식이 없거나 정한 쪽 안에서 찾지 못하면 맞다고 하지 않는다", async () => {
    const { newest, calls } = pages(Array.from({ length: MAX_PAGES + 2 }, (_, i) => fill(`p${i}`)))
    assert.equal(await newest.unchanged("run_a", [], null, never), false)
    assert.equal(calls.length, 0)
    assert.equal(await newest.unchanged("run_a", [], "gone", never), false)
    assert.equal(calls.length, MAX_PAGES)
  })

  test("모든 Run 의 목록이 아니거나 조회가 실패하거나 Run 을 모르는 행이 있으면 맞다고 하지 않는다", async () => {
    const bound = pages([[row("mark")]], "bound")
    assert.equal(await bound.newest.mark(), null)
    assert.equal(await bound.newest.unchanged("run_a", [], "mark", never), false)
    const failed = new NewestDispatches(async () => {
      throw new Error("orca 실패")
    })
    assert.equal(await failed.unchanged("run_a", [], "mark", never), false)
    const unknown = pages([[{ dispatchId: "x" }, row("mark")]])
    assert.equal(await unknown.newest.unchanged("run_a", [], "mark", never), false)
  })
})
