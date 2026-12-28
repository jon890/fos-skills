// 이슈의 끝나는 조건으로 닫을 목록을 만드는 회차를 가짜 GitHub 로 끝까지 돌린다. 스펙: docs/features/board/board-refresh/spec.md REQ2, REQ8
// 모든 회차에서 GitHub 에 쓰는 호출이 없는지 함께 본다
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { mock, test } from "node:test"
import { claimFixture, claimMarker, inClaim, ISSUE, KEY, ME, PEER, type ClaimFixture } from "../../../tests/helpers/claims-fixture.ts"
import { main as conditionsMain } from "../../board/board-conditions.ts"
import { refresh } from "../../board/board-refresh.ts"
import { conditionBlock } from "../../core/issue-text.ts"
import { HOUR, shareLeft } from "../github/refresh-budget.ts"
import { machineGhDir } from "../github/gh-rate-limit.ts"
import { withOutside } from "../github/outside.ts"
import { withRun, withRunAsync, type RunResult } from "../proc.ts"
import type { Conditions } from "./issue-conditions.ts"
import { closeByConditions, issueLinks, tellsConditions } from "./issues.ts"
import { refreshStore } from "./refresh-state.ts"

const SLUG = "jon890/fos-skills"
const NOW = Date.parse("2026-12-28T00:00:00Z")
const MERGED = "2026-12-20T00:00:00Z"
const BODY = "끝나는 조건:\n\n- [ ] 조건 하나\n- [x] 조건 둘"
const ON = { issues: { close_by_conditions: true } }

type Pr = {
  body?: string
  author?: string
  editors?: string[]
  edits?: number
  deleted?: boolean
  editedAt?: string
  mergedAt?: string
  base?: string
  state?: string
  repo?: string
  revertedBy?: number[]
  more?: boolean
  updated?: string
}
type World = {
  body: string
  prs: Record<number, Pr>
  reopened?: string
  comments: { id: number; login: string; body: string; bot?: boolean }[]
  permissions: Record<string, string>
  viewer: string
  // 기본 브랜치의 되돌림 커밋
  log: { sha: string; message: string }[]
  fetchFails?: boolean
  // 읽은 질의와, 권한 조회가 아닌 REST 호출
  queries: string[]
  others: string[][]
  onAnswer?: (page: any, q: string) => void
}

const marked = (conditions = ["조건 하나"]) => conditionBlock(ISSUE, conditions)

// 기본은 PR 9 가 남은 조건을 끝냈다고 적은 이슈다. 보드에는 연결이 없다
const world = (extra: Partial<World> = {}): World => ({
  body: BODY,
  prs: { 9: { body: marked() } },
  comments: [],
  permissions: { jon890: "admin", helper: "write", outsider: "read" },
  viewer: "jon890",
  log: [],
  queries: [],
  others: [],
  ...extra,
})

