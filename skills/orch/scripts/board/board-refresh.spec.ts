import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { mock, test } from "node:test"
import { git, gitRepo, run, tmp } from "../../tests/helpers/board-sync-world.ts"
import { beforeRead, moveFolder, moveFolderBack } from "../../tests/helpers/moved-folder.ts"
import { fixture, world, within, readOnly } from "../../tests/helpers/conditions-world.ts"
import { withProbe } from "../lib/distribution/multi-mac-policy.ts"
import { withOutside } from "../lib/github/outside.ts"
import { withRunAsync } from "../lib/proc.ts"
import { issueAssessment } from "../lib/board/issues.ts"
import { publish, due, questions, refreshStore } from "../lib/board/refresh-state.ts"
import { readSummary, saveSummary } from "../lib/board/refresh-summary.ts"
import { readRefreshRound } from "../lib/board/refresh-round.ts"
import { parseState } from "../lib/board/refresh-state.schema.ts"
import { Deferred, HOUR } from "../lib/github/refresh-budget.ts"
import { askLines, checkTargets, main, refresh } from "./board-refresh.ts"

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

test("보드 갱신은 호스트와 저장소가 다른 같은 번호의 PR 을 따로 확인하고 인증 실패를 알린다", async () => {
  const file = setup([
    { id: "local", status: "doing", details: ["1. [wait: PR #7 머지] 확인"] },
    { id: "linked", status: "doing", details: ["1. [wait: PR example/tools#7 머지] 설치 확인"] },
    { id: "enterprise", status: "doing", details: ["1. https://git.example.com/example/tools/pull/7 검토"] },
    { id: "missing", status: "doing", "request-to": "other", details: ["1. [wait: PR #7 머지] 결과 확인"] },
    { id: "undone", status: "doing", "auto-undone": "7", details: ["1. [wait: PR github.com/example/app#7 머지] 되돌린 결과 확인"] },
  ])
  git(tmp, "remote", "add", "origin", "https://github.com/example/app.git")
  const seen: [string, string][] = []
  const result = await run([], {
    command: async () => {
      const refreshPage = (q: string | null, _cwd: string, _timeout: number, host: string, hostLoginOnly?: boolean) => {
        const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
        if (host === "git.example.com") {
          assert.equal(hostLoginOnly, true)
          return { code: 1, stdout: "", stderr: "run gh auth login", timedOut: false }
        }
        if (q === null) return ok({ resources: { graphql: { limit: 5000, remaining: 5000, reset: Date.now() / 1000 + 100 } } })
        const name = /name:"([^"]+)"/.exec(q)?.[1] ?? ""
        if (q.includes("pullRequest(number:")) assert.doesNotMatch(q, /name:"app"/)
        seen.push([host, name])
        const value = { ...pr(7).value, state: name === "tools" ? "MERGED" : "OPEN" }
        return ok({ data: { r0: { value }, rateLimit: { cost: 1 } } })
      }
      return withProbe(
        () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
        () => withOutside({ refreshPage }, () => main(["--ask", "--dry-run"])),
      )
    },
  })
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(seen.sort(), [
    ["github.com", "app"],
    ["github.com", "tools"],
  ])
  assert.match(result.stdout, /PR github.com\/example\/tools#7 머지됨/)
  assert.match(result.stdout, /git.example.com\/example\/tools#7: PR 조회 실패.*인증/)
  assert.match(result.stdout, /missing 1번: PR 저장소를 모름/)
  assert.doesNotMatch(result.stdout, /linked 풀리지 않는 대기/)
  assert.match(readFileSync(file, "utf8"), /\[wait: PR example\/tools#7 머지\] 설치 확인/)
})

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
  assert.equal(readRefreshRound(b), null)
  assert.equal(readRefreshRound(a)?.phase, "finished")
})

test("두 창이 겹치고 보드 항목 반영이 거절되면 같은 실패 사유와 이전 성공 시각을 본다", async (t) => {
  const file = setup([interim(1)])
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const done = await onOrigin("https://github.com/example/app.git", async () => {
    const previous = saveSummary(tmp, null, { round: "prior" })
    t.mock.timers.tick(1000)
    const start = () => refresh(tmp, file, false, false, Date.now() + 30000)
    // 조회 뒤 반영 단계로 넘어갈 때 다른 창이 보드 항목을 고친다.
    const [owner, joined] = await beforeRead(
      join(refreshStore(file, tmp).dir, "round.json"),
      () => writeFileSync(file, JSON.stringify({ items: [{ ...interim(1), title: "수정한 일" }] })),
      () => Promise.all([start(), start()]),
      2,
      "lstatSync",
    )
    assert.equal(owner.applied.failed.length, 1)
    assert.deepEqual(joined.sync, owner.sync)
    const summary = readSummary(tmp)
    assert.match(owner.sync.error, /항목이 바뀌어/)
    assert.equal(summary.error, owner.sync.error)
    assert.deepEqual(summary, joined.sync.summary)
    assert.equal(summary.success, previous.success)
    assert.notEqual(summary.at, previous.at)
  })
  assert.equal(done.code, 0, done.stderr)
})

test("동기화 도중 들어온 화면이 같은 회차를 읽고 대조 알림은 한 번만 보낸다", async () => {
  const f = fixture()
  const w = world({ run: "run_main", prs: { 9: { body: "조건 하나를 끝내고 테스트를 추가했다" } } })
  await within(f, w, async () => {
    const store = refreshStore(f.board, f.repo)
    let joined, active
    w.onAnswer = () => {
      if (joined) return
      active = readRefreshRound(store)
      joined = refresh(f.repo, f.board, false, false, Date.now() + 30000)
    }
    const owner = await refresh(f.repo, f.board, true, false, Date.now() + 30000)
    assert.equal(active.phase, "conditions")
    assert.equal(active.id, owner.sync.id)
    assert.deepEqual((await joined).sync, owner.sync)
    assert.equal(w.notices.length, 1)
    readOnly(f, w)
  })
})

