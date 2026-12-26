import assert from "node:assert/strict"
import { test } from "node:test"
import { writeFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { main as specLineMain, specLine } from "../spec/spec-line.ts"
import { failedStartOf } from "./launch-worker.ts"

test("판정 명령을 불러와도 인자, 출력, 종료 코드와 신호 처리기가 그대로다", async () => {
  for (const name of ["spec-line", "spec-lint"]) {
    const url = new URL(`../spec/${name}.ts?test=import`, import.meta.url)
    const done = await inProcess(async () => {
      const saved = process.argv
      const argv = [...saved, "--invalid-import-option"]
      process.argv = [...argv]
      process.exitCode = 7
      const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const
      const listeners = signals.map((signal) => process.listeners(signal))
      try {
        const module = await import(url.href)
        assert.equal(typeof module.main, "function")
        assert.deepEqual(process.argv, argv)
        assert.deepEqual(
          signals.map((signal) => process.listeners(signal)),
          listeners,
        )
        return Number(process.exitCode)
      } finally {
        process.argv = saved
      }
    })
    assert.equal(done.code, 7)
    assert.equal(done.stdout, "")
    assert.equal(done.stderr, "")
    assert.deepEqual(done.spawned, [])
  }
})

test("launch-worker 가 부르는 specLine 함수의 결과가 spec-line CLI 의 출력, 종료 코드와 같다", async (t) => {
  const dir = tempDir("spec-line-same-", t)
  const allowed = join(dir, "allowed.md")
  writeFileSync(allowed, "# 작업\n\n허락: push 와 PR 생성은 사용자가 허락했다.\n")
  const missing = join(dir, "missing.md")
  writeFileSync(missing, "# 작업\n\n허락 줄이 없다\n")
  for (const spec of [allowed, missing, join(dir, "none.md")]) {
    const { spawned, ...cli } = await inProcess(() => specLineMain([spec, "--require-permission"]))
    const made = specLine(spec, true)
    const fromFunction = made.ok ? { code: 0, stdout: `${made.line}\n`, stderr: "" } : { code: made.code, stdout: "", stderr: `${made.message}\n` }
    assert.deepEqual(fromFunction, cli, spec)
    assert.deepEqual(spawned, [])
  }
})

test("명령 경로가 심볼릭 링크여도 진입점에서 도움말을 출력한다", async (t) => {
  const dir = tempDir("spec-main-links-", t)
  for (const name of ["spec-line", "spec-lint"]) {
    const url = new URL(`../spec/${name}.ts?test=symlink`, import.meta.url)
    const script = fileURLToPath(url)
    const link = join(dir, `${name}.ts`)
    symlinkSync(script, link)
    const done = await inProcess(async () => {
      const saved = process.argv
      process.argv = [saved[0], link, "--help"]
      try {
        await import(url.href)
        assert.equal(process.exitCode, 0)
        return 0
      } finally {
        process.argv = saved
      }
    })
    assert.equal(done.code, 0)
    assert.match(done.stdout, /사용법:/)
    assert.equal(done.stderr, "")
    assert.deepEqual(done.spawned, [])
  }
})

test("실패한 시작의 receipt 에 빈 칸과 null 이 섞여 있어도 안쪽에 있는 dispatch 와 Task 를 찾는다", () => {
  const receipt = { ok: false, dispatchId: "", taskId: null, error: null, result: [{ failed: null }, { dispatchId: "ctx_made", taskId: "task_made", agentTerminalHandle: "" }] }
  assert.deepEqual(failedStartOf(JSON.stringify(receipt)), { dispatch: "ctx_made", task: "task_made", run: null, terminal: null, blockedReason: null })
})
