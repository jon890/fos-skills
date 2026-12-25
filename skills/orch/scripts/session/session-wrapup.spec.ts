// session-wrapup.ts(orch session wrapup)와 남은 일 판정(remaining.ts)을 본다.
// 프로세스를 띄우지 않는다. orca, ps, gh, git 은 withRun 가짜가 답하고, 정리와 루프 종료는 main 의 deps 로 바꿔 끼운다.
// 루프 pid 는 이 테스트 프로세스의 pid 로 두고 ps 가짜가 orch-loop 명령줄로 답한다.
// 루프 프로세스를 끄는 경우는 loop/orch-loop-process-start.spec.ts 가 가짜 프로세스 표로, 실제 Orca 세션 확인은 인수 검증 계획의 코디네이터 몫이 본다.

import assert from "node:assert/strict"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import { repoGit } from "../../tests/helpers/repo-git.ts"
import { tempDir } from "../../../../modules/testkit/temp.ts"
import { real } from "../lib/fs.ts"
import { withRun, type RunResult } from "../lib/proc.ts"
import { withPidTable } from "../lib/process.ts"
import { addCandidate } from "../lib/records/knowledge.ts"
import { main as knowledge } from "../knowledge/knowledge-candidates.ts"
import { callCaptured, callCapturedAsync } from "../lib/coordinator/captured-call.ts"
import { loopStatus, unregisterRun } from "../lib/coordinator/loop.ts"
import { guardWrite } from "../lib/coordinator/main-guard.ts"
import type { RunStopResult } from "../loop/lifecycle.ts"
import { main, type Deps, type SweepResult } from "./session-wrapup.ts"
import { DONE_TODAY_TITLE, REPORT_TITLES, type ReportSection } from "./report.ts"

const KEYS = ["ORCA", "GH", "ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_PANE_KEY", "ORCH_LOOP_RUNS_LOCK_WAIT_SEC", "GIT_CEILING_DIRECTORIES"] as const
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
const loopPid = process.pid

type Json = Record<string, unknown>
let repo: string
// 가짜의 상태
let caller: string | null
let rows: Record<string, Json[] | "fail">
let messages: Record<string, Json[]>
let procs: { pid: number; command: string }[]
let openPrs: string[]
let calls: string[][]
// 켜면 `ps -p`(루프 프로세스 확인)만 실패한다
let psFails: boolean

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false })
const envelope = (result: unknown) => ok(JSON.stringify({ ok: true, result }))

function fake(argv: string[]): RunResult {
  calls.push(argv)
  const cmd = basename(argv[0])
  const value = (name: string) => argv[argv.indexOf(name) + 1]
  if (cmd === "orca" && argv.includes("run-current")) return envelope({ run: caller ? { id: caller } : null })
  if (cmd === "orca" && argv.includes("run-list")) return envelope({ runs: [{ id: "r1", coordinator_handle: "term_r1" }] })
  if (cmd === "orca" && argv[1] === "terminal" && argv[2] === "list") return envelope({ terminals: [{ handle: "term_r1", agentIdentity: "claude", connected: true }] })
  if (cmd === "orca" && argv.includes("worker-list")) {
    const listed = rows[value("--run")] ?? []
    if (listed === "fail") return { code: 1, stdout: "", stderr: "orca: 연결 실패\n", timedOut: false }
    return envelope({ workers: listed, page: {} })
  }
  if (cmd === "orca" && argv.includes("check")) return envelope({ messages: messages[value("--run")] ?? [] })
  if (cmd === "ps" && argv.includes("-Ao")) return ok(procs.map((p) => `${p.pid} ${p.command}`).join("\n") + "\n")
  if (cmd === "ps" && psFails) return { code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false }
  if (cmd === "ps") return ok(Number(value("-p")) === loopPid ? "node orch-loop.ts --foreground\n" : "")
  if (cmd === "gh") return ok(JSON.stringify(openPrs.map((headRefName) => ({ headRefName }))))
  if (cmd === "git") return { code: 128, stdout: "", stderr: "fatal: not a git repository\n", timedOut: false }
  return ok("")
}

function state(...parts: string[]): string {
  return join(repo, ".orch", "state", ...parts)
}

function write(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
}

function register(run: string): void {
  write(state("loop-runs", `${run}.json`), { run, specs_dir: null, registered_at: "2026-01-01T00:00:00Z" })
}

function loopJson(runs: string[]): void {
  write(state("loop.json"), { pid: loopPid, run: runs[0] ?? null, runs, repo, tick_sec: 3600, alive_at: new Date().toISOString() })
}

// worker-list 행 하나. 워크트리는 저장소 아래 없는 폴더라 경로 접두로 이 저장소의 것이 된다
function worker(dispatch: string, status = "running", extra: Json = {}): Json {
  return {
    dispatchId: dispatch,
    taskId: `task_${dispatch}`,
    dispatchStatus: status,
    workerState: status === "running" ? "working" : "idle",
    agentTerminalHandle: `term_${dispatch}`,
    resource: { worktreeId: `repo::${join(repo, "wt", dispatch)}`, ownershipState: "owned" },
    ...extra,
  }
}

