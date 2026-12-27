import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { withRun } from "../proc.ts"
import { sideCheck, sideShas } from "./side-commits.ts"
import { MISS_MAX, type RemoteCheck } from "./temp-commits.ts"

// `<커밋> <reflog 글>`. 오래된 것부터 적고, 글은 git 2.43 이 남긴 그대로다. 브랜치 feat 로 만든 워크트리에서 시작한다
const D = "d".repeat(40)

const left = (...lines: string[]) =>
  sideShas(
    ["a ", "a reset: moving to HEAD", ...lines].reverse().map((line) => ({ sha: line.split(" ")[0], text: line.slice(line.indexOf(" ") + 1) })),
    "feat",
  )

const rebase = (tip: string, back: string) => ["m rebase (start): checkout origin/main", "p rebase (pick): p", `${tip} rebase (finish): returning to refs/heads/${back}`]

describe("브랜치 밖에 두고 간 커밋", () => {
  // 돌아오는 방법마다 적히는 줄이 다르다
  for (const [name, back] of Object.entries({
    "git switch": [`a checkout: moving from ${D} to feat`],
    "옮겨 쌓는 git rebase <기준> <브랜치>": rebase("f", "feat"),
    "이미 최신인 git rebase <기준> <브랜치>": ["a rebase: checkout feat"],
    "그만둔 git rebase <기준> <브랜치>": ["m rebase (start): checkout origin/main", "a rebase (abort): returning to refs/heads/feat"],
  })) {
    test(`떼어 낸 HEAD 에서 커밋하고 ${name} 로 돌아오면 그 끝 커밋이다`, () => {
      assert.deepEqual(left("a checkout: moving from feat to HEAD", `x commit: x`, `${D} commit: d`, ...back), [D])
      assert.deepEqual(left("a checkout: moving from feat to feat", `${D} commit: d`, ...back), [D])
    })
  }

  test("다른 커밋으로 옮길 때마다 두고 간 것을 모두 센다", () => {
    assert.deepEqual(left("a checkout: moving from feat to HEAD", "x commit: x", `m checkout: moving from ${D} to origin/main`, "y cherry-pick: y", `a checkout: moving from ${D} to feat`), ["x", "y"])
  })

  test("브랜치 없이 만든 워크트리에서 커밋한 뒤 브랜치로 옮긴 것도 센다", () => {
    const rows = ["a rebase: checkout feat", "x commit: x", "a "].map((line) => ({ sha: line.split(" ")[0], text: line.slice(line.indexOf(" ") + 1) }))
    assert.deepEqual(sideShas(rows, "feat"), ["x"])
  })

  test("rebase 를 --quit 로 멈추고 돌아오면 쌓던 끝 커밋이다", () => {
    assert.deepEqual(left("b commit: b", "m rebase (start): checkout origin/main", "p rebase (pick): p", `b checkout: moving from ${D} to feat`), ["p"])
  })

  test("다른 브랜치는 그 워크트리에서 커밋했을 때만, 마지막으로 떠날 때의 끝 커밋을 센다", () => {
    const visit = ["o0 checkout: moving from feat to other", "o1 commit: o", "a checkout: moving from other to feat"]
    assert.deepEqual(left(...visit), ["o1"])
    assert.deepEqual(left(...visit, "o1 checkout: moving from feat to other", "o2 commit (amend): o", "a checkout: moving from other to feat"), ["o2"])
    assert.deepEqual(left("o0 checkout: moving from feat to other", "o1 merge origin/other: Fast-forward", "a checkout: moving from other to feat"), [])
  })
})

// 이것까지 세면 머지된 워크트리가 reflog 가 만료될 때까지 남는다
describe("사용자가 뺀 커밋은 세지 않는다", () => {
  const flows: Record<string, [string[], string[]]> = {
    "브랜치에서 amend, reset, rebase, pull --rebase": [
      [
        "b commit: b",
        "b2 commit (amend): b",
        "c commit: c",
        "b2 reset: moving to HEAD~1",
        ...rebase("f", "feat"),
        "m pull --rebase origin main (start): checkout m",
        "g pull --rebase origin main (finish): returning to refs/heads/feat",
      ],
      [],
    ],
    "그만둔 rebase": [["b commit: b", "m rebase (start): checkout origin/main", "p rebase (pick): p", "b rebase (abort): returning to refs/heads/feat"], []],
    "다른 브랜치에서 amend": [["o0 checkout: moving from feat to other", "o1 commit: o", "o2 commit (amend): o", "a checkout: moving from other to feat"], ["o2"]],
    "다른 브랜치에서 rebase": [["o0 checkout: moving from feat to other", "o1 commit: o", ...rebase("o2", "other"), "a checkout: moving from other to feat"], ["o2"]],
    "떼어 낸 HEAD 에서 만든 브랜치에서 amend": [
      ["a checkout: moving from feat to HEAD", "x commit: x", `x checkout: moving from ${D} to topic`, "x2 commit (amend): x", "a checkout: moving from topic to feat"],
      ["x2"],
    ],
    "꺼내 보기만 한 것": [["o checkout: moving from feat to origin/feat", `a checkout: moving from ${D} to feat`, "b commit: b"], []],
    "amend 한 뒤 다른 브랜치를 rebase 하고 돌아온 것": [["b commit: b", "b2 commit (amend): b", ...rebase("o2", "other"), "b2 checkout: moving from other to feat"], ["o2"]],
    "떠난 사이 이름을 바꾼 브랜치": [["b commit: b", "b2 commit (amend): b", "m checkout: moving from old to main", "b2 checkout: moving from main to feat"], ["b2"]],
    "여기서 이름을 바꾼 브랜치": [["b commit: b", "b Branch: renamed refs/heads/old to refs/heads/feat", "b2 commit (amend): b"], []],
  }
  for (const [name, [lines, expected]] of Object.entries(flows)) test(name, () => assert.deepEqual(left(...lines), expected))
})

describe("브랜치 밖의 커밋의 판정", () => {
  function check(shas: string[], { local = [] as string[], fail = "" } = {}) {
    const asked: string[] = []
    const kept = (sha: string): RemoteCheck => (asked.push(sha), sha.startsWith("on") ? { on: true } : sha.startsWith("off") ? { on: false } : { on: null, why: "조회 실패" })
    // 커밋마다 브랜치를 떠났다 돌아온 기록
    const moves = shas.flatMap((sha) => [`tip checkout: moving from ${D} to feat`, `${sha} commit: ${sha}`, "tip checkout: moving from feat to HEAD"])
    const got = withRun(
      (argv) => {
        const line = argv.join(" ")
        if (fail && line.includes(fail)) return { code: 128, stdout: "", stderr: "fatal: 읽지 못함", timedOut: false }
        const refs = local.some((sha) => argv.includes(sha)) ? "refs/heads/feat\n" : ""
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
