// 꺼진 묶음 알림, 보내지 못한 빠진 이유, 끝난 묶음 기록 정리(batch-notices.ts 머리 주석)를 상주 루프의 틱으로 본다(묶음 머지 스펙 REQ2, REQ7).
// 부모 루프와 틱을 테스트 프로세스에서 돌린다(tests/helpers/loop-tick.ts). Orca, GitHub, git, ps 는 모두 가짜다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test, type TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { batchMember, batchPull, batchRecord, putBatch } from "../../../tests/fixtures/batch-record.ts"
import { memoryCalls, prsState, writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { memoryLoopRepo, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { parseBatch, type Batch, type BatchRemoval } from "../../core/batches.schema.ts"
import { noticeNext } from "../../lib/help/notices.ts"
import { removedText } from "../../lib/queue/batch-state.ts"
import type { QueueTurn } from "../../lib/queue/queue-turn.schema.ts"

const LSTART = "Mon Dec 14 00:00:00 2026"
const DEAD = { pid: 99_999_999, identity: `${LSTART} node merge_queue.ts` }
const head = (pr: number) => String(pr).padStart(40, "a")
const removed = (reason: string, over: Partial<BatchRemoval> = {}): BatchRemoval => ({ reason, at: "2026-12-01T00:10:00.000Z", notifiedAt: null, cause: "other", after: [], ...over })

type Sent = { to: string; subject: string; body: string }

function world(t: TestContext) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "batch-notices-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const git = new MemoryGit()
  const repo = join(tmp, "repo")
  memoryLoopRepo(git, repo)
  const orch = join(repo, ".orch")
  mkdirSync(orch, { recursive: true })
  writeFileSync(join(orch, "config.json"), JSON.stringify({ queue: { required: ["test"] } }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    ORCA: join(tmp, "orca"),
    GH: join(tmp, "no-gh"),
    GITHUB_MEMORY: join(tmp, "github.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    ORCH_GH_CACHE: "0",
    PS: join(tmp, "ps"),
    CLEANUP_SWEEP: join(tmp, "noop.ts"),
    BOARD_SYNC: join(tmp, "noop.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
    GIT_CEILING_DIRECTORIES: tmp,
  }
  for (const key of ["ORCH_DIR", "ORCH_LOOP_ALIVE_SEC", "ORCA_TERMINAL_HANDLE", "NODE_OPTIONS", "GH_HOST"]) delete env[key]
  const sent: Sent[] = []
  const file = (name: string) => join(orch, "state", name)
  const w = {
    repo,
    orch,
    sent,
    // 보내기가 실패하게 한다
    offline: false,
    ps: "",
    // 알림을 보내기 직전에 기록을 바꾼다. 그 사이 다른 큐가 이어받은 경우를 본다
    onSend: null as null | (() => void),
    file,
    calls: () => memoryCalls(String(env.GITHUB_MEMORY_CALLS)).map((call) => call.method),
    record(id = "b1"): Batch | null {
      const path = file(`batches/${id}.json`)
      if (!existsSync(path)) return null
      const read = parseBatch(readFileSync(path, "utf8"), id)
      if (!read.ok) throw new Error(read.error)
      return read.batch
    },
    // 열린 내 PR. 값은 HEAD 다
    open(prs: Record<number, string>): void {
      const rows = Object.entries(prs).map(([n, oid]) => ({
        number: Number(n),
        title: `PR ${n}`,
        body: "",
        headRefName: `feat/${n}`,
        headRefOid: oid,
        isCrossRepository: false,
        isDraft: true,
        author: { login: "me" },
        url: `https://github.com/o/r/pull/${n}`,
        baseRefName: "main",
        statusCheckRollup: [],
      }))
      writeMemorySpec(String(env.GITHUB_MEMORY), { state: { user: "me", prs: prsState(rows) }, lists: [{ query: {}, rows }] })
    },
    // 묶음에 관한 알림만 준다
    async tick(run = "run_main"): Promise<{ sent: Sent[]; output: string }> {
      const from = sent.length
      const orca = (argv: string[]) => {
        const at = (name: string) => (argv.includes(name) ? String(argv[argv.indexOf(name) + 1]) : "")
        const reply = (value: unknown, code = 0) => ({ code, stdout: `${JSON.stringify(value)}\n`, stderr: "", timedOut: false })
        if (argv[1] === "send") {
          w.onSend?.()
          if (w.offline) return reply({ ok: false, error: { code: "offline", message: "offline" } }, 1)
          sent.push({ to: argv.join(" "), subject: at("--subject"), body: at("--body") })
          return reply({ ok: true, result: { message: { id: "notice" } } })
        }
        if (argv[1] === "worker-list") return reply({ ok: true, result: { workers: [], page: {} } })
        if (argv[1] === "check" || argv[1] === "inbox") return reply({ ok: true, result: { messages: [] } })
        return reply({ ok: true, result: {} })
      }
      const r = await tickCall(git, ["--repo", repo, "--run", run, "--foreground", "--once"], { env, cwd: tmp, orca, ps: () => w.ps })
      assert.equal(r.code, 0, r.stdout + r.stderr)
      return { sent: sent.slice(from).filter((one) => /BATCH-LOST|QUEUE-DROPPED|batch-notices/.test(one.to)), output: r.stdout + r.stderr }
    },
  }
  w.open({})
  return w
}

const pair = () => [batchMember(1, head(1)), batchMember(2, head(2))]

test("처리하던 큐가 꺼진 묶음은 이어 가는 명령을 한 번만 알리고 스스로 이어 가지 않는다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2) })
  const checking = batchRecord(pair(), { run: "run_main", owner: DEAD, phase: "checking", pending: [], current: batchPull([1, 2]) })
  putBatch(w.orch, checking)
  const first = await w.tick()
  assert.equal(first.sent.length, 1, first.output)
  assert.match(first.sent[0].to, /run_main/)
  assert.match(first.sent[0].body, /b1 묶음을 처리하던 머지 큐가 꺼졌다\. 남은 PR 은 #1, #2 다/)
  assert.match(first.sent[0].body, /다음: `orch queue merge --batch-resume b1`/)
  const told = w.record()
  assert.notEqual(told?.resumeNotifiedAt, null)
  assert.deepEqual({ ...told, resumeNotifiedAt: null }, checking, "알린 시각 말고 다른 칸을 바꿨다")
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.tick()).sent, [])

  // 이어받은 큐가 또 꺼졌다
  putBatch(w.orch, checking)
  assert.equal((await w.tick()).sent.length, 1)
})

const STAGES: { name: string; over: Partial<Batch>; text: RegExp }[] = [
  { name: "기다리는", over: { phase: "waiting", owner: DEAD }, text: /남은 PR 은 #1, #2 다/ },
  { name: "주인 없이 검사 순서가 남은", over: { phase: "waiting", owner: null }, text: /남은 PR 은 #1, #2 다/ },
  { name: "머지를 요청한", over: { phase: "merging", owner: DEAD, pending: [[2]], current: batchPull([1]) }, text: /남은 PR 은 #1, #2 다/ },
]
for (const { name, over, text } of STAGES) {
  test(`${name} 단계에서 꺼진 묶음도 한 번 알린다`, async (t) => {
    const w = world(t)
    w.open({ 1: head(1), 2: head(2) })
    putBatch(w.orch, batchRecord(pair(), over))
    const { sent } = await w.tick()
    assert.equal(sent.length, 1)
    assert.match(sent[0].body, text)
    assert.deepEqual((await w.tick()).sent, [])
  })
}

test("처리하는 큐가 살아 있으면 알리지도 고치지도 않는다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2) })
  // 가짜 ps 가 이 pid 의 시작 시각과 명령줄로 답한다
  w.ps = `${LSTART} node merge_queue.ts\n`
  const live = batchRecord([batchMember(1, head(1), { removed: removed("새 커밋이 올라왔다") }), batchMember(2, head(2))], { owner: { pid: process.ppid, identity: w.ps.trim() }, pending: [[2]] })
  putBatch(w.orch, live)
  const { sent, output } = await w.tick()
  assert.deepEqual(sent, [], output)
  assert.deepEqual(w.record(), live)
})

test("큐가 꺼져 보내지 못한 이유는 PR 마다 한 번만 맡긴 Run 에 보낸다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2), 3: head(3) })
  const members = [
    batchMember(1, head(1), { removed: removed("수정 요청을 받았다") }),
    batchMember(2, head(2), { removed: removed("묶음이 통과하지 못했다", { cause: "ci" }) }),
    batchMember(3, head(3), { removed: removed("이미 알린 이유", { notifiedAt: "2026-12-01T00:11:00.000Z" }) }),
  ]
  putBatch(w.orch, batchRecord(members, { run: "run_main", owner: DEAD, pending: [] }))
  const { sent } = await w.tick()
  assert.equal(sent.length, 2, JSON.stringify(sent))
  assert.match(sent[0].body, /#1 묶음 b1 에서 뺐다: 수정 요청을 받았다/)
  assert.match(sent[0].body, /다음: 이유를 해결하고 `orch queue merge 1` 로 다시 넣는다/)
  assert.match(sent[1].body, /#2 묶음 b1 에서 뺐다: 묶음이 통과하지 못했다/)
  assert.equal(
    w.record()?.members.every((one) => one.removed?.notifiedAt),
    true,
  )
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.tick()).sent, [])
})

test("큐가 차례 기록에 이유를 쓴 뒤 꺼졌으면 큐 기록 단계와 합쳐 한 번만 보낸다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1) })
  const why = removed("수정 요청을 받았다")
  putBatch(w.orch, batchRecord([batchMember(1, head(1), { removed: why })], { owner: DEAD, pending: [] }))
  const turn: QueueTurn = { pid: DEAD.pid, prs: [], pr: null, phase: "묶음", since: why.at, held: [{ pr: 1, reason: removedText("b1", why) }] }
  mkdirSync(w.file("queue-turn"), { recursive: true })
  writeFileSync(w.file(`queue-turn/${DEAD.pid}.json`), JSON.stringify(turn))
  const { sent, output } = await w.tick()
  assert.match(output, new RegExp(`QUEUE-DROPPED #1 pid ${DEAD.pid}: `), "큐 기록 단계가 차례 기록을 읽지 못했다")
  assert.equal(sent.length, 1, output)
  assert.notEqual(w.record()?.members[0].removed?.notifiedAt, null)
  assert.deepEqual((await w.tick()).sent, [])
})

test("보내지 못한 알림은 적지 않고 다음 틱에 다시 보낸다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2) })
  const batch = batchRecord([batchMember(1, head(1), { removed: removed("수정 요청을 받았다") }), batchMember(2, head(2))], { owner: DEAD, pending: [[2]] })
  putBatch(w.orch, batch)
  w.offline = true
  assert.match((await w.tick()).output, /WATCH-ERROR batch-notices: 묶음 b1: /)
  assert.deepEqual(w.record(), batch)
  w.offline = false
  const { sent } = await w.tick()
  assert.deepEqual(
    sent.map((one) => /QUEUE-DROPPED|BATCH-LOST/.exec(one.to)?.[0]),
    ["QUEUE-DROPPED", "BATCH-LOST"],
  )
  assert.deepEqual((await w.tick()).sent, [])
})

test("신호로 끝난 큐가 남긴 보류는 PR 마다 다시 걸지 말고 묶음을 이어 가라고 안내한다", () => {
  for (const reason of ["머지 큐가 신호를 받아 끝났다. 묶음 b1 의 기록을 남긴다", "앞 묶음의 뒤처리를 마치지 못해 검사하지 않았다(묶음 b1)"]) {
    assert.equal(noticeNext("QUEUE-DROPPED", `#1 ${reason}`), "`orch queue merge --batch-resume b1` 로 이어 간다")
  }
})

const told = { notifiedAt: "2026-12-01T00:11:00.000Z" }

const done = (over: Partial<Batch> = {}) =>
  batchRecord([batchMember(1, head(1), { removed: removed("이유", told) }), batchMember(2, head(2), { removed: removed("이유", told) })], { pending: [], ...over })

const KEEP: { name: string; open: Record<number, string>; batch: () => Batch; kept: boolean }[] = [
  { name: "빠진 PR 이 닫히거나 HEAD 가 바뀌었으면 지운다", open: { 2: head(3) }, batch: done, kept: false },
  { name: "빠진 PR 하나라도 같은 HEAD 로 열려 있으면 남긴다", open: { 2: head(2) }, batch: done, kept: true },
  { name: "치우지 못한 옛 묶음 PR 이 있으면 남긴다", open: {}, batch: () => done({ past: [batchPull([1, 2])] }), kept: true },
  { name: "묶음을 만든 지 얼마 안 됐으면 목록이 낡았을 수 있어 남긴다", open: {}, batch: () => done({ createdAt: new Date().toISOString() }), kept: true },
  { name: "이어 갈 일이 남았으면 남긴다", open: {}, batch: () => batchRecord(pair(), { resumeNotifiedAt: told.notifiedAt }), kept: true },
]
for (const { name, open, batch, kept } of KEEP) {
  test(`묶음 기록 정리: ${name}`, async (t) => {
    const w = world(t)
    w.open(open)
    putBatch(w.orch, batch())
    const { sent } = await w.tick()
    assert.equal(w.record() !== null, kept)
    assert.deepEqual(sent, [])
  })
}

test("묶음 기록이 없는 저장소에서는 알림도 GitHub 조회도 늘지 않고, 기록이 있어도 조회는 늘지 않는다", async (t) => {
  const plain = world(t)
  plain.open({ 1: head(1), 2: head(2) })
  const { sent, output } = await plain.tick()
  assert.deepEqual(sent, [])
  assert.doesNotMatch(output, /묶음|BATCH/)
  assert.equal(existsSync(plain.file("batches")), false, "기록 폴더를 만들었다")
  assert.equal(existsSync(plain.file("queue-dropped.json")), false)
  const batched = world(t)
  batched.open({ 1: head(1), 2: head(2) })
  putBatch(batched.orch, batchRecord(pair(), { owner: DEAD }))
  assert.equal((await batched.tick()).sent.length, 1)
  assert.deepEqual(batched.calls(), plain.calls())
})

test("알림을 보내는 사이 주인이 바뀌면 그 기록을 고치지 않는다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2) })
  const checking = batchRecord(pair(), { run: "run_main", owner: DEAD, phase: "checking", pending: [], current: batchPull([1, 2]) })
  putBatch(w.orch, checking)
  const taken = { pid: 1, identity: "other node" }
  w.onSend = () => putBatch(w.orch, { ...checking, owner: taken })
  await w.tick()
  const saved = w.record()
  assert.deepEqual(saved?.owner, taken)
  assert.equal(saved?.resumeNotifiedAt, null)
})

