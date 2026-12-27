import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { gitRepo, run, tmp } from "../../tests/helpers/board-sync-world.ts"
import { withProbe } from "../lib/distribution/multi-mac-policy.ts"
import { withOutside } from "../lib/github/outside.ts"
import { issueAssessment } from "../lib/board/issues.ts"
import { publish, due, refreshStore } from "../lib/board/refresh-state.ts"
import { parseState } from "../lib/board/refresh-state.schema.ts"
import { Deferred, HOUR } from "../lib/github/refresh-budget.ts"
import { checkTargets, refresh } from "./board-refresh.ts"

const repo = "example/app"
const target = (n: number) => ({ key: repo + "#" + n, repo, number: n })
const targets = (...numbers: number[]) => new Map(numbers.map((n) => [target(n).key, target(n)]))
const pr = (n: number) => ({ value: { __typename: "PullRequest", number: n, state: "CLOSED", updatedAt: "v1", isDraft: false, headRefName: "feature" } })

const issue = (more = false) => ({
  value: {
    __typename: "Issue",
    number: 1,
    state: "OPEN",
    updatedAt: "v1",
    body: "<!-- orch-completion-checklist -->\n- [x] 완료",
    timelineItems: { nodes: [], totalCount: 30, pageInfo: { hasNextPage: more, endCursor: "cursor" } },
  },
})

const noop = () => {}

test("일부 조회가 실패하면 그 번호만 지난 성공 시각과 상태를 유지한다", async () => {
  const s = parseState()
  await checkTargets(s, targets(1, 2), "v1", [], async () => ({ data: { r0: pr(1), r1: pr(2) } }), noop)
  const old = s.results[repo + "#1"]
  await checkTargets(s, targets(1, 2), "v1", [], async () => ({ data: { r0: pr(1), r1: pr(2) }, errors: [{ path: ["r0", "value"] }] }), noop)
  assert.equal(s.results[repo + "#1"].status, "failed")
  assert.equal(s.results[repo + "#1"].at, old.at)
  assert.equal(s.results[repo + "#1"].last.state, "CLOSED")
  assert.equal(s.results[repo + "#2"].status, "ok")
})

test("남은 페이지부터 복구하고 한도에 막힌 뒷번호는 새 대상보다 먼저 읽는다", async () => {
  const state = parseState()
  let saved = ""
  let calls = 0
  await assert.rejects(
    checkTargets(
      state,
      targets(1),
      "rev",
      [],
      async () => {
        if (++calls === 3) throw new Deferred("중단")
        return { data: { r0: issue(true) } }
      },
      () => (saved = JSON.stringify(state)),
    ),
  )
  const s = parseState(saved)
  assert.equal(s.results[repo + "#1"].status, "deferred")
  const queries: string[] = []
  await checkTargets(
    s,
    targets(2, 1),
    new Map([
      [repo + "#1", "rev"],
      [repo + "#2", "changed"],
    ]),
    [],
    async (q) => {
      queries.push(q)
      return { data: { r0: queries.length === 1 ? issue() : pr(2) } }
    },
    noop,
  )
  assert.match(queries[0], /after:"cursor"/)
  assert.equal(s.results[repo + "#1"].last.checklist, true)
  assert.deepEqual(s.pending, [])
  const many = targets(...Array.from({ length: 31 }, (_, i) => i + 1))
  let first = true
  await assert.rejects(
    checkTargets(
      s,
      many,
      "rev",
      [],
      async () => {
        if (!first) throw new Deferred("시간")
        first = false
        return { data: Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["r" + i, pr(i + 1)])) }
      },
      noop,
    ),
  )
  assert.deepEqual(s.pending, [repo + "#31"])
  await checkTargets(
    s,
    many,
    "rev",
    [],
    async (q) => {
      assert.match(q, /number:31/)
      assert.doesNotMatch(q, /number:1\)/)
      return { data: { r0: pr(31), r1: pr(1) } }
    },
    noop,
  )
  assert.deepEqual(s.pending, [])
  assert.ok(Object.values(s.results).every((r) => r.status === "ok"))
})

test("매 회차 요청이 한 번만 허용돼도 요약 다음에는 상세 조회를 끝낸다", async () => {
  const s = parseState()
  let saved = ""
  let calls = 0
  await assert.rejects(
    checkTargets(
      s,
      targets(1),
      "rev",
      [],
      async () => {
        if (++calls > 1) throw new Deferred("중단")
        return { data: { r0: issue() } }
      },
      () => (saved = JSON.stringify(s)),
    ),
  )
  const resumed = parseState(saved)
  await checkTargets(
    resumed,
    targets(1),
    "rev",
    [],
    async (q) => {
      assert.match(q, /body/)
      return { data: { r0: issue() } }
    },
    noop,
  )
  assert.deepEqual(resumed.pending, [])
})