test("조회 기록이 깨져도 두 화면이 앞선 성공 대신 이번 실패를 보고 중단 뒤 다시 시작한다", async () => {
  const f = fixture()
  const w = world()
  await within(f, w, async () => {
    const store = refreshStore(f.board, f.repo)
    const start = () => refresh(f.repo, f.board, false, false, Date.now() + 30000)
    const first = await start()
    const state = store.read()
    await refresh(f.repo, f.board, false, true, Date.now() + 30000)
    assert.deepEqual(readRefreshRound(store), first.sync)
    writeFileSync(join(store.dir, "state.json"), "{")
    const [owner, other] = await Promise.allSettled([start(), start()])
    assert.equal(owner.status, "rejected")
    const failed = readRefreshRound(store)
    assert.ok(failed.error)
    assert.notEqual(failed.id, first.sync.id)
    assert.equal(failed.summary.round, failed.id)
    assert.deepEqual(other.value.sync, failed)
    store.save(state)
    writeFileSync(join(store.dir, "round.json"), JSON.stringify({ id: "stopped", phase: "reading", deadline: Date.now() - 1, start: Date.now() - 30000, missed: [] }))
    assert.equal(readRefreshRound(store).phase, "interrupted")
    const recovered = await start()
    assert.notEqual(recovered.sync.id, "stopped")
    assert.equal(recovered.sync.phase, "finished")
    assert.equal(recovered.sync.error, undefined)
    readOnly(f, w)
  })
})

test("두 화면과 예약 실행이 같은 진행과 요약을 읽고 중간 과정을 한 번만 끝낸다", async () => {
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
              const results = await Promise.all([true, false, false].map((auto) => refresh(tmp, file, auto, false, Date.now() + 30000)))
              assert.equal(results[0].error, undefined)
              assert.equal(results.filter((r) => r.skipped).length, 2)
              const saved = readRefreshRound(refreshStore(file, tmp))
              assert.equal(saved.phase, "finished")
              assert.equal(saved.summary.round, saved.id)
              for (const r of results) assert.deepEqual(r.sync, saved)
              assert.equal(results.filter((r) => r.applied?.fixes.length).length, 1)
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
    // 거절당하지 않으면 PR, 이슈 뒤에 Project 칸을 따로 한 번 더 읽는다
    assert.equal(calls, scenario === "조회 거절" ? 1 : 2)
    assert.equal(readFileSync(file, "utf8"), expected)
    const state = refreshStore(file, tmp, tmp).read()
    assert.deepEqual(state.delivery, {})
    assert.deepEqual(state.candidates, [])
  })
}

type Answer = (numbers: number[], query: string) => unknown

// 회차마다 한 시간씩 시계를 옮긴다. limit 의 1% 가 한 회차에 쓸 수 있는 점수다
async function rounds(
  file: string,
  limit: number,
  answers: Answer[],
  check: (round: number, result: Awaited<ReturnType<typeof refresh>>, asked: number[][]) => void,
  // 업무 연결기의 CLI 를 대신한다
  cli: Parameters<typeof withRunAsync>[0] = async () => assert.fail("업무 CLI 를 부르지 않는다"),
) {
  mock.timers.enable({ apis: ["Date"], now: Date.now() })
  try {
    const result = await run([], {
      env: { ORCH_MACHINE_DIR: tmp },
      command: async () => {
        for (const [i, answer] of answers.entries()) {
          const asked: number[][] = []
          const refreshPage = (q: string | null) => {
            if (!q) return { code: 0, stdout: JSON.stringify({ resources: { graphql: { limit, remaining: limit, reset: Date.now() / 1000 + 3600 } } }), stderr: "", timedOut: false }
            const numbers = [...q.matchAll(/number:(\d+)\)/g)].map((m) => Number(m[1]))
            asked.push(numbers)
            const data = answer(numbers, q)
            if (!data) return { code: 1, stdout: "", stderr: "HTTP 502", timedOut: false }
            if ("errors" in (data as object)) return { code: 1, stdout: JSON.stringify(data), stderr: "", timedOut: false }
            return { code: 0, stdout: JSON.stringify({ data: { ...data, rateLimit: { cost: 1 } } }), stderr: "", timedOut: false }
          }
          const r = await withRunAsync(cli, () =>
            withProbe(
              () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
              () => withOutside({ refreshPage }, () => refresh(tmp, file, true, false, Date.now() + 30000)),
            ),
          )
          check(i + 1, r, asked)
          mock.timers.tick(i === 0 ? 10 * 24 * HOUR : HOUR)
        }
        return 0
      },
    })
    assert.equal(result.code, 0, result.stderr)
  } finally {
    mock.timers.reset()
  }
}

// 시계를 직접 옮기며 회차를 하나씩 부른다. timeLeft 가 판정과 업무에 남길 시간보다 짧으면 GitHub 조회를 시작하지 못한다
async function withMockedRounds(file: string, scenario: (round: (timeLeft: number, cli: Parameters<typeof withRunAsync>[0]) => ReturnType<typeof refresh>) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: Date.now() })
  try {
    const result = await run([], {
      env: { ORCH_MACHINE_DIR: tmp },
      command: async () => {
        await scenario((timeLeft, cli) =>
          withRunAsync(cli, () =>
            withProbe(
              () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
              () => withOutside({ refreshPage: () => assert.fail("GitHub 를 부르지 않는다") }, () => refresh(tmp, file, true, false, Date.now() + timeLeft)),
            ),
          ),
        )
        return 0
      },
    })
    assert.equal(result.code, 0, result.stderr)
  } finally {
    mock.timers.reset()
  }
}

const interimDone = (file: string) => JSON.parse(readFileSync(file, "utf8")).items.map((item) => !!item.details[1].done)
const interim = (n: number) => ({ id: "item-" + n, title: "일", status: "doing", details: ["1. 남은 일", "중간 과정: PR #" + n + " 확인"] })
const plainIssue = (n: number) => ({ value: { ...issue().value, number: n, body: "할 일" } })

