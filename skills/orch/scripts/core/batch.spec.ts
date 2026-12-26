// 묶을 PR 을 고르고 거절하는 순수 판정을 본다(묶음 머지 스펙 REQ1, REQ3).

import assert from "node:assert/strict"
import { test } from "node:test"
import { APPROVAL_REQUIRED, memberBlocks, MERGE_COMMIT_BLOCKED, pickBatch, protectionBlocks, rulesetBlocks, type BatchPolicy, type MemberFacts } from "./batch.ts"
import type { JudgeOptions } from "./overlap.ts"

const policy: BatchPolicy = { defaultBranch: "main", riskyPaths: [/^src\/auth\//], migrationDirs: { api: ["modules/api/db/migration/"] } }
const fine: MemberFacts = { base: "main", cross: false, paths: ["modules/web/a.ts"], fixing: false, conditions: [], settled: false }
const blocks = (over: Partial<MemberFacts>) => memberBlocks({ ...fine, ...over }, policy)

test("걸린 것이 없는 PR 은 거절하지 않는다", () => {
  assert.deepEqual(blocks({}), [])
  assert.deepEqual(blocks({ paths: [] }), [])
})

for (const [name, over, expected] of [
  ["기본 브랜치가 아닌 곳에 합치는 PR", { base: "release" }, "기준 브랜치가 기본 브랜치(main)가 아니다: release"],
  ["fork 의 PR", { cross: true }, "fork 의 PR 이다"],
  ["위험 경로를 고친 PR", { paths: ["docs/a.md", "src/auth/login.ts"] }, "혼자 검사할 위험 경로를 고쳤다: src/auth/login.ts"],
  ["번호가 붙은 마이그레이션을 고친 PR", { paths: ["modules/api/db/migration/V3__add.sql"] }, "마이그레이션을 고쳤다: modules/api/db/migration/V3__add.sql"],
  ["번호가 없는 마이그레이션을 고친 PR", { paths: ["modules/api/db/migration/R__view.sql"] }, "마이그레이션을 고쳤다: modules/api/db/migration/R__view.sql"],
  ["수정 요청이 끝나지 않은 PR", { fixing: true }, "수정 요청이 끝나지 않았다"],
  ["머지 조건에 걸린 PR", { conditions: ["미해결 리뷰 스레드 2 개"] }, "미해결 리뷰 스레드 2 개"],
  ["CI 를 이미 통과한 최신 PR", { settled: true }, "CI 를 이미 통과했고 기준 브랜치를 합칠 필요도 없어 묶지 않고 바로 머지할 수 있다"],
] as const) {
  test(`${name}은 이유를 알리고 거절한다`, () => assert.deepEqual(blocks(over), [expected]))
}

test("이유가 여럿이면 모두 알리고, 바로 머지하라는 안내는 다른 이유가 없을 때만 낸다", () => {
  assert.deepEqual(blocks({ cross: true, fixing: true, conditions: ["충돌한다"], settled: true }), ["fork 의 PR 이다", "수정 요청이 끝나지 않았다", "충돌한다"])
})

test("걸린 파일이 많으면 셋까지 적고 나머지는 수로 줄인다", () => {
  assert.deepEqual(blocks({ paths: ["a", "b", "c", "d", "e"].map((name) => `src/auth/${name}`) }), ["혼자 검사할 위험 경로를 고쳤다: src/auth/a, src/auth/b, src/auth/c 외 2개"])
})

const pick = (rows: { paths: string[]; blocks?: string[] }[], options: JudgeOptions = {}) =>
  pickBatch(
    rows.map((row, i) => ({ pr: i + 1, paths: row.paths, blocks: row.blocks ?? [] })),
    { unitPrefix: "modules/", ...options },
  )

const files = (...units: string[]) => units.map((unit) => ({ paths: [`modules/${unit}/x.ts`] }))
const states = (picks: ReturnType<typeof pick>) => picks.map((one) => one.state)

test("묶을 수 있는 PR 만 넘기면 앞에서부터 네 개를 고르고 다섯째부터는 다음 묶음으로 넘긴다", () => {
  const picks = pick(files("a", "b", "c", "d", "e", "f"))
  assert.deepEqual(states(picks), ["first", "first", "first", "first", "next", "next"])
  assert.deepEqual(picks[4].reasons, ["한 묶음은 4개까지다. 앞 묶음이 끝난 뒤 검사한다"])
  assert.deepEqual(states(pick(files("a", "b"))), ["first", "first"])
})

test("거절한 PR 은 네 자리에 들지 않고 겹침도 견주지 않는다", () => {
  const picks = pick([{ paths: ["modules/a/x.ts"], blocks: ["fork 의 PR 이다"] }, ...files("a", "b", "c", "d", "e")])
  assert.deepEqual(states(picks), ["reject", "first", "first", "first", "first", "next"])
})

test("앞에서 고른 PR 과 겹치면 뒤 PR 을 거절하고 겹친 PR 을 모두 적는다", () => {
  const picks = pick([...files("a", "b"), { paths: ["modules/a/y.ts", "modules/b/y.ts"] }])
  assert.deepEqual(states(picks), ["first", "first", "reject"])
  assert.match(picks[2].reasons.join("\n"), /^#1 과 겹친다\(.+\)\n#2 과 겹친다\(.+\)$/)
})

test("다음 묶음으로 넘긴 PR 과 겹쳐도 거절한다", () => {
  assert.deepEqual(states(pick(files("a", "b", "c", "d", "e", "e"))), ["first", "first", "first", "first", "next", "reject"])
})

test("겹침은 저장소의 공용 경로와 문서 규칙을 따른다", () => {
  assert.deepEqual(states(pick(files("a", "b", "c"), { sharedPaths: "^modules/b/" })), ["first", "reject", "first"])
  const docs = [{ paths: ["docs/a.md"] }, { paths: ["docs/a.md"] }]
  assert.deepEqual(states(pick(docs, { docsGlobs: ["docs/*"] })), ["first", "first"])
})

test("묶을 수 있는 PR 이 하나뿐이면 묶지 않는다고 알린다", () => {
  const picks = pick([...files("a", "a"), { paths: [], blocks: ["fork 의 PR 이다"] }])
  assert.deepEqual(states(picks), ["alone", "reject", "reject"])
  assert.deepEqual(picks[0].reasons, ["묶을 수 있는 PR 이 하나뿐이라 묶지 않는다"])
})

const pullRequest = (parameters: object) => [{ type: "pull_request", parameters }]

test("저장소 규칙이 사람의 승인을 요구하거나 머지 커밋을 막으면 그 까닭을 낸다", () => {
  assert.deepEqual(rulesetBlocks([]), [])
  assert.deepEqual(rulesetBlocks([{ type: "required_status_checks", parameters: {} }, ...pullRequest({ required_approving_review_count: 0, allowed_merge_methods: ["merge", "squash"] })]), [])
  for (const approval of [{ required_approving_review_count: 1 }, { require_code_owner_review: true }, { require_last_push_approval: true }, { required_reviewers: [{ id: 1 }] }]) {
    assert.deepEqual(rulesetBlocks(pullRequest(approval)), [APPROVAL_REQUIRED], JSON.stringify(approval))
  }
  assert.deepEqual(rulesetBlocks(pullRequest({ allowed_merge_methods: ["squash"] })), [MERGE_COMMIT_BLOCKED])
  assert.deepEqual(rulesetBlocks([{ type: "required_linear_history" }]), [MERGE_COMMIT_BLOCKED])
  for (const unknown of [null, {}, [1], [{}], [{ type: "pull_request" }]]) assert.equal(rulesetBlocks(unknown), null, JSON.stringify(unknown))
})

test("브랜치 보호가 사람의 승인을 요구하거나 머지 커밋을 막으면 그 까닭을 낸다", () => {
  assert.deepEqual(protectionBlocks({ required_status_checks: {} }), [])
  assert.deepEqual(protectionBlocks({ required_pull_request_reviews: { required_approving_review_count: 0 }, required_linear_history: { enabled: false } }), [])
  for (const approval of [{ required_approving_review_count: 2 }, { require_code_owner_reviews: true }, { require_last_push_approval: true }]) {
    assert.deepEqual(protectionBlocks({ required_pull_request_reviews: approval }), [APPROVAL_REQUIRED], JSON.stringify(approval))
  }
  assert.deepEqual(protectionBlocks({ required_linear_history: { enabled: true } }), [MERGE_COMMIT_BLOCKED])
  assert.equal(protectionBlocks("x"), null)
})
