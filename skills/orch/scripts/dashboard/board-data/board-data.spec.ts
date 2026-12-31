import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { cloudRow, waitRow } from "../../../tests/helpers/cloud-world.ts"
import { withRun, type Runner } from "../../lib/proc.ts"
import { environment, readPlan, type Part } from "./board-data.ts"
import { collect } from "./source.ts"

const ok = (data: unknown) => ({ code: 0, stdout: typeof data === "string" ? data : JSON.stringify(data), stderr: "", timedOut: false })

function fixture(t: TestContext, name = "demo") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "board-data-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of [".git", ".orch/state", ".orch/previews"]) mkdirSync(join(root, dir), { recursive: true })
  const put = (file: string, value: unknown) => {
    const location = join(root, ".orch", file)
    mkdirSync(dirname(location), { recursive: true })
    writeFileSync(location, typeof value === "string" ? value : JSON.stringify(value))
    return location
  }
  const url = "https://git.example.org/" + name + "/sample"
  const calls: string[][] = []
  const read = (part: Part, runs: string[] = [], fake: Runner = () => ok({ workers: [] })) =>
    withRun(
      repoGit((argv, opts) => {
        calls.push(argv)
        if (argv[0] === "git") return ok(argv.includes("get-url") ? url + ".git" : "")
        assert.equal(opts?.cwd, root)
        return fake(argv, opts)
      }),
      () => collect({ root, runs }, part),
    )
  return { root, url, put, read, calls }
}

test("기본 보드 부재와 빈 목록은 정상이며 설정한 파일 부재와 깨진 원본은 실패한다", async (t) => {
  const a = fixture(t)
  assert.deepEqual(await a.read("board"), { state: "ok", data: [] })
  a.put("board.json", { items: [] })
  assert.deepEqual(await a.read("board"), { state: "ok", data: [] })
  a.put("board.json", "{")
  assert.equal((await a.read("board")).state, "error")
  a.put("config.json", { finish: { board: "missing.json" } })
  assert.equal((await a.read("board")).state, "denied")
  a.put("config.json", "{")
  assert.equal((await a.read("board")).state, "error")
})

test("공유 보드에서 같은 항목과 PR 번호의 소유자를 나누고 단계와 담당 이력을 유지한다", async (t) => {
  const a = fixture(t),
    b = fixture(t)
  const item = { id: "same", status: "wait", pr: 7 }
  const file = a.put("board.json", {
    items: [
      { ...item, title: "가" },
      {
        ...item,
        title: "나",
        "feature-repo": b.root,
        details: ["보낸 곳", "✓ 1. 준비", "2. 확인", "3. 대기"],
        workers: [
          { role: "impl", worktree: "이전", status: "done", endedAt: "2026-01-01" },
          { role: "review", worktree: "현재", status: "working" },
        ],
      },
    ],
  })
  b.put("config.json", { finish: { board: file } })
  const before = readFileSync(file)
  const owner = await a.read("board")
  assert.deepEqual(
    owner.data.map((x) => x.title),
    ["가"],
  )
  const guest = await b.read("board")
  assert.equal(guest.state, "partial")
  assert.deepEqual(
    guest.data.map((x) => x.title),
    ["나"],
  )
  assert.deepEqual(
    guest.data[0].steps.map((s) => s.state),
    ["done", "now", "todo"],
  )
  assert.deepEqual(
    guest.data[0].workers.map((w) => w.status),
    ["done", "working"],
  )
  assert.deepEqual(guest.data[0].prs, [7])
  assert.deepEqual(readFileSync(file), before)
})

function activeWorker(run: string, status = "fresh") {
  return {
    dispatchId: "ctx_" + run,
    workerState: "working",
    dispatchStatus: "running",
    agentTerminalHandle: "term_" + run,
    workspace: "예제",
    projection: { host: { id: "local" }, stage: { activity: "working" }, evidence: { liveStatus: status }, liveness: { verdict: "live" } },
  }
}

