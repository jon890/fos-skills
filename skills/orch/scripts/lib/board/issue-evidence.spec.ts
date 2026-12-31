// 새 완료 근거로 이슈를 닫는 회차를 가짜 GitHub 로 끝까지 돌린다. 스펙: docs/features/board/board-refresh/spec.md REQ2
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { mock, test } from "node:test"
import { claimFixture, claimMarker, inClaim, ISSUE, KEY, ME, PEER, type ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { main as refreshMain, refresh, startBlocks } from "../../board/board-refresh.ts"
import { main as claimMain } from "../../board/board-claim.ts"
import { issueClaimLock } from "../distribution/claims.ts"
import { locked } from "../flock.ts"
import { withRun, type RunResult } from "../proc.ts"
import { HOUR } from "../github/refresh-budget.ts"
import { withGhCaller } from "../github/gh-caller.ts"
import { withOutside } from "../github/outside.ts"
import { insertedChecklist } from "../../core/issue-text.ts"
import { parseState } from "./refresh-state.schema.ts"
import { autoClose, syncIssues } from "./issues.ts"
import { refreshStore } from "./refresh-state.ts"

const SLUG = "jon890/fos-skills"
const NOW = Date.parse("2026-12-28T00:00:00Z")
const REOPENED = "2026-12-20T00:00:00Z"
const AFTER = "2026-12-21T00:00:00Z"
const LIST = "<!-- orch-completion-checklist -->\n- [x] 새 일 하나\n- [x] 새 일 둘"
const COMPLETES = `<!-- orch-completes-issue -->\n${ISSUE}`

type Edit = { at: string; editor: string; body: string; deleted?: boolean }
type Doc = { id: string; url: string; number: number; body: string; created: string; author: string; edits: Edit[]; unreadable?: boolean }
type Comment = { id: number; login: string; body: string; edited?: boolean }
type World = {
  issue: Doc & { state: string; updated: number }
  prs: (Doc & { mergedAt: string; repo?: string })[]
  reopened: { id: string; at: string }[]
  comments: Comment[]
  permissions: Record<string, string>
  bots: string[]
  viewer: string
  writes: string[][]
  reads: number
  // 근거를 n 번째로 읽기 직전에 부른다
  onProof?: (world: World, n: number) => void
  // 주면 근거의 댓글과 사건을 이 수만큼 나눠 준다
  pageSize?: number
  // 응답을 보내기 직전에 고친다. proof 는 닫기 직전의 근거 조회인지다
  onAnswer?: (page: any, q: string, proof: boolean) => void
  // 주면 GraphQL 응답의 머리말에 남은 한도를 적는다
  left?: (proof: boolean) => number
  // Orca 가 알림마다 돌려줄 결과. 없으면 모두 도착한다
  onSend?: (n: number) => "sent" | "refused" | "timeout"
  sends: string[]
  // 기본 브랜치의 되돌림 커밋과, PR 을 되돌린 PR 번호. fetchFails 면 기본 브랜치를 받지 못한다
  log?: { sha: string; message: string }[]
  reverters?: Record<number, number[]>
  fetchFails?: boolean
  onWrite?: (args: string[], world: World) => { status: number; stdout?: string } | undefined
}

// 기본은 사람이 다시 연 뒤 쓰기 권한자가 완료 목록을 통째로 새로 넣은 이슈다
function world(): World {
  return {
    issue: {
      id: "I_7",
      url: ISSUE,
      number: 7,
      body: LIST,
      created: "2026-12-01T00:00:00Z",
      author: "outsider",
      edits: [
        { at: AFTER, editor: "jon890", body: LIST },
        { at: "2026-12-01T00:00:00Z", editor: "outsider", body: "처음 쓴 글" },
      ],
      state: "OPEN",
      updated: 1,
    },
    prs: [],
    reopened: [{ id: "RE_1", at: REOPENED }],
    comments: [{ id: 1, ...claimMarker("jon890", ME) }],
    permissions: { jon890: "admin", helper: "write", outsider: "read" },
    bots: [],
    viewer: "jon890",
    writes: [],
    sends: [],
    reads: 0,
  }
}

const mergedPr = (extra: Partial<World["prs"][number]> = {}): World["prs"][number] => ({
  id: "PR_9",
  url: `https://github.com/${SLUG}/pull/9`,
  number: 9,
  body: COMPLETES,
  created: AFTER,
  author: "helper",
  edits: [],
  mergedAt: "2026-12-22T00:00:00Z",
  ...extra,
})

function github(w: World) {
  const http = (status: number, body: unknown) => ({ code: status < 400 ? 0 : 1, stdout: `HTTP/2.0 ${status} x\r\n\r\n${JSON.stringify(body)}`, stderr: "", timedOut: false })
  const actor = (login: string) => ({ __typename: w.bots.includes(login) ? "Bot" : "User", login })
  const doc = (d: Doc) => ({
    id: d.id,
    url: d.url,
    number: d.number,
    body: d.body,
    createdAt: d.created,
    lastEditedAt: d.edits[0]?.at ?? null,
    author: actor(d.author),
    userContentEdits: d.unreadable ? null : { nodes: d.edits.map((e) => ({ editedAt: e.at, deletedAt: e.deleted ? e.at : null, diff: e.body, editor: actor(e.editor) })) },
  })
  const page = { hasNextPage: false, endCursor: null }
  // 연결의 after 커서 뒤부터 한 쪽을 준다. 쪽 크기가 없으면 모두 준다
  const cut = (q: string, name: string, all: unknown[]) => {
    const from = Number(new RegExp(`${name}\\([^)]*after:"(\\d+)"`).exec(q)?.[1] ?? 0)
    const to = from + (w.pageSize ?? all.length)
    return { pageInfo: { hasNextPage: to < all.length, endCursor: to < all.length ? String(to) : null }, nodes: all.slice(from, to) }
  }
  const answer = (q: string, data: unknown, proof = false) => {
    const body = { data }
    w.onAnswer?.(body, q, proof)
    const done = http(200, body)
    if (!w.left) return done
    const left = w.left(proof)
    const limits = { resource: "graphql", limit: 5000, used: 5000 - left, remaining: left, reset: Math.floor(Date.now() / 1000) + 1800 }
    const lines = Object.entries(limits).map(([name, value]) => `x-ratelimit-${name}: ${value}`)
    return { ...done, stdout: done.stdout.replace("\r\n\r\n", `\r\n${lines.join("\r\n")}\r\n\r\n`) }
  }
  const events = () => ({
    totalCount: w.reopened.length + w.prs.length,
    pageInfo: page,
    nodes: [
      ...w.reopened.map((r) => ({ __typename: "ReopenedEvent", id: r.id, createdAt: r.at })),
      ...w.prs.map((p) => ({
        __typename: "CrossReferencedEvent",
        source: { __typename: "PullRequest", state: "MERGED", mergedAt: p.mergedAt, repository: { nameWithOwner: p.repo ?? SLUG }, ...doc(p) },
      })),
    ],
  })
  return {
    refreshPage(q: string | null) {
      const bucket = { limit: 5000, remaining: 4900, reset: Date.now() / 1000 + 3600 }
      if (q === null) return http(200, { resources: { graphql: bucket, core: bucket } })
      const rateLimit = { cost: 1 }
      if (q.includes("viewer{login}")) {
        w.onProof?.(w, ++w.reads)
        const comments = w.comments.map((c) => ({ databaseId: c.id, body: c.body, lastEditedAt: c.edited ? AFTER : null, author: actor(c.login) }))
        const issue = {
          ...doc(w.issue),
          state: w.issue.state,
          updatedAt: String(w.issue.updated),
          ...(q.includes("comments(") ? { comments: cut(q, "comments", comments) } : {}),
          ...(q.includes("timelineItems(") ? { timelineItems: cut(q, "timelineItems", events().nodes) } : {}),
        }
        return answer(q, { rateLimit, viewer: { login: w.viewer }, repository: { visibility: "PUBLIC", owner: { __typename: "User", login: "jon890" }, issue } }, true)
      }
      const facts = [...q.matchAll(/p(\d+):pullRequest/g)].map(([, n]) => {
        const nodes = (w.reverters?.[Number(n)] ?? []).map((by) => ({
          __typename: "CrossReferencedEvent",
          source: { __typename: "PullRequest", number: by, state: "MERGED", baseRefName: "main", repository: { nameWithOwner: SLUG }, body: `Reverts ${SLUG}#${n}` },
        }))
        const pr = {
          number: Number(n),
          state: "MERGED",
          body: "",
          updatedAt: "1",
          mergedAt: AFTER,
          lastEditedAt: null,
          baseRefName: "main",
          title: "PR",
          mergeCommit: { oid: n.padStart(40, "a") },
          author: actor("helper"),
        }
        return ["p" + n, { ...pr, userContentEdits: { totalCount: 0, nodes: [] }, timelineItems: { pageInfo: page, nodes } }]
      })
      if (facts.length) return answer(q, { rateLimit, repository: { defaultBranchRef: { name: "main" }, ...Object.fromEntries(facts) } })
      const rows = [...q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g)].map(([, row, n]) => {
        if (q.includes("projectItems")) return [row, { value: { number: Number(n), projectItems: { totalCount: 0, pageInfo: page, nodes: [] } } }]
        return [row, { value: { __typename: "Issue", ...doc(w.issue), state: w.issue.state, updatedAt: String(w.issue.updated), timelineItems: events() } }]
      })
      return answer(q, { rateLimit, ...Object.fromEntries(rows) })
    },
    refreshRest(args: readonly string[]) {
      const permission = /collaborators\/(.+)\/permission$/.exec(args[0])
      if (permission) return w.permissions[permission[1]] ? http(200, { permission: w.permissions[permission[1]] }) : http(404, {})
      w.writes.push([...args])
      const special = w.onWrite?.([...args], w)
      if (special) return special.stdout === undefined ? http(special.status, {}) : { code: 1, stdout: special.stdout, stderr: "", timedOut: true }
      const body = args.find((a) => a.startsWith("body="))?.slice(5)
      if (args.includes("state=closed")) {
        w.issue.state = "CLOSED"
        return http(200, { state: "closed" })
      }
      w.issue.updated++
      if (args[0] === "-X") {
        w.comments.find((c) => args[2].endsWith("/" + c.id))!.body = body!
        return http(200, {})
      }
      const id = 100 + w.comments.length
      w.comments.push({ id, login: w.viewer, body: body! })
      return http(201, { id })
    },
  }
}

