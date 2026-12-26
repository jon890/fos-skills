// pr-review 의 checkout_pr 명령 경계 테스트. 메모리 가짜 git 저장소와 가짜 gh 로 작성자 확인과 브랜치 정렬을 본다.
// 푸시할 곳은 명령의 글자가 아니라 그 명령을 셸처럼 읽어 어느 저장소의 어느 브랜치로 가는지로 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test, type TestContext } from "node:test"
import { main } from "../scripts/checkout_pr.ts"
import { shSplit } from "../scripts/kit/py.ts"
import { setup, type Rule } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

const VIEW = ["pr", "view", "7", "--json", "author,headRefName,headRefOid,headRepository,headRepositoryOwner,maintainerCanModify,url"]
const USER = (host: string) => ["api", "--hostname", host, "user", "--jq", ".login"]
const URL = "https://github.com/o/r/pull/7"

const OID = "a".repeat(40)

type Pull = { author?: unknown; headRefName?: string; headRefOid?: string; headRepository?: unknown; headRepositoryOwner?: unknown; maintainerCanModify?: boolean; url?: string }

const view = (pull: Pull = {}): Rule => ({
  match: ["pr", "view"],
  stdout: `${JSON.stringify({ author: { login: "me", is_bot: false }, headRefName: "feat", headRefOid: OID, headRepository: { name: "r" }, headRepositoryOwner: { login: "o" }, url: URL, ...pull })}\n`,
})

const user = (login = "me", host = "github.com"): Rule => ({ match: ["api", host, "user"], stdout: `${login}\n` })

type S = ReturnType<typeof setup>

const FORK = { headRepositoryOwner: { login: "Me" }, maintainerCanModify: true }
const FORK_URL = "https://github.com/me/r.git"

// PR head 커밋이 저장소에 있다. base 다음 커밋이다
function world(t: TestContext, origin = "git@github.com:o/r.git"): S {
  const s = setup(t, { origin })
  s.git.parents[OID] = "base"
  return s
}

// 로컬 브랜치를 만들고 그 브랜치에 선다. upstream 은 [원격, 브랜치]다
function on(s: S, branch: string, upstream?: [string, string], history = ["base", OID]): void {
  s.git.branches[branch] = history
  s.git.branch = branch
  if (upstream) track(s, branch, ...upstream)
}

function track(s: S, branch: string, remote: string, head: string): void {
  s.git.config[`branch.${branch}.remote`] = remote
  s.git.config[`branch.${branch}.merge`] = `refs/heads/${head}`
}

// 실제 gh pr checkout 처럼 --branch 의 로컬 브랜치를 만들거나 PR head 까지 fast-forward 한다.
// 새로 만들 때 head 저장소의 원격이 없으면 upstream 에 주소를 적는다
function checkout(s: S, head: string, remote: string): Rule {
  const rule: Rule = { match: ["pr", "checkout"] }
  rule.then = () => {
    const local = s.gh.calls().at(-1)!.argv.at(-1)!
    const history = s.git.branches[local]
    if (!history) {
      on(s, local, [remote, head], [OID])
      return
    }
    s.git.branch = local
    const tip = history.at(-1)!
    if (tip === "base") history.push(OID)
    else if (tip !== OID) Object.assign(rule, { code: 1, stderr: "fatal: Not possible to fast-forward, aborting.\n" })
  }
  return rule
}

const checkouts = (s: S) =>
  s.gh
    .calls()
    .filter((c) => c.argv.includes("checkout"))
    .map((c) => c.argv.at(-1))

