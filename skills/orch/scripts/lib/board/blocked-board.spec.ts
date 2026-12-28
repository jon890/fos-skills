// 보드를 함께 쓰는 다른 저장소의 작업 폴더를 정하지 못할 때, 보드가 없거나 항목이 없다고 보고 쓰거나 띄우지 않는지 본다.
// 승인 카드의 명령은 board/board-approval.spec.ts 가 본다.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach } from "node:test"
import { cloudSpec, cloudWorld, type CloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { test } from "../../../tests/helpers/lock-test.ts"
import { handoffHold } from "../distribution/handoff-hold.ts"
import { writeRecord, type HandoffRecord } from "../distribution/handoff-records.ts"
import { requestWorkerLines } from "../records/knowledge-harvest.ts"
import { itemFinishRunning } from "../../worker/launch-worker.ts"
import { artifactBoardId, newBoardItemId, specItemId } from "./board.ts"
import { approvalRoot } from "./board-file.ts"

let world: CloudWorld
beforeEach(() => {
  world = cloudWorld()
})
afterEach(() => world.close())

test("함께 쓰는 보드의 폴더를 정하지 못하면 항목, 인계 보류, 마무리 중인지를 「없다」 로 답하지 않고 이유를 낸다", () => {
  const shared = world.addRepo("shared")
  writeFileSync(join(shared, ".orch/board.json"), JSON.stringify({ items: [{ id: "a", title: "일", status: "doing", worktree: "wt" }] }))
  world.config({ finish: { board: join(shared, ".orch/board.json") } })
  world.extra = (argv) => (argv.includes("ls-files") ? { code: 0, stdout: "", stderr: "", timedOut: false } : null)
  const repo = world.repo
  const pinned = cloudSpec(repo, "pinned", { lines: ["board: { id: a }"] })
  const review = cloudSpec(repo, "review", { lines: ["board: { id: b }", "pr: 3"] })
  const text = readFileSync(pinned, "utf8")
  world.run(() =>
    writeRecord(repo, { id: "ho-20261228000000-abcd", role: "send", item: "a", state: "sent", updatedAt: "2026-12-28T00:00:00Z", peer: { environment: "원격" } } as unknown as HandoffRecord),
  )
  const asks: [string, () => unknown, unknown][] = [
    ["승인 파일의 저장소", () => approvalRoot(repo), shared],
    ["지시서의 항목", () => specItemId(repo, text), "a"],
    ["새 항목", () => newBoardItemId(repo, "wt"), "a"],
    ["산출물의 항목", () => artifactBoardId(repo, readFileSync(review, "utf8"), "wt"), "b"],
    ["인계 보류", () => handoffHold(repo, { item: "a" })?.handoff, "ho-20261228000000-abcd"],
    ["마무리 중", () => itemFinishRunning(repo, pinned, "wt"), false],
    ["요청의 지식 후보", () => requestWorkerLines(repo, "a", new Date()), []],
  ]
  for (const [label, ask, expected] of asks) assert.deepEqual(world.run(ask), expected, label)
  mkdirSync(join(shared, ".foreman"))
  writeFileSync(join(shared, ".foreman/board.json"), "{}")
  for (const [label, ask] of asks) assert.throws(() => world.run(ask), /STATE-FOLDER .*shared/, label)
  rmSync(join(shared, ".foreman"), { recursive: true })
  for (const [label, ask, expected] of asks) assert.deepEqual(world.run(ask), expected, label)
})