type Options = { config?: Record<string, unknown>; machine?: string; item?: Record<string, unknown>; record?: Record<string, unknown>; closure?: Record<string, unknown>; run?: boolean }

function fixture({ config = { issues: { auto_close: true } }, machine, item, record, closure = { closed: true }, run = true }: Options = {}): ClaimFixture {
  const f = claimFixture([], {}, { status: "done", ...item })
  writeFileSync(join(f.repo, ".orch", "config.json"), JSON.stringify(config))
  f.env.ORCH_MACHINE_DIR = join(f.root, "machine")
  f.env.ORCH_MACHINE_CONFIG = join(f.root, "machine-config.json")
  f.env.ORCH_GH_CACHE = "0"
  if (machine !== undefined) writeFileSync(f.env.ORCH_MACHINE_CONFIG, machine)
  const file = join(f.repo, ".orch", "state", "issues.json")
  mkdirSync(dirname(file), { recursive: true })
  const linked = {
    item: "feat-a",
    feature: null,
    issue: ISSUE,
    source: "explicit",
    repo: f.repo,
    state: "linked",
    lastStatus: "done",
    mergedPrs: null,
    finalPr: null,
    missing: 0,
    linkedAt: "2026-12-02T00:00:00Z",
    ...record,
  }
  writeFileSync(file, JSON.stringify({ baseline: {}, items: { "feat-a": linked }, closures: { [KEY]: closure } }))
  if (run) {
    const runs = join(f.repo, ".orch", "state", "loop-runs")
    mkdirSync(runs, { recursive: true })
    writeFileSync(join(runs, "run_1.json"), JSON.stringify({ run: "run_1", registered_at: "2026-12-01T00:00:00Z" }))
  }
  return f
}

