// orch dashboard 서버(model-measurement 스펙 REQ8, DECISION16). 임의 포트로 띄워 응답과 접속 제한, 포트 충돌을 본다.
// 프로세스를 띄우지 않는다. orch-dashboard.ts 의 main 을 in-process.ts 의 inProcess 로 이 프로세스에서 부르고 HTTP 로 묻는다.
// 서버를 끄는 Ctrl+C 는 main 이 받는 끄기 함수(onStop)를 직접 불러 대신한다. 신호가 그 함수를 부르는 것은 운영체제와 기본값이 맡는다.
// 진입점(bin/orch.ts)이 `orch dashboard` 를 이 스크립트로 푸는지 함수로 본다.
// GitHub 조회(gh)는 lib/github/gh-port.ts 의 withGhExecAsync 로 바꿔 넣은 가짜가 답하고 부른 인자를 적는다. 시계는 Date.now 모의로 옮긴다.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request } from "node:http"
import { networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"
import { runInNewContext } from "node:vm"
import { main as recommend } from "../routing/routing-recommend.ts"
import { refreshRoutingPolicy } from "../lib/usage/routing-policy.ts"
import { modelPrices } from "../lib/usage/model-prices.ts"
import { setTimeout as delay } from "node:timers/promises"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import type { InProcessResult } from "../../tests/helpers/in-process.ts"
import { withGhExecAsync } from "../lib/github/gh-port.ts"
import type { GhExecAsync } from "../lib/github/gh-port.ts"
import { claudeProjectName } from "../lib/usage/tokens-claude.ts"
import { writeTaskCardFixtures } from "../../tests/helpers/dashboard-task-card-fixture.ts"
import { accountKey, type AccountNames } from "../lib/usage/account-names.ts"
import { allowedHost, main } from "./orch-dashboard.ts"

let dir: string
// 아직 돌고 있는 서버의 끄기. 테스트가 끄지 못하고 끝나도 다음 테스트 전에 끈다
const running: Array<{ stop: () => void; done: Promise<InProcessResult> }> = []
// 가짜 gh 가 받은 인자. 기본 가짜는 실패(빈 출력)로 답한다
let ghCalls: string[][]
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "orch-dashboard-")))
  mkdirSync(join(dir, "repo", ".orch", "state"), { recursive: true })
  ghCalls = []
})
afterEach(async () => {
  for (const r of running.splice(0)) {
    r.stop()
    await r.done
  }
  rmSync(dir, { recursive: true, force: true })
})

const failingGh: GhExecAsync = async (_file, args) => {
  ghCalls.push(args)
  return ""
}

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port
      s.close(() => res(p))
    })
  })
}

// ready 는 서버가 포트를 열고 주소 줄을 낸 뒤 풀린다. done 은 서버가 끝난 뒤의 종료 코드와 출력이다
// 계정 이름은 실제 orca 에 묻지 않고 준 값을 쓴다
function start(
  port: number,
  gh: GhExecAsync = failingGh,
  now = Date.now,
  repos = [join(dir, "repo")],
  names: AccountNames = new Map(),
): { ready: Promise<void>; stop: () => void; done: Promise<InProcessResult> } {
  const env = {
    HOME: join(dir, "home"),
    ORCH_DASHBOARD_REPOS: repos.join("\n"),
    ORCH_MACHINE_DIR: join(dir, "machine"),
    ORCA_CLAUDE_PROFILES: join(dir, "p"),
    ORCA_CODEX_ACCOUNTS: join(dir, "c"),
    GROK_HOME: join(dir, "g"),
    ORCH_DIR: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
  }
  let stop = () => {}
  let listening = () => {}
  const ready = new Promise<void>((res) => {
    listening = res
  })
  const done = inProcess(
    () =>
      withGhExecAsync(gh, () =>
        main(
          ["--port", String(port)],
          (stopServer) => {
            stop = stopServer
            listening()
          },
          now,
          async () => names,
        ),
      ),
    { env, cwd: join(dir, "repo") },
  )
  const entry = { stop: () => stop(), done }
  running.push(entry)
  return { ready, stop: entry.stop, done }
}

function call(port: number, path: string, opts: { method?: string; host?: string; address?: string } = {}): Promise<{ status: number; body: string; readAt?: string; reading: boolean }> {
  return new Promise((res, rej) => {
    const req = request({ host: opts.address ?? "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { host: opts.host ?? `127.0.0.1:${port}` } }, (r) => {
      let body = ""
      r.on("data", (d) => {
        body += d
      })
      r.on("end", () => res({ status: r.statusCode!, body, readAt: r.headers["x-orch-read-at"] as string | undefined, reading: r.headers["x-orch-tasks-reading"] === "1" }))
    })
    req.on("error", rej)
    req.end()
  })
}

async function waitForTasks(port: number, url: string) {
  for (let i = 0; i < 100; i++) {
    const response = await call(port, url)
    assert.equal(response.status, 200, response.body)
    if (!response.reading) return response
    await delay(50)
  }
  assert.fail("작업 목록의 백그라운드 판독이 끝나지 않았다")
}

