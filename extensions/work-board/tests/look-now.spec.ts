// 「지금 볼 것」 에 사용자가 할 일만 두는지와, 끝난 일을 남은 일로 보이는 틀린 표시가 없는지 본다.
// 끝난 worker 를 확인할 worker 로 세는 것, 검증을 기다리는 PR 을 머지 가능으로 보이는 것, 새 커밋이나 새 검사 뒤에도 남는 막힘이 대상이다.
//
// 실행: node --test extensions/work-board/tests/look-now.spec.ts

import assert from "node:assert/strict"
import { test } from "node:test"
import { mergeVerdict, parsePullRequests, stuckProblems, watchedWorkers } from "../hooks/register.js"
import { byKey, elements, liveRun, openItem, paneHarness, textOf, verificationsFor, workerRow } from "./pane-harness.ts"

const NOW = Date.parse("2026-11-20T01:00:00Z")
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()
const HEAD = "a".repeat(40)
const OLD = "b".repeat(40)

const ok = { name: "quality", conclusion: "SUCCESS" }
const bad = { name: "quality", conclusion: "FAILURE", completedAt: ago(30) }

const openPr = (number: number, extra: object = {}) => ({
  number,
  title: "작업 " + number,
  headRefName: "b" + number,
  headRefOid: HEAD,
  mergeStateStatus: "CLEAN",
  author: { login: "dev" },
  statusCheckRollup: [ok],
  ...extra,
})

const failing = (number: number, extra: object = {}) => openPr(number, { mergeStateStatus: "BLOCKED", statusCheckRollup: [bad], ...extra })
const cloud = (id: string, extra: object = {}) => ({ id, title: id + " 작업", state: "running", startedAt: ago(90), url: null, item: null, pr: null, ...extra })

type Setup = {
  // 승인 파일을 읽을 때 부른다. 던지면 읽기 오류다
  approvalFile?: () => string
  // 승인 파일의 경로를 묻는 명령의 답. null 이면 정상으로 답한다
  approvalPath?: () => { exitCode: number; stderr: string } | null
  items?: object[]
  prs?: object[]
  clouds?: object[]
  approvals?: object[]
  workers?: object[]
  marks?: object[]
  alerts?: object[]
  verifications?: Record<number, string>
  queue?: (argv: string[]) => { exitCode?: number; stdout?: string; stderr?: string }
}

async function board({ items = [], clouds = [], approvals = [], marks = [], alerts = [], queue, approvalFile, approvalPath, ...live }: Setup) {
  const orca = liveRun(live)
  const pane = await paneHarness({
    files: { "/repo/board.json": JSON.stringify({ items }), "/repo/approvals.json": approvalFile ?? JSON.stringify({ entries: approvals }) },
    visible: true,
    run(argv) {
      const script = argv.find((arg) => arg.endsWith(".ts")) ?? ""
      if (argv.includes("preview")) return { stdout: JSON.stringify({ canApprove: true, after: "원문" }) }
      if (script.endsWith("/cloud-sessions.ts")) return { stdout: JSON.stringify({ sessions: clouds, waits: [], error: null }) }
      if (script.endsWith("/worker-marks.ts")) return { stdout: JSON.stringify({ settings: { idleMin: 30, exited: true }, workers: marks, error: null }) }
      if (script.endsWith("/pr-refresh.ts")) return { stdout: JSON.stringify({ "/repo": { results: {} } }) }
      if (script.endsWith("/merge-queue.ts") && queue) return queue(argv)
      if (script.endsWith("/board-approvals.ts") && approvalPath) return approvalPath()
      if (argv.includes("check")) return { stdout: JSON.stringify({ ok: true, result: { messages: alerts } }) }
      if (argv.includes("inbox")) return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }) }
      return orca(argv)
    },
  })
  await pane.start()
  return pane
}