function github(w: World) {
  const http = (status: number, body: unknown) => ({ code: status < 400 ? 0 : 1, stdout: `HTTP/2.0 ${status} x\r\n\r\n${JSON.stringify(body)}`, stderr: "", timedOut: false })
  const user = (login: string, bot = false) => ({ __typename: bot ? "Bot" : "User", login })
  const whole = <T>(nodes: T[], more = false) => ({ pageInfo: { hasNextPage: more, endCursor: more ? "next" : null }, nodes })
  const source = (n: number, body = "") => {
    const pr = w.prs[n] ?? {}
    return { __typename: "PullRequest", number: n, state: pr.state ?? "MERGED", updatedAt: pr.updated ?? "1", baseRefName: pr.base ?? "main", repository: { nameWithOwner: pr.repo ?? SLUG }, body }
  }
  const crossed = (n: number, body = "") => ({ __typename: "CrossReferencedEvent", source: source(n, body) })
  const answer = (q: string, data: unknown) => {
    const body = { data }
    w.onAnswer?.(body, q)
    return http(200, body)
  }
  return {
    refreshPage(q: string | null) {
      const bucket = { limit: 5000, remaining: 4900, reset: Date.now() / 1000 + 3600 }
      if (q === null) return http(200, { resources: { graphql: bucket, core: bucket } })
      assert.doesNotMatch(q, /mutation/)
      w.queries.push(q)
      const rateLimit = { cost: 1 }
      const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } }
      if (q.includes("viewer{login}")) {
        const events = [...(w.reopened ? [{ __typename: "ReopenedEvent", createdAt: w.reopened }] : []), ...Object.keys(w.prs).map((n) => crossed(Number(n)))]
        const issue = { number: 7, url: ISSUE, title: "이슈 제목", body: w.body, updatedAt: "1", viewerDidAuthor: true, timelineItems: whole(events) }
        if (q.includes("issues(")) repository.issues = whole(q.includes(`createdBy:"${w.viewer}"`) ? [issue] : [])
        return answer(q, { rateLimit, viewer: { login: w.viewer }, repository })
      }
      if (q.includes(":pullRequest(")) {
        for (const [, id] of q.matchAll(/p(\d+):pullRequest/g)) {
          const n = Number(id)
          const pr = w.prs[n] ?? {}
          const editors = pr.editors ?? []
          repository["p" + n] = {
            ...source(n, pr.body),
            mergedAt: pr.mergedAt ?? MERGED,
            lastEditedAt: pr.editedAt ?? null,
            mergeCommit: { oid: String(n).padStart(40, "a") },
            author: user(pr.author ?? "helper"),
            userContentEdits: { totalCount: pr.edits ?? editors.length, nodes: editors.map((login) => ({ deletedAt: pr.deleted ? MERGED : null, editor: user(login) })) },
            timelineItems: whole(
              (pr.revertedBy ?? []).map((by) => crossed(by, `Reverts ${SLUG}#${n}`)),
              pr.more,
            ),
          }
        }
        return answer(q, { rateLimit, repository })
      }
      if (q.includes("comments(")) {
        const comments = w.comments.map((c) => ({ databaseId: c.id, body: c.body, author: user(c.login, c.bot) }))
        return answer(q, { rateLimit, repository: { i7: { updatedAt: "1", comments: whole(comments) } } })
      }
      // 보드에 연결한 이슈를 읽는 지금까지의 새로 고침 질의
      const page = { ...whole([]), totalCount: 0 }
      const rows = [...q.matchAll(/(r\d+):repository[^}]*?number:(\d+)\)/g)].map(([, row, n]) => [
        row,
        {
          value: q.includes("projectItems")
            ? { number: Number(n), projectItems: page }
            : { __typename: "Issue", number: Number(n), state: "OPEN", updatedAt: "1", body: w.body, lastEditedAt: null, timelineItems: page },
        },
      ])
      return answer(q, { rateLimit, ...Object.fromEntries(rows) })
    },
    refreshRest(args: readonly string[]) {
      const login = /collaborators\/(.+)\/permission$/.exec(args[0])?.[1]
      if (args.length === 1 && login) return w.permissions[login] ? http(200, { permission: w.permissions[login] }) : http(404, {})
      w.others.push([...args])
      return http(500, {})
    },
  }
}

type Options = { config?: unknown; machine?: unknown; item?: Record<string, unknown> | null; record?: Record<string, unknown> | null; closure?: Record<string, unknown>; handoff?: boolean }

// item 을 주지 않으면 보드에 연결이 없다
function fixture({ config = ON, machine, item = null, record = null, closure }: Options = {}): ClaimFixture {
  const f = claimFixture([], {}, item)
  writeFileSync(join(f.repo, ".orch", "config.json"), typeof config === "string" ? config : JSON.stringify(config))
  f.env.ORCH_MACHINE_DIR = join(f.root, "machine")
  f.env.ORCH_MACHINE_CONFIG = join(f.root, "machine-config.json")
  f.env.ORCH_GH_CACHE = "0"
  if (machine) writeFileSync(f.env.ORCH_MACHINE_CONFIG, JSON.stringify(machine))
  const file = join(f.repo, ".orch", "state", "issues.json")
  mkdirSync(dirname(file), { recursive: true })
  const linked = record && {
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
    linkedAt: MERGED,
    ...record,
  }
  writeFileSync(file, JSON.stringify({ baseline: {}, items: linked ? { "feat-a": linked } : {}, closures: closure ? { [KEY]: closure } : {} }))
  return f
}

// git 의 fetch 와 되돌림 커밋만 바꿔 답하고, 그 밖의 명령(gh, orca)은 없어야 한다
function within<T>(f: ClaimFixture, w: World, action: () => Promise<T>): Promise<T> {
  const reply = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
  return inClaim(f, () =>
    withRun(
      ([exe, ...args], opts = {}) => {
        assert.equal(exe, "git", [exe, ...args].join(" "))
        assert.ok(!args.includes("push"))
        if (args.includes("fetch")) return reply(w.fetchFails ? 1 : 0)
        if (args.includes("rev-list")) return reply(1)
        if (args.includes("log")) return reply(0, w.log.map((c) => `${c.sha}\0${c.message}\x01\n`).join(""))
        return f.git.run(args, { cwd: opts.cwd ?? f.repo, input: opts.input })
      },
      () => withOutside(github(w), action),
    ),
  )
}

