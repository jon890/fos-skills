// 멈춘 worker 에게 보낸 「계속 진행해」 가 갔는지 모르는 때(lib/pr/conflicts.ts 의 lostReason)를 본다. 나머지 멈춤 확인은 loop/orch-loop-stall.spec.ts 가 본다.
// 틱은 이 프로세스에서 돌고(tests/helpers/loop-tick.ts) git, orca, GitHub 는 메모리 가짜가 답한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { MemoryGit } from "../../../../../modules/testkit/git-memory.ts"
import { codexWeekly } from "../../../tests/fixtures/codex-cap.ts"
import { writeMemorySpec } from "../../../tests/fixtures/github-spec.ts"
import { lastJson, memoryLoopRepo, tickCall } from "../../../tests/helpers/loop-tick.ts"
import { noticeHead } from "../../../tests/helpers/notice-head.ts"
import type { RunResult } from "../../lib/proc.ts"

const SCREEN = "• 테스트를 고쳤다.\n■ Selected model is at capacity. Please try a different model.\n› Ask Codex to do anything\n  ? for shortcuts"

// 모델 오류로 멈춘 worker d1 이 있는 저장소. 보내기는 진입점의 짧은 출력까지 흉내 내 answer 로 끝난다
function setup(t: TestContext, answer: { code: number; full?: string; short?: string }, capped = false, asyncOnly = false) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "loop-stalls-")))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const repo = join(tmp, "repo")
  const git = new MemoryGit()
  memoryLoopRepo(git, repo)
  const write = (file: string, text: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const state = (...parts: string[]) => join(repo, ".orch", "state", ...parts)
  writeMemorySpec(join(tmp, "github-memory.json"), { state: { user: "me" }, lists: [{ query: {}, rows: [] }] })
  write(state("loop-runs", "A.json"), JSON.stringify({ run: "A", specs_dir: null, registered_at: "2026-01-01T00:00:00Z" }))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ORCA: join(tmp, "orca"),
    GITHUB_MEMORY: join(tmp, "github-memory.json"),
    GITHUB_MEMORY_CALLS: join(tmp, "github-calls.jsonl"),
    CLEANUP_SWEEP: join(tmp, "sweep.ts"),
    BOARD_SYNC: join(tmp, "board-sync.ts"),
    ORCH_MACHINE_DIR: join(tmp, "machine"),
  }
  delete env.ORCH_DIR
  delete env.NODE_OPTIONS
  if (capped) {
    mkdirSync(join(tmp, "wt"))
    env.ORCH_MACHINE_CONFIG = join(tmp, "machine.json")
    codexWeekly(env)
  }
  const kinds: string[] = []
  const sends: string[] = []
  const stalled: string[] = []
  const logs: string[] = []
  const reply = (result: unknown): RunResult => ({ code: 0, stdout: `${JSON.stringify({ ok: true, result })}\n`, stderr: "", timedOut: false })
  const stallNotice = (args: string[]): boolean => {
    if (args[1] !== "send" || !args.includes("--payload")) return false
    const { kind } = JSON.parse(args[args.indexOf("--payload") + 1]) as { kind: string }
    return kind === "WORKER-STALLED" || kind === "WORKER-LIMITED"
  }
  const recordNotice = (args: string[]): RunResult | undefined => {
    if (args[1] !== "send") return undefined
    if (args.includes("--payload")) {
      const { kind } = JSON.parse(args[args.indexOf("--payload") + 1]) as { kind: string }
      kinds.push(kind)
      if (kind === "WORKER-STALLED") stalled.push(noticeHead(args[args.indexOf("--body") + 1]))
    }
    return reply({ message: { id: "notice" } })
  }
  const orca = (args: string[]): RunResult => {
    if (asyncOnly && stallNotice(args)) throw new Error("동기 알림")
    const sent = recordNotice(args)
    if (sent) return sent
    if (args[1] === "worker-list")
      return reply({
        workers: [
          { taskId: "t1", dispatchId: "d1", dispatchStatus: "running", agentTerminalHandle: "tA", projection: { provider: { id: "codex" } }, resource: { worktreeId: `r::${join(tmp, "wt")}` } },
        ],
        page: {},
      })
    if (args[1] === "check" || args[1] === "inbox") return reply({ messages: [] })
    if (args[0] === "terminal" && args[1] === "read") return reply({ terminal: { tail: SCREEN.split("\n") } })
    return reply({})
  }
  const recordSend = (args: string[]): RunResult => {
    sends.push(args[args.indexOf("--body") + 1])
    return { code: answer.code, stdout: `${(args.includes("--full") ? answer.full : answer.short) ?? ""}\n`, stderr: "", timedOut: answer.code === 124 }
  }
  const workerSend = asyncOnly
    ? (): RunResult => {
        throw new Error("동기 보내기")
      }
    : recordSend
  const tick = async () => {
    const done = await tickCall(git, ["--repo", repo, "--tick", "--tick-number", "1"], {
      env,
      cwd: tmp,
      orca,
      asyncOrca: async (args) => (asyncOnly && stallNotice(args) ? recordNotice(args) : undefined),
      workerSend,
      asyncWorkerSend: asyncOnly ? recordSend : undefined,
    })
    assert.equal(done.code, 0, done.stdout + done.stderr)
    logs.push(done.stdout)
    const { errors, stalls } = lastJson(done)
    write(state("loop.json"), JSON.stringify({ pid: 999999, errors, stalls }))
    return (stalls as Record<string, { fired: boolean; ticks: number }>).d1
  }
  return { tick, sends, stalled, logs, kinds }
}

