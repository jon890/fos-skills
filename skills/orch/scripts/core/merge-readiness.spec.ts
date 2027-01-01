import assert from "node:assert/strict"
import { test } from "node:test"
import {
  BATCH_PR_ASK,
  blocksMerge,
  blocksReady,
  botQuotaLogins,
  carriedNote,
  ciPassed,
  CONDITIONS,
  judgeReadiness,
  matchBoardItems,
  MERGE_BASE_FIRST,
  onlyNeedsBase,
  prIssueOf,
  reviewCheckName,
  reviewQuotaHit,
  reviewQuotaReset,
  reviewsAny,
} from "./merge-readiness.ts"
import { waitText } from "../../../../extensions/work-board/hooks/register.js"
import { assign, cancel, choice, fail, pass as verified, request, stopped } from "../../tests/fixtures/verification-events.ts"
import type { Facts, FactValues, ReadinessAsk, ReadinessPolicy, ReadinessSnapshot } from "./merge-readiness.ts"
import type { VerificationEvent } from "./verifications.schema.ts"

const HEAD = "a".repeat(40)
const OTHER = "b".repeat(40)
const pass = { name: "Tests", status: "COMPLETED", conclusion: "SUCCESS" }
const policy: ReadinessPolicy = {
  required: ["Tests"],
  allowFail: [],
  allowNoChecks: true,
  review: null,
  integrationRules: [],
  migrationDirs: {},
  privateWords: false,
}
// 모든 조건을 통과하는 값. 테스트마다 하나만 바꾼다
const clean: FactValues = {
  checks: { ok: true, value: [pass], head: HEAD },
  threads: { ok: true, value: "0" },
  mergeable: { ok: true, value: "MERGEABLE" },
  newPlanDirs: { ok: true, value: [] },
  body: { ok: true, value: "", head: HEAD },

  boardItems: { ok: true, value: [] },
  verification: { ok: true, value: [choice(7)] },
  localWork: { ok: true, value: null },
}
const full: ReadinessAsk = { scope: "full" }

function snap(facts: FactValues = {}, pr: Partial<ReadinessSnapshot["pr"]> = {}): ReadinessSnapshot {
  return { pr: { number: 7, head: HEAD, base: "main", branch: "feat/x", draft: false, ...pr }, facts: { ...clean, ...facts } }
}

const texts = (snapshot: ReadinessSnapshot, ask: ReadinessAsk = full, p: ReadinessPolicy = policy) => judgeReadiness(snapshot, p, ask).reasons.map((r) => r.text)

test("모든 값이 통과면 이유가 없고 summary 는 머지 전 검사 로그 꼴이다", () => {
  const judged = judgeReadiness(snap(), policy, full)
  assert.deepEqual(judged.reasons, [])
  assert.deepEqual(judged.need, [])
  assert.equal(judged.summary, "fails=0 threads=0 mergeable=MERGEABLE")
})

test("값이 없으면 범위 안의 조건이 달라는 값을 need 로 돌려준다", () => {
  const judged = judgeReadiness({ pr: snap().pr, facts: {} }, policy, full)
  assert.deepEqual(new Set(judged.need), new Set(["checks", "boardItems", "threads", "mergeable", "body", "newPlanDirs", "verification", "localWork"]))
  const first = judgeReadiness({ pr: snap().pr, facts: {} }, policy, { scope: "light", stopAtFirst: true })
  assert.deepEqual(first.need, ["checks"])
})

test("조건마다 걸린 이유를 지금 머지 전 검사의 문구와 출력 순서로 낸다", () => {
  const failed = { name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }
  const reasons = texts(
    snap({
      checks: { ok: true, value: [failed], head: HEAD },
      threads: { ok: true, value: "2" },
      mergeable: { ok: true, value: "CONFLICTING" },
    }),
  )
  assert.deepEqual(reasons, [
    "실패한 체크 1 개: Lint(FAILURE). 실패 로그는 orch ci log 7 로 본다",
    "체크가 아직 끝나지 않았다(진행 중 0, 나타나지 않은 필수 체크 Tests)",
    "미해결 리뷰 스레드 2 개",
    "base(main) 와 충돌한다(mergeable=CONFLICTING)",
  ])
  assert.deepEqual(texts(snap({ mergeable: { ok: true, value: "" } })), ["mergeable=조회 실패"])
})

test("진행 중인 체크와 나타나지 않은 필수 체크를 함께 알린다", () => {
  const absent = "Lint"
  const pending = { name: "Tests", status: "IN_PROGRESS", conclusion: null }
  const s = snap({ checks: { ok: true, value: [pending], head: HEAD } })
  assert.deepEqual(texts(s, full, { ...policy, required: ["Tests", absent] }), ["체크가 아직 끝나지 않았다(진행 중 1, 나타나지 않은 필수 체크 Lint)"])
})

test("체크 조회 실패는 조회 실패와 진행 중 여부를 알 수 없다는 두 줄을 낸다", () => {
  const s = snap({ checks: { ok: false, error: "체크 조회 실패" } })
  const judged = judgeReadiness(s, policy, full)
  assert.deepEqual(
    judged.reasons.map((r) => [r.kind, r.text]),
    [
      ["lookup", "체크 조회 실패"],
      ["ci", "체크가 아직 끝나지 않았다(진행 중 ?, 나타나지 않은 필수 체크 ?)"],
    ],
  )
  assert.equal(judged.summary, "fails= threads=0 mergeable=MERGEABLE")
})

test("조회 실패는 값 하나에 lookup 하나이고 그 값을 쓰는 가장 앞 조건 자리에 나온다", () => {
  const judged = judgeReadiness(
    snap({
      threads: { ok: false, error: "스레드 조회 실패" },
      body: { ok: false, error: "PR 본문 또는 HEAD 조회 실패" },
      privateWords: { ok: true, value: { findings: null, failed: [] } },
    }),
    { ...policy, privateWords: true },
    full,
  )
  assert.deepEqual(
    judged.reasons.map((r) => [r.kind, r.text]),
    [
      ["lookup", "스레드 조회 실패"],
      ["lookup", "PR 본문 또는 HEAD 조회 실패"],
    ],
  )
  assert.equal(judged.summary, "fails=0 mergeable=MERGEABLE")
})

test("HEAD 가 다른 값이 있으면 다른 이유를 버리고 head 이유 하나만 낸다", () => {
  const s = snap({
    threads: { ok: true, value: "3" },
    mergeable: { ok: true, value: "CONFLICTING" },
    body: { ok: true, value: "", head: OTHER },
  })
  const judged = judgeReadiness(s, policy, full)
  assert.deepEqual(judged.reasons, [{ code: "head", kind: "head", stage: "ready", text: `검사 중 HEAD 가 바뀌었다 checked=${HEAD.slice(0, 8)} now=${OTHER.slice(0, 8)}`, wait: "HEAD 가 바뀌었다" }])
  // 어느 값에서 걸려도 code 와 문구는 하나다. HEAD 를 읽지 못했으면 now 는 ? 다
  for (const name of ["checks", "reviewRollup", "files"] as const) {
    const value = name === "checks" ? [pass] : []
    const other = judgeReadiness(snap({ [name]: { ok: true, value, head: "" } }), policy, full).reasons
    assert.deepEqual(
      other.map((r) => [r.code, r.text]),
      [["head", `검사 중 HEAD 가 바뀌었다 checked=${HEAD.slice(0, 8)} now=?`]],
      name,
    )
  }
})

test("Draft 는 준비됨을 막지 않고 머지만 보류한다", () => {
  const s = snap({}, { draft: true })
  const judged = judgeReadiness(s, policy, full)
  assert.deepEqual(
    judged.reasons.map((r) => [r.code, r.stage, r.text]),
    [["draft", "merge", "draft PR 이다. Ready 로 바꾸기 전에는 머지하지 않는다"]],
  )
  assert.equal(blocksReady(judged), false)
  assert.equal(blocksMerge(judged), true)
})

test("light 범위의 이유는 full 이유 가운데 light 조건의 것과 같다", () => {
  const s = snap(
    {
      threads: { ok: true, value: "1" },
      mergeable: { ok: true, value: "CONFLICTING" },
    },
    { draft: true },
  )
  const fullReasons = judgeReadiness(s, policy, full).reasons
  const lightCodes = new Set(CONDITIONS.filter((c) => c.scope === "light").map((c) => c.kind))
  assert.deepEqual(
    judgeReadiness(s, policy, { scope: "light" }).reasons,
    fullReasons.filter((r) => lightCodes.has(r.kind as never)),
  )
})

test("stopAtFirst 는 실패한 CI 를 미해결 스레드보다 먼저 알린다", () => {
  const failed = { name: "Tests", status: "COMPLETED", conclusion: "FAILURE" }
  const s = snap({ threads: { ok: true, value: "1" }, checks: { ok: true, value: [failed], head: HEAD } })
  assert.match(texts(s, { scope: "light", stopAtFirst: true })[0], /실패한 체크/)
})

test("only 와 skip 은 Draft 와 스레드 조건을 각각 고른다", () => {
  const s = snap({ threads: { ok: true, value: "1" } }, { draft: true })
  assert.match(texts(s, { scope: "full", only: ["draft"] })[0], /^draft PR/)
  assert.deepEqual(texts(s, { scope: "full", skip: ["draft"] }), ["미해결 리뷰 스레드 1 개"])
})

test("리뷰는 리뷰 체크가 success 면 영수증을 달라지 않고, 아니면 영수증을 달라 판단한다", () => {
  const review = { checks: ["Review"], trustedBots: [{ login: "bot", receiptMarker: "<!-- r -->" }] }
  const p = { ...policy, review } as ReadinessPolicy
  const passed = snap({ reviewRollup: { ok: true, value: [{ name: "Review", status: "COMPLETED", conclusion: "SUCCESS" }], head: HEAD } })
  const ok = judgeReadiness(passed, p, full)
  assert.deepEqual(ok.reasons, [])
  assert.equal(ok.basis, "리뷰 체크 Review success")
  const waiting = snap({ reviewRollup: { ok: true, value: [], head: HEAD } })
  assert.deepEqual(judgeReadiness(waiting, p, full).need, ["receipts"])
  const none = { ...waiting, facts: { ...waiting.facts, receipts: { ok: true as const, value: { receipts: [] } } } }
  assert.deepEqual(judgeReadiness(none, p, full).need, ["inheritedReviewQuota"])
  const noQuota = { ...none, facts: { ...none.facts, inheritedReviewQuota: { ok: true as const, value: [] } } }
  assert.deepEqual(texts(noQuota, full, p), [`HEAD ${HEAD.slice(0, 8)} 에 현재 HEAD 를 확인한 봇 영수증이나 리뷰 체크(Review) 성공이 없다`])
  const rejected = { ...waiting, facts: { ...waiting.facts, receipts: { ok: true as const, value: { rejected: "봇 지적" } } } }
  assert.deepEqual(texts(rejected, full, p), ["봇 지적"])
})

