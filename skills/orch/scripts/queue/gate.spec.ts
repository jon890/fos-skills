// gate.ts 의 인자 처리 가운데 도움말을 본다. 판정과 대기는 queue-gate.spec.ts 가 본다. 프로세스를 띄우지 않는다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { renderHelp } from "../lib/help/format.ts"
import { GATE } from "../lib/help/queue.ts"
import { main } from "./gate.ts"

for (const argv of [["--help"], ["-h"], ["12", "--help"], ["12", "-h"], ["12", "--wait", "--help"], ["12", "--repo", "--help"]]) {
  test(`도움말만 내고 0 으로 끝난다: ${argv.join(" ")}`, async () => {
    const r = await inProcess(() => main(argv))
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout, `${renderHelp(GATE)}\n`)
    assert.equal(r.stderr, "")
    assert.deepEqual(r.spawned, [])
  })
}

test("PR 번호가 없으면 도움말을 표준 오류로 내고 2 로 끝난다", async () => {
  const r = await inProcess(() => main([]))
  assert.equal(r.code, 2)
  assert.equal(r.stdout, "")
})
