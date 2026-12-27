import { mkdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { codexDir, syncActive, mayHaveCodexJobs } from "./gate.ts"
import assert from "node:assert/strict"
import { test } from "../../../tests/helpers/lock-test.ts"
import { cloudRow, cloudWorld } from "../../../tests/helpers/cloud-world.ts"
import { consumeCodex } from "./codex-run.ts"
import { cloudLine, cloudRecords, editCloudRecords, counted } from "./records.ts"

for (const mode of ["완료", "연결 단절", "다른 작업", "두 턴", "답 누락", "결정", "중단", "비정상 종료", "늦은 완료"]) {
  test("가짜 CLI의 " + mode + " 이벤트에서 같은 턴의 정상 답만 받아들이고 원문을 숨긴다", async () => {
    const world = cloudWorld()
    try {
      const { repo } = world
      const id = "sample",
        branch = "feat/sample",
        privateValue = crypto.randomUUID()
      const row = cloudRow(id, repo, { provider: "codex", base: "main", state: "running", codex: { slug: "octo/app", start: "a".repeat(40), ...(mode === "늦은 완료" ? { handoff: "기한" } : {}) } })
      editCloudRecords(repo, (rows) => rows.push(row))
      async function* lines() {
        yield JSON.stringify({ type: "thread.started", thread_id: privateValue })
        yield JSON.stringify({ type: "turn.started" })
        if (mode === "연결 단절") return
        if (mode === "두 턴") yield JSON.stringify({ type: "turn.started" })
        const result = mode === "결정" ? "decision" : mode === "중단" ? "stopped" : "done"
        if (mode !== "답 누락")
          yield JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ id: mode === "다른 작업" ? "wrong" : id, result, head: "b".repeat(40), branch }) } })
        yield JSON.stringify({ type: "turn.completed" })
      }
      const dir = codexDir(repo)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await consumeCodex({ id, branch, repo }, lines(), Promise.resolve(mode === "비정상 종료" ? 1 : 0))
      assert.equal(statSync(join(dir, id + ".json")).mode & 0o777, 0o600)
      const [got] = cloudRecords(repo)
      assert.equal(counted(got), mode === "연결 단절")
      assert.equal(got.codex.result, mode === "연결 단절" ? undefined : mode === "결정" ? "decision" : mode === "중단" ? "stopped" : mode.endsWith("완료") ? "done" : "invalid")
      assert.equal(!!got.codex.late, mode === "늦은 완료")
      assert.ok(!(cloudLine(got) + JSON.stringify(got)).includes(privateValue))
      await syncActive(repo)
      assert.ok(mayHaveCodexJobs(repo))
      editCloudRecords(repo, (rows) => {
        rows[0].state = "ended"
      })
      await syncActive(repo)
      assert.ok(!mayHaveCodexJobs(repo))
    } finally {
      world.close()
    }
  })
}
