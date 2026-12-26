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
function start(port: number, gh: GhExecAsync = failingGh, now = Date.now, repos = [join(dir, "repo")]): { ready: Promise<void>; stop: () => void; done: Promise<InProcessResult> } {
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
  assert.match(page.body, /토큰 절약 진단/)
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
  assert.equal(typeof initial.active[0].minutes.value, "number")
  for (const field of ["tokens", "cost"]) assert.equal(initial.active[0][field].reason, "읽는 중")
  assert.equal(initial.coordinator.tokens.reason, "읽는 중")
  const final = await waitForTasks(port, url)
  const [group] = JSON.parse(final.body)
  assert.equal(final.readAt, first.readAt)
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
  textContent = ""
  addEventListener(name: string, callback: (event?: unknown) => void) {
    this.events.set(name, callback)
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }
  append(child: Element | string) {
    this.children.push(child)
  }
  replaceChildren(...children: Element[]) {
    this.children = children
  }
  querySelectorAll() {
    return []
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

async function renderPage(page: string, response: { status: number; body: string }, search = "?tab=candidates&row=impl-planned", onFetch?: (url: string) => void) {
  const script = page.match(/<script>([\s\S]+)<\/script>/)?.[1]
  assert.ok(script)
  const nodes = new Map(["#main", "#stamp", "#repo", "#period"].map((key) => [key, new Element("div")]))
  await runInNewContext(script.replace(/^init\(\).+$/m, "render()"), {
    location: { search },
    AbortController,
    URLSearchParams,
    clearTimeout,
    Node: Element,
    document: { createElement: (tag: string) => new Element(tag), querySelector: (id: string) => nodes.get(id), querySelectorAll: () => [] },
    fetch: async (url: string) => {
      onFetch?.(url)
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

test("화면은 추천과 작업의 행을 따로 전달하고 더 보기와 접기로 종료 작업을 찾는다", async () => {
  const now = Date.parse("2026-12-17T00:00:00Z")
  const { a, b } = writeTaskCardFixtures(dir, now)
  const port = await freePort()
  const server = start(port, failingGh, () => now, [a, b])
  await server.ready
  const page = await call(port, "/")
  const response = await waitForTasks(port, "/api/tasks/cards?row=design")
  const urls: string[] = []
  const render = async (tab: string, actual: typeof response) => renderPage(page.body, actual, `?tab=${tab}&row=impl-planned&taskRow=design`, (url) => urls.push(url))
  const main = await render("tasks", response)
  const opus = main.find("article").find((article) => article.text.includes("Opus 5.5 medium"))!
  const more = opus.find("button").find((button) => button.className === "task-more")!
  assert.equal(opus.find("li").length, 4)
  more.events.get("click")!()
  assert.equal(opus.find("li").length, 6)
  assert.equal(more.textContent, "접기")
  more.events.get("click")!()
  assert.equal(opus.find("li").length, 4)
  assert.match(main.text, /진행 중인 예제 작업/)
  const recommendation = await call(port, "/api/candidates?row=impl-planned")
  await render("candidates", recommendation)
  assert.deepEqual(
    urls.map((url) => {
      const parsed = new URL(url, "http://127.0.0.1")
      return [parsed.pathname, parsed.searchParams.get("row")]
    }),
    [
      ["/api/tasks/cards", "design"],
      ["/api/candidates", "impl-planned"],
    ],
  )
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
  const rendered = await renderPage(page, api)
  assert.equal(rendered.find("span").filter((e) => e.className === "pill live" && e.text === "추천").length, 2)
  const cells = rendered.find("td").map((item) => item.text)
  assert.ok(cells.includes("0.00 · 관측 5건"))
  assert.ok(cells.some((cell) => cell.includes("미기록 · 관측 0건 · 관찰 중 5건")))
  assert.ok(cells.some((cell) => cell.includes("CI 실패/PR 기준 초과")))
  assert.ok(cells.some((cell) => cell.includes("기록 없음 1건")))
  assert.doesNotMatch(rendered.text, /한도|점수/)

  assert.match(rendered.text, /배정 비율/)
  assert.ok(cells.includes(`${(saved.candidates.find((candidate) => candidate.rank === 1).ratio * 100).toFixed(1)}%`))
  assert.match(rendered.text, /기본 후보 변경 이력.*medium → codex gpt-6\.2-sol high.*품질 기준을 통과한 단독 1위/)
  writeFileSync(join(state, "work-assignments.json"), "{}")
  writeFileSync(join(state, "routing-log.jsonl"), "깨진 기록")
  serverTime += 31_000
  assert.equal((await call(port, `/api/candidates?row=${row}`)).body, api.body)

  rmSync(policyFile)
  serverTime += 31_000
  const missing = await call(port, `/api/candidates?row=${row}`)
  assert.equal(missing.status, 200)
  assert.match((await renderPage(page, missing)).text, /현재 기본 후보.*배정 비율 없음/)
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

test("코디네이터 기록을 시간 안에 다 읽지 못한 진단은 다시 읽으라는 머리를 함께 낸다", async (t) => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  // 부를 때마다 10초가 지나 5초인 읽기 한도를 넘긴다
  let at = Date.now()
  const clock = t.mock.method(Date, "now", () => (at += 10_000))
  const late = await call(port, "/api/diagnosis?period=all")
  assert.equal(JSON.parse(late.body).coordinator[0].share.reason, "읽는 중")
  assert.equal(late.reading, true)
  clock.mock.restore()
  const done = await call(port, "/api/diagnosis?period=all")
  assert.notEqual(JSON.parse(done.body).coordinator[0].share.reason, "읽는 중")
  assert.equal(done.reading, false)
})

test("화면은 60분에 가까운 시간을 시간으로 올려 적고 60분을 남기지 않는다", async () => {
  const port = await freePort()
  const s = start(port)
  await s.ready
  const page = (await call(port, "/")).body
  const body = JSON.stringify({ limits: [], merge_minutes_median: { value: 119.5 }, merge_minutes_previous: { value: 59.6 } })
  const text = (await renderPage(page, { status: 200, body }, "?tab=overview")).text
  assert.match(text, /2시간 0분/)
  assert.match(text, /1시간 0분/)
  assert.doesNotMatch(text, /60분/)
})