for (const state of ["OPEN", "CLOSED"]) {
  test("끊긴 회차를 열흘 뒤 이어도 PR 을 다시 읽어 지금 " + (state === "OPEN" ? "열려 있으면 줄을 그대로 둔다" : "닫혀 있으면 줄을 끝낸다"), async () => {
    const file = setup([{ ...interim(1), issue: "https://github.com/example/app/issues/2" }])
    const now = { value: { ...pr(1).value, state, updatedAt: "v2" } }
    const reply = (one: unknown, numbers: number[]) => Object.fromEntries(numbers.map((n, i) => ["r" + i, n === 1 ? one : plainIssue(n)]))
    await rounds(file, 5000, [(numbers, q) => (q.includes("body") ? null : reply(pr(1), numbers)), (numbers) => reply(now, numbers)], (round, r, asked) => {
      assert.equal(!!r.error, round === 1)
      if (round === 2) assert.ok(asked.flat().includes(1))
      assert.deepEqual(interimDone(file), [round === 2 && state === "CLOSED"])
    })
  })
}

test("한 회차에 다 읽지 못하는 보드도 예산을 지키며 이번에 읽은 항목부터 고쳐 몇 회차 안에 끝낸다", async () => {
  const file = setup(Array.from({ length: 95 }, (_, i) => interim(i + 1)))
  const all: Answer = (numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, pr(n)]))
  const done: number[] = []
  await rounds(file, 300, [all, all, all], (_, r, asked) => {
    assert.ok(asked.length <= 2)
    const flags = interimDone(file)
    const before = done.at(-1) ?? 0
    done.push(flags.filter(Boolean).length)
    // 이번에 읽지 않은 항목은 고치지 않는다
    assert.ok(done.at(-1) - before <= new Set(asked.flat()).size)
  })
  assert.deepEqual(done, [60, 95, 95])
  assert.deepEqual(refreshStore(file, tmp, tmp).read().pending, [])
})

test("한 회차에 한 번만 조회할 수 있어도 PR 과 이슈가 함께 걸린 항목을 끝낸다", async () => {
  const file = setup([{ ...interim(1), issue: "https://github.com/example/app/issues/2" }])
  const both: Answer = (numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, n === 1 ? pr(1) : plainIssue(n)]))
  const done: boolean[] = []
  await rounds(file, 200, [both, both, both], (_, r, asked) => {
    assert.equal(asked.length, 1)
    done.push(interimDone(file)[0])
  })
  assert.deepEqual(done, [false, true, true])
})

test("이슈를 완료한다고 적은 PR 을 다시 읽지 못하면 후보를 미루고 둘 다 읽은 회차에 한 번에 낸다", async () => {
  const opened = Array.from({ length: 29 }, (_, i) => interim(i + 2))
  const file = setup([
    { id: "one", title: "일", pr: 1, status: "done", "feature-repo": tmp },
    { id: "x", title: "일", status: "doing", details: ["1. 남은 일"], issue: "https://github.com/example/app/issues/99" },
    ...opened,
  ])
  const merged = {
    ...pr(1).value,
    state: "MERGED",
    mergedAt: "2026-10-01T00:00:00Z",
    body: "<!-- orch-completes-issue -->\nhttps://github.com/example/app/issues/99",
  }
  const one = (n: number) => (n === 1 ? { value: merged } : n === 99 ? { value: { ...issue().value, number: 99 } } : { value: { ...pr(n).value, state: "OPEN" } })
  const all: Answer = (numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, one(n)]))
  const reasons: (string | undefined)[] = []
  await rounds(file, 300, [all, (numbers, q) => (numbers.includes(1) ? null : all(numbers, q)), all], (round, r, asked) => {
    if (round === 2) assert.deepEqual(asked, [[99, 1]])
    const state = refreshStore(file, tmp, tmp).read()
    reasons.push(state.candidates.find((c) => c.key === repo + "#99")?.reason)
    if (round === 2) assert.deepEqual([...state.pending].sort(), [repo + "#1", repo + "#99", repo + "#99/project"])
  })
  assert.deepEqual(reasons.slice(0, 2), [undefined, undefined])
  assert.match(reasons[2], /example\/app#1@.*완료 목록/)
})

for (const count of [16, 20, 25, 46]) {
  test("항목 " + count + "개에 PR 과 열린 이슈가 하나씩 걸리고 한 회차에 한 번만 조회할 수 있어도 모두 고친다", async () => {
    const items = Array.from({ length: count }, (_, i) => ({ ...interim(i + 1), issue: "https://github.com/example/app/issues/" + (i + 101) }))
    const file = setup(items)
    const both: Answer = (numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, n > 100 ? plainIssue(n) : pr(n)]))
    await rounds(
      file,
      200,
      Array.from({ length: 10 }, () => both),
      (_, r, asked) => assert.ok(asked.length <= 1),
    )
    assert.equal(interimDone(file).filter(Boolean).length, count)
  })
}

test("알린 이슈 후보는 근거 PR 을 읽지 못한 회차에도 마지막 확인 시각과 함께 남고 질문에서는 빠진다", async () => {
  const file = setup([
    { id: "one", title: "일", pr: 1, status: "done", "feature-repo": tmp },
    { id: "x", title: "일", status: "doing", details: ["1. 남은 일"], issue: "https://github.com/example/app/issues/99" },
  ])
  const merged = {
    ...pr(1).value,
    state: "MERGED",
    mergedAt: "2026-10-01T00:00:00Z",
    body: "<!-- orch-completes-issue -->\nhttps://github.com/example/app/issues/99",
  }
  const all: Answer = (numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, n === 1 ? { value: merged } : { value: { ...issue().value, number: n } }]))
  const lost: Answer = (numbers, q) => Object.fromEntries(Object.entries(all(numbers, q)).map(([k, v], i) => [k, numbers[i] === 1 ? null : v]))
  const listed: [boolean, boolean][] = []
  const confirmed: number[] = []
  await rounds(file, 5000, [all, lost, all], () => {
    const state = refreshStore(file, tmp, tmp).read()
    const has = (rows: { key: string }[]) => rows.some((c) => c.key === repo + "#99")
    listed.push([has(state.candidates), has(questions(state, Date.now()).ask)])
    confirmed.push(state.candidates.find((c) => c.key === repo + "#99")!.at!)
  })
  assert.deepEqual(listed, [
    [true, true],
    [true, false],
    [true, true],
  ])
  assert.equal(confirmed[1], confirmed[0])
  assert.ok(confirmed[2] > confirmed[0])
})