// 회차가 보내는 Orca 알림에 답한다. git 은 fixture 의 메모리 저장소가 답한다
function withOrca<T>(f: ClaimFixture, w: World, action: () => T): T {
  const reply = (code: number, body: unknown, timedOut = false): RunResult => ({ code, stdout: body ? JSON.stringify(body) : "", stderr: "", timedOut })
  return withRun(([exe, ...args], opts = {}) => {
    if (exe === "git" && args.includes("fetch")) return reply(w.fetchFails ? 1 : 0, null)
    if (exe === "git" && args.includes("rev-list")) return reply(1, null)
    if (exe === "git" && args.includes("log")) return { ...reply(0, null), stdout: (w.log ?? []).map((c) => `${c.sha}\0${c.message}\x01\n`).join("") }
    if (exe === "git") return f.git.run(args, { cwd: opts.cwd ?? f.repo, input: opts.input })
    assert.ok(args.includes("send"), [exe, ...args].join(" "))
    w.sends.push(args[args.indexOf("--subject") + 1])
    const result = w.onSend?.(w.sends.length) ?? "sent"
    if (result === "timeout") return reply(1, null, true)
    if (result === "refused") return reply(1, { ok: false, error: { code: "terminal_not_found", message: "없다" } })
    return reply(0, { ok: true, result: { message: { id: "msg_" + w.sends.length } } })
  }, action)
}

type Round = Awaited<ReturnType<typeof refresh>>

// 한 시간씩 옮기며 회차를 돈다. before 는 회차 직전에 부른다
async function rounds(f: ClaimFixture, w: World, count: number, before: (round: number) => void = () => {}, mode: { preview?: boolean; ask?: boolean } = {}): Promise<Round[]> {
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    return await inClaim(f, () =>
      withOrca(f, w, () =>
        withOutside(github(w), async () => {
          const results: Round[] = []
          for (let i = 1; i <= count; i++) {
            before(i)
            results.push(await refresh(f.repo, f.board, !mode.ask, !!mode.preview, Date.now() + 30000, !!mode.ask))
            mock.timers.tick(HOUR)
          }
          return results
        }),
      ),
    )
  } finally {
    mock.timers.reset()
  }
}

const candidate = (r: Round) => r.state?.candidates.find((c) => c.key === KEY)
const closes = (w: World) => w.writes.filter((args) => args.includes("state=closed")).length
const records = (f: ClaimFixture) => JSON.parse(readFileSync(join(f.repo, ".orch", "state", "issues.json"), "utf8")).closures[KEY]

test("켠 뒤 첫 회차는 닫을 목록만 알리고 다음 회차에 근거 댓글을 달고 닫는다", async () => {
  const f = fixture()
  const w = world()
  const [first, second, third] = await rounds(f, w, 3, (i) => {
    if (i === 2) assert.deepEqual(w.writes, [])
  })
  assert.match(candidate(first)!.reason, /자동 닫기 대상/)
  assert.deepEqual(second.closed, [`feat-a ${ISSUE} completed`], candidate(second)?.hold)
  assert.equal(w.issue.state, "CLOSED")
  assert.match(w.comments.at(-1)!.body, /완료 체크 목록이 모두 끝났습니다[\s\S]*다시 열어 주세요/)
  assert.equal(candidate(second), undefined)
  assert.equal(closes(w), 1)
  assert.deepEqual(third.closed, [])
  assert.equal(records(f).again.RE_1.closed, true)
  assert.equal(second.stats!.rest >= 3, true)
})