const UNREAD = "orca orchestration send 실패: orca orchestration send 의 출력이 JSON 이 아니다: {"
const NO_ID = "새 메시지 id 를 받지 못해 깨우지 못했다"
for (const [label, answer] of [
  ["종료 코드 4", { code: 4 }],
  ["시간 초과", { code: 124 }],
  ["깨진 JSON", { code: 5, full: `send-to-worker: ${UNREAD}`, short: `FAIL ${UNREAD}` }],
  ["메시지 id 없음", { code: 5, full: `send-to-worker: ${NO_ID}`, short: `FAIL ${NO_ID}` }],
] as const) {
  test(`「계속 진행해」 가 갔는지 모르면(${label}) 멈췄다고 바로 알리지 않고, 화면이 그대로면 상한까지 다시 시도한 뒤 한 번 알린다`, async (t) => {
    const { tick, sends, stalled, logs } = setup(t, answer)
    await tick()
    const first = await tick()
    assert.deepEqual(sends, ["계속 진행해"])
    assert.deepEqual(stalled, [], "worker 가 이어 가고 있을 수 있는데 멈췄다고 알렸다")
    assert.deepEqual([first.fired, first.ticks], [false, 0], "독립 검증이 다시 진행시키지 못한 worker 로 본다")
    assert.match(logs.join(""), /d1 에 이어 하라는 말이 갔는지 모른다/)
    assert.doesNotMatch(logs.join(""), /다시 진행시키지 못했다/)

    for (let i = 0; i < 8; i++) await tick()
    assert.equal(sends.length, 3)
    assert.deepEqual(stalled, ["d1 error 2틱 tA"])
  })
}

test("「계속 진행해」 를 보내지 못한 것이 확실하면(5) 바로 알리고 이유를 로그에 남긴다", async (t) => {
  const refused = "orca orchestration send 실패: runtime_unavailable: Nothing was sent."
  const { tick, sends, stalled, logs } = setup(t, { code: 5, full: `send-to-worker: ${refused}`, short: `FAIL ${refused}` })
  await tick()
  assert.equal((await tick()).fired, true)
  assert.equal(sends.length, 1)
  assert.deepEqual(stalled, ["d1 error 2틱 tA"])
  assert.match(logs.join(""), /다시 진행시키지 못했다: worker send 가 5 로 끝났다: .*runtime_unavailable/)
})

test("「계속 진행해」 가 Codex 주간 상한으로 거절되면 같은 틱에 그 worker 를 다른 제공자로 바꾸려 한다", async (t) => {
  const refused = "d1 는 Codex worker 이고 Codex 주간 사용량 88% 가 설정 상한 70% 에 이르렀다"
  const { tick, sends, stalled, logs, kinds } = setup(t, { code: 6, full: `send-to-worker: ${refused}`, short: `FAIL ${refused}` }, true)
  await tick()
  await tick()
  assert.equal(sends.length, 1)
  assert.match(logs.join(""), /CODEX-CAP-MOVE d1/)
  assert.deepEqual(stalled, [], "멈춘 worker 로 따로 알리지 않는다")
  assert.ok(kinds.includes("CODEX-CAP-REACHED"), kinds.join(" "))
})

test("계속 진행 보내기와 멈춤 알림은 비동기 실행으로만 나간다", async (t) => {
  const { tick, sends, stalled } = setup(t, { code: 0 }, false, true)
  for (let i = 0; i < 12 && stalled.length === 0; i++) await tick()
  assert.deepEqual(sends, ["계속 진행해", "계속 진행해", "계속 진행해"])
  assert.deepEqual(stalled, ["d1 error 2틱 tA"])
})
