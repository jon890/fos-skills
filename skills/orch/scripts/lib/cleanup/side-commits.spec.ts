import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { sideCheck, sideShas } from "./side-commits.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

const D = "d".repeat(40)

// `<커밋> <reflog 글>`. 오래된 것부터 적고, 글은 git 2.43 이 남긴 그대로다. 브랜치로 만든 워크트리에서 시작한다
const moves = (lines: string[]) => ["a ", "a reset: moving to HEAD", ...lines].reverse()

const left = (...lines: string[]) => sideShas(moves(lines).map((line) => ({ sha: line.split(" ")[0], text: line.slice(line.indexOf(" ") + 1) })))

const rebase = (tip: string, back: string) => ["m rebase (start): checkout origin/main", "p rebase (pick): p", `${tip} rebase (finish): returning to refs/heads/${back}`]

// logged 는 로컬 브랜치의 기록에 있는 커밋이고 local 은 로컬 브랜치나 태그의 이력에 있는 커밋이다
function check(lines: string[], { local = [] as string[], logged = [] as string[], rewritten = [] as string[], fail = "" } = {}) {
  const asked: string[] = []
  const kept = (sha: string): RemoteCheck => (asked.push(sha), sha.startsWith("on") ? { on: true } : sha.startsWith("u") ? { on: null, why: "조회 실패" } : { on: false })
  const got = withRun(
    (argv) => {
      const line = argv.join(" ")
      if (fail && line.includes(fail)) return { code: 128, stdout: "", stderr: "fatal: 읽지 못함", timedOut: false }
      const answer = () => {
        if (line.includes("for-each-ref")) return local.some((sha) => argv.includes(sha)) ? ["refs/heads/feat"] : []
        if (line.includes("--branches")) return logged
        return moves(lines).map((row) => (line.includes("%gs") ? row.slice(row.indexOf(" ") + 1) : `${row.split(" ")[0]} HEAD@{1}`))
      }
      const stdout = answer()
        .map((row) => `${row}\n`)
        .join("")
      return { code: 0, stdout, stderr: "", timedOut: false }
    },
    () => sideCheck("/repo", "/wt", kept, (sha, tips) => rewritten.includes(sha) && tips.every((tip) => tip.startsWith("on"))),
  )
  return { state: got.state, asked }
}

// 커밋마다 브랜치를 떠나 커밋하고 돌아온 기록
const visits = (...shas: string[]) => shas.flatMap((sha) => ["a checkout: moving from feat to HEAD", `${sha} commit: ${sha}`, `a checkout: moving from ${D} to feat`])

