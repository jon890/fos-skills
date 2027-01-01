import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import { panelActions } from "./runtime-actions.ts"
import { questions } from "./runtime-reply.ts"
import { refreshStore } from "../board/refresh-state.ts"
import { executeAction, panelRunner, roundView } from "./runtime-thread.ts"
import { withRun } from "../proc.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { requestHistory } from "./runtime-request.ts"

async function fixture(root: string) {
  const access = { owner: root, home: root, board: join(root, ".orch/board.json"), identity: ["1"], ownerIdentity: ["1"] }
  const row = { root, label: "선택", runs: ["main"], access }
  const inspect = () => ({ ok: true as const, repos: [row] })
  const repos = runtimeRepos(async () => inspect())
  const choices = await repos.list()
  assert.ok(choices.ok)
  const { key, version } = choices.repos[0]
  const ref = { key, version }
  const found = await repos.resolve(ref)
  assert.ok(found.ok)
  const input = { ...ref, id: "panel-" + key + "-" + crypto.randomUUID(), body: "원래 작업" }
  return { ref, repos, input, row, target: found.target, inspect }
}

test("같은 패널의 원래 입력에만 열기를 허용하고 연속 클릭과 응답 유실 뒤 상태 조회는 실행을 늘리지 않는다", async () => {
  const { repos, input, row } = await fixture("/repo")
  const calls: string[] = []
  let done = Promise.withResolvers<void>()
  const act = panelActions(
    repos,
    async (_, action) => {
      calls.push(action.verb)
      return action.verb === "send" ? "consent" : "saved"
    },
    () => done.resolve(),
  )
  const send = { verb: "send" as const, input }
  const open = { verb: "open" as const, input }
  assert.equal(act("a", open), "missing")
  assert.equal(act("a", { ...send, input: { ...input, body: "  " } }), "invalid")
  assert.equal(act("a", { ...send, input: { ...input, body: "가".repeat(23000) } }), "invalid")
  assert.equal(act("a", send), "running")
  assert.equal(act("a", send), "running")
  await done.promise
  assert.equal(act("a", { verb: "status", id: input.id }), "consent")
  assert.equal(act("b", open), "missing")
  assert.equal(act("a", { ...open, input: { ...input, body: "변경" } }), "conflict")
  done = Promise.withResolvers<void>()
  assert.equal(act("a", open), "running")
  assert.equal(act("a", open), "running")
  await done.promise
  assert.equal(act("a", open), "saved")
  row.runs = []
  done = Promise.withResolvers<void>()
  const changed = { ...input, id: "panel-" + input.key + "-" + crypto.randomUUID() }
  assert.equal(act("a", { verb: "send", input: changed }), "running")
  await done.promise
  assert.equal(act("a", { verb: "status", id: changed.id }), "changed")
  assert.deepEqual(calls, ["send", "open"])
})

test("두 패널이 같은 저장소에서 동기화를 눌러도 한 실행을 기다리고 종료 뒤 다시 시도한다", async () => {
  const { repos, ref } = await fixture("/repo")
  let calls = 0
  const finished = Promise.withResolvers<void>()
  const notices: string[] = []
  const act = panelActions(
    repos,
    async () => {
      calls++
      await finished.promise
      return "saved"
    },
    (panel) => notices.push(panel),
  )
  const sync = () => ({ verb: "sync" as const, input: { ...ref, id: crypto.randomUUID() } })
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  act("a", sync())
  act("b", sync())
  await tick()
  assert.equal(calls, 1)
  finished.resolve()
  await tick()
  assert.deepEqual(notices.sort(), ["a", "b"])
  act("a", sync())
  await tick()
  assert.equal(calls, 2)
})

test("작업 스레드에서 선택을 다시 대조하고 확정 실패한 원래 요청 번호만 재시도한다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-action-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  writeFileSync(join(root, ".orch/board.json"), '{"items":[]}')
  const { input, target, row, inspect, ref } = await fixture(root)
  let sends = 0
  await withRun(
    repoGit(
      fakePs((args) => {
        assert.ok(args.includes("send"), args.join(" "))
        assert.ok(args.includes("run:main"))
        sends++
        return {
          code: sends === 1 ? 1 : 0,
          stdout: JSON.stringify(sends === 1 ? { ok: false, error: { code: "x", message: "offline" } } : { ok: true, result: { message: { id: "receipt" } } }),
          stderr: "",
          timedOut: false,
        }
      }),
    ),
    async () => {
      const send = { verb: "send" as const, input }
      row.runs = ["other"]
      assert.equal(await executeAction(target, send, inspect), "changed")
      row.runs = ["main"]
      assert.equal(await executeAction(target, send, inspect), "saved")
      assert.equal(await executeAction(target, send, inspect), "saved")
      assert.equal(sends, 1)
      assert.equal(requestHistory(root)[0].delivery, "ready")
      const retry = { verb: "retry" as const, input: { ...ref, id: crypto.randomUUID(), delivery: input.id } }
      assert.equal(await executeAction(target, retry, inspect), "saved")
      assert.equal(sends, 2)
      assert.deepEqual(
        requestHistory(root).map((r) => [r.id, r.delivery]),
        [[input.id, "delivered"]],
      )
    },
  )
})

