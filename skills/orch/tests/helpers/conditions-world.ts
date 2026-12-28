// 이슈의 조건으로 닫을 목록과 대조를 가짜 GitHub 로 돌리는 테스트의 도우미. 모든 회차에서 GitHub 에 쓰는 호출이 없는지 함께 본다
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { mock } from "node:test"
import { refresh } from "../../scripts/board/board-refresh.ts"
import { registerRun } from "../../scripts/lib/coordinator/loop.ts"
import { conditionBlock } from "../../scripts/core/issue-text.ts"
import { HOUR } from "../../scripts/lib/github/refresh-budget.ts"
import { withOutside } from "../../scripts/lib/github/outside.ts"
import { withRun, withRunAsync, type RunResult } from "../../scripts/lib/proc.ts"
import type { Conditions } from "../../scripts/lib/board/issue-conditions.ts"
import { refreshStore } from "../../scripts/lib/board/refresh-state.ts"
import { claimFixture, inClaim, ISSUE, KEY, type ClaimFixture } from "./claims-fixture.ts"

export const SLUG = "jon890/fos-skills"
export const NOW = Date.parse("2026-12-28T00:00:00Z")
export const MERGED = "2026-12-20T00:00:00Z"
export const BODY = "끝나는 조건:\n\n- [ ] 조건 하나\n- [x] 조건 둘"
export const ON = { issues: { close_by_conditions: true } }