describe("두고 간 끝 커밋", () => {
  // 돌아오는 방법마다 적히는 줄이 다르다
  const backs = {
    "git switch": [`a checkout: moving from ${D} to feat`],
    "옮겨 쌓는 git rebase <기준> <브랜치>": rebase("f", "feat"),
    "이미 최신인 git rebase <기준> <브랜치>": ["a rebase: checkout feat"],
    "그만둔 git rebase <기준> <브랜치>": ["m rebase (start): checkout origin/main", "a rebase (abort): returning to refs/heads/feat"],
  }
  for (const [name, back] of Object.entries(backs)) {
    test(`떼어 낸 HEAD 에서 커밋하고 ${name} 로 돌아오면 그 끝 커밋이다`, () => {
      // `git switch --detach feat` 는 다른 브랜치에서 브랜치로 돌아온 것과 같은 줄을 남긴다
      for (const out of ["a checkout: moving from feat to HEAD", "a checkout: moving from other to feat"]) assert.deepEqual(left(out, "x commit: x", "y commit: y", ...back), ["y"])
      // f 는 rebase 가 옮겨 쌓은 브랜치의 끝이라 브랜치의 기록에 있다
      const twice = left("a checkout: moving from feat to HEAD", "x commit: x", ...back, "a checkout: moving from feat to HEAD", "y commit: y", ...back)
      assert.deepEqual(
        twice.filter((sha) => sha !== "f"),
        ["x", "y"],
      )
    })
  }

  test("제목이 옮긴 줄처럼 보이는 커밋도 만든 것이다", () => {
    for (const made of ["commit", "commit (amend)", "cherry-pick", "rebase (pick)", "rebase (continue)", "pull --rebase origin main (pick)", "revert"]) {
      for (const title of ["always fast-forward", "merge x: Fast-forward", "fast-forward", "ci: checkout 을 v5 로", "checkout: moving from a to b", "a (start): b", "rebase (finish): x"]) {
        const text = `${made}: ${title}`
        assert.deepEqual(left("a checkout: moving from feat to HEAD", `x ${text}`, `a checkout: moving from ${D} to feat`), ["x"], text)
      }
    }
  })

  test("브랜치 없이 만든 워크트리에서 커밋한 것과, --quit 로 멈춘 rebase 가 쌓던 것도 센다", () => {
    assert.deepEqual(left("x commit: x", "a rebase: checkout feat"), ["x"])
    assert.deepEqual(left("m rebase (start): checkout origin/main", "p rebase (pick): p", `b checkout: moving from ${D} to feat`), ["p"])
  })

  test("떼어 낸 HEAD 에 만든 브랜치를 지웠어도 그 커밋을 센다", () => {
    assert.deepEqual(left("a checkout: moving from feat to HEAD", "x commit: x", `x checkout: moving from ${D} to tmp`, "a checkout: moving from tmp to feat"), ["x"])
  })

  test("그 자리에서 뺀 커밋과 꺼내 보기만 한 커밋은 세지 않는다", () => {
    assert.deepEqual(left("a checkout: moving from feat to HEAD", "x commit: x", "x2 commit (amend): x", "y commit: y", "x2 reset: moving to HEAD~1", `a checkout: moving from ${D} to feat`), ["x2"])
    assert.deepEqual(left("o checkout: moving from feat to origin/feat", "o1 merge origin/feat: Fast-forward", `a checkout: moving from ${D} to feat`, "b commit: b"), [])
  })
})

describe("브랜치 밖의 커밋의 판정", () => {
  // 이것까지 막으면 머지된 워크트리가 기록이 만료될 때까지 남는다
  test("로컬 브랜치의 기록에 있는 커밋은 브랜치에서 만들었다 뺀 것이라 통과한다", () => {
    const flows = [
      ["b commit: b", "b2 commit (amend): b", ...rebase("f", "feat"), "o checkout: moving from feat to other", "o1 commit: o", ...rebase("o2", "other"), "f checkout: moving from other to feat"],
      ["b commit: b", "b Branch: renamed refs/heads/old to refs/heads/feat", "b2 commit (amend): b", ...rebase("f", "feat")],
    ]
    const logged = ["a", "b", "b2", "f", "o", "o1", "o2"]
    for (const lines of flows) assert.deepEqual(check(lines, { logged }), { state: "pass", asked: [] })
    assert.equal(check(flows[0], { logged: logged.filter((sha) => sha !== "o1") }).state, "block")
  })

  test("로컬 브랜치나 원격에 있으면 통과하고, 어디에도 없으면 막고, 모르면 모름이다", () => {
    assert.deepEqual(check([]), { state: "pass", asked: [] })
    assert.deepEqual(check(visits("on1", "off1"), { local: ["off1"] }), { state: "pass", asked: ["on1"] })
    assert.equal(check(visits("u1", "off1")).state, "block")
    assert.equal(check(visits("on1", "u1")).state, "unknown")
  })

  test("rebase 로 해시만 바뀌어 원격에 있는 커밋에 모두 든 것은 통과한다", () => {
    assert.equal(check(visits("off1", "on1"), { rewritten: ["off1"] }).state, "pass")
    assert.equal(check(visits("off1", "off2", "on1"), { rewritten: ["off1"] }).state, "block")
    assert.equal(check(visits("off1"), { rewritten: ["off1"] }).state, "block")
    assert.equal(check(visits("off1", "on1", "u1"), { rewritten: ["off1"] }).state, "unknown")
  })

  test("확인에 거듭 실패하면 나머지 커밋은 묻지 않는다", () => {
    const { state, asked } = check(visits("u1", "u2", "u3", "u4", "u5"))
    assert.deepEqual([state, asked.length], ["unknown", MISS_MAX])
  })

  test("옮긴 기록이나 브랜치를 읽지 못하면 모름이다", () => {
    for (const fail of ["%gs", "%H %gd", "--branches", "for-each-ref"]) assert.equal(check(visits("on1"), { fail }).state, "unknown", fail)
  })
})