test("127.0.0.1 에 주소 한 줄을 내고 GET 과 HEAD 를 받으며 잘못된 Host 는 403, POST 는 405 이고 GitHub 를 부르지 않는다", async () => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  const page = await call(port, "/")
  assert.equal(page.status, 200)
  assert.match(page.body, /토큰 절약/)
  assert.match(page.body, /data-tab="board"/)
  assert.equal((await call(port, "/api/board/repos")).status, 403)
  assert.equal((await call(port, "/api/board/repos", { method: "HEAD" })).status, 405)
  assert.equal((await call(port, "/board/state.ts", { host: `evil.example:${port}` })).status, 403)
  assert.equal((await call(port, "/board/state.ts")).status, 200)
  assert.equal((await call(port, "/?tab=tasks&repo=all&period=this-week")).body, page.body)
  for (const path of ["/api/repos", "/api/overview?repo=all&period=this-week", "/api/candidates", "/api/tasks?repo=all&period=4-weeks", "/api/diagnosis?repo=all&period=all"]) {
    const got = await call(port, path)
    assert.equal(got.status, 200, `${path} ${got.body}`)
    JSON.parse(got.body)
  }
  assert.equal((await call(port, "/api/overview?period=yesterday")).status, 400)
  assert.equal((await call(port, "/api/repos", { method: "HEAD" })).status, 200)
  assert.equal((await call(port, "/api/repos", { method: "POST" })).status, 405)
  assert.equal((await call(port, "/api/repos", { host: `evil.example:${port}` })).status, 403)
  assert.deepEqual(ghCalls, [])
  s.stop()
  const ended = await s.done
  assert.equal(ended.code, 0, ended.stderr)
  assert.equal(ended.stdout, `DASHBOARD http://127.0.0.1:${port}/\n`)
})

function record(pr: number, title?: string) {
  const ended = new Date(Date.now() - 60_000).toISOString()
  return {
    pr,
    repo: "example/repo",
    branch: `topic/${pr}`,
    pr_title: title,
    outcome: "merged",
    merged_at: ended,
    dispatches: [{ dispatch: `done-${pr}`, at: ended, agent: "claude", model: "claude-opus-5-5", opened_pr: true }],
  }
}

test("서로 다른 API가 읽은 시각과 기록을 공유하고 30초가 지나면 새 기록을 읽는다", async (t) => {
  const port = await freePort()
  let offset = 0
  const now = Date.now
  t.mock.method(Date, "now", () => now() + offset)
  const s = start(port)
  await s.ready
  const first = await call(port, "/api/repos")
  const at = Date.parse(first.readAt!)
  assert.ok(Number.isFinite(at))
  writeFileSync(join(dir, "repo", ".orch", "state", "routing-log.jsonl"), JSON.stringify(record(1, "새 작업")) + "\n")
  const shared = await call(port, "/api/overview?period=all")
  assert.equal(shared.readAt, first.readAt)
  assert.equal(JSON.parse(shared.body).merged_prs, 0)
  offset = 31_000
  const refreshed = await call(port, "/api/overview?period=all")
  assert.ok(Date.parse(refreshed.readAt!) >= at + 30_000)
  assert.equal(JSON.parse(refreshed.body).merged_prs, 1)
})