const said = (tree: unknown) => textOf(tree).replace(/\u00a0/g, " ")
const press = (tree: unknown, key: string) => byKey(tree, key)!.props.onPress()
const looked = (tree: unknown) => said(byKey(tree, "look-now"))

// ---- 지금 볼 것 ----

test("실패와 충돌, 막힌 클라우드 작업만 있으면 지금 볼 것이 없고, 접힌 상자에 코디네이터가 처리 중인 수만 빨갛지 않게 보인다", async () => {
  const pane = await board({
    prs: [failing(41), openPr(42, { mergeStateStatus: "DIRTY" }), openPr(43)],
    clouds: [cloud("late", { state: "overdue", lateSince: ago(10) })],
  })
  const tree = await pane.render()
  assert.equal(looked(tree), "지금 볼 것이 없어요")
  assert.equal(said(byKey(tree, "fold-live-prs-rest")), "나머지 PR 2개 (코디네이터가 처리 중 2)")
  assert.equal(said(byKey(tree, "live-clouds")), "클라우드 작업  도는 중 1  ·  코디네이터가 처리 중 1")
  assert.deepEqual(
    elements(tree).filter((one) => one.props.color === "red"),
    [],
  )
  press(tree, "fold-live-prs-rest")
  const opened = said(await pane.render())
  for (const text of ["✗ 실패 quality", "충돌"]) assert.ok(opened.includes(text), text)
})

test("지금 단계가 [ask] 인 항목은 직접 할 일로 보이고, 뒤에 남은 [ask] 단계와 같은 단계의 승인 대기는 넣지 않는다", async () => {
  const step = (text: string, done = false) => ({ text, done })
  const items = [
    { id: "login", title: "계정 로그인", status: "doing", details: [step("1. 화면 열기", true), step("2. [ask] 아이디와 비밀번호를 넣는다")] },
    { id: "later", title: "나중 일", status: "doing", details: [step("1. [auto] 구현"), step("2. [ask] 화면을 확인한다")] },
    { id: "deploy", title: "배포", status: "wait", details: [step("1. [ask] 배포를 허락한다")] },
  ]
  const approvals = [{ id: "ok", version: 1, kind: "step", title: "배포 허락", state: "open", run: "run_1", terminal: null, preview: null, item: "deploy", step: "1", createdAt: ago(5) }]
  const look = byKey(await (await board({ items, approvals })).render(), "look-now")
  assert.equal(said(byKey(look, "live-ask")), "직접 할 일  1●계정 로그인아이디와 비밀번호를 넣는다")
})

test("한 시간 넘게 손대지 못한 실패만 가장 오래된 시간과 함께 한 줄로 올리고, 방금 고치라고 보냈거나 시각을 모르면 올리지 않는다", async () => {
  const stale = (number: number, minutes: number) => failing(number, { updatedAt: ago(minutes), statusCheckRollup: [{ ...bad, completedAt: ago(minutes) }] })
  const sent = { ci: { state: "stuck", at: ago(20), head: HEAD } }
  const prs = [stale(41, 300), stale(42, 61), stale(43, 59), stale(44, 400), failing(45)]
  const tree = await (
    await board({
      prs,
      clouds: [cloud("sent", { state: "pr-open", pr: 44, problems: sent }), cloud("late", { state: "overdue", lateSince: ago(130) })],
    })
  ).render()
  const look = byKey(tree, "look-now")
  assert.equal(said(byKey(look, "look-stuck-prs")), "● 막힌 PR 2개, 가장 오래된 것 5시간")
  assert.equal(said(byKey(look, "look-stuck-clouds")), "● 막힌 클라우드 작업 1개, 가장 오래된 것 2시간")
  assert.ok(elements(look).every((one) => one.props.color !== "red"))
})