// 실제 Orca 의 끝난 옛 dispatch 행 꼴(2026-12-14 worker-list --full 실측). resource 가 null 이라 worktreeId 와 ownershipState 가 없고
// 워크트리는 projection.workspace.id 에만 있다
function endedOld(dispatch: string, worktree = join(repo, "wt", dispatch)): Json {
  return {
    dispatchId: dispatch,
    taskId: `task_${dispatch}`,
    runId: "r1",
    workerState: "succeeded",
    dispatchStatus: "completed",
    agentTerminalHandle: null,
    terminalState: null,
    coordinatedFrom: null,
    resource: null,
    projection: { dispatchId: dispatch, workspace: { id: `repo::${worktree}`, kind: "folder_or_worktree" }, liveness: { verdict: "unverifiable", reason: "handed_on" } },
  }
}

function launch(dispatch: string, run: string, branch: string): void {
  write(state("launched-workers", `${dispatch}.json`), { dispatch, run, branch, worktree: join(repo, "wt", dispatch), terminal: null })
}

function turn(pid: number, prs: number[], run?: string): void {
  write(state("queue-turn", `${pid}.json`), { pid, prs, pr: prs[0] ?? null, phase: "체크 대기", since: "2026-01-01T00:00:00Z", held: [], ...(run ? { run } : {}) })
}

function alert(id: string, dispatch: string, at: string, extra: Json = {}): Json {
  return { id, type: "escalation", run_id: "r1", to_handle: "run:r1", from_handle: `term_${dispatch}`, created_at: at, payload: JSON.stringify({ dispatchId: dispatch, ...extra }), ...extra }
}

type Out = { code: number; out: string; sections: Record<string, string[]>; stopCalls: string[]; sweepCalls: (string | null)[] }

// sweep 과 stop 을 바꿔 끼우고 main 을 부른다. stdout 을 묶음으로 나눈다
// 보고 묶음은 session-report.spec.ts 가 본다. 여기서는 빈 묶음을 기본으로 두고 순서와 실패 전달만 본다
const emptyReport = (): ReportSection[] => REPORT_TITLES.map((title) => ({ title, items: [], failed: false }))

async function call(
  args: string[] = [],
  opts: { sweep?: SweepResult | (() => SweepResult); onSweep?: () => void; stop?: RunStopResult | "real"; report?: ReportSection[]; doneToday?: () => ReportSection } = {},
): Promise<Out> {
  const stopCalls: string[] = []
  const sweepCalls: (string | null)[] = []
  const deps: Deps = {
    sweep: async (_repo, run) => {
      sweepCalls.push(run)
      opts.onSweep?.()
      if (typeof opts.sweep === "function") return opts.sweep()
      return opts.sweep ?? { code: 0, stdout: "REMOVED wt/merged PR #1 MERGED\nKEPT wt/open PR #2 OPEN\n", stderr: "" }
    },
    report: async () => opts.report ?? emptyReport(),
    doneToday: () => (opts.doneToday ? opts.doneToday() : { title: DONE_TODAY_TITLE, items: [], failed: false }),
    ...(opts.stop === "real"
      ? {}
      : {
          stop: async (_repo, run) => {
            stopCalls.push(run)
            return opts.stop ?? { kind: "stopped", pid: loopPid }
          },
        }),
  }
  let out = ""
  const write = process.stdout.write.bind(process.stdout)
  // 타이머를 기다리는 사이 테스트 실행기가 쓰는 Buffer 는 그대로 넘긴다
  process.stdout.write = ((chunk: string | Uint8Array) => {
    if (typeof chunk !== "string") return write(chunk)
    out += chunk
    return true
  }) as typeof process.stdout.write
  let code: number
  try {
    code = await withRun(fake, () => main(["--repo", repo, ...args], deps))
  } finally {
    process.stdout.write = write
  }
  const sections: Record<string, string[]> = {}
  let current = ""
  for (const line of out.split("\n")) {
    const title = /^\[(.+)\]$/.exec(line)
    if (title) sections[(current = title[1])] = []
    else if (line) sections[current].push(line)
  }
  return { code, out, sections, stopCalls, sweepCalls }
}

