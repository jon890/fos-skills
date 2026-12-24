// run_doc_checks 가 돌려야 할 문서 검사를 빠뜨리고 통과하던 입력을 본다.

import assert from "node:assert/strict"
import { test } from "node:test"
import { DOC_CHECKS, Repo } from "../tests/fixtures.ts"

const overlay = (command: string) => `| 값 | 값 |\n| --- | --- |\n| 문서 검사 명령 | \`${command}\` |\n`

test("루트 문서와 하위 프로젝트 문서를 함께 주면 양쪽의 명령을 모두 실행한다", () => {
  const repo = new Repo("run-doc-checks-", true)
  repo.file("web/.claude/spec-overlay.md", overlay("check web"))
  const ran: string[] = []
  const bash = (args: string[]) => {
    ran.push(args[1])
    return { status: args[1] === "check web" ? 1 : 0 }
  }
  const check = (...paths: string[]) => repo.run(DOC_CHECKS, ["--skill", "technical-design", ...paths], { commands: { bash } }).code
  // 루트에 명령이 없어도 하위 프로젝트의 실패를 놓치지 않는다
  assert.equal(check("docs/spec.md", "web/docs/design.md"), 1)
  assert.deepEqual(ran, ["check web"])
  repo.file(".claude/spec-overlay.md", overlay("check root"))
  ran.length = 0
  assert.equal(check("docs/spec.md", "web/docs/design.md"), 1)
  assert.deepEqual(ran, ["check root", "check web"])
})