test("리뷰 지적이 막힌 클라우드 작업도 그 PR 이 방금 움직였으면 오래 막힌 것으로 올리지 않는다", async () => {
  const review = { review: { state: "stuck", at: ago(90), head: HEAD } }
  const shown = async (minutes: number) => {
    const tree = await (await board({ prs: [openPr(41, { updatedAt: ago(minutes) })], clouds: [cloud("a", { state: "pr-open", pr: 41, problems: review })] })).render()
    return said(byKey(tree, "look-stuck-clouds"))
  }
  assert.equal(await shown(5), "")
  assert.equal(await shown(80), "● 막힌 클라우드 작업 1개, 가장 오래된 것 1시간")
})

const deploy = { id: "deploy", version: 1, kind: "step", title: "배포 허락", state: "open", run: "run_1", terminal: null, preview: null, item: null, step: null, createdAt: ago(5) }

test("승인 파일의 경로를 묻지 못하면 볼 것이 없다고 하지 않고, 다른 할 일이 있어도 승인을 읽지 못했다고 알린다", async () => {
  let failed = true
  const approvalPath = () => (failed ? { exitCode: 1, stderr: "상태 폴더를 읽지 못했다" } : null)
  const items = [{ id: "login", title: "계정 로그인", status: "doing", details: [{ text: "1. [ask] 비밀번호를 넣는다", done: false }] }]
  for (const own of [[], items]) {
    failed = true
    const pane = await board({ items: own, approvals: [deploy], approvalPath })
    const look = looked(await pane.render())
    assert.ok(look.includes("승인 대기를 읽지 못했어요: 상태 폴더를 읽지 못했다"), look)
    assert.ok(look.includes("읽지 못한 것: 승인 대기"), look)
    assert.equal(look.includes("직접 할 일"), own.length > 0)
    // 다시 읽히면 알림이 사라지고 승인이 보인다
    failed = false
    for (let i = 0; i < 13; i++) await pane.tick(5000)
    const later = looked(await pane.render())
    assert.ok(later.includes("배포 허락") && !later.includes("읽지 못"), later)
  }
})

test("창을 시작할 때 승인 파일을 읽다 오류가 나도 /board 와 주기 갱신이 등록되고, 다시 읽히면 승인이 보인다", async () => {
  let failed = true
  const pane = await board({
    approvalFile: () => {
      if (failed) throw new Error("EACCES")
      return JSON.stringify({ entries: [deploy] })
    },
  })
  assert.deepEqual(pane.state.commands, ["board"])
  assert.match(looked(await pane.render()), /승인 대기를 읽지 못했어요: EACCES/)
  failed = false
  await pane.tick(5000)
  assert.match(looked(await pane.render()), /배포 허락/)
  // 보던 중에 읽지 못하면 앞서 읽은 승인을 남기고 읽지 못했다고 함께 알린다
  failed = true
  await pane.tick(5000)
  assert.match(looked(await pane.render()), /승인 대기를 읽지 못했어요: EACCES.*배포 허락/)
})

test("보던 승인 파일이 없어진 뒤 경로를 묻지 못하거나 파일을 해석할 수 없으면 앞서 읽은 카드와 수정 버튼만 남기고, 다시 읽히면 새 목록으로 바꾼다", async () => {
  const file = "/repo/approvals.json"
  const valid = { ...deploy, preview: { path: "/preview.md" } }
  const good = JSON.stringify({ entries: [valid] })
  const breaks: Record<string, (files: Record<string, unknown>) => void> = {
    "상태 폴더를 읽지 못했다": (files) => void delete files[file],
    JSON: (files) => void (files[file] = "{깨짐"),
    "승인 파일 꼴이 틀려요": (files) => void (files[file] = '{"seq":1}'),
  }
  const buttons = (tree: unknown) =>
    elements(byKey(tree, "approvals"))
      .filter((one) => one.type === "Button")
      .map((one) => said(one))
  for (const [reason, breakFile] of Object.entries(breaks)) {
    let failed = false
    const pane = await board({ approvals: [valid], approvalPath: () => (failed ? { exitCode: 1, stderr: "상태 폴더를 읽지 못했다" } : null) })
    const before = buttons(await pane.render())
    assert.ok(before.length >= 2, "승인과 고쳐 달라 버튼")
    failed = true
    breakFile(pane.state.files)
    await pane.tick(5000)
    const tree = await pane.render()
    const look = looked(tree)
    assert.ok(look.includes("승인 대기  1") && look.includes("배포 허락") && look.includes("승인 대기를 읽지 못했어요") && look.includes(reason), look)
    assert.ok(before.includes("승인"))
    assert.deepEqual(
      buttons(tree),
      before.filter((b) => !["승인", "배포 허락", "상세 보고서 보기"].includes(b)),
      reason,
    )
    failed = false
    pane.state.files[file] = good.replace("배포 허락", "새 승인")
    await pane.tick(5000)
    const later = looked(await pane.render())
    assert.ok(later.includes("새 승인") && !later.includes("배포 허락") && !later.includes("읽지 못"), later)
  }
})

