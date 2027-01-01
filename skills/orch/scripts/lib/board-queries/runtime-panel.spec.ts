import { cloudRow } from "../../../tests/helpers/cloud-world.ts"
import { withOutside } from "../github/outside.ts"
import { scheduleParts, scheduleDetail, updateSchedules, visibleSchedules, scheduleDays, scheduleSoon } from "../../../../../modules/work-board/view/schedules.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun } from "../proc.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import { panelReader } from "./runtime-panel.ts"
import { sortBoardItems } from "../../../../../modules/work-board/priority.ts"
import { panelResponse, panelView, savedView } from "./runtime-thread.ts"

async function fixture() {
  const identity = ["1", "2"]
  const access = { identity, ownerIdentity: identity, root: "/repo", owner: "/repo", board: "/repo/.orch/board.json", home: "/repo" }
  const row: { root: string; label: string; runs: string[]; access: typeof access | null } = { root: "/repo", label: "자료", runs: ["run_a"], access }
  const repos = runtimeRepos(async () => ({ ok: true, repos: [row] }))
  const list = await repos.list()
  assert.ok(list.ok)
  const [{ key, version }] = list.repos
  return { row, repos, query: { part: "board", repo: { key, version }, cursor: null, version: null } }
}

test("한도를 넘는 한 줄과 많은 객체도 UTF-8 응답 크기를 지키며 복원하고 도중에 바뀐 원문은 버린다", async () => {
  const { repos, query } = await fixture()
  const signal = new AbortController().signal
  const lines = Array.from({ length: 10100 }, () => ({ title: "가", label: "완료", tone: "success" as const }))
  lines[0].title = '한글😀"\\'.repeat(140000)
  const read = panelReader(repos, async () => ({ ok: true, data: { history: lines, sources: {} } }))
  const first = await read(query, signal)
  assert.ok(first.ok && first.next)
  let reply = first
  let body = ""
  for (;;) {
    assert.ok(reply.ok && Buffer.byteLength(JSON.stringify(reply)) <= 1048576)
    body += reply.text
    if (!reply.next) break
    reply = await read({ ...query, cursor: reply.next, version: reply.version }, signal)
  }
  assert.deepEqual(JSON.parse(body).history, lines)
  lines[0].title = "변경"
  assert.deepEqual(await read({ ...query, cursor: first.next, version: first.version }, signal), { ok: false, kind: "changed" })
})

test("경로와 명령, 64 KiB를 넘는 요청과 취소된 조회를 막고 읽은 뒤 권한이 사라지면 원문을 버린다", async () => {
  const { repos, query, row } = await fixture()
  const controller = new AbortController()
  let calls = 0
  const read = panelReader(repos, async () => {
    calls++
    row.access = null
    return { ok: true, data: { history: [], sources: {} } }
  })
  for (const input of [
    { ...query, command: "send" },
    { ...query, repo: { ...query.repo, root: "/tmp" } },
    { ...query, repo: { ...query.repo, key: "가".repeat(22000) } },
  ]) {
    assert.equal((await read(input, controller.signal)).ok, false)
  }
  controller.abort()
  assert.equal((await read(query, controller.signal)).ok, false)
  assert.equal(calls, 0)
  assert.deepEqual(await read(query, new AbortController().signal), { ok: false, kind: "denied" })
  assert.equal(calls, 1)
})

