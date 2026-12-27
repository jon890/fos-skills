import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow } from "../../../tests/helpers/cloud-world.ts"
import { prToLink } from "../../board/board-links.ts"
import { cloudPrOf } from "./track.ts"
import { cloudMark } from "./prompt.ts"
import { blocksCodexPr } from "./records.ts"

test("작업 표시와 브랜치가 같아도 맥이 확인하기 전에는 보드와 자동 머지에 연결하지 않는다", () => {
  const row = cloudRow("a", "repo", { state: "running", provider: "codex", codex: { slug: "octo/app", start: "a".repeat(40) } })
  const pr = { number: 7, branch: row.branch, body: cloudMark("a") }
  const link = () => prToLink({ id: "a" }, { branch: row.branch }, { opened: [pr], merged: () => undefined, skipPrs: new Set(), ignored: new Set(), jobs: () => [row] })
  assert.equal(cloudPrOf(row, [pr]), undefined)
  assert.equal(link(), undefined)
  assert.ok(blocksCodexPr(row, row.branch, 7))
  row.pr = 7
  assert.equal(link(), pr)
  assert.equal(blocksCodexPr(row, row.branch, 7), false)
  row.codex.handoff = "인계"
  assert.ok(blocksCodexPr(row, row.branch, 7))
})