export type Pr = {
  title?: string
  files?: string[]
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
export type World = {
  body: string
  prs: Record<number, Pr>
  reopened?: string
  // 이슈 본문의 편집 기록. 최근 것이 앞이고 맨 앞은 지금 본문이어야 한다. total 은 실제로 고친 횟수다
  edits?: { id?: string; at: string; body: string; deleted?: boolean }[]
  total?: number
  comments: { id: number; login: string; body: string; bot?: boolean; editor?: string; editedAt?: string }[]
  // 등록한 메인 Run. 있어야 알린다. notices 는 그 Run 에 보낸 알림의 글이다
  run?: string
  notices: string[]
  // failed 는 Orca 가 거절했고 unknown 은 도착했는지 모른다
  noticeFails?: "failed" | "unknown"
  // Orca 가 아는 worker 의 터미널과, 답하지 않을 명령
  workers?: string[]
  orcaFails?: string[]
  onOrca?: (name: string) => void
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

export const marked = (conditions = ["조건 하나"]) => conditionBlock(ISSUE, conditions)

// 기본은 PR 9 가 남은 조건을 끝냈다고 적은 이슈다. 보드에는 연결이 없다
export const world = (extra: Partial<World> = {}): World => ({
  body: BODY,
  prs: { 9: { body: marked() } },
  comments: [],
  permissions: { jon890: "admin", helper: "write", outsider: "read" },
  viewer: "jon890",
  log: [],
  queries: [],
  others: [],
  notices: [],
  ...extra,
})

const edited = ({ body, edits = [], total = edits.length }: World) => ({
  body,
  lastEditedAt: edits[0]?.at ?? null,
  userContentEdits: {
    totalCount: total,
    nodes: edits.slice(0, 20).map((one, i) => ({ id: one.id ?? `edit${edits.length - i}`, editedAt: one.at, deletedAt: one.deleted ? one.at : null, diff: one.deleted ? null : one.body })),
  },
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
      if (/p\d+:pullRequest/.test(q)) {
        for (const [, id] of q.matchAll(/p(\d+):pullRequest/g)) {
          const n = Number(id)
          const pr = w.prs[n] ?? {}
          const editors = pr.editors ?? []
          repository["p" + n] = {
            ...source(n, pr.body),
            title: pr.title ?? `PR ${n}`,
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
      if (/t\d+:pullRequest/.test(q)) {
        for (const [, id] of q.matchAll(/t(\d+):pullRequest/g)) {
          const pr = w.prs[Number(id)] ?? {}
          const files = pr.files ?? ["src/app.ts"]
          repository["t" + id] = { number: Number(id), title: pr.title ?? `PR ${id}`, body: pr.body ?? "", files: { totalCount: files.length, nodes: files.map((path) => ({ path })) } }
        }
        return answer(q, { rateLimit, repository })
      }
      if (q.includes("comments(")) {
        const comments = w.comments.map((c) => ({
          databaseId: c.id,
          body: c.body,
          createdAt: MERGED,
          lastEditedAt: c.editedAt ?? null,
          author: user(c.login, c.bot),
          editor: c.editor ? user(c.editor) : c.editedAt ? user(c.login) : null,
        }))
        return answer(q, { rateLimit, repository: { i7: { updatedAt: "1", ...edited(w), comments: whole(comments) } } })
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

export type Options = { config?: unknown; machine?: unknown; item?: Record<string, unknown> | null; record?: Record<string, unknown> | null; closure?: Record<string, unknown>; handoff?: boolean }

// item 을 주지 않으면 보드에 연결이 없다
export function fixture({ config = ON, machine, item = null, record = null, closure }: Options = {}): ClaimFixture {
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

// git 의 fetch 와 되돌림 커밋, orca 만 바꿔 답하고, 그 밖의 명령(gh)은 없어야 한다
export function within<T>(f: ClaimFixture, w: World, action: () => Promise<T>): Promise<T> {
  const reply = (code: number, stdout = ""): RunResult => ({ code, stdout, stderr: "", timedOut: false })
  const orca = (args: string[]): RunResult => {
    const name = args[0] === "orchestration" ? args[1] : `${args[0]} ${args[1]}`
    w.onOrca?.(name)
    if (w.orcaFails?.includes(name)) return reply(1, JSON.stringify({ ok: false, error: "가짜 실패" }))
    if (name === "send") {
      if (w.noticeFails === "failed") return reply(1, JSON.stringify({ ok: false, error: "거절" }))
      w.notices.push(args[args.indexOf("--body") + 1])
      if (w.noticeFails === "unknown") return { ...reply(1), timedOut: true }
    }
    const answers: Record<string, unknown> = {
      send: { message: { id: `msg_${w.notices.length}` } },
      "run-current": { run: w.run ? { id: w.run } : null },
      "run-list": { runs: w.run ? [{ id: w.run, coordinator_handle: "term_main" }] : [] },
      "run-show": { run: { id: w.run, coordinator_handle: "term_main" } },
      "terminal list": { terminals: [{ handle: "term_main", agentIdentity: "claude", connected: true }] },
      "worker-list": { workers: (w.workers ?? []).map((handle) => ({ agentTerminalHandle: handle, dispatchId: "ctx_w", runId: w.run })), scope: { source: "all" }, page: {} },
    }
    assert.ok(name in answers, args.join(" "))
    return reply(0, JSON.stringify({ ok: true, result: answers[name] }))
  }
  const command = ([exe, ...args]: string[], opts: { cwd?: string; input?: string } = {}): RunResult => {
    if (exe === "orca") return orca(args)
    assert.equal(exe, "git", [exe, ...args].join(" "))
    assert.ok(!args.includes("push"))
    if (args.includes("fetch")) return reply(w.fetchFails ? 1 : 0)
    if (args.includes("rev-list")) return reply(1)
    if (args.includes("log")) return reply(0, w.log.map((c) => `${c.sha}\0${c.message}\x01\n`).join(""))
    return f.git.run(args, { cwd: opts.cwd ?? f.repo, input: opts.input })
  }
  f.env.ORCA = "orca"
  return inClaim(f, () =>
    withRun(command, () =>
      withRunAsync(
        async (argv, opts) => command(argv, opts),
        () => {
          if (w.run) registerRun(f.repo, w.run, null)
          return withOutside(github(w), action)
        },
      ),
    ),
  )
}

// 쓰기 호출이 하나도 없다. 새로 고침의 REST 와 GitHub 포트를 모두 본다
export function readOnly(f: ClaimFixture, w: World): void {
  assert.deepEqual(w.others, [])
  assert.deepEqual(JSON.parse(readFileSync(f.state, "utf8")).calls ?? [], [])
}

export async function rounds(f: ClaimFixture, w: World, count = 1, before: (round: number) => void = () => {}, ask = false): Promise<Conditions | undefined> {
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

// 명령의 main 을 부르고 출력과 종료 코드를 받는다
export async function command(f: ClaimFixture, w: World, main: (argv: string[]) => Promise<number>, args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const log = mock.method(console, "log", (line: string) => void out.push(line))
  const error = mock.method(console, "error", (...lines: string[]) => void err.push(lines.join(" ")))
  try {
    const code = await within(f, w, () => main([...args, "--repo", f.repo]))
    return { code, out: out.join("\n"), err: err.join("\n") }
  } finally {
    log.mock.restore()
    error.mock.restore()
  }
}

export async function row(w: World, options: Options = {}) {
  const found = await rounds(fixture(options), w)
  assert.equal(found?.error, undefined)
  return found!.rows[0]
}