test("통합 테스트 기록은 확인이 필요한 커밋이 있을 때만 acceptedCommits 를 달라고 한다", () => {
  const rules = [{ paths: [/^([^/]+)\/src\//], command: "npm run it" }]
  const p = { ...policy, integrationRules: rules } as ReadinessPolicy
  const commit = "c".repeat(40)
  const body = `## 검증\n- 통합 테스트 통과: api | npm run it | ${commit}\n`
  const base = snap({ body: { ok: true, value: body, head: HEAD } })
  assert.deepEqual(judgeReadiness(base, p, full).need, ["integrationFiles"])
  const files = { ...base.facts, integrationFiles: { ok: true as const, value: ["api/src/a.ts"] } }
  assert.deepEqual(judgeReadiness({ ...base, facts: files }, p, full).need, ["acceptedCommits"])
  assert.deepEqual(texts({ ...base, facts: { ...files, acceptedCommits: { ok: true, value: [commit] } } }, full, p), [])
  assert.deepEqual(texts({ ...base, facts: { ...files, acceptedCommits: { ok: true, value: [] } } }, full, p), ["통합 테스트 기록이 head 가 아니다: api"])
})

test("마이그레이션은 더한 파일이 있을 때만 base 를 달라 하고 base 이하 번호를 막는다", () => {
  const p = { ...policy, migrationDirs: { api: ["db/migration"] } }
  const s = snap({ files: { ok: true, value: ["db/migration/V2__a.sql"], head: HEAD } })
  assert.deepEqual(judgeReadiness(s, p, full).need, ["baseMigrations"])
  const reasons = texts({ ...s, facts: { ...s.facts, baseMigrations: { ok: true, value: ["db/migration/V3__b.sql"] } } }, full, p)
  assert.equal(reasons.length, 1)
  assert.match(reasons[0], /^api V2: base 최고 V3 이하\. 기존 예약 인자로/)
  assert.match(reasons[0], /orch queue reserve \.\.\. --again --rename 을 실행해 새 번호를 받고 파일 이름을 바꾼다$/)
  assert.deepEqual(judgeReadiness(snap({ files: { ok: true, value: ["src/a.ts"], head: HEAD } }), p, full).need, [])
})

test("migrationsOutOfOrder 면 base 최고보다 낮은 번호는 통과하고, 최고가 아닌 파일과 같은 번호는 막는다", () => {
  const p = { ...policy, migrationDirs: { api: ["db/migration", "src/java"] }, migrationsOutOfOrder: true }
  const judged = (path: string) =>
    texts(
      snap({
        files: { ok: true, value: [path], head: HEAD },
        baseMigrations: { ok: true, value: ["db/migration/V1__a.sql", "src/java/V3__b.java", "db/migration/V9__c.sql"] },
        vacatedPaths: { ok: true, value: [] },
      }),
      full,
      p,
    )
  assert.deepEqual(judged("db/migration/V2__x.sql"), [])
  assert.match(judged("db/migration/V1.0__x.sql").join(), /^api V1\.0: base 의 V1 과 같은 번호\. 기존 예약 인자로/)
  // SQL 과 watch 폴더의 Java 는 같은 번호 공간이다
  assert.match(judged("db/migration/V3__x.sql").join(), /^api V3: base 의 V3 과 같은 번호/)
  assert.deepEqual(judged("src/java/V4__X.java"), [])
})

test("공개 지식을 받는 저장소에서 공개 경로를 바꾼 PR 만 합친 결과의 검사를 달라 하고, 위반과 검사 불가를 막는다", () => {
  const p = { ...policy, publicKnowledge: true }
  const other = snap({ integrationFiles: { ok: true, value: ["src/a.ts"] } })
  assert.deepEqual(judgeReadiness(other, p, full).need, [])
  const touched = snap({ integrationFiles: { ok: true, value: ["docs/archive/a.md", "docs/knowledge/public/a.md"] } })
  assert.deepEqual(judgeReadiness(touched, p, full).need, ["publicMerge"])
  assert.deepEqual(texts({ ...touched, facts: { ...touched.facts, publicMerge: { ok: true, value: null } } }, full, p), [])
  const blocked = judgeReadiness({ ...touched, facts: { ...touched.facts, publicMerge: { ok: true, value: "공개 지식 검사 위반: docs/knowledge/public/a.md 사내 주소" } } }, p, full).reasons
  assert.deepEqual(
    blocked.map((r) => [r.kind, r.text, r.wait]),
    // wait 가 있어야 상주 루프가 조회 오류(WATCH-ERROR)가 아니라 대기 줄로 낸다
    [["public", "공개 지식 검사 위반: docs/knowledge/public/a.md 사내 주소", "공개 지식 검사 위반: docs/knowledge/public/a.md 사내 주소"]],
  )
  assert.ok(blocksMerge({ reasons: blocked }))
  const lookup = judgeReadiness({ ...touched, facts: { ...touched.facts, publicMerge: { ok: false, error: "공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다" } } }, p, full).reasons
  assert.deepEqual(
    lookup.map((r) => [r.kind, r.text, r.wait]),
    [["lookup", "공개 지식 검사에 필요한 base 나 HEAD 를 받지 못했다", undefined]],
    "조회 실패는 오류로 남긴다",
  )
  assert.deepEqual(judgeReadiness(touched, policy, full).need, [], "받지 않는 저장소에서는 끈다")
})

test("비공개 낱말은 찾은 위치와 읽지 못한 곳을 따로 낸다", () => {
  const p = { ...policy, privateWords: true }
  const reasons = judgeReadiness(snap({ privateWords: { ok: true, value: { findings: "PR 본문 2번째 줄(목록 1번째 줄)", failed: ["리뷰"] } } }), p, full).reasons
  assert.deepEqual(
    reasons.map((r) => r.kind),
    ["private", "lookup"],
  )
  assert.equal(reasons[1].text, "비공개 낱말 검사: 리뷰 조회 실패")
})

test("보드 항목은 pr 칸을 먼저 보고 없으면 열린 항목의 브랜치로 찾는다", () => {
  const items = [
    { id: "done", branch: "feat/x", status: "done" },
    { id: "open", branch: "feat/x", status: "doing" },
    { id: "byPr", pr: "#9", status: "doing" },
  ]
  assert.deepEqual(matchBoardItems(items, "9", "feat/x", null), { by: "pr", ids: ["byPr"] })
  assert.deepEqual(matchBoardItems(items, "7", "feat/x", null), { by: "branch", ids: ["open"] })
  assert.equal(matchBoardItems(items, "7", "other", null), null)
})

// 루프 자동 머지가 묻는 꼴(설계 「루프의 대기 문구」)
const loop: ReadinessAsk = { scope: "light", auto: { attempted: false }, stopAtFirst: true, skip: ["migration"] }
const loopPolicy: ReadinessPolicy = { ...policy, required: [], allowNoChecks: false }
const firstWait = (snapshot: ReadinessSnapshot, ask: ReadinessAsk = loop, p: ReadinessPolicy = loopPolicy) => judgeReadiness(snapshot, p, ask).reasons[0]?.wait ?? null

test("이미 건 HEAD 와 리뷰 설정 없음은 auto 로 물을 때만 걸린다", () => {
  assert.equal(firstWait(snap(), { ...loop, auto: { attempted: true } }), "이미 건 HEAD")
  assert.equal(firstWait(snap()), "자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다")
  assert.deepEqual(texts(snap(), { scope: "light" }, loopPolicy), [])
  const attempted = judgeReadiness(snap(), loopPolicy, { ...loop, auto: { attempted: true } }).reasons[0]
  assert.deepEqual([attempted.kind, attempted.code, attempted.stage], ["attempted", "attempted", "merge"])
})

test("합치기 요청 한도로 보류한 HEAD 는 attempted 조건이 걸고 이미 건 HEAD 보다 먼저 낸다", () => {
  const limited = judgeReadiness(snap(), loopPolicy, { ...loop, auto: { attempted: true, updateLimited: true } }).reasons[0]
  assert.deepEqual([limited.kind, limited.code, limited.stage, limited.wait], ["attempted", "update-limited", "merge", "base 합치기 요청 한도로 보류한 HEAD"])
  assert.equal(firstWait(snap(), { ...loop, auto: { attempted: false, updateLimited: true } }), "base 합치기 요청 한도로 보류한 HEAD")
  assert.equal(firstWait(snap(), { ...loop, auto: { attempted: true, updateLimited: false } }), "이미 건 HEAD")
  assert.deepEqual(texts(snap(), { scope: "light" }, loopPolicy), [])
})

test("리뷰 설정 없음은 리뷰 설정이 있으면 걸리지 않고, 없으면 스레드와 PR 조회 앞에서 걸린다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const rollup = [{ name: "Review", status: "COMPLETED", conclusion: "SUCCESS" }]
  assert.equal(firstWait(snap({ reviewRollup: { ok: true, value: rollup } }), loop, { ...loopPolicy, review }), null)
  // 설정 DECISION11: 값을 읽기 전에 걸려 스레드와 PR 조회를 달라고 하지 않는다
  const bare: ReadinessSnapshot = {
    pr: snap().pr,
    facts: { checks: snap().facts.checks, boardItems: { ok: true, value: [] }, verification: clean.verification, localWork: { ok: true, value: null } },
  }
  const judged = judgeReadiness(bare, loopPolicy, loop)
  assert.deepEqual([judged.reasons[0]?.code, judged.need], ["review-config", []])
})

test("체크가 하나도 없으면 allowNoChecks 가 거짓일 때만 ci-none 이다", () => {
  const none = snap({ checks: { ok: true, value: [], head: HEAD } })
  const judged = judgeReadiness(none, loopPolicy, loop).reasons[0]
  assert.deepEqual([judged.code, judged.text, judged.wait], ["ci-none", "PR 에 CI 체크가 하나도 없다", "CI pending"])
  assert.equal(firstWait(none, loop, { ...loopPolicy, allowNoChecks: true }), "자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다")
  assert.deepEqual(texts(none, full, { ...policy, required: [] }), [])
  assert.equal(blocksReady(judgeReadiness(none, loopPolicy, full)), true)
  assert.match(texts(none, full, policy)[0], /나타나지 않은 필수 체크 Tests/)
})

test("stopAtFirst 로 물으면 첫 이유가 루프의 지금 판단 순서를 따른다", () => {
  const failed = [{ name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }]
  const board = [{ id: "x", branch: "feat/x", status: "doing", next: ["머지 보류: 보드 이유"] }]
  const all = snap(
    {
      checks: { ok: true, value: failed, head: HEAD },

      boardItems: { ok: true, value: board },
      threads: { ok: true, value: "3" },
    },
    { draft: true },
  )
  assert.equal(firstWait(all), "draft")
  assert.equal(firstWait(snap({ ...all.facts }, { draft: false })), "CI failed")
  const ok = { checks: clean.checks }
  assert.equal(firstWait(snap({ ...all.facts, ...ok }), { ...loop, auto: { attempted: true } }), "이미 건 HEAD")
  const cleared = { ...all.facts, ...ok }
  assert.equal(firstWait(snap({ ...cleared, verification: { ok: true, value: null } }), { ...loop, auto: { attempted: true } }), "독립 검증이 필요한지 아직 고르지 않았다")
  assert.equal(firstWait(snap(cleared)), "자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다")
  const reviewed = { ...loopPolicy, review: { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"] }
  assert.equal(firstWait(snap(cleared), loop, reviewed), "미해결 스레드 3")
  // 체크 조회 실패는 값의 wait 가 첫 이유다
  assert.equal(firstWait(snap({ checks: { ok: false, error: "CI 없음", wait: "CI 없음" } })), "CI 없음")
})

// 조건 표의 wait 문구는 work-board 창(waitText)이 옮겨 보인다. 문구를 바꾸면 이 테스트가 먼저 실패한다
test("조건 표의 대기 문구는 고정 목록과 같고 work-board 의 WAIT_TEXTS 로 옮겨진다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const failed = [{ name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }]
  const pending = [{ name: "Lint", status: "IN_PROGRESS", conclusion: null }]
  const waits = (rows: [ReadinessSnapshot, ReadinessAsk?, ReadinessPolicy?][]) => rows.map(([s, a, p]) => firstWait(s, a, p))
  const translated = waits([
    [snap({}, { draft: true })],
    [snap({ checks: { ok: true, value: failed, head: HEAD } })],
    [snap({ checks: { ok: true, value: pending, head: HEAD } })],
    [snap({ checks: { ok: true, value: [], head: HEAD } })],
    [snap(), { ...loop, auto: { attempted: true } }],
    [snap({ threads: { ok: true, value: "2" } }), loop, { ...loopPolicy, review }],
    [snap()],
    [snap({ reviewRollup: { ok: true, value: [] }, inheritedReviewQuota: { ok: true, value: [] } }), loop, { ...loopPolicy, review }],
  ])
  assert.deepEqual(translated, [
    "draft",
    "CI failed",
    "CI pending",
    "CI pending",
    "이미 건 HEAD",
    "미해결 스레드 2",
    "자동 머지는 queue.auto_review 의 trusted_bots 나 review_checks 가 필요하다",
    `HEAD ${HEAD.slice(0, 8)} 에 리뷰 체크(Review) 성공이 없다`,
  ])
  for (const wait of translated) assert.notEqual(waitText(wait), wait, wait ?? "")
  // 체크 조회 실패의 wait 는 루프가 값에 붙여 넘긴다(설계 「조건 표」)
  for (const wait of ["CI 없음", "CI 규칙을 읽지 못했다"]) assert.notEqual(waitText(wait), wait)
  // 정규식이 없어 창에 그대로 보이는 문구
  const shown = waits([
    [snap({ threads: { ok: true, value: "0", head: OTHER } })],
    [snap({ verification: { ok: true, value: null } })],
    [snap({ reviewRollup: { ok: true, value: [] }, inheritedReviewQuota: { ok: true, value: [] } }), { ...loop, auto: { attempted: false, unread: [HEAD] } }, { ...loopPolicy, review }],
  ])
  assert.deepEqual(shown, ["HEAD 가 바뀌었다", "독립 검증이 필요한지 아직 고르지 않았다", `큐가 읽지 않은 커밋으로 보류했다. HEAD ${HEAD.slice(0, 8)} 의 리뷰나 사람이 다시 걸기를 기다린다`])
  for (const wait of shown) assert.equal(waitText(wait), wait)
})

// 기능 이슈 참조(docs/features/orch/issue-tracking/design.md 의 "PR 본문의 이슈 참조")
const ISSUE_URL = "https://github.com/jon890/fos-skills/issues/7"
const issueBoard = { ok: true as const, value: [{ id: "feat-a", status: "doing", pr: "7", issue: ISSUE_URL }] }

const link = (extra: Partial<{ linkedAt: string | null; prCreatedAt: string }> = {}) => ({
  ok: true as const,
  value: { issue: ISSUE_URL, linkedAt: "2026-12-07T00:00:00Z", prCreatedAt: "2026-12-07T01:00:00Z", ...extra },
})

const issueTexts = (body: string, extra: Parameters<typeof link>[0] = {}) => texts(snap({ boardItems: issueBoard, body: { ok: true, value: body, head: HEAD }, issueLink: link(extra) }))

test("이슈를 연결한 항목의 PR 본문에 닫는 낱말이 있으면 준비됨을 막는다", () => {
  const judged = judgeReadiness(snap({ boardItems: issueBoard, body: { ok: true, value: `Closes #7\n이슈: ${ISSUE_URL}`, head: HEAD }, issueLink: link() }), policy, full)
  assert.equal(judged.reasons.length, 1)
  assert.equal(judged.reasons[0].code, "issue-ref")
  assert.equal(judged.reasons[0].stage, "ready")
  assert.match(judged.reasons[0].text, /닫는 낱말/)
  assert.equal(blocksReady(judged), true)
})

test("이슈를 연결한 항목의 PR 본문에 이슈 링크가 없거나 다른 번호만 있으면 막는다", () => {
  assert.match(issueTexts("본문").join("\n"), /이슈 링크가 없다/)
  assert.match(issueTexts("관련: #8").join("\n"), /이슈 링크가 없다/)
})

test("이슈 링크가 바른 PR 본문은 통과한다", () => {
  assert.deepEqual(issueTexts(`이슈: ${ISSUE_URL}\n`), [])
  assert.deepEqual(issueTexts("관련 #7"), [])
})

test("이슈보다 먼저 연 PR 은 링크가 없어도 되지만 닫는 낱말은 막는다", () => {
  assert.deepEqual(issueTexts("스펙 PR", { prCreatedAt: "2026-12-06T00:00:00Z" }), [])
  assert.equal(issueTexts("fixes #7", { prCreatedAt: "2026-12-06T00:00:00Z" }).length, 1)
})

test("이슈가 없는 항목의 PR 은 본문과 이슈 연결 값을 달라고 하지 않는다", () => {
  const bare: ReadinessSnapshot = { pr: snap().pr, facts: { ...clean, body: undefined, boardItems: { ok: true, value: [{ id: "feat-a", status: "doing", pr: "7" }] } } }
  const judged = judgeReadiness(bare, policy, { scope: "light" })
  assert.ok(!judged.need.includes("issueLink"))
  assert.ok(!judged.need.includes("body"))
  const withIssue: ReadinessSnapshot = { pr: snap().pr, facts: { ...clean, body: undefined, boardItems: issueBoard } }
  assert.ok(judgeReadiness(withIssue, policy, { scope: "light" }).need.includes("issueLink"))
})

test("이슈 기록이나 PR 생성 시각을 읽지 못하면 조회 실패로 막는다", () => {
  const judged = judgeReadiness(
    snap({ boardItems: issueBoard, body: { ok: true, value: `이슈: ${ISSUE_URL}`, head: HEAD }, issueLink: { ok: false, error: "PR 을 만든 시각을 읽지 못했다" } }),
    policy,
    full,
  )
  assert.deepEqual(
    judged.reasons.map((r) => [r.kind, r.text]),
    [["lookup", "PR 을 만든 시각을 읽지 못했다"]],
  )
})

test("여러 저장소가 보드를 함께 써 PR 번호가 겹치면 PR 저장소의 이슈만 요구한다", () => {
  const shared = {
    ok: true as const,
    value: [
      { id: "other-a", status: "doing", pr: "7", issue: "https://github.com/other/repo/issues/1" },
      { id: "feat-a", status: "doing", pr: "7", issue: ISSUE_URL },
    ],
  }
  const pr = { repository: "github.com/jon890/fos-skills" }
  assert.deepEqual(texts(snap({ boardItems: shared, body: { ok: true, value: `이슈: ${ISSUE_URL}`, head: HEAD }, issueLink: link() }, pr)), [])
  const onlyOther = { ok: true as const, value: [shared.value[0]] }
  const judged = judgeReadiness(snap({ boardItems: onlyOther, body: undefined }, pr), policy, { scope: "light" })
  assert.ok(!judged.need.includes("issueLink"), "다른 저장소의 이슈는 요구하지 않는다")
})

test("다른 저장소 항목이 같은 PR 번호를 가져도 브랜치로 이 저장소 항목의 이슈를 찾는다", () => {
  const shared = {
    ok: true as const,
    value: [
      { id: "other-a", status: "doing", pr: "7", issue: "https://github.com/other/repo/issues/1" },
      { id: "feat-a", status: "doing", branch: "feat/x", issue: ISSUE_URL },
    ],
  }
  const judged = judgeReadiness(snap({ boardItems: shared, body: undefined }, { repository: "github.com/jon890/fos-skills" }), policy, { scope: "light" })
  assert.ok(judged.need.includes("issueLink"))
})

test("한도 문구가 있는 리뷰 체크 실패는 ci 와 리뷰 조건을 통과하고 대신한다는 줄을 한 번 낸다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const failed = { name: "Review", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" }
  const rows = [pass, failed]
  const base = { checks: { ok: true, value: rows, head: HEAD }, reviewRollup: { ok: true, value: rows, head: HEAD } } as const
  // 실패한 리뷰 체크가 있으면 한도인지 볼 값을 달라고 한다
  assert.ok(judgeReadiness(snap(base), { ...policy, review }, full).need.includes("reviewQuota"))
  const quota = judgeReadiness(snap({ ...base, reviewQuota: { ok: true, value: ["Review"] } }), { ...policy, review }, full)
  assert.deepEqual(quota.reasons, [])
  assert.deepEqual(quota.notes, ["자동 리뷰 한도, 코디네이터 리뷰로 대신: Review"])
  // 한도가 아니거나 판정 값을 읽지 못하면 실패 그대로다
  for (const reviewQuota of [
    { ok: true, value: [] },
    { ok: false, error: "읽지 못했다" },
  ] as const) {
    const judged = judgeReadiness(snap({ ...base, reviewQuota }), { ...policy, review }, full)
    assert.deepEqual(
      judged.reasons.map((r) => r.code),
      ["ci-failed", "review-missing"],
    )
    assert.deepEqual(judged.notes, [])
  }
})

test("Claude 한도와 준비 성공이 함께 있으면 현재 커밋 검토, 확인 댓글, 필수 검사를 각각 확인한다", () => {
  const prepare = { ...pass, name: "claude-review-prepare" }
  const failed = { ...pass, name: "claude-review", conclusion: "FAILURE" }
  const rows = [pass, prepare, failed]
  const review = { checks: [prepare.name, failed.name] }
  const facts: FactValues = {
    checks: { ok: true, value: rows, head: HEAD },
    reviewRollup: { ok: true, value: rows, head: HEAD },
    reviewQuota: { ok: true, value: [failed.name] },
    quotaCodexReview: { ok: true, value: true, head: HEAD },
    reviewQuotaConfirmed: { ok: true, value: true, head: HEAD },
  }
  const judge = (change: FactValues, required = policy.required) => judgeReadiness(snap({ ...facts, ...change }), { ...policy, review, required }, { ...full, requireQuotaConfirmation: true })
  assert.deepEqual(judge({}).reasons, [])
  assert.equal(judge({ quotaCodexReview: { ok: true, value: false } }).reasons[0].code, "review-blocked")
  assert.equal(judge({ reviewQuotaConfirmed: { ok: true, value: false } }).reasons[0].code, "review-quota-unconfirmed")
  assert.equal(judge({}, [failed.name]).reasons[0].code, "ci-failed")
  assert.equal(judgeReadiness(snap(facts), { ...loopPolicy, review }, { ...loop, stopAtFirst: false }).reasons[0].code, "review-quota")
})

test("사람 지시 없이 머지를 거는 루프는 한도로 실패한 리뷰 체크로 머지하지 않는다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const rows = [{ name: "Review", status: "COMPLETED", conclusion: "FAILURE" }]
  const s = snap({ checks: { ok: true, value: rows, head: HEAD }, reviewRollup: { ok: true, value: rows }, reviewQuota: { ok: true, value: ["Review"] } })
  const judged = judgeReadiness(s, { ...loopPolicy, review }, { ...loop, stopAtFirst: false })
  assert.deepEqual(
    judged.reasons.map((r) => [r.code, r.text]),
    [["review-quota", "리뷰 체크(Review)가 리뷰 계정의 사용 한도로 실패했다. 코디네이터가 diff 를 읽고 머지한다"]],
  )
})