// 쓰기 호출이 하나도 없다. 새로 고침의 REST 와 GitHub 포트를 모두 본다
function readOnly(f: ClaimFixture, w: World): void {
  assert.deepEqual(w.others, [])
  assert.deepEqual(JSON.parse(readFileSync(f.state, "utf8")).calls ?? [], [])
}

async function rounds(f: ClaimFixture, w: World, count = 1, before: (round: number) => void = () => {}, ask = false): Promise<Conditions | undefined> {
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    return await within(f, w, async () => {
      for (let i = 1; i <= count; i++) {
        before(i)
        await refresh(f.repo, f.board, !ask, false, Date.now() + 30000, ask)
        mock.timers.tick(HOUR)
      }
      readOnly(f, w)
      return refreshStore(f.board, f.repo).read().conditions
    })
  } finally {
    mock.timers.reset()
  }
}

async function row(w: World, options: Options = {}) {
  const found = await rounds(fixture(options), w)
  assert.equal(found?.error, undefined)
  return found!.rows[0]
}

const linkedDone: Options = { item: { status: "done" }, record: {} }

test("남은 조건을 머지된 PR 이 채운 이슈는 근거 PR 과 함께 닫을 목록에 오르고 GitHub 는 바뀌지 않는다", async () => {
  const found = await row(world())
  assert.deepEqual(found, { key: KEY, url: ISSUE, title: "이슈 제목", close: true, fill: [{ text: "조건 하나", pr: 9 }], reasons: [] })
})

test("사람이 모든 조건에 체크한 이슈는 연결 항목이 없어도 머지된 PR 이 가리키면 목록에 오른다", async () => {
  assert.equal((await row(world({ body: "- [x] 하나", prs: { 9: {} } }))).close, true)
})

test("연결 항목이 모두 끝난 이슈는 가리키는 PR 이 없어도 조건이 모두 채워졌으면 목록에 오른다", async () => {
  assert.equal((await row(world({ body: "- [x] 하나", prs: {} }), linkedDone)).close, true)
})

// 조건을 채우지 않아야 하는 PR 마다 하나. 이유가 후보에 남는지 함께 본다
const unfilled: Record<string, { world: Partial<World>; why: RegExp }> = {
  "PR 을 쓴 뒤 조건의 글이 바뀌었으면": { world: { body: BODY.replace("조건 하나", "바뀐 조건") }, why: /지금 이슈에 없다/ },
  "같은 글의 조건이 두 번 있으면": { world: { body: BODY + "\n- [ ] 조건 하나" }, why: /같은 글의 조건이 두 번/ },
  "쓰기 권한이 없는 사람이 PR 을 썼으면": { world: { prs: { 9: { body: marked(), author: "outsider" } } }, why: /쓰기 권한이 없는 사람/ },
  "쓰기 권한이 없는 사람이 PR 을 고쳤으면": { world: { prs: { 9: { body: marked(), editors: ["helper", "outsider"] } } }, why: /쓰기 권한이 없는 사람/ },
  "PR 의 편집 기록이 20건을 넘으면": { world: { prs: { 9: { body: marked(), editors: ["helper"], edits: 21 } } }, why: /고친 사람을 확인하지 못했다/ },
  "PR 의 편집 기록이 지워졌으면": { world: { prs: { 9: { body: marked(), editors: ["helper"], deleted: true } } }, why: /고친 사람을 확인하지 못했다/ },
  "머지한 뒤에 PR 본문을 고쳤으면": { world: { prs: { 9: { body: marked(), editors: ["helper"], editedAt: "2026-12-21T00:00:00Z" } } }, why: /머지한 뒤에/ },
  "표식의 형식이 틀렸으면": { world: { prs: { 9: { body: marked() + "\n  메모" } } }, why: /형식이 틀렸다/ },
  "운영에서 확인할 조건에 결과가 없으면": { world: { body: "- [ ] 운영에서 확인한다", prs: { 9: { body: marked(["운영에서 확인한다"]) } } }, why: /확인한 결과가 없다/ },
  "이슈 전체를 끝냈다는 옛 표식만 있으면": { world: { prs: { 9: { body: `<!-- orch-completes-issue -->\n${ISSUE}` } } }, why: /채우지 못한 조건 1개/ },
  "PR 이 되돌려졌으면": { world: { prs: { 9: { body: marked(), revertedBy: [10] } } }, why: /되돌려졌다/ },
  "기본 브랜치 커밋이 머지 커밋을 되돌렸으면": { world: { log: [{ sha: "b".repeat(40), message: `Revert\n\nThis reverts commit ${"9".padStart(40, "a")}.` }] }, why: /되돌려졌다/ },
  "이 PR 을 가리키는 PR 을 다 읽지 못했으면": { world: { prs: { 9: { body: marked(), more: true } } }, why: /되돌려졌는지 확인하지 못했다/ },
  "이슈를 다시 열기 전에 머지됐으면": { world: { reopened: "2026-12-21T00:00:00Z" }, why: /다시 열기 전에 머지됐다/ },
}
for (const [name, one] of Object.entries(unfilled))
  test(name + " 그 PR 로 조건을 채우지 않고 이유를 남긴다", async () => {
    const found = await row(world(one.world))
    assert.equal(found.close, false)
    assert.deepEqual(found.fill, [])
    assert.match(found.reasons.join("\n"), one.why)
  })

