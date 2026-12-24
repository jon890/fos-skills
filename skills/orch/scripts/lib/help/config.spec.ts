// config set 의 도움말이 값의 타입을 실제와 같게 적는지 본다. 실제 저장은 진입점 함수(config/orch-config.ts 의 main)로 확인한다.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { main } from "../../config/orch-config.ts"
import { SET } from "./config.ts"
import { renderHelp } from "./format.ts"

test("--machine 의 set 은 --json 없이 정수와 true, false 를 그 타입으로 저장하고 도움말도 그렇게 적는다", async (t) => {
  const file = join(tempDir("config-help-", t), "config.json")
  const done = await inProcess(() => main(["set", "--machine", "machine.unattended", "true", "distribute.wait_min", "5"]), { env: { ORCH_MACHINE_CONFIG: file } })
  assert.equal(done.code, 0, done.stderr)
  const saved = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(saved.machine.unattended, true)
  assert.equal(saved.distribute.wait_min, 5)
  assert.match(renderHelp(SET), /--machine 은 .*정수와 true\/false/)
})