test("기록과 지시서의 제목을 먼저 보이고 GitHub 제목은 한 번 조회해 다음 응답에 채운다", async () => {
  const state = join(dir, "repo", ".orch", "state")
  writeFileSync(join(state, "routing-log.jsonl"), [record(1, "기록에 남은 제목"), record(2), record(3)].map((row) => JSON.stringify(row)).join("\n"))
  mkdirSync(join(state, "launched-workers"))
  const spec = join(dir, "spec.md")
  writeFileSync(spec, "# 지시서 제목\n")
  const active = ["topic/open", "topic/with-spec", "topic/only-branch"].map((branch, i) => {
    const launch = { dispatch: `active-${i}`, branch, worktree: join(dir, `work-${i}`), terminal: null, run: null, spec: i === 1 ? spec : null }
    writeFileSync(join(state, "launched-workers", `${launch.dispatch}.json`), JSON.stringify(launch))
    return { ...launch, at: new Date().toISOString() }
  })
  writeFileSync(join(state, "launch-history.jsonl"), active.map((row) => JSON.stringify(row)).join("\n"))
  const queries: string[] = []
  let repoLookups = 0
  const gh: GhExecAsync = async (_file, args) => {
    if (args[0] === "repo" && args[1] === "view") {
      repoLookups += 1
      return JSON.stringify({ url: "https://git.example.test/example/repo" })
    }
    if (args[args.indexOf("--hostname") + 1] !== "git.example.test" || !args.includes("owner=example") || !args.includes("name=repo")) return ""
    const query = args.find((arg) => arg.startsWith("query="))!
    queries.push(query)
    const entries = [...query.matchAll(/(p\d+):pullRequest\(number:2\)|(p\d+):pullRequests\(headRefName:"topic\/open"/g)]
    const repository = Object.fromEntries(entries.map(([, done, active]) => (done ? [done, { number: 2, title: "조회한 옛 PR" }] : [active, { nodes: [{ number: 9, title: "열린 PR" }] }])))
    return JSON.stringify({ data: { repository } })
  }
  const port = await freePort()
  const s = start(port, gh)
  await s.ready
  const url = "/api/tasks?period=all"
  const first = await call(port, url)
  assert.equal(first.status, 200)
  assert.equal(first.reading, true)
  assert.equal(JSON.parse(first.body)[0].done.find((t: any) => t.pr === 2).title, "topic/2")
  const [final, concurrent] = await Promise.all([waitForTasks(port, url), waitForTasks(port, url)])
  assert.equal(final.body, concurrent.body)
  const [group] = JSON.parse(final.body)
  assert.deepEqual(Object.fromEntries(group.done.map((t: any) => [t.pr, t.title])), {
    1: "기록에 남은 제목",
    2: "조회한 옛 PR",
    3: "topic/3",
  })
  assert.deepEqual(Object.fromEntries(group.active.map((t: any) => [t.key, [t.title, t.branch, t.pr]])), {
    "active-0": ["열린 PR", "topic/open", 9],
    "active-1": ["지시서 제목", "topic/with-spec", null],
    "active-2": ["topic/only-branch", "topic/only-branch", null],
  })
  assert.equal(queries.length, 1)
  assert.equal(repoLookups, 1)
  assert.doesNotMatch(queries[0], /number:1\)/)
  const log = await call(port, `/api/tasks/log?repo=${encodeURIComponent(group.repo)}&key=active-0`)
  assert.equal(JSON.parse(log.body).steps[0].kind, "launch")
})

test("완료 작업과 진행 중 작업을 먼저 돌려주고 다음 요청에서 작업과 코디네이터 토큰을 채운다", async () => {
  const repo = join(dir, "repo")
  const state = join(repo, ".orch", "state")
  const at = new Date(Date.now() - 60_000).toISOString()
  const launch = { dispatch: "live", worktree: join(dir, "work"), branch: "topic/live", agent: "claude", model: "claude-opus-5-5", at }
  mkdirSync(join(state, "launched-workers"))
  writeFileSync(join(state, "launched-workers", "live.json"), JSON.stringify(launch))
  writeFileSync(join(state, "launch-history.jsonl"), JSON.stringify(launch) + "\n")
  writeFileSync(join(state, "routing-log.jsonl"), JSON.stringify(record(1, "완료 작업")) + "\n")
  for (const [checkout, input] of [
    [repo, 200],
    [launch.worktree, 300],
  ] as const) {
    const project = join(dir, "home", ".claude", "projects", claudeProjectName(checkout))
    mkdirSync(project, { recursive: true })
    writeFileSync(
      join(project, "session.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        message: { id: "turn", model: launch.model, usage: { input_tokens: input }, content: [{ type: "tool_use", input: { command: "orca orchestration check" } }] },
      }) + "\n",
    )
  }
  const port = await freePort()
  const s = start(port)
  await s.ready
  const url = "/api/tasks?period=all"
  const first = await call(port, url)
  const [initial] = JSON.parse(first.body)
  assert.equal(first.reading, true)
  assert.equal(initial.done[0].title, "완료 작업")
  assert.equal(initial.active[0].status, "진행 중")
  assert.equal(typeof initial.active[0].elapsed_minutes, "number")
  assert.deepEqual(initial.active[0].minutes, { value: null, reason: "읽는 중" })
  for (const field of ["tokens", "cost"]) assert.equal(initial.active[0][field].reason, "읽는 중")
  assert.equal(initial.coordinator.tokens.reason, "읽는 중")
  const final = await waitForTasks(port, url)
  const [group] = JSON.parse(final.body)
  assert.equal(final.readAt, first.readAt)
  assert.deepEqual(group.active[0].minutes, { value: null, reason: "활동 시간 미확인" })
  assert.equal(group.active[0].tokens.input, 300)
  assert.equal(group.coordinator.tokens.input, 200)
  assert.equal(typeof group.active[0].cost.value, "number")
  assert.equal(Object.hasOwn(group.active[0], "limit_share"), false)
  assert.equal(Object.hasOwn(group.done[0], "limit_share"), false)
})

test("이 맥의 다른 인터페이스 주소로는 접속되지 않는다", async (t) => {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)
  if (!lan) {
    t.skip("이 맥에 루프백 밖 IPv4 주소가 없다")
    return
  }
  const port = await freePort()
  const s = start(port)
  await s.ready
  await assert.rejects(call(port, "/api/repos", { address: lan.address, host: `127.0.0.1:${port}` }), /ECONNREFUSED/)
  s.stop()
  assert.equal((await s.done).code, 0)
})