// ---- 막힘을 지우는 규칙 ----

const stuckClouds = [cloud("a", { state: "pr-open", pr: 41, problems: { ci: { state: "stuck", at: ago(90), head: OLD } } })]

test("막힌 PR 에 새 커밋이 오면 그 커밋이 실패해도 앞 커밋의 막힘을 바로 지운다", async () => {
  const pane = await board({ prs: [failing(41)], clouds: stuckClouds })
  for (const key of ["fold-live-prs-rest", "fold-live-clouds-rows"]) press(await pane.render(), key)
  const tree = await pane.render()
  assert.doesNotMatch(said(tree), /막힘/)
  assert.equal(said(byKey(byKey(tree, "pr-41"), "verdict")), "✗ 실패 quality")
})

test("막힌 PR 의 검사가 같은 커밋에서 다시 돌면 막힘을 바로 지우고 검사 중으로 보인다", async () => {
  const pane = await board({ prs: [failing(41, { headRefOid: OLD, statusCheckRollup: [{ name: "quality", status: "IN_PROGRESS" }] })], clouds: stuckClouds })
  for (const key of ["fold-live-prs-rest", "fold-live-clouds-rows"]) press(await pane.render(), key)
  const tree = await pane.render()
  assert.doesNotMatch(said(tree), /막힘/)
  assert.equal(said(byKey(byKey(tree, "pr-41"), "verdict")), "검사 중")
})

test("막힌 PR 에서 상관없는 검사만 돌면 다시 돌지 않는 실패의 막힘을 지우지 않는다", async () => {
  const checks = [
    { ...bad, workflowName: "CI" },
    { name: "review", workflowName: "Review", status: "IN_PROGRESS" },
  ]
  const pane = await board({ prs: [failing(41, { headRefOid: OLD, statusCheckRollup: checks })], clouds: stuckClouds })
  for (const key of ["fold-live-prs-rest", "fold-live-clouds-rows"]) press(await pane.render(), key)
  assert.match(said(byKey(byKey(await pane.render(), "pr-41"), "verdict")), /막힘/)
  // 선택 검사의 실패로 막혔어도 같다
  const optional = [
    { ...bad, name: "claude-review", workflowName: "Review" },
    { name: "quality", workflowName: "CI", status: "IN_PROGRESS" },
  ]
  const [pr] = parsePullRequests(JSON.stringify([failing(41, { headRefOid: OLD, statusCheckRollup: optional })]))
  assert.deepEqual(stuckProblems(stuckClouds[0], [pr]), ["ci"])
})