test("같은 항목과 담당 이름이 있어도 해당 저장소의 실제 활동만 담당과 단계에 표시하고 질문에 답하면 돌아온다", async (t) => {
  const a = fixture(t),
    b = fixture(t)
  const item = {
    id: "same",
    status: "doing",
    details: ["1. 주문 확인", "2. 결과 저장"],
    workers: [{ role: "impl", status: "working", worktree: "예제", "feature-steps": "1" }],
  }
  a.put("board.json", { items: [{ ...item, title: "주문" }] })
  b.put("board.json", { items: [{ ...item, title: "문의" }] })
  const run = "run_a"
  const channel = "dispatch:ctx_" + run
  let waiting = false
  let answered = false
  const fake: Runner = (args) => {
    if (args.includes("worker-list")) return ok({ workers: [activeWorker(run)] })
    assert.ok(args.includes("inbox"))
    if (args.includes(channel)) return ok({ messages: answered ? [{ id: "reply", thread_id: "question", run_id: run, to_handle: channel }] : [] })
    return ok({ messages: waiting ? [{ id: "question", type: "question", run_id: run, to_handle: "run:" + run, from_handle: channel, body: "확인해 주세요" }] : [] })
  }
  const work = async () => (await a.read("board", [run], fake)).data[0]
  const before = await work()
  assert.equal(before.working, true)
  assert.equal(before.workers[0].activity, "working")
  assert.deepEqual(
    before.steps.map((s) => s.activity),
    ["working", undefined],
  )
  waiting = true
  const question = await work()
  assert.equal(question.working, undefined)
  assert.equal(question.workers[0].activity, "answering")
  assert.equal(question.steps[0].activity, "answering")
  answered = true
  assert.equal((await work()).working, true)
  const other = await b.read("board", ["run_b"], (args) => (args.includes("worker-list") ? ok({ workers: [activeWorker("run_b", "stale")] }) : ok({ messages: [] })))
  assert.equal(other.data[0].title, "문의")
  assert.equal(other.data[0].working, undefined)
  assert.equal(other.data[0].workers[0].activity, undefined)
  assert.doesNotMatch(JSON.stringify([before, question, other]), /ctx_|term_|run_/)
})

test("CI나 리뷰 대기, 조회 실패, 다른 배정과 끝난 담당에는 작업 중을 표시하지 않는다", async (t) => {
  const a = fixture(t)
  const run = "run_a"
  const worker = activeWorker(run)
  const assignment = { role: "impl", status: "working", worktree: "예제" }
  const item = { id: "open", title: "예제 작업", status: "doing" }
  a.put("board.json", {
    items: [
      { ...item, workers: [{ ...assignment, dispatch: worker.dispatchId }] },
      { ...item, id: "older", workers: [{ ...assignment, dispatch: "ctx_older" }] },
      { ...item, id: "done", status: "done", workers: [{ ...assignment, status: "done" }] },
    ],
  })
  const identity = "같은 프로세스"
  let inbox = ok({ messages: [] })
  let listing = ok({ workers: [worker] })
  const fake: Runner = (args) => {
    if (args.includes("-p")) return ok(identity)
    return args.includes("worker-list") ? listing : inbox
  }
  const read = () => a.read("board", [run], fake)
  assert.deepEqual(
    (await read()).data.map((row) => row.working),
    [true, undefined, undefined],
  )
  const wait = a.put("state/gate-activity/" + process.pid + ".json", {
    terminal: worker.agentTerminalHandle,
    pr: "12",
    pid: process.pid,
    identity: createHash("sha256").update(identity).digest("hex"),
  })
  assert.ok((await read()).data.every((row) => !row.working))
  rmSync(wait)
  inbox = { ...ok(""), code: 1 }
  const failedQuestions = await read()
  assert.equal(failedQuestions.state, "partial")
  assert.ok(failedQuestions.data.every((row) => !row.working))
  listing = { ...ok(""), code: 1 }
  const failedWorkers = await read()
  assert.equal(failedWorkers.state, "partial")
  assert.ok(failedWorkers.data.every((row) => !row.working))
})

