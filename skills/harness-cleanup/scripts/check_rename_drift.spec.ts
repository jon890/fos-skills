// check_rename_drift 가 git diff 를 읽지 못했는데 통과로 끝나거나, 흔한 라벨 꼴을 놓치던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { Repo } from "../tests/helpers.ts"
import { main } from "./check_rename_drift.ts"
import { withSeams } from "./io.ts"

function renamed(before = "## 옛 절", after = "## 새 절", reference = "옛 절 을 따른다\n"): Repo {
  const r = new Repo("hc-drift-", true)
  r.file("skills/s/SKILL.md", `# s\n\n${before}\n`)
  r.file("skills/s/references/a.md", reference)
  r.commitAll()
  r.file("skills/s/SKILL.md", `# s\n\n${after}\n`)
  return r
}

describe("git 이 실패할 때", () => {
  test("기준 커밋을 찾지 못하면 통과가 아니라 실행 실패다", () => {
    const r = renamed()
    const done = r.run("check_rename_drift", [r.root, "no-such-commit"])
    assert.equal(done.code, 3, done.stderr)
    assert.ok(done.stderr.includes("no-such-commit"), done.stderr)
    const all = r.run("run_checks", [r.root, "--base", "no-such-commit"])
    assert.ok(all.stdout.includes("| check_rename_drift | 3 | 실행 실패 |"), all.stdout)
    assert.equal(all.code, 2)
  })

  test("git 저장소가 아니면 통과가 아니라 실행 실패다", () => {
    const r = new Repo("hc-drift-")
    r.file("skills/s/SKILL.md", "# s\n")
    r.file("skills/s/references/a.md", "옛 절\n")
    rmSync(join(r.root, ".git"), { recursive: true, force: true })
    assert.equal(r.run("check_rename_drift", [r.root]).code, 3)
  })
})

test("사용자 git 설정의 색과 외부 diff 를 끄고 읽는다", () => {
  const r = renamed()
  let stdout = ""
  // diff.external 이나 color.ui=always 를 켠 git. 끄는 옵션을 받지 않으면 원래 꼴의 diff 를 내지 않는다
  const spawn = (_command: string, args: string[]) => {
    const quiet = args.includes("--quiet")
    const plain = args.includes("--no-ext-diff") && args.includes("--no-color")
    const status = quiet && args.at(-1)!.endsWith("SKILL.md") ? 1 : 0
    const text = quiet || args[0] !== "diff" ? "" : plain ? "-## 옛 절\n+## 새 절\n" : "\x1b[31m-## 옛 절\x1b[m\n"
    return { pid: 0, output: [], stdout: Buffer.from(text), stderr: Buffer.alloc(0), status, signal: null }
  }
  const code = withSeams({ spawn, write: (fd, text) => void (stdout += fd === 1 ? text : "") }, () => main([r.root]))
  assert.equal(code, 1)
  assert.ok(stdout.includes('"옛 절" 을 바꿨는데'), stdout)
})

test("번호 목록의 라벨과 콜론으로 끝나는 라벨도 본다", () => {
  for (const before of ["1. **옛 절**", "- **옛 절:** 설명", "**옛 절.**"]) {
    const r = renamed(before, "새 글")
    const done = r.run("check_rename_drift", [r.root])
    assert.equal(done.code, 1, before)
    assert.ok(done.stdout.includes('"옛 절" 을 바꿨는데'), done.stdout)
  }
})