const job = (name: string, run: number, id: number, extra: object) => ({ name, workflowName: "CI", detailsUrl: `https://github.com/o/r/actions/runs/${run}/job/${id}`, ...extra })
const FAILED = { status: "COMPLETED", conclusion: "FAILURE", startedAt: ago(40), completedAt: ago(30) }
const PASSED = { status: "COMPLETED", conclusion: "SUCCESS", startedAt: ago(9), completedAt: ago(5) }
const QUEUED = { status: "QUEUED", conclusion: "" }
const verdictOf = (checks: object[]) => mergeVerdict(parsePullRequests(JSON.stringify([failing(41, { statusCheckRollup: checks })]))[0]).label

test("같은 커밋에서 새 실행이 돌면 아직 다시 시작하지 않은 검사의 앞 실패도 세지 않는다", () => {
  assert.equal(verdictOf([job("quality", 1, 11, FAILED), job("test", 2, 21, QUEUED)]), "검사 중")
  // 실패한 job 만 다시 띄운 같은 실행. 결과를 모으는 검사는 나중에 다시 생긴다
  assert.equal(verdictOf([job("quality", 1, 11, FAILED), job("required", 1, 12, FAILED), job("quality", 1, 13, QUEUED)]), "검사 중")
})

test("새 실행이 끝났거나 다른 검사가 아직 도는 것뿐이면 실패를 숨기지 않는다", () => {
  assert.equal(verdictOf([job("quality", 1, 11, FAILED), job("test", 2, 21, PASSED)]), "✗ 실패 quality")
  assert.equal(verdictOf([job("quality", 1, 11, FAILED), job("test", 1, 12, QUEUED)]), "✗ 실패 quality")
  assert.equal(verdictOf([job("quality", 2, 21, FAILED), job("test", 1, 11, QUEUED)]), "✗ 실패 quality")
  assert.equal(verdictOf([job("quality", 1, 11, FAILED), { ...job("lint", 2, 21, QUEUED), workflowName: "Lint" }]), "✗ 실패 quality")
})

// ---- 끝난 worker ----

const row = (extra: object = {}) => ({ role: "review", worktree: "review-tree", branch: "review-tree", dispatch: "d1", status: "done", at: ago(600), endedAt: ago(500), ...extra })
const reviewed = (...rows: object[]) => ({ id: "a", title: "리뷰한 일", status: "doing", worktree: "impl-tree", details: [{ text: "1. 머지", done: false }], workers: rows })
const exited = (dispatch: string) => ({ dispatch, terminal: "term_" + dispatch, worktree: null, reason: "exited", idleMin: null, movedAt: null, workedAt: null, waiting: null })

const alert = (dispatch: string, at = ago(5)) => ({
  id: "msg_chaterr_" + dispatch,
  type: "escalation",
  run_id: "run_1",
  to_handle: "run:run_1",
  from_handle: "term_" + dispatch,
  thread_id: "msg_chaterr_" + dispatch,
  created_at: at,
  payload: JSON.stringify({ dispatchId: dispatch, error: "boom" }),
  body: "",
})

const noted = async (setup: Setup) => said(byKey(byKey(await (await board(setup)).render(), "item-a"), "noted"))

test("보고를 마친 리뷰 worker 는 dispatch 가 끝났거나, 터미널이 닫혔거나, 터미널만 남았거나, 뒤에 자동 알림이 와도 확인할 worker 로 세지 않는다", async () => {
  const cases: Record<string, Setup> = {
    "dispatch 가 끝났다": { workers: [workerRow("d1", "review-tree", { dispatchStatus: "completed" })] },
    "터미널이 닫혔는데 Orca 의 dispatch 는 열려 있다": { workers: [workerRow("d1", "review-tree")], marks: [exited("d1")] },
    "터미널만 남아 오래 멈춰 있다": { workers: [workerRow("d1", "review-tree")], marks: [{ ...exited("d1"), reason: "idle", idleMin: 300 }] },
    "끝난 뒤 자동 알림이 왔다": { workers: [workerRow("d1", "review-tree")], alerts: [alert("d1")] },
  }
  for (const [name, setup] of Object.entries(cases)) {
    const tree = await (await board({ items: [reviewed(row())], ...setup })).render()
    assert.equal(said(byKey(byKey(tree, "item-a"), "noted")), "", name)
    // 항목에 안 붙은 worker 로 옮겨 세지도 않는다
    assert.equal(byKey(tree, "live-workers"), undefined, name)
  }
})