test("운영에서 확인한 결과를 적은 PR 과 되돌림을 다시 되돌린 PR 은 조건을 채운다", async () => {
  const text = "운영에서 확인한다"
  assert.equal((await row(world({ body: `- [ ] ${text}`, prs: { 9: { body: marked([text]).replace("확인:", "확인: 200 을 받았다") } } }))).close, true)
  const w = world({ prs: { 9: { body: marked(), revertedBy: [10] } } })
  // 되돌림 PR 10 은 이슈를 가리키지 않는다. 다시 되돌린 PR 11 은 PR 10 을 읽어야 보인다
  w.onAnswer = (page, q) => {
    if (q.includes("p10:pullRequest"))
      page.data.repository.p10.timelineItems.nodes = [
        {
          __typename: "CrossReferencedEvent",
          source: { __typename: "PullRequest", number: 11, state: "MERGED", updatedAt: "1", baseRefName: "main", repository: { nameWithOwner: SLUG }, body: `Reverts ${SLUG}#10` },
        },
      ]
  }
  assert.equal((await row(w)).close, true)
})

test("다른 저장소의 PR, 머지되지 않은 PR, 기본 브랜치가 아닌 곳에 머지된 PR 만 가리키는 이슈는 대상이 아니다", async () => {
  for (const pr of [{ repo: "other/app" }, { state: "OPEN" }, { base: "next" }]) assert.deepEqual((await rounds(fixture(), world({ prs: { 9: { body: marked(), ...pr } } })))!.rows, [])
})

// 조건이 모두 채워졌어도 닫지 않아야 하는 경우마다 하나
const held: Record<string, { world?: Partial<World>; options?: Options; why: RegExp }> = {
  "연결 항목이 진행 중이면": { options: { item: { status: "doing" }, record: { lastStatus: "doing" } }, why: /연결한 보드 항목이 끝나지 않았/ },
  "연결 항목이 모두 끝났어도 조건이 남으면": { world: { prs: { 9: {} } }, options: linkedDone, why: /채우지 못한 조건 1개/ },
  "이슈를 보드에 붙이는 중이면": { options: { record: { state: "prepared", item: null } }, why: /붙이는 중/ },
  "사람이 연결을 떼었으면": { options: { item: { status: "done", issue: "" }, record: { detached: true } }, why: /연결을 떼었다/ },
  "보드의 업무 칸이 그 이슈를 가리키면": { options: { item: { status: "doing", issue: "", task: ISSUE } }, why: /업무 칸/ },
  "이 컴퓨터가 맡았는데 이 보드에 연결이 없으면": { world: { comments: [{ id: 1, ...claimMarker("jon890", ME) }] }, why: /다른 저장소의 보드/ },
  "댓글에 끝나지 않은 할 일이 있으면": { world: { comments: [{ id: 1, login: "helper", body: "- [ ] 더 할 일" }] }, why: /댓글에 끝나지 않은 할 일/ },
  "읽지 않은 댓글이 있으면": { world: { comments: [{ id: 1, login: "helper", body: "이것도 해 주세요" }] }, why: /읽지 않은 댓글 1건/ },
  "쓰기 권한이 없는 사람의 댓글이 있으면": { world: { comments: [{ id: 1, login: "outsider", body: "맡음과 같은 말" }] }, why: /권한이 없는 사람의 댓글 1건/ },
  "앱이 단 댓글이 있으면": { world: { comments: [{ id: 1, login: "jon890", bot: true, body: "글" }] }, why: /권한이 없는 사람의 댓글 1건/ },
  "조건 제목 아래에 체크 칸이 아닌 조건이 있으면": { world: { body: "## 완료 조건\n- [ ] 조건 하나\n- 글로 쓴 조건" }, why: /글로 적은 조건/ },
  "지금 계정에 쓰기 권한이 없으면": { world: { permissions: { helper: "write" } }, why: /이슈를 쓸 권한이 없다/ },
}
for (const [name, one] of Object.entries(held))
  test("조건을 끝낸 PR 이 있어도 " + name + " 닫을 목록에 올리지 않는다", async () => {
    const found = await row(world(one.world), one.options)
    assert.equal(found.close, false)
    assert.match(found.reasons.join("\n"), one.why)
  })

