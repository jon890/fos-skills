// 새 꼴의 문맥 기본값(lib/coordinator/context.ts)이 「명시 > 문맥 > 설정」 순서로 채우는지 본다. 프로세스를 띄우지 않는다.
// git 은 저장소 위치만 답하는 가짜(tests/helpers/repo-git.ts, .git 폴더와 연결 워크트리 파일), orca 는 함수로 답한다(lib/proc 의 withRun).

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, afterEach, before, beforeEach, describe, test as nodeTest } from "node:test"
import { resolveNew, type Command } from "../commands.ts"
import { contextEnv, contextNote, fillContext } from "./context.ts"
import { registerRun } from "./loop.ts"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"
import { startFolderMove } from "../../../tests/helpers/moved-folder.ts"
import { limitStateWait, stateWaitMs, StateUnavailable } from "../folder-place.ts"

let tmp: string
let main: string
let worktree: string
let outside: string
const saved: Record<string, string | undefined> = {}

// 가짜 orca 의 상태. fakeRun 이 있으면 run-current 에 그 Run 을 낸다. slowOnce 면 첫 호출만 3초 걸린 것으로 본다(그보다 짧은 제한이면 시간 초과)
let fakeRun: string | undefined
let slowOnce = false
let orcaLimits: (number | undefined)[] = []
let refused: string[][] = []

const result = (fields: Partial<RunResult>): RunResult => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...fields })