test("기존 창처럼 승인과 겹치는 직접 단계는 한 번만 보이고 내부 질문은 활동 표시만 바꾼다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [".git", ".orch/state"]) mkdirSync(join(root, dir), { recursive: true })
  const file = join(root, ".orch/board.json")
  const items = [
    {
      id: "later",
      pr: 9,
      title: "나중",
      priority: 3,
      status: "doing",
      details: ["✓ 1. 기능 spec", "2. 기능 implementation", "3. 배포 확인"],
      "pr-rows": [{ id: "r1", number: 1, name: "조회 연결", status: "계획 전", prs: [], after: [], requirements: [], wait: "확인" }],
    },
    {
      id: "work",
      title: "작업",
      priority: 1,
      status: "doing",
      details: ["1. [ask] 공지 검토", "2. [ask] 다음 검토"],
      workers: [{ role: "follow", worktree: "담당", status: "working", "feature-steps": "1" }],
    },
    { id: "merge", title: "합치기", priority: 1, status: "doing", pr: 8 },
    { id: "choice", title: "조건 선택", status: "decide", details: ["기한 선택"] },
    { id: "wait", title: "계정 연결", status: "wait", details: ["1. [wait: 사용자] 로그인"] },
    { id: "end", title: "끝", status: "done", pr: 8 },
  ]
  writeFileSync(file, JSON.stringify({ items }))
  const run = "run_a"
  const previewPath = join(root, ".orch/previews/post.md")
  mkdirSync(join(root, ".orch/previews"))
  writeFileSync(previewPath, "달라진 원문")
  const card = {
    id: "publish",
    version: 1,
    kind: "step",
    state: "open",
    title: "공지 검토",
    run,
    terminal: null,
    item: "work",
    step: 1,
    then: null,
    command: null,
    note: null,
    reason: null,
    real: null,
    press: null,
    preview: { path: previewPath, sha256: "원래 해시" },
    closedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
  }
  writeFileSync(join(root, ".orch/state/approvals.json"), JSON.stringify({ seq: 1, entries: [card] }))
  const url = "https://git.example.org/demo/sample"
  const here = join(root, "담당")
  const other = join(root, "다른저장소", "담당")
  linkedWorktree(root, here)
  mkdirSync(join(other, ".git"), { recursive: true })
  const worker = {
    resource: { worktreeId: "a::" + here },
    dispatchId: "ctx_a",
    workerState: "working",
    dispatchStatus: "running",
    agentTerminalHandle: "term_a",
    workspace: "담당",
    projection: { host: { id: "local" }, stage: { activity: "working" }, evidence: { liveStatus: "fresh" }, liveness: { verdict: "live" } },
  }
  const ok = (value: unknown) => ({ code: 0, stderr: "", timedOut: false, stdout: typeof value === "string" ? value : JSON.stringify(value) })
  const nodes = [9, 8, 7].map((number) => ({
    number,
    title: "검사",
    state: "OPEN",
    url: url + "/pull/" + number,
    mergeStateStatus: number === 9 ? "DIRTY" : "CLEAN",
    updatedAt: "2026-01-01T00:00:00Z",
    reviewDecision: "APPROVED",
    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
  }))
  const next = Date.parse("2026-01-04T00:15:00Z")
  const reservation = {
    id: "active",
    name: "정산",
    enabled: true,
    workspaceMode: "existing",
    workspaceId: "here",
    executionTargetType: "local",
    nextRunAt: next,
    rrule: "*/15 * * * *",
    timezone: "Asia/Seoul",
    prompt: "정산 점검\n전문 확인",
  }
  let waiting = false
  const runView = () =>
    withRun(
      repoGit((args) => {
        if (args[0] === "git") return ok(args.includes("get-url") ? url + ".git" : "")
        if (args[1] === "automations") {
          assert.deepEqual(args, ["orca", "automations", "list", "--json"])
          return ok({
            ok: true,
            result: {
              automations: [
                reservation,
                ...[{ workspaceId: "other" }, { enabled: false }, { nextRunAt: next - 3600000 }, { executionTargetType: "remote" }, { workspaceMode: "new-per-run" }].map((extra, i) => ({
                  ...reservation,
                  id: String(i),
                  prompt: "제외할 예약",
                  ...extra,
                })),
              ],
            },
          })
        }
        if (args.includes("worker-list")) return ok({ workers: [{ ...worker, dispatchId: "ctx_other", agentTerminalHandle: "term_other", resource: { worktreeId: "b::" + other } }, worker] })
        if (args.includes("inbox"))
          return ok({
            messages: args.includes("run:" + run)
              ? [
                  { id: "other", type: "question", body: "결정: 다른 곳의 질문", run_id: run, to_handle: "run:" + run, from_handle: "dispatch:ctx_other" },
                  ...(waiting ? [{ id: "ask", type: "question", body: "내부 전달 사항", run_id: run, to_handle: "run:" + run, from_handle: "dispatch:ctx_a" }] : []),
                ]
              : [],
          })
        return ok({ data: { repository: { url, pullRequests: { nodes, pageInfo: { hasNextPage: false } } } } })
      }),
      () => panelView({ root, runs: [run], workspaceId: "here" }, Date.parse("2026-01-04T00:00:00Z"), { enabled: true, running: true, prs: {}, activePrs: [8], error: null }),
    )
  const saved = savedView({ root, runs: [run] })
  assert.deepEqual(
    saved.cards?.map((c) => c.title),
    items.map((i) => i.title),
  )
  assert.ok(!JSON.stringify(saved).includes("ctx_a"))
  const login = await withOutside({ refreshPage: () => ({ code: 1, stderr: "To get started with GitHub CLI, please run:  gh auth login", stdout: "", timedOut: false }) }, runView)
  assert.equal(login.gaps?.find((g) => g.cause === "pulls")?.userAction, "login")
  const view = await runView()
  assert.equal(saved.fingerprint, view.fingerprint)
  await t.test("현재 공간의 활성 예약만 표시하고 Claude 세션 예약과 날짜, 남은 시간, 전문이 일치한다", () => {
    assert.deepEqual(
      view.schedules?.map((r) => r.prompt),
      [reservation.prompt],
    )
    const now = next - 900000
    const claude = updateSchedules(
      [],
      { tool: "CronCreate", cron: reservation.rrule, prompt: reservation.prompt, recurring: true },
      { result: { id: "session", recurring: true, nextFireAt: next, humanSchedule: "15분마다" } },
      now,
    )
    const summary = (rows) =>
      scheduleDays(visibleSchedules(rows, now), now).map((day) => [
        day.name,
        day.rows.map((row) => {
          const { time, title, detail, left } = scheduleParts(row, now)
          return [time, title, detail, left, scheduleSoon(row, now), scheduleDetail(row).at(-1)]
        }),
      ])
    assert.deepEqual(summary(view.schedules), summary(claude))
    assert.deepEqual(scheduleDetail(view.schedules![0]), ["반복 · */15 * * * * · Asia/Seoul", reservation.prompt])
    assert.deepEqual(visibleSchedules(view.schedules, next), [])
    assert.equal(saved.schedules, undefined)
    assert.doesNotMatch(JSON.stringify(view), /제외할 예약/)
  })
  const cards = sortBoardItems(view.cards!)
  const detail = (card) => [card.progress, ...card.parts.map((p) => p.text)].join("\n")
  assert.doesNotMatch(JSON.stringify(view), /다른 곳의 질문/)
  assert.deepEqual(
    cards.map((row) => row.title + (row.working ? " · 작업 중" : "")),
    ["작업 · 작업 중", "합치기 · 작업 중", "나중", "조건 선택", "계정 연결", "끝"],
  )
  assert.deepEqual(
    view.pulls!.map((row) => row.title),
    ["#7 검사", "#8 검사", "#9 검사"],
  )
  assert.deepEqual(
    view.attention.map((row) => row.title.slice(0, 5)),
    ["공지 검토", "조건 선택", "계정 연결"],
  )
  assert.equal(view.cards?.find((c) => c.id === "later")?.parts.find((p) => p.text === "PR #9 · 코드 충돌")?.url, url + "/pull/9")
  assert.deepEqual(view.history, [])
  assert.equal(view.attention[0].approval?.preview.canApprove, false)
  assert.ok(view.attention[0].approval?.refusal)
  assert.ok(view.attention.slice(1).every((row) => !row.approval))
  assert.match(detail(cards[0]), /공지 검토 작업 중/)
  waiting = true
  assert.equal(detail(cards[4]).match(/로그인/g)?.length, 1)
  assert.match(detail(cards[0]), /후속/)
  assert.match(detail(cards[2]), /1\/3[\s\S]*기능 spec[\s\S]*PR1 조회 연결 · 계획 전 · 기다림: 확인[\s\S]*배포 확인/)
  const review = { head: "old", at: Date.parse("2026-01-01T00:00:00Z"), count: 1, outcome: "failed" as const, result: "검토" }
  writeFileSync(join(root, ".orch/state/cloud-sessions.json"), JSON.stringify([cloudRow("review", root, { state: "pr-open", pr: 9, problems: { review } })]))
  const changed = await runView()
  assert.equal(changed.attention.filter((row) => row.title.includes("막힌 클라우드 작업 1개")).length, 1)
  assert.ok(changed.cloud?.counts.includes("코디네이터가 처리 중 1"))
  assert.equal(changed.cards!.find((c) => c.id === "work")!.title, "작업")
  assert.match(detail(changed.cards!.find((c) => c.id === "work")), /답 기다림/)
  assert.doesNotMatch(JSON.stringify(changed), /내부 전달 사항|ctx_a|term_a|run_a/)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { items })

  writeFileSync(file, JSON.stringify({ items: [...items, { id: "direct", title: "계정", status: "doing", details: ["1. [ask] 로그인하기"] }] }))
  assert.ok((await runView()).attention.some((row) => row.label === "직접 할 일" && row.detail === "로그인하기" && row.tone === "warning"))

  waiting = false
  const prLine = async (progress?: { status: string; text: string }) => {
    const row = { id: "r2", number: 2, name: "등록", status: "작업 중", prs: [], after: [], requirements: [], progress }
    const assigned = { id: "task", title: "신청", status: "doing", "pr-rows": [row], workers: [{ role: "impl", worktree: "담당", status: "working", "pr-row": "r2" }] }
    writeFileSync(file, JSON.stringify({ items: [assigned] }))
    return detail((await runView()).cards![0])
      .split("\n")
      .find((line) => line.includes("PR2 등록"))
  }
  const note = { text: "테스트 작성", status: "작업 중" }
  assert.match(await prLine(), /PR2 등록 작업 중$/)
  assert.match(await prLine(note), /PR2 등록 · 테스트 작성 작업 중$/)
  waiting = true
  assert.match(await prLine(note), /PR2 등록 · 테스트 작성 답 기다림$/)
  assert.match(await prLine(), /PR2 등록 답 기다림$/)
  waiting = false
  writeFileSync(join(root, ".orch/state/approvals.json"), "{")
  assert.match(await prLine(note), /PR2 등록 · 테스트 작성$/)
  assert.match(await prLine(), /PR2 등록 · 배정$/)
  writeFileSync(file, JSON.stringify({ items }))
  const partial = await runView()
  assert.ok(partial.cards?.some((row) => row.title === "작업" && !row.working))
  assert.ok(partial.pulls!.some((row) => row.title === "#7 검사"))
  assert.match(partial.sources.승인 ?? "", /형식/)
  const progressItem = { ...items[0], details: ["1. 기능 implementation"], next: ["✓ 2. 배포 확인"] }
  writeFileSync(file, JSON.stringify({ items: [progressItem] }))
  assert.match(detail((await runView()).cards![0]), /^1\/2\n/)
  writeFileSync(file, JSON.stringify({ items: [{ ...progressItem, details: ["✓ 2. 배포 확인"] }] }))
  assert.match(detail((await runView()).cards![0]), /^1\/2\n/)
  writeFileSync(file, "{")
  const broken = await runView()
  assert.ok(broken.pulls!.some((row) => row.title === "#7 검사"))
  assert.ok(broken.sources.작업)
})