test("앞 회차부터 이어 읽은 브랜치는 이번 회차에 읽은 것으로 치지 않는다", async () => {
  const s = parseState()
  const branch = new Map([["b", { key: "b", repo, branch: "feature" }]])
  const page = (more: boolean, n: number) => ({
    data: { r0: { value: { totalCount: 2, pageInfo: { hasNextPage: more, endCursor: "c" }, nodes: [{ number: n, state: "OPEN", headRefName: "feature" }] } } },
  })
  let calls = 0
  const cut = async () => {
    if (++calls > 1) throw new Deferred("시간")
    return page(true, 1)
  }
  await assert.rejects(checkTargets(s, branch, "rev", [], cut, noop))
  const fresh = new Set<string>()
  await checkTargets(s, branch, "rev", [], async () => page(false, 2), noop, fresh)
  assert.equal(s.results.b.status, "ok")
  assert.equal(fresh.size, 0)
  calls = 0
  await checkTargets(s, branch, "rev", [], async () => page(++calls === 1, calls), noop, fresh)
  assert.deepEqual([...fresh], ["b"])
})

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

// 이슈마다 Project 하나에 놓인 칸을 답한다. column 이 null 이면 칸이 비어 있다
const card = (number: number, column: string | null, options = ["Todo", "Done"]) => ({
  value: {
    number,
    projectItems: {
      totalCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          project: { url: "https://github.com/orgs/example/projects/1", closed: false, field: { options: options.map((name) => ({ name })) } },
          fieldValueByName: column === null ? null : { name: column },
        },
      ],
    },
  },
})

const linked = (n: number, status: string) => ({ id: "item-" + n, title: "일", status, details: ["1. 남은 일"], issue: "https://github.com/example/app/issues/" + n })

const projectAnswer =
  (cards: (n: number) => unknown): Answer =>
  (numbers, q) =>
    Object.fromEntries(numbers.map((n, i) => ["r" + i, q.includes("projectItems") ? cards(n) : plainIssue(n)]))

test("보드와 Project 칸이 다르면 어느 쪽이 먼저 끝났든 후보로 내고 보드와 칸은 옮기지 않는다", async () => {
  const file = setup([linked(1, "done"), linked(2, "doing"), linked(3, "done"), linked(4, "doing"), linked(5, "done")])
  const before = readFileSync(file, "utf8")
  const columns = new Map([
    [1, "In Progress"],
    [2, "Done"],
    [3, "done"],
    [4, "Todo"],
    [5, null],
  ])
  await rounds(file, 5000, [projectAnswer((n) => card(n, columns.get(n)!))], (_, r) => {
    assert.equal(r.error, undefined)
    const found = r.state.candidates.map((c) => [c.key, c.reason.split(",")[0]])
    assert.deepEqual(found, [
      [repo + "#1/project", "보드는 끝났지만 Project 는 끝난 칸이 아니다(현재 In Progress)"],
      [repo + "#2/project", "Project 칸은 Done 인데 보드 항목이 열려 있다: item-2"],
      [repo + "#5/project", "보드는 끝났지만 Project 는 끝난 칸이 아니다(현재 칸 없음)"],
    ])
  })
  assert.equal(readFileSync(file, "utf8"), before)
})

test("Status 칸에 Done 이 없는 Project 는 조회 미지원으로 남기고 실패로 세지 않는다", async () => {
  const file = setup([linked(1, "done")])
  await rounds(file, 5000, [projectAnswer((n) => card(n, "확인", ["대기", "확인"]))], (_, r) => {
    assert.equal(r.error, undefined)
    assert.equal(r.state.results[repo + "#1/project"].status, "unsupported")
    assert.match(r.state.results[repo + "#1/project"].reason, /조회 미지원/)
    assert.deepEqual(r.state.candidates, [])
  })
})

test("Project 조회가 거절돼도 같은 회차의 PR 대조는 보드를 고치고 Project 는 그 대상만 실패로 남긴다", async () => {
  const file = setup([{ ...interim(1), issue: "https://github.com/example/app/issues/2" }])
  // 권한이 없으면 GitHub 는 data 없이 오류만 돌려준다
  const github =
    (refused: unknown): Answer =>
    (numbers, q) =>
      q.includes("projectItems") ? refused : Object.fromEntries(numbers.map((n, i) => ["r" + i, n === 1 ? pr(1) : plainIssue(n)]))
  const reasons: string[] = []
  await rounds(file, 5000, [github({ errors: [{ type: "INSUFFICIENT_SCOPES", message: "scopes" }] }), github(null)], (_, r) => {
    assert.equal(r.error, undefined)
    assert.equal(r.state.results[repo + "#2/project"].status, "failed")
    reasons.push(r.state.results[repo + "#2/project"].reason)
  })
  assert.match(reasons[0], /read:project/)
  // 권한이 아닌 실패에는 권한을 고치라고 하지 않는다
  assert.doesNotMatch(reasons[1], /read:project/)
  assert.deepEqual(interimDone(file), [true])
})

test("공유 보드의 다른 저장소 항목이 같은 이슈와 업무를 열어 두고 있으면 보드가 끝났다고 보지 않는다", async () => {
  const guest = join(tmp, "guest")
  const shared = { issue: "https://github.com/example/app/issues/1", task: taskUrl(1) }
  const file = setup([
    { ...linked(1, "done"), ...shared, "feature-repo": tmp },
    { ...linked(1, "doing"), ...shared, id: "guest-item", "feature-repo": guest },
  ])
  mkdirSync(guest)
  dooray(file)
  await rounds(
    file,
    5000,
    [projectAnswer((n) => card(n, "Todo"))],
    (_, r) => assert.deepEqual(r.state.candidates, []),
    async () => ({ code: 0, timedOut: false, stdout: JSON.stringify({ workflowClass: "working" }), stderr: "" }),
  )
})

test("GitHub 조회를 시작하지 못해도 업무 차이를 내고 10분 뒤에는 업무를 다시 부르지 않은 채 후보를 남긴다", async () => {
  const items = [interim(1), task(2, "done")]
  const file = setup(items)
  dooray(file)
  let calls = 0
  await withMockedRounds(file, async (round) => {
    const r = await round(8000, async () => {
      calls++
      return { code: 0, timedOut: false, stdout: JSON.stringify({ workflowClass: "working" }), stderr: "" }
    })
    assert.match(r.error!, /시한/)
    assert.deepEqual(
      r.state.candidates.map((c) => c.key),
      ["task:dooray:2"],
    )
    mock.timers.tick(600000)
    // 그 사이 보드가 바뀌어도 읽지 않은 업무의 후보를 지우지 않는다
    writeFileSync(file, JSON.stringify({ items: [...items, { ...task(2, "doing"), id: "more" }] }))
    const next = await round(8000, async () => assert.fail("방금 읽은 업무는 다시 부르지 않는다"))
    assert.deepEqual(
      next.state.candidates.map((c) => c.key),
      ["task:dooray:2"],
    )
  })
  assert.equal(calls, 1)
})

