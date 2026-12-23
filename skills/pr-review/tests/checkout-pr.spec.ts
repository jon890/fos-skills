// pr-review 의 checkout_pr 명령 경계 테스트. 메모리 가짜 git 저장소와 가짜 gh 로 작성자 확인과 브랜치 정렬을 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test, type TestContext } from "node:test"
import { main } from "../scripts/checkout_pr.ts"
import { setup, type Rule } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

const VIEW = ["pr", "view", "7", "--json", "author,headRefName,url"]
const USER = (host: string) => ["api", "--hostname", host, "user", "--jq", ".login"]
const URL = "https://github.com/o/r/pull/7"

type Pull = { author?: unknown; headRefName?: string; url?: string }
const view = (pull: Pull = {}): Rule => ({ match: ["pr", "view"], stdout: `${JSON.stringify({ author: { login: "me", is_bot: false }, headRefName: "feat", url: URL, ...pull })}\n` })
const user = (login = "me", host = "github.com"): Rule => ({ match: ["api", host, "user"], stdout: `${login}\n` })

// PR 을 체크아웃하는 gh 명령을 부르지 않았다
function untouched(s: ReturnType<typeof setup>): void {
  assert.ok(!s.gh.calls().some((c) => c.argv.includes("checkout")))
  assert.equal(s.git.branch, "main")
}

