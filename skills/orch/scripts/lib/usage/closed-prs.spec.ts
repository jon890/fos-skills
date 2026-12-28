// 닫힌 PR 묶음 조회의 한도 판정. 캐시와 묶음 크기, 훑기 전체의 동작은 routing-log.spec.ts 와 cleanup/cleanup-sweep-routing.spec.ts 가 본다.
import assert from "node:assert/strict"
import { afterEach, beforeEach } from "node:test"
import { test } from "../../../tests/helpers/command-test.ts"
import { fixture, launch, PR } from "../../../tests/fixtures/routing-fakes.ts"
import { withGitHub } from "../github/port.ts"
import { setMemoryReserve } from "../../../tests/fixtures/github-memory-model.ts"
import { withGhCaller } from "../github/gh-caller.ts"
import { closedPrs } from "./closed-prs.ts"
import { recordRouting } from "./routing-log.ts"

// 한도 오류의 글(RATE_LIMITED)과 같은 브랜치 이름. gh 실패 글에는 명령줄이 들어 있어 이 이름도 함께 나온다
const BRANCH = "fix/rate_limited"
const NOT_FOUND = { kind: "exit", stderr: "gh: Not Found (HTTP 404)" } as const
let f: ReturnType<typeof fixture>
beforeEach(() => {
  f = fixture()
  Object.assign(f.state.pr, { headRefName: BRANCH })
  f.save()
})
afterEach(() => f.close())
const read = () => withGitHub(f.github, () => closedPrs(f.dir, new Map([[BRANCH, launch({ branch: BRANCH })]]), Date.parse(PR.mergedAt)))

test("브랜치 이름이 한도 글과 같아도 묶음 조회의 다른 실패는 한도로 보지 않고 브랜치를 따로 읽는다", () => {
  f.github.failNext("pulls.closedByHeads", NOT_FOUND)
  const got = read()
  assert.equal(got.limited, false)
  assert.deepEqual(
    got.found.get(BRANCH)?.map((pr) => pr.number),
    [7],
  )
})

test("브랜치 이름이 한도 글과 같아도 따로 읽기의 다른 실패는 그 브랜치의 실패로만 남긴다", () => {
  f.github.failNext("pulls.closedByHeads", NOT_FOUND)
  f.github.failNext("pulls.list", NOT_FOUND)
  const got = read()
  assert.equal(got.limited, false)
  assert.match(got.failed.get(BRANCH) ?? "", /HTTP 404/)
})

test("브랜치 이름이 한도 글과 같아도 기록의 다른 실패는 받은 이유를 그대로 알린다", async (t) => {
  f.history(launch({ branch: BRANCH }))
  f.github.failNext("pulls.list", NOT_FOUND)
  const lines: string[] = []
  const write = t.mock.method(process.stderr, "write", (line: string) => lines.push(line) > 0)
  await withGitHub(f.github, () => recordRouting(f.dir, 7, "merged"))
  write.mock.restore()
  assert.match(lines.join(""), /^ROUTING-LOG-FAIL 7 .*HTTP 404/)
})

for (const method of ["repos.info", "pulls.closedByHeads", "pulls.list"] as const) {
  test(`${method} 의 출력이 한도 오류면 멈춘다`, () => {
    if (method === "pulls.list") f.github.failNext("pulls.closedByHeads", NOT_FOUND)
    f.github.failNext(method, { kind: "rateLimit" })
    const got = read()
    assert.equal(got.limited, true)
    assert.equal(got.failed.size, 0)
  })
}

test("다른 서비스의 몫을 남기려고 쉬는 동안에는 한도처럼 멈추고 브랜치의 실패로 남기지 않는다", (t) => {
  t.after(() => setMemoryReserve(null))
  setMemoryReserve({ until: Date.now() + 60_000 })
  const got = withGhCaller("loop sweepRuns", read)
  assert.equal(got.limited, true)
  assert.equal(got.failed.size, 0)
  assert.equal(got.found.size, 0)
})