test("포트가 이미 쓰이면 다른 포트를 고르지 않고 DASHBOARD-PORT-BUSY 와 --port 안내를 내고 1 로 끝난다", async () => {
  const busy = createServer()
  await new Promise<void>((res) => busy.listen(0, "127.0.0.1", () => res()))
  const port = (busy.address() as { port: number }).port
  try {
    const got = await start(port).done
    assert.equal(got.code, 1)
    assert.match(got.stderr, new RegExp(`DASHBOARD-PORT-BUSY ${port}`))
    assert.match(got.stderr, /--port/)
  } finally {
    busy.close()
  }
})

test("제목 조회가 2초를 넘겨도 작업 목록의 재조회가 이어지고 조회가 끝나면 멈춘다", async () => {
  writeFileSync(join(dir, "repo", ".orch", "state", "routing-log.jsonl"), JSON.stringify(record(2)))
  // 가짜 gh 는 release 를 부를 때까지 답하지 않는다
  let release = () => {}
  const released = new Promise<void>((res) => {
    release = res
  })
  const gh: GhExecAsync = async (_file, args) => {
    await released
    return JSON.stringify(args[0] === "repo" ? { url: "https://git.example.test/example/repo" } : { data: { repository: { p0: { number: 2, title: "늦게 도착한 제목" } } } })
  }
  const port = await freePort()
  const s = start(port, gh)
  await s.ready
  const url = "/api/tasks?period=all"
  const first = await call(port, url)
  assert.equal(JSON.parse(first.body)[0].done[0].title, "topic/2")
  await delay(2100)
  const pending = await call(port, url)
  assert.notEqual(JSON.parse(pending.body)[0].coordinator.status, "읽는 중")
  assert.equal(pending.reading, true)
  assert.equal(JSON.parse(pending.body)[0].done[0].title, "topic/2")
  release()
  const second = await waitForTasks(port, url)
  assert.equal(JSON.parse(second.body)[0].done[0].title, "늦게 도착한 제목")
})

test("진입점이 orch dashboard 를 이 스크립트에 같은 인자로 넘긴다", async () => {
  const r = await throughEntry((start) => orch(["dashboard", "--port", "7788"], start), dir)
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["dashboard/orch-dashboard.ts", ["--port", "7788"]]],
  )
})

class Element {
  children: Array<Element | string> = []
  options: Element[] = []
  className = ""
  events = new Map<string, (event?: unknown) => void>()
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  textContent = ""
  open = false
  classList = { add() {}, remove() {} }
  addEventListener(name: string, callback: (event?: unknown) => void) {
    this.events.set(name, callback)
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }
  append(...children: (Element | string)[]) {
    this.children.push(...children)
  }
  replaceChildren(...children: Element[]) {
    this.children = children
    if (this.tag === "select") this.options = children
  }
  querySelectorAll(tag: string) {
    return this.find(tag).filter((child) => child !== this)
  }

  readonly tag: string
  constructor(tag: string) {
    this.tag = tag
  }
  get text(): string {
    return this.textContent + this.children.map((child) => (typeof child === "string" ? child : child.text)).join("")
  }
  find(tag: string): Element[] {
    return [...(this.tag === tag ? [this] : []), ...this.children.flatMap((child) => (typeof child === "string" ? [] : child.find(tag)))]
  }
}

