// orch routing report 명령의 인자와 저장소 다루기. 집계 규칙은 lib/usage/routing-report.spec.ts 가 본다.
// 프로세스를 띄우지 않는다. main 을 in-process.ts 의 inProcess 로 부른다. git 은 거절되어 임시 폴더가 저장소 밖으로 읽힌다.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { main } from "./routing-report.ts"

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "routing-report-")))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const cli = (args: string[]) => inProcess(() => main(args), { cwd: dir, env: { ORCH_DIR: undefined, HOME: dir, ORCH_OUTPUT: undefined } })

test("orch 를 쓰지 않는 폴더에서 불러도 작업 폴더를 만들지 않는다", async () => {
  const done = await cli([])
  assert.equal(done.code, 0, done.stderr)
  assert.match(done.stderr, /^ROUTING-LOG-WARN .*기록 없음$/m)
  assert.equal(existsSync(join(dir, ".orch")), false)
})

test("빈 --since 는 날짜 조건을 빼지 않고 사용법 오류다", async () => {
  assert.equal((await cli(["--since", ""])).code, 2)
})