test("최근 메시지 한도에 닿아도 원문과 반장이 확인된 질문은 답변할 수 있고 대상 불명은 막는다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-question-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [".git", ".orch/state"]) mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, ".orch/board.json"), '{"items":[]}')
  const run = "run_a"
  const q = { id: "ask", type: "question", body: "결정: 계속할까요?", run_id: run, to_handle: "run:" + run, from_handle: "dispatch:ctx_a", thread_id: "ask" }
  const ok = (result: unknown) => ({ code: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ ok: true, result }) })
  const read = (count: number, connected = true, body = q.body) =>
    withRun(
      repoGit((args) => {
        if (args.includes("run-list")) return ok({ runs: [{ id: run, coordinator_handle: "sender" }] })
        if (args[1] === "terminal") return ok({ terminals: [{ handle: "sender", connected, agentIdentity: "codex" }] })
        if (args.includes("worker-list"))
          return ok({ workers: [{ resource: { worktreeId: "a::" + root }, dispatchId: "ctx_a", dispatchStatus: "running", workerState: "working", agentTerminalHandle: "term_a", workspace: "담당" }] })
        if (args.includes("check")) return ok({ messages: [{ ...q, body }] })
        if (args.includes("inbox")) return ok({ messages: args.includes("run:" + run) ? [q, ...Array.from({ length: count }, (_, i) => ({ ...q, id: "s" + i, type: "status", body: "상태" }))] : [] })
        return ok({})
      }),
      () => panelView({ root, runs: [run] }, Date.now(), { enabled: false, running: false, prs: {}, error: null }),
    )
  const normal = await read(98)
  assert.equal(normal.attention[0]?.card?.id, "ask", JSON.stringify(normal))
  const limited = await read(99)
  assert.ok(limited.sources.질문)
  assert.equal(limited.attention[0]?.card?.id, "ask")
  for (const unknown of [await read(99, false), await read(99, true, "결정: 교체")]) {
    assert.ok(unknown.sources.질문)
    assert.ok(unknown.attention.length)
    assert.equal(unknown.attention[0].card, undefined)
  }
})