test("검색과 접힘에도 전체 건수를 유지하고 빈 보드는 0건으로 표시하며 요청과 활동 배지를 갱신한다", async () => {
  const port = await freePort()
  const server = start(port)
  await server.ready
  const state = (await call(port, "/board/state.ts")).body
  const view = (await call(port, "/board/board-view.ts")).body
  const css = (await call(port, "/board/board.css")).body
  const root = new Element("section")
  let expire: (() => void) | undefined
  let mode: "working" | "answering" | "error" = "working"
  let empty = false
  let defer = false
  const queued = Promise.withResolvers<Response>()
  const calls: string[] = []
  const repos = ["orders", "support"].map((key) => ({ key, version: "v1", label: key === "orders" ? "예시 주문" : "예시 문의" }))
  const item = (key: string, activity?: "working" | "answering") => ({
    id: "same",
    title: key === "orders" ? "주문 취소 기록 표시" : "문의 내역 표시",
    status: "doing",
    steps: [{ text: "1. 취소 내역 확인", state: "now", activity }],
    workers: [{ name: "예시 담당", role: "구현", status: "working", activity }],
    prs: [],
    wait: [],
    working: activity === "working",
  })
  const sample = (key: string, activity?: "working" | "answering") => [
    { ...item(key, activity), wait: ["공통 사유"] },
    { ...item(key), id: "extra", title: "발송 준비", status: "진행 중" },
    ...["decide", "wait", "done"].map((status) => ({
      ...item(key),
      id: status,
      title: { decide: "취소 요금 결정", wait: "정산 대기", done: "주문 검색 완료" }[status],
      status,
    })),
  ]
  const blocker = { kind: "blocker", title: "계정 연결 확인", body: "사용자가 계정을 연결해야 진행할 수 있어요" }
  const board = runInNewContext(state.replaceAll("export ", "") + "\n" + view.replace(/^import .*\n/m, "").replaceAll("export ", "") + "\ncreateBoardView(root, request)", {
    root,
    document: {
      createElement: (tag: string) => new Element(tag),
      createDocumentFragment: () => new Element("fragment"),
    },
    HTMLElement: Element,
    Option: class extends Element {
      value: string
      constructor(text: string, value: string) {
        super("option")
        this.textContent = text
        this.value = value
      }
    },
    AbortController,
    URLSearchParams,
    performance,
    window: { setInterval: () => 1, clearInterval() {} },
    setTimeout: (handler: () => void) => (expire = handler),
    clearTimeout: () => (expire = undefined),
    async request(path: string) {
      const url = new URL(path, "http://localhost")
      if (!url.search) return Response.json(repos)
      const query = Object.fromEntries(url.searchParams)
      const { part, key } = query
      calls.push(key + "/" + part)
      if (part === "board" && key === "orders") {
        if (defer) return queued.promise
        return Response.json({ ...query, state: mode === "error" ? "error" : "ok", data: empty ? [] : sample(key, mode === "error" ? undefined : mode) })
      }
      const notices = key === "orders" ? [blocker] : []
      return Response.json({ ...query, state: "ok", data: part === "board" ? sample(key) : part === "live" ? { questions: notices, workers: [] } : part === "approvals" ? notices : [] })
    },
  })
  await board.enter()
  const select = root.find("select")[0] as Element & { value: string; onchange: () => Promise<unknown> }
  const selectRepo = (key: string) => {
    select.value = key
    return select.onchange()
  }
  const card = () => root.find("details").find((node) => node.dataset.fold === "item:same")!
  await selectRepo("orders")
  assert.equal(card().open, true)
  assert.equal(root.text.match(/계정 연결 확인/g)?.length, 2)
  for (const [status, color] of [
    ["decide", "bad"],
    ["doing", "board-yellow"],
    ["wait", "board-cyan"],
    ["done", "ok"],
  ]) {
    const group = root.find("details").find((node) => node.dataset.fold === status)!
    assert.equal(group.attributes.get("data-tone"), status)
    assert.equal(group.open, true)
    assert.match(css, new RegExp(`data-tone="${status}"\\] \\{ --board-tone:var\\(--${color}\\)`))
  }
  const totals = () => root.find("p").find((node) => node.attributes.get("role") === "status")!.text
  assert.match(totals(), /전체 진행 중 2건 · 대기 1건/)
  const doing = () => root.find("details").find((node) => node.dataset.fold === "doing")!
  doing().open = false
  const search = root.find("input")[0] as Element & { value: string; oninput: () => void }
  search.value = "발송"
  search.oninput()
  assert.equal(doing().open, false)
  assert.equal(doing().find("summary")[0].text, "▶ 진행 중 · 1")
  assert.match(totals(), /전체 진행 중 2건 · 대기 1건/)
  search.value = ""
  search.oninput()
  assert.equal(doing().find("summary")[0].text, "▶ 진행 중 · 2")
  doing().open = true
  const workingTitle = card().find("summary")[0].text
  assert.equal(workingTitle, "주문 취소 기록 표시 작업 중")
  assert.equal(card().find("summary")[0].find("span")[0].attributes.get("data-tone"), "wait")
  assert.match(card().text, /취소 내역 확인 작업 중.*예시 담당 · 구현 작업 중/)
  card().open = false
  mode = "answering"
  await board.refresh()
  assert.equal(card().open, false)
  card().open = true
  await board.refresh()
  assert.equal(card().open, true)
  const answering = card()
    .find("li")
    .concat(card().find("p"))
    .map((row) => row.text)
  assert.deepEqual(answering, ["▶ 1. 취소 내역 확인 답 기다림", "대기 공통 사유", "현재 담당", "예시 담당 · 구현 답 기다림"])
  assert.equal(card().find("summary")[0].text, "주문 취소 기록 표시")
  assert.ok(expire)
  const beforeExpiry = calls.length
  expire()
  assert.equal(calls.length, beforeExpiry)
  assert.doesNotMatch(card().text, /답 기다림|작업 중/)

  mode = "working"
  await board.refresh()
  assert.match(card().text, /작업 중/)
  mode = "error"
  await board.refresh()
  assert.doesNotMatch(card().text, /답 기다림|작업 중/)
  assert.match(card().text, /예시 담당 · 구현 · 배정됨/)
  assert.match(root.text, /읽지 못했어요/)

  empty = true
  mode = "working"
  await board.refresh()
  assert.match(totals(), /전체 진행 중 0건 · 대기 0건/)
  assert.equal(doing(), undefined)
  defer = true
  const refreshing = board.refresh()
  await new Promise((resolve) => setImmediate(resolve))
  await selectRepo("support")
  queued.resolve(Response.json({ key: "orders", version: "v1", part: "board", state: "ok", data: [item("orders", "working")] }))
  await refreshing
  assert.equal(card().find("summary")[0].text, "문의 내역 표시")
  assert.doesNotMatch(root.text, /주문 취소 기록|작업 중/)
  assert.doesNotMatch(root.text, /지금 볼 것|계정 연결 확인/)
  board.leave()
})

