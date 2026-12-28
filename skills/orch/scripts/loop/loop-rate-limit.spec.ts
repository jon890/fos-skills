// 상주 루프가 GitHub 조회 한도로 건너뛴 정리와 조회(열린 PR, 필수 체크 규칙, 외부 PR 답글, 클라우드 PR 의 리뷰)를 고장으로 알리지 않는지 본다(loop/steps/errors.ts 머리 주석의 「조회 한도」).
// 정리는 cleanup-sweep 처럼 이유를 ORCH_SWEEP_CACHE 폴더의 failures.json 에 적는 가짜다. Orca 와 GitHub 에는 닿지 않는다.
import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { setMemoryReserve } from "../../tests/fixtures/github-memory-model.ts"
import type { MemoryFailure, MemoryMethod } from "../../tests/fixtures/github-memory-model.ts"
import { cloudRow } from "../../tests/helpers/cloud-world.ts"
import {
  MINE,
  config,
  events,
  github,
  hook,
  loopState,
  logText,
  once,
  orchFile,
  portCalls,
  queuedEvents,
  received,
  repo,
  script,
  sentEvents,
  useGit,
  useLoopHarness,
  write,
} from "../../tests/helpers/loop-harness.ts"
import type { Json } from "../../tests/helpers/loop-harness.ts"
import { memoryLoopRepo, must } from "../../tests/helpers/loop-tick.ts"

useLoopHarness()

const MIN = 60_000
const later = (ms: number) => new Date(Date.now() + ms).toISOString()

const limitedBy = (until: string) =>
  `gh pr list --state closed --author me --limit 100 가 종료 코드 1 로 끝났다: RATE-LIMITED ${until} graphql: API rate limit already exceeded. 다른 orch 호출이 한도 초과를 받아 이 시각까지 gh 를 부르지 않는다`

// 이유가 있으면 실제 정리처럼 출력과 이유 파일을 내고 2 로 끝난다. reasons 가 null 이면 이유 파일 없이 끝난다
function sweep(next: () => { reasons: string[] | null; stderr?: string; code?: number }): void {
  script("sweep", (_args, ctx) => {
    const { reasons, stderr = "", code } = next()
    if (reasons !== null) writeFileSync(join(ctx.env.ORCH_SWEEP_CACHE!, "failures.json"), JSON.stringify(reasons))
    return { code: code ?? (reasons?.length === 0 ? 0 : 2), stdout: (reasons ?? []).map((why) => `원격 브랜치 정리 건너뜀: ${why}\n`).join(""), stderr }
  })
}

const errorsOf = () => (loopState()?.errors ?? {}) as Record<string, string | null>
const texts = (rows: Json[]) => rows.map((row) => String(row.text))

// 앞 틱이 적은 알리지 않을 기한이 지난 것처럼 바꾼다
function expire(key: string): void {
  const state = JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")) as { errors: Json }
  assert.equal(typeof state.errors[key], "string", JSON.stringify(state.errors))
  state.errors[key] = later(-MIN)
  write(orchFile("state", "loop.json"), JSON.stringify(state))
}

test("조회 한도로만 정리를 건너뛰면 세 틱이 이어져도 알리지 않고 로그에 풀리는 시각을 남긴다", async () => {
  const until = later(40 * MIN)
  sweep(() => ({ reasons: [limitedBy(until)] }))
  for (let i = 0; i < 4; i++) await once()
  assert.deepEqual(events(), [])
  assert.equal(errorsOf()["cleanup@r"] ?? null, null)
  assert.match(logText(), new RegExp(`WATCH-LIMITED cleanup: GitHub 조회 한도 때문에 건너뛰었다\\. ${until.replaceAll(".", "\\.")} 에 풀린다`))
  assert.doesNotMatch(logText(), /WATCH-ERROR/)
})

