import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { block, CHECKS, judge, PASS, unknown, type CheckName, type Checks } from "./orphan-judge.ts"

const names = Object.keys(CHECKS) as CheckName[]
const all = (over: Checks = {}): Checks => ({ ...Object.fromEntries(names.map((name) => [name, PASS])), ...over })
const inside = { outside: false }
const of = (kind: string) => names.filter((name) => CHECKS[name] === kind)

describe("주인 없는 대상의 판정", () => {
  test("모든 확인이 통과하고 전용 폴더 안이면 지울 대상이다", () => {
    assert.deepEqual(judge(all(), inside), { kind: "delete", unknown: false, reasons: [] })
  })

  test("확인 하나라도 막거나 모르면 지울 대상이 아니다", () => {
    for (const name of names) {
      for (const check of [block("x"), unknown("y")]) assert.notEqual(judge(all({ [name]: check }), inside).kind, "delete", `${name} ${check.state}`)
    }
  })

  test("빠진 확인은 모름이라 지울 대상이 아니다", () => {
    for (const name of names) {
      const checks = all()
      delete checks[name]
      assert.notEqual(judge(checks, inside).kind, "delete", name)
    }
  })

  test("주인이 있으면 남은 작업이 있어도 알리지 않는다", () => {
    for (const name of of("owner")) assert.equal(judge(all({ [name]: block("주인"), changes: block("변경") }), inside).kind, "owned", name)
  })

  test("주인 확인이 모름이면 알리지 않고 남긴다", () => {
    for (const name of of("owner")) {
      const done = judge(all({ [name]: unknown("조회 실패"), changes: block("변경") }), inside)
      assert.equal(done.kind, "keep", name)
      assert.equal(done.unknown, true, name)
    }
  })

  test("남김 표시는 알리지 않는다", () => {
    assert.equal(judge(all({ mark: block("남김 표시"), changes: block("변경") }), inside).kind, "marked")
  })

  test("남은 작업이 있으면 사용 중이거나 다른 확인이 모름이어도 알린다", () => {
    for (const name of of("work")) assert.equal(judge(all({ [name]: block("남은 작업"), processes: block("사용 중"), containers: unknown("Docker") }), inside).kind, "notify", name)
  })

  test("전용 폴더 밖은 남은 작업이 없어도 알린다", () => {
    const done = judge(all(), { outside: true })
    assert.equal(done.kind, "notify")
    assert.deepEqual(done.reasons, ["orch 전용 폴더 밖"])
  })

  test("남은 작업 확인이 모름이거나 사용 중이면 알리지 않고 남긴다", () => {
    for (const name of [...of("work"), ...of("busy")]) assert.equal(judge(all({ [name]: unknown("모름") }), inside).kind, "keep", name)
    for (const name of of("busy")) assert.equal(judge(all({ [name]: block("사용 중") }), inside).kind, "keep", name)
  })
})
