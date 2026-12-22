// spec-line.ts 가 지시서의 `허락:` 줄을 첫 지시 줄에 붙이는지 본다. 프로세스를 띄우지 않는다.
//   main 을 inProcess 로 같은 프로세스에서 부르고 종료 코드와 출력을 본다. 작업 폴더는 inProcess 의 cwd 로 바꾼다.
//   진입점(bin/orch.ts)이 `orch spec line` 을 spec-line.ts 로 푸는지 함수로 본다.

import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, describe, test } from "node:test"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { main } from "./spec-line.ts"

let tmp: string
let spec: string

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "spec-line-")))
  spec = join(tmp, "spec-x.md")
})
after(() => rmSync(tmp, { recursive: true, force: true }))

async function run(...args: string[]) {
  const done = await inProcess(() => main(args))
  assert.deepEqual(done.spawned, [])
  return done
}

function line(body: string, ...args: string[]) {
  writeFileSync(spec, body)
  return run(spec, ...args)
}

describe("spec-line", () => {
  test("허락 줄을 첫 지시 줄에 넣는다", async () => {
    const r = await line("# 지시서\n브랜치: `feature/x`\n허락: push 와 draft PR 생성(base main)은 사용자가 허락했다.\n")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), `지시서 ${spec} 를 끝까지 읽고 수행한다. push 와 draft PR 생성(base main)은 사용자가 허락했다. 못 읽으면 escalation 으로 알린다.`)
  })

  test("목록 기호와 굵은 글씨, 여러 줄을 받고 마침표가 없으면 붙인다", async () => {
    const r = await line("- **허락:** push 는 사용자가 허락했다\n* 허락: PR 생성은 사용자가 허락했다.\n")
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /push 는 사용자가 허락했다\. PR 생성은 사용자가 허락했다\. 못 읽으면/)
  })

  test("허락 줄이 없으면 문구 없이 내고, --require-permission 이면 1 이다", async () => {
    const r = await line("# 지시서\nPR 은 열지 않는다.\n")
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stdout.trim(), `지시서 ${spec} 를 끝까지 읽고 수행한다. 못 읽으면 escalation 으로 알린다.`)
    const strict = await line("# 지시서\n", "--require-permission")
    assert.equal(strict.code, 1, strict.stdout)
    assert.match(strict.stderr, /허락:/)
    assert.equal(strict.stdout, "")
  })

  test("경로는 실경로로 낸다", async () => {
    writeFileSync(spec, "허락: push.\n")
    const r = await inProcess(() => main(["spec-x.md"]), { cwd: tmp })
    assert.equal(r.code, 0, r.stderr)
    assert.ok(r.stdout.startsWith(`지시서 ${spec} 를`), r.stdout)
  })

  test("없는 지시서와 사용법 오류는 2 다", async () => {
    assert.equal((await run(join(tmp, "none.md"))).code, 2)
    assert.equal((await run()).code, 2)
    assert.equal((await run(spec, spec)).code, 2)
    assert.equal((await run(spec, "--unknown")).code, 2)
  })
})

describe("진입점", () => {
  test("orch spec line 은 spec-line.ts 를 받은 인자로 부른다", async () => {
    const r = await throughEntry((start) => orch(["spec", "line", spec, "--require-permission"], start), tmp)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args]),
      [["spec/spec-line.ts", [spec, "--require-permission"]]],
    )
  })
})