test("한도가 풀려 정리가 성공하면 다음 한도는 처음부터 다시 센다", async () => {
  let reasons = [limitedBy(later(40 * MIN))]
  sweep(() => ({ reasons }))
  await once()
  assert.equal(typeof errorsOf()["cleanup-limited@r"], "string")
  reasons = []
  await once()
  assert.equal(errorsOf()["cleanup-limited@r"], null)
  assert.deepEqual(events(), [])
})

test("조회 한도와 다른 실패가 함께 있으면 다른 실패를 알린다", async () => {
  sweep(() => ({ reasons: [limitedBy(later(40 * MIN)), "Docker 정리를 하지 않는다: docker.images 는 목록이다"] }))
  for (let i = 0; i < 3; i++) await once()
  assert.deepEqual(texts(queuedEvents()), ["cleanup: 종료 코드 2: Docker 정리를 하지 않는다: docker.images 는 목록이다"])
  // 같은 이유가 세 틱 이어지면 지금처럼 바로 보낸다
  assert.deepEqual(texts(sentEvents()), ["cleanup: 종료 코드 2: Docker 정리를 하지 않는다: docker.images 는 목록이다"])
  assert.match(logText(), /WATCH-LIMITED cleanup: /)
})

test("정리 실패 알림에 이유가 있고, 시각과 개수만 다른 같은 실패는 되풀이해 보내지 않는다", async () => {
  let n = 0
  sweep(() => ({ reasons: [`gh pr list 가 종료 코드 1 로 끝났다: 요청 a${++n}f3 이 ${later(n * MIN)} 에 실패했다 (HTTP 502)`] }))
  await once()
  await once()
  assert.equal(events().length, 1, JSON.stringify(events()))
  assert.match(texts(events())[0], /^cleanup: 종료 코드 2: gh pr list 가 종료 코드 1 로 끝났다: 요청 a1f3 이 \S+ 에 실패했다 \(HTTP 502\)$/)
  await once()
  await once()
  // 숫자가 달라도 같은 실패로 이어 세어 세 번째 틱에 한 번 바로 보낸다
  assert.equal(sentEvents().length, 1, JSON.stringify(sentEvents()))
})

test("긴 이유도 자릿수만 바뀐 같은 실패면 한 번만 쌓고, 알림 글은 잘라서 보낸다", async () => {
  let n = 9
  sweep(() => ({ reasons: [`요청이 ${(n *= 11)} ms 뒤 끊겼다: ${"가나다라 ".repeat(200)}`] }))
  for (let i = 0; i < 4; i++) await once()
  assert.equal(queuedEvents().length, 1, JSON.stringify(queuedEvents()))
  assert.equal(sentEvents().length, 1, JSON.stringify(sentEvents()))
  assert.ok(texts(queuedEvents())[0].length < 450)
})

test("이유가 틱마다 번갈아 바뀌어도 이어지는 정리 실패는 세 번째 틱에 바로 알린다", async () => {
  let n = 0
  sweep(() => ({ reasons: [`gh pr list 가 종료 코드 1 로 끝났다: HTTP ${n++ % 2 ? 504 : 502}`] }))
  for (let i = 0; i < 4; i++) await once()
  assert.equal(sentEvents().length, 1, JSON.stringify(sentEvents()))
})

test("내 PR 의 작성자 조회가 다른 이유로 실패하면 원인을 붙여 알리고, 숫자만 다르면 되풀이해 쌓지 않는다", async () => {
  for (const id of ["A1B2", "C3D4", "E5F6"]) {
    github({
      state: { user: "me" },
      lists: [{ query: {}, rows: [MINE] }],
      failures: { "repos.currentUser": Array.from({ length: 20 }, () => ({ kind: "exit" as const, code: 1, stderr: `HTTP 401 요청 ${id}\n` })) },
    })
    await once()
  }
  const rows = (all: Json[]) => texts(all).filter((text) => text.startsWith("prs:"))
  assert.equal(rows(queuedEvents()).length, 1, JSON.stringify(queuedEvents()))
  assert.match(rows(queuedEvents())[0], /내 PR 의 작성자를 정하지 못했다.*HTTP 401 요청 A1B2/)
  assert.equal(rows(sentEvents()).length, 1)
})

