import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { fixture, within, world } from "../../../tests/helpers/conditions-world.ts"
import { saveSummary } from "../board/refresh-summary.ts"
import { boardSummaryPath } from "./board-refresh-summary.ts"
import { boardSummaryReader, summaryOf } from "./board-refresh-view.ts"

const GOOD = { round: "r1", at: "2026-12-28T05:00:00.000Z", success: "2026-12-28T05:00:00.000Z", closed: 3, checked: 0, comparing: 0, confirm: 2 }

function reader(files: Record<string, string | Error>, paths: (string | Error)[] = ["/state/a.json"]) {
  let asked = 0
  const read = boardSummaryReader(
    async () => {
      const found = paths[Math.min(asked++, paths.length - 1)]
      if (found instanceof Error) throw found
      return found + "\n"
    },
    {
      exists: async (file) => file in files,
      read: async (file) => {
        const held = files[file]
        if (held instanceof Error) throw held
        return held
      },
    },
  )
  return { read, asked: () => asked }
}

test("요약 파일을 매번 새로 읽고 경로는 한 번만 묻는다", async () => {
  const files = { "/state/a.json": JSON.stringify(GOOD) }
  const { read, asked } = reader(files)
  assert.deepEqual(await read(), { summary: GOOD })
  files["/state/a.json"] = JSON.stringify({ ...GOOD, closed: 0 })
  assert.deepEqual(await read(), { summary: { ...GOOD, closed: 0 } })
  assert.equal(asked(), 1)
})

test("파일이 없으면 기록이 없다고 하고, 읽지 못했거나 형식이 틀리면 이유를 낸다", async () => {
  assert.deepEqual(await reader({}).read(), { missing: true })
  assert.deepEqual(await reader({ "/state/a.json": new Error("권한이 없다") }).read(), { error: "권한이 없다" })
  assert.deepEqual(await reader({}, [new Error("명령이 실패했다")]).read(), { error: "명령이 실패했다" })
  for (const text of ["", "{깨짐", "null", "[]", JSON.stringify({ ...GOOD, closed: undefined })]) {
    assert.deepEqual(await reader({ "/state/a.json": text }).read(), { error: "요약의 형식이 틀렸어요" }, text)
  }
})

test("날짜가 아닌 시각, 음수나 소수인 수, 글이 아닌 이유가 든 요약은 형식이 틀린 것이다", () => {
  assert.ok(summaryOf({ ...GOOD, error: "실패", answers: ["r0"] }))
  for (const extra of [{ at: "어제" }, { success: "x" }, { closed: -1 }, { confirm: 1.5 }, { error: 3 }, { error: "" }, { answers: "r0" }, { answers: [1] }])
    assert.equal(summaryOf({ ...GOOD, ...extra }), null, JSON.stringify(extra))
})

test("있던 파일이 없어지면 경로를 바로 다시 묻고, 처음부터 없으면 가끔만 묻는다", async () => {
  const files: Record<string, string> = { "/state/a.json": JSON.stringify(GOOD) }
  const moved = reader(files, ["/state/a.json", "/store/a.json"])
  await moved.read()
  files["/store/a.json"] = files["/state/a.json"]
  delete files["/state/a.json"]
  assert.deepEqual(await moved.read(), { summary: GOOD })
  assert.equal(moved.asked(), 2)

  const never = reader({})
  for (let i = 0; i < 12; i++) assert.deepEqual(await never.read(), { missing: true })
  assert.equal(never.asked(), 1)
  await never.read()
  assert.equal(never.asked(), 2)
})

test("창에 주는 경로는 회차가 요약을 쓴 자리이고 저장소의 안쪽 폴더에서 물어도 같다", async () => {
  const f = fixture()
  await within(f, world(), async () => {
    saveSummary(f.repo, null, { round: "r1" })
    const inner = join(f.repo, "inner")
    mkdirSync(inner)
    for (const from of [f.repo, inner]) assert.equal(JSON.parse(readFileSync(boardSummaryPath(from), "utf8")).round, "r1")
  })
})