test("GitHub 조회가 실패한 회차에서 보드가 바뀌면 업무 후보를 저장하지 않는다", async () => {
  const file = setup([interim(1), task(2, "done")])
  dooray(file)
  const changed: Answer = () => {
    writeFileSync(file, JSON.stringify({ items: [interim(1), task(2, "doing")] }))
    return null
  }
  await rounds(
    file,
    5000,
    [changed],
    (_, r) => {
      assert.match(r.error!, /GitHub 응답/)
      assert.deepEqual(r.state.candidates, [])
      assert.equal(r.state.tasks["task:dooray:2"].status, "ok")
    },
    async () => ({ code: 0, timedOut: false, stdout: JSON.stringify({ workflowClass: "working" }), stderr: "" }),
  )
})

const taskUrl = (n: number) => "https://example.dooray.com/project/tasks/" + n
const task = (n: number, status: string) => ({ id: "item-" + n, title: "일", status, details: ["1. 남은 일"], task: taskUrl(n) })

function dooray(file: string, config: Record<string, unknown> = { adapter: "dooray", web_url: "https://example.dooray.com", project: "proj" }) {
  writeFileSync(join(file, "..", "config.json"), JSON.stringify({ board: { task: config } }))
}

// 업무마다 workflowClass 를 답한다. 숫자는 dooray 의 종료 코드다. 부른 인자를 calls 에 남긴다
const tasksRounds = (file: string, count: number, answer: (id: string) => string | number, check: Parameters<typeof rounds>[3], calls: string[][] = []) =>
  rounds(
    file,
    5000,
    Array.from({ length: count }, () => () => ({})),
    check,
    async (args) => {
      calls.push(args.slice(3))
      const found = answer(args.at(-1)!)
      return typeof found === "number"
        ? { code: found, timedOut: false, stdout: "", stderr: "실패" }
        : { code: 0, timedOut: false, stdout: JSON.stringify({ id: "1", workflowClass: found, updatedAt: "v1" }), stderr: "" }
    },
  )

test("주소만 아는 업무는 보드가 먼저 끝났든 업무가 먼저 끝났든 차이를 후보로 내고 보드는 고치지 않는다", async () => {
  const file = setup([task(1, "done"), task(2, "doing"), task(3, "done"), task(4, "doing")])
  dooray(file)
  const before = readFileSync(file, "utf8")
  const state = new Map([
    ["1", "working"],
    ["2", "closed"],
    ["3", "closed"],
    ["4", "working"],
  ])
  const calls: string[][] = []
  await tasksRounds(
    file,
    1,
    (id) => state.get(id)!,
    (_, r) => {
      assert.equal(r.error, undefined)
      assert.deepEqual(
        r.state.candidates.map((c) => [c.key, c.reason]),
        [
          ["task:dooray:1", "보드는 끝났지만 업무가 열려 있다, " + taskUrl(1)],
          ["task:dooray:2", "업무는 끝났는데 보드 항목이 열려 있다: item-2, " + taskUrl(2)],
        ],
      )
    },
    calls,
  )
  assert.deepEqual(calls[0], ["get", "--id", "1"])
  assert.equal(readFileSync(file, "utf8"), before)
})

test("업무 번호만 있는 항목은 프로젝트와 번호로 읽고 같은 업무의 항목이 하나라도 열려 있으면 끝났다고 보지 않는다", async () => {
  const file = setup([
    { id: "a", title: "일", status: "done", "task-ref": "7" },
    { id: "b", title: "일", status: "doing", details: ["1. 남은 일"], "task-ref": "7" },
  ])
  dooray(file)
  const calls: string[][] = []
  await tasksRounds(
    file,
    1,
    () => "working",
    (_, r) => assert.deepEqual(r.state.candidates, []),
    calls,
  )
  assert.deepEqual(calls, [["get", "proj", "7"]])
})

test("조회할 수 없는 연결은 조회 미지원으로 남기고 실패로 세지 않는다", async () => {
  const file = setup([task(1, "done"), { id: "other", title: "일", status: "done", task: "https://tracker.example.com/9" }])
  dooray(file, { adapter: "url-template", url: "https://tracker.example.com/{number}" })
  await tasksRounds(
    file,
    1,
    () => assert.fail("조회하지 않는다"),
    (_, r) => {
      assert.equal(r.error, undefined)
      assert.deepEqual(
        Object.values(r.state.tasks).map((t) => [t.status, t.reason]),
        [
          ["unsupported", "조회 미지원"],
          ["unsupported", "조회 미지원"],
        ],
      )
      assert.deepEqual(r.state.candidates, [])
    },
  )
})

test("연결기 로그인이 풀리면 업무만 미루고 GitHub 대조는 보드를 고친다", async () => {
  const file = setup([interim(1), task(2, "done"), task(3, "done")])
  dooray(file)
  const calls: string[][] = []
  await rounds(
    file,
    5000,
    [(numbers) => Object.fromEntries(numbers.map((n, i) => ["r" + i, pr(n)]))],
    (_, r) => {
      assert.equal(r.error, undefined)
      assert.deepEqual(
        Object.values(r.state.tasks).map((t) => t.status),
        ["deferred", "deferred"],
      )
      assert.match(r.state.tasks["task:dooray:3"].reason, /연결기를 쓸 수 없다/)
      assert.deepEqual(r.state.candidates, [])
    },
    async (args) => {
      calls.push(args)
      return { code: 2, timedOut: false, stdout: "", stderr: "세션이 끝났다" }
    },
  )
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).items[0].details[1].done, true)
})