describe("checkout_pr 의 작성자 확인", () => {
  // 체크아웃할 때와 --check 가 같은 판단을 하는지 함께 본다
  const refuse = (name: string, rules: Rule[], code: number, message: RegExp) => {
    for (const args of [["7"], ["--check", "7"]]) {
      test(`${name}: ${args.join(" ")} 는 ${code} 로 끝나고 브랜치를 바꾸지 않는다`, (t) => {
        const s = setup(t)
        s.gh.setRules([...rules, { match: ["checkout"], then: () => (s.git.branch = "feat") }])
        const done = s.exec(COMMAND, args)
        assert.deepEqual([done.code, done.stdout], [code, ""])
        assert.match(done.stderr, message)
        untouched(s)
      })
    }
  }

  refuse("다른 사람의 PR", [view({ author: { login: "other", is_bot: false } }), user()], 4, /다른 계정\(other\)의 PR/)
  refuse("봇이 연 PR", [view({ author: { login: "app/dependabot", is_bot: true } }), user()], 4, /다른 계정\(app\/dependabot\)의 PR/)
  refuse("봇 계정과 로그인 이름이 같은 PR", [view({ author: { login: "me", is_bot: true } }), user()], 4, /다른 계정\(me\)의 PR/)
  refuse("PR 조회 실패", [{ match: ["pr", "view"], stderr: "no pull request\n", code: 1 }, user()], 5, /작성자를 확인하지 못했다[\s\S]*no pull request/)
  refuse("PR 조회 결과가 JSON 이 아님", [{ match: ["pr", "view"], stdout: "oops\n" }, user()], 5, /작성자를 확인하지 못했다/)
  refuse("작성자가 비어 있음", [view({ author: null }), user()], 5, /작성자를 확인하지 못했다/)
  refuse("작성자 로그인이 빈 문자열", [view({ author: { login: "" } }), user("")], 5, /작성자를 확인하지 못했다/)
  refuse("PR 주소를 읽지 못함", [view({ url: "" }), user()], 5, /작성자를 확인하지 못했다/)
  refuse("로그인 계정 조회 실패", [view(), { match: ["api", "user"], stderr: "not logged in\n", code: 1 }], 5, /로그인 계정을 확인하지 못했다[\s\S]*not logged in/)
  refuse("로그인 계정이 비어 있음", [view(), user("")], 5, /로그인 계정을 확인하지 못했다/)

  const twoHosts = (t: TestContext, author: string) => {
    const s = setup(t)
    s.gh.setRules([
      view({ author: { login: author, is_bot: false }, headRefName: "main", url: "https://ghe.example.com/o/r/pull/7" }),
      user("work-me", "ghe.example.com"),
      user("home-me", "github.com"),
    ])
    return s
  }

  test("두 호스트의 로그인 계정이 다르면 PR 이 있는 호스트의 계정과 비교한다", (t) => {
    const s = twoHosts(t, "work-me")
    assert.equal(s.exec(COMMAND, ["--check", "7"]).code, 0)
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [VIEW, USER("ghe.example.com")],
    )
  })

  test("다른 호스트의 내 계정 이름과 같아도 PR 이 있는 호스트의 계정이 아니면 4", (t) => {
    const s = twoHosts(t, "home-me")
    assert.equal(s.exec(COMMAND, ["7"]).code, 4)
  })

  test("GH_HOST 가 다른 호스트를 가리켜도 PR 주소의 호스트로 계정을 읽는다", (t) => {
    const s = twoHosts(t, "work-me")
    assert.equal(s.exec(COMMAND, ["--check", "7"], { GH_HOST: "github.com" }).code, 0)
    assert.deepEqual(s.gh.calls().at(-1)!.argv, USER("ghe.example.com"))
  })

  test("로그인 이름의 대소문자만 다르면 내 PR 이다", (t) => {
    const s = setup(t)
    s.gh.setRules([view({ author: { login: "Me" } }), user("me")])
    assert.equal(s.exec(COMMAND, ["--check", "7"]).code, 0)
  })

  test("--check 는 내 PR 이면 작업 트리가 dirty 해도 0 이고 체크아웃하지 않는다", (t) => {
    const s = setup(t)
    s.git.status.push("?? dirty.txt")
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["--check", "7"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [0, "내 PR 이다: me\n", ""])
    untouched(s)
  })

  test("작업 트리보다 작성자를 먼저 확인한다", (t) => {
    const s = setup(t)
    s.git.status.push("?? dirty.txt")
    s.gh.setRules([view({ author: { login: "other" } }), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.equal(done.code, 4)
    assert.doesNotMatch(done.stderr, /dirty/)
  })
})

describe("checkout_pr 의 브랜치 정렬", () => {
  test("이미 head 브랜치면 체크아웃하지 않고 이름을 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([view({ headRefName: "main" }), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [0, "main\n"])
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [VIEW, USER("github.com")],
    )
  })

  test("다른 브랜치면 gh pr checkout 으로 맞추고 바뀐 브랜치를 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([view(), user(), { match: ["checkout"], then: () => (s.git.branch = "feat") }])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [0, "feat\n"])
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [VIEW, USER("github.com"), ["pr", "checkout", "7"]],
    )
  })

  test("작업 트리가 dirty 하면 체크아웃하지 않고 1", (t) => {
    const s = setup(t)
    s.git.status.push("?? dirty.txt")
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [1, ""])
    assert.match(done.stderr, /작업 트리가 dirty 하다/)
    assert.match(done.stderr, /\?\? dirty\.txt\n/)
    untouched(s)
  })

  test("브랜치 이름이 비면 3", (t) => {
    const s = setup(t)
    s.gh.setRules([view({ headRefName: "" }), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stderr], [3, "PR #7 의 head 브랜치를 읽지 못했다\n"])
  })

  test("체크아웃이 실패하면 3 과 gh 의 stderr", (t) => {
    const s = setup(t)
    s.gh.setRules([view(), user(), { match: ["checkout"], stderr: "conflict\n", code: 1 }])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [3, "", "conflict\n"])
  })

  test("인자 수나 옵션이 틀리면 2", (t) => {
    const s = setup(t)
    for (const args of [[], ["7", "8"], ["--check"], ["--nope", "7"], ["--nope"]]) {
      const done = s.exec(COMMAND, args)
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.match(done.stderr, /checkout_pr/)
    }
    assert.equal(s.gh.calls().length, 0)
  })
})
