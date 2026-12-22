// stalled-workers.ts 의 main 을 테스트 프로세스에서 가짜 orca 와 임시 저장소로 불러 출력 줄과 종료 코드를 본다. Orca 에는 닿지 않는다.
// 가짜 orca 는 workers_by_run(Run 마다의 worker-list 행)으로 답하고, 없는 Run 은 실패로 답한다.

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import type { RunResult, Runner } from "../lib/proc.ts"
import { main as orch } from "../../bin/orch.ts"
import { throughEntry } from "../../tests/helpers/entry-start.ts"
import { inProcess } from "../../tests/helpers/in-process.ts"
import { repoGit, repoTop } from "../../tests/helpers/repo-git.ts"
import { withGitTop } from "../../../../modules/work-board/path.ts"
import { main } from "./stalled-workers.ts"

type Json = Record<string, unknown>

let tmp: string
let repo: string
let env: Record<string, string | undefined>
let workersByRun: Record<string, Json[]> = {}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "stalled-workers-")))
  repo = join(tmp, "repo")
  mkdirSync(join(repo, ".git"), { recursive: true })
  workersByRun = {}
  env = { ORCA: "orca", GIT_CEILING_DIRECTORIES: tmp, ORCH_DIR: undefined, ORCH_OUTPUT: undefined, ORCA_TERMINAL_HANDLE: undefined }
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

const reply = (stdout: unknown, code = 0): RunResult => ({ code, stdout: `${JSON.stringify(stdout)}\n`, stderr: "", timedOut: false })

// worker-list 만 답하는 가짜 orca. 나머지 명령은 저장소 위치를 묻는 git 으로 넘긴다
const fakeOrca =
  (refuse: Runner): Runner =>
  (argv, opts) => {
    if (argv[0] !== "orca") return repoGit(refuse)(argv, opts)
    const run = argv.includes("--run") ? argv[argv.indexOf("--run") + 1] : ""
    const rows = workersByRun[run]
    if (argv[2] === "worker-list" && rows) return reply({ ok: true, result: { workers: rows, page: {} } })
    return reply({ ok: false, error: { code: "runtime_unavailable", message: "offline" } }, 1)
  }

// 파일 하나를 둔 워크트리 폴더. 수정 시각은 지금에서 minutes 분 전이다. git 저장소가 아니라 커밋 시각은 없다
function worktree(name: string, minutes: number): string {
  const path = join(tmp, name)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, "a.txt"), "x")
  const sec = (Date.now() - minutes * 60_000) / 1000
  utimesSync(join(path, "a.txt"), sec, sec)
  return path
}

function row(dispatch: string, path: string, extra: Json = {}): Json {
  return { dispatchId: dispatch, dispatchStatus: "running", agentTerminalHandle: `term_${dispatch}`, resource: { worktreeId: `repo::${path}` }, ...extra }
}

function orca(workers: Record<string, Json[]>): void {
  workersByRun = workers
}

function board(items: Json[]): void {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "board.json"), JSON.stringify({ items }))
}

async function run(...args: string[]) {
  // 보드 위치는 work-board 가 git 으로 찾는다. git 을 띄우지 않고 `.git` 폴더로 정한다
  const done = await inProcess(
    () =>
      withGitTop(
        (cwd) => repoTop(cwd) ?? "",
        () => main(["--repo", repo, ...args]),
      ),
    { env, cwd: tmp, runner: (argv, opts, refuse) => fakeOrca(refuse)(argv, opts) },
  )
  return {
    code: done.code,
    lines: done.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")),
    stderr: done.stderr,
    stdout: done.stdout,
  }
}