test("같은 워크트리에서 다른 항목의 일을 이어 맡은 worker 가 멈추면 그 항목에만 세고, 앞 일을 마친 항목에는 세지 않는다", async () => {
  const next = { id: "b", title: "다음 일", status: "doing", details: [{ text: "1. 확인", done: false }], workers: [row({ dispatch: "d2", status: "working", endedAt: null })] }
  const tree = await (await board({ items: [reviewed(row()), next], workers: [workerRow("d2", "review-tree")], marks: [exited("d2")] })).render()
  assert.equal(said(byKey(byKey(tree, "item-a"), "noted")), "")
  assert.equal(said(byKey(byKey(tree, "item-b"), "noted")), "확인할 worker 1")
})

test("정말 멈췄거나 오류를 낸 worker 는 전처럼 세고, 펼치면 이유가 보인다", async () => {
  const working = row({ status: "working", endedAt: null })
  assert.equal(await noted({ items: [reviewed(working)], workers: [workerRow("d1", "review-tree")], marks: [exited("d1")] }), "확인할 worker 1")
  assert.equal(await noted({ items: [reviewed(working)], workers: [workerRow("d1", "review-tree")], alerts: [alert("d1")] }), "확인할 worker 1")
  // 보드에 줄이 생기기 전에 이어 맡은 worker 도 잃지 않는다
  assert.equal(await noted({ items: [reviewed(row())], workers: [workerRow("d2", "review-tree")], marks: [exited("d2")] }), "확인할 worker 1")
  const pane = await board({ items: [reviewed(working)], workers: [workerRow("d1", "review-tree")], marks: [exited("d1")] })
  assert.match(said(await openItem(pane, "a")), /리뷰 review-tree {2}멈춤 · 터미널 종료/)
})

test("완료 칸에 있는 항목의 worker 가 같은 워크트리를 이어 맡아 멈추면 접힌 화면의 앞 항목에 센다", async () => {
  const closed = { id: "b", title: "마친 일", status: "done", details: [{ text: "1. 확인", done: true }], workers: [row({ dispatch: "d2", status: "working", endedAt: null })] }
  assert.equal(await noted({ items: [reviewed(row()), closed], workers: [workerRow("d2", "review-tree")], marks: [exited("d2")] }), "확인할 worker 1")
})

test("완료 칸의 worker 가 이어 맡아 멈추면 앞 dispatch 가 목록에 남아 있어도 세고, 앞 항목이 둘이면 가장 늦게 끝난 항목 하나에만 센다", async () => {
  const closed = { id: "z", title: "마친 일", status: "done", details: [{ text: "1. 확인", done: true }], workers: [row({ dispatch: "d2", status: "working", endedAt: null })] }
  const early = { ...reviewed(row({ dispatch: "d0", endedAt: ago(550) })), id: "early" }
  const lists = { "앞 dispatch 가 남았다": [workerRow("d1", "review-tree"), workerRow("d2", "review-tree")], "앞 dispatch 가 없다": [workerRow("d2", "review-tree")] }
  for (const [name, workers] of Object.entries(lists)) {
    for (const items of [
      [early, reviewed(row()), closed],
      [reviewed(row()), closed, early],
    ]) {
      const tree = await (await board({ items, workers, marks: [exited("d1"), exited("d2")] })).render()
      assert.equal(said(byKey(byKey(tree, "item-a"), "noted")), "확인할 worker 1", name)
      assert.equal(said(byKey(byKey(tree, "item-early"), "noted")), "", name)
    }
  }
})

