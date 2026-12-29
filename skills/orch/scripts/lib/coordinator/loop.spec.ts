// lib/coordinator/loop.ts 의 생존 판정과 알림 파일, 커서를 임시 orch 루트(ORCH_DIR)로 본다. loop.json 은 테스트가 직접 쓴다.
// 프로세스를 띄우지 않는다. pid 생존(process.kill 신호 0)은 t.mock 으로, ps 와 git 은 lib/proc 의 withRun 으로 답한다.

import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, test } from "node:test"
import type { TestContext } from "node:test"
import { isLoopProcess, loopFile, tickPids, loopStatus, recheckMs, registerRun, readRunEntries, registeredRuns } from "./loop.ts"
import { stateFile } from "../state-layout.ts"
import { withRun } from "../proc.ts"
import type { RunOptions, RunResult, Runner } from "../proc.ts"
import { linkedWorktree, repoGit } from "../../../tests/helpers/repo-git.ts"

let tmp: string
let repo: string
const saved = {
  ORCH_DIR: process.env.ORCH_DIR,
  GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
  ORCH_LOOP_ALIVE_SEC: process.env.ORCH_LOOP_ALIVE_SEC,
}

// 가짜 프로세스 표. pid 마다 ps -o command= 가 낼 명령줄이다. 표에 있는 pid 만 살아 있다.
// 이 프로세스는 loop.json 의 기본 pid 라 루프의 명령줄로 답한다
const OWN_LOOP = `${process.execPath} orch-loop.ts --foreground`
let commands: Map<number, string>
// ps 가 실패하게 한다
let psFails = false
const refused: string[][] = []

const refuse: Runner = (argv) => {
  refused.push(argv)
  return { code: 127, stdout: "", stderr: `테스트는 프로세스를 띄우지 않는다: ${argv.join(" ")}\n`, timedOut: false }
}

// ps 는 표로, git 은 .git 없는 임시 폴더라 저장소 밖으로 답한다(repo-git.ts)
const runner: Runner = (argv: string[], opts: RunOptions = {}): RunResult => {
  if (argv[0] !== "ps") return repoGit(refuse)(argv, opts)
  if (psFails) return { code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false }
  const pid = Number(argv[argv.indexOf("-p") + 1])
  const line = commands.get(pid)
  return line === undefined ? { code: 1, stdout: "", stderr: "", timedOut: false } : { code: 0, stdout: `${line}\n`, stderr: "", timedOut: false }
}

// 표에 있는 pid 와 이 프로세스만 살아 있게 process.kill(pid, 0) 을 바꾼다. 그 밖의 pid 는 ESRCH 다
function fakeProcesses(t: TestContext, table: Record<number, string>): void {
  commands = new Map(Object.entries(table).map(([pid, line]) => [Number(pid), line]))
  if (!commands.has(process.pid)) commands.set(process.pid, OWN_LOOP)
  t.mock.method(process, "kill", (pid: number) => {
    if (commands.has(pid)) return true
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
  })
}

const faked = <T>(action: () => T): T => withRun(runner, action)