test("설정에 없는 체크는 한도 판정 값을 달라고 하지 않는다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const rows = [pass, { name: "Review", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }]
  const judged = judgeReadiness(snap({ checks: { ok: true, value: rows, head: HEAD }, reviewRollup: { ok: true, value: rows } }), { ...policy, review }, full)
  assert.ok(!judged.need.includes("reviewQuota"))
  assert.deepEqual(
    judged.reasons.map((r) => r.code),
    ["ci-failed"],
  )
})

test("리뷰 체크 설정이 없으면 이름에 review 가 든 실패 체크의 한도를 보고 대신한다는 줄을 낸다", () => {
  const failed = { name: "claude-review", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" }
  const lint = { name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }
  const rows = [pass, failed, lint]
  const base = { checks: { ok: true, value: rows, head: HEAD } } as const
  const asked = judgeReadiness(snap(base), { ...policy, review: null }, full)
  assert.ok(asked.need.includes("reviewQuota"))
  const quota = judgeReadiness(snap({ ...base, reviewQuota: { ok: true, value: ["claude-review"] } }), { ...policy, review: null }, full)
  // 한도인 리뷰 체크는 막지 않고, 이름에 review 가 없는 실패는 그대로 막는다
  assert.deepEqual(
    quota.reasons.map((r) => r.code),
    ["ci-failed"],
  )
  assert.match(quota.reasons[0].text, /Lint/)
  assert.doesNotMatch(quota.reasons[0].text, /claude-review/)
  assert.deepEqual(quota.notes, ["자동 리뷰 한도, 코디네이터 리뷰로 대신: claude-review"])
})

test("리뷰 체크 설정이 없고 이름에 review 가 든 실패도 없으면 한도 판정 값을 달라고 하지 않는다", () => {
  const rows = [pass, { name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }]
  const judged = judgeReadiness(snap({ checks: { ok: true, value: rows, head: HEAD } }), { ...policy, review: null }, full)
  assert.ok(!judged.need.includes("reviewQuota"))
})

test("한도 문구는 대소문자를 가리지 않고 찾는다", () => {
  assert.ok(reviewQuotaHit("Claude AI usage limit reached|1765400000"))
  assert.ok(reviewQuotaHit("WEEKLY LIMIT REACHED ∙ resets Mon"))
  assert.ok(!reviewQuotaHit("Error: review found blocking issues"))
})

test("한도 이름이 끼어 있는 실제 로그 문구와 굽은 따옴표도 한도로 본다", () => {
  assert.ok(reviewQuotaHit("You've hit your weekly limit · resets 6am"))
  assert.ok(reviewQuotaHit("You\u2019ve hit your 5-hour limit"))
  assert.ok(reviewQuotaHit("you've hit your limit"))
  assert.ok(!reviewQuotaHit("You have hit the target"))
})

test("리뷰 봇 댓글의 'reached your ... usage limits' 문구도 한도로 본다", () => {
  assert.ok(reviewQuotaHit("You have reached your Codex usage limits for code reviews. You can see your limits in the Codex usage dashboard."))
  assert.ok(reviewQuotaHit("you have reached your usage limit"))
  assert.ok(!reviewQuotaHit("We reached your target"))
})

test("믿는 봇이 지금 HEAD 뒤에 남긴 마지막 글이 한도 댓글일 때만 그 봇을 한도로 본다", () => {
  const bot = { __typename: "Bot", login: "Codex-Bot" }
  const bots = [{ login: "codex-bot", receiptMarker: "<!-- r -->", requestComment: "@codex review" }]
  const quota = { id: "q", author: bot, body: "You have reached your Codex usage limits for code reviews", createdAt: "2026-12-18T09:38:00Z" }
  const timeline = [
    { __typename: "PullRequestCommit", commit: { oid: HEAD } },
    { __typename: "IssueComment", id: "q" },
  ]
  const old = { author: bot, body: "<!-- r --> ok", submittedAt: "2026-12-18T09:00:00Z" }
  // 작성자 login 의 대소문자는 가리지 않는다(fromBot 과 같다)
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [old], timelineItems: timeline }, bots, HEAD), ["codex-bot"])
  // 한도 뒤에 봇이 다시 리뷰했으면 마지막 글이 한도가 아니다
  const later = { ...old, submittedAt: "2026-12-18T10:00:00Z" }
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [later], timelineItems: timeline }, bots, HEAD), [])
  // 한도 뒤에 다시 리뷰를 요청했으면 그 결과를 기다린다
  const request = { id: "r", author: { __typename: "User", login: "me" }, body: "@codex review", createdAt: "2026-12-18T09:50:00Z" }
  assert.deepEqual(botQuotaLogins({ comments: [quota, request], reviews: [], timelineItems: timeline }, bots, HEAD), [])
  // 한도 뒤에 그 봇을 리뷰어로 다시 지정했으면 요청 댓글처럼 그 결과를 기다린다
  const assigned = [...timeline, { __typename: "ReviewRequestedEvent", requestedReviewer: { __typename: "Bot", login: "Codex-Bot" } }]
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [], timelineItems: assigned }, bots, HEAD), [])
  // 지정했다가 해제했으면 요청이 남지 않아 한도 그대로다
  const removed = [...assigned, { __typename: "ReviewRequestRemovedEvent", requestedReviewer: { __typename: "Bot", login: "codex-bot" } }]
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [], timelineItems: removed }, bots, HEAD), ["codex-bot"])
  // 한도 댓글보다 앞선 지정은 그 한도의 재요청이 아니다
  const before = [
    { __typename: "PullRequestCommit", commit: { oid: HEAD } },
    { __typename: "ReviewRequestedEvent", requestedReviewer: { __typename: "Bot", login: "codex-bot" } },
    ...timeline.slice(1),
  ]
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [], timelineItems: before }, bots, HEAD), ["codex-bot"])
  // 다른 봇이나 사람을 지정한 것은 이 봇의 재요청이 아니다
  const others = [
    ...timeline,
    { __typename: "ReviewRequestedEvent", requestedReviewer: { __typename: "Bot", login: "other-bot" } },
    { __typename: "ReviewRequestedEvent", requestedReviewer: { __typename: "User" } },
  ]
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [], timelineItems: others }, bots, HEAD), ["codex-bot"])
  // 한도 댓글이 지금 HEAD 보다 앞이면(그 뒤 새 커밋을 push 했으면) 보지 않는다
  const pushed = [
    { __typename: "IssueComment", id: "q" },
    { __typename: "PullRequestCommit", commit: { oid: HEAD } },
  ]
  assert.deepEqual(botQuotaLogins({ comments: [quota], reviews: [], timelineItems: pushed }, bots, HEAD), [])
  // 영수증 표지가 있는 글이 한도 문구를 인용해도 한도로 보지 않는다
  const quoted = { ...quota, body: "<!-- r -->\nreached your usage limits 문구를 인식하도록 고쳤다" }
  assert.deepEqual(botQuotaLogins({ comments: [quoted], reviews: [], timelineItems: timeline }, bots, HEAD), [])
  // 사람 계정의 글은 보지 않는다
  const human = { ...quota, author: { __typename: "User", login: "codex-bot" } }
  assert.deepEqual(botQuotaLogins({ comments: [human], reviews: [], timelineItems: timeline }, bots, HEAD), [])
})

