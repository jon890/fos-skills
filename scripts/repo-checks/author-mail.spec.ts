// 허용하지 않은 메일이 든 커밋을 칸마다 찾는지, 출력에 메일과 이름이 없는지, 범위를 읽지 못하면 실패하는지 본다.
// git 은 띄우지 않고 인자를 받아 답하는 함수로 대신한다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { check, type Commit, type Git } from "./author-mail.ts"

const GOOD = "noreply@gmail.com"
const BAD = "gildong@example.com"
const RANGE = ["origin/main", "HEAD"]

const commit = (over: Partial<Commit> = {}): Commit => ({ short: "abc1234", author: GOOD, committer: GOOD, message: "제목\n", ...over })

// 고칠 답만 넘긴다. null 은 git 의 실패다
function fakeGit(commits: Commit[], over: { shallow?: string | null; missing?: string; list?: string | null } = {}): Git {
  return (args) => {
    if (args[0] === "rev-list") return over.list === undefined ? commits.map((c) => `${[c.short, c.author, c.committer, c.message].join("\0")}\0\n`).join("") : over.list
    if (args.includes("--is-shallow-repository")) return over.shallow === undefined ? "false\n" : over.shallow
    return args.at(-1) === `${over.missing}^{commit}` ? null : `${"a".repeat(40)}\n`
  }
}

const run = (...commits: Commit[]) => check(RANGE, fakeGit(commits))
const coAuthor = (line: string) => run(commit({ message: `제목\n\n본문\n\n${line}\n` }))

describe("통과", () => {
  test("작성자, 커미터, 공동 작성자가 모두 허용한 메일이면 통과한다", () => {
    const message = "제목\n\nCo-authored-by: 길동 <noreply@anthropic.com>\nCo-Authored-By: 길순 <noreply@users.noreply.github.com>\n"
    assert.deepEqual(run(commit({ message }), commit({ author: "noreply@GitHub.com" })), { code: 0, output: "OK 커밋 2개\n" })
  })

  test("Codex 가 붙이는 공동 작성자 줄은 통과한다", () => {
    assert.equal(coAuthor("Co-authored-by: Codex <noreply@openai.com>").code, 0)
  })

  test("범위에 커밋이 없으면 통과한다", () => {
    assert.equal(run().code, 0)
  })

  test("Co-authored-by 줄이 아닌 본문의 메일은 보지 않는다", () => {
    assert.equal(coAuthor(`문의: ${BAD}`).code, 0)
  })

  test("이름이 @ 로 시작해도 메일이 허용한 것이면 통과한다", () => {
    assert.equal(coAuthor(`Co-authored-by: @gildong <${GOOD}>`).code, 0)
  })
})

describe("실패", () => {
  for (const [place, over] of [
    ["작성자", { author: BAD }],
    ["커미터", { committer: BAD }],
    ["공동 작성자", { message: `제목\n\nCo-authored-by: 홍길동 <${BAD}>\n` }],
  ] as const) {
    test(`${place} 메일이 걸리면 짧은 번호와 칸, 고치는 방법만 낸다`, () => {
      const { code, output } = run(commit(), commit({ short: "def5678", ...over }))
      assert.equal(code, 1)
      assert.equal(output.split("\n")[0], `MAIL def5678 ${place}`)
      assert.equal(output.match(/^MAIL /gm)?.length, 1)
      assert.match(output, /git config user\.email/)
      assert.doesNotMatch(output, /@|example|gildong|홍길동/)
    })
  }

  test("한 커밋의 여러 칸이 걸리면 칸마다 한 줄을 낸다", () => {
    assert.match(run(commit({ author: BAD, committer: BAD })).output, /^MAIL abc1234 작성자\nMAIL abc1234 커미터\n/)
  })

  test("하위 도메인, 허용한 도메인으로 시작하는 다른 도메인, 메일이 아닌 값은 허용하지 않는다", () => {
    for (const author of ["noreply@mail.github.com", "noreply@gmail.com.example.com", "gmail.com", "@gmail.com", `${BAD}@gmail.com`, ""]) assert.equal(run(commit({ author })).code, 1, author)
  })

  test("공동 작성자 줄의 대소문자, 꺾쇠 없는 메일, 다음 줄로 이어 적은 메일을 읽는다", () => {
    for (const line of [`CO-AUTHORED-BY: x <${BAD}>`, `co-authored-by: ${BAD}`, `Co-authored-by: x\n <${BAD}>`, `Co-authored-by: x <${GOOD}>, y <${BAD}>`]) assert.equal(coAuthor(line).code, 1, line)
  })
})

describe("범위를 읽지 못함", () => {
  const cases: [string, Parameters<typeof fakeGit>[1]][] = [
    ["기준 커밋이 없다", { missing: "origin/main" }],
    ["HEAD 커밋이 없다", { missing: "HEAD" }],
    ["얕은 복제다", { shallow: "true\n" }],
    ["git 저장소가 아니다", { shallow: null }],
    ["커밋 목록을 읽지 못했다", { list: null }],
    ["커밋 목록이 중간에 끊겼다", { list: `abc1234\0${GOOD}\0` }],
  ]
  for (const [name, over] of cases) {
    test(`${name}: 통과가 아니라 2 로 끝난다`, () => {
      const { code, output } = check(RANGE, fakeGit([commit()], over))
      assert.equal(code, 2)
      assert.match(output, /커밋을 읽지 못했다/)
    })
  }

  test("인자가 모자라거나 비어 있으면 2 로 끝난다", () => {
    for (const args of [[], ["HEAD"], ["", "HEAD"]]) assert.equal(check(args, fakeGit([commit()])).code, 2)
  })
})