test("중단 중 새 머지 예약이 생기면 앞서 성공한 이슈도 다시 조사한다", async () => {
  const s = parseState()
  const key = repo + "#1"
  await checkTargets(s, targets(1), "rev", [], async () => ({ data: { r0: issue() } }), noop)
  s.pending = [repo + "#2"]
  const requests = [{ key, file: "issue-new.json" }]
  let count = 0
  await checkTargets(
    s,
    targets(1, 2),
    "rev",
    requests,
    async (q) => {
      count++
      return { data: q.includes("body") ? { r0: issue() } : { r0: pr(2), r1: issue() } }
    },
    noop,
  )
  assert.equal(count, 2)
  assert.equal(s.results[key].status, "ok")
})

test("연결이 바뀐 뒤 조회 실패가 나도 이전 상세 자료에 새 연결을 붙이지 않는다", async () => {
  const s = parseState()
  const read = async () => ({ data: { r0: issue() } })
  await checkTargets(s, targets(1), "old", [], read, noop)
  await checkTargets(s, targets(1), "new", [], async () => ({ data: { r0: null } }), noop)
  assert.equal(s.results[repo + "#1"].lastRevision, "old")
  let count = 0
  await checkTargets(
    s,
    targets(1),
    "new",
    [],
    async () => {
      count++
      return read()
    },
    noop,
  )
  assert.equal(count, 2)
  assert.equal(s.results[repo + "#1"].lastRevision, "new")
})

test("같은 완료 PR이 댓글로 갱신돼도 교차 참조와 본문에서 같은 근거를 얻는다", async () => {
  const state = parseState()
  const merged = {
    ...pr(2).value,
    state: "MERGED",
    repository: { nameWithOwner: repo },
    mergedAt: "2026-10-01T00:00:00Z",
    body: "<!-- orch-completes-issue -->\nhttps://github.com/example/app/issues/1",
  }
  const row = issue()
  row.value.timelineItems.nodes.push({ __typename: "CrossReferencedEvent", source: merged })
  const read = async () => ({ data: { r0: row, r1: { value: merged } } })
  await checkTargets(state, targets(1, 2), "rev", [], read, noop)
  const evidence = state.results[repo + "#1"].last.evidence
  assert.deepEqual(evidence, [repo + "#2@" + merged.mergedAt])
  merged.updatedAt = "v2"
  await checkTargets(state, targets(2), "rev", [], async () => ({ data: { r0: { value: merged } } }), noop)
  assert.deepEqual(state.results[repo + "#2"].last.evidence, evidence)
})

test("영수증 저장 전에 죽으면 미확인으로 남기고 거절이 확실할 때만 다시 보낸다", () => {
  const c = [{ key: "x", reason: "완료", revision: "1" }]
  const s = parseState()
  let saved = "",
    calls = 0
  assert.throws(() =>
    publish(
      s,
      c,
      "run",
      () => (saved = JSON.stringify(s)),
      () => {
        calls++
        throw new Error("중단")
      },
    ),
  )
  const recovered = parseState(saved)
  const send = () => {
    calls++
    return { ok: true, id: "receipt" }
  }
  publish(recovered, c, "run", noop, send)
  assert.equal(calls, 1)
  assert.deepEqual(recovered.candidates, c)
  assert.equal(Object.values(recovered.delivery)[0].status, "unknown")
  publish(recovered, c, "next", noop, () => ({ ok: false, error: "거절" }))
  publish(recovered, c, "next", noop, send)
  publish(recovered, c, "next", noop, send)
  assert.equal(calls, 2)
  assert.equal(Object.values(recovered.delivery)[1].receipt, "receipt")
})

function setup(items: unknown[]) {
  gitRepo()
  const dir = join(tmp, ".orch")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(tmp, "state.json"), "{}")
  const file = join(dir, "board.json")
  writeFileSync(file, JSON.stringify({ items }))
  return file
}

test("공유 보드의 회차 잠금은 같고 저장소별 같은 번호 PR과 자동 시작 시각은 분리한다", async () => {
  const guest = join(tmp, "guest")
  const file = setup([
    { id: "local", pr: 1, status: "done", "feature-repo": tmp },
    { id: "foreign", pr: 2, status: "done", "feature-repo": guest },
    { id: "remote", status: "done", workers: [{ dispatch: "another", worktree: "other", pr: 3 }] },
  ])
  mkdirSync(guest)
  const a = refreshStore(file, tmp, tmp)
  const b = refreshStore(file, guest, tmp)
  assert.equal(a.lock, b.lock)
  assert.notEqual(a.dir, b.dir)
  const result = await run([], {
    env: { ORCH_MACHINE_DIR: tmp },
    command: async () =>
      withProbe(
        () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
        () =>
          withOutside(
            {
              refreshPage(q) {
                if (q) {
                  assert.match(q, /number:1\)/)
                  assert.doesNotMatch(q, /number:[23]\)/)
                }
                return {
                  code: 0,
                  stdout: JSON.stringify(q ? { data: { r0: pr(1), rateLimit: { cost: 1 } } } : { resources: { graphql: { limit: 5000, remaining: 4500, reset: Date.now() / 1000 + 3600 } } }),
                  stderr: "",
                  timedOut: false,
                }
              },
            },
            async () => {
              const r = await refresh(tmp, file, true, false, Date.now() + 30000)
              assert.equal(r.error, undefined)
              return 0
            },
          ),
      ),
  })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(Object.keys(a.read().results), [repo + "#1"])
  assert.equal(b.read().auto, undefined)
})