test("믿는 봇이 한도 문구를 남겼으면 영수증 대신 코디네이터 확인 댓글을 기다리고, 확인되면 통과한다", () => {
  const review = { checks: [], trustedBots: [{ login: "codex-bot", receiptMarker: "<!-- r -->" }] }
  const p = { ...policy, review } as ReadinessPolicy
  const base = { reviewRollup: { ok: true as const, value: [], head: HEAD }, receipts: { ok: true as const, value: { rejected: "현재 HEAD 를 확인한 봇 영수증이 없다", quota: ["codex-bot"] } } }
  const ask = { ...full, requireQuotaConfirmation: true }
  assert.deepEqual(judgeReadiness(snap(base), p, ask).need, ["reviewQuotaConfirmed"])
  const waiting = judgeReadiness(snap({ ...base, reviewQuotaConfirmed: { ok: true, value: false } }), p, ask)
  assert.deepEqual(
    waiting.reasons.map((r) => r.code),
    ["review-quota-unconfirmed"],
  )
  const confirmed = judgeReadiness(snap({ ...base, reviewQuotaConfirmed: { ok: true, value: true } }), p, ask)
  assert.deepEqual(confirmed.reasons, [])
  assert.deepEqual(confirmed.notes, ["자동 리뷰 한도, 코디네이터 리뷰로 대신: 봇 codex-bot"])
})

test("루프의 자동 머지는 봇 한도를 리뷰 체크 실패와 다른 문구로 막는다", () => {
  const review = { checks: [], trustedBots: [{ login: "codex-bot", receiptMarker: "<!-- r -->" }] }
  const s = snap({ reviewRollup: { ok: true, value: [], head: HEAD }, receipts: { ok: true, value: { rejected: "영수증 없음", quota: ["codex-bot"] } } })
  const judged = judgeReadiness(s, { ...loopPolicy, review } as ReadinessPolicy, { ...loop, stopAtFirst: false })
  assert.deepEqual(
    judged.reasons.map((r) => [r.code, r.text]),
    [["review-quota", "리뷰 봇(codex-bot)이 사용 한도로 리뷰하지 못했다. 코디네이터가 diff 를 읽고 머지한다"]],
  )
})

test("지금 HEAD 영수증이 있으면 봇 한도가 있어도 확인 댓글을 읽지 않고 통과한다", () => {
  const review = { checks: [], trustedBots: [{ login: "codex-bot", receiptMarker: "<!-- r -->" }] }
  const s = snap({ reviewRollup: { ok: true, value: [], head: HEAD }, receipts: { ok: true, value: { receipts: [{ bot: "codex-bot", commit: HEAD }], quota: ["codex-bot"] } } } as never)
  const judged = judgeReadiness(s, { ...policy, review } as ReadinessPolicy, { ...full, requireQuotaConfirmation: true })
  assert.ok(!judged.need.includes("reviewQuotaConfirmed"))
})

test("초기화 시각은 한도 문구가 든 줄에서만 읽는다", () => {
  assert.equal(reviewQuotaReset("git reset --hard\nYou've hit your weekly limit · resets 6am\n"), "6am")
  assert.equal(reviewQuotaReset("Claude AI usage limit reached | resets at 3pm (Asia/Seoul)"), "3pm (Asia/Seoul)")
  assert.equal(reviewQuotaReset("usage limit reached"), null)
  assert.equal(reviewQuotaReset("resets 6am"), null)
})

// 독립 검증(docs/features/merge/verify-before-merge/design.md 의 "머지 경로와 판정 자리"). 사건에서 상태를 계산하는 규칙은 verification.spec.ts 가 본다
const PASSED = [request(7), assign(7), verified(7, HEAD)]

const verificationReasons = (facts: FactValues, ask: ReadinessAsk = full) =>
  judgeReadiness(snap(facts), policy, ask).reasons.map(({ kind, stage, code, text, wait }) => ({ kind, stage, code, text, wait }))

test("통과하지 않은 검증 상태마다 준비됨은 막지 않고 머지만 막으며, 창에 보일 대기 문구를 낸다", () => {
  const rows = [
    [[request(7)], "verification-waiting", "독립 검증을 기다린다. 맡은 담당자가 아직 없다"],
    [[request(7), assign(7)], "verification-running", "독립 검증이 진행 중이다"],
    [[request(7), assign(7), fail(7, HEAD)], "verification-failed", "독립 검증을 통과하지 못했다. 고친 뒤 다시 검증해야 한다"],
    [[request(7), assign(7), stopped(7)], "verification-stopped", "독립 검증이 결과 없이 끝났다. 다시 검증해야 한다"],
    [[request(null)], "verification-unlinked", "독립 검증 기록이 아직 PR 에 연결되지 않았다"],
  ] as const
  for (const [events, code, text] of rows) {
    const snapshot = snap({ verification: { ok: true, value: [...events] } })
    assert.deepEqual(verificationReasons(snapshot.facts), [{ kind: "verification", stage: "merge", code, text, wait: text }])
    const judged = judgeReadiness(snapshot, policy, full)
    assert.deepEqual([blocksReady(judged), blocksMerge(judged)], [false, true])
    // work-board 창에는 이 문구가 그대로 보인다
    assert.equal(waitText(text), text)
  }
})

test("검증을 취소했거나 다른 PR 의 검증만 있으면 막지 않고 커밋 판정도 달라고 하지 않는다", () => {
  for (const events of [[request(7), cancel(7)], [request(3)]]) {
    const judged = judgeReadiness(snap({ verification: { ok: true, value: events } }), policy, full)
    assert.deepEqual([judged.reasons, judged.need], [[], []])
  }
})

test("통과한 검증만 커밋 판정을 달라고 하고, 유효하지 않으면 다시 검증하라고 막는다", () => {
  const passed = { verification: { ok: true as const, value: PASSED } }
  assert.deepEqual(judgeReadiness(snap(passed), policy, full).need, ["verificationCommit"])
  assert.deepEqual(verificationReasons({ ...passed, verificationCommit: { ok: true, value: null } }), [])
  const [stale] = verificationReasons({ ...passed, verificationCommit: { ok: true, value: "검증한 커밋이 지금 PR 이력에 없다" } })
  assert.deepEqual([stale.code, stale.text], ["verification-stale", "다시 독립 검증해야 한다. 검증한 커밋이 지금 PR 이력에 없다"])
})

// 앞 통과를 이어 쓰는 설정(스펙 DECISION23). 충돌, 줄 비교, 경로는 lib/verification/commit.spec.ts 가 본다
const CARRY: ReadinessPolicy = { ...policy, required: [], carryOver: { paths: [], labels: ["security"] } }