// 응답이 주소마다 다르면 함수로 준다
type PageResponse = { status: number; body: string }

async function renderPage(page: string, given: PageResponse | ((url: string) => PageResponse), search = "?tab=candidates&row=impl-planned", onFetch?: (url: string) => void) {
  const script = page.match(/<script>([\s\S]+)<\/script>/)?.[1]
  assert.ok(script)
  const nodes = new Map(["#main", "#stamp", "#repo", "#period", "#scope"].map((key) => [key, new Element("div")]))
  await runInNewContext(script.replace(/^init\(\).+$/m, "render()"), {
    location: { search },
    AbortController,
    URLSearchParams,
    clearTimeout,
    Node: Element,
    document: { createElement: (tag: string) => new Element(tag), querySelector: (id: string) => nodes.get(id), querySelectorAll: () => [] },
    fetch: async (url: string) => {
      onFetch?.(url)
      const response = typeof given === "function" ? given(url) : given
      return { ok: response.status === 200, json: async () => JSON.parse(response.body), headers: new Headers() }
    },
  })
  return nodes.get("#main")!
}

test("작업 카드 API는 선택한 PR 제목만 채우고 같은 로그 키와 옛 작업 목록 계약을 유지한다", async () => {
  const now = Date.parse("2026-12-17T00:00:00Z")
  const { a, b } = writeTaskCardFixtures(dir, now)
  const stateContents = () =>
    [a, b].map((repo) => {
      const state = join(repo, ".orch", "state")
      return readdirSync(state, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [
          entry.name,
          createHash("sha256")
            .update(readFileSync(join(entry.parentPath, entry.name)))
            .digest("hex"),
        ])
    })
  const before = stateContents()
  const queries: string[] = []
  const gh: GhExecAsync = async (_file, args) => {
    ghCalls.push(args)
    if (args[0] === "repo") return '{"url":"https://git.example.test/example/repo"}'
    const query = args.find((arg) => arg.startsWith("query=")) ?? ""
    queries.push(query)
    const match = /(p\d+):pullRequest\(number:12\)/.exec(query)
    return JSON.stringify({ data: { repository: match ? { [match[1]]: { number: 12, title: "캐시에 채운 제목" } } : {} } })
  }
  const port = await freePort()
  const server = start(port, gh, () => now, [a, b])
  await server.ready
  const url = "/api/tasks/cards?period=this-week&row=impl-explore&repo=" + encodeURIComponent(a)
  assert.equal((await call(port, url, { method: "HEAD" })).reading, false)
  assert.equal((await call(port, url, { method: "POST" })).status, 405)
  assert.deepEqual(ghCalls, [])
  const first = await call(port, url)
  assert.equal(first.reading, true)
  const findTask = (response: { body: string }) =>
    JSON.parse(response.body)
      .cards.flatMap((c: any) => c.tasks)
      .find((t: any) => t.key === "12")
  assert.match(findTask(first).title, /^work\/12-/)
  const refreshed = await waitForTasks(port, url)
  assert.equal(findTask(refreshed).title, "캐시에 채운 제목")
  assert.equal(findTask(refreshed).pr, 12)
  assert.equal(queries.length, 1)
  assert.doesNotMatch(queries[0], /headRefName|number:1\)/)
  const detail = await call(port, `/api/tasks/log?${new URLSearchParams({ repo: a, key: findTask(refreshed).key })}`)
  assert.equal(JSON.parse(detail.body).steps.at(-1).kind, "merged")
  const old = await call(port, "/api/tasks?period=all")
  assert.ok(Array.isArray(JSON.parse(old.body)))
  await waitForTasks(port, "/api/tasks?period=all")
  assert.deepEqual(stateContents(), before)
})

test("작업 화면은 고른 종류의 끝난 일을 제목과 모델로 찾고 하루 넘게 끝나지 않은 일은 접어 둔다", async () => {
  const now = Date.parse("2026-12-17T00:00:00Z")
  const { a, b } = writeTaskCardFixtures(dir, now)
  const port = await freePort()
  const server = start(port, failingGh, () => now, [a, b])
  await server.ready
  const page = (await call(port, "/")).body
  const response = await waitForTasks(port, "/api/tasks/cards?row=design")
  const cards = JSON.parse(response.body)
  const done = cards.cards.flatMap((card: { tasks: unknown[] }) => card.tasks).length
  const urls: string[] = []
  const main = await renderPage(page, response, "?tab=tasks&row=impl-planned&taskRow=design", (url) => urls.push(url))
  assert.deepEqual(
    urls.map((url) => [new URL(url, "http://127.0.0.1").pathname, new URL(url, "http://127.0.0.1").searchParams.get("row")]),
    [["/api/tasks/cards", "design"]],
  )
  const shown = () => main.find("table").at(-1)!.find("tr").length - 1
  assert.equal(shown(), done)
  const [folded] = main.find("details")
  assert.match(folded.text, /하루 넘게 끝나지 않은 일 \d+개/)
  assert.match(folded.text, /진행 중인 예제 작업/)
  assert.match(folded.text, /활동 시간/)
  assert.match(folded.text, /미확인/)
  assert.match(main.find("table").at(-1)!.text, /활동 시간/)
  assert.equal(folded.attributes.has("open"), false)

  const card = cards.cards.find((each: { done_count: number }) => each.done_count)
  const model = main.find("select").at(-1)!
  model.events.get("change")!({ target: { value: card.key } })
  assert.equal(shown(), card.done_count)
  model.events.get("change")!({ target: { value: "" } })
  const search = main.find("input")[0]
  search.events.get("input")!({ target: { value: "없는 제목" } })
  assert.match(main.text, /찾은 작업이 없어요/)
  search.events.get("input")!({ target: { value: "" } })
  assert.equal(shown(), done)
})