beforeEach(() => {
  repo = real(tempDir("session-wrapup-"))
  process.env.ORCA = "orca"
  process.env.GH = "gh"
  process.env.GIT_CEILING_DIRECTORIES = dirname(repo)
  for (const key of ["ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_PANE_KEY", "ORCH_LOOP_RUNS_LOCK_WAIT_SEC"] as const) delete process.env[key]
  caller = "r1"
  rows = {}
  messages = {}
  procs = []
  openPrs = []
  calls = []
  psFails = false
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe("세션 마무리의 루프 종료", () => {
  test("r1 만 등록되고 남은 일이 없으면 정리 줄을 옮기고 STOPPED, 종료 코드 0 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["정리 결과"], ["- REMOVED wt/merged PR #1 MERGED", "- KEPT wt/open PR #2 OPEN"])
    assert.match(got.sections["루프 상태"][0], /^- STOPPED 이 Run의 루프를 껐다/)
    assert.deepEqual(got.stopCalls, ["r1"])
    assert.deepEqual(got.sweepCalls, ["r1"])
    assert.deepEqual(Object.keys(got.sections), [
      "남은 일",
      "오류, 끊김 worker",
      "정리 결과",
      "루프 상태",
      "보드 대기",
      "외부 대기",
      "승인 대기",
      "판정할 개선 후보",
      "열린 PR",
      "지식 점검",
      "다른 Run의 남은 일",
      "오늘 끝낸 일",
    ])
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
    for (const title of REPORT_TITLES) assert.deepEqual(got.sections[title], ["- 없음"])
    assert.deepEqual(got.sections["오늘 끝낸 일"], ["- 없음"])
  })

  test("지식 점검 묶음이 확인 실패 줄만 가져도 열린 PR 과 다른 Run의 남은 일 사이에 나오고 종료 코드는 루프 상태대로 0 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const report = emptyReport().map((one) => (one.title === "지식 점검" ? { ...one, items: ["확인 실패: 후보 폴더를 읽지 못했다"] } : one))
    const got = await call([], { report })
    assert.equal(got.code, 0)
    assert.match(got.sections["루프 상태"][0], /^- STOPPED/)
    const titles = Object.keys(got.sections)
    assert.equal(titles.indexOf("지식 점검"), titles.indexOf("열린 PR") + 1)
    assert.equal(titles.indexOf("다른 Run의 남은 일"), titles.indexOf("지식 점검") + 1)
    assert.deepEqual(got.sections["지식 점검"], ["- 확인 실패: 후보 폴더를 읽지 못했다"])
  })

  test("오늘 끝낸 일 묶음이 실패로 표시되거나 읽기에서 예외가 나도 다른 Run 뒤에 나오고 종료 코드는 0 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const failed = await call([], { doneToday: () => ({ title: DONE_TODAY_TITLE, items: ["확인 실패: 보드를 읽지 못했다"], failed: true }) })
    assert.equal(failed.code, 0)
    assert.match(failed.sections["루프 상태"][0], /^- STOPPED/)
    const titles = Object.keys(failed.sections)
    assert.equal(titles.indexOf("오늘 끝낸 일"), titles.indexOf("다른 Run의 남은 일") + 1)
    assert.equal(titles.at(-1), "오늘 끝낸 일")
    assert.deepEqual(failed.sections["오늘 끝낸 일"], ["- 확인 실패: 보드를 읽지 못했다"])
    const thrown = await call([], {
      doneToday: () => {
        throw new Error("보드를 읽지 못했다")
      },
    })
    assert.equal(thrown.code, 0)
    assert.deepEqual(thrown.sections["오늘 끝낸 일"], ["- 확인 실패: 보드를 읽지 못했다"])
    assert.match(thrown.sections["루프 상태"][0], /^- STOPPED/)
  })

  test("마무리 직후 카드 준비 성공과 실패를 각각 보고해도 기존 BUSY 판정은 유지한다", async () => {
    register("r1")
    loopJson(["r1"])
    rows.r1 = [worker("busy")]
    const first = await call()
    assert.equal(first.code, 3)
    assert.match(first.sections["루프 상태"][0], /^- BUSY/)
    mkdirSync(join(repo, ".git"))
    await withRun(
      repoGit((argv) => fake(argv)),
      async () => {
        const bundle = () => callCapturedAsync(() => knowledge(["bundle", "--repo", repo]), { timeoutMs: 5_000 })
        const add = (source: string) => addCandidate(repo, { kind: "새 사실", layer: "team", topic: "마무리 대화에서 확인한 사실", fact: "가상 사실", source, from: "코디네이터" })
        const empty = await bundle()
        assert.equal(empty.code, 0, empty.stderr + empty.stdout)
        assert.equal(empty.stdout, "")
        add("")
        const held = await bundle()
        assert.equal(held.code, 0)
        assert.equal(held.stdout, "")
        add("실측 2026-12-17 가상 기록")
        const ready = await bundle()
        assert.equal(ready.code, 0, ready.stderr)
        assert.match(ready.stdout, /^KNOWLEDGE-BUNDLE /)
        write(state("knowledge.json"), "{")
        await assert.rejects(bundle, /진행 표시를 읽지 못했다/)
      },
    )
    const last = await call()
    assert.deepEqual([last.code, last.sections["루프 상태"]], [first.code, first.sections["루프 상태"]])
  })

  test("보고 묶음 하나가 읽기에 실패하면 그 묶음만 확인 실패 줄이고 루프 상태 줄은 그대로 두며 종료 코드 1 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const report = emptyReport().map((one) => (one.title === "열린 PR" ? { ...one, items: ["확인 실패: gh pr list 가 실패했다"], failed: true } : one))
    const got = await call([], { report })
    assert.equal(got.code, 1)
    assert.match(got.sections["루프 상태"][0], /^- STOPPED 이 Run의 루프를 껐다/)
    assert.deepEqual(got.sections["열린 PR"], ["- 확인 실패: gh pr list 가 실패했다"])
    assert.deepEqual(got.sections["보드 대기"], ["- 없음"])
    assert.deepEqual(got.stopCalls, ["r1"])
  })

  test("stopRun 이 실제로 등록을 빼면 뒤이은 루프 상태 조회는 이 Run 의 루프가 없다고 낸다", async () => {
    register("r1")
    write(state("loop.json"), { pid: 99_999_999, run: "r1", runs: ["r1"], repo, tick_sec: 3600, alive_at: "2026-01-01T00:00:00Z" })
    const got = await call([], { stop: "real" })
    assert.equal(got.code, 0)
    assert.match(got.sections["루프 상태"][0], /^- ABSENT 끌 루프 없음/)
    assert.equal(existsSync(state("loop-runs", "r1.json")), false)
    assert.equal(withRun(fake, () => loopStatus(repo, Date.now())).alive, false)
  })

  test("r1, r2 가 등록된 루프에서는 LEFT 와 남은 Run r2 를 내고 r2 등록이 남는다", async () => {
    register("r1")
    register("r2")
    loopJson(["r1", "r2"])
    const got = await call([], { stop: "real" })
    assert.equal(got.code, 0)
    assert.match(got.sections["루프 상태"][0], /^- LEFT .* runs=r2$/)
    assert.equal(existsSync(state("loop-runs", "r2.json")), true)
    assert.equal(existsSync(state("loop-runs", "r1.json")), false)
  })

  test("루프가 없으면 ABSENT 끌 루프 없음과 정리 결과를 내고 종료 코드 0 이다. 두 번 불러도 같다", async () => {
    const first = await call()
    const second = await call()
    for (const got of [first, second]) {
      assert.equal(got.code, 0)
      assert.deepEqual(got.sections["루프 상태"], ["- ABSENT 끌 루프 없음"])
      assert.equal(got.sections["정리 결과"].length, 2)
      assert.deepEqual(got.stopCalls, [])
    }
    assert.equal(first.out, second.out)
  })

  test("다른 Run 의 루프만 돌고 이 Run 은 등록이 없으면 ABSENT 에 그 루프의 pid 와 Run 을 붙인다", async () => {
    register("r2")
    loopJson(["r2"])
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["루프 상태"], [`- ABSENT 끌 루프 없음 pid=${loopPid} runs=r2`])
    assert.deepEqual(got.stopCalls, [])
  })

  test("루프는 도는데 세션이 Run 에 묶이지 않았으면 UNBOUND, 종료 코드 4 이고 정리는 Run 없이 한다", async () => {
    caller = null
    register("r1")
    loopJson(["r1"])
    const got = await call()
    assert.equal(got.code, 4)
    assert.match(got.sections["루프 상태"][0], /^- UNBOUND 세션이 Run에 묶이지 않아 끄지 못했다/)
    assert.deepEqual(got.sweepCalls, [null])
    assert.deepEqual(got.stopCalls, [])
  })

  test("심박이 오래됐어도 루프 프로세스가 살아 있으면 ABSENT 가 아니라 UNBOUND 와 4 다", async () => {
    caller = null
    register("r1")
    write(state("loop.json"), { pid: loopPid, run: "r1", runs: ["r1"], repo, tick_sec: 60, alive_at: "2026-01-01T00:00:00Z" })
    const got = await call()
    assert.equal(got.code, 4, got.out)
    assert.ok(got.sections["루프 상태"][0].includes(`UNBOUND 세션이 Run에 묶이지 않아 끄지 못했다 pid=${loopPid} runs=r1`), got.out)
  })

  test("종료 신호 뒤 시간 초과면 정리 결과와 실제 루프 상태 줄을 내고 종료 코드 1 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const got = await call([], { stop: { kind: "timeout", pid: loopPid } })
    assert.equal(got.code, 1)
    assert.equal(got.sections["정리 결과"].length, 2)
    assert.match(got.sections["루프 상태"][0], /^- FAILED 종료 신호를 보냈지만 루프가 끝나지 않았다/)
  })

  test("시간 초과로 등록만 빠지고 루프가 살아 있을 때 다시 부르면 끌 루프가 없다고 끝내지 않고 이어서 끈다", async () => {
    register("r1")
    loopJson(["r1"])
    // stopRun 은 등록을 뺀 뒤 신호를 보낸다. 시간 초과면 등록 없이 프로세스만 남는다
    withRun(fake, () => unregisterRun(repo, "r1"))
    const signals: (string | number)[] = []
    let live = true
    const gone = () => Object.assign(new Error("ESRCH"), { code: "ESRCH" })
    const table = {
      signal: (pid: number, sig: NodeJS.Signals | 0) => {
        if (pid !== loopPid || !live) throw gone()
        if (sig === 0) return
        signals.push(sig)
        live = false
      },
    }
    const busy = await withPidTable(table, () => {
      rows.r1 = [worker("d1")]
      return call([], { stop: "real" })
    })
    assert.equal(busy.code, 3, busy.out)
    assert.deepEqual(signals, [])
    rows.r1 = []
    const got = await withPidTable(table, () => call([], { stop: "real" }))
    assert.equal(got.code, 0, got.out)
    assert.deepEqual(got.sections["루프 상태"], [`- STOPPED 이 Run의 루프를 껐다 pid=${loopPid}`])
    assert.deepEqual(signals, ["SIGTERM"])
    assert.equal(existsSync(state("loop-runs", "r1.json")), false)
    const again = await withPidTable(table, () => call([], { stop: "real" }))
    assert.deepEqual([again.code, again.sections["루프 상태"]], [0, ["- ABSENT 끌 루프 없음"]])
    assert.deepEqual(signals, ["SIGTERM"])
  })

  test("끝나지 못한 종료를 이어 갈 때 등록 잠금을 얻지 못하면 등록을 되살려 두지 않는다", async () => {
    loopJson(["r1"])
    // pid 1 은 늘 살아 있어 회수되지 않는다
    write(state("loop-runs.lock"), "1")
    process.env.ORCH_LOOP_RUNS_LOCK_WAIT_SEC = "0.05"
    const got = await call([], { stop: "real" })
    assert.equal(got.code, 1, got.out)
    assert.match(got.sections["루프 상태"][0], /^- FAILED 등록 잠금을 얻지 못해 등록도 루프도 건드리지 않았다/)
    assert.equal(existsSync(state("loop-runs", "r1.json")), false)
  })

  test("이 Run 을 맡지 않던 루프나 Run 없이 띄운 루프는 등록이 비어 있어도 끄지 않는다", async () => {
    for (const runs of [["r2"], []]) {
      loopJson(runs)
      const got = await call()
      assert.equal(got.code, 0, got.out)
      assert.match(got.sections["루프 상태"][0], /^- ABSENT 끌 루프 없음 pid=/)
      assert.deepEqual(got.stopCalls, [])
    }
  })

  test("loop.json 에 runs 가 없으면 이 Run 이 등록돼 있든 아니든 끄지 않고 그 까닭과 할 일을 붙인다", async () => {
    write(state("loop.json"), { pid: loopPid, run: "r1", repo, tick_sec: 3600, alive_at: new Date().toISOString() })
    for (const registered of [false, true]) {
      if (registered) register("r1")
      const got = await call([], { stop: "real" })
      assert.equal(got.code, 0, got.out)
      assert.match(got.sections["루프 상태"][0], new RegExp(`^- ABSENT 끌 루프 없음 pid=${loopPid} runs=r1\\. 루프\\(pid ${loopPid}\\)의 loop.json 에 runs 가 없거나 깨져 .*loop stop --all --force`))
      assert.equal(existsSync(state("loop-runs", "r1.json")), registered)
    }
  })

  test("ps 가 루프 프로세스를 확인하지 못하면 Run 없는 세션에서 끌 루프가 없다고 내지 않고 FAILED 와 1 이다", async () => {
    caller = null
    psFails = true
    register("r1")
    write(state("loop.json"), { pid: loopPid, run: "r1", runs: ["r1"], repo, tick_sec: 60, alive_at: "2026-01-01T00:00:00Z" })
    const got = await call()
    assert.equal(got.code, 1, got.out)
    assert.match(got.sections["루프 상태"][0], new RegExp(`^- FAILED ps 로 루프 프로세스인지 확인하지 못했다 pid=${loopPid}`))
  })

  test("정리 출력이 줄바꿈 없이 끊겨도 마지막 줄과 오류 줄을 붙이지 않는다", async () => {
    register("r1")
    loopJson(["r1"])
    const got = await call([], { sweep: { code: 124, stdout: "REMOVED wt/merged PR #1 MERGED", stderr: "cleanup-sweep: 시간 초과\n" } })
    assert.deepEqual(got.sections["정리 결과"].slice(0, 2), ["- REMOVED wt/merged PR #1 MERGED", "- cleanup-sweep: 시간 초과"])
  })

  test("정리 명령이 0 이 아니면 이미 나온 정리 줄을 두고 루프 종료를 시작하지 않으며 종료 코드 1 이다", async () => {
    register("r1")
    loopJson(["r1"])
    const got = await call([], { sweep: { code: 3, stdout: "REMOVED wt/merged PR #1 MERGED\n", stderr: "cleanup-sweep: 실패\n" } })
    assert.equal(got.code, 1)
    assert.deepEqual(got.sections["정리 결과"], ["- REMOVED wt/merged PR #1 MERGED", "- cleanup-sweep: 실패", "- 확인 실패: 정리 명령이 종료 코드 3 로 끝났다"])
    assert.match(got.sections["루프 상태"][0], /^- FAILED 정리가 실패해 루프 종료를 시작하지 않았다/)
    assert.deepEqual(got.stopCalls, [])
  })
})

