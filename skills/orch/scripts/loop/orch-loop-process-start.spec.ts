// orch-loop.ts 의 --start 를 본다. 띄우기와 합류, 터미널과 Run 의 묶임, bound_run 이다.
// 프로세스를 띄우지 않는다. --start 가 띄우는 루프와 --stop 의 신호는 가짜 프로세스 표(tests/helpers/loop-host.ts)가 받는다.
// 띄운 루프는 잠금을 잡고 loop.json 을 쓴 뒤 틱을 돌지 않는다. 공유 준비와 도우미는 tests/helpers/loop-harness.ts 에 있다.

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { once } from "node:events"
import { createServer } from "node:net"
import { MemoryGit } from "../../../../modules/testkit/git-memory.ts"
import { must } from "../../tests/helpers/loop-tick.ts"
import { sshCommandFor } from "../lib/launch/ssh-agent.ts"
import { mkdirSync } from "node:fs"
import { tmp, repo, orca, alive, legacyRun, orchFile, write, config, loop, jsonl, loopState, useGit, useLoopHarness, world } from "../../tests/helpers/loop-harness.ts"

useLoopHarness()

describe("--start, --status, --stop", () => {
  test("연 세션 기록 잠금을 얻지 못해도 이미 시작한 루프의 종료 코드는 같다", async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    const env = { ORCA_TERMINAL_HANDLE: "t_r1", FAKE_ORCA_CALLER: "r1" }
    const started = await loop(["--run", "r1", "--start"], env)
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const file = orchFile("state", "main-open.json")
    const opened = { terminal: "t_r1", agent: "codex", model: null, opened_at: new Date().toISOString(), agent_seen: true }
    write(file, JSON.stringify(opened))
    write(orchFile("state", "main-open.lock", "owner"), `${process.pid} other-run`)
    let now = Date.now()
    t.mock.method(Date, "now", () => (now += 5_001))
    const running = await loop(["--run", "r1", "--start"], env)
    assert.equal(running.code, 4, running.stdout + running.stderr)
    assert.match(running.stdout, /^MAIN-OPEN-CLEANUP .*잠금을/m)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), opened)
  })

  test("연 세션에서 루프를 시작하거나 다시 시작하면 그 세션의 열기 기록을 지운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const file = orchFile("state", "main-open.json")
    const opened = { terminal: "t_r1", agent: "codex", model: null, opened_at: new Date().toISOString(), agent_seen: true }
    const env = { ORCA_TERMINAL_HANDLE: "t_r1", FAKE_ORCA_CALLER: "r1" }
    write(file, JSON.stringify(opened))
    const started = await loop(["--run", "r1", "--start"], env)
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.ok(!existsSync(file))
    write(file, JSON.stringify(opened))
    const running = await loop(["--run", "r1", "--start"], env)
    assert.equal(running.code, 4, running.stdout + running.stderr)
    assert.ok(!existsSync(file))
  })

  test("다른 탭이 메인이 된 뒤에는 기록을 남기고 기록의 탭이 시작을 거절당하면 지운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const file = orchFile("state", "main-open.json")
    const opened = { terminal: "t_r2", agent: "codex", model: null, opened_at: new Date().toISOString(), agent_seen: false }
    write(file, JSON.stringify(opened))
    const started = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_r1", FAKE_ORCA_CALLER: "r1" })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), opened)
    orca(alive("r1", "r2"))
    const refused = await loop(["--run", "r2", "--start"], { ORCA_TERMINAL_HANDLE: "t_r2", FAKE_ORCA_CALLER: "r2" })
    assert.equal(refused.code, 6, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /^MAIN-EXISTS /m)
    assert.ok(!existsSync(file))
  })

  test("다른 세션이 등록 잠금을 쥐고 있으면 시작 요청은 새 루프나 Run을 만들지 않는다", async () => {
    const lock = orchFile("state", "loop-runs.lock")
    const holder = String(world.otherProcess())
    write(lock, holder)

    const result = await loop(["--run", "r1", "--start"], { ORCH_LOOP_RUNS_LOCK_WAIT_SEC: "0.01" })

    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.equal(result.stdout.trim(), `LOOP-RUNS-BUSY ${lock}`)
    assert.equal(readFileSync(lock, "utf8"), holder)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
    assert.deepEqual(world.spawnedEnv, [])
  })

  test("루프 시작 때 워크트리의 낡은 SSH 소켓을 현재 소켓으로 갱신한다", async (t) => {
    config({ pipeline: { tick_sec: 3600 } })
    // 가짜는 설정 값을 하나씩만 두므로 --replace-all 과 --unset-all 은 값 하나를 쓰고 지우는 꼴로 넘긴다(ssh-agent.spec.ts 와 같다)
    const memory = useGit(new MemoryGit(), (args) => (args.includes("config") ? args.flatMap((a) => (a === "--replace-all" ? [] : a === "--unset-all" ? ["--unset"] : [a])) : args))
    const git = (cwd: string, args: string[]) => must(memory, args, cwd).trim()
    git(repo, ["init", "-q"])
    git(repo, ["commit", "-q", "--allow-empty", "-m", "init"])
    git(repo, ["config", "extensions.worktreeConfig", "true"])
    const worktree = join(tmp, "worker")
    git(repo, ["worktree", "add", "-q", "--detach", worktree])
    const old = join(tmp, "old.sock")
    git(worktree, ["config", "--worktree", "orch.sshAgentSocket", old])
    git(worktree, ["config", "--worktree", "core.sshCommand", sshCommandFor(old)!])

    const current = join(tmp, "new.sock")
    const server = createServer().listen(current)
    t.after(() => server[Symbol.asyncDispose]())
    await once(server, "listening")
    const result = await loop(["--run", "r1", "--start"], { SSH_AUTH_SOCK: current })
    assert.equal(result.code, 0, result.stdout + result.stderr)
    assert.ok(result.stdout.includes(`SSH-SOCKET-UPDATED ${worktree} ${current}`))
    assert.equal(git(worktree, ["config", "--worktree", "--get", "orch.sshAgentSocket"]), current)
    assert.equal(git(worktree, ["config", "--worktree", "--get", "core.sshCommand"]), sshCommandFor(current))
  })

  test("띄우고, 다른 Run 을 더하고, 자기 Run 만 빼고, 마지막 Run 이 빠지면 멈춘다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const match = /^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)
    assert.ok(match, started.stdout)
    const pid = Number(match[1])
    assert.equal(world.isAlive(pid), true)
    const status = await loop(["--status"])
    assert.equal(status.code, 0, status.stdout + status.stderr)
    assert.match(status.stdout, new RegExp(`^LOOP-ALIVE ${pid} run=r1 last_tick=\\S+ alive_at=\\S+ bundle=\\S+$`, "m"))
    assert.equal(
      JSON.parse(readFileSync(orchFile("state", "loop.json"), "utf8")).bundle_version,
      JSON.parse(readFileSync(fileURLToPath(new URL("../../../../.claude-plugin/plugin.json", import.meta.url)), "utf8")).version,
    )
    // 메인이 없는 저장소의 루프에는 묶인 터미널만 합류한다. 띄운 r1 의 터미널로 부른다
    const same = await loop(["--run", "r1", "--start"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    // 메인(r1)이 살아 있으면 다른 Run 은 등록하지 않고 요청 명령을 안내한다(ADR-035)
    orca(alive("r1"))
    const refused = await loop(["--run", "r2", "--start"])
    assert.equal(refused.code, 6, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /^MAIN-EXISTS r1 terminal=t_r1$/m)
    assert.match(refused.stdout, /request send --to/)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
    // 짧은 출력(진입점)에서도 요청 명령과 넘겨받기 명령이 판정 줄로 남는다
    const brief = await loop(["--run", "r2", "--start"], { ORCH_OUTPUT: "short" })
    assert.equal(brief.code, 6)
    assert.deepEqual(
      brief.stdout
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[0]),
      ["MAIN-EXISTS", "MAIN-REQUEST", "TAKEOVER-WITH"],
      brief.stdout,
    )
    const confirm = await loop(["--run", "r2", "--start", "--take-over"])
    assert.equal(confirm.code, 6, confirm.stdout + confirm.stderr)
    assert.match(confirm.stdout, /^TAKEOVER-CONFIRM r1 terminal=t_r1$/m)
    assert.equal(world.isAlive(pid), true)
    legacyRun("r2")
    const shared = await loop(["--stop"])
    assert.equal(shared.code, 1, shared.stdout + shared.stderr)
    assert.match(shared.stdout, new RegExp(`^LOOP-STOP-SHARED ${pid} runs=r1,r2$`, "m"))
    assert.equal(world.isAlive(pid), true)
    const left = await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), `LOOP-LEFT ${pid} run=r1 runs=r2`)
    assert.equal(world.isAlive(pid), true)
    const stopped = await loop(["--run", "r2", "--stop"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(world.isAlive(pid), false)
    assert.ok(!existsSync(orchFile("state", "loop.lock")), "잠금을 풀지 않았다")
    assert.ok(!existsSync(orchFile("state", "loop-runs", "r2.json")))
    const dead = await loop(["--status"])
    assert.equal(dead.code, 1)
    assert.equal(dead.stdout.trim(), `LOOP-DEAD ${repo} pid ${pid} 종료`)
    assert.equal((await loop(["--stop"])).stdout.trim(), "LOOP-NOT-RUNNING")
  })

  test("같은 Run 의 코디네이터가 바뀌면 Run 목록이 옛 터미널을 가리켜도 루프를 다시 띄운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const run = "r1"
    const start = (terminal: string) =>
      loop(["--run", run, "--start"], {
        ORCA_TERMINAL_HANDLE: terminal,
        ORCH_OUTPUT: "short",
      })
    orca({ ...alive(run), bound: run })
    const started = await start("t_r1")
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(loopState()?.pid)
    assert.equal(loopState()?.terminal_handle, "t_r1")

    // 걸리지 않는 표본: 같은 터미널이다
    const same = await start("t_r1")
    assert.equal(same.code, 4, same.stdout + same.stderr)
    assert.equal(same.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)

    // 걸리지 않는 표본: 이 터미널이 묶인 Run 을 읽지 못하면 명의를 확인하지 못해 다시 띄우지 않는다
    orca({ ...alive(run), bound: run, run_details: [], fail_run_current: true })
    const unknown = await start("t_other")
    assert.equal(unknown.code, 4, unknown.stdout + unknown.stderr)
    assert.equal(unknown.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.equal(world.isAlive(pid), true)

    // 걸리는 표본: 계정 전환으로 옛 터미널은 끊겼고 Run 목록은 아직 옛 터미널을 코디네이터로 적는다(메인이 비었다).
    // 새 터미널은 run-use 로 이 Run 에 묶였다. 등록 파일이 이미 바뀌어도 도는 프로세스의 명의는 바뀌지 않는다
    const registration = orchFile("state", "loop-runs", "r1.json")
    const entry = JSON.parse(readFileSync(registration, "utf8"))
    write(registration, JSON.stringify({ ...entry, coordinator_terminal: "t_new" }))
    legacyRun("r2")
    const otherRegistration = orchFile("state", "loop-runs", "r2.json")
    const otherEntry = readFileSync(otherRegistration, "utf8")
    orca({
      bound: run,
      runs: [{ id: run, coordinator_handle: "t_r1" }],
      run_details: [{ id: run, coordinator_handle: "t_new" }],
      terminals: [{ handle: "t_r1", agentIdentity: "claude", connected: false }],
    })

    const restarted = await start("t_new")
    assert.equal(restarted.code, 0, restarted.stdout + restarted.stderr)
    const newPid = Number(loopState()?.pid)
    assert.notEqual(newPid, pid)
    assert.equal(world.isAlive(pid), false)
    assert.equal(world.isAlive(newPid), true)
    assert.equal(loopState()?.terminal_handle, "t_new")
    assert.equal(loopState()?.bound_run, run)
    assert.deepEqual(restarted.stdout.trim().split("\n"), [`LOOP-STOPPED ${pid}`, `LOOP-STARTED ${newPid} run=r1`, "LOOP-RESTARTED-HANDLE t_r1 → t_new"])
    assert.deepEqual(JSON.parse(readFileSync(registration, "utf8")), { ...entry, coordinator_terminal: "t_new" })
    assert.equal(readFileSync(otherRegistration, "utf8"), otherEntry)

    // 걸리는 표본: Run 목록이 다른 Run(r2)을 살아 있는 메인으로 보여도 이 Run 이 주 Run 인 루프면 다시 띄운다
    orca({
      bound: run,
      runs: [
        { id: run, coordinator_handle: "t_new" },
        { id: "r2", coordinator_handle: "t_r2" },
      ],
      run_details: [{ id: run, coordinator_handle: "t_third" }],
      terminals: [
        { handle: "t_new", agentIdentity: "claude", connected: false },
        { handle: "t_r2", agentIdentity: "claude", connected: true },
      ],
    })
    const again = await start("t_third")
    assert.equal(again.code, 0, again.stdout + again.stderr)
    const thirdPid = Number(loopState()?.pid)
    assert.equal(world.isAlive(newPid), false)
    assert.equal(loopState()?.terminal_handle, "t_third")
    assert.match(again.stdout, /^LOOP-RESTARTED-HANDLE t_new → t_third$/m)
    assert.equal(readFileSync(otherRegistration, "utf8"), otherEntry)
    assert.equal(world.isAlive(thirdPid), true)
  })

  test("같은 Run 에 묶였어도 코디네이터가 다른 터미널이면 등록 시각을 그대로 두고 다시 묶는 법을 안내한다", async () => {
    const registration = orchFile("state", "loop-runs", "r1.json")
    const before = JSON.stringify({ run: "r1", specs_dir: null, registered_at: "2026-01-01T00:00:00.000Z", coordinator_terminal: "t_r1" }) + "\n"
    write(registration, before)
    orca({ ...alive("r1"), bound: "r1" })

    const out = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_other", ORCH_OUTPUT: "short" })

    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-OTHER-COORDINATOR r1 terminal=t_r1 /)
    assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
    assert.equal(readFileSync(registration, "utf8"), before)
    assert.equal(loopState(), null)
  })

  test("다른 저장소의 살아 있는 루프에 등록된 Run 으로 시작하면 상태 확인과 새 Run 생성을 안내한다", async () => {
    const other = join(tmp, "other-repo")
    const registration = join(other, ".orch", "state", "loop-runs", "r1.json")
    const before = JSON.stringify({ run: "r1", coordinator_terminal: "t_other" })
    write(registration, before)
    // 저장소 위치만 묻는 git 은 .git 폴더로 저장소를 알아본다(tests/helpers/repo-git.ts)
    mkdirSync(join(other, ".git"), { recursive: true })
    write(join(other, ".orch", "state", "loop.json"), JSON.stringify({ pid: process.pid, alive_at: new Date().toISOString() }))
    orca({
      ...alive("r1"),
      bound: "r1",
      repos: [
        { kind: "git", path: repo },
        { kind: "git", path: other },
      ],
    })

    const out = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_r1", ORCH_DIR: ".orch-local", ORCH_OUTPUT: "short" })

    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-OTHER-REPO r1 /)
    assert.match(out.stdout, /루프가 돌고 있다.*ORCH_DIR= .*\borch(?:\.ts)? loop status --repo .*other-repo/)
    assert.match(out.stdout, /orca orchestration run-create --objective/)
    assert.equal(existsSync(join(repo, ".orch-local", "state", "loop-runs", "r1.json")), false)
    assert.equal(readFileSync(registration, "utf8"), before)
    assert.equal(loopState(), null)
  })

  test("다른 저장소의 죽은 루프에 같은 Run 이 남아 있어도 시작한다", async () => {
    const other = join(tmp, "other-repo")
    const registration = join(other, ".orch", "state", "loop-runs", "r1.json")
    const before = JSON.stringify({ run: "r1", coordinator_terminal: "t_r1" })
    write(registration, before)
    write(join(other, ".orch", "state", "loop.json"), JSON.stringify({ pid: 0, alive_at: new Date().toISOString() }))
    // 저장소 위치만 묻는 git 은 .git 폴더로 저장소를 알아본다(tests/helpers/repo-git.ts)
    mkdirSync(join(other, ".git"), { recursive: true })
    orca({ ...alive("r1"), bound: "r1", repos: [{ kind: "git", path: other }] })

    const out = await loop(["--run", "r1", "--start"], { ORCA_TERMINAL_HANDLE: "t_r1", ORCH_OUTPUT: "short" })

    assert.equal(out.code, 0, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    assert.equal(readFileSync(registration, "utf8"), before)
  })

  test("부른 터미널이 다른 Run 에 묶였으면 띄우지도 등록하지도 않고 LOOP-START-FENCED 와 5 다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "X" })
    const fenced = await loop(["--run", "r1", "--start"])
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED r1 X$/m)
    assert.match(fenced.stdout, /^안내: 이 터미널은 Run X 에 묶여 Run r1 의 질문을 읽지 못한다/m)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
  })

  test("터미널이 어떤 Run 에도 묶이지 않았으면 LOOP-START-UNBOUND 와 run-use 안내, 5 다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ unbound_fenced: true, run_details: [{ id: "r1" }] })
    const out = await loop(["--run", "r1", "--start"])
    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
    assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
    assert.doesNotMatch(out.stdout, /LOOP-START-FENCED/)
    assert.equal(loopState(), null)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
  })

  test("루프 기록의 Run 이 Orca 에서 사라졌으면 새 Run 을 만들고 루프를 시작하는 명령을 낸다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ missing_runs: ["r1"] })
    const state = { pid: 0, bound_run: "r1" }
    write(orchFile("state", "loop.json"), JSON.stringify(state))
    const out = await loop(["--start"], { ORCH_OUTPUT: "short" })
    assert.equal(out.code, 5, out.stdout + out.stderr)
    assert.match(out.stdout, /^LOOP-START-UNBOUND r1\. 다음: .*LOOP-REBIND/m)
    assert.match(out.stdout, /^LOOP-REBIND orca orchestration run-create --objective .* 메인.* && .* loop start --repo /m)
    assert.doesNotMatch(out.stdout, /run-use/)
    assert.deepEqual(loopState(), state)
  })

  test("--run 없이도 등록된 Run 이 있고 메인이 없는데 터미널이 묶이지 않았으면 LOOP-START-UNBOUND 와 주 Run 의 run-use 안내, 5 다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ run_details: [{ id: "r1" }] })
    const at = new Date(Date.now() - 60_000).toISOString()
    legacyRun("r1", at)
    for (const args of [["--start"], ["--run", "r1", "--start"]]) {
      const out = await loop(args)
      assert.equal(out.code, 5, out.stdout + out.stderr)
      assert.match(out.stdout, /^LOOP-START-UNBOUND r1$/m)
      assert.match(out.stdout, /orca orchestration run-use --id r1$/m)
      assert.doesNotMatch(out.stdout, /LOOP-RUNNING|LOOP-STARTED/)
      assert.equal(loopState(), null)
      // 막힌 --start 는 등록 시각을 되돌린다
      assert.equal(JSON.parse(readFileSync(orchFile("state", "loop-runs", "r1.json"), "utf8")).registered_at, at)
    }
  })

  test("메인이 있거나 터미널이 묶였으면 LOOP-START-UNBOUND 로 막지 않는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun("r1")
    // 이미 메인이다: 부른 터미널은 묶이지 않았지만 r1 의 코디네이터가 살아 있다
    orca(alive("r1"))
    const main = await loop(["--run", "r1", "--start"])
    assert.equal(main.code, 0, main.stdout + main.stderr)
    assert.match(main.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    const again = await loop(["--start"])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, /^LOOP-RUNNING \d+ run=r1$/m)
    // 메인이 없어도 r1 에 묶인 터미널이면 지금 흐름이다
    orca({})
    const bound = await loop(["--start"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(bound.code, 4, bound.stdout + bound.stderr)
    assert.doesNotMatch(bound.stdout, /LOOP-START-UNBOUND/)
    assert.equal((await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })).code, 0)
  })

  test("그 Run 에 묶인 터미널이 띄운 루프는 bound_run 을 적고, 다른 Run 은 합류하지 못한다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r1" })
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+) run=r1$/m.exec(started.stdout)?.[1])
    assert.equal(loopState()?.bound_run, "r1")
    // 부른 쪽은 묶이지 않았지만 루프는 r1 에 묶였고 r1 이 메인이다
    orca(alive("r1"))
    const joined = await loop(["--run", "r2", "--start"])
    assert.equal(joined.code, 6, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^MAIN-EXISTS r1 /m)
    assert.equal(world.isAlive(pid), true)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
    assert.equal((await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })).code, 0)
  })

  test("명의 조회가 주입한 시작 대기보다 느려도 띄운 루프는 다시 조회하지 않고 시작한다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    // run-current 가 0.3초 걸리고 시작 대기는 0.2초다
    orca({ bound: "r1", slow_run_current: 0.3 })
    const started = await loop(["--run", "r1", "--start"], { ORCH_LOOP_START_WAIT_SEC: "0.2" })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=r1$/m)
    assert.equal(loopState()?.bound_run, "r1")
    // run-current 는 --start 가 한 번만 불렀다
    assert.equal(jsonl(join(tmp, "orca-calls.jsonl")).filter((argv) => (argv as unknown as string[])[1] === "run-current").length, 1)
    assert.equal((await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })).code, 0)
  })

  test("묶이지 않은 루프는 bound_run 이 null 이고, 등록이 없으면 다른 Run 의 합류를 받는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    assert.equal(loopState()?.bound_run, null)
    // Run 없이 뜬 루프는 성공처럼 보이므로 답을 받을 Run 을 만들고 묶는 다음 명령을 판정 줄로 알린다
    assert.match(started.stdout, /^LOOP-STARTED \d+ run=-\nLOOP-NO-RUN .*run-create --objective .* loop start --run <만든 Run> --repo /m)
    const joined = await loop(["--run", "r2", "--start"])
    assert.equal(joined.code, 0, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-JOINED \d+ run=r2$/m)
    assert.doesNotMatch(joined.stdout, /LOOP-NO-RUN/)
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
  })

  test("bound_run 이 없는 루프(명의를 모른다)에는 합류하지 않고 unknown 으로 알린다", async () => {
    const pid = world.loopProcess()
    const now = new Date().toISOString()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: null, runs: [], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const joined = await loop(["--run", "r2", "--start"])
    assert.equal(joined.code, 5, joined.stdout + joined.stderr)
    assert.match(joined.stdout, /^LOOP-START-FENCED r2 unknown loop$/m)
    assert.match(joined.stdout, /명의를 알 수 없어/)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
    // 이미 등록된 메인 Run 은 전처럼 LOOP-RUNNING 이다
    write(orchFile("state", "loop-runs", "r1.json"), JSON.stringify({ run: "r1", specs_dir: null, registered_at: now }))
    orca(alive("r1"))
    const same = await loop(["--run", "r1", "--start"])
    assert.equal(same.code, 4, same.stdout + same.stderr)
  })
})