beforeEach(() => {
  commands = new Map([[process.pid, OWN_LOOP]])
  psFails = false
  refused.length = 0
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lib-loop-")))
  repo = join(tmp, "repo")
  mkdirSync(repo)
  process.env.ORCH_DIR = join(tmp, "orch")
  // 임시 폴더 위의 git 저장소를 올라가 찾지 않게 막는다
  process.env.GIT_CEILING_DIRECTORIES = tmp
})
afterEach(() => {
  assert.deepEqual(refused, [], "가짜가 답하지 않은 명령을 띄우려 했다")
  rmSync(tmp, { recursive: true, force: true })
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const NOW = Date.parse("2026-10-25T12:00:00.000Z")

test("Run 등록은 코디네이터 터미널을 보존하고 --start 재등록 때 갱신한다", () =>
  faked(() => {
    registerRun(repo, "r", null, false, "term_first")
    registerRun(repo, "r", "specs", false)
    assert.deepEqual(registeredRuns(repo), [{ run: "r", specs_dir: "specs", registered_at: registeredRuns(repo)[0].registered_at, coordinator_terminal: "term_first" }])
    registerRun(repo, "r", null, false, "term_current")
    assert.equal(registeredRuns(repo)[0].coordinator_terminal, "term_current")
  }))

test("등록 폴더가 없으면 빈 목록이고, 등록 시각이 이른 Run 이 앞이다", () =>
  faked(() => {
    assert.deepEqual(readRunEntries(repo), { ok: true, entries: [] })
    assert.deepEqual(registeredRuns(repo), [])
    registerRun(repo, "run_b", null, false, null, "2026-02-01T00:00:00.000Z")
    registerRun(repo, "run_a", null, false, null, "2026-01-01T00:00:00.000Z")
    const read = readRunEntries(repo)
    assert.equal(read.ok, true)
    if (!read.ok) return
    assert.deepEqual(
      read.entries.map((entry) => entry.run),
      ["run_a", "run_b"],
    )
    assert.deepEqual(
      registeredRuns(repo).map((entry) => entry.run),
      ["run_a", "run_b"],
    )
  }))

test("깨진 등록 파일은 빈 등록으로 보지 않고, 기존 조회는 그 파일을 건너뛴다", () =>
  faked(() => {
    registerRun(repo, "run_a", null)
    const folder = String(stateFile(repo, "loop-runs"))
    writeFileSync(join(folder, "broken.json"), "{")
    assert.deepEqual(
      registeredRuns(repo).map((entry) => entry.run),
      ["run_a"],
    )
    assert.deepEqual(readRunEntries(repo), { ok: false })
    for (const name of readdirSync(folder)) unlinkSync(join(folder, name))
    writeFileSync(join(folder, "broken.json"), "{")
    assert.deepEqual(registeredRuns(repo), [])
    assert.deepEqual(readRunEntries(repo), { ok: false })
  }))

test("등록 폴더를 열지 못하면 빈 배열로 두지 않고, 기존 조회는 빈 배열을 유지한다", () =>
  faked(() => {
    registerRun(repo, "run_a", null)
    const folder = String(stateFile(repo, "loop-runs"))
    chmodSync(folder, 0)
    try {
      assert.deepEqual(registeredRuns(repo), [])
      assert.deepEqual(readRunEntries(repo), { ok: false })
    } finally {
      chmodSync(folder, 0o755)
    }
  }))

function ago(seconds: number): string {
  return new Date(NOW - seconds * 1000).toISOString()
}

function writeState(fields: Record<string, unknown>): void {
  const file = String(loopFile(repo))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ pid: process.pid, run: "r", repo, tick_sec: 300, started_at: ago(7200), alive_at: ago(10), last_tick: ago(60), ticks: 1, errors: {}, ...fields }))
}

