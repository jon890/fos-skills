// pr-review 의 checkout_pr 명령 경계 테스트. 메모리 가짜 git 저장소와 가짜 gh 로 작성자 확인과 브랜치 정렬을 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test, type TestContext } from "node:test"
import { main } from "../scripts/checkout_pr.ts"
import { setup, type Rule } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

const VIEW = ["pr", "view", "7", "--json", "author,headRefName,headRefOid,headRepository,headRepositoryOwner,url"]
const USER = (host: string) => ["api", "--hostname", host, "user", "--jq", ".login"]
const URL = "https://github.com/o/r/pull/7"

const OID = "a".repeat(40)

type Pull = { author?: unknown; headRefName?: string; headRefOid?: string; headRepository?: unknown; headRepositoryOwner?: unknown; url?: string }
const view = (pull: Pull = {}): Rule => ({
  match: ["pr", "view"],
  stdout: `${JSON.stringify({ author: { login: "me", is_bot: false }, headRefName: "feat", headRefOid: OID, headRepository: { name: "r" }, headRepositoryOwner: { login: "o" }, url: URL, ...pull })}\n`,
})
const user = (login = "me", host = "github.com"): Rule => ({ match: ["api", host, "user"], stdout: `${login}\n` })

type S = ReturnType<typeof setup>

// 로컬 브랜치가 원격의 head 브랜치를 upstream 으로 삼고 PR head 커밋을 포함한다
function track(s: S, branch: string, remote = "origin", head = branch): void {
  s.git.branch = branch
  s.git.config[`branch.${branch}.remote`] = remote
  s.git.config[`branch.${branch}.merge`] = `refs/heads/${head}`
  s.git.contains = [OID]
}
const checkouts = (s: S) => s.gh.calls().filter((c) => c.argv.includes("checkout")).length
const report = (branch: string, push = "origin", head = branch) => `${branch}\npush 명령: git push ${push} HEAD:refs/heads/${head}\n`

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

describe("checkout_pr 의 gh 실행 실패", () => {
  for (const [name, command] of [
    ["PR 조회", "view"],
    ["로그인 계정 조회", "user"],
  ]) {
    test(`${name}에서 gh 를 실행하지 못하면 5 로 끝난다`, (t) => {
      const s = setup(t)
      const missing = () => {
        throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" })
      }
      s.gh.setRules([{ match: [command], then: missing }, view(), user()])
      for (const args of [["7"], ["--check", "7"]]) {
        const done = s.exec(COMMAND, args)
        assert.deepEqual([done.code, done.stdout], [5, ""])
        assert.match(done.stderr, /확인하지 못했다[\s\S]*ENOENT/)
      }
    })
  }
})

describe("checkout_pr 의 브랜치 정렬", () => {
  test("이미 PR head 를 가리키는 브랜치면 체크아웃하지 않고 브랜치와 push 명령을 낸다", (t) => {
    const s = setup(t)
    track(s, "feat")
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [0, report("feat")])
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [VIEW, USER("github.com")],
    )
  })

  test("다른 브랜치면 gh pr checkout 으로 맞추고 바뀐 브랜치를 낸다", (t) => {
    const s = setup(t)
    s.gh.setRules([view(), user(), { match: ["checkout"], then: () => track(s, "feat") }])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [0, report("feat")])
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [VIEW, USER("github.com"), ["pr", "checkout", "7"]],
    )
  })

  const fork = { headRefName: "main", headRepositoryOwner: { login: "Me" } }

  test("포크의 main 에서 연 PR 이면 원본의 main 에 있어도 체크아웃하고 포크로 푸시하게 한다", (t) => {
    const s = setup(t)
    track(s, "main")
    s.gh.setRules([view(fork), user(), { match: ["checkout"], then: () => track(s, "me/main", "https://github.com/me/r.git", "main") }])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [0, report("me/main", "https://github.com/me/r.git", "main")])
    assert.equal(checkouts(s), 1)
  })

  test("푸시 원격을 따로 정했으면 upstream 이 아니라 그 원격이 PR 의 head 저장소인지 본다", (t) => {
    for (const key of ["branch.main.pushRemote", "remote.pushDefault"]) {
      const s = setup(t)
      track(s, "main")
      s.git.remotes.mine = "git@github.com:me/r.git"
      s.git.config[key] = "mine"
      s.gh.setRules([view(fork), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stdout, checkouts(s)], [0, report("main", "mine"), 0], key)
    }
  })

  test("SSH config 별칭을 쓴 원격은 실제 호스트로 비교한다", (t) => {
    const s = setup(t, { origin: "git@github-personal:O/R.git" })
    track(s, "feat")
    s.gh.setRules([view(), user()])
    assert.equal(s.exec(COMMAND, ["7"]).code, 0)
    assert.equal(checkouts(s), 0)
  })

  // 체크아웃을 한 번 해 보고도 맞지 않으면 멈춘다
  const stops = (name: string, arrange: (s: S) => void, pull: Pull = {}) => {
    test(`${name} 체크아웃한 뒤에도 같으면 3 으로 멈춘다`, (t) => {
      const s = setup(t)
      track(s, "feat")
      arrange(s)
      s.gh.setRules([view(pull), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stdout, checkouts(s)], [3, "", 1])
      assert.match(done.stderr, /PR 의 head 인지 확인하지 못했다/)
    })
  }
  stops("이름은 같아도 다른 저장소로 푸시하는 브랜치가", () => {}, { headRepositoryOwner: { login: "me" } })
  stops("다른 호스트의 같은 이름 저장소로 푸시하는 브랜치가", (s) => (s.git.origin = "https://ghe.example.com/o/r.git"))
  stops("upstream 의 브랜치 이름이 다르고", (s) => (s.git.config["branch.feat.merge"] = "refs/heads/main"))
  stops("upstream 이 없고", (s) => (s.git.config = {}))
  stops("원격 주소를 읽지 못하고", (s) => (s.git.config["branch.feat.remote"] = "gone"))
  stops("PR head 커밋을 포함하지 않고", (s) => (s.git.contains = []))

  test("PR 의 head 저장소나 커밋을 읽지 못하면 체크아웃하지 않고 3", (t) => {
    for (const pull of [{ headRepository: null }, { headRepositoryOwner: null }, { headRefOid: "" }, { headRefName: "" }]) {
      const s = setup(t)
      track(s, "feat")
      s.gh.setRules([view(pull), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stdout, checkouts(s)], [3, "", 0])
      assert.match(done.stderr, /PR 7 의 head 를 읽지 못했다/)
    }
  })

  test("고치기 전부터 푸시하지 않은 커밋이 있으면 목록과 확인받으라는 안내를 낸다", (t) => {
    const s = setup(t)
    track(s, "feat")
    s.git.ahead = ["bbb 둘째", "ccc 첫째"]
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.equal(done.code, 0)
    assert.equal(done.stdout, `${report("feat")}고치기 전부터 푸시하지 않은 커밋이 있다. 봇 리뷰만 반영해도 전체 커밋 목록을 확인받은 뒤 푸시한다:\n  bbb 둘째\n  ccc 첫째\n`)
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
