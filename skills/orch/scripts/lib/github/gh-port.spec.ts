// GitHub 포트의 gh 구현이 옮기기 전 호출부와 같은 인자와 옵션으로 gh() 를 부르고 응답을 같은 값으로 읽는지 본다.
// gh() 대신 withGhCall 로 답을 준다. 고정 입력 기록(tests/golden/gate)이 지나지 않는 호출(협업자 권한, 잘린 파일 목록 다시 읽기,
// 저장소 정보, 한도 초기화 시각)도 여기서 옛 (args, opts) 를 그대로 단언한다.

import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { checkSnapshot, currentUser, ghRepoFacts, GhRateLimit, rateLimitReset, RULES_JQ, ruleChecks, updateBranch } from "./gh.ts"
import type { GhOptions, GhResult } from "./gh.ts"
import { ghPort, withGhCall, withGhExecAsync } from "./gh-port.ts"
import type { ExecAsyncOptions } from "./gh-port.ts"
import { ghBin } from "./gh.ts"
import { childEnv, NO_LIMIT_MS, withRun } from "../proc.ts"
import { completePullFiles } from "../pr/pr-files.ts"
import { readJobLog } from "./action-job-log.ts"
import { loadTrustedBotReviews, repoWriter, writeAccess } from "../review/review-bot.ts"
import { rateLimited } from "./gh-rate-limit.ts"
import { REVIEW_LOOKUP_FAILURE } from "./review-pages.ts"
import { activeReviewRuns } from "../review/review-runs.ts"

type Call = { args: string[]; opts: GhOptions }
const ok = (stdout: string): GhResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const failed = (stderr: string, code = 1): GhResult => ({ code, stdout: "", stderr, timedOut: false })

// 받은 호출을 모으고 results 를 차례로 돌려준다
function calls<T>(results: GhResult[], action: () => T): { value: T; calls: Call[] } {
  const seen: Call[] = []
  const value = withGhCall((args, opts) => {
    seen.push({ args, opts })
    const next = results[seen.length - 1]
    if (!next) throw new Error(`답을 준비하지 않은 gh 호출: ${args.join(" ")}`)
    return next
  }, action)
  return { value, calls: seen }
}