test("한 곳의 열린 PR에 확실히 연결된 작업만 PR에 표시하고 다른 저장소나 여러 PR이 걸리면 담당 줄에만 표시한다", async (t) => {
  const a = fixture(t),
    b = fixture(t)
  const run = "run_a"
  const worker = activeWorker(run)
  const item = {
    id: "sample",
    status: "doing",
    workers: [{ role: "impl", status: "working", worktree: "예제", dispatch: worker.dispatchId, "pr-row": "private-row" }],
  }
  const row = { id: "private-row", number: 1, name: "주문 취소", requirements: [], after: [], status: "계획 전" }
  const own = { repo: a.root, number: 12, merged: false }
  const foreign = { repo: b.root, number: 12, merged: false }
  const fake: Runner = (args) => (args.includes("worker-list") ? ok({ workers: [worker] }) : ok({ messages: [] }))
  for (const [prs, expected] of [
    [[own], [{ number: 12, activity: "working" }]],
    [[foreign], []],
    [[own, foreign], []],
  ]) {
    a.put("board.json", { items: [{ ...item, "pr-rows": [{ ...row, prs }] }] })
    const response = await a.read("board", [run], fake)
    assert.equal(response.data[0].workers[0].activity, "working")
    assert.deepEqual(response.data[0].prActivity, expected)
    assert.doesNotMatch(JSON.stringify(response), /private-row|ctx_|term_|run_/)
  }
})

test("여러 실행에서 같은 질문을 이력과 읽지 않은 목록으로 봐도 실행마다 한 번만 보이고 읽음 처리를 하지 않는다", async (t) => {
  const a = fixture(t)
  a.put("board.json", { items: [{ id: "same", status: "doing", worktree: "예제" }] })
  const live = await a.read("live", ["run_a", "run_a", "run_b"], (args) => {
    const id = args.includes("--run") ? args[args.indexOf("--run") + 1] : args[args.indexOf("--terminal") + 1].slice(4)
    if (args.includes("worker-list"))
      return ok({ workers: [{ dispatchId: "ctx_" + id, workerState: "working", dispatchStatus: "running", agentTerminalHandle: "term_" + id, resource: { worktreeId: a.root + "/예제" } }] })
    if (args.includes("check")) return { ...ok(""), code: 1, stderr: "no_active_sender_terminal" }
    assert.ok(args.includes("inbox"))
    if (!args.includes("run:" + id)) return ok({ messages: [] })
    return ok({
      messages: [{ id: "same", type: "question", run_id: id, to_handle: "run:" + id, from_handle: "dispatch:ctx_" + id, body: "결정: 표시 방식\n확인 " + id + " term_private " + a.root + "/secret" }],
    })
  })
  assert.equal(live.state, "ok")
  assert.equal(live.data.questions.length, 2)
  assert.equal(live.data.workers[0].itemId, "same")
  assert.doesNotMatch(JSON.stringify(live), /term_|run_|ctx_|secret/)
  assert.equal(a.calls.filter((args) => args.includes("--pending-questions")).length, 2)
  assert.equal((await a.read("live", ["run_x"], () => ok({}))).state, "error")
  assert.equal((await a.read("live", ["run_x"], () => ok({ workers: [] }))).state, "partial")
})

test("같은 제목의 승인도 해당 실행에서 각각 표시하고 명령의 내부 경로와 터미널을 가린다", async (t) => {
  const a = fixture(t)
  const card = {
    kind: "command",
    state: "open",
    title: "요청",
    run: "run_a",
    terminal: "term_private",
    item: null,
    step: null,
    then: null,
    command: "확인 /tmp/private term_private",
    note: null,
    reason: null,
    real: null,
    press: null,
    preview: null,
    closedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
  }
  const file = a.put("state/approvals.json", {
    seq: 4,
    entries: [
      { ...card, id: "a", version: 1 },
      { ...card, id: "b", version: 2, run: "run_b", title: "다른 요청" },
      { ...card, id: "c", version: 3, state: "used" },
      { ...card, id: "d", version: 4, command: "별도 작업" },
    ],
  })
  const before = readFileSync(file)
  const response = await a.read("approvals", ["run_a"])
  assert.equal(response.state, "partial")
  assert.deepEqual(
    response.data.map((row) => row.title),
    ["요청", "요청"],
  )
  assert.equal(response.data[1].body, "별도 작업")
  assert.match(response.data[0].body, /확인/)
  assert.doesNotMatch(JSON.stringify(response), /private|다른 요청/)
  assert.deepEqual(readFileSync(file), before)
})

