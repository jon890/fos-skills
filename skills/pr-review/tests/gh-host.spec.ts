// pr-review 의 gh_host 명령 경계 테스트. 가짜 gh, ssh 와 메모리 가짜 git 저장소의 origin 으로 호스트 결정을 본다.
// 내보내는 스킬의 테스트라 Node 내장 모듈만 쓴다.

import assert from "node:assert/strict"
import { describe, test, type TestContext } from "node:test"
import { main, pointsTo } from "../scripts/gh_host.ts"
import { call, setup } from "./helpers.ts"

// ── 명령 경계: 구현을 바꿀 때 이 묶음만 고친다 ──
const COMMAND = main
// ──

// 사내 호스트의 토큰 확인이 timeout 나면 gh auth status 는 종료 코드 1 이다. github.com 은 정상이다
const PARTIAL_FAILURE = `github.example.com
  X Timeout trying to log in to github.example.com account dev-user (keyring)
  - Active account: true

github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
`

describe("gh_host", () => {
  test("GH_HOST 가 있으면 저장소 이름을 줘도 그것을 낸다", (t) => {
    const s = setup(t)
    for (const args of [[], ["o", "r"]]) {
      const done = s.exec(COMMAND, args, { GH_HOST: "ghe.example.com" })
      assert.deepEqual([done.code, done.stdout], [0, "ghe.example.com\n"])
    }
    assert.deepEqual(s.gh.calls(), [])
  })

  test("인자 없이 부르면 origin 에서 읽고 ssh -G 가 되돌린 이름을 쓴다", (t) => {
    const s = setup(t, { origin: "git@github-personal:o/r.git" })
    const done = s.exec(COMMAND, [])
    assert.deepEqual([done.code, done.stdout], [0, "github.com\n"])
    assert.deepEqual(
      s.ssh.calls().map((c) => c.argv),
      [["-G", "github-personal"]],
    )
  })

  for (const [origin, host] of [
    ["https://ghe.example.com/o/r.git", "ghe.example.com"],
    ["ssh://git@ghe.example.com/o/r.git", "ghe.example.com"],
    ["ssh://git@ghe.example.com:2222/o/r.git", "ghe.example.com"],
    ["git@ghe.example.com:o/r.git", "ghe.example.com"],
    ["ghe.example.com:o/r.git", "ghe.example.com"],
    ["ssh://git@ssh.github.com:443/o/r.git", "github.com"],
  ]) {
    test(`origin 주소 ${origin}`, (t) => {
      const s = setup(t, { origin })
      s.ssh.setRules([])
      const done = s.exec(COMMAND, [])
      assert.deepEqual([done.code, done.stdout], [0, `${host}\n`])
    })
  }

  test("https origin 은 SSH config 가 같은 이름을 다른 호스트로 돌려도 주소의 호스트를 쓴다", (t) => {
    const s = setup(t, { origin: "https://ghe.example.com/o/r.git" })
    s.ssh.setRules([{ stdout: "hostname ssh.ghe.example.com\n" }])
    for (const args of [[], ["o", "r"]]) {
      const done = s.exec(COMMAND, args)
      assert.deepEqual([done.code, done.stdout], [0, "ghe.example.com\n"])
    }
  })

  test("origin 이 없으면 1 과 안내", (t) => {
    const s = setup(t, { origin: null })
    const done = s.exec(COMMAND, [])
    assert.deepEqual([done.code, done.stdout], [1, ""])
    assert.match(done.stderr, /origin 리모트에서 호스트를 읽지 못했다/)
  })

  for (const origin of ["https://github.com/o/r.git", "git@github-alias:o/r.git", "https://github.com/O/R"]) {
    test(`origin 이 대상 저장소와 같으면 로그인 호스트를 조회하지 않는다: ${origin}`, (t) => {
      const s = setup(t, { origin })
      const done = s.exec(COMMAND, ["o", "r"])
      assert.deepEqual([done.code, done.stdout], [0, "github.com\n"])
      assert.deepEqual(s.gh.calls(), [])
    })
  }

  test("다른 저장소의 origin 호스트는 쓰지 않고 로그인 호스트를 쓴다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.gh.setRules([{ match: ["auth", "status"], stdout: "right.example\n  ✓ Logged in\n" }])
    const done = s.exec(COMMAND, ["o", "r"])
    assert.deepEqual([done.code, done.stdout], [0, "right.example\n"])
    assert.deepEqual(
      s.gh.calls().map((c) => c.argv),
      [["auth", "status"]],
    )
  })

  test("gh auth status 가 종료 코드 1 이어도 호스트를 읽고 저장소가 있는 호스트를 고른다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.gh.setRules([
      { match: ["auth", "status"], stderr: PARTIAL_FAILURE, code: 1 },
      { match: ["api", "github.example.com"], code: 1 },
      { match: ["api", "github.com"], stdout: "1\n" },
    ])
    const done = s.exec(COMMAND, ["octocat", "sample-repo"])
    assert.deepEqual([done.code, done.stdout, done.stderr], [0, "github.com\n", ""])
    const argvs = s.gh.calls().map((c) => c.argv)
    assert.deepEqual(argvs[1], ["api", "--hostname", "github.example.com", "repos/octocat/sample-repo", "--jq", ".id"])
    assert.deepEqual(argvs[2], ["api", "--hostname", "github.com", "repos/octocat/sample-repo", "--jq", ".id"])
  })

  test("로그인 호스트가 없으면 경고하고 origin 으로 되돌아간다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.gh.setRules([{ match: ["auth", "status"], code: 1 }])
    s.ssh.setRules([])
    const done = s.exec(COMMAND, ["o", "r"])
    assert.deepEqual([done.code, done.stdout], [0, "wrong.example\n"])
    assert.equal(done.stderr, "gh_host: 로그인된 호스트가 없다. o/r 대신 현재 디렉터리의 origin 으로 정한다.\n")
  })

  test("어느 호스트에도 저장소가 없으면 그 이유로 경고하고 origin 으로 되돌아간다", (t) => {
    const s = setup(t, { origin: "git@wrong.example:other/repo.git" })
    s.gh.setRules([
      { match: ["auth", "status"], stdout: "a.example\nb.example\n" },
      { match: ["api"], code: 1 },
    ])
    s.ssh.setRules([])
    const done = s.exec(COMMAND, ["o", "r"])
    assert.deepEqual([done.code, done.stdout], [0, "wrong.example\n"])
    assert.equal(done.stderr, "gh_host: 로그인된 호스트에 그 저장소가 없다. o/r 대신 현재 디렉터리의 origin 으로 정한다.\n")
  })

  test("인자 수가 틀리면 2 와 사용법", (t) => {
    const s = setup(t)
    for (const args of [["o"], ["o", "r", "x"]]) {
      const done = s.exec(COMMAND, args)
      assert.deepEqual([done.code, done.stdout], [2, ""])
      assert.match(done.stderr, /사용법/)
    }
  })
})