// 셸이 읽을 낱말. 따옴표 밖에 셸이 특별히 다루는 글자가 있으면 실패한다
function pushWords(stdout: string): string[] {
  const command = /^push 명령: (.*)$/m.exec(stdout)?.[1] ?? ""
  assert.match(command.replace(/'[^']*'|"[^"]*"/g, ""), /^[\w@%+=:,./ -]*$/, "셸 특수문자가 따옴표 밖에 있다")
  return shSplit(command)
}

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

describe("checkout_pr 의 푸시할 곳", () => {
  // 현재 브랜치를 그대로 쓴다. push 는 [원격, refspec] 이다
  const keeps = (name: string, push: [string, string], pull: Pull, arrange: (s: S) => void) => {
    test(`${name} 그대로 쓰고 PR head 로 푸시한다`, (t) => {
      const s = world(t)
      arrange(s)
      const before = s.git.branch
      s.gh.setRules([view(pull), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stderr, checkouts(s)], [0, "", []])
      assert.equal(done.stdout.split("\n")[0], before)
      assert.deepEqual(pushWords(done.stdout), ["git", "push", ...push])
    })
  }
  const FEAT = "HEAD:refs/heads/feat"
  const fork = (s: S) => (s.git.remotes.fork = ["git@github.com:me/r.git"])

  keeps("upstream 이 PR head 인 브랜치는", ["origin", FEAT], {}, (s) => on(s, "feat", ["origin", "feat"]))
  keeps("-u 없이 올려 upstream 이 없는 브랜치는", ["origin", FEAT], {}, (s) => on(s, "feat"))
  keeps("origin/main 을 upstream 으로 둔 작업 브랜치는", ["origin", FEAT], {}, (s) => on(s, "feat", ["origin", "main"]))
  keeps("이름이 달라도 upstream 이 PR head 인 브랜치는", ["origin", FEAT], {}, (s) => on(s, "work", ["origin", "feat"]))
  keeps("pushDefault 가 포크여도 원본 브랜치의 PR 은", ["origin", FEAT], {}, (s) => {
    fork(s)
    on(s, "feat", ["origin", "feat"])
    s.git.config["remote.pushDefault"] = "fork"
  })
  keeps("upstream 은 origin/main 이고 포크로 푸시하는 삼각 작업은", ["fork", FEAT], FORK, (s) => {
    fork(s)
    on(s, "feat", ["origin", "main"])
    s.git.config["remote.pushDefault"] = "fork"
  })
  keeps("PR head 저장소의 원격이 둘이면 브랜치에 적힌 원격으로,", ["second", FEAT], {}, (s) => {
    s.git.remotes.second = ["https://github.com/o/r"]
    on(s, "feat", ["second", "feat"])
  })
  keeps("SSH config 별칭을 쓴 원격은 실제 호스트로 비교해", ["origin", FEAT], {}, (s) => {
    s.git.remotes.origin = ["git@github-personal:O/R.git"]
    on(s, "feat", ["origin", "feat"])
  })
  for (const branch of ["fix(auth)", "feat/a&b", "feat;x", "it's", "a$b"]) {
    keeps(`셸 특수문자가 든 브랜치 ${branch} 는`, ["origin", `HEAD:refs/heads/${branch}`], { headRefName: branch }, (s) => on(s, branch, ["origin", branch]))
  }

  // gh pr checkout 에 넘긴 로컬 이름과 푸시할 곳을 본다
  const moves = (name: string, local: string, push: [string, string], pull: Pull, arrange: (s: S) => void) => {
    test(`${name} ${local} 로 체크아웃하고 PR head 로 푸시한다`, (t) => {
      const s = world(t)
      arrange(s)
      const others = Object.entries(s.git.branches).filter(([branch]) => branch !== local)
      const before = structuredClone(others)
      s.gh.setRules([view(pull), user(), checkout(s, pull.headRefName ?? "feat", push[0])])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stderr, checkouts(s)], [0, "", [local]])
      assert.equal(done.stdout.split("\n")[0], local)
      assert.deepEqual(pushWords(done.stdout), ["git", "push", ...push])
      assert.deepEqual(others, before, "다른 로컬 브랜치를 움직이지 않는다")
    })
  }
  const MAIN = { ...FORK, headRefName: "main" }
  moves("다른 브랜치에 있으면", "feat", ["origin", FEAT], {}, () => {})
  moves("PR head 보다 뒤처진 브랜치면", "feat", ["origin", FEAT], {}, (s) => on(s, "feat", ["origin", "main"], ["base"]))
  moves("포크 원격이 없고 maintainer 수정을 허용한 PR 이면", "feat", [FORK_URL, FEAT], FORK, () => {})
  moves("포크의 main 에서 연 PR 이면 로컬 main 대신", "pr-7", ["fork", "HEAD:refs/heads/main"], MAIN, (s) => {
    fork(s)
    track(s, "main", "origin", "main")
  })
  moves("원본에서 가져와 포크로 푸시하는 origin 을 써도 로컬 main 대신", "pr-7", [FORK_URL, "HEAD:refs/heads/main"], MAIN, (s) => {
    s.git.remotes.origin = ["git@github.com:me/r.git"]
    s.git.fetchUrls.origin = "git@github.com:o/r.git"
    track(s, "main", "origin", "main")
  })
  moves("포크의 head 와 이름만 같은 로컬 브랜치가 있으면", "pr-7", ["fork", FEAT], FORK, (s) => {
    fork(s)
    s.git.branches.feat = ["base"]
  })
  moves("앞서 만든 pr-7 이 뒤처졌으면 다시", "pr-7", ["fork", "HEAD:refs/heads/main"], MAIN, (s) => {
    fork(s)
    s.git.branches["pr-7"] = ["base"]
    track(s, "pr-7", "fork", "main")
  })

  // 멈출 때는 브랜치를 바꾸지도 옮기지도 않는다
  const stops = (name: string, arrange: (s: S) => void, pull: Pull = {}, message = /푸시 주소가 모두 .* 인 원격이 없다/) => {
    test(`${name} 아무것도 바꾸지 않고 3 으로 멈춘다`, (t) => {
      const s = world(t)
      on(s, "feat", ["origin", "feat"])
      arrange(s)
      const before = structuredClone([s.git.branch, s.git.branches, s.git.config])
      s.gh.setRules([view(pull), user(), checkout(s, "feat", "origin")])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stdout], [3, ""])
      assert.match(done.stderr, message)
      assert.deepEqual([s.git.branch, s.git.branches, s.git.config], before)
    })
  }
  const url =
    (...urls: string[]) =>
    (s: S) =>
      (s.git.remotes.origin = urls)
  stops("원격이 다른 저장소를 가리키면", url("https://github.com/x/r.git"))
  stops("원격이 다른 호스트의 같은 이름 저장소를 가리키면", url("https://ghe.example.com/o/r.git"))
  stops("푸시 주소가 둘이고 하나가 다른 저장소면", url("git@github.com:o/r.git", "git@github.com:x/r.git"))
  stops("다른 브랜치에 있고 푸시할 원격이 없으면", (s) => {
    url("https://github.com/x/r.git")(s)
    s.git.branch = "main"
  })
  stops("포크 원격이 없고 maintainer 수정도 막은 PR 이면", (s) => (s.git.branch = "main"), { ...FORK, maintainerCanModify: false })
  stops(
    "로컬 main 과 pr-7 이 모두 다른 브랜치면",
    (s) => {
      fork(s)
      s.git.branch = "main"
      s.git.branches["pr-7"] = ["base"]
    },
    MAIN,
    /로컬 브랜치 main, pr-7/,
  )
  stops(
    "다른 브랜치에 있고 로컬 feat 이 PR head 와 갈라졌으면",
    (s) => {
      s.git.parents.mine = "base"
      s.git.branches.feat = ["base", "mine"]
      s.git.branch = "main"
    },
    {},
    /Not possible to fast-forward[\s\S]*로컬 feat/,
  )
  stops(
    "내가 받은 적 없는 커밋이 PR head 에 있고 로컬이 갈라졌으면",
    (s) => {
      s.git.parents.mine = "base"
      s.git.branches.feat = ["base", "mine"]
    },
    {},
    /Not possible to fast-forward[\s\S]*받은 적 없는 커밋/,
  )

  test("rebase 하고 다시 돌리면 rebase 전 PR head 를 조건으로 건 강제 푸시 명령과 확인 안내를 낸다", (t) => {
    for (const [pull, remote] of [
      [{}, "origin"],
      [FORK, "fork"],
    ] as const) {
      const s = world(t)
      fork(s)
      s.git.parents.base2 = "base"
      s.git.parents.rebased = "base2"
      on(s, "feat", ["origin", "main"], ["base", OID, "rebased"])
      s.gh.setRules([view(pull), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, checkouts(s)], [0, []])
      assert.deepEqual(pushWords(done.stdout), ["git", "push", `--force-with-lease=refs/heads/feat:${OID}`, remote, FEAT])
      assert.match(done.stdout, /강제 푸시[\s\S]*언제나 사용자에게 확인받는다/)
    }
  })

  test("뒤처지기만 한 브랜치는 PR head 를 받은 적이 있어도 강제 푸시하지 않는다", (t) => {
    const s = world(t)
    on(s, "feat", ["origin", "feat"], [OID, "base"])
    s.gh.setRules([view(), user(), checkout(s, "feat", "origin")])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, checkouts(s)], [0, ["feat"]])
    assert.doesNotMatch(done.stdout, /force/)
  })

  test("PR 의 head 저장소나 커밋을 읽지 못하면 체크아웃하지 않고 3", (t) => {
    for (const pull of [{ headRepository: null }, { headRepositoryOwner: null }, { headRefOid: "" }, { headRefName: "" }]) {
      const s = world(t)
      on(s, "feat", ["origin", "feat"])
      s.gh.setRules([view(pull), user()])
      const done = s.exec(COMMAND, ["7"])
      assert.deepEqual([done.code, done.stdout, checkouts(s)], [3, "", []])
      assert.match(done.stderr, /PR 7 의 head 를 읽지 못했다/)
    }
  })

  test("고치기 전부터 푸시하지 않은 커밋이 있으면 목록과 확인받으라는 안내를 낸다", (t) => {
    const s = world(t)
    Object.assign(s.git.parents, { first: OID, second: "first" })
    on(s, "feat", ["origin", "feat"], ["base", OID, "second"])
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.equal(done.code, 0)
    assert.match(done.stdout, /고치기 전부터 푸시하지 않은 커밋이 있다\. 봇 리뷰만 반영해도 전체 커밋 목록을 확인받은 뒤 푸시한다:\n {2}second\n {2}first\n$/)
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

  test("작업 트리 상태를 읽지 못하면 깨끗하다고 보지 않고 3 으로 멈춘다", (t) => {
    const s = world(t)
    on(s, "feat", ["origin", "feat"])
    s.git.statusError = "fatal: .git/index: index file smaller than expected\n"
    s.gh.setRules([view(), user()])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout], [3, ""])
    assert.match(done.stderr, /작업 트리 상태를 확인하지 못했다/)
    assert.match(done.stderr, /index file smaller than expected/)
    assert.deepEqual(checkouts(s), [])
  })

  test("체크아웃이 실패하면 3 과 gh 의 stderr", (t) => {
    const s = setup(t)
    s.gh.setRules([view(), user(), { match: ["checkout"], stderr: "conflict\n", code: 1 }])
    const done = s.exec(COMMAND, ["7"])
    assert.deepEqual([done.code, done.stdout, s.git.branch], [3, "", "main"])
    assert.match(done.stderr, /^conflict\n/)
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