test("지금 볼 것에는 사용자가 처리할 열린 승인과 결정 및 막힘만 표시한다", async (t) => {
  const a = fixture(t)
  const run = "run_a"
  a.put("board.json", {
    items: [
      { id: "publish", status: "doing", title: "공지 게시", details: ["1. [ask] 공지 검토", "2. [auto] 게시"] },
      { id: "account", status: "wait", title: "계정 연결", details: ["✓ 1. 연결 준비", "2. [wait: 사용자] 계정으로 로그인"] },
      { id: "choice", status: "decide", title: "취소 정책", details: ["참고: 배경", "✓ 답한 결정", "취소 기한 선택"] },
      { id: "prior", status: "doing", title: "아직 시기가 아님", details: ["1. [wait: PR #12 머지] 자동 처리", "2. [ask] 나중에 확인"] },
      { id: "done", status: "done", title: "완료 항목", details: ["1. [wait: 사용자] 오래된 표시"] },
    ],
  })
  const card = {
    id: "publish",
    version: 1,
    kind: "step",
    state: "open",
    title: "공지 검토",
    run,
    terminal: null,
    item: "publish",
    step: 1,
    then: null,
    command: null,
    note: null,
    reason: null,
    real: null,
    press: null,
    preview: null,
    closedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
  }
  a.put("state/approvals.json", { seq: 2, entries: [card, { ...card, id: "decision-card", item: null, step: null, version: 2, title: "별도 승인된 결정" }] })
  const approvals = await a.read("approvals", [run])
  assert.deepEqual(
    approvals.data.map(({ kind, title }) => [kind, title]),
    [
      ["approval", "공지 검토"],
      ["decision", "별도 승인된 결정"],
      ["decision", "취소 정책"],
      ["blocker", "계정 연결"],
    ],
  )
  assert.doesNotMatch(JSON.stringify(approvals), /답한 결정|배경|나중에 확인|오래된 표시/)
  a.put("state/questions-closed.json", { [run]: { closed: "이미 처리" } })
  const questions = [
    ["visible", "결정:\r\n  \n  배송 기한\n대안을 고르세요"],
    ["internal", "검증 SHA 갱신 부탁합니다"],
    ["expired", "결정: 만료된 결정\n만료: 2020-01-01T00:00:00Z"],
    ["closed", "결정: 닫힌 결정"],
    ["answered", "결정: 답한 결정"],
    ["card", "결정: 승인 카드와 중복"],
    ["escalation", "도구가 끊겨 자동으로 다시 시도합니다"],
  ].map(([id, body]) => ({
    id,
    type: id === "escalation" ? "escalation" : "question",
    body,
    run_id: run,
    to_handle: "run:" + run,
    from_handle: "dispatch:ctx_" + id,
  }))
  const live = await a.read("live", [run], (args) => {
    if (args.includes("worker-list")) return ok({ workers: questions.map((q) => activeWorker(q.id)) })
    if (args.includes("dispatch:ctx_answered")) return ok({ messages: [{ id: "reply", thread_id: "answered", run_id: run, to_handle: "dispatch:ctx_answered" }] })
    return ok({ messages: args.includes("run:" + run) ? questions : [] })
  })
  assert.deepEqual(live.data.questions, [{ kind: "decision", title: "배송 기한", body: "대안을 고르세요" }])
  assert.doesNotMatch(JSON.stringify(live), /검증 SHA|자동으로 다시 시도|승인 카드와 중복|ctx_|run_/)
})

for (const [name, file] of [
  ["닫기", "state/questions-closed.json"],
  ["숨김", "machine/questions-dismissed.json"],
]) {
  test(`질문 ${name} 기록은 없어도 되지만 읽기 권한이 없으면 결정을 다시 표시하지 않는다`, async (t) => {
    const a = fixture(t)
    const previous = process.env.ORCH_MACHINE_DIR
    process.env.ORCH_MACHINE_DIR = join(a.root, ".orch", "machine")
    t.after(() => {
      if (previous === undefined) delete process.env.ORCH_MACHINE_DIR
      else process.env.ORCH_MACHINE_DIR = previous
    })
    assert.equal((await a.read("live")).state, "ok")
    const record = a.put(file, {})
    chmodSync(record, 0)
    const result = await a.read("live")
    assert.equal(result.state, "denied")
    assert.equal(result.data, null)
  })
}