test("수동 실행과 두 루프가 겹쳐도 한 번만 조회하고 확실한 중간 과정만 끝낸다", async () => {
  const file = setup([{ id: "a", title: "일", status: "doing", details: ["1. 남은 일", "중간 과정: PR #1 확인"] }])
  let calls = 0
  const result = await run([], {
    env: { ORCH_MACHINE_DIR: tmp },
    command: async () =>
      withProbe(
        () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
        () =>
          withOutside(
            {
              refreshPage(q) {
                if (q) calls++
                return {
                  code: 0,
                  stdout: JSON.stringify(q ? { data: { r0: pr(1), rateLimit: { cost: 1 } } } : { resources: { graphql: { limit: 5000, remaining: 4500, reset: Date.now() / 1000 + 3600 } } }),
                  stderr: "",
                  timedOut: false,
                }
              },
            },
            async () => {
              const results = await Promise.all([true, false, true].map((auto) => refresh(tmp, file, auto, false, Date.now() + 30000)))
              assert.equal(results[0].error, undefined)
              assert.equal(results.filter((r) => r.skipped).length, 2)
              const s = refreshStore(file, tmp).read()
              assert.equal(due(s, s.auto + HOUR - 1), false)
              assert.equal(due(s, s.auto + HOUR), true)
              return 0
            },
          ),
      ),
  })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(calls, 1)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[1].done, true)
})

for (const scenario of ["조회 거절", "조회 중 항목 변경", "연결 이슈 조회 실패"]) {
  test(scenario + " 때는 보드를 고치거나 후보를 보내지 않는다", async () => {
    const file = setup([{ id: "a", title: "일", status: "doing", details: ["1. 남은 일", "중간 과정: PR #1 확인"], issue: "https://github.com/example/app/issues/2" }])
    let expected = readFileSync(file, "utf8")
    let calls = 0
    const result = await run([], {
      env: { ORCH_MACHINE_DIR: tmp },
      command: async () =>
        withProbe(
          () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
          () =>
            withOutside(
              {
                refreshPage(q) {
                  const ok = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
                  if (!q) return ok({ resources: { graphql: { limit: 5000, remaining: 4500, reset: Date.now() / 1000 + 3600 } } })
                  calls++
                  if (scenario === "조회 거절") return { ...ok({}), code: 1, stderr: "HTTP 429" }
                  if (scenario === "조회 중 항목 변경") {
                    expected = expected.replace("남은 일", "바꾼 일")
                    writeFileSync(file, expected)
                  }
                  return ok({ data: { r0: pr(1), r1: null, rateLimit: { cost: 1 } }, errors: [{ path: ["r1"] }] })
                },
              },
              async () => {
                const r = await refresh(tmp, file, true, false, Date.now() + 30000)
                if (scenario === "연결 이슈 조회 실패") assert.equal(r.state.results["example/app#2"].status, "failed")
                else assert.ok(r.error)
                return 0
              },
            ),
        ),
    })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(calls, 1)
    assert.equal(readFileSync(file, "utf8"), expected)
    const state = refreshStore(file, tmp, tmp).read()
    assert.deepEqual(state.delivery, {})
    assert.deepEqual(state.candidates, [])
  })
}

test("이슈 판정만 반복하면 삭제 횟수와 인계를 그대로 두고 기존 닫기 사유를 따른다", async () => {
  const url = "https://github.com/example/app/issues/1"
  setup([])
  const result = await run([], {
    command: () => {
      const rec = { item: "a", issue: url, missing: 1, state: "linked", lastStatus: "doing", finalPr: null, mergedPrs: null }
      const data = { items: { a: rec }, closures: {}, baseline: {} }
      const check = () => issueAssessment(tmp, repo + "#1", data)?.decision?.reason
      assert.equal(check(), undefined)
      assert.equal(check(), undefined)
      assert.equal(rec.missing, 1)
      rec.missing = 2
      assert.equal(check(), "not planned")
      rec.lastStatus = "done"
      assert.equal(check(), "completed")
      rec.state = "handed-off"
      assert.equal(check(), undefined)
      return 0
    },
  })
  assert.equal(result.code, 0, result.stderr)
})
