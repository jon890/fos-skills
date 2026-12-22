import assert from "node:assert/strict"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { taskAdapter, resolveTaskUrl } from "./task-adapters.ts"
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