test("머지된 PR 이 이슈 전체 완료를 적었으면 그 PR 번호를 근거로 남기고 닫는다", async () => {
  const w = world()
  w.issue.body = "할 일을 적은 글"
  w.issue.edits = []
  w.prs = [mergedPr()]
  const [, second] = await rounds(fixture(), w, 2)
  assert.equal(second.closed?.length, 1, candidate(second)?.hold)
  assert.match(w.comments.at(-1)!.body, /PR #9/)
})

const merge = (n: number) => String(n).padStart(40, "a")

// 이슈 전체를 끝냈다고 적은 PR 하나만 근거인 회차다
const revertCases: [string, Partial<World>, number][] = [
  ["되돌림 PR 이 머지됐으면 닫지 않는다", { reverters: { 9: [10] } }, 0],
  ["되돌림 PR 을 다시 되돌렸으면 닫는다", { reverters: { 9: [10], 10: [11] } }, 1],
  ["기본 브랜치 커밋이 머지 커밋을 되돌렸으면 닫지 않는다", { log: [{ sha: "b".repeat(40), message: `Revert\n\nThis reverts commit ${merge(9)}.` }] }, 0],
  [
    "되돌린 커밋을 다시 되돌렸으면 닫는다",
    {
      log: [
        { sha: "c".repeat(40), message: `Reapply\n\nThis reverts commit ${"b".repeat(40)}.` },
        { sha: "b".repeat(40), message: `Revert\n\nThis reverts commit ${merge(9)}.` },
      ],
    },
    1,
  ],
  ["기본 브랜치를 새로 받지 못했으면 닫기를 미룬다", { fetchFails: true }, 0],
]
for (const [name, extra, expected] of revertCases)
  test("새 근거로 닫을 때 완료를 적은 PR 을 " + name, async () => {
    const w = Object.assign(world(), { prs: [mergedPr()] }, extra)
    Object.assign(w.issue, { body: "글", edits: [] })
    const [, second] = await rounds(fixture(), w, 2)
    assert.equal(closes(w), expected, candidate(second)?.hold)
    if (!expected) {
      assert.deepEqual(w.writes, [])
      assert.match(candidate(second)!.hold!, /되돌/)
    }
  })

test("편집 기록을 읽지 못한 PR 은 근거에서만 빼고, 다른 근거로는 닫는다", async () => {
  const w = world()
  w.prs = [mergedPr({ unreadable: true })]
  await rounds(fixture(), w, 2)
  assert.equal(closes(w), 1)
  assert.doesNotMatch(w.comments.at(-1)!.body, /PR #9/)
  const only = world()
  Object.assign(only.issue, { body: "글", edits: [] })
  only.prs = [mergedPr({ unreadable: true })]
  await rounds(fixture(), only, 2)
  assert.deepEqual(only.writes, [])
})

test("쓰기 권한자가 지금 개정을 승인하면 외부 기여자의 근거로 닫고, 고친 승인이나 옛 개정의 승인은 받지 않는다", async () => {
  const sha = createHash("sha256").update(LIST).digest("hex")
  const text = (at: string) => `<!-- orch-approve-completion v1 -->\n${ISSUE} I_7 ${at} ${sha}`
  for (const [comment, closed] of [
    [{ id: 5, login: "helper", body: text(AFTER) }, 1],
    [{ id: 5, login: "helper", body: text(AFTER), edited: true }, 0],
    [{ id: 5, login: "helper", body: text("2026-12-20T12:00:00Z") }, 0],
    [{ id: 5, login: "outsider", body: text(AFTER) }, 0],
  ] as const) {
    const w = world()
    w.issue.edits[0].editor = "outsider"
    w.comments.push({ ...comment })
    const [, second] = await rounds(fixture(), w, 2)
    assert.equal(closes(w), closed)
    if (!closed) assert.equal(candidate(second)!.approval, text(AFTER))
  }
})

// 닫지 않는 이유마다 하나. 두 회차를 돌려 닫기를 시작한 뒤에도 GitHub 에 쓰지 않는지 본다
const holds: Record<string, { change: (w: World) => void; hold: RegExp }> = {
  "다시 연 기록이 최신순이고 근거가 마지막으로 열기 전 글이면": { change: (w) => w.reopened.unshift({ id: "RE_2", at: "2026-12-22T00:00:00Z" }), hold: /다시 연 뒤에 쓴 완료 근거가 없다/ },
  "근거가 다시 열기 전에 쓴 글이면": { change: (w) => (w.reopened = [{ id: "RE_1", at: "2026-12-22T00:00:00Z" }]), hold: /다시 연 뒤에 쓴 완료 근거가 없다/ },
  "근거 PR 의 본문을 다시 열기 전에 썼으면": {
    change: (w) => {
      Object.assign(w.issue, { body: "글", edits: [] })
      w.prs = [mergedPr({ created: "2026-12-19T00:00:00Z" })]
    },
    hold: /다시 연 뒤에 쓴 완료 근거가 없다/,
  },
  "쓰기 권한이 없는 사람이 근거를 썼으면": { change: (w) => (w.issue.edits[0].editor = "outsider"), hold: /쓰기 권한/ },
  "앱이 근거를 썼으면": { change: (w) => (w.bots = ["jon890"]), hold: /쓰기 권한/ },
  "권한자가 다른 줄만 고쳤으면": { change: (w) => (w.issue.edits[1].body = LIST + "\n\n앞 글"), hold: /쓰기 권한/ },
  "권한자가 남이 쓴 목록에 체크만 했으면": { change: (w) => (w.issue.edits[1].body = LIST.replaceAll("[x]", "[ ]")), hold: /쓰기 권한/ },
  "이미 있던 체크 줄에 글을 붙였으면": {
    change: (w) => {
      w.issue.edits[1].body = "<!-- orch-completion-checklist -->\n- [x] 배포한다"
      w.issue.body = w.issue.edits[0].body = "<!-- orch-completion-checklist -->\n- [x] 배포한다 (실패해서 다시 해야 한다)"
    },
    hold: /쓰기 권한/,
  },
  "권한자가 남이 쓴 목록 위에 표식만 붙였으면": { change: (w) => (w.issue.edits[1].body = "- [x] 새 일 하나\n- [ ] 새 일 둘"), hold: /쓰기 권한/ },
  "근거 PR 이 다른 저장소의 PR 이면": {
    change: (w) => {
      w.issue.edits[0].editor = "outsider"
      w.prs = [mergedPr({ repo: "other/app" })]
    },
    hold: /쓰기 권한/,
  },
  "근거 PR 의 본문을 머지 뒤에 고쳤으면": {
    change: (w) => {
      w.issue.edits[0].editor = "outsider"
      w.prs = [
        mergedPr({
          edits: [
            { at: "2026-12-23T00:00:00Z", editor: "helper", body: COMPLETES },
            { at: AFTER, editor: "helper", body: "앞 글" },
          ],
        }),
      ]
    },
    hold: /쓰기 권한/,
  },
  "지금 계정에 쓰기 권한이 없으면": { change: (w) => ((w.permissions.reader = "read"), (w.viewer = "reader")), hold: /이슈를 쓸 권한이 없다/ },
  "저장소가 비공개이고 다른 소유자의 것이면": {
    change: (w) => (w.onAnswer = (page, _, proof) => proof && Object.assign(page.data.repository, { visibility: "PRIVATE", owner: { __typename: "Organization", login: "company" } })),
    hold: /비공개 저장소/,
  },
  "근거 조회에 부분 오류가 섞였으면": {
    change: (w) => (w.onAnswer = (page, _, proof) => proof && (page.errors = [{ path: ["repository", "issue", "timelineItems"], message: "일부 실패" }])),
    hold: /완료 근거를 읽지 못했다/,
  },
  "마지막 쪽인지 알 수 없으면": {
    change: (w) => (w.onAnswer = (page, _, proof) => proof && (page.data.repository.issue.comments.pageInfo = { endCursor: null })),
    hold: /마지막 페이지/,
  },
  "쪽을 넘기는 사이에 이슈가 바뀌었으면": {
    change: (w) => {
      w.pageSize = 1
      w.comments.push({ id: 2, login: "outsider", body: "글" })
      w.onProof = (now, n) => n === 2 && now.issue.updated++
    },
    hold: /읽는 동안 이슈가 바뀌었다/,
  },
  "뒤쪽 댓글에서 이미 놓은 이슈면": {
    change: (w) => {
      w.pageSize = 1
      w.comments.push({ id: 2, ...claimMarker("jon890", ME, { kind: "release" }) })
    },
    hold: /맡은 쪽 없음/,
  },
  "뒤쪽 사건에서 다시 열렸으면": {
    change: (w) => {
      w.pageSize = 1
      w.reopened.push({ id: "RE_2", at: "2026-12-27T00:00:00Z" })
    },
    hold: /다시 연 뒤에 쓴 완료 근거가 없다/,
  },
  "앞 개정이 지워져 비교할 수 없으면": { change: (w) => (w.issue.edits[1].deleted = true), hold: /쓰기 권한/ },
  "PR 근거가 있어도 이슈 본문에 할 일이 남았으면": {
    change: (w) => {
      Object.assign(w.issue, { body: "- [ ] 남은 일", edits: [] })
      w.prs = [mergedPr()]
    },
    hold: /끝나지 않은 할 일/,
  },
  "다른 인스턴스가 맡았으면": { change: (w) => (w.comments = [{ id: 1, ...claimMarker("jon890", PEER) }]), hold: /맡음/ },
  "맡은 쪽이 없으면": { change: (w) => (w.comments = []), hold: /맡은 쪽 없음/ },
  "다른 인스턴스로 넘기는 중이면": {
    change: (w) => w.comments.push({ id: 2, ...claimMarker("jon890", ME, { kind: "handoff", to: PEER.id, toName: PEER.name, handoff: "ho-1" }) }),
    hold: /넘기는 중/,
  },
}
for (const [name, { change, hold }] of Object.entries(holds)) {
  test(`${name} 닫지 않고 이유를 후보에 남긴다`, async () => {
    const w = world()
    change(w)
    const [, second] = await rounds(fixture(), w, 2)
    assert.match(candidate(second)?.hold ?? "", hold)
    assert.deepEqual(w.writes, [])
    assert.equal(w.issue.state, "OPEN")
  })
}

for (const [name, options] of Object.entries<Options>({
  "연결된 항목이 진행 중이면": { item: { status: "doing" } },
  "인계로 내린 항목이면": { record: { state: "handed-off" } },
  "사람이 다시 연 이슈가 아니면(아직 닫은 적이 없으면)": { closure: {} },
  "업무에서 연결한 이슈인데 그 설정이 꺼져 있으면": { record: { source: "task" } },
})) {
  test(`${name} 닫기 대상으로 올리지 않는다`, async () => {
    const w = world()
    const [first, second] = await rounds(fixture(options), w, 2)
    for (const r of [first, second]) assert.ok(!candidate(r)?.closable)
    assert.deepEqual(w.writes, [])
  })
}

test("댓글을 단 뒤 닫기 직전에 이슈가 바뀌면 닫지 않고 댓글을 고친다", async () => {
  const changes: ((w: World) => void)[] = [
    (w) => (w.issue.body = LIST + "\n- [ ] 더 할 일"),
    (w) => w.reopened.push({ id: "RE_2", at: "2026-12-27T00:00:00Z" }),
    (w) => w.comments.push({ id: 50, login: "outsider", body: "아직 안 됩니다" }),
    (w) => (w.issue.state = "CLOSED"),
  ]
  for (const change of changes) {
    const w = world()
    w.onProof = (now, n) => n === 2 && change(now)
    const [, second] = await rounds(fixture(), w, 2)
    assert.equal(closes(w), 0)
    assert.match(candidate(second)!.hold!, /닫기 직전에/)
    assert.match(w.comments.find((c) => c.body.includes("orch-issue-close"))!.body, /닫지 않았습니다/)
  }
})

test("닫는 도중 남은 한도가 다른 서비스의 몫보다 적어져도 시작한 닫기는 끝내고, 바뀌었다는 댓글을 남기지 않는다", async () => {
  const f = fixture({ machine: JSON.stringify({ limits: { github_graphql_reserve: 1500 } }) })
  const w = world()
  w.left = (proof) => (proof ? 1499 : 1501)
  await withGhCaller("board auto-refresh", () => rounds(f, w, 2))
  assert.equal(w.issue.state, "CLOSED")
  assert.equal(w.writes.length, 2, JSON.stringify(w.writes))
  assert.doesNotMatch(w.comments.at(-1)!.body, /닫지 않았/)
})

test("닫기 직전에 보드 항목이 다시 진행 중이 되거나 설정을 끄면 닫지 않는다", async () => {
  for (const edit of [
    (f: ClaimFixture) => writeFileSync(f.board, readFileSync(f.board, "utf8").replace('"done"', '"doing"')),
    (f: ClaimFixture) => writeFileSync(join(f.repo, ".orch", "config.json"), "{}"),
  ]) {
    const f = fixture()
    const w = world()
    w.onProof = (_, n) => n === 2 && edit(f)
    await rounds(f, w, 2)
    assert.equal(closes(w), 0)
  }
})

test("닫은 뒤 사람이 다시 열면 같은 근거로 닫지 않고, 그 뒤에 새로 쓴 근거로만 닫는다", async () => {
  const w = world()
  const f = fixture()
  const later = "2026-12-28T02:30:00Z"
  await rounds(f, w, 6, (i) => {
    if (i === 3) {
      assert.equal(closes(w), 1)
      w.issue.state = "OPEN"
      w.issue.updated++
      w.reopened.push({ id: "RE_2", at: new Date().toISOString() })
    }
    if (i === 6) {
      assert.equal(closes(w), 1)
      const body = "<!-- orch-completion-checklist -->\n- [x] 다시 연 뒤의 일"
      w.issue.edits = [
        { at: later, editor: "helper", body },
        { at: "2026-12-28T02:10:00Z", editor: "helper", body: "목록을 지운 글" },
      ]
      w.issue.body = body
      w.issue.updated++
    }
  })
  assert.equal(closes(w), 2)
  assert.deepEqual(Object.keys(records(f).again), ["RE_1", "RE_2"])
})

test("완료 댓글의 응답을 놓치면 다음 회차가 그 댓글을 찾아 쓰고 새로 달지 않는다", async () => {
  const w = world()
  let lost = false
  w.onWrite = (args, now) => {
    if (lost || !args[0].endsWith("/comments")) return undefined
    lost = true
    now.comments.push({ id: 77, login: "jon890", body: args.find((a) => a.startsWith("body="))!.slice(5) })
    return { status: 0, stdout: "" }
  }
  const [, second, third] = await rounds(fixture(), w, 3)
  assert.match(candidate(second)!.hold!, /응답/)
  assert.equal(third.closed?.length, 1)
  assert.equal(w.comments.filter((c) => c.body.includes("orch-issue-close")).length, 1)
})

test("GitHub 가 댓글을 거절하면 닫지 않고 다음 회차에 새로 단다", async () => {
  const w = world()
  let refused = false
  w.onWrite = () => {
    if (refused) return undefined
    refused = true
    return { status: 422 }
  }
  const [, second, third] = await rounds(fixture(), w, 3)
  assert.match(candidate(second)!.hold!, /댓글을 달지 못했다/)
  assert.equal(third.closed?.length, 1)
})

test("설정이 꺼져 있으면 지금처럼 후보만 내고 근거를 더 읽거나 쓰지 않는다", async () => {
  const w = world()
  const f = fixture({ config: {} })
  const [first, second] = await rounds(f, w, 2)
  for (const r of [first, second]) {
    assert.match(candidate(r)!.reason, /^완료 근거 확인 필요, 완료 목록, 다시 열린 이슈$/)
    assert.equal(r.state!.closing, undefined)
  }
  assert.equal(w.reads, 0)
  assert.deepEqual(w.writes, [])
})

test("미리 보기와 q 의 회차는 이슈를 닫지 않는다", async () => {
  for (const mode of [{ preview: true }, { ask: true }]) {
    const w = world()
    await rounds(fixture(), w, 3, undefined, mode)
    assert.deepEqual(w.writes, [])
  }
})

test("저장소 설정이 머신 설정보다 우선하고, 어느 쪽이든 틀리면 닫지 않는다", async () => {
  const on = JSON.stringify({ issues: { auto_close: true } })
  const cases: [Options, boolean][] = [
    [{ config: {}, machine: on }, true],
    [{ config: { issues: { auto_close: false } }, machine: on }, false],
    [{ config: { issues: { auto_close: true } }, machine: JSON.stringify({ issues: { auto_close: false } }) }, true],
    [{ config: { issues: { auto_close: "true" } }, machine: on }, false],
    [{ config: {}, machine: JSON.stringify({ issues: { auto_close: "true" } }) }, false],
    [{ config: {}, machine: JSON.stringify({ issues: { auto_close: true, other: 1 } }) }, false],
    [{ config: {}, machine: "{" }, false],
    [{ config: {}, machine: JSON.stringify({ capacity: { slot_max: "틀림" }, issues: { auto_close: true } }) }, true],
    [{ config: {} }, false],
    [{ config: { issues: { close_by_conditions: true } } }, false],
  ]
  for (const [options, expected] of cases) {
    const f = fixture(options)
    assert.equal(await inClaim(f, () => autoClose(f.repo)), expected, JSON.stringify(options))
  }
})

test("다시 연 이슈를 상주 루프의 틱은 예전 완료 판정으로 닫지 않는다", async () => {
  const f = fixture()
  assert.deepEqual(await inClaim(f, () => syncIssues(f.repo)), [])
  assert.deepEqual(JSON.parse(readFileSync(f.state, "utf8")).calls, [])
})

test("이슈를 닫는 동안에는 맡음을 놓지 못하고 기다린다", async () => {
  const f = fixture({ run: false })
  const gh = () => JSON.parse(readFileSync(f.state, "utf8")).issues[KEY].comments
  const state = JSON.parse(readFileSync(f.state, "utf8"))
  state.issues[KEY].comments = [{ id: 1, ...claimMarker("jon890", ME) }]
  writeFileSync(f.state, JSON.stringify(state))
  await inClaim(f, async () => {
    let released: Promise<number> | undefined
    await locked(issueClaimLock(KEY), async () => {
      released = claimMain(["unclaim", "feat-a", "--repo", f.repo])
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.equal(gh().length, 1)
    })
    assert.equal(await released, 0)
    assert.equal(gh().length, 2)
  })
})

test("한 회차에 정한 수까지만 닫고 나머지는 다음 회차에 닫는다", async () => {
  const f = fixture()
  const w = world()
  const file = join(f.repo, ".orch", "state", "issues.json")
  const data = JSON.parse(readFileSync(file, "utf8"))
  const items = []
  const urls = [7, 8, 9, 10, 11].map((n) => ISSUE.replace(/7$/, String(n)))
  for (const [i, issue] of urls.entries()) {
    const id = "feat-" + i
    items.push({ id, title: "기능", status: "done", issue })
    data.items[id] = { ...data.items["feat-a"], item: id, issue }
    data.closures[KEY.replace(/7$/, String(i + 7))] = { closed: true }
  }
  delete data.items["feat-a"]
  writeFileSync(file, JSON.stringify(data))
  writeFileSync(f.board, JSON.stringify({ items }))
  // 이슈마다 따로인 상태를 번호로 고른다
  const each = new Map([7, 8, 9, 10, 11].map((n) => [n, { ...world(), issue: { ...world().issue, number: n } }]))
  const pick = (text: string) => each.get(Number(/issues?\/(\d+)|issue\(number:(\d+)/.exec(text)?.slice(1).find(Boolean)))!
  const closed: number[] = []
  const base = github(w)
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    await inClaim(f, () =>
      withOrca(f, w, () =>
        withOutside(
          {
            refreshPage(q) {
              if (q?.includes("viewer{login}")) return github(pick(q)).refreshPage(q)
              if (!q || q.includes("projectItems")) return base.refreshPage(q)
              const answer = base.refreshPage(q)
              const [head, body] = answer.stdout.split("\r\n\r\n")
              const page = JSON.parse(body)
              for (const [, row, n] of q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g)) Object.assign(page.data[row].value, { number: Number(n), state: each.get(Number(n))!.issue.state })
              return { ...answer, stdout: `${head}\r\n\r\n${JSON.stringify(page)}` }
            },
            refreshRest(args) {
              const path = args.find((a) => a.startsWith("repos/"))!
              return path.includes("collaborators") ? base.refreshRest(args) : github(pick(path)).refreshRest(args)
            },
          },
          async () => {
            for (let i = 0; i < 3; i++) {
              const r = await refresh(f.repo, f.board, true, false, Date.now() + 30000)
              closed.push(r.closed?.length ?? -1)
              mock.timers.tick(HOUR)
            }
          },
        ),
      ),
    )
  } finally {
    mock.timers.reset()
  }
  assert.deepEqual(closed, [0, 3, 2])
  assert.ok(existsSync(refreshStore(f.board, f.repo, f.env.ORCH_MACHINE_DIR).dir))
})

for (const [name, broken] of Object.entries<(page: any, q: string) => void>({
  "이슈 조회가 실패한": (page, q) => !q.includes("projectItems") && (page.errors = [{ path: ["r0"], message: "실패" }]),
  "이슈는 읽었지만 연결된 PR 조회가 실패한": (page, q) => {
    for (const [, row, n] of q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g)) if (n === "9") page.errors = [{ path: [row], message: "실패" }]
  },
})) {
  test(`켠 뒤 ${name} 회차는 첫 회차로 치지 않고, 목록을 알린 다음 회차에야 닫는다`, async () => {
    const w = world()
    const f = fixture({ item: { pr: 9 } })
    let round = 0
    w.onAnswer = (page, q, proof) => {
      if (proof) return
      for (const [, row, n] of q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g))
        if (n === "9") page.data[row] = { value: { __typename: "PullRequest", number: 9, state: "CLOSED", updatedAt: "v", isDraft: false, headRefName: "b" } }
      if (round === 1) broken(page, q)
    }
    const results = await rounds(f, w, 3, (i) => {
      round = i
      assert.equal(closes(w), 0)
    })
    assert.equal(candidate(results[0]), undefined)
    assert.ok(candidate(results[1])?.closable)
    assert.equal(closes(w), 1)
  })
}

