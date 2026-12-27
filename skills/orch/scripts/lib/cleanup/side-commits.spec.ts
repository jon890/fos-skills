import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { sideCheck, sideShas } from "./side-commits.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

// `<커밋> <reflog 글>`. 최근 것부터이고 글은 git 2.43 이 남긴 그대로다
const rows = (...lines: string[]) => lines.map((line) => ({ sha: line.split(" ")[0], text: line.slice(line.indexOf(" ") + 1) }))
const found = (...lines: string[]) => sideShas(rows(...lines), "feat")

describe("브랜치 밖에 있던 동안의 커밋", () => {
  test("브랜치를 떠나 만든 커밋만 모은다. 되돌리거나 고쳐 쓴 브랜치의 커밋은 넣지 않는다", () => {
    const moves = [
      "b2x commit (amend): b2x",
      "b2 reset: moving to HEAD~1",
      "e commit: e",
      "b2 checkout: moving from d to feat",
      "d commit: d",
      "b2 checkout: moving from feat to HEAD",
      "b2 commit: b2",
      "a ",
    ]
    assert.deepEqual(found(...moves), ["d", "b2"])
  })

  test("다른 브랜치에 다녀온 것도 모으고, 이름을 바꾼 브랜치는 같은 브랜치로 본다", () => {
    assert.deepEqual(found("b checkout: moving from other to feat", "o commit: o", "b checkout: moving from feat to other", "b commit: b"), ["o", "b"])
    assert.deepEqual(found("b Branch: renamed refs/heads/old to refs/heads/feat", "b checkout: moving from d to old", "d commit: d", "b checkout: moving from old to d0", "b commit: b"), ["d", "b"])
  })

  test("끝난 rebase 의 중간 커밋은 빼고 그 앞의 것은 이어서 본다", () => {
    const rebase = ["f rebase (finish): returning to refs/heads/feat", "f rebase (continue): conf", "p commit (amend): p", "p0 rebase (pick): p", "m rebase (start): checkout main"]
    assert.deepEqual(found(...rebase, "x commit: x"), [])
    assert.deepEqual(found(...rebase, "x checkout: moving from d to feat", "d commit: d", "x checkout: moving from feat to d0"), ["d", "x"])
    assert.deepEqual(found("f pull --rebase origin main (finish): returning to refs/heads/feat", "p pull --rebase origin main (pick): p", "m pull --rebase origin main (start): checkout m"), [])
  })

  test("그만둔 rebase 는 옮겨 쌓던 것을 빼고 사이에 만든 커밋은 모은다. 브랜치로 돌아오지 않고 끝낸 rebase 는 모두 모은다", () => {
    const start = "m rebase (start): checkout main"
    assert.deepEqual(found("x rebase (abort): returning to refs/heads/feat", "p rebase (pick): p", start, "x commit: x"), [])
    assert.deepEqual(found("x checkout: moving from q to feat", "q commit: q", "p rebase (pick): p", start), ["q", "p", "m"])
  })
})

describe("브랜치 밖의 커밋의 판정", () => {
  function check(shas: string[], { local = [] as string[], fail = "" } = {}) {
    const asked: string[] = []
    const kept = (sha: string): RemoteCheck => (asked.push(sha), sha.startsWith("on") ? { on: true } : sha.startsWith("off") ? { on: false } : { on: null, why: "조회 실패" })
    // 브랜치 → 커밋들 → 브랜치로 다녀온 기록
    const moves = ["tip checkout: moving from x to feat", ...shas.map((sha) => `${sha} commit: ${sha}`), "tip checkout: moving from feat to x"]
    const got = withRun(
      (argv) => {
        const line = argv.join(" ")
        if (fail && line.includes(fail)) return { code: 128, stdout: "", stderr: "fatal: 읽지 못함", timedOut: false }
        const refs = argv.includes("tip") || local.some((sha) => argv.includes(sha)) ? "refs/heads/feat\n" : ""
        const stdout = line.includes("for-each-ref") ? refs : moves.map((row) => (line.includes("%gs") ? row.slice(row.indexOf(" ") + 1) : `${row.split(" ")[0]} HEAD@{1}`) + "\n").join("")
        return { code: 0, stdout, stderr: "", timedOut: false }
      },
      () => sideCheck("/repo", "/wt", "feat", kept),
    )
    return { state: got.state, asked, got }
  }

  test("로컬 브랜치나 원격에 있으면 통과하고, 어디에도 없으면 막고, 모르면 모름이다", () => {
    assert.deepEqual([check([]).state, check([]).asked], ["pass", []])
    assert.deepEqual([check(["on1", "off1"], { local: ["off1"] }).state, check(["on1"]).asked], ["pass", ["on1"]])
    assert.equal(check(["unsure", "off1"]).state, "block")
    assert.equal(check(["on1", "unsure"]).state, "unknown")
  })

  test("확인에 거듭 실패하면 나머지 커밋은 묻지 않는다", () => {
    const { state, asked } = check(["u1", "u2", "u3", "u4", "u5"])
    assert.deepEqual([state, asked.length], ["unknown", MISS_MAX])
  })

  test("옮긴 기록이나 브랜치를 읽지 못하면 모름이다", () => {
    for (const fail of ["%gs", "%H", "for-each-ref"]) assert.equal(check(["on1"], { fail }).state, "unknown", fail)
  })
})