test("HTTP 상태나 이유가 바뀌면 새 실패로 알린다", async () => {
  let status = 502
  sweep(() => ({ reasons: [`gh pr list 가 종료 코드 1 로 끝났다: HTTP ${status}`] }))
  await once()
  status = 404
  await once()
  assert.equal(queuedEvents().length, 2, JSON.stringify(queuedEvents()))
})

test("재설정 시각이 지나도 한도로 실패하면 지금처럼 알린다", async () => {
  // 고쳐 적힌 새 재설정 시각이 와도 처음 정한 기한은 늘지 않는다
  sweep(() => ({ reasons: [limitedBy(later(40 * MIN))] }))
  await once()
  assert.deepEqual(events(), [])
  expire("cleanup-limited@r")
  for (let i = 0; i < 3; i++) await once()
  assert.equal(queuedEvents().length, 1, JSON.stringify(queuedEvents()))
  assert.match(texts(queuedEvents())[0], /^cleanup: GitHub 조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다: gh pr list .*RATE-LIMITED /)
  assert.equal(sentEvents().length, 1, JSON.stringify(sentEvents()))
})

test("재설정 시각을 모르는 한도는 한 시간 동안 알리지 않는다", async () => {
  sweep(() => ({ reasons: ["gh api user 가 종료 코드 1 로 끝났다: API rate limit exceeded for user ID 7"] }))
  await once()
  const until = Date.parse(String(errorsOf()["cleanup-limited@r"])) - Date.now()
  assert.ok(until > 55 * MIN && until <= 60 * MIN, String(until))
  assert.deepEqual(events(), [])
  assert.match(logText(), /WATCH-LIMITED cleanup: .*풀리는 시각을 모른다/)
})

test("이유 파일 없이 끝난 정리는 한도 글이 있어도 표준 오류의 이유로 알린다", async () => {
  sweep(() => ({ reasons: null, stderr: "경고\ncleanup-sweep: orca terminal list 를 읽지 못해 살아 있는 worker 를 판정할 수 없다\n" }))
  await once()
  assert.deepEqual(texts(events()), ["cleanup: 종료 코드 2: orca terminal list 를 읽지 못해 살아 있는 worker 를 판정할 수 없다"])
})

test("열린 PR 조회도 한도 때문에만 실패하면 알리지 않고, 재설정 시각이 지나면 알린다", async () => {
  github({ state: { user: "me" }, lists: [{ query: {}, failure: { kind: "exit", code: 1, stderr: `RATE-LIMITED ${later(40 * MIN)} graphql: API rate limit already exceeded.\n` } }] })
  for (let i = 0; i < 3; i++) await once()
  assert.deepEqual(
    texts(events()).filter((text) => text.startsWith("prs:")),
    [],
  )
  assert.match(logText(), /WATCH-LIMITED prs: /)
  expire("prs-limited@r")
  await once()
  assert.match(texts(events()).find((text) => text.startsWith("prs:")) ?? "", /^prs: GitHub 조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다/)
})