test("Project 를 읽을 권한이 없는 저장소에서도 첫 회차 다음에 닫는다", async () => {
  const w = world()
  w.onAnswer = (page, q) => {
    if (q.includes("projectItems")) Object.assign(page, { data: undefined, errors: [{ type: "INSUFFICIENT_SCOPES", message: "scopes" }] })
  }
  const [, second] = await rounds(fixture(), w, 2)
  assert.equal(second.state!.results[KEY + "/project"].status, "failed")
  assert.equal(closes(w), 1)
})

test("이슈와 PR 을 모두 읽은 회차만 첫 회차로 친다", () => {
  const blocks = (extra: object, error?: string) => startBlocks({ ...parseState(), ...extra } as never, "run", error)
  const read = (status: string, key = KEY) => ({ results: { [key]: { revision: "r", status } } })
  assert.deepEqual(blocks(read("ok")), [])
  assert.deepEqual(blocks(read("failed", KEY + "/project")), [])
  assert.deepEqual(blocks(read("ok"), "실행 시한"), ["실행 시한"])
  for (const state of [{ ...read("ok"), pending: [KEY] }, read("failed"), read("deferred")]) assert.deepEqual(blocks(state), ["읽지 못한 대상 " + KEY])
})

for (const result of ["refused", "timeout"] as const) {
  const name = result === "refused" ? "전송이 거절되면" : "도착을 확인하지 못하면"
  test(`목록 알림의 ${name} 다시 보내고, 도착을 확인한 다음 회차에야 닫는다`, async () => {
    const w = world()
    w.onSend = (n) => (n <= 2 ? result : "sent")
    const f = fixture()
    const results = await rounds(f, w, 4, (i) => {
      assert.equal(closes(w), 0)
      assert.equal(w.sends.filter((s) => s.startsWith("BOARD-REFRESH")).length, i - 1)
    })
    assert.deepEqual(
      results.map((r) => !!r.state!.closing!.armed),
      [false, false, true, true],
    )
    assert.equal(closes(w), 1)
    // 시작한 뒤에는 닫은 알림만 더 간다
    assert.deepEqual(
      w.sends.map((s) => s.split(" ")[0]),
      ["BOARD-REFRESH", "BOARD-REFRESH", "BOARD-REFRESH", "ISSUE-CLOSED"],
    )
  })
}