test("업무 하나가 없으면 그 업무만 실패로 남기고 회차 상한에 밀린 업무는 다음 회차에 먼저 읽는다", async () => {
  const file = setup(Array.from({ length: 12 }, (_, i) => task(i + 1, "doing")))
  dooray(file)
  const calls: string[][] = []
  await tasksRounds(
    file,
    2,
    (id) => (id === "1" ? 44 : "closed"),
    (round, r) => {
      assert.equal(r.error, undefined)
      assert.equal(calls.length, round * 10)
      assert.equal(r.state.tasks["task:dooray:1"].status, "failed")
      // 첫 회차에 밀린 업무는 결과가 없어 후보도 없다
      assert.equal(r.state.tasks["task:dooray:12"].status, round === 1 ? "deferred" : "ok")
    },
    calls,
  )
  assert.deepEqual(
    calls.slice(10, 12).map((c) => c.at(-1)),
    ["11", "12"],
  )
})

// 회차를 하나씩 부르고 시계는 시나리오가 직접 옮긴다. answer 가 null 이면 GitHub 를 부르면 안 되고, "429" 는 GitHub 의 거절이다
type Round = (
  answer: ((numbers: number[], query: string) => unknown) | null,
  opts?: { ask?: boolean; timeLeft?: number; cli?: Parameters<typeof withRunAsync>[0]; command?: string[] },
  // command 를 주면 refresh 대신 그 인자로 명령 진입점을 부른다. 그때 result 는 종료 코드다
) => Promise<{ result: Awaited<ReturnType<typeof refresh>>; asked: number[] }>

async function session(file: string, scenario: (round: Round) => Promise<void>) {
  mock.timers.enable({ apis: ["Date"], now: Date.now() })
  try {
    const done = await run([], {
      env: { ORCH_MACHINE_DIR: tmp },
      command: async () => {
        await scenario(async (answer, { ask = false, timeLeft = 30000, cli = async () => assert.fail("업무 CLI 를 부르지 않는다"), command } = {}) => {
          const asked: number[] = []
          const refreshPage = (q: string | null) => {
            const ok = (data: unknown) => ({ code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false })
            if (!q) return ok({ resources: { graphql: { limit: 5000, remaining: 5000, reset: Date.now() / 1000 + 3600 } } })
            assert.ok(answer, "GitHub 를 다시 부르지 않는다")
            const numbers = [...q.matchAll(/number:(\d+)\)/g)].map((m) => Number(m[1]))
            if (!q.includes("projectItems")) asked.push(...numbers)
            const data = answer(numbers, q)
            if (data === "429") return { code: 1, stdout: "", stderr: "HTTP 429", timedOut: false }
            return ok({ data: { ...(data as object), rateLimit: { cost: 1 } } })
          }
          const result = await withRunAsync(cli, () =>
            withProbe(
              () => ({ status: 0, stdout: "https://github.com/example/app.git" }),
              () => withOutside({ refreshPage }, () => (command ? main(command) : refresh(tmp, file, false, false, Date.now() + timeLeft, ask))),
            ),
          )
          // 열린 이슈는 요약 뒤에 상세를 읽어 같은 번호를 두 번 묻는다
          return { result: result as Awaited<ReturnType<typeof refresh>>, asked: [...new Set(asked)] }
        })
        return 0
      },
    })
    assert.equal(done.code, 0, done.stderr)
  } finally {
    mock.timers.reset()
  }
}

// 이슈마다 완료 목록이 다 체크돼 있어 후보가 하나씩 나온다. lost 의 번호는 읽지 못한다
const completed =
  (lost: number[] = []) =>
  (numbers: number[], q: string) =>
    Object.fromEntries(numbers.map((n, i) => ["r" + i, lost.includes(n) ? null : q.includes("projectItems") ? card(n, "Todo") : { value: { ...issue().value, number: n } }]))

const lines = (file: string) => askLines(refreshStore(file, tmp, tmp).read(), Date.now())
const starts = (file: string) => lines(file).map((line) => line.split(" ").slice(0, 2).join(" "))

test("q 는 결과가 없으면 읽고, 한 시간 안에는 다시 읽지 않고, 한 시간이 되면 다시 읽는다", async () => {
  const file = setup([linked(101, "doing")])
  await session(file, async (round) => {
    assert.deepEqual((await round(completed(), { ask: true })).asked, [101])
    assert.deepEqual(starts(file).slice(1), ["후보 " + repo + "#101"])
    mock.timers.tick(HOUR - 1)
    await round(null, { ask: true })
    assert.deepEqual(starts(file).slice(1), ["후보 " + repo + "#101"])
    mock.timers.tick(1)
    assert.deepEqual((await round(completed(), { ask: true })).asked, [101])
    assert.deepEqual(starts(file).slice(1), ["후보 " + repo + "#101"])
  })
})

test("q 의 출력은 GitHub 를 다시 부르지 않고 네 묶음 보고를 먼저 낸 뒤 물을 후보를 낸다", async () => {
  const file = setup([linked(101, "doing")])
  await session(file, async (round) => {
    await round(completed())
    const printed: string[] = []
    const log = mock.method(console, "log", (line: string) => void printed.push(line))
    try {
      await round(null, { command: ["--ask", "--dry-run", "--repo", tmp] })
    } finally {
      log.mock.restore()
    }
    const out = printed.join("\n")
    for (const section of ["BOARD-AUDIT ", "사용자가 할 것 ", "막고 있는 것 ", "진행 중 1", "정리할 것 "]) assert.ok(out.includes(section), section + "\n" + out)
    assert.ok(out.indexOf("BOARD-AUDIT ") < out.indexOf("BOARD-ASK 물을 후보 1"), out)
  })
})