const carriedWith = (over: FactValues = {}, needsBase = false): ReadinessSnapshot =>
  snap({ verification: { ok: true, value: PASSED }, verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts"], needsBase } }, labels: { ok: true, value: [], head: HEAD }, ...over })

const codes = (snapshot: ReadinessSnapshot, ask: ReadinessAsk = full, p: ReadinessPolicy = CARRY) => judgeReadiness(snapshot, p, ask).reasons.map((r) => r.code)
const WHY = "기준 브랜치 main 가 PR 이 고친 파일을 바꿨지만 PR 이 더하고 뺀 줄은 검증한 때와 같다(src/a.ts)"

test("이어 쓰는 조건을 모두 만족하면 막지 않고 이어 쓴 이유를 알림으로 낸다", () => {
  const judged = judgeReadiness(carriedWith(), CARRY, full)
  assert.deepEqual([judged.reasons, judged.need, judged.notes], [[], [], [`독립 검증 이어 씀: ${WHY}`]])
  assert.equal(carriedNote(judged.notes[0]), WHY)
  assert.equal(carriedNote("다른 알림"), null)
})

test("이어 쓸 때만 체크를 더 읽고, 라벨은 설정에 적은 저장소에서만 읽는다", () => {
  const only: ReadinessAsk = { scope: "full", only: ["verification"] }
  const { verification, verificationCommit } = carriedWith().facts
  const needs = (facts: FactValues, p: ReadinessPolicy) => judgeReadiness({ ...snap(), facts }, p, only).need
  assert.deepEqual(needs({ verification, verificationCommit }, CARRY), ["labels", "checks"])
  assert.deepEqual(needs({ verification, verificationCommit }, { ...CARRY, carryOver: { paths: [], labels: [] } }), ["checks"])
  assert.deepEqual(needs({ verification, verificationCommit: { ok: true, value: null } }, CARRY), [])
})

test("조건 3: 기준 브랜치를 합치기 전이면 CI 가 통과했어도 막고, 합쳐서 다시 묻는 자리에서만 알림으로 낸다", () => {
  const before = carriedWith({}, true)
  const [held] = judgeReadiness(before, CARRY, full).reasons
  assert.deepEqual([held.kind, held.stage, held.code], ["verification", "merge", "verification-update"])
  assert.equal(held.text, `${WHY}. 기준 브랜치를 합친 커밋의 CI 가 통과하면 앞 독립 검증을 이어 쓴다`)
  assert.match(held.next ?? "", /orch queue merge 7/)
  for (const ask of [
    { scope: "full", mergesBase: true },
    { scope: "light", auto: { attempted: false }, only: ["verification"] },
  ] as ReadinessAsk[]) {
    const judged = judgeReadiness(before, CARRY, ask)
    assert.deepEqual([judged.reasons, judged.notes.map(carriedNote)], [[], [null]])
  }
})

test("다시 검증할 라벨이 있어도 정한 봇만 바꾼 겹침이면 이어 쓰고, 아니면 봇 예외에 맞지 않는 이유와 함께 막는다", () => {
  const labels: FactValues["labels"] = { ok: true, value: ["Security"], head: HEAD }
  const commit = (over: object): FactValues => ({ labels, verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts"], needsBase: false, ...over } } })
  const passed = judgeReadiness(carriedWith(commit({ botOnly: true })), CARRY, full)
  assert.deepEqual(passed.reasons, [])
  assert.match(passed.notes[0], /정한 봇만 바꿨다/)
  const [held] = judgeReadiness(carriedWith(commit({ botRefused: "PR #9 에 커밋이 여럿이다" })), CARRY, full).reasons
  assert.equal(held.code, "verification-stale")
  assert.match(held.text, /봇만 바꾼 겹침이 아니고\(PR #9 에 커밋이 여럿이다\) 다시 검증하도록 정한 라벨이 있어/)
  assert.deepEqual(codes(carriedWith(commit({}))), ["verification-stale"])
  // 라벨을 읽지 못했거나 CI 를 통과하지 못했으면 봇 예외에 맞아도 막는다
  assert.deepEqual(codes(carriedWith({ ...commit({ botOnly: true }), labels: { ok: false, error: "실패" } })), ["verification-lookup"])
  assert.deepEqual(codes(carriedWith({ ...commit({ botOnly: true }), checks: { ok: true, value: [], head: HEAD } }), full, { ...CARRY, allowNoChecks: true }), ["verification-stale"])
})

test("버전 번호만 바뀐 겹침은 다시 검증할 라벨이 있어도 이어 쓰고 이유를 알리지만, 합친 결과의 CI 는 지금처럼 요구한다", () => {
  const labels: FactValues["labels"] = { ok: true, value: ["Security"], head: HEAD }
  const commit = (needsBase: boolean): FactValues => ({ labels, verificationCommit: { ok: true, value: { base: "main", files: ["skills/x/SKILL.md"], needsBase, versions: ["skills/x/SKILL.md"] } } })
  const why = "기준 브랜치 main 가 PR 이 고친 스킬 지침에서 버전 번호만 바꿨다(skills/x/SKILL.md)"
  const passed = judgeReadiness(carriedWith(commit(false)), CARRY, full)
  assert.deepEqual([passed.reasons, passed.notes], [[], [`독립 검증 이어 씀: ${why}`]])
  assert.deepEqual(codes(carriedWith(commit(true))), ["verification-update"])
  // 다른 파일도 겹쳤으면 이유에서 나눠 적고, 라벨은 지금처럼 본다
  const mixed = (over: object): FactValues => ({
    labels,
    verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts", "skills/x/SKILL.md"], needsBase: false, versions: ["skills/x/SKILL.md"], ...over } },
  })
  assert.deepEqual(codes(carriedWith(mixed({}))), ["verification-stale"])
  assert.deepEqual(judgeReadiness(carriedWith(mixed({ botOnly: true })), CARRY, full).notes, [
    `독립 검증 이어 씀: ${WHY}. 겹친 파일은 기준 브랜치에서 정한 봇만 바꿨다. 버전 번호만 바뀐 파일은 겹친 것으로 세지 않았다(skills/x/SKILL.md)`,
  ])
  assert.deepEqual(codes(carriedWith({ ...commit(false), checks: { ok: true, value: [], head: HEAD } }), full, { ...CARRY, allowNoChecks: true }), ["verification-stale"])
})

test("기준 브랜치만 합치면 풀리는 PR 은 걸린 이유가 그것뿐일 때다. 이유가 없거나 다른 이유가 섞이면 아니다", () => {
  const reasons = (over: FactValues) => judgeReadiness(carriedWith(over, true), CARRY, full).reasons
  assert.equal(onlyNeedsBase(reasons({})), true)
  assert.equal(onlyNeedsBase(reasons({ threads: { ok: true, value: "1" } })), false)
  assert.equal(onlyNeedsBase([]), false)
})

test("조건 3: 이어 쓸 때는 체크 없는 HEAD, 실패를 허용한 체크, 건너뛴 체크와 리뷰 체크만 있는 HEAD 를 CI 통과로 보지 않는다", () => {
  const row = (name: string, conclusion: string) => ({ name, status: "COMPLETED", conclusion })
  for (const [value, why] of [
    [[], /success 로 끝난 CI 체크가 없다/],
    [[row("Tests", "SKIPPED"), row("lint", "NEUTRAL")], /success 로 끝난 CI 체크가 없다/],
    [[row("claude-review", "SUCCESS")], /success 로 끝난 CI 체크가 없다/],
    [[pass, row("flaky", "FAILURE")], /실패를 허용한 체크가 실패했다\(flaky\)/],
  ] as const) {
    for (const flags of [{ needsBase: false }, { needsBase: true }, { needsBase: true, withoutBase: OTHER }]) {
      const snapshot = carriedWith({
        checks: { ok: true, value: [...value], head: HEAD },
        verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts"], ...flags } },
      })
      const [reason, ...rest] = judgeReadiness(snapshot, { ...CARRY, allowFail: ["flaky"] }, { ...full, mergesBase: true }).reasons
      assert.deepEqual([reason?.code, rest], ["verification-stale", []], JSON.stringify(value))
      assert.match(reason.text, why)
      assert.match(reason.next ?? "", /orch verification request 7/)
    }
    // 이어 쓰지 않는 통과는 지금처럼 저장소 설정과 큐 옵션을 따른다
    assert.deepEqual(codes(carriedWith({ checks: { ok: true, value: [...value], head: HEAD }, verificationCommit: { ok: true, value: null } }), full, { ...CARRY, allowFail: ["flaky"] }), [])
  }
})

test("조건 3: CI 가 실패했거나 아직 돌면 재검증을 안내하지 않고 CI 이유만 낸다", () => {
  assert.deepEqual(codes(carriedWith({ checks: { ok: true, value: [{ ...pass, conclusion: "FAILURE" }], head: HEAD } })), ["ci-failed"])
  assert.deepEqual(codes(carriedWith({ checks: { ok: true, value: [{ name: "Tests", status: "IN_PROGRESS", conclusion: null }], head: HEAD } })), ["ci-pending"])
})

test("기준 브랜치를 합치지 않는 판정은 PR HEAD 의 CI 가 통과했을 때만 이어 썼다고 알린다", () => {
  const only: ReadinessAsk = { scope: "light", only: ["verification"] }
  const snapshot = (checks: Facts["checks"]) =>
    carriedWith({
      checks: { ok: true, value: checks, head: HEAD },
      verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts"], needsBase: true, withoutBase: "a".repeat(40) } },
    })
  assert.match(judgeReadiness(snapshot([pass]), CARRY, only).notes[0], /PR HEAD 의 CI 가 통과했다\. 기준 브랜치를 합친 커밋의 CI 는 확인하지 않았다/)
  for (const row of [
    { ...pass, conclusion: "FAILURE" },
    { ...pass, status: "IN_PROGRESS", conclusion: null },
  ]) {
    const judged = judgeReadiness(snapshot([row]), CARRY, only)
    assert.deepEqual([judged.reasons.map((reason) => reason.code), judged.notes], [["verification-ci"], []])
  }
})

test("필수 체크 규칙도 라벨을 보더라도 머지 가능 여부를 확인한 뒤 최신 라벨로 이어 쓰기를 판정한다", () => {
  const withRules: ReadinessPolicy = {
    ...CARRY,
    carryOver: { paths: [], labels: ["security"], withoutBaseMerge: true },
    requiredRules: [{ label: "full", paths: null, require: ["e2e"] }],
  }
  const snapshot = carriedWith({
    labels: undefined,
    mergeable: undefined,
    verificationCommit: { ok: true, value: { base: "main", files: ["src/a.ts"], needsBase: true, withoutBase: "b".repeat(40) } },
  })
  const ask: ReadinessAsk = { scope: "full", only: ["ci", "conflict", "verification"] }
  assert.deepEqual(judgeReadiness(snapshot, withRules, ask).need, ["mergeable"])
  snapshot.facts.mergeable = { ok: true, value: "MERGEABLE" }
  assert.deepEqual(judgeReadiness(snapshot, withRules, ask).need, ["labels"])
  snapshot.facts.labels = { ok: true, value: ["security"], head: HEAD }
  const judged = judgeReadiness(snapshot, withRules, ask)
  assert.deepEqual([judged.reasons.map((reason) => reason.code), judged.notes], [["verification-stale"], []])
})

test("조건 3: 필수 체크가 나타나지 않았거나 건너뛰어 막혔으면 재검증을 안내하지 않고 CI 이유만 낸다", () => {
  const skipped = (name: string): FactValues => ({ checks: { ok: true, value: [{ name, status: "COMPLETED", conclusion: "SKIPPED" }], head: HEAD } })
  const required: ReadinessPolicy = { ...CARRY, required: ["Tests"] }
  assert.deepEqual(codes(carriedWith(skipped("lint")), full, required), ["ci-pending"])
  assert.deepEqual(codes(carriedWith(skipped("Tests")), full, { ...required, blockSkippedRequired: true }), ["ci-failed"])
})

test("조건 3: 한도로 실패한 리뷰 체크는 이어 쓰는 것을 막지 않지만, 함께 있는 다른 CI 문제는 그대로 막는다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const quota = { name: "Review", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1/job/2" }
  const judge = (...others: { name: string; status: string; conclusion: string }[]) => {
    const rows = [quota, ...others]
    const snapshot = carriedWith({ checks: { ok: true, value: rows, head: HEAD }, reviewRollup: { ok: true, value: rows, head: HEAD }, reviewQuota: { ok: true, value: ["Review"] } })
    return judgeReadiness(snapshot, { ...CARRY, review, allowFail: ["flaky"] }, full)
  }
  const judged = judge(pass)
  assert.deepEqual([judged.reasons, judged.notes.map(carriedNote)], [[], [null, WHY]])
  for (const [others, why] of [
    [[], /success 로 끝난 CI 체크가 없다/],
    [[pass, { ...pass, name: "flaky", conclusion: "FAILURE" }], /실패를 허용한 체크가 실패했다\(flaky\)/],
  ] as const) {
    const { reasons, notes } = judge(...others)
    assert.deepEqual([reasons.map((r) => r.code), notes.map(carriedNote)], [["verification-stale"], [null]])
    assert.match(reasons[0].text, why)
  }
})

test("조건 4: 다시 검증하도록 정한 라벨이 있으면 대소문자가 달라도 막고, 다른 라벨은 막지 않는다", () => {
  const [marked] = judgeReadiness(carriedWith({ labels: { ok: true, value: ["Security"], head: HEAD } }), CARRY, full).reasons
  assert.equal(marked.code, "verification-stale")
  assert.match(marked.text, /다시 검증하도록 정한 라벨이 있어 앞 통과를 이어 쓰지 못한다: Security$/)
  assert.deepEqual(codes(carriedWith({ labels: { ok: true, value: ["docs"], head: HEAD } })), [])
})

test("라벨이나 CI 로 이어 쓰지 못할 때, 기준 브랜치를 아직 합치지 않았으면 합친 커밋으로 검증해야 풀린다고 알린다", () => {
  const blocked: FactValues[] = [{ labels: { ok: true, value: ["security"], head: HEAD } }, { checks: { ok: true, value: [{ ...pass, conclusion: "SKIPPED" }], head: HEAD } }]
  for (const over of blocked) {
    for (const needsBase of [true, false]) {
      const [held] = judgeReadiness(carriedWith(over, needsBase), CARRY, full).reasons
      assert.equal(held.code, "verification-stale")
      // 이미 합친 HEAD 는 그대로 검증하면 풀린다
      assert.equal(held.text.endsWith(MERGE_BASE_FIRST), needsBase, held.text)
    }
  }
})

test("이어 쓸지 정할 라벨이나 체크를 읽지 못하면 통과로 보지 않고 검증 이유로 막는다", () => {
  assert.deepEqual(codes(carriedWith({ labels: { ok: false, error: "PR 라벨 조회 실패" } })), ["verification-lookup"])
  assert.deepEqual(codes(carriedWith({ checks: { ok: false, error: "체크 조회 실패" } }), { scope: "full", only: ["verification"] }), ["verification-lookup"])
})

test("기록이나 커밋을 읽지 못하면 조회 실패가 아니라 검증 이유로 막아 큐가 보류로 적게 한다", () => {
  const broken = verificationReasons({ verification: { ok: false, error: "기록이 깨졌다" } })
  const unknown = verificationReasons({ verification: { ok: true, value: PASSED }, verificationCommit: { ok: false, error: "git 실패" } })
  assert.deepEqual(
    [...broken, ...unknown].map((r) => [r.kind, r.code, r.text, r.wait]),
    [
      ["verification", "verification-lookup", "기록이 깨졌다", "기록이 깨졌다"],
      ["verification", "verification-lookup", "git 실패", "git 실패"],
    ],
  )
})

test("이미 건 HEAD 라도 검증 이유를 먼저 낸다", () => {
  const waiting = snap({ verification: { ok: true, value: [request(7)] } })
  assert.equal(firstWait(waiting, { ...loop, auto: { attempted: true } }), "독립 검증을 기다린다. 맡은 담당자가 아직 없다")
})

// 이 PC 의 워크트리에서 고치는 중인 PR
const WORK = { path: "/tmp/wt", state: "abcdef012345", ahead: 1, files: 2 }
const working = (over: Partial<typeof WORK> = {}) => snap({ localWork: { ok: true, value: { ...WORK, ...over } } })

test("독립 검증을 고르지 않은 PR 은 루프의 자동 머지만 막고, 직접 건 큐와 준비됨은 막지 않는다", () => {
  const auto: ReadinessAsk = { scope: "light", only: ["verification-choice"], auto: { attempted: false } }
  const judge = (events: VerificationEvent[] | null, ask: ReadinessAsk, head = HEAD) =>
    judgeReadiness(snap({ verification: { ok: true, value: events }, checks: { ok: true, value: [pass], head }, body: { ok: true, value: "", head } }, { head }), policy, ask).reasons
  const [missing] = judge(null, auto)
  assert.deepEqual([missing.kind, missing.stage, missing.text], ["verification-choice", "merge", "독립 검증이 필요한지 아직 고르지 않았다"])
  assert.deepEqual(judge(null, full), [])
  assert.equal(judge([choice(8)], auto).length, 1, "같은 브랜치의 앞 PR 에서 고른 것은 세지 않는다")
  for (const value of ["needed", "not-needed"] as const) assert.deepEqual(judge([choice(7, value)], auto), [])
  assert.deepEqual(judge([choice(7)], auto, OTHER), [], "고른 뒤 커밋이 붙어도 다시 기다리지 않는다")
})

test("기록을 읽지 못하면 고르지 않았다고 하지 않고 검증 이유 하나로 막는다", () => {
  const { reasons } = judgeReadiness(snap({ verification: { ok: false, error: "기록이 깨졌다" } }), policy, { scope: "light", auto: { attempted: false } })
  assert.deepEqual(
    reasons.map((one) => one.kind).filter((kind) => kind.startsWith("verification") || kind === "lookup"),
    ["verification"],
  )
})

test("로컬 워크트리에 PR 에 없는 변경이 있으면 머지 전 검사와 루프가 같은 이유로 막는다", () => {
  const text = "PR #7 의 로컬 워크트리에 PR 에 없는 커밋 1개, 커밋하지 않은 파일 2개가 있다(상태 abcdef012345, /tmp/wt)"
  const judged = judgeReadiness(working(), policy, full)
  assert.deepEqual(judged.reasons, [{ code: "local-work", kind: "local", stage: "ready", text, wait: text }])
  assert.equal(firstWait(working()), text)
  assert.equal(firstWait(working(), { ...loop, auto: { attempted: true } }), text, "이미 건 HEAD 보다 먼저 보인다")
  assert.match(texts(working({ ahead: 0 }))[0], /로컬 워크트리에 커밋하지 않은 파일 2개가 있다/)
})

test("로컬 변경을 넘기는 허용은 상태 값이 같고 이유가 있을 때만 통하고, 루프의 물음에는 통하지 않는다", () => {
  const allow = (state: string, reason: string) => ({ allowLocal: [{ state, reason }] })
  const passed = judgeReadiness(working(), policy, { ...full, ...allow(WORK.state, "메모만 고쳤다") })
  assert.deepEqual([passed.reasons, passed.notes], [[], ["LOCAL-WORK-ACK #7 abcdef012345 메모만 고쳤다"]])
  assert.equal(texts(working(), { ...full, ...allow("0".repeat(12), "메모만 고쳤다") }).length, 1)
  assert.equal(texts(working(), { ...full, ...allow(WORK.state, " ") }).length, 1)
  assert.match(firstWait(working(), { ...loop, ...allow(WORK.state, "메모만 고쳤다") }) ?? "", /로컬 워크트리/)
})

test("로컬 워크트리의 상태를 읽지 못하면 조회 실패로 막는다", () => {
  const judged = judgeReadiness(snap({ localWork: { ok: false, error: "git 실패" } }), policy, full)
  assert.deepEqual(
    judged.reasons.map((r) => [r.kind, r.text]),
    [["lookup", "git 실패"]],
  )
})

// queue.auto_review.skip_authors. 직접 거는 머지(full)와 상주 루프(auto)를 같은 표로 본다
const skipReview: ReadinessPolicy["review"] = { checks: ["Review"], skipAuthors: ["release-bot"], maxRounds: 5 }
const releaseBot = { login: "app/release-bot", bot: true }
const reviewRow = (conclusion: string | null, over: Record<string, unknown> = {}) => ({ name: "Review", status: conclusion === null ? "IN_PROGRESS" : "COMPLETED", conclusion, ...over })
const skipAsks: [string, ReadinessAsk][] = [
  ["직접 머지", full],
  ["상주 루프", loop],
]

function judgeSkip(
  ask: ReadinessAsk,
  rows: unknown[],
  author: { login: string; bot: boolean } | null,
  review = skipReview,
  foreignCommits: FactValues["foreignCommits"] = { ok: true, value: null },
  more: FactValues = {},
) {
  // 리뷰 조건만 보도록 ci 조건의 체크는 통과로 둔다. 이전 커밋의 한도 기록은 없다
  const facts: FactValues = {
    reviewRollup: { ok: true, value: rows, head: HEAD },
    inheritedReviewQuota: { ok: true, value: [] },
    ...(author ? { author: { ok: true, value: author } } : {}),
    foreignCommits,
    ...more,
  }
  return judgeReadiness(snap(facts), { ...policy, review }, ask)
}

for (const [who, ask] of skipAsks) {
  test(`${who}: 목록에 있는 봇의 PR 은 리뷰 체크가 SKIPPED 여도 통과하고 근거에 작성자와 체크를 적는다`, () => {
    const judged = judgeSkip(ask, [reviewRow("SKIPPED")], releaseBot)
    const text = "리뷰 체크 Review 건너뜀 인정(작성자 app/release-bot, queue.auto_review.skip_authors)"
    assert.deepEqual([judged.reasons, judged.need, judged.basis, judged.notes], [[], [], text, [text]])
  })

  test(`${who}: 목록에 없는 봇과 같은 이름의 사람 계정은 SKIPPED 를 지금처럼 막는다`, () => {
    for (const author of [
      { login: "app/other-bot", bot: true },
      { login: "release-bot", bot: false },
    ]) {
      const judged = judgeSkip(ask, [reviewRow("SKIPPED")], author)
      assert.deepEqual(
        judged.reasons.map((r) => [r.code, r.text]),
        [["review-missing", "HEAD aaaaaaaa 에 리뷰 체크(Review) 성공이 없다"]],
        author.login,
      )
      assert.deepEqual([judged.basis, judged.notes], [null, []])
    }
  })

  test(`${who}: 목록에 있는 봇이어도 리뷰 체크가 실패, 취소, 도는 중이거나 없으면 막는다`, () => {
    const older = { startedAt: "2026-12-23T00:00:00Z" }
    const cases: [string, unknown[]][] = [
      ["실패", [reviewRow("FAILURE")]],
      ["취소", [reviewRow("CANCELLED")]],
      ["도는 중", [reviewRow(null)]],
      ["체크 없음", []],
      ["건너뛴 뒤 다시 돌아 실패", [reviewRow("SKIPPED", older), reviewRow("FAILURE", { startedAt: "2026-12-23T01:00:00Z" })]],
      ["건너뛴 뒤 재실행 대기", [reviewRow("SKIPPED", older), reviewRow(null)]],
    ]
    for (const [name, rows] of cases) {
      const judged = judgeSkip(ask, rows, releaseBot)
      assert.deepEqual(
        judged.reasons.map((r) => r.code),
        ["review-missing"],
        name,
      )
    }
  })

  test(`${who}: 목록에 있는 봇은 건너뛴 실행을 빼고 판정하고, 목록에 없는 봇은 마지막 실행이 건너뜀이면 늘 막는다`, () => {
    const runs = (...conclusions: (string | null)[]) => conclusions.map((one, i) => reviewRow(one, { startedAt: `2026-12-23T0${i}:00:00Z` }))
    const cases: [string, unknown[], string[]][] = [
      ["실패 뒤 건너뜀", runs("FAILURE", "SKIPPED"), ["review-missing"]],
      ["도는 중 뒤 건너뜀", runs(null, "SKIPPED"), ["review-missing"]],
      ["성공 뒤 건너뜀", runs("SUCCESS", "SKIPPED"), []],
      ["실패 뒤 성공 뒤 건너뜀", runs("FAILURE", "SUCCESS", "SKIPPED"), []],
    ]
    for (const [name, rows, expected] of cases) {
      const codes = (author: { login: string; bot: boolean }) => judgeSkip(ask, rows, author).reasons.map((r) => r.code)
      assert.deepEqual(codes(releaseBot), expected, name)
      assert.deepEqual(codes({ login: "app/other-bot", bot: true }), ["review-missing"], `${name}(목록에 없는 봇)`)
    }
  })

  test(`${who}: 리뷰 체크가 둘이면 하나만 건너뛰고 다른 하나가 실패한 PR 은 막는다`, () => {
    const review = { ...skipReview, checks: ["Review", "Second"] }
    const second = (conclusion: string) => ({ ...reviewRow(conclusion), name: "Second" })
    assert.deepEqual(
      judgeSkip(ask, [reviewRow("SKIPPED"), second("FAILURE")], releaseBot, review).reasons.map((r) => r.code),
      ["review-missing"],
    )
    assert.deepEqual(judgeSkip(ask, [reviewRow("SKIPPED"), second("SKIPPED")], releaseBot, review).reasons, [])
    assert.deepEqual(judgeSkip(ask, [reviewRow("SKIPPED"), second("SUCCESS")], releaseBot, review).reasons, [])
  })
}

test("작성자는 skip_authors 가 있고 건너뜀을 인정할 수 있을 때만 읽는다", () => {
  assert.deepEqual(judgeSkip(full, [reviewRow("SKIPPED")], null).need, ["author"])
  assert.deepEqual(judgeSkip(full, [reviewRow("SUCCESS")], null).need, [])
  assert.deepEqual(judgeSkip(full, [reviewRow("FAILURE")], null).need, [])
  const without = judgeSkip(full, [reviewRow("SKIPPED")], null, { checks: ["Review"], maxRounds: 5 })
  assert.deepEqual([without.need, without.reasons.map((r) => r.code)], [[], ["review-missing"]])
})

test("작성자를 읽지 못하면 통과로 보지 않고 조회 실패로 막는다", () => {
  const facts: FactValues = { reviewRollup: { ok: true, value: [reviewRow("SKIPPED")], head: HEAD }, author: { ok: false, error: "#7 의 작성자 조회 실패" } }
  const judged = judgeReadiness(snap(facts), { ...policy, review: skipReview }, full)
  assert.deepEqual(
    judged.reasons.map((r) => [r.code, r.text]),
    [["lookup", "#7 의 작성자 조회 실패"]],
  )
})

test("건너뛴 리뷰를 인정해도 미해결 스레드와 충돌은 그대로 막는다", () => {
  const facts: FactValues = {
    reviewRollup: { ok: true, value: [reviewRow("SKIPPED")], head: HEAD },
    author: { ok: true, value: releaseBot },
    foreignCommits: { ok: true, value: null },
    threads: { ok: true, value: "1" },
    mergeable: { ok: true, value: "CONFLICTING" },
  }
  assert.deepEqual(
    judgeReadiness(snap(facts), { ...policy, review: skipReview }, full).reasons.map((r) => r.kind),
    ["threads", "conflict"],
  )
})

// 봇의 PR 에 섞인 다른 사람의 커밋. 앞 커밋 bbbbbbbb 는 worker 커밋보다 앞이라 heads 에 없다
const mixed = { reason: "다른 작성자(worker)의 커밋 cccccccc 이 섞였다", unsure: false, heads: [HEAD, "d".repeat(40)] }
const botReceipt = (commit: string, over: object = {}) => ({ body: "", at: "2026-12-25T00:00:00Z", commit, receiptBot: "codex", ...over })
const skipWithBot = { ...skipReview, trustedBots: [{ login: "codex", receiptMarker: "표지", reviewedCommit: /(x)/ }] } as typeof skipReview

for (const [who, ask] of skipAsks) {
  test(`${who}: 정한 봇의 PR 이어도 봇이 아닌 커밋이 섞였으면 건너뛴 리뷰를 인정하지 않고 커밋을 적는다`, () => {
    const judged = judgeSkip(ask, [reviewRow("SKIPPED")], releaseBot, skipReview, { ok: true, value: mixed })
    assert.deepEqual(
      judged.reasons.map((r) => [r.code, r.text]),
      [["review-missing", "봇이 아닌 커밋이 있어 리뷰가 필요하다(다른 작성자(worker)의 커밋 cccccccc 이 섞였다). HEAD aaaaaaaa 에 리뷰 체크(Review) 성공이 없다"]],
    )
    assert.deepEqual([judged.basis, judged.notes], [null, []])
    assert.deepEqual(judgeSkip(ask, [reviewRow("SUCCESS")], releaseBot, skipReview, { ok: true, value: mixed }).reasons, [])
  })

  test(`${who}: 봇의 것인지 확인하지 못한 커밋도 리뷰를 기다린다`, () => {
    const judged = judgeSkip(ask, [reviewRow("SKIPPED")], releaseBot, skipReview, { ok: true, value: { reason: "커밋이 250개 이상이다", unsure: true, heads: [HEAD] } })
    assert.match(judged.reasons[0]?.text ?? "", /^봇의 것인지 확인하지 못한 커밋이 있어 리뷰가 필요하다\(커밋이 250개 이상이다\)/)
  })

  test(`${who}: 봇이 아닌 커밋이 섞인 PR 은 그 커밋까지 확인한 봇 영수증만 인정한다`, () => {
    const codes = (value: object) =>
      judgeSkip(ask, [reviewRow("SKIPPED")], releaseBot, skipWithBot, { ok: true, value: mixed }, { receipts: { ok: true, value: value as never } }).reasons.map((r) => r.code)
    assert.deepEqual(codes({ receipts: [botReceipt(HEAD)] }), [])
    // 기준 브랜치만 합치기 전 커밋의 리뷰다
    assert.deepEqual(codes({ receipts: [botReceipt("d".repeat(40), { earlier: true })] }), [])
    assert.deepEqual(codes({ receipts: [botReceipt("b".repeat(40), { earlier: true })] }), ["review-missing"])
    // 상한에 닿아 코디네이터가 확인 댓글로 넘긴 PR 이다
    assert.deepEqual(codes({ receipts: [botReceipt(HEAD, { capAck: true, capConfirmed: true })] }), [])
    assert.deepEqual(codes({ rejected: "봇이 지적을 남겼다" }), ["review-wait"])
  })

  test(`${who}: 커밋 목록을 읽지 못하면 통과시키지 않고 조회 실패로 막는다`, () => {
    const judged = judgeSkip(ask, [reviewRow("SKIPPED")], releaseBot, skipReview, { ok: false, error: "#7 의 커밋 작성자를 확인하지 못했다: HTTP 502" })
    assert.deepEqual(
      judged.reasons.map((r) => [r.code, r.text]),
      [["lookup", "#7 의 커밋 작성자를 확인하지 못했다: HTTP 502"]],
    )
  })
}

test("커밋 목록은 목록에 있는 봇의 건너뛴 리뷰를 인정하려 할 때만 읽는다", () => {
  const need = (rows: unknown[], author: { login: string; bot: boolean }, review = skipReview) => judgeSkip(full, rows, author, review, undefined, { foreignCommits: undefined }).need
  assert.deepEqual(need([reviewRow("SKIPPED")], releaseBot), ["foreignCommits"])
  assert.deepEqual(need([reviewRow("SUCCESS")], releaseBot), [])
  assert.deepEqual(need([reviewRow("FAILURE")], releaseBot), [])
  assert.deepEqual(need([reviewRow("SKIPPED")], { login: "app/other-bot", bot: true }), [])
  assert.deepEqual(need([reviewRow("SKIPPED")], releaseBot, { checks: ["Review"], maxRounds: 5 }), [])
})

const failedLint = { name: "Lint", status: "COMPLETED", conclusion: "FAILURE" }
const running = { name: "Tests", status: "IN_PROGRESS", conclusion: null }
const skipped = { name: "Tests", status: "COMPLETED", conclusion: "SKIPPED" }
const member = (head = HEAD): ReadinessAsk => ({ scope: "full", batchMember: { head } })
const withChecks = (value: unknown[], pr: Partial<ReadinessSnapshot["pr"]> = {}) => snap({ checks: { ok: true, value, head: HEAD } as FactValues["checks"] }, pr)

test("묶음의 구성 PR 은 체크가 실패했을 때만 CI 로 막는다", () => {
  const strict = { ...policy, allowNoChecks: false, blockSkippedRequired: true }
  for (const rows of [[], [running], [skipped], [pass]]) assert.deepEqual(texts(withChecks(rows), member(), strict), [])
  assert.deepEqual(texts(withChecks([running, failedLint]), member(), strict), ["실패한 체크 1 개: Lint(FAILURE). 실패 로그는 orch ci log 7 로 본다"])
  assert.deepEqual(texts(withChecks([failedLint]), member(), { ...strict, allowFail: ["Lint"] }), [])
  // 구성 PR 로 묻지 않으면 지금처럼 막는다
  for (const rows of [[], [running], [skipped]]) assert.equal(texts(withChecks(rows), full, strict).length, 1)
})

test("Draft 는 맡긴 HEAD 와 같은 구성 PR 일 때만 넘긴다", () => {
  const draft = snap({}, { draft: true })
  const codes = (ask: ReadinessAsk) => judgeReadiness(draft, policy, ask).reasons.map((reason) => reason.code)
  assert.deepEqual(codes(member()), [])
  assert.deepEqual(codes(member(OTHER)), ["draft"])
  assert.deepEqual(codes(full), ["draft"])
})

test("구성 PR 도 스레드, 충돌, 독립 검증 같은 나머지 조건을 그대로 본다", () => {
  const blocked = snap({ threads: { ok: true, value: "2" }, mergeable: { ok: true, value: "CONFLICTING" }, verification: { ok: true, value: [request(7)] } })
  assert.deepEqual(
    judgeReadiness(blocked, policy, member()).reasons.map((reason) => reason.kind),
    ["threads", "conflict", "verification"],
  )
})

test("구성 PR 에는 앞 독립 검증을 이어 쓰지 않고, 이어 쓸지 정할 값도 읽지 않는다", () => {
  const s = carriedWith()
  assert.deepEqual(texts(s, full, CARRY), [])
  const reasons = judgeReadiness(s, CARRY, member()).reasons
  assert.deepEqual(
    reasons.map((reason) => [reason.kind, reason.code]),
    [["verification", "verification-stale"]],
  )
  assert.match(reasons[0].text, /묶을 PR 에는 앞 독립 검증을 이어 쓰지 않는다/)
  const { verification, verificationCommit } = s.facts
  assert.deepEqual(judgeReadiness({ pr: s.pr, facts: { ...clean, labels: undefined, verification, verificationCommit } }, CARRY, member()).need, [])
})

test("묶음 PR 에는 CI 와 충돌만 묻고 체크 규칙은 지금과 같다", () => {
  const s = snap({ threads: { ok: true, value: "2" }, verification: { ok: true, value: [request(7)] } })
  assert.deepEqual(texts(s, BATCH_PR_ASK), [])
  assert.deepEqual(new Set(judgeReadiness({ pr: snap().pr, facts: {} }, policy, BATCH_PR_ASK).need), new Set(["checks", "mergeable"]))
  const strict = { ...policy, blockSkippedRequired: true }
  assert.equal(texts(withChecks([skipped]), BATCH_PR_ASK, strict).length, 1)
  assert.equal(texts(withChecks([running]), BATCH_PR_ASK).length, 1)
  assert.equal(texts(snap({ mergeable: { ok: true, value: "CONFLICTING" } }), BATCH_PR_ASK).length, 1)
})

test("CI 를 이미 통과했는지는 Draft 의 건너뛴 체크를 통과로 세지 않는다", () => {
  const draft = { draft: true }
  assert.equal(ciPassed(withChecks([pass]), policy), true)
  assert.equal(ciPassed(withChecks([pass], draft), policy), true)
  assert.equal(ciPassed(withChecks([pass, { name: "Deploy", status: "COMPLETED", conclusion: "SKIPPED" }]), policy), true)
  assert.equal(ciPassed(withChecks([pass, { name: "Deploy", status: "COMPLETED", conclusion: "SKIPPED" }], draft), policy), false)
  assert.equal(ciPassed(withChecks([], draft), { ...policy, required: [] }), false)
  for (const rows of [[running], [failedLint, pass]]) assert.equal(ciPassed(withChecks(rows), policy), false)
  assert.equal(ciPassed(withChecks([pass]), { ...policy, required: ["Tests", "Lint"] }), false)
  assert.equal(ciPassed(snap({ checks: { ok: false, error: "체크 조회 실패" } }), policy), false)
})

test("묶기를 켠 저장소의 Draft 는 CI 가 돌지 않은 것만 머지 단계로 미루고 실패와 도는 체크는 막는다", () => {
  const on = { ...policy, allowNoChecks: false, required: ["Tests"], batch: true }
  const ci = (rows: unknown[], one: ReadinessPolicy, draft = true) =>
    judgeReadiness(withChecks(rows, { draft }), one, full)
      .reasons.filter((reason) => reason.kind === "ci")
      .map((reason) => `${reason.stage} ${reason.code}`)
  const other = { name: "Lint", status: "COMPLETED", conclusion: "SUCCESS" }
  for (const blockSkippedRequired of [false, true]) {
    const one = { ...on, blockSkippedRequired }
    assert.deepEqual(ci([], one), ["merge ci-pending"])
    assert.deepEqual(ci([], { ...one, required: [] }), ["merge ci-none"])
    assert.deepEqual(ci([other], one), ["merge ci-pending"])
    assert.deepEqual(ci([skipped, other], one), ["merge ci-skipped"])
    assert.deepEqual(ci([pass], one), [])
    assert.deepEqual(ci([skipped, failedLint], one), ["ready ci-failed", "merge ci-skipped"])
    assert.deepEqual(ci([failedLint], one), ["ready ci-failed", "merge ci-pending"])
    assert.deepEqual(ci([skipped, { ...running, name: "Lint" }], one), ["ready ci-pending"])
  }
  // Ready 이거나 묶기를 켜지 않았으면 지금과 같다
  for (const rows of [[], [other], [skipped]]) {
    const strict = { ...on, blockSkippedRequired: true }
    assert.ok(ci(rows, strict, false).every((line) => line.startsWith("ready ")) && ci(rows, strict, false).length === 1)
    assert.deepEqual(ci(rows, { ...strict, batch: false }), ci(rows, strict, false))
  }
})

// 봇의 한도 댓글(botQuotaLogins)을 가르는 조건. 시각과 타임라인 자리는 위의 테스트와 같은 꼴이다
const quotaBots = [{ login: "codex-bot", receiptMarker: "<!-- r -->", requestComment: "@codex review" }]

const quotaPost = (over: object = {}) => ({
  id: "q",
  author: { __typename: "Bot", login: "codex-bot" },
  body: "You have reached your Codex usage limits for code reviews",
  createdAt: "2026-12-18T09:38:00Z",
  ...over,
})

const headCommit = (oid = HEAD) => ({ __typename: "PullRequestCommit", commit: { oid } })
const posted = (id: string) => ({ __typename: "IssueComment", id })

test("봇의 마지막 글에 한도 문구가 없으면 한도로 보지 않고 영수증을 기다린다", () => {
  const timelineItems = [headCommit(), posted("q"), posted("next")]
  const next = quotaPost({ id: "next", body: "리뷰를 시작했다", createdAt: "2026-12-18T10:00:00Z" })
  assert.deepEqual(botQuotaLogins({ comments: [next], reviews: [], timelineItems }, quotaBots, HEAD), [])
  assert.deepEqual(botQuotaLogins({ comments: [quotaPost(), next], reviews: [], timelineItems }, quotaBots, HEAD), [], "한도 뒤에 다른 글을 남겼다")
})

test("타임라인에서 지금 HEAD 커밋을 찾지 못하면 앞 커밋에 남긴 한도 댓글을 지금 HEAD 의 한도로 보지 않는다", () => {
  assert.deepEqual(botQuotaLogins({ comments: [quotaPost()], reviews: [], timelineItems: [headCommit(OTHER), posted("q")] }, quotaBots, HEAD), [])
})

test("믿지 않는 봇의 한도 댓글과 다른 사람의 뒤 리뷰는 믿는 봇의 한도 판정을 바꾸지 않는다", () => {
  const timelineItems = [headCommit(), posted("q")]
  const other = quotaPost({ author: { __typename: "Bot", login: "other-bot" } })
  assert.deepEqual(botQuotaLogins({ comments: [other], reviews: [], timelineItems }, quotaBots, HEAD), [])
  const human = { author: { __typename: "User", login: "me" }, body: "확인했다", submittedAt: "2026-12-18T10:00:00Z" }
  assert.deepEqual(botQuotaLogins({ comments: [quotaPost()], reviews: [human], timelineItems }, quotaBots, HEAD), ["codex-bot"])
})

test("한도 댓글 뒤에 사람이 단 리뷰 요청만 다시 요청한 것으로 본다", () => {
  const judge = (body: string, over: object = {}, bots: Parameters<typeof botQuotaLogins>[1] = quotaBots) => {
    const comment = { id: "c", author: { __typename: "User", login: "me" }, body, createdAt: "2026-12-18T09:50:00Z", ...over }
    return botQuotaLogins({ comments: [quotaPost(), comment], reviews: [], timelineItems: [headCommit(), posted("q"), posted("c")] }, bots, HEAD)
  }
  // orch 가 단 요청은 설정의 요청 글이 바뀌었어도 표지로 알아본다
  const marked = `@codex 다시 봐 줘\n<!-- orch-bot-review-request:${HEAD} -->\n`
  assert.deepEqual(judge(marked), [])
  assert.deepEqual(judge(marked, {}, [{ login: "codex-bot" }]), [], "요청 글을 설정하지 않았다")
  assert.deepEqual(judge("diff 를 읽는 중이다\n조금 뒤에 답한다"), ["codex-bot"], "요청이 아닌 댓글이다")
  assert.deepEqual(judge("@codex review", { createdAt: "2026-12-18T09:00:00Z" }), ["codex-bot"], "한도 앞의 요청이다")
  assert.deepEqual(judge("@codex review", { author: { __typename: "Bot", login: "other-bot" } }), ["codex-bot"], "봇이 옮겨 적은 글이다")
})

test("한도 댓글 뒤에 리뷰어로 다시 지정했으면 그 뒤에 다른 댓글이 붙어도 결과를 기다린다", () => {
  const assigned = { __typename: "ReviewRequestedEvent", requestedReviewer: { __typename: "Bot", login: "codex-bot" } }
  const note = { id: "n", author: { __typename: "User", login: "me" }, body: "메모", createdAt: "2026-12-18T10:00:00Z" }
  assert.deepEqual(botQuotaLogins({ comments: [quotaPost(), note], reviews: [], timelineItems: [headCommit(), posted("q"), assigned, posted("n")] }, quotaBots, HEAD), [])
})

test("5시간 한도와 크레딧 부족 문구도 리뷰 계정의 한도로 본다", () => {
  assert.ok(reviewQuotaHit("5-hour limit reached ∙ resets 3am"))
  assert.ok(reviewQuotaHit("Credit balance is too low"))
})

test("리뷰 영수증의 커밋은 7자 이상일 때만 HEAD 와 맞춰 보고 대소문자는 가리지 않는다", () => {
  const heads = [`abcdef0${"1".repeat(33)}`]
  const reviewed = (commit: string | null) => reviewsAny({ body: "", at: "", commit } as Parameters<typeof reviewsAny>[0], heads)
  assert.deepEqual(["abcdef0", "ABCDEF0", heads[0]].map(reviewed), [true, true, true])
  // 커밋을 읽지 못한 영수증이 어느 HEAD 든 확인한 것이 되면 안 된다
  assert.deepEqual(["abcdef", "", null, "bbbbbbb"].map(reviewed), [false, false, false, false])
})

test("리뷰 실행만 끝나고 리뷰 상태가 없으면 앞 커밋의 한도를 찾지 않고, 실행도 건너뛰었으면 찾는다", () => {
  const review = { ...skipReview, skipAuthors: undefined, checks: ["Review"] } as typeof skipReview
  const need = (rows: unknown[]) => judgeReadiness(snap({ reviewRollup: { ok: true, value: rows, head: HEAD } }), { ...policy, review }, full).need
  const job = (conclusion: string) => ({ ...reviewRow(conclusion), name: "Review-run" })
  assert.deepEqual(need([job("SUCCESS")]), [])
  assert.deepEqual(need([job("SKIPPED")]), ["inheritedReviewQuota"])
  assert.deepEqual(need([]), ["inheritedReviewQuota"])
  assert.deepEqual(need([{ context: "Review", state: "FAILURE" }]), [])
})

test("조건 3: 커밋 상태(StatusContext)로 성공한 CI 도 이어 쓰는 통과로 인정한다", () => {
  assert.deepEqual(codes(carriedWith({ checks: { ok: true, value: [{ context: "ci/build", state: "SUCCESS" }], head: HEAD } })), [])
})

test("묶기를 켠 저장소의 Draft 가 필수가 아닌 체크를 건너뛴 것은 CI 이유로 내지 않는다", () => {
  const rows = [pass, { name: "Deploy", status: "COMPLETED", conclusion: "SKIPPED" }]
  const judged = judgeReadiness(withChecks(rows, { draft: true }), { ...policy, batch: true }, full)
  assert.deepEqual(
    judged.reasons.map((r) => r.code),
    ["draft"],
  )
})

test("실패를 허용한 체크와 한도로 실패한 리뷰 체크만 실패한 HEAD 는 CI 를 이미 통과한 것으로 본다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  assert.equal(ciPassed(withChecks([pass, failedLint]), { ...policy, allowFail: ["Lint"] }), true)
  const quota = { checks: { ok: true, value: [pass, reviewRow("FAILURE")], head: HEAD }, reviewQuota: { ok: true, value: ["Review"] } } as FactValues
  assert.equal(ciPassed(snap(quota), { ...policy, review }), true)
  assert.equal(ciPassed(snap({ ...quota, reviewQuota: { ok: true, value: [] } }), { ...policy, review }), false)
})

test("공개 지식 검사는 루프의 물음에도 걸리고 준비됨을 막는다", () => {
  const facts: FactValues = { integrationFiles: { ok: true, value: ["docs/knowledge/public/a.md"] }, publicMerge: { ok: true, value: "위반" } }
  const judged = judgeReadiness(snap(facts), { ...policy, publicKnowledge: true }, { scope: "light" })
  assert.deepEqual([judged.reasons.map((r) => r.code), blocksReady(judged)], [["public-knowledge"], true])
})

test("비공개 낱말은 머지를 판정할 때만 보고 루프의 물음에서는 댓글을 읽지 않는다", () => {
  const need = (scope: ReadinessAsk["scope"]) => judgeReadiness(snap({ privateWords: undefined }), { ...policy, privateWords: true }, { scope }).need
  assert.deepEqual([need("full"), need("light")], [["privateWords"], []])
})
test("Draft 라서 리뷰가 없는 이유에 준비됨을 막는 이유가 섞이면 준비됨을 막는다", () => {
  const review = { trustedBots: null, checks: ["Review"] } as unknown as ReadinessPolicy["review"]
  const facts: FactValues = { reviewRollup: { ok: true, value: [], head: HEAD }, inheritedReviewQuota: { ok: true, value: [] }, threads: { ok: true, value: "1" } }
  assert.equal(blocksReady(judgeReadiness(snap(facts, { draft: true }), { ...policy, review }, full)), true)
})

test("자동 머지의 리뷰 설정이 없는 이유는 준비됨을 막지 않는다", () => {
  const judged = judgeReadiness(snap(), loopPolicy, loop)
  assert.deepEqual([judged.reasons.map((r) => r.code), blocksReady(judged), blocksMerge(judged)], [["review-config"], false, true])
})

test("비공개 낱말만 물어도 본문을 함께 달라고 하고, 본문을 읽지 못해도 댓글에서 찾은 낱말로 막는다", () => {
  const p = { ...policy, privateWords: true }
  const only: ReadinessAsk = { scope: "full", only: ["private"] }
  assert.deepEqual(judgeReadiness({ pr: snap().pr, facts: {} }, p, only).need, ["body", "privateWords"])
  const facts: FactValues = { body: { ok: false, error: "본문 조회 실패" }, privateWords: { ok: true, value: { findings: "리뷰 3번째 줄", failed: [] } } }
  assert.deepEqual(codes(snap(facts), only, p), ["private"])
})

test("번호 순서를 가리지 않는 저장소에서 base 와 번호가 같으면 PR 이 옮긴 경로를 달라고 한다", () => {
  const need = (path: string, migrationsOutOfOrder: boolean) =>
    judgeReadiness(
      snap({ files: { ok: true, value: [path], head: HEAD }, baseMigrations: { ok: true, value: ["db/V3__b.sql"] } }),
      { ...policy, migrationDirs: { api: ["db"] }, migrationsOutOfOrder },
      full,
    ).need
  assert.deepEqual(need("db/V3__a.sql", true), ["vacatedPaths"])
  assert.deepEqual(need("db/V2__a.sql", true), [])
  assert.deepEqual(need("db/V3__a.sql", false), [])
})

test("이슈를 연결한 PR 은 본문까지 달라고 해, 링크를 면제받는 PR 의 닫는 낱말을 놓치지 않는다", () => {
  const bare: ReadinessSnapshot = { pr: snap().pr, facts: { ...clean, body: undefined, boardItems: issueBoard } }
  assert.deepEqual(judgeReadiness(bare, policy, { scope: "light" }).need, ["body", "issueLink"])
})

test("PR 의 이슈는 그 PR 의 보드 항목에서만 찾고, 저장소 이름의 대소문자는 가리지 않는다", () => {
  const pr = { ...snap().pr, repository: "github.com/jon890/fos-skills" }
  const mine = { id: "mine", status: "doing", pr: "7" }
  const other = { id: "other", status: "doing", pr: "8", issue: ISSUE_URL }
  assert.equal(prIssueOf([mine, other], pr), null)
  const cased = ISSUE_URL.replace("jon890/fos-skills", "Jon890/Fos-Skills")
  assert.deepEqual(prIssueOf([other, { ...mine, issue: cased }], pr), { id: "mine", issue: cased })
  assert.deepEqual(prIssueOf([{ ...mine, issue: ISSUE_URL }], { ...pr, repository: "github.com/Jon890/Fos-Skills" }), { id: "mine", issue: ISSUE_URL })
})

test("첫 이유만 물으면 조회에 실패한 조건에서 멈추고 뒤 조건의 값을 달라고 하지 않는다", () => {
  const facts: FactValues = { ...clean, localWork: { ok: false, error: "git 실패" }, threads: undefined }
  const judged = judgeReadiness({ pr: snap().pr, facts }, policy, { scope: "light", stopAtFirst: true })
  assert.deepEqual([judged.reasons.map((r) => r.text), judged.need], [["git 실패"], []])
})

test("worker 줄로 보드 항목을 찾을 때 끝난 항목과 다른 워크트리의 줄은 빼고 가장 늦게 뜬 줄을 쓴다", () => {
  const row = (worktree: string, over: object = {}) => ({ role: "impl", worktree, branch: "feat/x", pr: null, at: "2026-01-01", ...over })
  const items = [
    { id: "done", status: "done", workers: [row("wt-done")] },
    { id: "open", status: "doing", pr: 9, workers: [row("wt-new", { at: "2026-01-02" }), row("wt-old")] },
    { id: "elsewhere", status: "doing", pr: 9, workers: [row("wt-other", { branch: "feat/y" })] },
  ]
  assert.deepEqual(matchBoardItems(items, "7", "feat/x", null), { by: "branch", ids: ["open"], rows: { open: "wt-new" } })
  assert.deepEqual(matchBoardItems(items, "7", "feat/z", "wt-old"), { by: "branch", ids: ["open"], rows: { open: "wt-old" } })
  assert.deepEqual(matchBoardItems([{ id: "impl", status: "doing", pr: 9, workers: [row("wt-a", { pr: 7 })] }], "7", "", null), { by: "pr", ids: ["impl"] }, "구현 줄에 PR 번호가 적혔다")
})

test("필수 체크 규칙은 라벨 조건이 섞여 있으면 라벨을, 맞는 규칙에 경로가 있으면 바뀐 파일을 달라고 한다", () => {
  const byLabel = { label: "full", paths: null, require: ["e2e"] }
  const byPath = { label: null, paths: [/^web\//], require: ["web"] }
  const both = { label: "db", paths: [/^db\//], require: ["migration"] }
  const need = (requiredRules: ReadinessPolicy["requiredRules"], labels?: string[]) =>
    judgeReadiness(
      snap({ checks: { ok: true, value: [pass], head: HEAD }, ...(labels ? { labels: { ok: true, value: labels } } : {}) }),
      { ...policy, requiredRules },
      { scope: "light", only: ["ci"] },
    ).need
  assert.deepEqual(need([byLabel, byPath]), ["labels"])
  assert.deepEqual(need([byLabel, byPath], []), ["integrationFiles"])
  assert.deepEqual(need([byLabel, both], ["full"]), [])
  assert.deepEqual(need([byLabel, both], ["db"]), ["integrationFiles"])
})

test("리뷰만 물어도 실패한 리뷰 체크가 한도 때문인지 보고, 설정한 리뷰 체크가 여럿이면 하나만 맞아도 본다", () => {
  const review = { trustedBots: null, checks: ["Review", "Second"] } as unknown as ReadinessPolicy["review"]
  const need = (rows: unknown[]) => judgeReadiness(snap({ reviewRollup: { ok: true, value: rows, head: HEAD }, checks: undefined }), { ...policy, review }, { scope: "light", only: ["review"] }).need
  assert.deepEqual(need([reviewRow("FAILURE")]), ["reviewQuota"])
  assert.equal(reviewCheckName("Review", ["Review", "Second"]), true)
  assert.equal(reviewCheckName("Lint review", ["Review", "Second"]), false)
})

test("리뷰 체크로 정하지 않은 체크의 한도 실패는 믿는 봇의 영수증을 대신하지 않는다", () => {
  const review = { trustedBots: [{ login: "codex-bot" }], checks: [] } as unknown as ReadinessPolicy["review"]
  const failed = { ...reviewRow("FAILURE"), name: "extra-review" }
  const facts = {
    reviewRollup: { ok: true, value: [failed], head: HEAD },
    receipts: { ok: true, value: { receipts: [] } },
    reviewQuota: { ok: true, value: ["extra-review"] },
  } as unknown as FactValues
  const judged = judgeReadiness(snap(facts), { ...policy, review }, { scope: "light", only: ["review"] })
  assert.deepEqual(
    judged.reasons.map((r) => r.code),
    ["review-missing"],
  )
})

test("Claude 성공 경고를 확인해도 필수 검사와 같은 이름의 일반 실패, 미해결 지적은 머지를 막는다", () => {
  const posted = { ...pass, name: "claude-review" }
  const review = { checks: [posted.name] }
  const judge = (rows: (typeof pass)[], change: FactValues = {}) =>
    judgeReadiness(
      snap({
        checks: { ok: true, value: rows, head: HEAD },
        reviewRollup: { ok: true, value: rows, head: HEAD },
        claudeWarning: { ok: true, value: true, head: HEAD },
        quotaCodexReview: { ok: true, value: true, head: HEAD },
        reviewQuotaConfirmed: { ok: true, value: true, head: HEAD },
        ...change,
      }),
      { ...policy, review },
      { ...full, requireQuotaConfirmation: true },
    )
  const rows = [pass, posted]
  assert.deepEqual(judge(rows).reasons, [])
  assert.equal(judge(rows, { threads: { ok: true, value: "1" } }).reasons[0].code, "threads")
  assert.equal(judge(rows, { reviewQuotaConfirmed: { ok: true, value: false } }).reasons[0].code, "review-quota-unconfirmed")
  assert.equal(judge(rows, { quotaCodexReview: { ok: true, value: true, head: OTHER } }).reasons[0].code, "head")
  assert.equal(judge([posted, { ...pass, conclusion: "FAILURE" }]).reasons[0].code, "ci-failed")
  assert.equal(judge([...rows, { ...posted, conclusion: "FAILURE" }], { reviewQuota: { ok: true, value: [] } }).reasons[0].code, "ci-failed")
})