test("호출 터미널이 없는 패널은 실행 수신함에서 질문을 다시 읽고 그 반장에게만 답한다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-answer-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const { target, ref, inspect } = await fixture(root)
  const question = { id: "q", type: "question", run_id: "main", to_handle: "run:main", from_handle: "dispatch:d", thread_id: "q", body: "결정: 진행할까요?", payload: {} }
  let sends = 0
  const runner = repoGit(
    fakePs((args) => {
      const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
      if (args.includes("run-list")) return ok({ runs: [{ id: "main", coordinator_handle: "sender" }] })
      if (args[1] === "terminal") return ok({ terminals: [{ handle: "sender", connected: true, agentIdentity: "codex" }] })
      if (args.includes("worker-list")) return ok({ workers: [{ dispatchId: "d", dispatchStatus: "running", resource: { worktreeId: "id::" + root } }] })
      if (args.includes("inbox")) return ok({ messages: args.includes("run:main") ? [question] : [] })
      assert.ok(args.includes("send"), args.join(" "))
      assert.equal(args[args.indexOf("--to") + 1], "run:main")
      assert.equal(args[args.indexOf("--from") + 1], "run:main")
      sends++
      return ok({ message: { id: "receipt" } })
    }),
  )
  await withRun(panelRunner(runner, true), async () => {
    const [{ card }] = questions(root, "main")
    const input = { ...ref, card, id: crypto.randomUUID(), attempt: crypto.randomUUID(), body: "진행" }
    const reply = { verb: "reply" as const, input }
    assert.equal(await executeAction(target, reply, inspect), "saved")
    assert.equal(await executeAction(target, reply, inspect), "saved")
    assert.equal(sends, 1)
  })
})

test("예약 실행이 적은 회차에서 진행 단계와 실패한 대상의 마지막 확인 시각을 한국 시간으로 읽는다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-round-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { target } = await fixture(root)
  mkdirSync(join(root, ".orch"))
  writeFileSync(target.board, '{"items":[]}')
  const store = refreshStore(target.board, root, root)
  store.init()
  const round = { id: "round", start: Date.now(), deadline: Date.now() + 30000, phase: "tasks", missed: [] }
  const file = join(store.dir, "round.json")
  writeFileSync(file, JSON.stringify(round))
  const read = () => roundView(target, target.board, root)
  assert.equal(read()?.running, true)
  assert.equal(read()?.line.title, "업무 확인 중")
  writeFileSync(
    file,
    JSON.stringify({ ...round, phase: "finished", error: "확인 실패", missed: [{ key: "example/app#1", status: "failed", at: Date.parse("2026-12-30T16:40:00Z"), reason: "권한 없음" }] }),
  )
  const failed = read()
  assert.equal(failed?.failed, true)
  assert.match(failed?.line.detail ?? "", /이슈 #1 · 마지막 확인 .*31.*1:40/)
  const reason = "GitHub 응답을 확인하지 못했다"
  const missed = Array.from({ length: 18 }, (_, i) => ({ key: "git.example/org/repo#" + (i + 1) + "/pull", status: "failed", at: round.start, reason: "PR 조회 실패: " + reason }))
  writeFileSync(file, JSON.stringify({ ...round, phase: "finished", error: reason, missed }))
  assert.equal(read()?.line.title, "GitHub PR 조회 18건 실패 · 응답 미확인")
  assert.equal(read()?.line.detail?.split("\n").length, 18)
  writeFileSync(file, JSON.stringify({ ...round, deadline: Date.now() - 1 }))
  assert.equal(read()?.failed, true)
})

test("두 창이 같은 질문에 같은 답을 보내면 앞선 확정 실패를 돌려주고 원래 번호로만 재시도한다", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "panel-answer-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const { target, ref, inspect } = await fixture(root)
  const question = { id: "q", type: "question", run_id: "main", to_handle: "run:main", from_handle: "dispatch:d", thread_id: "q", body: "결정: 진행할까요?", payload: {} }
  let sends = 0
  const runner = repoGit(
    fakePs((args) => {
      const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
      if (args.includes("run-list")) return ok({ runs: [{ id: "main", coordinator_handle: "sender" }] })
      if (args[1] === "terminal") return ok({ terminals: [{ handle: "sender", connected: true, agentIdentity: "codex" }] })
      if (args.includes("worker-list")) return ok({ workers: [{ dispatchId: "d", dispatchStatus: "running", resource: { worktreeId: "id::" + root } }] })
      if (args.includes("inbox")) return ok({ messages: args.includes("run:main") ? [question] : [] })
      assert.ok(args.includes("send"), args.join(" "))
      assert.equal(args[args.indexOf("--to") + 1], "run:main")
      assert.equal(args[args.indexOf("--from") + 1], "run:main")
      sends++
      if (sends === 1) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "offline" } }), stderr: "", timedOut: false }
      return ok({ message: { id: "receipt" } })
    }),
  )
  await withRun(panelRunner(runner, true), async () => {
    const [{ card }] = questions(root, "main")
    const input = { ...ref, card, id: crypto.randomUUID(), attempt: crypto.randomUUID(), body: "진행" }
    const reply = { verb: "reply" as const, input }
    assert.equal(await executeAction(target, reply, inspect), "failed")
    const other = { ...input, id: crypto.randomUUID(), attempt: crypto.randomUUID() }
    assert.equal(await executeAction(target, { verb: "reply", input: other }, inspect), "failed")
    assert.equal(sends, 1)
    assert.equal(await executeAction(target, { verb: "reply", input: { ...other, id: input.id, attempt: crypto.randomUUID() } }, inspect), "saved")
    assert.equal(sends, 2)
  })
})