test("맡음 댓글과 완료 댓글은 읽을 댓글로 세지 않고, 권한 없는 사람이 흉내 낸 것은 센다", async () => {
  const system = [
    { id: 1, ...claimMarker("jon890", ME) },
    { id: 2, login: "jon890", body: "머지된 PR: 없음\n\n<!-- orch-issue-close t1 -->" },
  ]
  assert.equal((await row(world({ comments: system }), linkedDone)).close, true)
  const fake = await row(world({ comments: [...system, { id: 3, login: "outsider", body: "<!-- orch-issue-close t1 -->" }] }), linkedDone)
  assert.match(fake.reasons.join(), /권한이 없는 사람의 댓글 1건/)
})

test("다른 인스턴스가 맡은 이슈는 닫을 목록에도 채울 조건에도 올리지 않는다", async () => {
  const found = await row(world({ comments: [{ id: 1, ...claimMarker("jon890", PEER) }] }))
  assert.deepEqual([found.close, found.fill], [false, []])
  assert.match(found.reasons.join(), /다른 쪽이 맡았/)
})

test("체크 칸도 연결 항목도 없는 이슈와 목록으로 조건을 적은 이슈는 머지된 PR 이 가리켜도 후보로 남긴다", async () => {
  assert.match((await row(world({ body: "문장만 있다" }))).reasons.join(), /체크 칸도 연결한 보드 항목도 없다/)
  assert.match((await row(world({ body: "- 하나\n- 둘" }), linkedDone)).reasons.join(), /글로 적은 조건/)
})