test("작업자 소속을 확인하지 못하면 작업과 질문을 모두 제한하고 누락 원인은 한 번만 남긴다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-worker-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const tree = join(root, "worker")
  linkedWorktree(root, tree)
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  writeFileSync(join(root, ".orch/board.json"), '{"items":[{"id":"work","title":"신청","status":"doing"}]}')
  let checked = false
  const runner = repoGit((args) => ({
    code: 0,
    stderr: "",
    timedOut: false,
    stdout: args.includes("worker-list") ? JSON.stringify({ workers: [{ dispatchStatus: "running", resource: { worktreeId: "repo::" + tree } }] }) : "",
  }))
  const view = await withRun(
    (args, opts) => {
      if (args[0] === "git" && args[2] === tree) {
        checked = true
        throw new Error("소속 조회 중단")
      }
      return runner(args, opts)
    },
    () => panelView({ root, runs: ["run_a"] }, Date.now(), { enabled: false, running: false, prs: {}, error: null }),
  )
  assert.ok(checked)
  assert.deepEqual(
    view.gaps?.map((g) => g.cause),
    ["membership", "pulls"],
  )
  assert.equal(view.sources.작업, "활동 조회 누락")
  assert.equal(view.sources.질문, "활동 조회 누락")
  assert.equal(view.cards![0].title, "신청")
  assert.deepEqual(view.attention, [])
})

test("외부 조회 중 저장된 작업이 바뀌면 이전 결과를 버리고 패널에 다시 읽으라고 알린다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-changed-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const file = join(root, ".orch/board.json")
  const save = (title: string) => writeFileSync(file, JSON.stringify({ items: [{ id: "work", title, status: "doing" }] }))
  save("기존 작업")
  const { repos, query } = await fixture()
  let changed = false
  const run = repoGit((args) => {
    if (args.includes("worker-list")) {
      save("변경한 작업")
      changed = true
    }
    return { code: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ workers: [] }) }
  })
  const read = panelReader(repos, async (_, part) => withRun(run, () => panelResponse({ root, runs: ["run_a"] }, part)))
  const signal = new AbortController().signal
  const reply = await read(query, signal)
  assert.ok(changed)
  assert.deepEqual(reply, { ok: false, kind: "changed" })
  const next = await read({ ...query, part: "saved" }, signal)
  assert.ok(next.ok && JSON.parse(next.text).cards[0].title === "변경한 작업")
})