describe("loopStatus", () => {
  test("틱이 65분 걸려도 alive_at 이 새로우면 살아 있다", () =>
    faked(() => {
      // send-to-worker 가 끝난 dispatch 이어 쓰기를 기다리는 긴 틱이다
      writeState({ alive_at: ago(10), last_tick: ago(65 * 60), tick_sec: 300 })
      const status = loopStatus(repo, NOW)
      assert.equal(status.alive, true, JSON.stringify(status))
    }))

  test("alive_at 이 max(3 × tick_sec, 120) 초보다 오래되면 죽었다", () =>
    faked(() => {
      // tick_sec 10 이면 기준은 120초다. 119초 전은 살아 있고 121초 전은 죽었다
      writeState({ tick_sec: 10, alive_at: ago(119) })
      assert.equal(loopStatus(repo, NOW).alive, true)
      writeState({ tick_sec: 10, alive_at: ago(121) })
      const dead = loopStatus(repo, NOW)
      assert.equal(dead.alive, false)
      assert.ok(!dead.alive && dead.reason === `alive_at ${ago(121)} 이후 응답 없음`, JSON.stringify(dead))
      // tick_sec 300 이면 기준은 900초다
      writeState({ tick_sec: 300, alive_at: ago(899) })
      assert.equal(loopStatus(repo, NOW).alive, true)
    }))

  test("끝난 프로세스의 pid 면 죽었다", (t) =>
    faked(() => {
      fakeProcesses(t, {})
      const pid = 900_424_242
      writeState({ pid, alive_at: ago(1) })
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: `pid ${pid} 종료` })
    }))

  test("alive_at 만 오래됐고 pid 가 살아 있는 루프 프로세스면 recheck 를 붙이고, 루프가 아닌 프로세스면 붙이지 않는다", (t) =>
    faked(() => {
      // 명령줄에 orch-loop 가 든 살아 있는 프로세스다
      const loopPid = 900_424_243
      const other = 900_424_246
      fakeProcesses(t, { [loopPid]: `${process.execPath} -e setInterval(() => {}, 1000) orch-loop`, [other]: "sleep 60" })
      writeState({ pid: loopPid, tick_sec: 10, alive_at: ago(121) })
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: `alive_at ${ago(121)} 이후 응답 없음`, recheck: true })
      // 명령줄에 orch-loop 가 없는 살아 있는 프로세스다
      writeState({ pid: other, tick_sec: 10, alive_at: ago(121) })
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: `alive_at ${ago(121)} 이후 응답 없음` })
    }))

  test("ps 가 실패하면 살아 있는 pid 는 판정할 수 없어(null) recheck 를 붙이고, 죽은 pid 는 루프가 아니다", (t) =>
    faked(() => {
      // 명령줄에 orch-loop 가 없는 살아 있는 프로세스다. ps 가 성공하면 recheck 가 붙지 않는다
      const other = 900_424_244
      fakeProcesses(t, { [other]: "sleep 60" })
      assert.equal(isLoopProcess(other), false)
      psFails = true
      assert.equal(isLoopProcess(other), null)
      assert.equal(isLoopProcess(900_424_245), false)
      writeState({ pid: other, tick_sec: 10, alive_at: ago(121) })
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: `alive_at ${ago(121)} 이후 응답 없음`, recheck: true })
    }))

  test("다른 저장소의 루프가 pid 를 다시 받았으면 이 저장소의 루프가 아니고, 저장소를 알 수 없으면 루프로 본다", (t) =>
    faked(() => {
      const other = join(tmp, "other")
      for (const dir of [other, repo]) mkdirSync(join(dir, ".git"), { recursive: true })
      const command = (args: string) => `node /x/orch-loop.ts ${args} --foreground`
      fakeProcesses(t, { 1001: command(`--repo ${repo} --run r`), 1002: command(`--repo ${other}`), 1003: command("--repo ."), 1004: command(`--repo ${tmp}/none`) })
      const verdicts = [1001, 1002, 1003, 1004].map((pid) => isLoopProcess(pid, { repo, since: Number.NaN }))
      assert.deepEqual(verdicts, [true, false, true, true])
    }))

  test("git 이 저장소를 찾지 못하면 다른 저장소로 보지 않고 루프로 본다. 워크트리의 .git 만 지워졌거나 git 이 잠깐 실패한 때다", (t) => {
    mkdirSync(join(repo, ".git"))
    const [broken, linked] = [join(tmp, "broken"), join(tmp, "linked")]
    mkdirSync(broken)
    linkedWorktree(repo, linked)
    const command = (dir: string) => `node /x/orch-loop.ts --repo ${dir} --foreground`
    fakeProcesses(t, { 1001: command(broken), 1002: command(linked), 1003: command(repo) })
    const judge = (pid: number, own: string) => isLoopProcess(pid, { repo: own, since: Number.NaN })
    assert.equal(
      faked(() => judge(1001, repo)),
      true,
      ".git 이 없는 폴더",
    )
    // git 이 모두 실패한다. 연결된 워크트리의 주 checkout 을 알 수 없다
    const noGit: Runner = (argv, opts) => (argv[0] === "git" ? { code: 128, stdout: "", stderr: "fatal\n", timedOut: false } : runner(argv, opts))
    assert.deepEqual(
      withRun(noGit, () => [judge(1002, repo), judge(1003, linked)]),
      [true, true],
      "git 실패",
    )
  })

  test("루프가 떠 있던 시각보다 늦게 시작한 프로세스는 pid 를 다시 받은 것이라 그 루프가 아니다", (t) =>
    faked(() => {
      const started = "Thu Dec 24 01:00:00 2026"
      fakeProcesses(t, { 1001: `${started} node /x/orch-loop.ts --repo ${repo} --foreground` })
      const at = Date.parse(`${started} UTC`)
      assert.equal(isLoopProcess(1001, { repo, since: at + 1_000 }), true)
      assert.equal(isLoopProcess(1001, { repo, since: at - 3_600_000 }), false)
    }))

  test("잠금보다 늦게 시작한 것으로 보여도 loop.json 의 pid 가 같고 alive_at 이 시작 뒤면 산 루프다. 다른 pid, 시작 전의 alive_at, 다른 저장소는 아니다", (t) =>
    faked(() => {
      const other = join(tmp, "other")
      for (const dir of [other, repo]) mkdirSync(join(dir, ".git"), { recursive: true })
      const started = "Sun Oct 25 10:00:00 2026"
      const at = Date.parse(`${started} UTC`)
      const row = (dir: string) => `${started} node /x/orch-loop.ts --repo ${dir} --foreground`
      fakeProcesses(t, { 1001: row(repo), 1002: row(other) })
      const judge = (pid: number, fields: Record<string, unknown>) => {
        writeState(fields)
        return isLoopProcess(pid, { repo, since: at - 3_600_000 })
      }
      const after = new Date(at + 1_000).toISOString()
      assert.deepEqual(
        [
          judge(1001, { pid: 1001, alive_at: after }),
          judge(1001, { pid: 1003, alive_at: after }),
          judge(1001, { pid: 1001, alive_at: new Date(at - 1_000).toISOString() }),
          judge(1002, { pid: 1002, alive_at: after }),
        ],
        [true, false, false, false],
      )
    }))

  test("앞 루프가 남긴 틱은 이 저장소의 --tick 만 고른다", () =>
    faked(() => {
      const other = join(tmp, "other")
      mkdirSync(other)
      const loop = "node /x/orch-loop.ts --repo"
      const list = [
        `${loop} ${repo} --run r --tick --tick-number 3 --fast`,
        `${loop} ${repo} --run r --foreground`,
        `${loop} ${other} --tick --tick-number 3`,
        `node other.ts --repo ${repo} --tick`,
        `${loop} ${repo} --tick --tick-number 1 --slow`,
      ].map((command, pid) => ({ pid, command }))
      assert.deepEqual(tickPids(list, repo), [0, 4])
    }))

  test("recheckMs 는 ORCH_LOOP_ALIVE_SEC 에 5초를 더하고, 값이 없거나 양수가 아니면 30초에 더한다", () => {
    process.env.ORCH_LOOP_ALIVE_SEC = "0.5"
    assert.equal(recheckMs(), 5_500)
    process.env.ORCH_LOOP_ALIVE_SEC = "0"
    assert.equal(recheckMs(), 35_000)
    delete process.env.ORCH_LOOP_ALIVE_SEC
    assert.equal(recheckMs(), 35_000)
  })

  test("loop.json 이 없거나 깨졌으면 죽었고 이유는 없음이다", () =>
    faked(() => {
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: "없음" })
      writeState({})
      writeFileSync(String(loopFile(repo)), "{깨짐")
      assert.deepEqual(loopStatus(repo, NOW), { alive: false, reason: "없음" })
    }))
})