test("이미 체크한 조건이 있는데 가리키는 PR 하나가 되돌려졌으면 다른 컴퓨터의 체크일 수 있어 닫지 않는다", async () => {
  const found = await row(world({ prs: { 9: { body: marked() }, 8: { revertedBy: [10] } } }))
  assert.deepEqual(found.fill, [{ text: "조건 하나", pr: 9 }])
  assert.match(found.reasons.join(), /되돌려졌을 수 있다: PR #8/)
})

test("다시 열린 이슈는 남아 있는 체크도 다시 연 뒤에 머지된 PR 이 채워야 목록에 오른다", async () => {
  const reopened = "2026-12-10T00:00:00Z"
  assert.match((await row(world({ reopened }))).reasons.join(), /다시 연 뒤에 나온 근거가 없는 조건 1개/)
  assert.equal((await row(world({ reopened, prs: { 9: { body: marked(["조건 하나", "조건 둘"]) } } }))).close, true)
})

test("완료 없이 지운 항목이 있는 이슈는 새 목록에 올리지 않고 기존 판정에 맡긴다", async () => {
  const found = await row(world(), { item: null, record: { lastStatus: "doing", missing: 2 } })
  assert.match(found.reasons.join(), /계획 안 함/)
})

test("설정은 저장소 설정에서만 읽고, 앞선 닫기의 설정이나 머신 설정으로 켜지지 않는다", async () => {
  const cases: [Options, "on" | "off" | "unread"][] = [
    [{ config: ON }, "on"],
    [{ config: { issues: { auto_close: true } } }, "off"],
    [{ config: {}, machine: ON }, "off"],
    [{ config: { issues: { close_by_conditions: false } }, machine: ON }, "off"],
    [{ config: { issues: { close_by_conditions: "true" } } }, "unread"],
    [{ config: "{" }, "unread"],
  ]
  for (const [options, expected] of cases) {
    const f = fixture(options)
    assert.equal(await inClaim(f, () => closeByConditions(f.repo)), expected, JSON.stringify(options))
  }
})

test("설정을 끈 저장소의 회차는 조건을 읽지 않고 저장 결과도 전과 같다", async () => {
  for (const config of [{}, { issues: { auto_close: true } }]) {
    const w = world()
    assert.equal(await rounds(fixture({ config, ...linkedDone }), w), undefined)
    assert.ok(w.queries.length > 0)
    assert.ok(w.queries.every((q) => !q.includes("viewer{login}") && !q.includes(":pullRequest(")))
  }
})

test("설정을 끄면 다음 회차가 목록을 지우고, 설정을 읽지 못하면 앞 목록을 남기고 이유를 적는다", async () => {
  const off = fixture()
  assert.equal(await rounds(off, world(), 2, (i) => i === 2 && writeFileSync(join(off.repo, ".orch", "config.json"), "{}")), undefined)
  const broken = fixture()
  const found = await rounds(broken, world(), 2, (i) => i === 2 && writeFileSync(join(broken.repo, ".orch", "config.json"), JSON.stringify({ issues: { close_by_conditions: "yes" } })))
  assert.equal(found!.rows.length, 1)
  assert.match(found!.error!, /읽지 못했다/)
})

test("q 가 부른 회차는 질문을 기다리는 사람이 있어 목록을 새로 만들지 않는다", async () => {
  assert.equal(await rounds(fixture(), world(), 1, undefined, true), undefined)
})

test("바뀌지 않은 PR 은 다음 회차에 다시 읽지 않고, 닫을 이슈의 PR 은 되돌려졌는지 다시 읽는다", async () => {
  const reads = (w: World) => w.queries.filter((q) => q.includes(":pullRequest(")).length
  const idle = world({ prs: { 9: {} } })
  await rounds(fixture(), idle, 3)
  assert.equal(reads(idle), 1)
  const busy = world()
  const found = await rounds(fixture(), busy, 2, (i) => i === 2 && (busy.prs[9].revertedBy = [10]))
  assert.equal(found!.rows[0].close, false)
  assert.match(found!.rows[0].reasons.join(), /되돌려졌다/)
})

// 끝까지 읽지 못한 회차마다 하나. 앞 회차의 목록은 남고 새 목록으로 바꾸지 않는다
const failures: Record<string, (w: World) => void> = {
  "기본 브랜치를 새로 받지 못하면": (w) => (w.fetchFails = true),
  "PR 조회에 오류가 섞이면": (w) => {
    w.prs[9].updated = "2"
    w.onAnswer = (page, q) => q.includes(":pullRequest(") && (page.errors = [{ message: "실패" }])
  },
  "이슈 목록의 마지막 쪽인지 모르면": (w) => (w.onAnswer = (page) => page.data.repository?.issues && delete page.data.repository.issues.pageInfo),
  "읽는 사이에 이슈가 바뀌면": (w) => (w.onAnswer = (page) => page.data.repository?.i7 && (page.data.repository.i7.updatedAt = "2")),
}
for (const [name, change] of Object.entries(failures))
  test(name + " 앞 목록을 남기고 이유를 적는다", async () => {
    const w = world()
    const found = await rounds(fixture(), w, 2, (i) => i === 2 && change(w))
    assert.equal(found!.at, NOW)
    assert.equal(found!.rows.length, 1)
    assert.ok(found!.error)
  })

test("PR 을 읽다 끊긴 회차는 읽은 PR 을 남기고 다음 회차가 이어 읽는다", async () => {
  const prs = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [i + 100, i === 30 ? { body: marked() } : {}]))
  const w = world({ prs })
  w.onAnswer = (page, q) => q.includes("p130:") && (page.errors = [{ message: "끊김" }])
  const found = await rounds(fixture(), w, 2, (i) => {
    if (i === 2) w.onAnswer = undefined
  })
  assert.equal(found!.error, undefined)
  assert.equal(found!.rows[0].close, true)
  // 처음 30개는 첫 회차에만 새로 읽는다. 닫을 이슈가 된 뒤의 확인은 따로 센다
  const reads = w.queries.filter((q) => q.includes(":pullRequest("))
  assert.deepEqual(
    reads.map((q) => q.includes("p100:")),
    [true, false, false, true],
  )
})

test("새로 읽은 PR 이 다른 이슈를 닫을 수 있게 바꿔도 그 이슈의 댓글까지 읽고 정한다", async () => {
  // 이슈 7 의 PR 9 는 PR 10 이 되돌렸고, 이슈 8 은 PR 10 만 가리킨다. 둘째 회차 전에 PR 11 이 PR 10 을 되돌리지만 고친 시각은 그대로다
  const other = ISSUE.replace(/7$/, "8")
  const w = world({ prs: { 9: { body: marked(), revertedBy: [10] }, 10: { body: conditionBlock(other, ["여덟"]) } }, comments: [{ id: 1, login: "helper", body: "- [ ] 남은 일" }] })
  w.onAnswer = (page, q) => {
    const { repository } = page.data
    if (repository?.issues?.nodes.length) {
      const [seven] = repository.issues.nodes
      const only = (n: number) => ({ ...seven.timelineItems, nodes: seven.timelineItems.nodes.filter((e: any) => e.source?.number === n) })
      repository.issues.nodes = [
        { ...seven, timelineItems: only(9) },
        { ...seven, number: 8, url: other, body: "- [ ] 여덟", timelineItems: only(10) },
      ]
    }
    if (q.includes("i8:issue")) repository.i8 = { updatedAt: "1", comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } }
  }
  const found = await rounds(fixture(), w, 2, (i) => i === 2 && (w.prs[10].revertedBy = [11]))
  // 되돌림 PR 11 이 살아 있으므로 PR 10 의 표식은 쓰지 않고, PR 9 는 다시 근거가 된다
  const seven = found!.rows.find((one) => one.key === KEY)!
  assert.deepEqual([seven.close, seven.fill], [false, [{ text: "조건 하나", pr: 9 }]])
  assert.match(seven.reasons.join(), /댓글에 끝나지 않은 할 일/)
})