test("끝난 줄에 dispatch 가 없어도 이어 맡은 worker 가 멈추면 세고, 끝난 뒤 움직인 적이 없는 worker 는 끝난 worker 로 본다", async () => {
  const items = [{ ...reviewed(row({ dispatch: null })), worktree: "review-tree" }]
  const workers = [workerRow("d2", "review-tree")]
  const at = (minutes: number) => ({ ...exited("d2"), workedAt: Date.parse(ago(minutes)) })
  // 줄은 500분 전에 끝났다
  assert.equal(await noted({ items, workers, marks: [exited("d2")] }), "확인할 worker 1")
  assert.equal(await noted({ items, workers, marks: [at(300)] }), "확인할 worker 1")
  assert.equal(await noted({ items, workers, marks: [at(510)] }), "")
})

test("더 일찍 끝난 줄에 dispatch 가 없어도, 가장 늦게 끝난 줄에 dispatch 가 있으면 이어 맡아 멈춘 worker 를 센다", async () => {
  const old = row({ dispatch: null, endedAt: ago(400) })
  const last = row({ dispatch: "d0", at: ago(300), endedAt: ago(100) })
  const setup = { workers: [workerRow("d2", "review-tree")], marks: [{ ...exited("d2"), workedAt: Date.parse(ago(500)) }] }
  for (const rows of [
    [old, last],
    [last, old],
  ])
    assert.equal(await noted({ items: [reviewed(...rows)], ...setup }), "확인할 worker 1")
  // 가장 늦게 끝난 줄에 dispatch 가 없을 때만 끝난 worker 로 본다
  assert.equal(await noted({ items: [reviewed({ ...old, endedAt: ago(50) }, last)], ...setup }), "")
})

test("같은 워크트리의 앞뒤 worker 가 모두 끝났으면 뒤 worker 의 dispatch 가 열려 있어도 앞 줄에 세지 않는다", async () => {
  const items = [reviewed(row(), row({ dispatch: "d2", at: ago(400), endedAt: ago(300) }))]
  assert.equal(await noted({ items, workers: [workerRow("d2", "review-tree")], marks: [exited("d2")] }), "")
})

test("한 worker 가 여러 줄에 걸려도 한 번만 센다", () => {
  const live = { id: "d2", worktree: "t" }
  const item = {
    id: "a",
    status: "doing",
    workers: [
      { status: "done", dispatch: "d0", worktree: "t" },
      { status: "done", dispatch: "d1", worktree: "t" },
    ],
  }
  assert.deepEqual(watchedWorkers([item], [live]).get(item), [live])
})

// ---- 독립 검증 ----

const verdictIn = (tree: unknown, number: number) => byKey(byKey(byKey(tree, "live-prs"), "pr-" + number), "verdict")

test("검증을 기다리는 PR 은 자동 머지를 켜지 않은 저장소에서도 노란 검증 대기이고, 상자와 맨 위의 수, 단계 옆 상태가 같다", async () => {
  const items = [{ id: "a", title: "하는 일", status: "doing", details: [{ text: "1. 머지 (PR #41, #42)", done: false }] }]
  const pane = await board({
    items,
    prs: [openPr(41), openPr(42)],
    queue: (argv) => ({ stdout: JSON.stringify({ enabled: false, running: false, prs: {}, error: null, verifications: verificationsFor(argv, { 41: "wait" }) }) }),
  })
  const folded = await pane.render()
  assert.equal(byKey(folded, "pr-41"), undefined)
  assert.match(said(byKey(folded, "live-prs")), /^열린 PR {2}2 {2}· {2}머지 가능 1/)
  assert.match(said(byKey(folded, "fold-live-prs-rest")), /나머지 PR 1개 \(검증 대기 1\)/)
  assert.match(said(byKey(folded, "counts")), /열린 PR 2 \(머지 가능 1 · 검증 대기 1\)/)
  press(folded, "fold-live-prs-rest")
  press(folded, "fold-a-detail")
  const tree = await pane.render()
  assert.equal(said(verdictIn(tree, 41)), "검증 대기")
  assert.equal(verdictIn(tree, 41)!.props.color, "yellow")
  assert.equal(said(verdictIn(tree, 42)), "머지 가능")
  const steps = byKey(tree, "item-a")
  assert.deepEqual(
    ["/repo#41", "/repo#42"].map((key) => said(byKey(steps, key))),
    ["PR #41 검증 대기", "PR #42 머지 가능"],
  )
})