test("CLI와 HTTP가 같은 공동 1위와 근거를 내고 추천 탭이 값과 누락 사유를 표에 그린다", async () => {
  const port = await freePort()
  const now = Date.parse("2026-12-17T00:00:00Z")
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  const repo = join(dir, "repo")
  const state = join(repo, ".orch", "state")
  const row = "impl-planned"
  const tokens = { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 }
  const records = ["medium", "high", "low"].flatMap((effort, candidate) =>
    Array.from({ length: 5 }, (_, sample) => {
      const id = candidate * 5 + sample
      return {
        ...record(id + 1),
        merged_at: at(1),
        task_row: row,
        input_size: { bucket: "small" },
        redispatched: false,
        human_questions: 0,
        ci_failures: effort === "low" ? (sample === 0 ? null : 1) : 0,
        follow_up: { state: effort === "low" ? "observing" : "complete", prs: [] },
        dispatches: [{ dispatch: `d${id}`, at: at(61), effective: { agent: "codex", model: "gpt-6.2-sol", effort }, opened_pr: true, tokens }],
      }
    }),
  )
  const machine = join(dir, "machine")
  const policyFile = join(machine, "routing-policy.json")
  refreshRoutingPolicy({
    now,
    file: policyFile,
    codexList: () => ({ models: [{ slug: "gpt-6.2-sol", visibility: "list", description: "Current.", efforts: ["medium", "high", "low"] }], failure: null }),
    prices: modelPrices,
    starts: () => [],
    accountId: () => null,
    selectedAccount: () => null,
    resetCodex: () => {},
    snapshot: () => ({
      records,
      assignments: [{ work_id: "assigned", task_row: row, first_started_at: at(60), input_size: { bucket: "small" }, tasks: [], dispatches: [] }],
      factor: null,
    }),
  })
  const policy = JSON.parse(readFileSync(policyFile, "utf8"))
  const saved = policy.rows.find((entry) => entry.id === row)
  const { agent, model } = saved.default_candidate
  saved.history = [{ from: { agent, model, effort: "medium" }, to: { agent, model, effort: "high" }, at: now, reason: "품질 기준을 통과한 단독 1위" }]
  writeFileSync(policyFile, JSON.stringify(policy))
  const cli = await inProcess(() => recommend(["--row", row, "--json"]), { cwd: repo, env: { ORCH_MACHINE_DIR: machine } })
  assert.equal(cli.code, 0, cli.stderr)
  let serverTime = now
  const server = start(port, failingGh, () => serverTime)
  await server.ready
  const api = await call(port, `/api/candidates?row=${row}`)
  assert.equal(api.status, 200, api.body)
  const { rows, note, ...common } = JSON.parse(api.body)
  assert.ok(rows.includes(row))
  assert.match(note, /입력 크기 비중/)
  assert.deepEqual(common, JSON.parse(cli.stdout))
  assert.deepEqual(
    common.recommendations.map((c: { effort: string }) => c.effort),
    ["high", "medium"],
  )
  assert.deepEqual(common.top, common.recommendations[0])
  const filtered = await call(port, `/api/candidates?row=${row}&repo=other&period=last-week`)
  assert.equal(filtered.body, api.body)
  const page = (await call(port, "/")).body
  // 화면은 종류마다 한 번씩 묻는다. 자료가 있는 종류 하나만 보인다
  const only = (body: string) => ({ status: 200, body: JSON.stringify({ ...JSON.parse(body), rows: [row] }) })
  const rendered = await renderPage(page, only(api.body))
  const badges = (label: string) => rendered.find("span").filter((e) => e.className === "pill ok" && e.text === label).length
  assert.equal(badges("1등 · 추천"), 2)
  assert.equal(badges("순위 있음"), 1)
  assert.match(rendered.text, /가장 나은 모델은 Codex 6\.2 sol high, Codex 6\.2 sol medium/)
  assert.match(rendered.text, /계획된 구현/)
  const cells = rendered.find("td")
  assert.ok(cells.some((cell) => cell.text === "0.00회"))
  assert.ok(cells.some((cell) => cell.text === "1.00회 4건"))
  assert.ok(cells.some((cell) => cell.text === "–" && cell.find("span").some((e) => e.attributes.get("title") === "관찰 중 5건")))
  assert.ok(cells.some((cell) => cell.text === `${(saved.candidates.find((candidate) => candidate.rank === 1).ratio * 100).toFixed(1)}%`))
  assert.match(rendered.text, /Codex 6\.2 sol medium → Codex 6\.2 sol high.*품질 기준을 통과한 단독 1위/)
  writeFileSync(join(state, "work-assignments.json"), "{}")
  writeFileSync(join(state, "routing-log.jsonl"), "깨진 기록")
  serverTime += 31_000
  assert.equal((await call(port, `/api/candidates?row=${row}`)).body, api.body)

  rmSync(policyFile)
  serverTime += 31_000
  const missing = await call(port, `/api/candidates?row=${row}`)
  assert.equal(missing.status, 200)
  assert.match((await renderPage(page, only(missing.body))).text, /기록 없음.*순위를 매기지 못했어요.*이 종류의 작업이 없었어요/)
})