test("다른 서비스의 몫을 남기려고 쉬는 동안 열린 PR 이 없다고 읽지 않고, 알리지 않으며, 로그에는 쉬는 시각마다 한 번만 남긴다", async (t) => {
  t.after(() => setMemoryReserve(null))
  github({ state: { user: "me" }, lists: [{ query: {}, rows: [MINE] }] })
  hook("tick")
  const seen = () => received("tick").at(-1)?.open_prs
  await once()
  assert.deepEqual(seen(), [MINE.number])
  const before = events().length
  setMemoryReserve({ until: Date.now() + 40 * MIN })
  for (let i = 0; i < 4; i++) await once()
  // 빈 목록이 아니라 읽지 못한 것이다
  assert.equal(seen(), null)
  assert.equal(events().length, before)
  const reserved = () =>
    logText()
      .split("\n")
      .filter((line) => line.startsWith("WATCH-RESERVED prs: "))
  assert.equal(reserved().length, 1, logText())
  assert.match(reserved()[0], /GH-RESERVED /)
  assert.doesNotMatch(logText(), /WATCH-(?:ERROR|LIMITED) prs/)
  // 다음 창에서 또 모자라면 새 시각으로 다시 남긴다
  setMemoryReserve({ until: Date.now() + 80 * MIN })
  await once()
  assert.equal(reserved().length, 2)
  setMemoryReserve(null)
  await once()
  assert.deepEqual(seen(), [MINE.number])
})

test("내 PR 의 작성자 조회가 한도에 걸린 것도 알리지 않는다", async () => {
  github({
    state: { user: "me" },
    lists: [{ query: {}, rows: [MINE] }],
    failures: { "repos.currentUser": Array.from({ length: 20 }, () => ({ kind: "exit" as const, code: 1, stderr: "API rate limit exceeded for user ID 7\n" })) },
  })
  await once()
  assert.deepEqual(
    texts(events()).filter((text) => text.startsWith("prs:")),
    [],
  )
  assert.match(logText(), /WATCH-LIMITED prs: .*내 PR 의 작성자를 정하지 못했다/)
})

// 한도에 걸린 gh 호출의 실패와, 그 실패만 나게 한 가짜 GitHub 다. 외부 PR 은 처음 보는 PR 이라 답글을 읽는다
const limitFailure = (until: string) => ({ kind: "exit" as const, code: 1, stderr: `RATE-LIMITED ${until} graphql: API rate limit already exceeded.\n` })
const OUTSIDE = { ...MINE, author: { login: "alice" } }
const outside = (number: number) => ({ ...OUTSIDE, number, url: `https://github.com/o/r/pull/${number}` })
const repeat = (failure: MemoryFailure) => Array.from({ length: 20 }, () => failure)

// 열린 PR 을 추적하는 클라우드 작업 기록 하나. 이미 있으면 그대로 둔다
const cloudFile = () => orchFile("state", "cloud-sessions.json")

function cloud(): void {
  if (existsSync(cloudFile())) return
  const at = Date.now() - 10 * MIN
  const row = { state: "pr-open", pr: 1, prBy: "mark", prAt: at, startedAt: at, launchedAt: at, url: "https://claude.ai/code/session_fake01", notified: { start: true, ci: true } } as const
  write(cloudFile(), JSON.stringify([cloudRow("c", repo, row)]))
}

let head: string

function gitRepo(): void {
  if (existsSync(join(repo, ".git"))) return
  const git = useGit(new MemoryGit())
  memoryLoopRepo(git, repo)
  must(git, ["push", "-q", "origin", "HEAD:refs/heads/feat/c"], repo)
  head = must(git, ["rev-parse", "HEAD"], repo).trim()
}

