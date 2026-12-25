import assert from "node:assert/strict"
import { test } from "node:test"
import { MemoryGitHub } from "../../../tests/fixtures/github-memory-model.ts"
import { withGitHub } from "../github/port.ts"
import { FOLLOW_UP_MS, followsUp, observeFollowUps } from "./routing-follow-up.ts"

const merged = Date.parse("2026-12-01T00:00:00Z")
const cutoff = merged + FOLLOW_UP_MS
const target = { host: "github.com", slug: "o/r" }
const oid = "a".repeat(40)
const original = { repo: "o/r", pr: 7, merged_at: new Date(merged).toISOString(), merge_sha: oid }
const list = "repos/o/r/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"

test("원 머지 직후부터 14일 경계까지 명시한 수정과 되돌림만 연결한다", () => {
  const candidate = { pr: 8, merged: cutoff, title: "Fix regression from #7", body: "" }
  assert.equal(followsUp(original, target, candidate), true)
  assert.equal(followsUp(original, target, { ...candidate, merged }), false)
  assert.equal(followsUp(original, target, { ...candidate, merged: cutoff + 1 }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: "관련 PR #7" }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: "Fix regression from other/repo#7" }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: "Fix regression from https://github.com/other/repo/pull/7" }), false)
  assert.equal(followsUp(original, target, { ...candidate, title: "Revert #7" }, [`This reverts commit ${oid}.`]), true)
  assert.equal(followsUp({ ...original, repo: "o/other" }, target, candidate), false)
})

test("번호 뒤에 글자가 이어진 16진 id 는 PR 번호로 읽지 않고, 조사가 붙은 번호는 읽는다", () => {
  const says = (title: string, pr = 49) => followsUp({ ...original, pr }, target, { pr: 60, merged: cutoff, title, body: "" })
  for (const title of ["Fix color #49dfc2f9", "Fix color #49DFC2", "Fix #49_x", "Fix regression from o/r#49dfc2f9", "Fix regression from #490"]) assert.equal(says(title), false, title)
  for (const title of ["#49를 되돌림", "#49의 버그 수정", "Fix regression from #49.", "Fix regression from o/r#49", "Fix #49dfc2f9 color from #49"]) assert.equal(says(title), true, title)
})

test("빈 목록을 다 읽고 관찰 기간이 지나야 수정 없음으로 확정한다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  gh.state.rest[list] = []
  withGitHub(gh, () => {
    assert.equal(observeFollowUps("/tmp", [original], cutoff - 1)[0]?.follow_up.state, "observing")
    assert.deepEqual(observeFollowUps("/tmp", [original], cutoff)[0]?.follow_up, {
      state: "complete",
      checked_at: new Date(cutoff).toISOString(),
      prs: [],
    })
  })
})

test("커밋 조회 실패는 빈 결과로 확정하지 않고 다음 조회에서 두 후속 PR을 복구한다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  const at = new Date(cutoff).toISOString()
  gh.state.rest[list] = [
    { number: 9, merged_at: at, updated_at: at, title: "되돌림", body: null },
    { number: 8, merged_at: at, updated_at: at, title: "Fix regression from #7", body: null },
  ]
  withGitHub(gh, () => {
    assert.equal(observeFollowUps("/tmp", [original], cutoff)[0]?.follow_up.state, "unavailable")
    gh.state.rest["repos/o/r/pulls/9/commits?per_page=100"] = [[{ commit: { message: `This reverts commit ${oid}.` } }]]
    assert.deepEqual(observeFollowUps("/tmp", [original], cutoff)[0]?.follow_up.prs, [8, 9])
  })
})

test("페이지 한도에서 원 PR의 관찰 기간까지 닿지 못하면 재수정 없음으로 세지 않는다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  const at = new Date(cutoff).toISOString()
  for (let page = 1; page <= 10; page++) {
    gh.state.rest[list.replace(/page=1$/, `page=${page}`)] = Array.from({ length: 100 }, (_, i) => ({
      number: page * 100 + i,
      merged_at: null,
      updated_at: at,
    }))
  }
  withGitHub(gh, () => {
    assert.equal(observeFollowUps("/tmp", [original], cutoff)[0]?.follow_up.state, "unavailable")
  })
})

test("조회에 실패한 기록은 한 시간이 지나야 다시 조회한다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  gh.state.rest[list] = []
  const failed = (minutes: number) => ({ ...original, follow_up: { state: "unavailable" as const, checked_at: new Date(cutoff - minutes * 60_000).toISOString(), prs: [] } })
  withGitHub(gh, () => {
    assert.deepEqual(observeFollowUps("/tmp", [failed(59)], cutoff), [])
    assert.equal(observeFollowUps("/tmp", [failed(60)], cutoff)[0]?.follow_up.state, "complete")
  })
})

test("원 PR의 머지 커밋은 목록 응답에서 읽어 PR을 따로 조회하지 않는다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  gh.state.rest[list] = [{ number: 7, merged_at: original.merged_at, updated_at: original.merged_at, merge_commit_sha: oid, title: "기능", body: null }]
  withGitHub(gh, () => {
    const [update] = observeFollowUps("/tmp", [{ ...original, merge_sha: undefined }], cutoff)
    assert.equal(update?.merge_sha, oid)
    assert.equal(update?.follow_up.state, "complete")
  })
})

