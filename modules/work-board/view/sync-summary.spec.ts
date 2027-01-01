import assert from "node:assert/strict"
import { test } from "node:test"
import { pullFailure, lookupWindow, lookupSummary, pullCounts, type LookupGap } from "./lookup-summary.ts"
import { syncSummary } from "./sync-summary.ts"
import type { RefreshRound } from "../../../skills/orch/scripts/lib/board/refresh-round.schema.ts"

const now = Date.parse("2027-01-01T01:00:00Z")
const error = "GitHub 응답을 확인하지 못했다"
const summary = { round: "one", closed: 0, checked: 0, comparing: 0, confirm: 0, at: new Date(now).toISOString(), error }
const missed = Array.from({ length: 18 }, (_, i) => ({ key: "git.example/org/repo#" + (i + 1) + "/pull", status: "failed" as const, reason: "PR 조회 실패: " + error, at: now }))
const round: RefreshRound = { id: "one", start: now - 1000, deadline: now + 29000, phase: "finished", error, summary, missed }

test("같은 GitHub 장애 18건은 회차와 대상별 오류가 겹쳐도 한 줄이고 시각과 대상은 상세에만 남는다", () => {
  const result = syncSummary({ ...round, missed: [...missed, missed[0]] }, (key) => "https://" + key)
  assert.deepEqual(result.lines, ["GitHub PR 조회 18건 실패 · 응답 미확인"])
  assert.equal(result.details.filter((line) => line.includes("마지막 확인")).length, 18)
  assert.match(result.details[0], /https:.*#1\/pull/)
  assert.doesNotMatch(result.details.join(" "), /마지막 성공/)
  assert.equal(result.failed, true)
})

test("일부 성공과 다른 출처, 실패 단계, 원인, 보류 대상을 분리하고 0건은 쓰지 않는다", () => {
  const result = syncSummary({
    ...round,
    summary: { ...summary, checked: 2 },
    missed: [
      ...missed,
      { ...missed[0], key: "org/repo#9/project" },
      { ...missed[0], key: "task:example:123" },
      { ...missed[0], key: "repo#21/pull", reason: "실행 시한" },
      { ...missed[0], key: "repo#22/pull", status: "deferred", reason: "실행 시한" },
    ],
  })
  assert.equal(result.lines.length, 1)
  for (const line of [
    "조건 2건 확인",
    "GitHub PR 조회 18건 실패 · 응답 미확인",
    "GitHub 프로젝트 조회 1건 실패 · 응답 미확인",
    "외부 업무 조회 1건 실패 · 응답 미확인",
    "GitHub PR 조회 1건 실패 · 시간 초과",
    "GitHub PR 조회 1건 보류 · 시간 초과",
  ])
    assert.ok(result.details.includes(line))
})

test("원인을 모르면 확인된 실패만 알리고 내부 명령과 경로를 어디에도 노출하지 않는다", () => {
  const reason = "gh api /private/task_1 https://git.example/secret"
  const result = syncSummary({ ...round, error: reason, summary: undefined, missed: [{ key: "task:/private", status: "failed", reason }] })
  assert.deepEqual(result.lines, ["외부 업무 조회 1건 실패"])
  assert.doesNotMatch(JSON.stringify(result), /private|task_|https|gh api|로그인|권한|재시도/)
})

test("동기화 중에는 이전 실패를 보여 주지 않고 중단과 정상 종료를 구분한다", () => {
  assert.deepEqual(syncSummary({ ...round, phase: "tasks" }).lines, ["업무 확인 중"])
  assert.equal(syncSummary({ ...round, phase: "interrupted", missed: [], error: undefined, summary: undefined }).failed, true)
  const next = syncSummary({ ...round, id: "next", missed: [], error: undefined })
  assert.deepEqual(next.lines, ["동기화 완료"])
  assert.equal(next.failed, false)
})

test("조회 상한으로 보류된 대상을 실패와 섞지 않고 성공 시각은 앞선 성공 기록만 쓴다", () => {
  const row = { key: "task:one", status: "deferred" as const, reason: "회차 상한" }
  const partial = { ...round, missed: [row], error: undefined, summary: { ...summary, error: undefined, success: summary.at } }
  const result = syncSummary(partial)
  assert.deepEqual(result.lines, ["외부 업무 조회 1건 보류 · 조회 한도 도달"])
  assert.doesNotMatch(result.details.join(" "), /마지막 성공/)
  partial.summary.success = new Date(now - 3600000).toISOString()
  assert.match(syncSummary(partial).details.join(" "), /마지막 성공/)
})

const gap: LookupGap = { run: "run_1", cause: "membership", diagnosis: "denied", retry: "scheduled" }
test("같은 소속 조회 실패가 작업과 질문에 겹쳐도 한 구역에만 남기고 실패를 사용자 조치로 추측하지 않는다", () => {
  const result = lookupSummary(undefined, "a", ["workers", "questions"], [gap, gap, { ...gap, run: "run_2" }], now)
  assert.deepEqual(result.reading.last, {})
  assert.equal(result.rows.length, 1)
  assert.equal(result.rows[0].section, "workers")
  assert.match(result.rows[0].text, /2.*작업과 질문/)
  assert.deepEqual(result.rows[0].details, ["접근 거절", "재시도 예정"])
  assert.equal(result.rows[0].action, undefined)
  assert.doesNotMatch(JSON.stringify(result), /run_/)
})

test("완전한 성공 뒤 일부 조회가 실패해도 이전 시각을 유지하고 복구나 대상 전환 시 누락을 정리한다", () => {
  const ok = lookupSummary(undefined, "a", ["questions", "workers"], [], now)
  const partial = lookupSummary(ok.reading, "a", ["questions", "workers"], [gap], now + 1000)
  assert.equal(partial.reading.last.questions, now)
  assert.match(partial.rows[0].details.at(-1)!, /마지막 성공/)
  const recovered = lookupSummary(partial.reading, "a", ["workers", "questions"], [], now + 2000)
  assert.deepEqual(recovered.rows, [])
  assert.equal(recovered.reading.last.workers, now + 2000)
  const next = lookupSummary(recovered.reading, "b", [], [gap], now + 3000)
  assert.deepEqual(next.reading.last, {})
  assert.doesNotMatch(next.rows[0].details.join(" "), /마지막 성공/)
})

test("목록, 질문, 이력 한도와 PR 상한을 구별하고 필터 적용 뒤에도 두 수치에 더하기를 붙인다", () => {
  const causes = ["workers", "questions", "history", "pullLimit"] as const
  const result = lookupSummary(
    undefined,
    "a",
    [],
    causes.map((cause) => ({ run: "r", cause })),
    now,
  )
  assert.deepEqual(
    result.rows.map((r) => r.section),
    ["workers", "questions", "questions", "pulls"],
  )
  assert.notEqual(result.rows[1].text, result.rows[2].text)
  assert.deepEqual(pullCounts(2, 0, true), { open: "2+", failed: "0+" })
  assert.deepEqual(pullCounts(2, 0, false), { open: "2", failed: "0" })
})

test("사용자에게만 가능한 조치가 명시된 경우에만 같은 행동을 한 번 제안한다", () => {
  const needs: LookupGap = { cause: "pulls", run: "one", userAction: "login" }
  const result = lookupSummary(undefined, "a", [], [gap, needs, { ...needs, run: "two", diagnosis: "denied" }], now)
  assert.deepEqual(
    result.rows.flatMap((r) => (r.action ? [r.action] : [])),
    [{ kind: "login", label: "GitHub에 다시 로그인하세요" }],
  )
})

test("같은 장애의 URL과 내부 로그가 달라도 확인한 출처와 단계, 원인이 같으면 한 줄이다", () => {
  const rows = missed.map((row) => ({ ...row, source: "github" as const, stage: "pull" as const, cause: "unavailable" as const, reason: "cmd https://example/" + row.key }))
  const result = syncSummary({ ...round, error: undefined, summary: undefined, missed: rows })
  assert.deepEqual(result.lines, ["GitHub PR 조회 18건 실패 · 응답 없음"])
  assert.doesNotMatch(JSON.stringify(result), /cmd|example|https/)
})
test("다른 단계에서 발생한 회차 오류를 대상별 조회와 합치지 않는다", () => {
  const result = syncSummary({ ...round, error: "실행 시한" })
  assert.deepEqual(result.details.slice(0, 2), ["GitHub PR 조회 18건 실패 · 응답 미확인", "동기화 실패 · 시간 초과"])
})

test("부분 성공은 확인한 행을 먼저 교체하고 이전 글은 상세에만 남기며 정상 빈 목록과 전환은 기억을 지운다", () => {
  const read = lookupWindow()
  const fail: LookupGap[] = [{ run: "", cause: "pulls" }]
  read("a", ["pulls"], [], now, { pulls: ["이전", "확인"] })
  const rows = read("a", ["pulls"], fail, now + 5000, { pulls: ["확인"] })
  assert.deepEqual(rows[0].details.slice(-1), ["이전 조회 · 이전"])
  read("a", ["pulls"], [], now + 10000, { pulls: [] })
  assert.equal(read("a", [], fail, now + 15000, { pulls: [] })[0].details.length, 1)
  assert.deepEqual(read("b", [], fail, now + 20000, { pulls: [] })[0].details, [])
})

test("GitHub CLI가 직접 로그인 방법을 안내한 경우만 사용자 조치를 제안한다", () => {
  assert.equal(pullFailure("HTTP 401").userAction, undefined)
  assert.equal(pullFailure("To get started with GitHub CLI, please run:  gh auth login").userAction, "login")
})

test("첫 조회가 일부만 성공해도 다음 실패의 상세에 확인한 행이 남고 성공 시각은 생기지 않는다", () => {
  const read = lookupWindow()
  const gaps: LookupGap[] = [{ run: "", cause: "pulls" }]
  read("a", ["pulls"], gaps, now, { pulls: ["#1 주문"] })
  assert.deepEqual(read("a", [], gaps, now + 5000, { pulls: [] })[0].details, ["이전 조회 · #1 주문"])
})

test("서로 다른 저장소의 같은 PR 번호와 브랜치, 업무를 상세에서 구별하고 경로나 원본 키를 감춘다", () => {
  const keys = ["git.example/team/orders#1/pull", "git.example/team/items#1/pull", "team/orders:feature/cart", "task:example:123", "task:/private/secret"]
  const result = syncSummary({ ...round, missed: keys.map((key) => ({ ...missed[0], key })) })
  const text = result.details.join("\n")
  for (const target of ["team/orders · PR #1", "team/items · PR #1", "브랜치 feature/cart", "업무 #123"]) assert.ok(text.includes(target))
  assert.doesNotMatch(text, /git.example|private|secret|task:|#1\/pull/)
})

test("브랜치 끝에 이슈 번호가 붙어도 실제 이슈와 구별하고 저장소와 이름을 표시한다", () => {
  const keys = ["git.example/team/orders:feature/fix-#42", "team/orders:#42", "team/orders#42"]
  const result = syncSummary({ ...round, missed: keys.map((key) => ({ ...missed[0], key })) })
  const text = result.details.join("\n")
  for (const label of ["브랜치 조회 2건", "이슈 조회 1건", "team/orders · 브랜치 feature/fix-#42", "team/orders · 브랜치 #42", "team/orders · 이슈 #42"]) assert.ok(text.includes(label), label)
  assert.doesNotMatch(text, /git.example/)
})