// 쓰기 권한이 있는 사람들(logins)의 해결되지 않은 스레드가 하나씩 달린 열린 클라우드 PR. failures 는 메서드마다의 실패다
function reviewed(failures: Partial<Record<MemoryMethod, MemoryFailure[]>>, logins = ["me"]): void {
  gitRepo()
  cloud()
  const at = later(0)
  const row = {
    ...MINE,
    title: "PR 1",
    headRefName: "feat/c",
    headRefOid: head,
    baseRefName: "main",
    isDraft: false,
    isCrossRepository: false,
    state: "OPEN",
    body: "<!-- orch-cloud c -->",
    createdAt: at,
    updatedAt: at,
    statusCheckRollup: [],
  }
  const reviewThreads = logins.map((login, n) => ({ id: `T${n}`, isResolved: false, comments: { nodes: [{ id: `C${n}`, author: { __typename: "User", login }, createdAt: at, body: "지적" }] } }))
  github({
    state: {
      user: "me",
      requiredChecks: { main: [] },
      permissions: Object.fromEntries(logins.map((login) => [login, "write"])),
      reviews: { 1: { pr: { headRefOid: head, state: "OPEN", author: { __typename: "User", login: "me" } }, reviewThreads } },
      rest: { "repos/o/r/pulls/1/comments?per_page=100": [logins.map((_, n) => ({ node_id: `C${n}`, id: n, html_url: `${MINE.url}#discussion_r${n}`, path: "src/a.ts", line: 1 }))] },
    },
    lists: [{ query: {}, rows: [row] }],
    failures,
  })
}

const LIMITED_STEPS = {
  ci: (until: string) =>
    github({ state: { user: "me" }, lists: [{ query: {}, rows: [{ ...MINE, baseRefName: "main" }] }], failures: { "repos.requiredChecks": Array.from({ length: 20 }, () => limitFailure(until)) } }),
  "external-prs": (until: string) => {
    config({ pipeline: { watch_authors: ["*"] } })
    github({ state: { user: "me" }, lists: [{ query: {}, rows: [outside(8)] }], failures: { "pulls.replyRows": Array.from({ length: 20 }, () => limitFailure(until)) } })
  },
  conflicts: (until: string) => reviewed({ "pulls.reviews": repeat(limitFailure(until)) }),
}
const errorsFrom = (rows: Json[], source: string) => texts(rows).filter((text) => text.startsWith(`${source}: `))

for (const [source, limit] of Object.entries(LIMITED_STEPS))
  test(`${source} 의 조회가 한도 때문에만 실패하면 알리지 않고, 재설정 시각이 지나면 알린다`, async () => {
    limit(later(40 * MIN))
    for (let i = 0; i < 3; i++) await once()
    assert.deepEqual(errorsFrom(events(), source), [])
    assert.match(logText(), new RegExp(`WATCH-LIMITED ${source}: `))
    expire(`${source}-limited@r`)
    await once()
    assert.match(errorsFrom(events(), source)[0] ?? "", /: GitHub 조회 한도가 재설정 시각을 넘겨서도 풀리지 않는다: .*RATE-LIMITED /)
  })

test("열린 PR 을 읽지 못해 단계를 건너뛴 사이 지난 기한으로 새 한도를 바로 알리지 않는다", async () => {
  LIMITED_STEPS.ci(later(40 * MIN))
  await once()
  expire("ci-limited@r")
  github({ state: { user: "me" }, lists: [{ query: {}, failure: limitFailure(later(20 * MIN)) }] })
  await once()
  LIMITED_STEPS.ci(later(50 * MIN))
  await once()
  assert.deepEqual(errorsFrom(events(), "ci"), [])
  assert.ok(Date.parse(String(errorsOf()["ci-limited@r"])) > Date.now())
})