const refuse: Runner = (argv) => {
  refused.push(argv)
  return result({ code: 127, stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n` })
}

function fakeOrca(argv: string[], opts: RunOptions): RunResult {
  if (argv[1] !== "orchestration" || argv[2] !== "run-current") return refuse(argv)
  orcaLimits.push(opts.timeoutMs)
  if (slowOnce) {
    slowOnce = false
    if ((opts.timeoutMs ?? Infinity) < 3_000) return result({ code: 124, timedOut: true })
  }
  if (!fakeRun) return result({ code: 1, stderr: "no run\n" })
  return result({ stdout: `${JSON.stringify({ ok: true, result: { run: { id: fakeRun } } })}\n` })
}

const runner: Runner = (argv, opts = {}) => (argv[0] === "orca" ? fakeOrca(argv, opts) : repoGit(refuse)(argv, opts))

// 테스트 몸통을 가짜 실행 안에서 부르고, 가짜가 모르는 명령을 띄우려 했으면 실패로 만든다
function test(name: string, body: () => void): void {
  nodeTest(name, () => {
    withRun(runner, body)
    assert.deepEqual(refused, [], "가짜가 답하지 않은 명령을 띄우려 했다")
  })
}

function config(repo: string, finish: Record<string, string>): void {
  mkdirSync(join(repo, ".orch"), { recursive: true })
  writeFileSync(join(repo, ".orch", "config.json"), JSON.stringify({ finish }))
}

function command(argv: string[]): { command: Command; args: string[] } {
  const r = resolveNew(argv)
  assert.ok(!("error" in r), JSON.stringify(r))
  return r as { command: Command; args: string[] }
}

function fill(argv: string[], cwd: string, opts = {}) {
  const { command: c, args } = command(argv)
  return fillContext(c, args, cwd, { orcaTimeoutMs: 2000, ...opts })
}

function filled(argv: string[], cwd: string, opts = {}): { args: string[]; note: string | null; sources: Record<string, string> } {
  const r = fill(argv, cwd, opts)
  assert.ok(!("error" in r), "error" in r ? r.error : "")
  return r as { args: string[]; note: string | null; sources: Record<string, string> }
}

// 저장소는 한 번만 만든다. 테스트마다 .orch 와 다른 저장소만 지운다
before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "orch-context-")))
  main = join(tmp, "repo")
  mkdirSync(join(main, ".git"), { recursive: true })
  worktree = join(tmp, "wt")
  linkedWorktree(main, worktree)
  outside = join(tmp, "outside")
  mkdirSync(outside)
})
after(() => rmSync(tmp, { recursive: true, force: true }))

beforeEach(() => {
  for (const dir of [join(main, ".orch"), join(tmp, "other")]) rmSync(dir, { recursive: true, force: true })
  // 이 맥의 Orca 터미널 환경이 핸들 대조(orca terminal list)를 부르지 않게 지운다. CI 에는 이 값들이 없다
  for (const key of ["ORCA", "ORCH_DIR", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_PANE", "ORCA_PANE_KEY"]) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  fakeRun = "run_ctx"
  slowOnce = false
  orcaLimits = []
  refused = []
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe("채우기", () => {
  test("워크트리 안에서 인자 없이 부르면 주 checkout, run-current, 기본 지시서 폴더를 채운다", () => {
    const r = filled(["loop", "start"], worktree)
    assert.deepEqual(r.args, ["--start", "--repo", main, "--run", "run_ctx", "--specs-dir", join(main, ".orch", "specs")])
    assert.equal(r.note, `orch: 문맥 repo=${main}(작업 폴더) run=run_ctx(run-current) specs-dir=${join(main, ".orch", "specs")}(기본 위치)`)
    assert.equal(contextEnv(r.sources), "repo=cwd run=run-current specs-dir=default")
  })

  test("짧은 출력은 작업 폴더와 run-current 만이면 문맥 줄을 숨기고, 기본 위치처럼 짐작한 값이 있으면 보인다", () => {
    const quiet = filled(["loop", "status"], worktree)
    assert.match(quiet.note ?? "", /\(작업 폴더\)/)
    assert.equal(contextNote(quiet, true), null)
    assert.equal(contextNote(quiet, false), quiet.note)
    const guessed = filled(["loop", "start"], worktree)
    assert.match(contextNote(guessed, true) ?? "", /기본 위치/)
    assert.equal(contextNote(guessed, false), guessed.note)
    assert.equal(contextNote({ args: [], note: null, sources: {} }, true), null)
  })

  test("채운 결과가 같은 값을 명시한 결과와 같다", () => {
    const auto = filled(["loop", "start"], worktree).args
    const given = filled(["loop", "start", "--repo", main, "--run", "run_ctx", "--specs-dir", join(main, ".orch", "specs")], outside).args
    assert.deepEqual([...auto].sort(), [...given].sort())
  })

  test("명시한 값은 그대로 두고 채우지 않는다", () => {
    assert.deepEqual(filled(["loop", "stop", "--run", "mine"], worktree).args, ["--stop", "--repo", main, "--run", "mine"])
    const merge = filled(["queue", "merge", "--finish-arg=--run", "--finish-arg=x", "12"], worktree).args
    assert.ok(!merge.includes("run_ctx"), merge.join(" "))
    const split = filled(["queue", "merge", "--sweep-arg", "--run", "--sweep-arg", "x", "12"], worktree).args
    assert.ok(!split.includes("run_ctx"), split.join(" "))
  })

  test("run-current 가 없으면 설정의 finish.run 과 finish.specs_dir 를 쓴다", () => {
    fakeRun = undefined
    config(main, { run: "run_conf", specs_dir: "docs/specs" })
    const r = filled(["loop", "start"], worktree)
    assert.deepEqual(r.args, ["--start", "--repo", main, "--run", "run_conf", "--specs-dir", join(main, "docs", "specs")])
    assert.match(r.note!, /run=run_conf\(설정\) specs-dir=.*\(설정\)/)
  })

  test("폴더를 옮기는 중에도 orch paths folder 는 설정을 기다리지 않고 저장소만 채우고, 다른 명령은 지금처럼 기다린다", () => {
    config(main, {})
    startFolderMove(main)
    const before = stateWaitMs()
    limitStateWait(40)
    try {
      assert.deepEqual(filled(["paths", "folder"], worktree).args, ["--repo", main, "folder"])
      assert.deepEqual(filled(["paths", "--repo", worktree, "folder"], outside).args, ["--repo", worktree, "folder"])
      assert.throws(() => fill(["paths", "specs"], worktree), StateUnavailable)
      assert.throws(() => fill(["loop", "status"], worktree), StateUnavailable)
    } finally {
      limitStateWait(before)
    }
  })

  test("둘 다 없으면 run 을 채우지 않는다", () => {
    fakeRun = undefined
    assert.deepEqual(filled(["loop", "status"], worktree).args, ["--status", "--repo", main])
    assert.deepEqual(filled(["loop", "stop"], worktree).args, ["--stop", "--repo", main])
  })

  test("명시한 --repo 가 하나면 그 저장소의 설정과 지시서 폴더를 쓴다", () => {
    const other = join(tmp, "other")
    mkdirSync(join(other, ".git"), { recursive: true })
    config(other, { run: "run_other", specs_dir: "s" })
    fakeRun = undefined
    assert.deepEqual(filled(["cleanup", "sweep", "--repo", other], main).args, ["--run", "run_other", "--specs-dir", join(other, "s"), "--repo", other])
    assert.deepEqual(filled(["queue", "merge", "--repo", other, "3"], main).args, ["--run", "run_other", "--repo", other, "3"])
  })

  test("워크트리나 저장소 하위 폴더를 --repo 로 줘도 설정의 상대 지시서 폴더는 주 checkout 기준이다", () => {
    config(main, { specs_dir: "docs/specs" })
    fakeRun = undefined
    mkdirSync(join(main, "sub"), { recursive: true })
    for (const given of [worktree, join(main, "sub")]) {
      const r = filled(["loop", "start", "--repo", given], outside).args
      assert.deepEqual(r, ["--start", "--specs-dir", join(main, "docs", "specs"), "--repo", given], given)
    }
  })

  test("--repo 가 둘 이상인 cleanup sweep 은 지시서 폴더를 채우지 않는다", () => {
    const r = filled(["cleanup", "sweep", "--repo", "a", "--repo", "b"], main).args
    assert.ok(!r.includes("--specs-dir"), r.join(" "))
    assert.equal(r.filter((a) => a === "--repo").length, 2)
  })

  test("loop stop --all 은 run 을, worker launch --worktree 는 repo 를 채우지 않는다", () => {
    assert.deepEqual(filled(["loop", "stop", "--all"], worktree).args, ["--stop", "--repo", main, "--all"])
    assert.deepEqual(filled(["loop", "stop", "--all", "--force"], worktree).args, ["--stop", "--repo", main, "--all", "--force"])
    assert.deepEqual(filled(["worker", "launch", "--worktree", worktree, "--spec", "s"], worktree).args, ["--run", "run_ctx", "--worktree", worktree, "--spec", "s"])
  })

  test("queue overlap 도 워크트리에서 주 checkout 을 채운다", () => {
    assert.deepEqual(filled(["queue", "overlap", "--base", "main", "--head", "HEAD"], worktree).args, ["--repo", main, "--base", "main", "--head", "HEAD"])
  })

  test("worker worktree 의 위치 인자는 repo 의 명시다", () => {
    assert.deepEqual(filled(["worker", "worktree", "/x", "--name", "n"], worktree).args, ["--repo", "/x", "--name", "n"])
  })

  test("doctor 와 loop stalled 는 run-current 가 있어도 run 을 채우지 않는다", () => {
    assert.deepEqual(filled(["doctor"], worktree).args, ["--repo", main])
    assert.deepEqual(filled(["loop", "stalled"], worktree).args, ["--repo", main])
  })

  test("worker send 는 run-current 만 쓰고 설정으로 대신하지 않는다", () => {
    fakeRun = undefined
    config(main, { run: "run_conf" })
    assert.deepEqual(filled(["worker", "send", "--dispatch", "d", "--body", "b"], worktree).args, ["--dispatch", "d", "--body", "b"])
  })

  test("wait 은 루프에 등록된 Run 이면 루프 저장소를 채운다", () => {
    registerRun(main, "run_ctx", null)
    const r = filled(["wait"], worktree)
    assert.deepEqual(r.args, ["--run", "run_ctx", "--loop-repo", main])
    assert.equal(contextEnv(r.sources), "run=run-current loop-repo=registered")
    // ack-lost 는 run 만 채운다
    assert.deepEqual(filled(["wait", "ack-lost", "d1"], worktree).args, ["--run", "run_ctx", "--ack-lost", "d1"])
  })

  test("git 저장소 밖에서는 repo 를 채우지 않는다", () => {
    assert.deepEqual(filled(["loop", "status"], outside).args, ["--status"])
  })

  test("잘못된 config.json 이 있어도 오류가 아니고 설정 출처만 건너뛴다", () => {
    mkdirSync(join(main, ".orch"), { recursive: true })
    writeFileSync(join(main, ".orch", "config.json"), "{broken")
    fakeRun = undefined
    assert.deepEqual(filled(["loop", "status"], worktree).args, ["--status", "--repo", main])
  })

  test("`--` 뒤의 문맥 인자는 명시로 보지 않고 건드리지 않는다", () => {
    const r = filled(["worker", "launch", "--spec", "s", "--", "--repo", "x"], worktree).args
    assert.deepEqual(r, ["--repo", main, "--run", "run_ctx", "--spec", "s", "--", "--repo", "x"])
  })

  test("passthrough 명령은 문맥을 채우지 않는다", () => {
    assert.deepEqual(filled(["slot", "heavy", "--", "make"], worktree).args, ["--", "make"])
  })
})

describe("사용법 오류", () => {
  test("줄여 쓴 문맥 인자는 오류다", () => {
    for (const argv of [
      ["loop", "start", "--re", "x"],
      ["loop", "start", "--ru=x"],
      ["cleanup", "sweep", "--specs", "x"],
    ]) {
      const r = fill(argv, worktree)
      assert.ok("error" in r, argv.join(" "))
      assert.match(r.error, /줄여 쓴 것이다/)
    }
  })

  test("wait 의 run 을 문맥도 설정도 주지 못하면 무엇을 줘야 하는지 알린다", () => {
    fakeRun = undefined
    const r = fill(["wait"], worktree)
    assert.ok("error" in r)
    assert.match(r.error, /--run <Run> 이 필요하다/)
  })

  test("request send 는 run 을 채우지 못해도 오류 없이 --run 을 비운 채 넘어간다", () => {
    fakeRun = undefined
    const r = filled(["request", "send", "--to", "x", "--title", "t", "--body", "b"], worktree)
    assert.ok(!r.args.includes("--run"), r.args.join(" "))
  })

  test("wait 의 run 을 채우지 못하면 Run 을 만들고 루프에 묶는 다음 명령을 저장소 값으로 알린다", () => {
    fakeRun = undefined
    const r = fill(["wait"], worktree)
    assert.ok("error" in r)
    assert.match(r.error, /--run <Run> 이 필요하다/)
    assert.match(r.error, /orca orchestration run-create --objective "<목표 한 문장>"/)
    assert.ok(r.error.includes(`loop start --run <만든 Run> --repo ${main}`), r.error)
    assert.match(r.error, /wait <같은 인자> --run <만든 Run>/)
    assert.doesNotMatch(r.error, /등록된 Run/)
  })

  test("이 저장소 루프에 등록된 Run 이 있으면 그 Run 으로 다시 부르는 명령을 앞에 둔다", () => {
    fakeRun = undefined
    registerRun(main, "run_reg", null)
    const r = fill(["wait"], worktree)
    assert.ok("error" in r)
    const lines = r.error.split("\n")
    assert.match(lines[1], /등록된 Run\(run_reg\).*wait <같은 인자> --run run_reg$/)
    assert.match(lines[2], /run-create/)
  })

  test("run-current 가 제한에 늦으면 어느 명령이든 다시 읽지 않고 설정을 쓴다", () => {
    config(main, { run: "run_conf" })
    for (const [argv, args] of [
      [
        ["loop", "start"],
        ["--start", "--repo", main, "--run", "run_conf", "--specs-dir", join(main, ".orch", "specs")],
      ],
      // 없어진 대기의 --ack 는 더 긴 제한으로 다시 읽게 했다
      [
        ["wait", "--ack", "x"],
        ["--run", "run_conf", "--ack", "x"],
      ],
    ]) {
      slowOnce = true
      orcaLimits = []
      assert.deepEqual(filled(argv, worktree).args, args)
      assert.deepEqual(orcaLimits, [2000])
    }
  })
})