test("worker 안내는 이슈가 PR 을 올릴 저장소의 것이고 그 저장소가 설정을 켰을 때만 붙인다", async () => {
  const f = fixture()
  assert.equal(await inClaim(f, () => tellsConditions(f.repo, ISSUE)), true)
  assert.equal(await inClaim(f, () => tellsConditions(f.repo, "https://github.com/other/app/issues/7")), false)
  const off = fixture({ config: {} })
  assert.equal(await inClaim(off, () => tellsConditions(off.repo, ISSUE)), false)
})

test("연결이 없는 저장소의 자동 회차가 다른 저장소에 차례를 양보하면 한 시간을 기다리지 않고 다음 틱에 다시 읽는다", async () => {
  const f = fixture()
  const w = world()
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    await within(f, w, async () => {
      // 다른 저장소가 먼저 기다리고 있다
      const ledger = join(machineGhDir(), "refresh-github.com.json")
      mkdirSync(dirname(ledger), { recursive: true })
      writeFileSync(ledger, JSON.stringify({ entries: [], queue: [{ id: "other", at: NOW }], pause: 0, last: 0, blocked: [] }))
      const first = await refresh(f.repo, f.board, true, false, Date.now() + 30000)
      assert.equal(first.busy, true)
      assert.equal(w.queries.length, 0)
      // 앞 저장소가 끝났다. 순서는 남아 있다
      const book = JSON.parse(readFileSync(ledger, "utf8"))
      writeFileSync(ledger, JSON.stringify({ ...book, queue: book.queue.filter((one: { id: string }) => one.id !== "other") }))
      mock.timers.tick(60_000)
      const second = await refresh(f.repo, f.board, true, false, Date.now() + 30000)
      assert.equal(second.state?.conditions?.rows[0]?.close, true, JSON.stringify(second))
      readOnly(f, w)
    })
  } finally {
    mock.timers.reset()
  }
})

test("차례를 기다리며 다시 도는 회차는 방금 읽은 외부 업무를 다시 부르지 않고 그 후보를 남긴다", async () => {
  const url = "https://example.dooray.com/project/tasks/2"
  const f = fixture({ config: { ...ON, board: { task: { adapter: "dooray", web_url: "https://example.dooray.com", project: "proj" } } }, item: { status: "done", issue: "", task: url } })
  const w = world()
  let calls = 0
  mock.timers.enable({ apis: ["Date"], now: NOW })
  try {
    await within(f, w, () =>
      withRunAsync(
        async () => {
          calls++
          return { code: 0, timedOut: false, stdout: JSON.stringify({ id: "2", workflowClass: "working", updatedAt: "v1" }), stderr: "" }
        },
        async () => {
          const ledger = join(machineGhDir(), "refresh-github.com.json")
          mkdirSync(dirname(ledger), { recursive: true })
          for (let i = 0; i < 3; i++) {
            writeFileSync(ledger, JSON.stringify({ entries: [], queue: [{ id: "other", at: Date.now() }], pause: 0, last: 0, blocked: [] }))
            const found = await refresh(f.repo, f.board, true, false, Date.now() + 30000)
            assert.equal(found.busy, true)
            assert.deepEqual(
              found.state?.candidates.map((c) => c.key),
              ["task:dooray:2"],
            )
            mock.timers.tick(15_000)
          }
        },
      ),
    )
  } finally {
    mock.timers.reset()
  }
  assert.equal(calls, 1)
})