describe("stalled-workers", async () => {
  test("오래 움직이지 않은 worker 를 STALLED 로, 움직이는 worker 를 MOVING 으로 내고 3 으로 끝난다", async () => {
    orca({ A: [row("d1", worktree("wt-old", 45)), row("d2", worktree("wt-new", 2)), { ...row("d3", "/none"), dispatchStatus: "completed" }] })
    const got = await run("--run", "A")
    assert.equal(got.code, 3, got.stderr)
    assert.deepEqual(got.lines, [
      ["STALLED", "d1", "idle", "45", "wt-old", "A"],
      ["MOVING", "d2", "-", "2", "wt-new", "A"],
    ])
  })

  test("루프가 적은 화면 기록에 백그라운드 작업 표시가 있으면 오래 그대로여도 MOVING 이다", async () => {
    orca({ A: [row("d1", worktree("wt-bg", 52))] })
    mkdirSync(join(repo, ".orch", "state"), { recursive: true })
    const changedAt = Date.now() - 52 * 60_000
    writeFileSync(join(repo, ".orch", "state", "movement.json"), JSON.stringify({ screens: { d1: { hash: "h", changedAt, background: "1 shell" } } }))
    const got = await run("--run", "A", "--json")
    assert.equal(got.code, 0, got.stderr)
    const [worker] = (JSON.parse(got.stdout) as { workers: Json[] }).workers
    assert.deepEqual([worker.reason, worker.waiting], [null, "백그라운드 작업을 기다린다(1 shell)"])
  })

  test("짧은 출력은 MOVING 을 빼고 STALLED 만 낸다", async () => {
    orca({ A: [row("d1", worktree("wt-old", 45)), row("d2", worktree("wt-new", 2))] })
    env.ORCH_OUTPUT = "short"
    const got = await run("--run", "A")
    assert.equal(got.code, 3, got.stderr)
    assert.deepEqual(got.lines, [["STALLED", "d1", "idle", "45", "wt-old", "A"]])
  })

  test("멈춘 것이 없으면 0 이고, --idle-min 으로 기준을 바꾼다", async () => {
    orca({ A: [row("d1", worktree("wt", 45))] })
    assert.equal((await run("--run", "A", "--idle-min", "60")).code, 0)
    assert.equal((await run("--run", "A", "--idle-min", "0")).code, 0)
  })

  test("liveness 가 exited 면 움직임과 상관없이 exited 다", async () => {
    orca({ A: [row("d1", worktree("wt", 1), { projection: { liveness: { verdict: "exited" } } })] })
    const got = await run("--run", "A")
    assert.equal(got.code, 3)
    assert.deepEqual(got.lines[0].slice(0, 3), ["STALLED", "d1", "exited"])
  })

  test("worker 없는 doing 항목의 끝나지 않은 단계를 STAGE 로 낸다", async () => {
    orca({ A: [row("d1", worktree("wt-live", 1))] })
    board([
      { id: "eval", status: "doing", worktree: "wt-gone", details: [{ text: "평가 결과 확인", done: false }] },
      { id: "busy", status: "doing", worktree: "wt-live", details: [{ text: "구현", done: false }] },
    ])
    const got = await run("--run", "A")
    assert.equal(got.code, 3, got.stderr + got.stdout)
    assert.deepEqual(got.lines.at(-1), ["STAGE", "eval", "wt-gone", "평가 결과 확인"])
    assert.equal(got.lines.filter((line) => line[0] === "STAGE").length, 1)
  })

  test("--json 은 workers, stages, errors 를 한 줄로 낸다", async () => {
    orca({ A: [row("d1", worktree("wt", 45))] })
    const got = await run("--run", "A", "--run", "B", "--json")
    assert.equal(got.code, 1)
    const body = JSON.parse(got.stdout) as { workers: Json[]; stages: Json[]; errors: Json }
    assert.equal(body.workers[0].reason, "idle")
    assert.deepEqual(body.stages, [])
    assert.deepEqual(Object.keys(body.errors), ["B"])
    assert.match(got.stderr, /stalled-workers: B: /)
  })

  test("Run 을 정하지 못하거나 설정과 옵션이 틀리면 2 다", async () => {
    orca({})
    assert.equal((await run()).code, 2)
    assert.equal((await run("--run", "A", "--idle-min", "x")).code, 2)
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ pipeline: { idle_min: -5 } }))
    const got = await run("--run", "A")
    assert.equal(got.code, 2)
    assert.match(got.stderr, /pipeline\.idle_min/)
  })

  test("--run 이 없으면 config.json 의 finish.run 을 쓴다", async () => {
    orca({ R: [row("d1", worktree("wt", 45))] })
    mkdirSync(join(repo, ".orch"))
    writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish: { run: "R" } }))
    const got = await run()
    assert.equal(got.code, 3, got.stderr)
    assert.equal(got.lines[0][5], "R")
  })

  test("진입점은 orch loop stalled 를 stalled-workers.ts 에 같은 인자로 넘긴다", async () => {
    const r = await throughEntry((start) => orch(["loop", "stalled", "--repo", repo, "--run", "A"], start), repo)
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(
      r.started.map((s) => [s.script, s.args.slice(0, 4)]),
      [["loop/stalled-workers.ts", ["--repo", repo, "--run", "A"]]],
    )
  })
})