test("주소를 읽을 수 없는 요청에는 400 을 내고 서버가 계속 답한다", async () => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  assert.equal((await call(port, "//")).status, 400)
  assert.equal((await call(port, "/api/repos")).status, 200)
})

test("포트 80 에서는 브라우저가 포트를 뗀 Host 도 받고 다른 포트에서는 받지 않는다", () => {
  for (const host of ["127.0.0.1", "localhost"]) {
    assert.equal(allowedHost(host, 80), true, host)
    assert.equal(allowedHost(`${host}:80`, 80), true, host)
    assert.equal(allowedHost(host, 7788), false, host)
  }
  assert.equal(allowedHost("evil.example", 80), false)
})

test("토큰 절약 화면은 메인 세션의 기록을 기다리지 않고 답하고, 읽기가 끝난 뒤 다시 물으면 채운 값을 낸다", async () => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  const url = "/api/diagnosis?period=all"
  const first = await call(port, url)
  assert.equal(JSON.parse(first.body).coordinator[0].share.reason, "읽는 중")
  assert.equal(first.reading, true)
  const page = (await call(port, "/")).body
  assert.match((await renderPage(page, first, "?tab=diagnosis")).text, /저장소 1개의 기록을 더 읽고 있어요/)
  const done = await waitForTasks(port, url)
  assert.notEqual(JSON.parse(done.body).coordinator[0].share.reason, "읽는 중")
  assert.doesNotMatch((await renderPage(page, done, "?tab=diagnosis")).text, /읽고 있어요/)
})

test("한도 카드는 계정 id 대신 이름을 보이고, 이름을 모르는 계정은 id 앞자리를 보인다", async () => {
  const now = Date.parse("2026-12-17T00:00:00Z")
  const known = "11111111-2222-3333-4444-555555555555"
  const unknown = "99999999-2222-3333-4444-555555555555"
  const cycle = (account: string, max_used: number) => ({
    provider: "claude",
    account,
    limit: "주간",
    label: "주간",
    max_used,
    first_at: "2026-12-16T00:00:00.000Z",
    last_at: "2026-12-16T01:00:00.000Z",
    resets_at: "2026-12-20T00:00:00.000Z",
  })
  writeFileSync(join(dir, "repo", ".orch", "state", "limit-cycles.json"), JSON.stringify({ a: cycle(known, 40), b: cycle(unknown, 90) }))
  const port = await freePort()
  const server = start(port, failingGh, () => now, undefined, new Map([[accountKey("claude", known), "example"]]))
  await server.ready
  const overview = await call(port, "/api/overview")
  assert.deepEqual(
    JSON.parse(overview.body).limits.map((limit: { account: string; account_name: string | null }) => [limit.account, limit.account_name]),
    [
      [known, "example"],
      [unknown, null],
    ],
  )
  const cards = await waitForTasks(port, "/api/tasks/cards")
  const main = await renderPage((await call(port, "/")).body, (url) => (url.startsWith("/api/overview") ? overview : cards), "?tab=overview")
  assert.match(main.text, /Claude · 99999999….*Claude · example/, "많이 쓴 계정이 먼저 보인다")
  assert.doesNotMatch(main.text, new RegExp(known))
})

test("화면은 60분에 가까운 시간을 시간으로 올려 적고 60분을 남기지 않는다", async () => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  const page = (await call(port, "/")).body
  const body = JSON.stringify({ limits: [], merge_minutes_median: { value: 119.5 }, merge_minutes_previous: { value: 59.6 } })
  const cards = await waitForTasks(port, "/api/tasks/cards")
  const text = (await renderPage(page, (url) => (url.startsWith("/api/overview") ? { status: 200, body } : cards), "?tab=overview")).text
  assert.match(text, /2시간 0분/)
  assert.match(text, /1시간 0분/)
  assert.doesNotMatch(text, /60분/)
})