test("gh 계정이 바뀌면 앞 계정의 이슈가 아니라 지금 계정의 이슈를 읽는다", async () => {
  const w = world()
  const found = await rounds(fixture(), w, 2, (i) => i === 2 && (w.viewer = "helper"))
  assert.equal(found!.login, "helper")
  assert.match(w.queries.at(-1) ?? "", /comments\(/)
})

test("연결 없음은 기록과 보드 어디에도 없을 때만이고, 보드나 기록을 읽지 못한 것과 나눈다", async () => {
  const kind = async (options: Options, change: (f: ClaimFixture) => void = () => {}) => {
    const f = fixture(options)
    change(f)
    return await inClaim(f, () => issueLinks(f.repo, [KEY]).get(KEY)!.kind)
  }
  assert.equal(await kind({}), "none")
  assert.equal(await kind(linkedDone), "linked")
  assert.equal(await kind({ item: { status: "done" } }), "linked", "보드에만 있는 연결")
  assert.equal(await kind({ record: { state: "creating", item: null } }), "preparing")
  assert.equal(await kind({ item: { status: "done", issue: "" }, record: { detached: true } }), "detached")
  assert.equal(await kind({}, (f) => rmSync(f.board)), "unread")
  assert.equal(await kind({}, (f) => writeFileSync(f.board, "{")), "unread")
  assert.equal(await kind({}, (f) => writeFileSync(join(f.repo, ".orch", "state", "issues.json"), "{")), "unread")
})

test("조건 조회는 시간당 예산의 절반까지만 쓰고 한 시간이 지난 것은 세지 않는다", () => {
  const entry = (at: number, points: number, share?: "conditions") => ({ at, points, limit: 5000, account: "a", ...(share ? { share } : {}) })
  assert.equal(shareLeft([entry(NOW, 24, "conditions"), entry(NOW, 20)], "conditions", 5000, NOW, 1), true)
  assert.equal(shareLeft([entry(NOW, 24, "conditions")], "conditions", 5000, NOW, 2), false)
  assert.equal(shareLeft([entry(NOW - HOUR, 25, "conditions")], "conditions", 5000, NOW, 2), true)
  assert.equal(shareLeft([entry(NOW, 40, "conditions")], undefined, 5000, NOW, 5), true)
})

// ---- orch board conditions ----

async function command(f: ClaimFixture, w: World, args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const log = mock.method(console, "log", (line: string) => void out.push(line))
  const error = mock.method(console, "error", (line: string) => void err.push(line))
  try {
    const code = await within(f, w, () => conditionsMain([...args, "--repo", f.repo]))
    return { code, out: out.join("\n"), err: err.join("\n") }
  } finally {
    log.mock.restore()
    error.mock.restore()
  }
}

test("orch board conditions 는 저장한 목록과 후보의 이유를 GitHub 를 부르지 않고 낸다", async () => {
  const f = fixture()
  const w = world({ comments: [{ id: 1, login: "helper", body: "더 볼 것" }] })
  await rounds(f, w)
  const reads = w.queries.length
  const got = await command(f, w, [])
  assert.equal(got.code, 0)
  assert.match(got.out, /닫을 이슈 0, 후보 1/)
  assert.match(got.out, /채울 조건\(PR #9\): 조건 하나\n {2}이유: .*읽지 않은 댓글/)
  assert.equal(w.queries.length, reads)
  readOnly(f, w)
})

test("설정을 끈 저장소에서 orch board conditions 는 안내만 내고, --dry-run 은 읽어 보이되 저장하지 않는다", async () => {
  const f = fixture({ config: {} })
  const w = world()
  assert.match((await command(f, w, [])).out, /꺼져 있다/)
  const got = await command(f, w, ["--dry-run", "--json"])
  assert.equal(got.code, 0, got.err)
  assert.equal(JSON.parse(got.out).rows[0].close, true)
  assert.equal(await inClaim(f, () => refreshStore(f.board, f.repo).read().conditions), undefined)
  readOnly(f, w)
})

test("--pr-block 은 남은 조건만 붙일 글로 내고, 체크한 조건과 두 번 있는 조건은 뺀다", async () => {
  const f = fixture()
  const body = "- [ ] 하나\n- [x] 둘\n- [ ] 운영에서 본다\n- [ ] 겹침\n- [ ] 겹침"
  const state = JSON.parse(readFileSync(f.state, "utf8"))
  state.issues[KEY].body = body
  writeFileSync(f.state, JSON.stringify(state))
  const got = await command(f, world(), ["--pr-block", "7"])
  assert.equal(got.code, 0, got.err)
  assert.equal(got.out, conditionBlock(ISSUE, ["하나", "운영에서 본다"]))
  assert.match(got.err, /겹침/)
  assert.equal((await command(f, world(), ["--pr-block", "https://github.com/other/repo/issues/7"])).code, 1)
  state.issues[KEY].body = "문장"
  writeFileSync(f.state, JSON.stringify(state))
  const none = await command(f, world(), ["--pr-block", "7"])
  assert.deepEqual([none.code, none.out], [1, ""])
})
