import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { boardWindow } from "../../../../../modules/work-board/selection.ts"
import { registerRun } from "../coordinator/loop.ts"
import { ensureMain } from "../coordinator/open-main.ts"
import { withRun } from "../proc.ts"
import { archiveRequest, panelRequests, requestsDir, retryDelivery, writeRequest } from "../coordinator/requests.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import { runtimeRequests } from "./runtime-request.ts"

function fixture(t: TestContext, main = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const board = join(root, ".orch/board.json")
  writeFileSync(board, '{"items":[]}')
  const access = { owner: root, home: root, board, identity: ["1"], ownerIdentity: ["1"] }
  const env = { runs: main ? ["first"] : [], registered: true, allowed: true, opens: 0, sends: 0, outcome: "ok", messages: [] as unknown[], payload: "" }
  const inspect = () => ({ ok: true as const, repos: env.registered ? [{ root, label: "선택", runs: env.runs, access: env.allowed ? access : null }] : [] })
  const source = async () => inspect()
  const repos = runtimeRepos(source)
  const api = runtimeRequests(
    repos,
    async (input) => {
      assert.ok(input.beforeLaunch?.())
      env.opens++
      assert.equal(input.repo, root)
      if (env.outcome === "open-failed") return { code: 1, lines: ["MAIN-OPEN-FAIL 거절"] }
      if (env.outcome === "unknown") return { code: 1, lines: [] }
      if (env.outcome === "agent" && !input.options.agent) return { code: 2, lines: [] }
      env.runs = ["first"]
      if (env.outcome === "gone") env.registered = false
      if (env.outcome === "deny") env.allowed = false
      if (env.outcome === "owner") access.ownerIdentity = ["2"]
      if (env.outcome === "replace") env.runs = ["second"]
      return { main: { kind: "main", run: "first", terminal: "t", alive: ["first"] }, via: null }
    },
    inspect,
  )
  const w = boardWindow<string>()
  async function select() {
    await w.refresh(repos.list)
    await w.read(
      async () => ({ ok: true, rows: [], version: "v", next: null }),
      async () => ({ ok: true }),
    )
    w.state().edit("원래 작업")
    return w.state().submit()!
  }
  const sandbox = (work: () => Promise<void>) =>
    withRun(
      repoGit(
        fakePs((args) => {
          const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
          if (args.includes("run-list")) return ok({ runs: [{ id: "first", coordinator_handle: "t" }] })
          if (args[1] === "terminal") return ok({ terminals: env.runs.length ? [{ handle: "t", agentIdentity: "codex", connected: true }] : [] })
          if (args[1] === "repo" && args.includes("show")) return ok({})
          if (args[1] === "agent" && args.includes("launch")) {
            env.opens++
            return ok({ outcome: { kind: "terminal", handle: "t" } })
          }
          if (args.includes("check")) {
            assert.equal(args[args.indexOf("--run") + 1], "first")
            return ok({ messages: env.messages })
          }
          assert.ok(args.includes("send"), args.join(" "))
          assert.equal(args[args.indexOf("--to") + 1], "run:first")
          env.sends++
          env.payload = args[args.indexOf("--payload") + 1]
          if (env.outcome === "lost") return { code: 1, stdout: "", stderr: "", timedOut: true }
          if (env.outcome === "reject") return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "offline" } }), stderr: "", timedOut: false }
          return ok({ message: { id: "receipt" } })
        }),
      ),
      work,
    )
  return { root, env, source, inspect, repos, api, w, select, sandbox }
}

test("빈 글과 경로 입력을 막고 동시에 같은 글을 보내도 원래 작업에 한 번 접수한다", async (t) => {
  const { root, env, repos, inspect, api, w, select, sandbox } = fixture(t)
  await sandbox(async () => {
    const input = await select()
    w.state().edit("다음 작업")
    assert.deepEqual(w.state().submit(), input)
    assert.deepEqual(await api.send({ ...input, body: "  " }), { ok: false, kind: "invalid" })
    const extra = { ...input, root }
    assert.deepEqual(await api.send(extra), { ok: false, kind: "invalid" })
    const [a, b] = await Promise.all([api.send(input), runtimeRequests(repos, undefined, inspect).send(input)])
    assert.ok(a.ok, JSON.stringify(a))
    assert.deepEqual(a, b)
    assert.equal(env.sends, 1)
    assert.equal(panelRequests(root).length, 1)
    assert.equal(a.receipt.item, panelRequests(root)[0].board.to)
    assert.deepEqual(await api.send({ ...input, body: "다른 글" }), { ok: false, kind: "conflict" })
    w.settle(input.key, input.id, true)
    assert.equal(w.draft(), "다음 작업")
    w.state().edit(" ")
    assert.equal(w.state().submit(), undefined)
  })
})

