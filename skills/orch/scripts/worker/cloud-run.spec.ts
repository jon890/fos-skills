import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { readCloudScreen } from "../lib/cloud/start.ts"
import { main } from "./cloud-run.ts"

type Call = { args: string[]; cwd: string; env: NodeJS.ProcessEnv }
const ARGS = ["--name", "orch-a", "--cloud", "`id` $HOME\n둘째 줄"]

async function run(done: { status: number | null; error?: Error }, written = true) {
  const file = join(tempDir("cloud-run-"), "a.json")
  if (written) writeFileSync(file, JSON.stringify({ cwd: "/clone", configDir: "/account", args: ARGS }))
  const calls: Call[] = []
  const launch = (args: string[], options: Omit<Call, "args">) => {
    assert.equal(existsSync(file), false, "claude 를 부르기 전에 작업 파일을 가져간다")
    calls.push({ args, ...options })
    return done
  }
  const result = await inProcess(() => main([file], launch), { env: { ANTHROPIC_API_KEY: "fake", CLAUDE_CONFIG_DIR: "/other" } })
  return { ...result, calls, file }
}

test("정해 둔 계정과 복사본에서 인자를 바꾸지 않고 실행하고, 별도 인증 변수는 넘기지 않는다", async () => {
  const { code, calls, stdout, file } = await run({ status: 0 })
  assert.equal(code, 0)
  assert.deepEqual([calls.length, calls[0].args, calls[0].cwd, calls[0].env.CLAUDE_CONFIG_DIR, calls[0].env.ANTHROPIC_API_KEY], [1, ARGS, "/clone", "/account", undefined])
  assert.equal(readCloudScreen(stdout.split("\n")).exit, 0)
  assert.equal(existsSync(`${file}.taken`), false, "본문이 든 파일을 남기지 않는다")
})

test("루프가 작업 파일을 지웠으면 claude 를 실행하지 않는다", async () => {
  const { code, calls } = await run({ status: 0 }, false)
  assert.equal(code, 1)
  assert.deepEqual(calls, [])
})

test("claude 를 실행하지 못하면 세션을 만들지 못한 것으로 읽히는 줄을 낸다", async () => {
  const screen = readCloudScreen((await run({ status: null, error: new Error("spawn claude ENOENT") })).stdout.split("\n"))
  assert.equal(screen.exit, 1)
  assert.match(screen.failed ?? "", /실행하지 못했다/)
})

test("작업 파일을 주지 않으면 사용법을 내고 끝난다", async () => {
  assert.equal((await inProcess(() => main([]))).code, 2)
})