describe("원격 주소가 가리키는 저장소", () => {
  // ssh config 의 별칭. 없는 이름은 ssh -G 처럼 그대로 돌려준다
  const ALIAS: Record<string, string> = { "github-personal": "github.com", "github-443": "ssh.github.com" }
  const points = (t: TestContext, url: string) => {
    let answer = false
    const run = () => {
      answer = pointsTo(url, "github.com", "o/r")
      return 0
    }
    call(t, run, [], { spawn: ([, , host]) => ({ stdout: `hostname ${ALIAS[host] ?? host}\n` }) })
    return answer
  }

  for (const url of [
    "https://github.com/o/r.git",
    "https://me:token@github.com/O/R/",
    "git@github.com:o/r.git",
    "github.com:o/r.git",
    "ssh://git@github.com/o/r.git",
    "ssh://git@ssh.github.com:443/o/r.git",
    "git@ssh.github.com:o/r.git",
    "git@github-personal:o/r.git",
    "github-443:o/r.git",
  ]) {
    test(`github.com 의 o/r 로 읽는다: ${url}`, (t) => assert.equal(points(t, url), true))
  }

  for (const url of [
    "https://github.com/x/r.git",
    "github.com:x/r.git",
    "https://github.com@evil.example/o/r.git",
    "https://ssh.github.com.evil.example/o/r.git",
    "git@ssh.github.com.evil.example:o/r.git",
    "git@xssh.github.com:o/r.git",
    "evil.example:github.com/o/r.git",
    "github.com@evil.example:o/r.git",
    "https://github-personal/o/r.git",
    "file://github.com/o/r.git",
    "./github.com:o/r.git",
    "/srv/github.com/o/r.git",
    "github.com/o/r.git",
    "",
  ]) {
    test(`github.com 의 o/r 로 보지 않는다: ${url || "빈 주소"}`, (t) => assert.equal(points(t, url), false))
  }
})