test("동의 전이나 거절 뒤에는 열기와 등록을 하지 않는다", async (t) => {
  const { root, api, env, select, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const input = await select()
    assert.deepEqual(await api.send(input), { ok: false, kind: "consent" })
    assert.deepEqual(await api.send({ ...input, body: "교체" }), { ok: false, kind: "conflict" })
    assert.deepEqual(await api.decide(input.id, false), { ok: false, kind: "declined" })
    assert.deepEqual(await api.decide(input.id, true), { ok: false, kind: "missing" })
    assert.equal(env.opens, 0)
    assert.equal(
      requestsDir(root).read((dir) => existsSync(dir)),
      false,
    )
  })
})

test("에이전트를 고른 뒤 동시에 허락하고 선택을 바꿔도 원래 글과 메인만 쓴다", async (t) => {
  const { root, api, w, env, select, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const input = await select()
    env.outcome = "agent"
    await api.send(input)
    assert.deepEqual(await api.decide(input.id, true), { ok: false, kind: "agent" })
    const first = api.decide(input.id, true, "codex")
    const second = api.decide(input.id, true, "codex")
    input.body = "교체"
    w.select("다른 곳")
    const result = await first
    assert.ok(result.ok, JSON.stringify(result))
    assert.deepEqual(result, await second)
    assert.equal(env.opens, 2)
    assert.equal(env.sends, 1)
    const [r] = panelRequests(root)
    assert.equal(r.body, "원래 작업")
    assert.equal(r.to_run, "first")
    assert.deepEqual(r.from, { repo: root, run: null, terminal: null })
  })
})

for (const [outcome, description] of Object.entries({ unknown: "열기 결과 불명", gone: "등록 소멸", deny: "권한 회수", owner: "보드 소유자 변경", replace: "열린 메인 교체" })) {
  test(`열기 도중 ${description}이면 등록하지 않는다`, async (t) => {
    const { root, env, api, select, sandbox } = fixture(t, false)
    await sandbox(async () => {
      const input = await select()
      await api.send(input)
      env.outcome = outcome
      assert.equal((await api.decide(input.id, true)).ok, false)
      assert.equal(env.sends, 0)
      assert.deepEqual(panelRequests(root), [])
    })
  })
}

test("응답을 잃으면 새 메인에 다시 보내지 않고 원래 수신 내역과 보관 이력을 복구한다", async (t) => {
  const { root, env, api, select, source, sandbox } = fixture(t)
  await sandbox(async () => {
    const input = await select()
    env.outcome = "lost"
    const result = await api.send(input)
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(result.receipt.delivery, "checking")
    assert.deepEqual(await api.send(input), result)
    env.messages = [{ to_handle: "run:second", payload: env.payload }]
    assert.equal(retryDelivery(root, 1, "second").unconfirmed, true)
    env.messages.push({ to_handle: "run:first", payload: env.payload })
    const record = retryDelivery(root, 1, "second").record!
    assert.equal(record.delivery_state, "delivered")
    assert.equal(env.sends, 1)
    const repos = runtimeRepos(source)
    const list = await repos.list()
    assert.ok(list.ok)
    const { key, version } = list.repos[0]
    const next = runtimeRequests(repos)
    const live = await next.history({ key, version })
    assert.ok(live.ok && live.data[0].id === input.id)
    writeRequest({ ...record, state: "failed", reason: "작업 중단" })
    archiveRequest(
      root,
      1,
      Infinity,
      () => true,
      () => requestsDir(root).read((dir) => rmSync(join(dir, "R1.json"))),
    )
    assert.equal(
      requestsDir(root).read((dir) => existsSync(join(dir, "R1.json"))),
      false,
    )
    const closed = await next.history({ key, version })
    assert.ok(closed.ok)
    assert.equal(closed.data[0].reason, "작업 중단")
    assert.equal(closed.data[0].item, result.receipt.item)
  })
})

test("명시적으로 거절된 발송은 같은 번호로 원래 메인에 다시 시도한다", async (t) => {
  const { root, env, api, select, sandbox } = fixture(t)
  await sandbox(async () => {
    env.outcome = "reject"
    const result = await api.send(await select())
    assert.ok(result.ok && result.receipt.delivery === "ready", JSON.stringify(result))
    env.outcome = "ok"
    retryDelivery(root, 1, "second")
    assert.equal(env.sends, 1)
    assert.equal(retryDelivery(root, 1, "first").record?.delivery_state, "delivered")
    assert.equal(env.sends, 2)
    assert.equal(panelRequests(root).length, 1)
  })
})

test("번호 잠금을 얻었을 때 대상이 이미 사라졌으면 요청을 만들지 않는다", async (t) => {
  const { root, env, select, repos, sandbox } = fixture(t)
  await sandbox(async () => {
    const input = await select()
    const api = runtimeRequests(repos, undefined, () => ({ ok: true, repos: [] }))
    assert.equal((await api.send(input)).ok, false)
    assert.deepEqual(panelRequests(root), [])
    assert.equal(env.sends, 0)
  })
})

