// check_rename_drift 가 사용자 git 설정 때문에 diff 를 읽지 못하거나 흔한 라벨 꼴을 놓치던 결함의 회귀 테스트.

import assert from "node:assert/strict"
import { test } from "node:test"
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

test("콜론을 뗀 이름이 다른 글에 남아 있어도 콜론까지 적은 참조는 계속 잡는다", () => {
  const r = renamed("**배포:** 서버에 올린다.\n\n이 스킬은 배포 뒤에 쓴다.", "**릴리스:** 서버에 올린다.\n\n이 스킬은 배포 뒤에 쓴다.", "**배포:** 절을 따른다.\n")
  const done = r.run("check_rename_drift", [r.root])
  assert.equal(done.code, 1, done.stdout)
})

test("콜론 라벨을 지웠을 뿐이고 그 낱말이 본문에 남아 있으면 드리프트로 내지 않는다", () => {
  const rest = "작업할 때 주의 사항을 읽는다."
  const done = renamed(`**주의:** 서버를 끈다.\n\n${rest}`, rest, "여기서는 주의 깊게 본다.\n").run("check_rename_drift", ["."])
  assert.ok(!done.stdout.includes("DRIFT"), done.stdout)
})