test("읽은 뒤 기록이 바뀌면 끝난 묶음을 지우지 않는다", async (t) => {
  const w = world(t)
  w.open({})
  const live = batchRecord(pair(), { id: "live", createdAt: "2026-11-01T00:00:00.000Z", run: "run_main", owner: DEAD, phase: "checking", pending: [], current: batchPull([1, 2]) })
  const finished = done({ id: "done" })
  putBatch(w.orch, live)
  putBatch(w.orch, finished)
  w.onSend = () => putBatch(w.orch, { ...finished, phaseSince: "2026-12-02T00:00:00.000Z" })
  await w.tick()
  assert.notEqual(w.record("done"), null)
  assert.equal(w.record("done")?.phaseSince, "2026-12-02T00:00:00.000Z")
})

test("열린 PR 목록이 잘렸으면 끝난 묶음 기록을 지우지 않는다", async (t) => {
  const w = world(t)
  const open: Record<number, string> = {}
  for (let n = 1; n <= 200; n++) open[n] = head(n + 1)
  w.open(open)
  putBatch(w.orch, done())
  await w.tick()
  assert.notEqual(w.record(), null)
})

test("읽지 못한 기록은 까닭을 알리고 다른 묶음은 그대로 처리한다", async (t) => {
  const w = world(t)
  w.open({ 1: head(1), 2: head(2) })
  putBatch(w.orch, "{")
  putBatch(w.orch, batchRecord(pair(), { owner: DEAD }))
  const { sent, output } = await w.tick()
  assert.match(output, /WATCH-ERROR batch-notices: 묶음 기록이 깨졌다/)
  assert.equal(sent.filter((one) => one.to.includes("BATCH-LOST")).length, 1)
  assert.deepEqual((await w.tick()).sent, [])
})