test("목록 알림을 받을 Run 이 없으면 닫기를 시작하지 않는다", async () => {
  const w = world()
  const f = fixture({ run: false })
  const results = await rounds(f, w, 3)
  assert.deepEqual(w.writes, [])
  assert.deepEqual(startBlocks(results[2].state!, null), ["목록 알림을 받을 Run 이 없는 이슈 " + KEY])
})

test("늘 읽지 못하는 PR 때문에 닫기를 시작하지 못하면 --show 가 그 번호를 한 줄로 보인다", async () => {
  const w = world()
  const f = fixture({ item: { pr: 9 } })
  w.onAnswer = (page, q) => {
    for (const [, row, n] of q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g)) if (n === "9") page.errors = [{ path: [row], message: "없다" }]
  }
  await rounds(f, w, 3)
  assert.deepEqual(w.writes, [])
  const lines: string[] = []
  const log = mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")))
  try {
    assert.equal(await inClaim(f, () => withOrca(f, w, () => refreshMain(["--show", "--repo", f.repo]))), 0)
  } finally {
    log.mock.restore()
  }
  assert.deepEqual(
    lines.filter((line) => line.startsWith("자동 닫기 시작 전")),
    [`자동 닫기 시작 전: 읽지 못한 대상 ${SLUG}#9`],
  )
})

