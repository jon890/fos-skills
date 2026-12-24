// check_enforcement 가 막지 못하는 수단을 막는다고 판정하던 결함의 회귀 테스트. 이 판정을 믿고 유일한 지침을 지우게 된다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { Repo, type Result } from "../tests/helpers.ts"
import { main } from "./check_enforcement.ts"
import { withSeams } from "./io.ts"

const bypassed = (done: Result) => done.stdout.split("\n").flatMap((line) => /우회 가능: (.+)$/.exec(line)?.[1] ?? [])

describe("tools 모드", () => {
  const tools = (frontmatter: string): Result => {
    const r = new Repo("hc-enf-")
    r.file("a.md", `---\nname: a\n${frontmatter}\n---\n본문\n`)
    return r.run("check_enforcement", [r.root, "tools", "a.md"])
  }

  test("파일 수정 도구를 직접 허용하면 막지 못한다", () => {
    const done = tools("tools: Read, Write, Edit")
    assert.deepEqual(bypassed(done), ["Write", "Edit"])
    assert.equal(done.code, 1, done.stdout)
  })

  test("금지 목록이 파일 수정 도구를 빠뜨리면 막지 못한다", () => {
    const done = tools("disallowedTools: Bash, Agent, Task, NotebookEdit")
    assert.deepEqual(bypassed(done), ["Write", "Edit", "MultiEdit"])
    assert.equal(done.code, 1, done.stdout)
    assert.equal(tools("disallowedTools: Bash, Agent, Task, NotebookEdit, Write, Edit, MultiEdit").code, 0)
  })

  test("일부 명령만 금지한 도구는 남아 있다", () => {
    const done = tools("disallowedTools: Write, Edit, MultiEdit, NotebookEdit, Agent, Task, Bash(rm:*)")
    assert.deepEqual(bypassed(done), ["Bash"])
    assert.equal(done.code, 1, done.stdout)
  })
})

describe("gitignore 모드", () => {
  test("예외 규칙(!)에 걸린 경로는 막히지 않는다", () => {
    const r = new Repo("hc-enf-")
    // `*.log` 와 `!keep.log` 를 둔 저장소에서 `git check-ignore -v` 가 내는 출력. 둘 다 0 으로 끝난다
    const verdict = (stdout: string): number => {
      const spawn = () => ({ pid: 0, output: [], stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), status: 0, signal: null })
      return withSeams({ spawn, write: () => {} }, () => main([r.root, "gitignore", "keep.log"]))
    }
    assert.equal(verdict(".gitignore:2:!keep.log\tkeep.log\n"), 1)
    assert.equal(verdict(".gitignore:1:*.log\tkeep.log\n"), 0)
  })
})

describe("lint 모드", () => {
  for (const code of [126, 127]) {
    test(`검사 명령을 실행하지 못하면(${code}) 잡은 것이 아니다`, () => {
      const r = new Repo("hc-enf-", true)
      const done = r.run("check_enforcement", [r.root, "lint", "p.txt", "x", "no-such-linter p.txt"], { shell: () => ({ code, stderr: "sh: no-such-linter: not found\n" }) })
      assert.equal(done.code, 1, done.stdout)
      assert.ok(!done.stdout.includes("지울 수 있다"), done.stdout)
    })
  }
})
