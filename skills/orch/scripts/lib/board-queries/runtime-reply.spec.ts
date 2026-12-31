import { boardWindow } from "../../../../../modules/work-board/selection.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TestContext } from "node:test"
import { test } from "../../../tests/helpers/repo-path-test.ts"
import { fakePs } from "../../../tests/helpers/fake-ps.ts"
import { repoGit } from "../../../tests/helpers/repo-git.ts"
import { withRun } from "../proc.ts"
import { runtimeRepos } from "./runtime-repos.ts"
import { runtimeReplies } from "./runtime-reply.ts"

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reply-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, ".orch/state"), { recursive: true })
  const access = { identity: ["1"], ownerIdentity: ["1"], board: join(root, ".orch/board.json"), owner: root, home: root }
  const q = { id: "q", type: "question", run_id: "original", to_handle: "run:original", from_handle: "dispatch:d", thread_id: "q", body: "결정: 어느 쪽인가요?", payload: {} }
  const env = { worktree: root, runs: ["other", "original"], handle: "sender", live: true, closed: false, allowed: true, outcome: "ok", mail: [] as unknown[], sends: [] as string[][] }
  const inspect = () => ({ ok: true as const, repos: [{ root, label: "예제", access: env.allowed ? access : null, runs: env.runs }] })
  async function restart() {
    const repos = runtimeRepos(async () => inspect())
    const api = runtimeReplies(repos, inspect)
    const result = await repos.list()
    assert.ok(result.ok)
    const { key, version } = result.repos[0]
    return { api, repos, ref: { key, version } }
  }
  const sandbox = (work: () => Promise<void>) =>
    withRun(
      repoGit(
        fakePs((args) => {
          const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false })
          if (args.includes("run-list")) return ok({ runs: [{ id: "original", coordinator_handle: env.handle }] })
          if (args[1] === "terminal") return ok({ terminals: [{ handle: env.handle, connected: env.live, agentIdentity: "codex" }] })
          if (args.includes("worker-list")) return ok({ workers: [{ dispatchId: "d", dispatchStatus: "running", resource: { worktreeId: "id::" + env.worktree } }] })
          if (args.includes("check")) return ok({ messages: args.includes("status") ? env.mail : [q] })
          if (args.includes("inbox")) return ok({ messages: env.closed ? [{ ...q, id: "answered", type: "status", from_handle: "run:original", to_handle: "dispatch:d" }] : [] })
          if (args.includes("send")) {
            env.sends.push(args)
            if (env.outcome === "lost") return { code: 1, stdout: "", stderr: "", timedOut: true }
            if (env.outcome === "reject") return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: "x", message: "offline" } }), stderr: "", timedOut: false }
            return ok({ message: { id: "receipt" } })
          }
          throw new Error(args.join(" "))
        }),
      ),
      work,
    )
  async function setup() {
    const { api, ref } = await restart()
    const questions = await api.list(ref)
    assert.ok(questions.ok)
    const input = { ...ref, card: questions.data[0].card, id: crypto.randomUUID(), attempt: crypto.randomUUID(), body: "왼쪽" }
    return { api, input, ref }
  }
  return { env, q, restart, sandbox, setup }
}

test("두 창이 동시에 답해도 질문 번호와 원래 반장에게만 일반 답을 한 번 보낸다", async (t) => {
  const { env, setup, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    const other = await setup()
    assert.deepEqual(await api.send({ ...input, body: "  " }), { ok: false, kind: "invalid" })
    assert.deepEqual(await api.send({ ...input, body: "왼\0쪽" }), { ok: false, kind: "invalid" })
    const [first, second] = await Promise.all([api.send(input), other.api.send({ ...other.input, body: "오른쪽" })])
    assert.ok(first.ok, JSON.stringify(first))
    assert.deepEqual(second, { ok: false, kind: "conflict" })
    assert.deepEqual(await api.send(input), first)
    assert.equal(env.sends.length, 1)
    const args = env.sends[0]
    assert.equal(args[args.indexOf("--to") + 1], "run:original")
    assert.equal(args[args.indexOf("--body") + 1], "왼쪽")
    assert.equal(args[args.indexOf("--type") + 1], "status")
    const payload = JSON.parse(args[args.indexOf("--payload") + 1])
    assert.equal(payload.question, "q")
    assert.equal(payload.source, "board-reply")
  })
})

test("답한 질문, 내부 대화, 승인, 문구 교체, 반장 교체와 종료, 권한 상실은 발송하지 않는다", async (t) => {
  const { env, q, setup, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    const blocked = async () => assert.equal((await api.send(input)).ok, false)
    env.closed = true
    await blocked()
    env.closed = false
    q.body = "내부 대화"
    await blocked()
    q.body = "결정: 다른 질문"
    await blocked()
    q.body = "결정: 어느 쪽인가요?"
    q.payload = { source: "board-approval" }
    await blocked()
    q.payload = {}
    env.handle = "another"
    await blocked()
    env.handle = "sender"
    env.live = false
    await blocked()
    env.live = true
    env.allowed = false
    await blocked()
    env.allowed = true
    env.runs = ["other"]
    await blocked()
    assert.equal(env.sends.length, 0)
  })
})