function pull(url: string, number: number, state = "OPEN") {
  return {
    url: url + "/pull/" + number,
    number,
    state,
    title: "예제",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ name: "검사", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } } } } }] },
  }
}

const page = (url: string, nodes: unknown[], extra = {}, endCursor = "") => ok({ data: { repository: { url, pullRequests: { nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } }, ...extra } } })
test("같은 PR 번호라도 선택한 원격을 쓰고 연결된 닫힌 번호는 묶어 읽으며 열린 목록의 다음 쪽도 읽는다", async (t) => {
  for (const name of ["first", "second"]) {
    const a = fixture(t, name)
    const refs = Array.from({ length: 47 }, (_, i) => i + 1)
    a.put("board.json", { items: [{ id: "same", status: "doing", pr: refs.join(", ") }] })
    let count = 0
    const response = await a.read("prs", [], (args) => {
      assert.ok(args.includes("git.example.org"))
      assert.ok(args.at(-1).includes('owner:"' + name + '"'))
      if (count++ === 0) {
        assert.match(args.at(-1), /p47:pullRequest/)
        return page(a.url, [pull(a.url, 48)], Object.fromEntries(refs.map((n) => ["p" + n, pull(a.url, n, "MERGED")])), "second")
      }
      return ok("HTTP/2.0 200 OK\r\n\r\n" + page(a.url, [pull(a.url, 49)]).stdout)
    })
    assert.equal(response.state, "ok")
    assert.equal(count, 2)
    assert.equal(response.data.length, 49)
    assert.ok(response.data.every((row) => row.url.startsWith(a.url + "/pull/")))
    assert.equal(response.data[0].ci, "통과")
    assert.equal(response.data[0].merge, "머지 가능")
  }
})

test("PR 번호 누락은 확인한 결과만 남기고 다른 원격 응답과 권한 거절에는 링크를 지운다", async (t) => {
  const a = fixture(t)
  a.put("board.json", { items: [{ id: "same", status: "doing", pr: 1 }] })
  const response = await a.read("prs", [], () => page(a.url, [pull(a.url, 2)], { p1: null }))
  assert.equal(response.state, "partial")
  assert.deepEqual(
    response.data.map((row) => row.number),
    [2],
  )
  for (const reply of [page(a.url, [pull(a.url + "2", 2)]), page("https://else.example.org/demo/sample", []), { ...ok(""), code: 1, stderr: "HTTP 403 private" }]) {
    const failure = await a.read("prs", [], () => reply)
    assert.equal(failure.state, "denied")
    assert.equal(failure.data, null)
    assert.doesNotMatch(JSON.stringify(failure), /private/)
  }
  assert.equal((await a.read("prs", [], () => ({ ...ok(""), code: 1, timedOut: true }))).state, "error")
})

test("클라우드 진행과 대기를 함께 읽고 깨진 기록과 외부 지시서를 구분한다", async (t) => {
  const a = fixture(t),
    b = fixture(t)
  assert.deepEqual(await a.read("cloud"), { state: "ok", data: [] })
  a.put("state/cloud-sessions.json", [cloudRow("active", a.root, { state: "running" })])
  const wait = waitRow("wait", a.root, { cloudOnly: true })
  a.put("queue/launch-wait.json", [wait])
  const view = await a.read("cloud")
  assert.deepEqual(
    view.data.map((x) => x.status),
    ["running", "대기"],
  )
  a.put("state/cloud-sessions.json", "{")
  assert.equal((await a.read("cloud")).state, "partial")
  a.put("queue/launch-wait.json", [{ ...wait, spec: b.put("other.md", "비공개") }])
  assert.equal((await a.read("cloud")).state, "denied")
})

