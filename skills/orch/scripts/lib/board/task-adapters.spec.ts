import assert from "node:assert/strict"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { withRunAsync } from "../proc.ts"
import { taskAdapter, resolveTaskUrl, readTaskState, ConnectorDown } from "./task-adapters.ts"
import { taskAdapterOf } from "../../core/task-adapters.ts"
test("가짜 CLI 의 성공·오류·응답 오류·시간 초과와 설정 파일", async () => {
  const dir = mkdtempSync(join(tmpdir(), "task-adapter-"))
  const cli = join(dir, "dooray")
  const adapter = taskAdapterOf({ board: { task: { adapter: "dooray", web_url: "https://x.dooray.com", project: "P" } } })!
  try {
    fakeCommand(cli, (args) => {
      assert.deepEqual(args, ["--json", "post", "get", "한글", "1"])
      return { stdout: '{"id":"123"}' }
    })
    assert.equal(await resolveTaskUrl(adapter, "한글/1", { dooray: cli }), "https://x.dooray.com/project/tasks/123")
    fakeCommand(cli, () => ({ code: 1, stderr: "실패\n둘째 줄" }))
    await assert.rejects(resolveTaskUrl(adapter, "P/1", { dooray: cli }), /^Error: dooray post get: 실패$/)
    fakeCommand(cli, () => ({ stdout: "{}" }))
    await assert.rejects(resolveTaskUrl(adapter, "P/1", { dooray: cli }), /응답에 id 가 없다/)
    const missing = fakeCommand(join(dir, "missing"), () => ({ code: 127 }))
    await assert.rejects(resolveTaskUrl(adapter, "P/1", { dooray: missing }), /명령을 찾지 못했다/)
    fakeCommand(cli, () => ({ code: 124, timedOut: true }))
    await assert.rejects(resolveTaskUrl(adapter, "P/1", { dooray: cli, timeoutMs: 50 }), /dooray post get/)
    mkdirSync(join(dir, ".orch"))
    writeFileSync(join(dir, ".orch/config.json"), JSON.stringify({ board: { task: { adapter: "url-template", url: "https://x/{number}" } } }))
    assert.equal(taskAdapter(dir)?.kind, "url-template")
    writeFileSync(join(dir, ".orch/config.json"), JSON.stringify({ board: { task: {} } }))
    assert.throws(() => taskAdapter(dir), /board.task/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("업무 상태 조회는 시한을 실행 시한으로 걸어, 지나면 TERM 유예 없이 끊고 연결기를 쓸 수 없다고 알린다", async () => {
  const seen: { timeoutMs?: number; group?: boolean }[] = []
  await withRunAsync(
    async (_, opts) => {
      seen.push(opts)
      return { code: 124, timedOut: true, stdout: "", stderr: "" }
    },
    () => assert.rejects(readTaskState("1", 5000), ConnectorDown),
  )
  // runAsync 는 실행 시한이 걸린 호출만 새 그룹으로 띄우고, 그 자식은 시한에 바로 KILL 한다
  assert.equal(seen[0].group, true)
  assert.ok(seen[0].timeoutMs! <= 5000)
})