test("검증 기록을 읽지 못했거나 다른 커밋의 판정이면 머지 가능이라고 하지 않는다", async () => {
  const answers = {
    "명령이 실패했다": { exitCode: 1, stderr: "멈췄다" },
    "기록이 깨졌다": { stdout: JSON.stringify({ enabled: false, running: false, prs: {}, error: null, verifications: { 41: { head: HEAD, state: "unknown" } } }) },
    "앞 커밋의 판정이다": { stdout: JSON.stringify({ enabled: false, running: false, prs: {}, error: null, verifications: { 41: { head: OLD, state: "clear" } } }) },
  }
  for (const [name, answer] of Object.entries(answers)) {
    const pane = await board({ prs: [openPr(41)], queue: () => answer })
    press(await pane.render(), "fold-live-prs-rest")
    const tree = await pane.render()
    assert.equal(said(verdictIn(tree, 41)), "검증 확인 안 됨", name)
    assert.match(said(byKey(tree, "live-prs")), /머지 가능 0/, name)
  }
})

test("루프가 앞서 머지 가능으로 적었어도 검증을 기다리는 PR 아래에 머지 가능 줄을 붙이지 않는다", async () => {
  const pane = await board({
    prs: [openPr(41)],
    queue: (argv) => ({
      stdout: JSON.stringify({
        enabled: true,
        running: false,
        prs: { 41: { place: "ready", rank: null, reason: null, at: ago(5) } },
        error: null,
        verifications: verificationsFor(argv, { 41: "wait" }),
      }),
    }),
  })
  press(await pane.render(), "fold-live-prs-rest")
  assert.doesNotMatch(said(byKey(await pane.render(), "pr-41")), /머지 가능/)
})

test("PR 목록을 새로 읽을 때 새 커밋의 검증 판정도 함께 읽고, GitHub 는 목록 한 번만 부른다", async () => {
  const prs = [openPr(41, { headRefOid: OLD })]
  const pane = await board({ prs, verifications: { 41: "clear" } })
  assert.match(said(byKey(await pane.render(), "live-prs")), /머지 가능 1/)
  prs[0] = openPr(41)
  pane.state.at += 6 * 60_000
  await pane.typed()
  await pane.tick(5000)
  assert.match(said(byKey(await pane.render(), "live-prs")), /머지 가능 1/)
  assert.equal(pane.state.calls.filter((argv) => argv.at(-1) === "prs").length, 2)
  assert.equal(pane.state.calls.filter((argv) => argv[0] === "gh").length, 0)
})

test("단순 충돌만 빼고 같은 PR의 별도 리뷰 막힘은 한 번 알린다", async () => {
  for (const review of [true, false]) {
    const problem = { state: "stuck", at: ago(90), head: HEAD }
    const pane = await board({
      prs: [openPr(41, { updatedAt: ago(90), mergeStateStatus: "DIRTY" })],
      clouds: [cloud("a", { state: "pr-open", pr: 41, problems: { conflict: problem, ...(review ? { review: problem } : {}) } })],
    })
    const tree = await pane.render()
    assert.equal(said(byKey(tree, "look-stuck-prs")), "")
    assert.equal(said(byKey(tree, "look-stuck-clouds")), review ? "● 막힌 클라우드 작업 1개, 가장 오래된 것 1시간" : "")
    await pane.close()
  }
})