test("계획이 없거나 날짜가 틀린 경우를 거르고 영문 월과 숫자 날짜를 비교한 뒤 교체와 링크를 거절한다", async (t) => {
  const a = fixture(t),
    b = fixture(t)
  assert.equal((await a.read("plan")).plan, null)
  a.put("previews/issue-plan-20260231.html", "잘못된 날짜")
  a.put("previews/issue-plan-2026-01-08.html", "이전")
  const file = a.put("previews/issue-plan-jan09.html", "최신")
  const date = new Date(2026, 0, 9)
  utimesSync(file, date, date)
  const plan = (await a.read("plan")).plan
  assert.equal((await readPlan(a.root, plan)).toString(), "최신")
  await assert.rejects(readPlan(b.root, plan))
  writeFileSync(file, "교체한 계획")
  await assert.rejects(readPlan(a.root, plan))
  symlinkSync(file, join(b.root, ".orch/previews/issue-plan-jan10.html"))
  assert.equal((await b.read("plan")).state, "denied")
  symlinkSync(file, join(b.root, ".orch/board.json"))
  assert.equal((await b.read("board")).state, "denied")
})

test("조회 환경은 대시보드를 시작한 저장소의 작업 폴더와 원격 설정을 물려받지 않는다", () => {
  const env = environment("/example")
  for (const key of ["ORCH_DIR", "GIT_DIR", "GIT_WORK_TREE", "GH_HOST", "GH_REPO", "ORCA_TERMINAL_HANDLE"]) assert.equal(env[key], undefined)
  assert.equal(env.PWD, "/example")
})

test("질문 이력 상한에 닿은 경우에만 오래된 질문 안내를 보이고 권한을 잃으면 모두 지운다", async (t) => {
  const a = fixture(t)
  const limited = await a.read("live", ["run_a"], (args) => (args.includes("worker-list") ? ok({ workers: [] }) : ok({ messages: Array.from({ length: 100 }, () => ({})) })))
  assert.equal(limited.state, "partial")
  assert.match(limited.message, /오래된 질문/)
  const denied = await a.read("live", ["run_a"], () => ({ ...ok(""), code: 1, stderr: "permission denied" }))
  assert.equal(denied.state, "denied")
  assert.equal(denied.data, null)
})

test("다른 저장소에서 터미널 없이 읽을 때 최근 이력 밖의 미답변 질문만 추가하고 답한 질문은 뺀다", async (t) => {
  for (const id of ["run_one", "run_two"]) {
    const a = fixture(t)
    const asker = "dispatch:ctx_demo"
    const message = { type: "question", from_handle: asker, run_id: id, to_handle: "run:" + id }
    const response = await a.read("live", [id], (args) => {
      if (args.includes("worker-list")) return ok({ workers: [{ dispatchId: "ctx_demo", dispatchStatus: "running", workerState: "working" }] })
      if (!args.includes("inbox")) return { ...ok(""), code: 1, stderr: "no_active_sender_terminal" }
      if (args.includes(asker)) return ok({ messages: [{ id: "reply", thread_id: "answered", run_id: id, to_handle: asker }] })
      assert.ok(args.includes("run:" + id))
      return ok({
        messages: args.includes("--pending-questions")
          ? [{ ...message, id: "old", read: 0, created_at: "2026-01-02", body: "결정: 주문 정책\n남긴 질문" }]
          : [{ ...message, id: "answered", read: 1, created_at: "2026-01-01", body: "결정: 주문 정책\n답한 질문" }],
      })
    })
    assert.equal(response.state, "ok")
    assert.deepEqual(
      response.data.questions.map((q) => q.body),
      ["남긴 질문"],
    )
    assert.ok(!a.calls.some((args) => args.includes("check")))
  }
})