test("상세 조회 한도에 걸려도 읽은 커밋을 남겨 다음 훑기가 이어서 끝내고, 읽은 PR은 다시 조회하지 않는다", () => {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  const at = new Date(cutoff).toISOString()
  const numbers = Array.from({ length: 60 }, (_, i) => 100 + i)
  gh.state.rest[list] = numbers.map((number) => ({ number, merged_at: at, updated_at: at, title: "기능", body: null }))
  const commits = (number: number) => `repos/o/r/pulls/${number}/commits?per_page=100`
  for (const number of numbers) gh.state.rest[commits(number)] = [[{ commit: { message: number === 100 ? `This reverts commit ${oid}.` : "기능을 더한다" } }]]
  const corrections = new Map<number, string[]>()
  withGitHub(gh, () => {
    assert.deepEqual(observeFollowUps("/tmp", [original], cutoff, corrections), [])
    assert.equal(corrections.size, 50)
    for (const number of corrections.keys()) delete gh.state.rest[commits(number)]
    assert.deepEqual(observeFollowUps("/tmp", [original], cutoff, corrections)[0]?.follow_up, { state: "complete", checked_at: at, prs: [100] })
  })
})

// 닫힌 PR 목록의 페이지 한도까지 모두 at 에 갱신된 PR 로 채운다. 그보다 앞에 머지된 PR 에는 닿지 않는다
function fillPages(gh: MemoryGitHub, at: string): void {
  for (let page = 1; page <= 10; page++) {
    gh.state.rest[list.replace(/page=1$/, `page=${page}`)] = Array.from({ length: 100 }, (_, i) => ({ number: page * 100 + i, merged_at: null, updated_at: at }))
  }
}

const listReads = (gh: MemoryGitHub) => gh.calls.filter((call) => call.method === "repos.rest" && JSON.stringify(call.args).includes("state=closed")).length

function repoMemory(): MemoryGitHub {
  const gh = new MemoryGitHub()
  gh.state.repo.url = "https://github.com/o/r"
  return gh
}

test("관찰 기간이 끝났는데 목록이 닿지 않는 기록은 이유를 남기고 다시 조회하지 않는다", () => {
  const gh = repoMemory()
  const now = cutoff + 1
  fillPages(gh, new Date(now).toISOString())
  withGitHub(gh, () => {
    const [update] = observeFollowUps("/tmp", [original], now)
    assert.deepEqual(update?.follow_up, { state: "unavailable", checked_at: new Date(now).toISOString(), prs: [], final_reason: "listing_range" })
    const before = gh.calls.length
    assert.deepEqual(observeFollowUps("/tmp", [{ ...original, follow_up: update!.follow_up }], now + 2 * 3_600_000), [])
    assert.equal(gh.calls.length, before, "끝낸 기록을 다시 조회했다")
  })
})

test("목록이 닿지 않아도 관찰 기간 안이면 끝내지 않는다", () => {
  const gh = repoMemory()
  fillPages(gh, new Date(cutoff - 1000).toISOString())
  withGitHub(gh, () => {
    const [update] = observeFollowUps("/tmp", [original], cutoff - 1000)
    assert.equal(update?.follow_up.state, "unavailable")
    assert.equal(update?.follow_up.final_reason, undefined)
  })
})

const failures = [
  ["API 한도", { kind: "rateLimit" }],
  ["네트워크 끊김", { kind: "offline" }],
  ["권한 거부", { kind: "exit", code: 1, stderr: "HTTP 403: Resource not accessible" }],
] as const

for (const [name, failure] of failures) {
  test(`목록 조회가 실패하면(${name}) 확인 불가로 끝내지 않고 다음에 다시 확인한다`, () => {
    const gh = repoMemory()
    gh.state.rest[list] = []
    gh.failNext("repos.rest", failure)
    withGitHub(gh, () => {
      const [failed] = observeFollowUps("/tmp", [original], cutoff + 1)
      assert.equal(failed?.follow_up.state, "unavailable")
      assert.equal(failed?.follow_up.final_reason, undefined)
      const [again] = observeFollowUps("/tmp", [{ ...original, follow_up: failed!.follow_up }], cutoff + 1 + 3_600_000)
      assert.equal(again?.follow_up.state, "complete")
    })
  })
}

test("앞 확인이 성공한 기록은 그 뒤에 바뀐 PR 까지만 읽고 앞서 찾은 PR 을 남긴다", () => {
  const gh = repoMemory()
  const now = merged + 3 * 86_400_000
  const checked_at = new Date(now - 3_600_000).toISOString()
  // 첫 쪽 끝이 확인 시각보다 오래됐으므로 둘째 쪽은 읽지 않는다
  gh.state.rest[list] = [
    { number: 9, merged_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), title: "Revert #7", body: null },
    ...Array.from({ length: 99 }, (_, i) => ({ number: 100 + i, merged_at: null, updated_at: new Date(merged).toISOString() })),
  ]
  withGitHub(gh, () => {
    const [update] = observeFollowUps("/tmp", [{ ...original, follow_up: { state: "observing", checked_at, prs: [8] } }], now)
    assert.deepEqual(update?.follow_up.prs, [8, 9])
    assert.equal(listReads(gh), 1)
  })
})