test("조회가 끊긴 회차에는 읽은 이슈도 닫으려 하지 않는다", async () => {
  const w = world()
  let round = 0
  w.onAnswer = (_, q) => {
    // Project 를 읽다가 조회 시한이 지난다. 판정할 시간은 남아 있다
    if (round === 2 && q.includes("projectItems")) mock.timers.tick(26000)
  }
  const [, second] = await rounds(fixture(), w, 2, (i) => (round = i))
  assert.match(second.error!, /시한/)
  assert.deepEqual(second.state!.closing!.tried, {})
  assert.equal(w.reads, 0)
})

test("댓글 응답을 놓치고 댓글도 찾지 못하면 새로 달지 않고 끝낼 방법을 알린다", async () => {
  const w = world()
  w.onWrite = (args) => (args[0].endsWith("/comments") ? { status: 0, stdout: "" } : undefined)
  const results = await rounds(fixture(), w, 4)
  assert.equal(w.writes.length, 1)
  assert.match(candidate(results[3])!.hold!, /직접 닫는다/)
})

test("앞 개정에 표식이 있으면 목록을 통째로 바꿔도 새로 넣은 것으로 보지 않는다", () => {
  assert.equal(insertedChecklist(LIST, "처음 쓴 글"), true)
  assert.equal(insertedChecklist(LIST, "<!-- orch-completion-checklist -->\n- [x] 옛 일"), false)
  assert.equal(insertedChecklist(LIST, "- 새 일 하나"), false)
})

test("다시 연 이슈의 기존 근거 닫기는 첫 답을 받기 전까지만 한다", async () => {
  for (const started of [false, true]) {
    const f = fixture({ config: { issues: { auto_close: true, close_by_conditions: true } } })
    if (started) writeFileSync(join(f.repo, ".orch", "state", "issue-conditions.json"), JSON.stringify({ start: { at: AFTER, list: "a", except: [] }, records: [], claims: {}, told: {} }))
    const w = world()
    await rounds(f, w, 3)
    assert.equal(closes(w), started ? 0 : 1)
  }
})