test("상주 루프만 남은 저장소는 열기에 동의하면 연결된 메인이 생길 때까지 기다린다", async (t) => {
  const { root, env, select, repos, inspect, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const now = new Date().toISOString()
    registerRun(root, "first", null, false, "t")
    writeFileSync(join(root, ".orch/state/loop.json"), JSON.stringify({ pid: process.pid, repo: root, run: "first", bound_run: "first", tick_sec: 300, started_at: now, alive_at: now }))
    let elapsed = Date.now()
    const api = runtimeRequests(
      repos,
      (input) =>
        ensureMain(input, {
          now: () => elapsed,
          sleep: (ms) => {
            elapsed += ms
            env.runs = ["first"]
          },
        }),
      inspect,
    )
    const input = await select()
    assert.deepEqual(await api.send(input), { ok: false, kind: "consent" })
    const result = await api.decide(input.id, true, "codex")
    assert.equal(env.opens, 1)
    assert.ok(result.ok, JSON.stringify(result))
    assert.equal(env.sends, 1)
  })
})

test("열기 뒤 응답을 잃으면 옛 버전으로 접수증만 복구하고 새 등록과 다른 본문은 막는다", async (t) => {
  const { env, api, select, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const input = await select()
    await api.send(input)
    const receipt = await api.decide(input.id, true, "codex")
    assert.ok(receipt.ok)
    assert.deepEqual(await api.send(input), receipt)
    assert.deepEqual(await api.send({ ...input, body: "다른 본문" }), { ok: false, kind: "conflict" })
    assert.deepEqual(await api.send({ ...input, id: `panel-${input.key}-${crypto.randomUUID()}` }), { ok: false, kind: "changed" })
    env.allowed = false
    assert.deepEqual(await api.send(input), { ok: false, kind: "denied" })
    assert.equal(env.sends, 1)
  })
})

test("본문에 consumer_fenced가 있어도 시간 초과와 다른 거절 코드는 즉시 재발송하지 않는다", async (t) => {
  const { env, api, select, sandbox } = fixture(t)
  await sandbox(async () => {
    const input = await select()
    input.body = "consumer_fenced 오류를 확인해 주세요"
    env.outcome = "lost"
    const lost = await api.send(input)
    assert.ok(lost.ok && lost.receipt.delivery === "checking")
    assert.equal(env.sends, 1)
    env.outcome = "reject"
    await api.send({ ...input, id: `panel-${input.key}-${crypto.randomUUID()}` })
    assert.equal(env.sends, 2)
  })
})

test("창 명령을 새로 불러도 같은 저장소와 메인에서만 접수하고 응답 유실 뒤 같은 번호를 찾는다", async (t) => {
  const { paneCommand } = await import("../../../../../extensions/work-board/bin/runtime.ts")
  const { root, env, inspect, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const first = await paneCommand(root, { verb: "read", run: "" }, inspect)
    assert.ok(first.ok && "choice" in first, JSON.stringify(first))
    const { key, version } = first.choice
    const input = { key, version, id: "panel-" + key + "-" + first.numbers[0], body: "작업" }
    assert.deepEqual(await paneCommand(root, { verb: "send", input }, inspect), { ok: false, kind: "consent" })
    env.runs = ["first"]
    assert.deepEqual(await paneCommand(root, { verb: "open", input }, inspect), { ok: false, kind: "changed" })
    assert.equal(env.sends, 0)
    const current = await runtimeRepos(async () => inspect(), root).list()
    assert.ok(current.ok)
    input.version = current.repos[0].version
    const result = await paneCommand(root, { verb: "send", input }, inspect)
    assert.ok(result.ok, JSON.stringify(result))
    assert.deepEqual(await paneCommand(root, { verb: "send", input }, inspect), result)
    assert.equal(env.sends, 1)
    env.runs = []
    const after = await paneCommand(root, { verb: "read", run: "" }, inspect)
    assert.ok(after.ok && "history" in after)
    assert.equal(after.history[0].id, input.id)
  })
})

test("메인 열기가 거절되면 등록 전 실패를 알리고 다시 동의한 요청만 접수한다", async (t) => {
  const { root, env, api, select, sandbox } = fixture(t, false)
  await sandbox(async () => {
    const input = await select()
    env.outcome = "open-failed"
    await api.send(input)
    assert.deepEqual(await api.decide(input.id, true), { ok: false, kind: "openFailed" })
    assert.deepEqual(panelRequests(root), [])
    assert.equal(env.sends, 0)
    env.outcome = "ok"
    assert.deepEqual(await api.send(input), { ok: false, kind: "consent" })
    assert.ok((await api.decide(input.id, true)).ok)
    assert.equal(env.sends, 1)
  })
})
