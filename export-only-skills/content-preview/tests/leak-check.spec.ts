// content-preview 의 leak-check 테스트. 고침 지시 문구는 잡고 정상 문장은 통과시키는지 본다.

import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { copyScripts, run, tempDir, write } from "./helpers.ts"

function exec(body: string | Buffer, t: { after(fn: () => void): void }) {
  const root = tempDir("leak-check-", t)
  const scripts = copyScripts(root)
  const file = write(join(root, "body.md"), "")
  writeFileSync(file, body)
  return run([process.execPath, join(scripts, "leak-check.ts"), file], { cwd: root })
}

describe("leak-check", () => {
  for (const line of ["| 1 | 지금 본문 그대로 | 완료 |", "표를 아래로 바꾼다.", "아래 행을 더한다.", "여기에 처리 단계 표를 넣는다.", "## 실행 방식 (고침)", "현재 본문 그대로 유지"]) {
    test(`걸린다: ${line}`, (t) => {
      const done = exec(`제목\n\n${line}\n`, t)
      assert.equal(done.code, 1)
      assert.ok(done.stdout.includes(":3: "), done.stdout)
      assert.ok(done.stdout.includes(line))
    })
  }

  for (const line of [
    "지금 본문을 읽으면 원인이 보인다.",
    "기존 내용을 그대로 두면 오류가 난다.",
    "표를 만들어 비교했다.",
    "여기에서 문제가 생겼다.",
    "아래 행은 로그 예시다.",
    "코드는 `지금 본문 그대로` 를 찾는다.",
    "코드는 ``지금 본문 그대로`` 를 찾는다.",
    "코드는 ``지금 `본문` 그대로`` 를 찾는다.",
    "기존 내용 그대로 복사하면 비밀값이 유출됩니다.",
    "아래 항목을 추가한다는 요구사항은 이번 범위에서 제외했습니다.",
  ]) {
    test(`걸리지 않는다: ${line}`, (t) => {
      const done = exec(`${line}\n`, t)
      assert.equal(done.code, 0, done.stdout)
    })
  }

  test("코드 블록 안은 건너뛴다", (t) => {
    assert.equal(exec("```\n지금 본문 그대로\n```\n", t).code, 0)
  })

  test("백틱 네 개 블록 안의 백틱 세 개로 닫지 않는다", (t) => {
    assert.equal(exec("````markdown\n```\n지금 본문 그대로\n````\n", t).code, 0)
  })

  test("블록을 닫은 뒤의 지시 문구는 잡는다", (t) => {
    const done = exec("~~~~~markdown\n````markdown\n```\n````\n~~~~~\n지금 본문 그대로\n", t)
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes(":6: "), done.stdout)
  })

  test("한 줄 안에서 닫힌 세 백틱은 블록을 열지 않는다", (t) => {
    const done = exec("```npm ci``` 로 설치한다.\n\n지금 본문 그대로\n", t)
    assert.equal(done.code, 1)
    assert.ok(done.stdout.includes(":3: "), done.stdout)
  })

  test("CRLF 본문의 코드 블록 안도 건너뛰고 닫은 뒤는 잡는다", (t) => {
    assert.equal(exec("```\r\n지금 본문 그대로\r\n```\r\n", t).code, 0)
    const done = exec("```\r\n코드\r\n```\r\n지금 본문 그대로\r\n", t)
    assert.ok(done.stdout.includes(":4: "), done.stdout)
  })

  test("자모로 나뉜(NFD) 지시 문구도 잡는다", (t) => {
    assert.equal(exec("지금 본문 그대로\n".normalize("NFD"), t).code, 1)
  })

  test("UTF-8 이 아닌 본문은 통과가 아니라 읽지 못한 것(2)이다", (t) => {
    // EUC-KR 로 저장한 「지금 본문 그대로」
    const done = exec(Buffer.from("c1f6b1dd20babbb9ae20b1d7b4ebb7ce0a", "hex"), t)
    assert.equal(done.code, 2)
    assert.match(done.stderr, /body\.md: /)
  })

  test("인자가 없으면 2", (t) => {
    const scripts = copyScripts(tempDir("leak-check-", t))
    assert.equal(run([process.execPath, join(scripts, "leak-check.ts")]).code, 2)
  })
})