test("같은 입력에서 창과 공통 모듈의 단계와 담당 이력 및 PR 판정 순서를 웹 공개 값과 대조한다", async (t) => {
  const host = await import("../../../../../extensions/work-board/hooks/register.js")
  const { sortBoardItems } = await import("../../../../../modules/work-board/priority.ts")
  const { stepRows } = await import("../../../../../modules/work-board/wait-reasons.ts")
  const { mergeVerdict, parsePullRequests, sortPullRequests } = await import("../../../../../modules/work-board/pulls.ts")
  const a = fixture(t)
  const items = [
    ["last", 3],
    ["first", 1],
    ["second", 1],
  ].map(([id, priority]) => ({
    id,
    priority,
    status: "doing",
    title: id,
    details: ["✓ 1. 준비", "2. 검토"],
    workers: [
      { worktree: "later", status: "done", role: "impl", at: "2026-01-02T00:00:00Z" },
      { worktree: "early", status: "done", role: "impl", at: "2026-01-01T00:00:00Z" },
    ],
  }))
  a.put("board.json", { items })
  const board = await a.read("board")
  assert.deepEqual(
    board.data.map((row) => row.id),
    ["first", "second", "last"],
  )
  assert.deepEqual(
    board.data.map((row) => row.id),
    sortBoardItems(items).map((row) => row.id),
  )
  assert.deepEqual(host.stepRows(items[0]), stepRows(items[0]))
  assert.deepEqual(
    board.data[0].steps.map((row) => row.state),
    stepRows(items[0]).map((row) => row.state),
  )
  assert.deepEqual(
    board.data[0].workers.map((row) => row.name),
    host.workerRowsFor(items[0], []).map((row) => row.worktree),
  )
  const input = [{ ...pull(a.url, 1), mergeStateStatus: "DIRTY" }, pull(a.url, 9), pull(a.url, 3)]
  const pageResult = await a.read("prs", [], () => page(a.url, input))
  const raw = JSON.stringify(input.map((row) => ({ ...row, statusCheckRollup: row.commits.nodes[0].commit.statusCheckRollup.contexts.nodes })))
  const common = sortPullRequests(parsePullRequests(raw))
  assert.deepEqual(common, host.sortPullRequests(host.parsePullRequests(raw)))
  assert.deepEqual(
    pageResult.data.map((row) => row.number),
    [3, 9, 1],
  )
  assert.deepEqual(
    pageResult.data.map((row) => row.merge),
    common.map((row) => mergeVerdict(row).label),
  )
  assert.deepEqual(Object.keys(pageResult.data[0]).sort(), ["ci", "merge", "number", "review", "state", "title", "url"])
})

test("검사가 잘린 PR은 통과로 추정하지 않고 다음 쪽 연결이 끊기면 확인한 결과만 남긴다", async (t) => {
  const a = fixture(t)
  const row = pull(a.url, 2)
  row.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo.hasNextPage = true
  let first = true
  const reply = await a.read("prs", [], () => {
    if (!first) return { ...ok(""), code: 1, stderr: "connection reset" }
    first = false
    return page(a.url, [row], {}, "next")
  })
  assert.equal(reply.state, "partial")
  assert.deepEqual(
    reply.data.map(({ number, ci, merge }) => [number, ci, merge]),
    [[2, "일부 검사 누락", "확인 필요"]],
  )
})

for (const [channel, stdout, stderr] of [
  ["표준 출력만 있는 경우", "permission denied", ""],
  ["표준 오류에 경고가 섞인 경우", "permission denied", "warning: old config"],
  ["표준 출력에 경고가 섞인 경우", "warning: old config", "permission denied"],
]) {
  test(`질문 조회 권한을 잃으면 읽어 둔 담당자도 응답에서 지운다 (${channel})`, async (t) => {
    const a = fixture(t)
    const reply = await a.read("live", ["run_a"], (args) => (args.includes("worker-list") ? ok({ workers: [activeWorker("a")] }) : { ...ok(stdout), stderr, code: 1 }))
    assert.equal(reply.state, "denied")
    assert.equal(reply.data, null)
  })
}

test("답변을 더 읽다가 권한을 잃으면 앞에서 읽은 담당자와 질문도 지운다", async (t) => {
  const a = fixture(t)
  const run = "run_a"
  let expanded = false
  const reply = await a.read("live", [run], (args) => {
    if (args.includes("worker-list")) return ok({ workers: [activeWorker("a")] })
    if (args.includes("run:" + run))
      return ok({ messages: [{ type: "question", id: "question", run_id: run, to_handle: "run:" + run, from_handle: "dispatch:ctx_a", body: "결정: 일정", created_at: "2025-01-01T00:00:00Z" }] })
    if (args.includes("200")) return ok({ messages: Array.from({ length: 200 }, () => ({ created_at: "2026-01-01T00:00:00Z" })) })
    expanded = true
    return { ...ok("permission denied"), stderr: "warning", code: 1 }
  })
  assert.ok(expanded)
  assert.equal(reply.state, "denied")
  assert.equal(reply.data, null)
})