test("다른 호스트에서 저장된 로그인으로 PR 을 읽을 때 공용 토큰을 자식 프로세스에 넘기지 않는다", () => {
  const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
  const saved = new Map(tokens.map((name) => [name, process.env[name]]))
  try {
    for (const token of tokens) process.env[token] = "example-test-token"
    const result = withRun(
      (argv, opts) => {
        if (argv[0] !== ghBin()) return failed("git 저장소 없음")
        const env = childEnv(opts.env)!
        assert.equal(env.GH_HOST, "git.example.com")
        for (const token of tokens) assert.equal(env[token], undefined)
        return ok('{"state":"OPEN"}')
      },
      () => ghPort.pulls.viewJson(7, "state", { cwd: "/example", repo: "git.example.com/example/tools", host: "git.example.com", hostLoginOnly: true, cache: false }),
    )
    assert.ok(result.ok)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test("봇 리뷰를 읽지 못하면 막는 판정과 글은 그대로 두고, gh 의 실패 글을 cause 에 따로 준다", () => {
  const limit = "RATE-LIMITED 2026-12-25T01:00:00.000Z graphql: API rate limit already exceeded."
  const target = { host: "github.com", slug: "o/r", number: 7 }
  const got = calls([failed(limit)], () => loadTrustedBotReviews("/repo", target, "a".repeat(40), []))
  assert.deepEqual(got.value, { ok: false, wait: REVIEW_LOOKUP_FAILURE, cause: limit })
  // 답은 왔지만 PR 이 없으면 gh 의 실패가 아니다
  const empty = calls([ok("{}")], () => loadTrustedBotReviews("/repo", target, "a".repeat(40), []))
  assert.deepEqual(empty.value, { ok: false, wait: REVIEW_LOOKUP_FAILURE })
})

test("오류 글 없이 끝난 봇 리뷰 조회는 응답에 든 댓글의 한도 문구를 실패한 까닭으로 넘기지 않고, GitHub 의 한도 응답은 넘긴다", () => {
  const target = { host: "github.com", slug: "o/r", number: 7 }
  const cause = (stdout: string) => {
    const got = calls([{ ...failed(""), stdout }], () => loadTrustedBotReviews("/repo", target, "a".repeat(40), [])).value
    assert.ok(!got.ok)
    return got.cause ?? ""
  }
  const comments = JSON.stringify({ data: { repository: { pullRequest: { comments: { nodes: [{ body: "HTTP 429 가 나면 다시 시도한다" }] } } } } })
  assert.equal(rateLimited(cause(comments)), false)
  // 시간 제한에 걸려 중간에 끊긴 응답이다
  assert.equal(rateLimited(cause(comments.slice(0, -10))), false)
  assert.equal(rateLimited(cause(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }))), true)
})

test("쓰기 권한을 읽지 못하면 모른다고 답하고, 실패한 까닭을 계정마다 한 번 준다", () => {
  const whys: string[] = []
  const got = calls([failed("HTTP 502")], () => {
    const access = writeAccess("/repo", { host: "github.com", slug: "o/r" }, (why) => void whys.push(why))
    return [access("octo"), access("octo")]
  })
  assert.deepEqual(got.value, [null, null])
  assert.equal(whys.length, 1)
  assert.match(whys[0], /종료 코드 1 로 끝났다: HTTP 502/)
})

test("권한 조회의 답에 권한 칸이 없으면 쓰기 권한이 없다고 단정하지 않고 모른다고 답한다", () => {
  const whys: string[] = []
  const got = calls([ok("{}")], () => writeAccess("/repo", { host: "github.com", slug: "o/r" }, (why) => void whys.push(why))("octo"))
  assert.equal(got.value, null)
  assert.deepEqual(whys, ["답에 권한이 없다"])
})

describe("lib/github/gh.ts 의 얇은 함수", () => {
  test("currentUser 는 host 와 cwd 를 그대로 넘겨 api user 의 login 을 읽고, 실패하거나 비면 null 이다", () => {
    const got = calls([ok("octo\n")], () => currentUser("github.example.com", "/repo"))
    assert.equal(got.value, "octo")
    assert.deepEqual(got.calls, [{ args: ["api", "user", "--jq", ".login"], opts: { host: "github.example.com", cwd: "/repo" } }])
    assert.equal(calls([failed("auth")], () => currentUser()).value, null)
    assert.equal(calls([ok("\n")], () => currentUser()).value, null)
  })

  test("updateBranch 는 host 를 앞에, expected_head_sha 를 끝에 붙이고 시간 제한 없이 부른다", () => {
    const both = calls([ok("{}")], () => updateBranch("o/r", { number: 7, isDraft: false }, "merge-turn", { host: "ghe.example.com", expectedHead: "abc123" }))
    assert.deepEqual(both.calls, [
      { args: ["api", "--hostname", "ghe.example.com", "-X", "PUT", "repos/o/r/pulls/7/update-branch", "-f", "expected_head_sha=abc123"], opts: { timeoutMs: NO_LIMIT_MS } },
    ])
    assert.equal(both.value.code, 0)
    const plain = calls([ok("{}")], () => updateBranch("o/r", { number: 7, isDraft: false }, "merge-turn"))
    assert.deepEqual(
      plain.calls.map((c) => c.args),
      [["api", "-X", "PUT", "repos/o/r/pulls/7/update-branch"]],
    )
    const headOnly = calls([ok("{}")], () => updateBranch("o/r", { number: 7, isDraft: false }, "merge-turn", { expectedHead: "abc123" }))
    assert.deepEqual(
      headOnly.calls.map((c) => c.args),
      [["api", "-X", "PUT", "repos/o/r/pulls/7/update-branch", "-f", "expected_head_sha=abc123"]],
    )
    const refused = calls([failed("", 22)], () => updateBranch("o/r", { number: 7, isDraft: false }, "merge-turn"))
    assert.deepEqual(refused.value, { code: 22, stdout: "", stderr: "", timedOut: false })
  })

  test("ruleChecks 는 플랜 제한을 빈 목록으로, 해석 오류는 원래 예외로, 그 밖의 실패는 옛 글로 낸다", () => {
    const want = { args: ["api", "--hostname", "github.com", "repos/o/r/rules/branches/main", "--jq", RULES_JQ], opts: { cache: false } }
    const named = calls([ok('["unit","lint"]\n')], () => ruleChecks("github.com", "o/r", "main"))
    assert.deepEqual(named.calls, [want])
    assert.deepEqual(named.value, { ok: true, names: ["unit", "lint"] })
    const limited = "Upgrade to GitHub Pro or make this repository public (HTTP 403)\n"
    assert.deepEqual(calls([failed(limited)], () => ruleChecks("github.com", "o/r", "main")).value, { ok: true, names: [] })
    assert.deepEqual(calls([failed(limited)], () => ruleChecks("github.com", "o/r", "main", { reportDetails: true })).value, { ok: true, names: [], planLimited: true })
    assert.deepEqual(calls([failed("HTTP 404: Not Found\n")], () => ruleChecks("github.com", "o/r", "main")).value, {
      ok: false,
      error: "gh api repos/o/r/rules/branches/main 가 종료 코드 1 로 끝났다: HTTP 404: Not Found",
    })
    const broken = calls([ok('{"a":1}\n')], () => ruleChecks("github.com", "o/r", "main", { reportDetails: true })).value
    assert.equal(broken.ok, false)
    assert.match(broken.ok ? "" : broken.error, /^gh api repos\/o\/r\/rules\/branches\/main 의 출력을 읽지 못했다: 필수 체크 이름 목록이 아니다/)
    assert.ok(!broken.ok && "parseError" in broken && broken.parseError instanceof Error)
  })

  test("checkSnapshot 은 HEAD 와 필수 체크로 캐시 열쇠를 만들고 TTL 은 HEAD 가 다르면 0, 진행 중이면 60, 끝났으면 300 이다", () => {
    const head = "a".repeat(40)
    const body = (rows: unknown[], oid = head) => JSON.stringify({ headRefOid: oid, statusCheckRollup: rows })
    const got = calls([ok(body([]))], () => checkSnapshot("/repo", "5", head, true, ["unit"]))
    assert.deepEqual(got.calls[0].args, ["pr", "view", "5", "--json", "statusCheckRollup,headRefOid", "--jq", "."])
    const opts = got.calls[0].opts
    assert.equal(opts.cwd, "/repo")
    assert.equal(opts.cacheKey, JSON.stringify(["checks", "5", head, ["unit"]]))
    assert.equal(opts.refresh, true)
    const ttl = (stdout: string) => (opts.ttlSeconds as (result: GhResult) => number)(ok(stdout))
    const done = { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example.com/unit" }
    assert.equal(ttl(body([done])), 300)
    assert.equal(ttl(body([{ ...done, status: "IN_PROGRESS", conclusion: null }])), 60)
    assert.equal(ttl(body([done], "b".repeat(40))), 0)
    assert.equal(ttl("not json"), 0)
    assert.deepEqual(calls([failed("boom")], () => checkSnapshot("/repo", "5", head)).value, {
      ok: false,
      error: "gh pr view 5 --json statusCheckRollup,headRefOid --jq . 가 종료 코드 1 로 끝났다: boom",
    })
    assert.equal(calls([ok(body([]))], () => checkSnapshot("/repo", "5", head)).calls[0].opts.refresh, false)
  })

  test("필수 체크가 없는 저장소에서 체크가 아직 하나도 나타나지 않은 스냅샷은 300초가 아니라 60초만 나눠 쓴다", () => {
    const head = "a".repeat(40)
    const opts = calls([ok("{}")], () => checkSnapshot("/repo", "5", head)).calls[0].opts
    const ttl = (rows: unknown[]) => opts.ttlSeconds?.(ok(JSON.stringify({ headRefOid: head, statusCheckRollup: rows })))
    assert.equal(ttl([]), 60)
    assert.equal(ttl([{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci.example.com/unit" }]), 300)
  })

  test("ghRepoFacts 는 api repos/<slug> 를 공유 캐시로 읽는다", () => {
    const got = calls([ok('{"visibility":"public","owner":{"login":"o","type":"User"},"default_branch":"main"}')], () => ghRepoFacts("/repo", "o/r"))
    assert.deepEqual(got.calls, [{ args: ["api", "repos/o/r"], opts: { cwd: "/repo" } }])
    assert.deepEqual(got.value, { visibility: "public", owner: "o", ownerType: "User", defaultBranch: "main" })
  })

  test("rateLimitReset 은 한도 자원의 초기화 시각을 api rate_limit 로 캐시 없이 읽는다", () => {
    const reset = Math.floor(Date.UTC(2030, 0, 1) / 1000)
    const limit = new GhRateLimit("github.com", "graphql", undefined, false)
    const got = calls([ok(JSON.stringify({ resources: { graphql: { remaining: 0, reset } } }))], () => rateLimitReset(limit, "/repo", Date.UTC(2029, 0, 1)))
    assert.deepEqual(got.calls, [{ args: ["api", "--hostname", "github.com", "rate_limit"], opts: { cwd: "/repo", cache: false } }])
    assert.equal(got.value, reset * 1000)
  })
})

describe("머지 전 검사가 읽는 다른 호출", () => {
  const ref = { host: "github.com", slug: "o/r" }

  test("repoWriter 는 협업자 권한을 캐시 없이 읽고 쓰기 이상만 인정하며 계정마다 한 번만 묻는다", () => {
    const got = calls([ok('{"permission":"write"}'), ok('{"permission":"read"}')], () => {
      const can = repoWriter("/repo", ref)
      return [can("octo"), can("octo"), can("guest")]
    })
    assert.deepEqual(got.value, [true, true, false])
    assert.deepEqual(got.calls, [
      { args: ["api", "--hostname", "github.com", "repos/o/r/collaborators/octo/permission"], opts: { cwd: "/repo", cache: false } },
      { args: ["api", "--hostname", "github.com", "repos/o/r/collaborators/guest/permission"], opts: { cwd: "/repo", cache: false } },
    ])
  })

  test("잘린 파일 목록은 repo view 로 저장소를 찾고 pulls files 를 끝까지 다시 읽는다", () => {
    const files = Array.from({ length: 100 }, (_, i) => ({ path: `f${i}` }))
    const listed = Array.from({ length: 120 }, (_, i) => ({ filename: `f${i}`, status: "added" }))
    const got = calls([ok('{"url":"https://github.com/o/r"}'), ok(JSON.stringify(listed))], () => completePullFiles("/repo", { number: 5, files }, { current: null }))
    assert.deepEqual(got.calls, [
      { args: ["repo", "view", "--json", "url"], opts: { cwd: "/repo", cache: false } },
      { args: ["api", "--hostname", "github.com", "--paginate", "repos/o/r/pulls/5/files"], opts: { cwd: "/repo", cache: false } },
    ])
    assert.equal(got.value.ok && Array.isArray(got.value.files) ? got.value.files.length : 0, 120)
    const broken = calls([failed("HTTP 502")], () => completePullFiles("/repo", { number: 5, files }, { current: { slug: "o/r", host: "github.com" } }))
    assert.deepEqual(broken.value, {
      ok: false,
      error: "PR 5 의 잘린 파일 목록을 다시 읽지 못했다: gh api --hostname github.com --paginate repos/o/r/pulls/5/files 가 종료 코드 1 로 끝났다: HTTP 502",
    })
  })

  test("job 로그는 --allow-escape-sequences 를 모르는 gh 면 그 옵션 없이 한 번 더 읽는다", () => {
    const got = calls([failed("unknown flag: --allow-escape-sequences\n"), ok("log\n")], () => readJobLog("/repo", "github.com", "o/r", 7))
    assert.deepEqual(
      got.calls.map((c) => c.args),
      [
        ["api", "--allow-escape-sequences", "--hostname", "github.com", "repos/o/r/actions/jobs/7/logs"],
        ["api", "--hostname", "github.com", "repos/o/r/actions/jobs/7/logs"],
      ],
    )
    assert.deepEqual(got.calls[0].opts, { cwd: "/repo", cache: false })
    assert.deepEqual(got.value, { code: 0, stdout: "log\n", stderr: "", timedOut: false })
  })

  test("job 로그를 다른 까닭으로 읽지 못하면 한 번 더 부르지 않고 그 실패를 돌려준다", () => {
    const got = calls([failed("gh: Not Found (HTTP 404)\n")], () => readJobLog("/repo", "github.com", "o/r", 7))
    assert.equal(got.value.code, 1)
    assert.equal(got.calls.length, 1)
  })

  // GitHub 는 per_page 를 주지 않으면 상태를 30개까지만 주고 전체 수를 total_count 로 알린다
  const statusServer = (total: number, failPage = 0) => {
    const all = Array.from({ length: total }, (_, i) => ({ context: `check-${i}`, state: "success" }))
    const seen: Call[] = []
    const call = (args: string[], opts: GhOptions): GhResult => {
      seen.push({ args, opts })
      const url = new URL(args.at(-1) ?? "", "https://api.github.com/")
      const size = Number(url.searchParams.get("per_page") ?? 30)
      const page = Number(url.searchParams.get("page") ?? 1)
      if (url.searchParams.has("page") && page === failPage) return failed("HTTP 502")
      return ok(JSON.stringify({ state: "success", total_count: total, statuses: all.slice((page - 1) * size, page * size) }))
    }
    const read = () => withGhCall(call, () => ghPort.checks.commitStatuses(ref, "h", { cwd: "/repo", cache: false }))
    return { seen, read }
  }

  test("커밋 상태는 30개까지면 한 번만 읽고, 더 있으면 끝 쪽까지 읽는다", () => {
    const path = "repos/o/r/commits/h/status"
    for (const [total, paths] of [
      [30, [path]],
      [31, [path, `${path}?per_page=100&page=1`]],
      [130, [path, `${path}?per_page=100&page=1`, `${path}?per_page=100&page=2`]],
    ] as const) {
      const { seen, read } = statusServer(total)
      const got = read()
      assert.equal(got.ok && (got.value as { statuses: unknown[] }).statuses.length, total)
      assert.deepEqual(
        seen,
        paths.map((one) => ({ args: ["api", "--hostname", "github.com", one], opts: { cwd: "/repo", cache: false } })),
      )
    }
  })

  test("커밋 상태의 뒤 쪽을 읽지 못하면 잘린 목록을 돌려주지 않는다", () => {
    const got = statusServer(130, 2).read()
    assert.equal(got.ok, false)
    assert.equal(!got.ok && got.failure.kind, "exit")
  })

  test("다시 읽은 커밋 상태가 전체 수에 못 미치거나 꼴이 틀리면 멈추고 실패를 돌려준다", () => {
    const page = (statuses: unknown, total_count: unknown) => ok(JSON.stringify({ state: "success", total_count, statuses }))
    const rows = Array.from({ length: 31 }, (_, i) => ({ context: `check-${i}`, state: "success" }))
    const first = page(rows.slice(0, 30), 31)
    for (const [name, pages] of [
      ["전체 수보다 먼저 빈 쪽이 온다", [page(rows.slice(0, 30), 31), page([], 31)]],
      ["목록 대신 오류 글이 온다", [ok('{"message":"Server Error"}')]],
      ["전체 수가 없다", [page(rows, undefined)]],
    ] as const) {
      const got = calls([first, ...pages], () => ghPort.checks.commitStatuses(ref, "h", { cwd: "/repo", cache: false }))
      assert.equal(got.value.ok ? "ok" : got.value.failure.kind, "parse", name)
      assert.equal(got.calls.length, pages.length + 1, name)
    }
  })

  // 한 줄이라도 빠진 목록으로 판단하면 지켜야 할 파일, 비공개 낱말, 이미 맡은 쪽, 이미 만든 이슈를 놓친다
  for (const [name, good, read] of [
    ["바뀐 파일 목록", '{"filename":"a.ts","previous_filename":null,"status":"added"}', () => ghPort.pulls.files(ref, 7, "lines")],
    ["PR 댓글", '["1","확인"]', () => ghPort.pulls.texts(ref, 7, "comments")],
    ["이슈 댓글", '{"id":1,"login":"octo","body":"확인"}', () => ghPort.issues.comments("o/r", 7, { cwd: "/repo" })],
    ["내가 만든 이슈 목록", '{"html_url":"https://github.com/o/r/issues/7","body":"본문"}', () => ghPort.issues.byCreator("o/r", "octo", "2026-12-01T00:00:00Z", { cwd: "/repo" })],
  ] as const) {
    test(`${name}의 한 줄이 깨졌으면 나머지 줄만 돌려주지 않고 실패로 알린다`, () => {
      const whole = calls([ok(`${good}\n${good}\n`)], read).value
      assert.equal(whole.ok && (whole.value as unknown[]).length, 2)
      const cut = calls([ok(`${good}\n${good.slice(0, -3)}\n`)], read).value
      assert.equal(cut.ok ? "ok" : cut.failure.kind, "parse")
    })
  }

  test("리뷰 워크플로 실행은 워크플로 이름을 인코딩해 상태와 쪽마다 읽고 실패는 옛 글로 모은다", () => {
    const none = ok('{"workflow_runs":[]}')
    const got = calls([none, failed("HTTP 404: Not Found"), none, none, none], () => activeReviewRuns("/repo", ref, "h", null, ["claude review.yml"]))
    assert.deepEqual(got.calls[0], {
      args: ["api", "--hostname", "github.com", "repos/o/r/actions/workflows/claude%20review.yml/runs?status=queued&per_page=100&page=1"],
      opts: { cwd: "/repo", cache: false },
    })
    assert.deepEqual(got.value.errors, [
      "gh api --hostname github.com repos/o/r/actions/workflows/claude%20review.yml/runs?status=in_progress&per_page=100&page=1 가 종료 코드 1 로 끝났다: HTTP 404: Not Found",
    ])
  })

  test("PR 필드 하나 읽기는 cwd 를 준 때만 넘기고 늘 캐시를 건너뛴다", () => {
    const plain = calls([ok("MERGEABLE\n")], () => ghPort.pulls.view(5, "mergeable", { shape: ".mergeable" }))
    assert.deepEqual(plain.calls, [{ args: ["pr", "view", "5", "--json", "mergeable", "--jq", ".mergeable"], opts: { cache: false } }])
    assert.deepEqual(plain.value, { ok: true, value: { mergeable: "MERGEABLE" } })
    const withCwd = calls([ok('{"files":[],"state":"OPEN"}')], () => ghPort.pulls.view(5, "files,state", { cwd: "/repo" }))
    assert.deepEqual(withCwd.calls[0].opts, { cwd: "/repo", cache: false })
  })
})

test("남은 한도 헤더 조회는 표시로 막혔으면 남은 것이 없다고, 거절된 응답이면 그 헤더대로, 응답이 없으면 모른다고 답한다", () => {
  const until = Date.UTC(2030, 0, 1)
  const reset = until / 1000 + 600
  const read = (result: GhResult) => calls([result], () => ghPort.checks.rateLimitHeaders("github.com", "graphql", { cwd: "/repo" }))
  const blocked = read({ ...failed("RATE-LIMITED"), rateLimitedUntil: until })
  assert.deepEqual(blocked.value, { ok: true, value: { remaining: 0, limit: 5000, reset: until / 1000 } })
  assert.deepEqual(blocked.calls[0].opts, { cwd: "/repo", cache: false }, "앞서 받은 헤더를 다시 쓰면 줄어든 한도를 놓친다")
  const headers = `HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Limit: 6000\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: ${reset}\r\n\r\n{}`
  assert.deepEqual(read({ ...failed("HTTP 403"), stdout: headers, rateLimitedUntil: until }).value, { ok: true, value: { remaining: 0, limit: 6000, reset } })
  assert.deepEqual(read(failed("error connecting to github.com")).value, { ok: true, value: null })
})

test("Draft 로 바꾸기는 --undo 를 붙이고 리뷰 준비로 바꾸기는 붙이지 않는다", () => {
  const args = (draft: boolean) => calls([ok("")], () => ghPort.pulls.setDraft({ host: "github.com", slug: "o/r" }, 7, draft, { cwd: "/r" })).calls[0].args
  assert.deepEqual(args(true), ["pr", "ready", "7", "--repo", "github.com/o/r", "--undo"])
  assert.deepEqual(args(false), ["pr", "ready", "7", "--repo", "github.com/o/r"])
})

test("fork 여부를 읽은 출력이 참이나 거짓이 아니면 같은 저장소의 PR 로 읽지 않는다", () => {
  const read = (stdout: string) => calls([ok(stdout)], () => ghPort.pulls.view(5, "isCrossRepository", { shape: ".isCrossRepository" })).value
  assert.deepEqual(read("false\n"), { ok: true, value: { isCrossRepository: false } })
  for (const text of ["", "null"]) assert.deepEqual(read(`${text}\n`), { ok: true, value: { isCrossRepository: text } })
})

describe("머지 큐 동작이 부르는 PR 조회와 쓰기(PR2)", () => {
  test("viewJson 은 번호가 없으면 번호 낱말을, repo 가 없으면 --repo 를 빼고 옵션은 준 칸만 넘긴다", () => {
    const current = calls([ok('{"number":5}')], () => ghPort.pulls.viewJson(null, "headRefOid,url,number", { cwd: "/w", cache: false, timeoutMs: 900 }))
    assert.deepEqual(current.calls, [{ args: ["pr", "view", "--json", "headRefOid,url,number"], opts: { cwd: "/w", cache: false, timeoutMs: 900 } }])
    const other = calls([ok('{"number":5}')], () => ghPort.pulls.viewJson("5", "number", { repo: "o/r" }))
    assert.deepEqual(other.calls, [{ args: ["pr", "view", "5", "--json", "number", "--repo", "o/r"], opts: {} }])
    const shaped = calls([ok("MERGED\n")], () => ghPort.pulls.viewJson("5", "state", { cwd: "/w", timeoutMs: 300_000, shape: ".state" }))
    assert.deepEqual(shaped.calls[0].args, ["pr", "view", "5", "--json", "state", "--jq", ".state"])
    assert.deepEqual(shaped.value, { ok: true, value: { state: "MERGED" } })
  })

  test("list 는 옛 호출부의 두 인자 차례를 그대로 만들고 배열이 아닌 JSON 도 그대로 돌려준다", () => {
    const stateFirst = calls([ok("[]")], () => ghPort.pulls.list({ state: "all", head: "feat", limit: 20, fields: "state,mergedAt,closedAt" }, { cwd: "/r" }))
    assert.deepEqual(stateFirst.calls[0].args, ["pr", "list", "--state", "all", "--head", "feat", "--limit", "20", "--json", "state,mergedAt,closedAt"])
    const headFirst = calls([ok("{}")], () => ghPort.pulls.list({ state: "merged", head: "feat", limit: 5, fields: "number", order: "head-first" }, { cwd: "/r", prHistory: false }))
    assert.deepEqual(headFirst.calls[0], { args: ["pr", "list", "--head", "feat", "--state", "merged", "--json", "number", "--limit", "5"], opts: { cwd: "/r", prHistory: false } })
    assert.deepEqual(headFirst.value, { ok: true, value: {} })
  })

  test("merge 는 실패해도 gh 출력을 실패 값에 담고, 성공하면 출력을 값으로 돌려준다", () => {
    const merged = calls([{ code: 0, stdout: "merged\n", stderr: "note\n", timedOut: false }], () => ghPort.pulls.merge("1", { method: "squash", matchHead: "abc" }))
    assert.deepEqual(merged.calls, [{ args: ["pr", "merge", "1", "--squash", "--match-head-commit", "abc"], opts: { timeoutMs: NO_LIMIT_MS } }])
    assert.deepEqual(merged.value, { ok: true, value: { stdout: "merged\n", stderr: "note\n" } })
    const refused = calls([failed("Head branch was modified\n")], () => ghPort.pulls.merge("1", { method: "merge", matchHead: "abc" })).value
    assert.ok(!refused.ok && refused.failure.kind === "exit" && refused.failure.stderr === "Head branch was modified\n")
  })

  test("list 는 낱말 목록 차례와 --search, --author, --jq 를 옛 호출부 그대로 붙이고 캐시 콜백도 그대로 넘긴다", () => {
    const ttl = () => 60
    const seen = calls([ok("[]\n"), ok("[]\n"), ok("[]\n"), ok("2\n")], () => [
      ghPort.pulls.list({ state: "all", head: "feat", limit: 5, fields: "number", order: ["head", "state", "limit", "json"] }, { cwd: "/r" }),
      ghPort.pulls.list({ state: "merged", base: "main", search: "abc", limit: 5, fields: "number" }, { cwd: "/r", cacheKey: "board-follow:abc", ttlSeconds: ttl }),
      ghPort.pulls.list({ state: "closed", author: "me", limit: 100, fields: "number" }, { cwd: "/r", cache: true }),
      ghPort.pulls.list({ state: "open", base: "main", fields: "number", jq: "length" }, { cwd: "/r", cache: false }),
    ])
    assert.deepEqual(
      seen.calls.map((call) => call.args),
      [
        ["pr", "list", "--head", "feat", "--state", "all", "--limit", "5", "--json", "number"],
        ["pr", "list", "--state", "merged", "--base", "main", "--search", "abc", "--limit", "5", "--json", "number"],
        ["pr", "list", "--state", "closed", "--author", "me", "--limit", "100", "--json", "number"],
        ["pr", "list", "--state", "open", "--base", "main", "--json", "number", "--jq", "length"],
      ],
    )
    assert.equal(seen.calls[1].opts.ttlSeconds, ttl)
    assert.deepEqual(seen.calls[2].opts, { cwd: "/r", cache: true })
    assert.deepEqual(seen.value[3], { ok: true, value: 2 })
  })

  test("공개 지식 게시가 부르는 PR 만들기와 고치기는 host/slug 저장소에 캐시 없이 쓰고, 만들기는 출력한 PR 주소를 돌려준다", () => {
    const ref = { host: "github.com", slug: "o/r" }
    const seen = calls([ok("https://github.com/o/r/pull/9\n"), ok("")], () => [
      ghPort.pulls.create(ref, { head: "knowledge-public/ab12cd34", base: "main", title: "t", body: "b" }, { cwd: "/r" }),
      ghPort.pulls.edit(ref, 9, { title: "t2", body: "b2" }, { cwd: "/r" }),
    ])
    assert.deepEqual(seen.calls, [
      { args: ["pr", "create", "--repo", "github.com/o/r", "--head", "knowledge-public/ab12cd34", "--base", "main", "--title", "t", "--body", "b"], opts: { cwd: "/r", cache: false } },
      { args: ["pr", "edit", "9", "--repo", "github.com/o/r", "--title", "t2", "--body", "b2"], opts: { cwd: "/r", cache: false } },
    ])
    assert.equal(seen.value[0].ok && seen.value[0].value.trim(), "https://github.com/o/r/pull/9")
  })

  test("viewJson 은 repoFirst 면 --repo 를 --json 앞에 두고 .mergeCommit.oid 꼴은 머지 커밋이 없으면 null 로 읽는다", () => {
    const seen = calls([ok("{}\n"), ok("null\n")], () => [
      ghPort.pulls.viewJson(3, "body,headRefOid", { repo: "h/o/r", repoFirst: true, cwd: "/r", cache: false }),
      ghPort.pulls.viewJson(3, "mergeCommit", { cwd: "/r", killSignal: "SIGKILL", shape: ".mergeCommit.oid" }),
    ])
    assert.deepEqual(seen.calls[0].args, ["pr", "view", "3", "--repo", "h/o/r", "--json", "body,headRefOid"])
    assert.deepEqual(seen.value[1], { ok: true, value: { mergeCommit: null } })
  })

  test("대시보드의 비동기 읽기는 gh() 를 거치지 않고 실행 파일을 2.5초 제한, SIGKILL, GH_REPO 와 GH_HOST 없이 부르고 실패는 null 이다", async () => {
    const seen: { file: string; args: string[]; opts: ExecAsyncOptions }[] = []
    const answers = ['{"url":"https://github.example/o/r"}', "not json"]
    const savedHost = process.env.GH_HOST
    process.env.GH_REPO = "x/y"
    process.env.GH_HOST = "other.example"
    try {
      const [url, titles] = await withGhExecAsync(
        async (file, args, opts) => {
          seen.push({ file, args, opts })
          return answers[seen.length - 1] ?? ""
        },
        async () => [await ghPort.repos.urlAsync("/r"), await ghPort.pulls.titlesAsync({ host: "github.example", slug: "o/r" }, [3, "feat"], "/r")],
      )
      assert.equal(url, "https://github.example/o/r")
      assert.equal(titles, null)
    } finally {
      delete process.env.GH_REPO
      if (savedHost === undefined) delete process.env.GH_HOST
      else process.env.GH_HOST = savedHost
    }
    assert.equal(seen[0].file, ghBin())
    assert.deepEqual(seen[0].args, ["repo", "view", "--json", "url"])
    assert.deepEqual([seen[0].opts.cwd, seen[0].opts.timeout, seen[0].opts.killSignal, seen[0].opts.env.GH_REPO, seen[0].opts.env.GH_HOST], ["/r", 2_500, "SIGKILL", undefined, undefined])
    assert.deepEqual(seen[1].args.slice(0, 8), ["api", "graphql", "--hostname", "github.example", "-f", "owner=o", "-f", "name=r"])
    assert.match(
      seen[1].args[9],
      /^query=query\(\$owner:String!,\$name:String!\)\{ repository\(owner:\$owner,name:\$name\)\{p0:pullRequest\(number:3\)\{number title\} p1:pullRequests\(headRefName:"feat",states:OPEN/,
    )
  })
})

test("묶음 PR 을 만들 때 라벨을 이름마다 하나씩 넘기고, 쉼표가 든 이름은 감싼다", () => {
  const ref = { host: "github.com", slug: "o/r" }
  const pr = { head: "orch/batch/b1-1", base: "main", title: "t", body: "b" }
  const create = (labels?: string[]) => calls([ok("https://github.com/o/r/pull/9\n")], () => ghPort.pulls.create(ref, { ...pr, labels }, { cwd: "/r" })).calls[0].args
  assert.deepEqual(create(["ci:full", 'a,"b"']).slice(create().length), ["--label", "ci:full", "--label", '"a,""b"""'])
  assert.deepEqual(create([]), create())
})

test("묶음의 임시 브랜치가 아닌 이름은 GitHub 를 부르지 않고 지우기를 거절한다", () => {
  for (const branch of ["main", "feat/x", "orch/batch/", "orch/batch/../main", "x/orch/batch/b1", "orch/batch/b1/x", "orch/batch/b1?x=1"]) {
    calls([], () => assert.throws(() => ghPort.repos.deleteBatchBranch({ host: "github.com", slug: "o/r" }, branch, { cwd: "/r" }), /묶음의 임시 브랜치가 아니라 지우지 않는다/, branch))
  }
})
