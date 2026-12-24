// 이미 맡은 인계가 다시 왔을 때 받는 항목의 PR 줄을 본다. 준비 도구는 distribute-tick-world.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { writeBoard } from "../lib/board/board-file.ts"
import { B, enqueue, gitA, handoff, items, setItems, syncB, tick, world } from "../../tests/helpers/distribute-tick-world.ts"

const FOLDER = "docs/features/retarget-pr"
const SPEC = "# 기능\n\n확인: 2026-12-10\n\n## 요구사항과 인수 조건\n\n| ID | 내용 |\n| --- | --- |\n| REQ1 | 한다 |\n"
const DESIGN = "# 설계\n\n## PR 나눔\n\n| 번호 | 이름 | 맡는 요구사항 | 앞 PR |\n| --- | --- | --- | --- |\n| 1 | 앞 | REQ1 | - |\n| 2 | 뒤 | REQ1 | - |\n"
const WORK = [
  "---",
  "version: 1",
  "kind: work",
  "branch: fix/small",
  "common: spec-common.md",
  "worker: {agent: claude, model: claude-opus-5-5, effort: medium, row: impl-explore, reason: 테스트}",
  "board: {id: feat-a, pr_row: 2}",
  `loop: {spec: ${FOLDER}/spec.md, stages: "implementation 2/2"}`,
  "permissions: []",
  "---",
  "기능 구현 본문이다.",
  "",
].join("\n")

test("받은 뒤 재설계로 PR 줄이 바뀌었으면 같은 인계가 다시 와도 옛 표로 되돌리지 않는다", async () => {
  const w = world()
  writeFileSync(w.a.machineConfig, JSON.stringify({ distribute: { instances: [{ id: B.id, unattended: true }] } }))
  mkdirSync(join(w.a.repo, FOLDER), { recursive: true })
  writeFileSync(join(w.a.repo, FOLDER, "spec.md"), SPEC)
  writeFileSync(join(w.a.repo, FOLDER, "design.md"), DESIGN)
  gitA(w, w.a.repo, "add", FOLDER)
  gitA(w, w.a.repo, "commit", "-q", "-m", "feature")
  gitA(w, w.a.repo, "push", "-q", "origin", "HEAD:refs/heads/main")
  setItems(
    w.a,
    items(w.a).map((item) => ({ ...item, feature: FOLDER })),
  )
  writeFileSync(join(w.a.repo, "w1.md"), WORK)
  enqueue(w.a, "w1", "feat-a", 0, { stage: "implementation 2/2" })
  await tick(w.a, 10)
  await syncB(w)
  const numbers = () => (items(w.b)[0]["pr-rows"] as { number: number }[]).map((row) => row.number)
  assert.deepEqual(numbers(), [1, 2])
  const rows = ["앞", "뒤", "새로 나눈 일"].map((name, i) => ({ name, number: i + 1, requirements: ["REQ1"], predecessors: [] }))
  const design = "f".repeat(40)
  const applied = writeBoard(w.b.board, [{ kind: "pr-rows-apply", id: "issue-7", prRows: JSON.stringify(rows), design }])
  assert.equal(applied.code, 0, applied.stderr)
  // 보낸 쪽이 회신을 처리하기 전에 다시 보낸다
  assert.equal((await handoff(w.a, "feat-a", "--on", B.environment)).status, 0)
  assert.match(String((await syncB(w)).stdout), /HANDOFF-RECEIVED issue-7/)
  assert.deepEqual([numbers(), items(w.b)[0]["pr-rows-design"]], [[1, 2, 3], design])
})