test("응답 유실 뒤 재시작해도 원래 실행과 질문, 발송 번호가 맞아야 수신을 인정한다", async (t) => {
  const { env, setup, sandbox, restart } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    env.outcome = "lost"
    const sent = await api.send(input)
    assert.ok(sent.ok)
    assert.equal(sent.receipt.state, "checking")
    assert.deepEqual(await api.send(input), sent)
    env.runs = ["other"]
    const next = await restart()
    async function state() {
      const result = await next.api.history(next.ref)
      assert.ok(result.ok)
      return result.data[0].state
    }
    const args = env.sends[0]
    const payload = JSON.parse(args[args.indexOf("--payload") + 1])
    env.mail = [
      { to_handle: "run:other", payload },
      { to_handle: "run:original", payload: { ...payload, question: "other" } },
      { to_handle: "run:original", payload: { ...payload, delivery_id: "bad" } },
    ]
    assert.equal(await state(), "checking")
    env.mail.push({ to_handle: "run:original", payload })
    assert.equal(await state(), "delivered")
    env.mail = []
    assert.equal(await state(), "delivered")
    assert.equal(env.sends.length, 1)
  })
})

test("확정 거절 뒤에만 같은 번호로 다시 보내고 실패 이유를 남긴다", async (t) => {
  const { env, setup, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    env.outcome = "reject"
    const result = await api.send(input)
    assert.ok(result.ok)
    assert.equal(result.receipt.state, "failed")
    assert.ok(result.receipt.reason)
    env.outcome = "ok"
    const second = await api.send({ ...input, attempt: crypto.randomUUID(), body: "수정한 답변" })
    assert.ok(second.ok)
    assert.equal(second.receipt.id, input.id)
    assert.equal(second.receipt.state, "delivered")
    assert.equal(env.sends.length, 2)
    assert.ok(env.sends[1].includes("수정한 답변"))
  })
})

test("같은 실행에 등록된 다른 저장소의 질문을 숨기고 이미 열린 버튼으로도 답하지 않는다", async (t) => {
  const { env, setup, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input, ref } = await setup()
    const other = join(env.worktree, "other")
    mkdirSync(join(other, ".git"), { recursive: true })
    env.worktree = other
    assert.deepEqual(await api.list(ref), { ok: true, data: [] })
    assert.equal((await api.send(input)).ok, false)
    assert.equal(env.sends.length, 0)
  })
})

test("확정 실패 후 같은 실행의 반장이 교체되면 새로 확인한 질문에만 원래 번호로 다시 보낸다", async (t) => {
  const { env, setup, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    env.outcome = "reject"
    const first = await api.send(input)
    assert.ok(first.ok && first.receipt.state === "failed")
    env.handle = "replacement"
    env.outcome = "ok"
    assert.equal((await api.send(input)).ok, false)
    const next = await setup()
    assert.notEqual(next.input.card.version, input.card.version)
    const retried = await next.api.send({ ...next.input, id: input.id })
    assert.ok(retried.ok && retried.receipt.state === "delivered")
    assert.equal(retried.receipt.id, input.id)
    assert.equal(env.sends.length, 2)
  })
})

test("반장 교체 후 두 창이 실패 번호로 서로 다른 글을 다시 보내면 전달된 글만 지운다", async (t) => {
  const { env, setup, restart, sandbox } = fixture(t)
  await sandbox(async () => {
    const { api, input } = await setup()
    env.outcome = "reject"
    const result = await api.send(input)
    assert.ok(result.ok && result.receipt.state === "failed")
    env.handle = "replacement"
    env.outcome = "ok"
    const next = await restart()
    const listed = await next.api.list(next.ref)
    assert.ok(listed.ok)
    const { card } = listed.data[0]
    async function prepare(body: string) {
      const w = boardWindow<string>()
      await w.refresh(next.repos.list)
      const read = () =>
        w.read(
          async () => ({ ok: true, rows: [], next: null, version: "new" }),
          async (ref) => {
            const history = await next.api.history(ref)
            return history.ok ? { ok: true, replies: history.data } : history
          },
        )
      await read()
      w.state().edit(body, card)
      const retry = w.state().reply(card)!
      assert.equal(retry.id, input.id)
      return { w, read, retry }
    }
    const a = await prepare("가")
    const b = await prepare("나")
    const results = await Promise.all([next.api.send(a.retry), next.api.send(b.retry)])
    assert.equal(results.filter((r) => r.ok).length, 1)
    assert.equal(env.sends.length, 2)
    await Promise.all([a.read(), b.read()])
    assert.equal(a.w.draft(card), results[0].ok ? undefined : "가")
    assert.equal(b.w.draft(card), results[1].ok ? undefined : "나")
  })
})