test("앞 확인이 실패한 기록은 머지 시각부터 다시 읽어 그 사이의 PR 을 빠뜨리지 않는다", () => {
  const gh = repoMemory()
  const now = merged + 3 * 86_400_000
  const old = new Date(merged + 3_600_000).toISOString()
  gh.state.rest[list] = [{ number: 8, merged_at: old, updated_at: old, title: "Fix regression from #7", body: null }]
  withGitHub(gh, () => {
    const [update] = observeFollowUps("/tmp", [{ ...original, follow_up: { state: "unavailable", checked_at: new Date(now - 3_600_000).toISOString(), prs: [] } }], now)
    assert.deepEqual(update?.follow_up.prs, [8])
  })
})

for (const [name, failure] of failures) {
  test(`앞 확인이 성공한 기록은 목록 조회가 실패해도(${name}) 확인 시각과 찾은 PR 을 지우지 않는다`, () => {
    const gh = repoMemory()
    const now = merged + 3 * 86_400_000
    gh.failNext("repos.rest", failure)
    const follow_up = { state: "observing" as const, checked_at: new Date(now - 3_600_000).toISOString(), prs: [8] }
    withGitHub(gh, () => assert.deepEqual(observeFollowUps("/tmp", [{ ...original, follow_up }], now), []))
  })
}

test("앞 확인이 성공한 기록은 커밋 조회가 한도에 걸리면 그대로 두고, 다른 실패면 조회 불가로 적는다", () => {
  const now = merged + 3 * 86_400_000
  const at = new Date(now).toISOString()
  const follow_up = { state: "observing" as const, checked_at: new Date(now - 3_600_000).toISOString(), prs: [8] }
  const run = (stderr: string) => {
    const gh = repoMemory()
    gh.state.rest[list] = [{ number: 9, merged_at: at, updated_at: at, title: "기능", body: null }]
    gh.onCall("repos.rest", 2, () => gh.failNext("repos.rest", { kind: "exit", code: 1, stderr }))
    return withGitHub(gh, () => observeFollowUps("/tmp", [{ ...original, follow_up }], now))
  }
  assert.deepEqual(run("GraphQL: API rate limit already exceeded"), [])
  assert.equal(run("HTTP 404: Not Found")[0]?.follow_up.state, "unavailable")
})

test("앞 확인이 성공한 기록은 저장소 주소 조회가 실패해도 지우지 않는다", () => {
  const gh = repoMemory()
  const now = merged + 3 * 86_400_000
  gh.failNext("repos.info", { kind: "rateLimit" })
  const follow_up = { state: "observing" as const, checked_at: new Date(now - 3_600_000).toISOString(), prs: [8] }
  withGitHub(gh, () => assert.deepEqual(observeFollowUps("/tmp", [{ ...original, follow_up }], now), []))
})

test("앞 확인이 성공한 기록은 커밋 조회가 시간 초과돼도 지우지 않는다", () => {
  const gh = repoMemory()
  const now = merged + 3 * 86_400_000
  const at = new Date(now).toISOString()
  gh.state.rest[list] = [{ number: 9, merged_at: at, updated_at: at, title: "기능", body: null }]
  gh.onCall("repos.rest", 2, () => gh.failNext("repos.rest", { kind: "timeout" }))
  const follow_up = { state: "observing" as const, checked_at: new Date(now - 3_600_000).toISOString(), prs: [8] }
  withGitHub(gh, () => assert.deepEqual(observeFollowUps("/tmp", [{ ...original, follow_up }], now), []))
})

test("통합 PR 에 원 PR 자신의 커밋이 들어 있어도 재수정으로 세지 않고, 그 커밋을 되돌리거나 고친 것만 센다", () => {
  const candidate = { pr: 9, merged: cutoff, title: "release: 1.2.0", body: "" }
  const own = { ...original, pr_title: "fix: 로그인 오류" }
  assert.equal(followsUp(own, target, candidate, ["fix: 로그인 오류 (#7)\n\n* fix: 토큰 만료 (#7)"]), false)
  assert.equal(followsUp(own, target, candidate, ["Merge pull request #7 from u/fix-login\n\nfix: 로그인 오류"]), false)
  assert.equal(followsUp(own, target, candidate, ['Revert "fix: 로그인 오류 (#7)"']), true)
  assert.equal(followsUp(own, target, candidate, ['Revert "Merge pull request #7 from u/fix-login"']), true)
  assert.equal(followsUp(own, target, candidate, ["fix: 로그인 뒤 빈 화면 (#7)"]), true)
  assert.equal(followsUp(own, target, candidate, ["Merge pull request #70 from u/fix-regression-of\n\nfix regression of #7"]), true)
})