test("q 는 조회에 실패한 대상만 다시 읽고, 또 실패하면 이유와 마지막 상태를 보이며 질문에서 뺀다", async () => {
  const file = setup([linked(101, "doing"), linked(102, "doing")])
  await session(file, async (round) => {
    await round(completed())
    mock.timers.tick(HOUR)
    const store = refreshStore(file, tmp, tmp)
    const last = store.read().results[repo + "#102"].at
    await round(completed([102]))
    const missed = readRefreshRound(store).missed.find((row) => row.key === repo + "#102")
    assert.equal(missed.status, "failed")
    assert.equal(missed.at, last)
    mock.timers.tick(60000)
    assert.deepEqual((await round(completed([102]), { ask: true })).asked, [102])
    const out = lines(file)
    assert.equal(out[0], "BOARD-ASK 물을 후보 1, 뺀 후보 1, 읽지 못한 대상 2")
    assert.match(out[1], /^후보 example\/app#101 /)
    assert.match(out[2], /^뺌 example\/app#102 .* · 마지막 확인 \d{4}\. /)
    assert.match(
      out.find((line) => line.startsWith("미확인 " + repo + "#102 "))!,
      /대상 조회 실패 · 마지막 상태 OPEN \d{4}\. /,
    )
    // 연결이 끊긴 항목의 후보는 남기지 않는다
    writeFileSync(file, JSON.stringify({ items: [linked(101, "doing")] }))
    mock.timers.tick(HOUR)
    await round(completed(), { ask: true })
    assert.deepEqual(
      refreshStore(file, tmp, tmp)
        .read()
        .candidates.map((c) => c.key),
      [repo + "#101"],
    )
  })
})

test("조회가 거절된 회차에도 보드에서 뺀 항목의 후보는 남기지 않고, 남은 항목의 후보는 지키고 둔다", async () => {
  const stalled = (n: number) => ({ ...linked(n, "doing"), stepAt: "2020-01-01T00:00:00.000Z" })
  const file = setup([stalled(101), stalled(102)])
  const keys = () =>
    refreshStore(file, tmp, tmp)
      .read()
      .candidates.map((c) => c.key)
      .sort()
  await session(file, async (round) => {
    await round(completed())
    assert.deepEqual(keys(), [repo + "#101", repo + "#102", "item-101", "item-102"].sort())
    mock.timers.tick(HOUR)
    writeFileSync(file, JSON.stringify({ items: [stalled(101)] }))
    await round(() => "429", { ask: true })
    assert.deepEqual(keys(), [repo + "#101", "item-101"].sort())
  })
})

test("q 는 미룬 대상을 다시 읽고, 이번에도 미뤄지면 질문에서 뺀다", async () => {
  const file = setup([linked(101, "doing")])
  await session(file, async (round) => {
    await round(completed())
    mock.timers.tick(HOUR)
    // 판정에 남길 시간보다 짧으면 GitHub 조회를 시작하지 못한다
    await round(null, { timeLeft: 4000 })
    mock.timers.tick(60000)
    await round(null, { ask: true, timeLeft: 4000 })
    assert.deepEqual(starts(file).slice(1, 3), ["뺌 " + repo + "#101", "미확인 " + repo + "#101"])
    mock.timers.tick(60000)
    assert.deepEqual((await round(completed(), { ask: true })).asked, [101])
    assert.deepEqual(starts(file).slice(1), ["후보 " + repo + "#101"])
  })
})

test("q 는 한 시간 안에 읽은 업무는 다시 부르지 않고 실패한 업무만 다시 읽는다", async () => {
  const file = setup([task(1, "done"), task(2, "done")])
  dooray(file)
  const calls: string[] = []
  const cli = async (args: string[]) => {
    calls.push(args.at(-1)!)
    return args.at(-1) === "2" ? { code: 44, timedOut: false, stdout: "", stderr: "없다" } : { code: 0, timedOut: false, stdout: JSON.stringify({ workflowClass: "working" }), stderr: "" }
  }
  await session(file, async (round) => {
    await round(null, { ask: true, cli })
    mock.timers.tick(60000)
    await round(null, { ask: true, cli })
    assert.deepEqual(calls, ["1", "2", "2"])
    assert.deepEqual(starts(file).slice(1), ["후보 task:dooray:1", "미확인 task:dooray:2"])
  })
})

test("근거를 다시 읽지 못해 남긴 후보는 목록에만 두고 새로 알리지 않는다", () => {
  const state = parseState()
  const kept = { key: repo + "#1", reason: "완료 근거 확인 필요", revision: "v1" }
  publish(state, [], "run_1", noop, () => assert.fail("알리지 않는다"), new Map(), [kept])
  assert.deepEqual(state.candidates, [kept])
  assert.deepEqual(state.delivery, {})
})

test("Project 조회를 GitHub 가 거절하면 Project 만의 실패로 넘기지 않고 회차를 멈춘다", async () => {
  const file = setup([{ ...interim(1), issue: "https://github.com/example/app/issues/2" }])
  await session(file, async (round) => {
    const { result } = await round((numbers, q) => (q.includes("projectItems") ? "429" : Object.fromEntries(numbers.map((n, i) => ["r" + i, n === 1 ? pr(1) : plainIssue(n)]))))
    assert.ok(result.error)
    assert.doesNotMatch(result.state!.results[repo + "#2/project"].reason!, /Project 조회 실패/)
    assert.deepEqual(interimDone(file), [false])
  })
})

test("GitHub 가 거절한 회차에는 외부 업무도 읽지 않는다", async () => {
  const file = setup([interim(1), task(2, "done")])
  dooray(file)
  let calls = 0
  await session(file, async (round) => {
    const { result } = await round(() => "429", {
      cli: async () => {
        calls++
        return { code: 0, timedOut: false, stdout: JSON.stringify({ workflowClass: "working" }), stderr: "" }
      },
    })
    assert.ok(result.error)
  })
  assert.equal(calls, 0)
})

const GHE = "ghe.example.com"
const gheRepo = GHE + "/" + repo
type Call = { host: string; q: string }

// origin 주소가 remote 인 저장소에서 action 을 돌린다. ssh 별칭은 GHE 호스트로 풀고, GitHub 에 보낸 호스트와 질의를 calls 에 남긴다
async function onOrigin(remote: string | null, action: (calls: Call[]) => unknown, limited = true) {
  const calls: Call[] = []
  const probe = (command: string) => {
    if (command === "ssh") return { status: 0, stdout: "hostname " + GHE + "\n" }
    return remote === null ? { status: 2, stdout: "" } : { status: 0, stdout: remote }
  }
  const refreshPage = (q: string | null, _cwd: string, _timeoutMs: number, host: string) => {
    calls.push({ host, q: q ?? "rate_limit" })
    const numbers = [...(q ?? "").matchAll(/number:(\d+)\)/g)].map((m) => Number(m[1]))
    // 호출 한도를 끈 서버는 rate_limit 이 404 이고 rateLimit 이 null 이다
    if (!q && !limited)
      return { code: 1, stdout: "HTTP/2.0 404 Not Found\n\n" + JSON.stringify({ message: "Rate limiting is not enabled." }), stderr: "gh: Rate limiting is not enabled. (HTTP 404)", timedOut: false }
    const data = q
      ? { data: { ...Object.fromEntries(numbers.map((n, i) => ["r" + i, pr(n)])), rateLimit: limited ? { cost: 1 } : null } }
      : { resources: { graphql: { limit: 5000, remaining: 5000, reset: Date.now() / 1000 + 3600 } } }
    return { code: 0, stdout: JSON.stringify(data), stderr: "", timedOut: false }
  }
  return run([], {
    env: { ORCH_MACHINE_DIR: tmp },
    command: async () => {
      const code = await withProbe(probe, () => withOutside({ refreshPage }, () => action(calls)))
      return typeof code === "number" ? code : 0
    },
  })
}

const withPr = () => setup([{ id: "a", title: "일", status: "doing", issue: "https://github.com/example/app/issues/7", details: ["1. 남은 일", "중간 과정: PR #1 확인"] }])

test("GitHub Enterprise 저장소의 새로 고침은 그 호스트로 조회하고 github.com 이슈 주소는 읽지 않는다", async () => {
  const file = withPr()
  const done = await onOrigin("git@ghe-alias:Example/App.git", async (calls) => {
    const result = await refresh(tmp, file, false, false, Date.now() + 30000)
    assert.equal(result.error, undefined)
    assert.deepEqual([...new Set(calls.map((c) => c.host))], [GHE])
    const queries = calls.map((c) => c.q).join("\n")
    assert.match(queries, /repository\(owner:"example",name:"app"\)\{value:issueOrPullRequest\(number:1\)/)
    assert.doesNotMatch(queries, /number:7\)|projectItems/)
    assert.deepEqual(Object.keys(result.state!.results), [gheRepo + "#1"])
  })
  assert.equal(done.code, 0, done.stderr)
  assert.ok(existsSync(join(tmp, "github", "refresh-" + GHE + ".json")), "호출 예약은 그 호스트의 장부에 적는다")
})

test("다른 저장소에 둔 보드를 읽기 직전에 그 저장소의 폴더를 옮기거나 되돌려도 회차를 마치고 보드를 그대로 둔다", async () => {
  const text = readFileSync(withPr(), "utf8")
  const shared = join(tmp, "shared")
  mkdirSync(join(shared, ".git"), { recursive: true })
  mkdirSync(join(shared, ".orch"))
  writeFileSync(join(shared, ".orch/board.json"), text)
  for (const [from, to, move] of [
    [".orch", ".foreman", moveFolder],
    [".foreman", ".orch", moveFolderBack],
  ] as const) {
    const file = join(shared, from, "board.json")
    const done = await onOrigin("https://" + GHE + "/example/app.git", async () => {
      const result = await beforeRead(
        file,
        () => move(shared),
        () => refresh(tmp, file, false, true, Date.now() + 30000),
      )
      assert.equal(result.error, undefined)
      assert.deepEqual(Object.keys(result.state!.results), [gheRepo + "#1"])
    })
    assert.equal(done.code, 0, done.stderr)
    assert.equal(readFileSync(join(shared, to, "board.json"), "utf8"), text)
  }
})

test("호출 한도를 끈 GitHub Enterprise 서버도 조회하고, github.com 의 같은 응답은 실패다", async () => {
  for (const [remote, failed] of [
    ["https://" + GHE + "/example/app.git", false],
    ["https://github.com/example/app.git", true],
  ] as const) {
    const file = withPr()
    const done = await onOrigin(
      remote,
      async () => {
        const result = await refresh(tmp, file, false, false, Date.now() + 30000)
        assert.equal(result.error, failed ? "GitHub 응답을 확인하지 못했다" : undefined)
        if (!failed) assert.equal(result.state!.results[gheRepo + "#1"].status, "ok")
      },
      false,
    )
    assert.equal(done.code, 0, done.stderr)
  }
})

test("호스트가 다른 같은 이름의 저장소가 저장한 조회 결과는 다시 쓰지 않는다", async (t) => {
  // 두 회차가 같은 밀리초에 돌면 겹친 회차로 건너뛴다
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() })
  const file = withPr()
  const before = readFileSync(file, "utf8")
  const first = await onOrigin("https://github.com/example/app.git", async (calls) => {
    await refresh(tmp, file, false, false, Date.now() + 30000, true)
    assert.ok(calls.every((c) => c.host === "github.com"))
    assert.ok(Object.keys(refreshStore(file, tmp).read().results).includes(repo + "#1"))
  })
  assert.equal(first.code, 0, first.stderr)
  t.mock.timers.tick(1000)
  // 첫 회차가 끝낸 보드 줄을 되돌려 같은 PR 을 다시 조회하게 한다
  writeFileSync(file, before)
  const second = await onOrigin("https://" + GHE + "/example/app.git", async (calls) => {
    await refresh(tmp, file, false, false, Date.now() + 30000, true)
    assert.ok(
      calls.some((c) => c.host === GHE && /number:1\)/.test(c.q)),
      "한 시간 안에 읽은 github.com 결과를 쓰지 않고 다시 읽는다",
    )
    assert.deepEqual(Object.keys(refreshStore(file, tmp).read().results), [gheRepo + "#1"])
  })
  assert.equal(second.code, 0, second.stderr)
})

test("저장소 이름을 읽지 못하면 --show 와 --ask 가 후보 0 대신 이유를 낸다", async () => {
  withPr()
  for (const remote of [null, "/srv/git/app.git"])
    for (const args of [["--show"], ["--show", "--ask"], ["--ask", "--dry-run"]]) {
      const done = await onOrigin(remote, async (calls) => {
        const code = await main(["--repo", tmp, ...args])
        assert.deepEqual(calls, [])
        return code
      })
      assert.equal(done.code, 1, args.join(" "))
      assert.match(done.stderr, /board refresh: GitHub 저장소를 확인할 수 없다.*git remote get-url origin/)
      assert.doesNotMatch(done.stdout, /후보|BOARD-ASK/)
    }
})