describe("남은 일 판정", () => {
  beforeEach(() => {
    register("r1")
    loopJson(["r1"])
  })

  // 정리 명령이 쓰기 전에 부르는 가드를 그대로 부른다. 가짜 Orca 에서 r1 이 살아 있는 메인이다
  const guarded = () => callCaptured(() => guardWrite(repo, "cleanup sweep", undefined, { sweepRun: caller ?? undefined }).code, { timeoutMs: 5_000 })

  test("메인이 아닌 Run 은 정리를 건너뛴 이유를 내고 자기 등록만 뺀 뒤 종료 코드 0 이다", async () => {
    register("r1")
    register("r2")
    loopJson(["r1", "r2"])
    caller = "r2"
    const got = await call([], { sweep: guarded, stop: "real" })
    assert.equal(got.sections["정리 결과"].length, 1, got.out)
    assert.match(got.sections["정리 결과"][0], /^- 건너뜀: 이 세션의 Run 은 메인이 아니라 .*메인 r1/)
    assert.match(got.sections["루프 상태"][0], /^- LEFT .* runs=r1$/)
    assert.equal(got.code, 0)
    assert.equal(existsSync(state("loop-runs", "r2.json")), false)
    assert.equal(existsSync(state("loop-runs", "r1.json")), true)
  })

  test("메인이 아닌 Run 도 자기 남은 일이 있으면 BUSY 로 등록을 남긴다", async () => {
    register("r1")
    register("r2")
    loopJson(["r1", "r2"])
    caller = "r2"
    rows.r2 = [worker("busy")]
    const got = await call([], { sweep: guarded, stop: "real" })
    assert.equal(got.code, 3, got.out)
    assert.match(got.sections["루프 상태"][0], /^- BUSY/)
    assert.equal(existsSync(state("loop-runs", "r2.json")), true)
  })

  test("메인을 확인하지 못해 정리가 거절되거나 정리 도중 다른 이유로 실패하면 전처럼 루프 종료를 시작하지 않는다", async () => {
    register("r1")
    loopJson(["r1"])
    for (const sweep of [
      { code: 1, stdout: "", stderr: "MAIN-UNKNOWN 연결 실패\n" },
      { code: 1, stdout: "REMOVED wt/merged\n", stderr: "NOT-MAIN main=r1 caller=r2 repo=/r command=cleanup worktree\n" },
    ]) {
      const got = await call([], { sweep })
      assert.equal(got.code, 1)
      assert.match(got.sections["루프 상태"][0], /^- FAILED 정리가 실패해/)
      assert.deepEqual(got.stopCalls, [])
    }
  })

  test("r1 에 살아 있는 dispatch 가 있으면 worker 이름과 워크트리를 내고 BUSY, 종료 코드 3 이며 등록이 남는다", async () => {
    rows.r1 = [worker("d1")]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d1 ${join(repo, "wt", "d1")} 작업 중`])
    assert.deepEqual(got.sections["루프 상태"], ["- BUSY 남은 일 때문에 루프를 끄지 않았다. 다음: [남은 일]을 끝내고 다시 부른다. 사용자가 강제로 끄라고 했을 때만 --force 를 붙인다"])
    assert.deepEqual(got.stopCalls, [])
    assert.equal(existsSync(state("loop-runs", "r1.json")), true)
  })

  test("같은 상태에서 --force 를 주면 목록을 내고 루프를 끈다. worker 에는 아무 명령도 보내지 않는다", async () => {
    rows.r1 = [worker("d1")]
    const got = await call(["--force"])
    assert.equal(got.code, 0)
    assert.equal(got.sections["남은 일"].length, 1)
    assert.match(got.sections["루프 상태"][0], /^- STOPPED/)
    assert.equal(
      calls.some((argv) => argv.includes("worker-stop") || argv.includes("terminal")),
      false,
    )
  })

  test("답을 기다리는 dispatch 는 답 대기로, 입력 대기 멈춤 보고는 입력 대기로 BUSY 다", async () => {
    rows.r1 = [worker("d1"), worker("d2")]
    messages.r1 = [
      {
        id: "msg_q1",
        type: "question",
        run_id: "r1",
        to_handle: "run:r1",
        from_handle: "term_d1",
        created_at: "2026-01-01T00:00:01Z",
        payload: JSON.stringify({ dispatchId: "d1", question: "무엇?" }),
      },
      alert("msg_stop_aa", "d2", "2026-01-01T00:00:02Z", { stopReason: "needs-input", subject: "Worker is waiting on a prompt" }),
    ]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d1 ${join(repo, "wt", "d1")} 답 대기`, `- task_d2 ${join(repo, "wt", "d2")} 입력 대기`])
  })

  test("맡은 PR 이 OPEN 인 끝난 dispatch 는 PR 열림으로 BUSY 다", async () => {
    rows.r1 = [worker("d1", "completed")]
    launch("d1", "r1", "feat/a")
    openPrs = ["feat/a"]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d1 ${join(repo, "wt", "d1")} PR 열림(feat/a)`])
  })

  test("열린 PR 목록이 조회 한도에 닿으면 잘린 목록으로 PR 이 없다고 보지 않고 FAILED, 종료 코드 1 이다", async () => {
    rows.r1 = [worker("d1", "completed")]
    launch("d1", "r1", "feat/a")
    openPrs = Array.from({ length: 999 }, (_, i) => `other/${i}`)
    assert.equal((await call()).code, 0)
    openPrs.push("other/999")
    const got = await call()
    assert.equal(got.code, 1)
    assert.match(got.sections["루프 상태"][0], /^- FAILED 열린 PR 을 읽지 못했다: .*1000/)
    assert.deepEqual(got.stopCalls, [])
  })

  test("끝난 dispatch 의 띄우기 기록이 깨졌으면 남은 일이 없다고 보지 않고 FAILED, 종료 코드 1 이다. 기록이 없으면 넘어간다", async () => {
    register("r1")
    loopJson(["r1"])
    rows.r1 = [worker("d1", "completed")]
    openPrs = ["feat/a"]
    assert.equal((await call()).code, 0)
    write(state("launched-workers", "d1.json"), '{"dispatch":"d1","bra')
    const got = await call()
    assert.equal(got.code, 1)
    assert.match(got.sections["남은 일"][0], /^- 확인 실패: 띄우기 기록을 읽지 못했다: .*d1\.json$/)
    assert.match(got.sections["루프 상태"][0], /^- FAILED /)
    assert.deepEqual(got.stopCalls, [])
  })

  test("띄우기 기록이 깨져 어느 Run 의 것인지 모르면 다른 Run 의 남은 일이 없다고 내지 않고 1 이다", async () => {
    write(state("launched-workers", "d9.json"), "{")
    const got = await call()
    assert.equal(got.code, 1)
    assert.match(got.sections["다른 Run의 남은 일"].join("\n"), /확인 실패: 띄우기 기록을 읽지 못했다: .*d9\.json/)
    assert.match(got.sections["루프 상태"][0], /^- STOPPED/)
  })

  test("이 Run 의 등록 파일이 깨졌으면 끌 루프가 없다고 내지 않고 FAILED 와 1 이다", async () => {
    write(state("loop-runs", "r1.json"), "{")
    loopJson(["r1"])
    const got = await call()
    assert.equal(got.code, 1)
    assert.match(got.sections["루프 상태"][0], /^- FAILED Run 등록 파일을 읽지 못했다: .*r1\.json/)
    assert.deepEqual(got.stopCalls, [])
  })

  test("다른 Run 의 등록 파일이 깨졌으면 그 Run 도 쓰는 루프일 수 있어 끄지 않고 FAILED 와 1 이다", async () => {
    write(state("loop-runs", "r2.json"), "{")
    const got = await call(["--force"])
    assert.equal(got.code, 1)
    assert.match(got.sections["루프 상태"][0], /^- FAILED Run 등록 파일을 읽지 못했다: .*r2\.json/)
    assert.deepEqual(got.stopCalls, [])
  })

  test("이 Run 이 루프를 갖지 않아도 다른 Run 의 등록 파일이 깨졌으면 다른 Run 의 남은 일이 없다고 내지 않고 1 이다", async () => {
    withRun(fake, () => unregisterRun(repo, "r1"))
    loopJson([])
    write(state("loop-runs", "r2.json"), "{")
    rows.r2 = [worker("d2")]
    const got = await call()
    assert.equal(got.code, 1, got.out)
    assert.match(got.sections["다른 Run의 남은 일"].join("\n"), /확인 실패: Run 등록 파일을 읽지 못했다: .*r2\.json/)
    assert.match(got.sections["루프 상태"][0], /^- ABSENT/)
  })

  test("같은 작업을 이어 띄웠으면 앞 기록의 열린 PR 브랜치가 아니라 지금 dispatch 의 브랜치로만 판정한다", async () => {
    rows.r1 = [worker("d2", "completed", { taskId: "task_x" }), worker("d1", "completed", { taskId: "task_x" })]
    launch("d1", "r1", "feat/old")
    launch("d2", "r1", "feat/new")
    openPrs = ["feat/old"]
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
  })

  test("r1 의 살아 있는 머지 큐와 머지 뒤 마무리는 pid 와 PR 로 BUSY 다", async () => {
    procs = [
      { pid: 4101, command: `node /b/merge_queue.ts --repo ${repo} 5` },
      { pid: 4102, command: `node /b/finish-pr.ts 7 --repo ${repo} --run r1` },
    ]
    turn(4101, [5], "r1")
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], ["- 머지 큐 pid 4101 PR #5", "- 머지 뒤 마무리 pid 4102 PR #7"])
  })

  test("별도 로그 폴더로 띄운 마무리와 직접 실행한 마무리도 남은 일이고, 배포 뒤 할 일 기록만 있으면 남은 일이 아니다", async () => {
    write(join(repo, ".orch", "followups.json"), { items: [{ pr: 9, status: "open" }] })
    const none = await call()
    assert.equal(none.code, 0)
    procs = [
      { pid: 4201, command: `node /b/finish-pr.ts 8 --repo ${repo} --run r1 --log-dir /tmp/elsewhere` },
      { pid: 4202, command: `/usr/bin/node --disable-warning=ExperimentalWarning /b/finish-pr.ts 9 --run=r1 --repo ${repo}` },
    ]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], ["- 머지 뒤 마무리 pid 4201 PR #8", "- 머지 뒤 마무리 pid 4202 PR #9"])
  })

  test("자동 머지 기록의 큐 pid 는 그 기록의 Run 으로 판정한다", async () => {
    procs = [{ pid: 4301, command: `node /b/merge-with-finish.ts --repo ${repo} 5` }]
    write(state("auto-merge.json"), { queue: { pid: 4301, log: "x.log", run: "r1", prs: [5], at: "2026-01-01T00:00:00Z" }, joins: [] })
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], ["- 머지 큐 pid 4301"])
  })

  test("오류로 멈춘 worker 와 끊긴 worker 만 있으면 따로 내고 루프를 끈다", async () => {
    rows.r1 = [worker("d1"), worker("d2", "failed", { workerState: "failed" })]
    messages.r1 = [alert("msg_chaterr_aa", "d1", "2026-01-01T00:00:03Z")]
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
    assert.deepEqual(got.sections["오류, 끊김 worker"], [`- task_d1 ${join(repo, "wt", "d1")} 오류로 멈춤`, `- task_d2 ${join(repo, "wt", "d2")} 연결 끊김(failed)`])
    assert.match(got.sections["루프 상태"][0], /^- STOPPED/)
  })

  test("오류 알림 뒤에 다시 질문한 worker 는 멈춘 것이 아니라 남은 일이다", async () => {
    rows.r1 = [worker("d1")]
    messages.r1 = [
      alert("msg_stop_bb", "d1", "2026-01-01T00:00:01Z", { stopReason: "errored" }),
      { id: "msg_q2", type: "question", run_id: "r1", to_handle: "run:r1", from_handle: "term_d1", created_at: "2026-01-01T00:00:05Z", payload: JSON.stringify({ dispatchId: "d1" }) },
    ]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["오류, 끊김 worker"], ["- 없음"])
  })

  test("오류로 멈춘 worker 가 맡은 PR 이 OPEN 이어도 오류 묶음에만 나오고 루프를 막지 않는다", async () => {
    rows.r1 = [worker("d1")]
    launch("d1", "r1", "feat/a")
    openPrs = ["feat/a"]
    messages.r1 = [alert("msg_stop_cc", "d1", "2026-01-01T00:00:01Z", { stopReason: "errored" })]
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["오류, 끊김 worker"], [`- task_d1 ${join(repo, "wt", "d1")} 오류로 멈춤`])
  })

  test("차례 기록에 run 이 없는 살아 있는 큐는 소유를 확인하지 못한 줄과 FAILED, 종료 코드 1 이고 --force 로도 끄지 않는다", async () => {
    procs = [{ pid: 4401, command: `node /b/merge_queue.ts --repo ${repo} 5` }]
    turn(4401, [5])
    for (const args of [[], ["--force"]]) {
      const got = await call(args)
      assert.equal(got.code, 1)
      assert.equal(got.sections["남은 일"][0], "- 머지 큐 pid 4401 PR #5 Run 을 확인하지 못했다")
      assert.match(got.sections["루프 상태"][0], /^- FAILED 소유 Run 을 확인하지 못한 머지 큐 pid 4401/)
      assert.deepEqual(got.stopCalls, [])
    }
  })

  test("worker 목록을 읽지 못하면 FAILED, 종료 코드 1 이고 --force 로도 끄지 않는다", async () => {
    rows.r1 = "fail"
    for (const args of [[], ["--force"]]) {
      const got = await call(args)
      assert.equal(got.code, 1)
      assert.match(got.sections["루프 상태"][0], /^- FAILED worker 목록을 읽지 못했다/)
      assert.deepEqual(got.stopCalls, [])
    }
  })

  test("정리 전에 worker 목록을 한 번 읽고 정리 뒤 다시 읽어, 정리 도중 끝난 dispatch 는 남은 일로 세지 않는다", async () => {
    rows.r1 = [worker("d1")]
    let listedBeforeSweep = 0
    const got = await call([], {
      onSweep: () => {
        listedBeforeSweep = calls.filter((argv) => argv.includes("worker-list")).length
        rows.r1 = [worker("d1", "completed")]
      },
    })
    assert.equal(listedBeforeSweep, 1)
    assert.equal(calls.filter((argv) => argv.includes("worker-list")).length, 2)
    assert.deepEqual(got.sweepCalls, ["r1"])
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
    assert.deepEqual(got.stopCalls, ["r1"])
  })

  test("실제 Orca 처럼 끝난 옛 dispatch 행에 resource 가 없어도 목록을 실패로 보지 않고 살아 있는 worker 로 BUSY 다", async () => {
    rows.r1 = [worker("d1"), endedOld("d0"), { dispatchId: "d8", taskId: "task_d8", dispatchStatus: "failed", workerState: "stopped", resource: null }]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d1 ${join(repo, "wt", "d1")} 작업 중`])
    assert.match(got.sections["루프 상태"][0], /^- BUSY/)
  })

  test("끝난 옛 dispatch 의 워크트리는 projection 에서 읽어, 맡은 PR 이 OPEN 이면 PR 열림으로 BUSY 다", async () => {
    rows.r1 = [endedOld("d0")]
    launch("d0", "r1", "feat/old-row")
    openPrs = ["feat/old-row"]
    const got = await call()
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d0 ${join(repo, "wt", "d0")} PR 열림(feat/old-row)`])
  })

  test("살아 있는 dispatch 행에 필수 키가 없거나 dispatchStatus 가 없는 행이 있으면 목록 실패로 FAILED, 종료 코드 1 이다", async () => {
    for (const broken of [
      { ...worker("d1"), resource: null },
      { dispatchId: "d2", taskId: "task_d2" },
    ]) {
      rows.r1 = [broken]
      const got = await call(["--force"])
      assert.equal(got.code, 1)
      assert.match(got.sections["루프 상태"][0], /^- FAILED worker 목록을 읽지 못했다: worker-list 의 worker 목록이나 필수 키가 올바르지 않다/)
      assert.deepEqual(got.stopCalls, [])
    }
  })

  test("정리 도중 이 Run 에 새 dispatch 가 생기면 정리 뒤 확인이 잡아 BUSY 다", async () => {
    const got = await call([], { onSweep: () => (rows.r1 = [worker("d9")]) })
    assert.equal(got.code, 3)
    assert.deepEqual(got.sections["남은 일"], [`- task_d9 ${join(repo, "wt", "d9")} 작업 중`])
  })

  test("다른 Run r2 의 살아 있는 worker 와 큐는 Run ID 와 함께 따로 나오고 r1 의 종료를 막지 않는다", async () => {
    register("r2")
    loopJson(["r1", "r2"])
    rows.r2 = [worker("e1")]
    procs = [{ pid: 4501, command: `node /b/merge_queue.ts --repo ${repo} 6` }]
    turn(4501, [6], "r2")
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
    assert.deepEqual(got.sections["다른 Run의 남은 일"], [`- Run r2 task_e1 ${join(repo, "wt", "e1")} 작업 중`, "- Run r2 머지 큐 pid 4501 PR #6"])
    assert.match(got.sections["루프 상태"][0], /^- STOPPED/)
  })

  test("다른 저장소 워크트리의 worker 는 세지 않는다", async () => {
    rows.r1 = [worker("d1", "running", { resource: { worktreeId: "repo::/elsewhere/wt/d1", ownershipState: "owned" } })]
    const got = await call()
    assert.equal(got.code, 0)
    assert.deepEqual(got.sections["남은 일"], ["- 없음"])
  })
})

describe("사용법", () => {
  test("--repo 가 없으면 종료 코드 2 다", async () => {
    const errors: string[] = []
    const write = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string) => {
      errors.push(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      assert.equal(await main([]), 2)
    } finally {
      process.stderr.write = write
    }
    assert.match(errors.join(""), /--repo 가 필요하다/)
  })
})