test("외부 PR 하나는 한도에 걸리고 다른 하나는 고장이면 고장만 알린다", async () => {
  config({ pipeline: { watch_authors: ["*"] } })
  github({
    state: { user: "me" },
    lists: [{ query: {}, rows: [outside(8), outside(9)] }],
    failures: { "pulls.replyRows": [limitFailure(later(40 * MIN)), { kind: "exit", code: 1, stderr: "HTTP 502: Bad Gateway\n" }] },
  })
  await once()
  const [told, ...rest] = errorsFrom(events(), "external-prs")
  assert.deepEqual(rest, [])
  assert.match(told ?? "", /^external-prs: #9: gh api \S+ 가 종료 코드 1 로 끝났다: HTTP 502: Bad Gateway/)
  assert.doesNotMatch(told ?? "", /#8|RATE-LIMITED/)
  assert.match(logText(), /WATCH-LIMITED external-prs: .*#8: /)
})

for (const [name, method, stderr] of [
  ["스레드의 링크를", "repos.rest", "HTTP 403: API rate limit exceeded for user ID 7"],
  ["작성자의 권한을", "repos.permission", "HTTP 403: API rate limit exceeded for user ID 7"],
] as const)
  test(`클라우드 PR 의 리뷰 ${name} 한도 때문에만 읽지 못하면 알리지 않는다`, async () => {
    reviewed({ [method]: repeat({ kind: "exit", code: 1, stderr }) })
    for (let i = 0; i < 3; i++) await once()
    assert.deepEqual(errorsFrom(events(), "conflicts"), [])
    assert.match(logText(), /WATCH-LIMITED conflicts: .*#1 의 리뷰 .*API rate limit exceeded/)
  })

for (const [name, method] of [
  ["스레드를", "pulls.reviews"],
  ["스레드의 링크를", "repos.rest"],
] as const)
  test(`클라우드 PR 의 리뷰 ${name} 오류 글 없이 읽지 못하면, 응답에 든 댓글에 한도 문구가 있어도 고장으로 알린다`, async () => {
    reviewed({ [method]: repeat({ kind: "exit", code: 124, stdout: JSON.stringify([[{ body: "HTTP 429 가 나면 다시 시도한다" }]]) }) })
    await once()
    assert.match(errorsFrom(events(), "conflicts")[0] ?? "", /^conflicts: #1 의 리뷰 스레드.* 읽지 못했다/)
    assert.doesNotMatch(logText(), /WATCH-LIMITED conflicts: /)
  })

test("클라우드 PR 의 리뷰를 다른 이유로 읽지 못하면 알리고, 요청 번호와 시각만 다르면 되풀이해 쌓지 않는다", async () => {
  for (const id of ["A1B2", "C3D4", "E5F6"]) {
    reviewed({ "pulls.reviews": repeat({ kind: "exit", code: 1, stderr: `HTTP 502 요청 ${id} ${later(0)}` }) })
    await once()
  }
  assert.equal(errorsFrom(queuedEvents(), "conflicts").length, 1, JSON.stringify(queuedEvents()))
  assert.match(errorsFrom(queuedEvents(), "conflicts")[0], /#1 의 리뷰 스레드를 읽지 못했다/)
  assert.equal(errorsFrom(sentEvents(), "conflicts").length, 1)
})

test("리뷰 작성자 하나의 권한은 한도로, 다른 하나는 고장으로 읽지 못하면 고장을 알린다", async () => {
  reviewed({ "repos.permission": [limitFailure(later(40 * MIN)), { kind: "exit", code: 1, stderr: "HTTP 502" }] }, ["me", "you"])
  await once()
  assert.match(errorsFrom(events(), "conflicts")[0] ?? "", /#1 의 리뷰 작성자 권한을 읽지 못했다: me, you/)
})

test("적어 둔 권한 조회의 한도가 풀릴 시각을 지나면 10분을 기다리지 않고 다시 읽어, 옛 이유로 한도가 풀리지 않는다고 알리지 않는다", async () => {
  reviewed({ "repos.permission": repeat(limitFailure(later(5 * MIN))) })
  await once()
  await once()
  assert.equal(portCalls("repos.permission").length, 1, "한도가 남은 동안에는 다시 읽지 않는다")
  // 5분이 지난 것처럼 기록과 기한의 시각을 앞으로 옮긴다
  const text = readFileSync(cloudFile(), "utf8")
  write(cloudFile(), text.replace(/RATE-LIMITED [\d:.TZ-]+/, `RATE-LIMITED ${later(-MIN)}`))
  expire("conflicts-limited@r")
  reviewed({})
  await once()
  assert.equal(portCalls("repos.permission").length, 2)
  assert.deepEqual(errorsFrom(events(), "conflicts"), [])
})
