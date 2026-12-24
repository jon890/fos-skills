// orch-loop.ts 의 메인 넘겨받기, --stop, 잠금 회수를 본다.
// 프로세스를 띄우지 않는다. --start 가 띄우는 루프, --stop 의 신호, 잠금에 적힌 pid 는 가짜 프로세스 표(tests/helpers/loop-host.ts)가 받는다.
// 공유 준비와 도우미는 tests/helpers/loop-harness.ts 에 있다.

import assert from "node:assert/strict"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { tmp, repo, orca, alive, legacyRun, orchFile, write, config, loop, once, jsonl, argsOf, loopState, logText, useLoopHarness, world } from "../../tests/helpers/loop-harness.ts"
import type { Json } from "../../tests/helpers/loop-harness.ts"
import { splitNext } from "../lib/help/next.ts"

useLoopHarness()

describe("--start, --status, --stop", () => {
  test("메인이 끝난 루프는 새 세션이 넘겨받아 자기 명의로 다시 띄운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r1" })
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // r1 의 코디네이터 터미널에는 셸만 남았다. 새 세션 r2 의 터미널은 r2 에 묶였다
    orca({ bound: "r2", runs: [{ id: "r1", coordinator_handle: "t_r1" }], terminals: [{ handle: "t_r1", connected: true }] })
    const taken = await loop(["--run", "r2", "--start"])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^LOOP-STARTED \d+ run=r2$/m)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(world.isAlive(old), false)
    assert.equal(loopState()?.bound_run, "r2")
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
    assert.ok(existsSync(orchFile("state", "loop-runs", "r2.json")))
    assert.equal(existsSync(orchFile("state", "takeover.lock")), false)
    // worker 를 옮기려고 앞 Run 의 worker 목록을 읽었다
    assert.ok(jsonl(join(tmp, "orca-calls.jsonl")).some((argv) => (argv as unknown as string[]).includes("worker-list") && (argv as unknown as string[]).includes("r1")))
    assert.equal((await loop(["--run", "r2", "--stop"], { FAKE_ORCA_CALLER: "r2" })).code, 0)
  })

  test("살아 있는 메인은 사용자 답을 준 명시적 넘겨받기로만 넘기고 앞 메인에게 알린다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r1" })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec((await loop(["--run", "r1", "--start"])).stdout)?.[1])
    orca({ bound: "r2", ...alive("r1") })
    assert.equal((await loop(["--run", "r2", "--start", "--confirmed", "x"])).code, 2)
    const taken = await loop(["--run", "r2", "--start", "--take-over", "--confirmed", "사용자가 넘기라고 했다"])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.equal(world.isAlive(old), false)
    const notice = jsonl(join(tmp, "orca-calls.jsonl"))
      .map((argv) => argv as unknown as string[])
      .find((argv) => {
        const payload = argv.indexOf("--payload")
        return argv[1] === "send" && argv.includes("run:r1") && payload !== -1 && JSON.parse(argv[payload + 1]).kind === "MAIN-TAKEN"
      })
    assert.ok(notice, "앞 메인에게 알리지 않았다")
    assert.match(notice[notice.indexOf("--body") + 1], /사용자가 넘기라고 했다/)
    assert.equal((await loop(["--run", "r2", "--stop"], { FAKE_ORCA_CALLER: "r2" })).code, 0)
  })

  test("명시적 넘겨받기는 살아 있는 배포 전 등록 Run 을 남기고 새 Run 이 메인이 된다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    orca({ bound: "r1" })
    const old = Number(/^LOOP-STARTED (\d+)/m.exec((await loop(["--run", "r1", "--start"])).stdout)?.[1])
    legacyRun("r3")
    orca({ bound: "r2", ...alive("r1", "r3") })
    const taken = await loop(["--run", "r2", "--start", "--take-over", "--confirmed", "넘겨라"])
    assert.equal(taken.code, 0, taken.stdout + taken.stderr)
    assert.match(taken.stdout, /^MAIN-TAKEN r2 from=r1$/m)
    assert.doesNotMatch(taken.stdout, /LOOP-NOT-RUNNING/)
    assert.equal(world.isAlive(old), false)
    assert.ok(existsSync(orchFile("state", "loop-runs", "r3.json")), "r3 의 등록이 지워졌다")
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
    // r2 가 r3 보다 앞에 등록돼 메인이다
    const order = ["r2", "r3"].map((r) => Date.parse(String((JSON.parse(readFileSync(orchFile("state", "loop-runs", `${r}.json`), "utf8")) as Json).registered_at)))
    assert.ok(order[0] < order[1], JSON.stringify(order))
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
  })

  test("메인을 판정하지 못하면 넘겨받지 않고 MAIN-UNKNOWN 과 1 이다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    legacyRun("r1")
    orca({ fail: true })
    const r = await loop(["--run", "r2", "--start"])
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /^MAIN-UNKNOWN /m)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
    assert.ok(existsSync(orchFile("state", "loop-runs", "r1.json")))
  })

  test("--stop --all 은 다른 Run 의 등록이 있으면 멈추지 않고, --force 면 모두 빼고 멈춘다. --all 과 --run 을 함께 주면 2 다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "r1", "--start"])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    legacyRun("r2")
    assert.equal((await loop(["--run", "r1", "--stop", "--all"], { FAKE_ORCA_CALLER: "r1" })).code, 2)
    // r1 에 묶인 세션이어도 r2 의 등록은 지우지 않는다
    const refused = await loop(["--stop", "--all"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(refused.code, 5, refused.stdout + refused.stderr)
    assert.match(refused.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1,r2 caller=r1$`, "m"))
    assert.match(refused.stdout, /^LOOP-STOP-NOTIFY .* request send --to /m)
    assert.equal(world.isAlive(pid), true)
    assert.ok(existsSync(orchFile("state", "loop-runs", "r2.json")))
    assert.equal((await loop(["--force", "--status"])).code, 2)
    const stopped = await loop(["--stop", "--all", "--force"])
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), `LOOP-STOPPED ${pid}`)
    assert.equal(world.isAlive(pid), false)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
  })

  test("그 루프의 Run 에 묶이지 않은 세션의 --stop 은 멈추지도 등록을 지우지도 않고 LOOP-STOP-FOREIGN 과 5 다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "r1", "--start"])
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // 다른 저장소의 코디네이터가 doctor 안내를 복사해 돌린 경우(2026-11-27): 묶이지 않은 세션과 다른 Run 의 세션
    for (const [args, caller, shown] of [
      [["--stop", "--all"], "", "-"],
      [["--stop", "--all"], "other", "other"],
      [["--run", "r1", "--stop"], "other", "other"],
    ] as const) {
      const r = await loop([...args], { FAKE_ORCA_CALLER: caller })
      assert.equal(r.code, 5, r.stdout + r.stderr)
      assert.match(r.stdout, new RegExp(`^LOOP-STOP-FOREIGN ${pid} runs=r1 caller=${shown}$`, "m"))
      assert.match(r.stdout, /^안내: 이 루프는 Run r1 의 것이고 .*--force/m)
      assert.equal(world.isAlive(pid), true)
      assert.ok(existsSync(orchFile("state", "loop-runs", "r1.json")))
    }
    // 짧은 출력에도 알리는 명령이 판정 줄로 남는다
    const brief = await loop(["--stop", "--all"], { FAKE_ORCA_CALLER: "", ORCH_OUTPUT: "short" })
    assert.deepEqual(
      brief.stdout
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[0]),
      ["LOOP-STOP-FOREIGN", "LOOP-STOP-NOTIFY"],
      brief.stdout,
    )
    // Run 없는 세션은 request send 를 부르지 못하므로 그 Run 에 바로 보내는 명령이다
    assert.match(brief.stdout, /^LOOP-STOP-NOTIFY orca orchestration send --to '?run:r1'? --type status /m, brief.stdout)
    // 그 Run 에 묶인 세션은 멈춘다
    const own = await loop(["--stop", "--all"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(own.stdout.trim(), `LOOP-STOPPED ${pid}`, own.stdout + own.stderr)
    assert.equal(world.isAlive(pid), false)
  })

  test("막 뜨는 루프에 이미 등록된 Run 이 합류하면 registered_at 을 새로 쓰고, 다 뜬 루프면 그대로 둔다", async () => {
    const pid = world.loopProcess()
    const old = "2026-01-01T00:00:00.000Z"
    const runFile = orchFile("state", "loop-runs", "r1.json")
    const registeredAt = () => String((JSON.parse(readFileSync(runFile, "utf8")) as Json).registered_at)
    // 잠금은 그 루프가 쥐었는데 loop.json 은 아직 그 루프의 것이 아니다. 뜨는 루프가 앞 루프의 alive_at 이전 등록을 지우는 때다
    write(orchFile("state", "loop.lock"), String(pid))
    write(runFile, JSON.stringify({ run: "r1", specs_dir: null, registered_at: old }))
    const starting = await loop(["--run", "r1", "--start"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(starting.code, 4, starting.stdout + starting.stderr)
    assert.equal(starting.stdout.trim(), `LOOP-RUNNING ${pid} run=r1`)
    assert.ok(Date.parse(registeredAt()) > Date.parse(old), registeredAt())
    const now = new Date().toISOString()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: "r1", runs: ["r1"], repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    write(runFile, JSON.stringify({ run: "r1", specs_dir: null, registered_at: old }))
    assert.equal((await loop(["--run", "r1", "--start"], { FAKE_ORCA_CALLER: "r1" })).code, 4)
    assert.equal(registeredAt(), old)
  })

  test("--stop --run 은 다 읽은 알림 파일과 커서를 지우고, 읽지 않은 줄이 있으면 남긴다", async () => {
    const at = "2026-01-01T00:00:00.000Z"
    for (const run of ["r1", "r2"]) write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
    const row = `${JSON.stringify({ seq: 1, time: at, kind: "REMINDER", pr: null, text: "q" })}\n`
    write(orchFile("state", "loop-events", "r1.jsonl"), row)
    write(orchFile("state", "loop-events", "r1.cursor"), "1\n")
    write(orchFile("state", "loop-events", "r2.jsonl"), row)
    const left = await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(left.code, 0, left.stdout + left.stderr)
    assert.equal(left.stdout.trim(), "LOOP-LEFT - run=r1 runs=r2")
    assert.equal(existsSync(orchFile("state", "loop-events", "r1.jsonl")), true)
    assert.equal(existsSync(orchFile("state", "loop-events", "r1.cursor")), true)
    const stopped = await loop(["--run", "r2", "--stop"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.equal(stopped.stdout.trim(), "LOOP-NOT-RUNNING")
    assert.equal(readFileSync(orchFile("state", "loop-events", "r2.jsonl"), "utf8"), row)
  })

  test("Run 등록을 모르는 옛 루프에는 Run 을 더하지 않고 안내 줄을 내며, 다른 Run 의 --stop --run 은 그 루프를 멈추지 않는다", async () => {
    const pid = world.loopProcess()
    const now = new Date().toISOString()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: "r1", repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = await loop(["--run", "r2", "--start"])
    assert.equal(again.code, 4, again.stdout + again.stderr)
    assert.match(again.stdout, new RegExp(`^LOOP-RUNNING ${pid} run=r1$`, "m"))
    assert.match(again.stdout, /^안내: 이 루프는 Run 등록을 모르는 옛 orch 로 띄운 루프다/m)
    assert.equal(existsSync(orchFile("state", "loop-runs", "r2.json")), false)
    const stop = await loop(["--run", "r2", "--stop"], { FAKE_ORCA_CALLER: "r2" })
    assert.equal(stop.code, 0, stop.stdout + stop.stderr)
    assert.match(stop.stdout, /^LOOP-NOT-REGISTERED run=r2$/m)
    assert.equal(world.isAlive(pid), true)
  })

  test("짧은 출력은 옛 루프 안내 대신 LOOP-LEGACY 판정 줄을 내고 안내 줄을 내지 않는다", async () => {
    const pid = world.loopProcess()
    const now = new Date().toISOString()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: "r1", repo, tick_sec: 300, started_at: now, alive_at: now, last_tick: null, ticks: 0, errors: {} }))
    const again = await loop(["--run", "r2", "--start"], { ORCH_OUTPUT: "short" })
    assert.equal(again.code, 4, again.stdout + again.stderr)
    const lines = again.stdout
      .trim()
      .split("\n")
      .map((line) => splitNext(line))
    assert.deepEqual(
      lines.map((line) => line.head),
      [`LOOP-RUNNING ${pid} run=r1`, `LOOP-LEGACY ${pid} run=r1`],
    )
    assert.match(lines[1].action ?? "", /orch loop stop/, "판정 줄 끝에 할 일을 붙인다")
  })

  test("마지막 Run 의 등록이 사라지면 다음 틱 전에 LOOP-EMPTY 로 끝난다", async () => {
    config({ pipeline: { tick_sec: 1 } })
    // --once 없는 --foreground 를 이 프로세스에서 돌리고, 첫 틱이 loop.json 에 남으면 등록을 지운다
    const running = loop(["--run", "r1", "--foreground"])
    const deadline = Date.now() + 20_000
    while (Number(loopState()?.ticks ?? 0) < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    rmSync(orchFile("state", "loop-runs", "r1.json"))
    const r = await running
    assert.equal(r.code, 0, logText())
    assert.match(logText(), /^LOOP-EMPTY /m)
  })

  test("살아 있는 루프의 잠금이 있으면 --foreground 도 4 다", async () => {
    const pid = world.loopProcess()
    write(orchFile("state", "loop.lock"), String(pid))
    const r = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${pid} run=-`)
    assert.equal(argsOf("sweep").length, 0)
  })

  test("잠금의 pid 가 살아 있어도 루프 프로세스가 아니면 회수하고 돈다", async () => {
    // 죽은 루프의 pid 를 다른 프로세스가 받은 경우다. sleep 의 명령줄에는 orch-loop 가 없다
    const other = world.otherProcess()
    write(orchFile("state", "loop.lock"), String(other))
    const r = await once()
    assert.doesNotMatch(r.stdout, /LOOP-RUNNING/)
    assert.equal(argsOf("sweep").length, 1)
    assert.ok(!existsSync(orchFile("state", "loop.lock")), "잠금을 풀지 않았다")
    // 다른 프로세스에는 손대지 않는다
    assert.equal(world.isAlive(other), true)
  })

  test("잠금의 pid 가 살아 있고 ps 가 실패하면 판정할 수 없어 회수하지 않고 4 다", async () => {
    // ps 가 성공하면 위 테스트처럼 회수되는 프로세스다
    const other = world.otherProcess()
    write(orchFile("state", "loop.lock"), String(other))
    world.failPs = true
    const r = await loop(["--run", "r", "--foreground", "--once"])
    assert.equal(r.code, 4, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-RUNNING ${other} run=-`)
    assert.equal(argsOf("sweep").length, 0)
    assert.equal(readFileSync(orchFile("state", "loop.lock"), "utf8"), String(other), "잠금을 회수했다")
  })

  test("loop.json 의 pid 가 살아 있고 ps 가 실패하면 --stop 은 신호를 보내지 않고 1 이다", async () => {
    const other = world.otherProcess()
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: other, run: "r" }))
    world.failPs = true
    const r = await loop(["--stop"])
    world.failPs = false
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.match(r.stdout.trim(), new RegExp(`^LOOP-STOP-UNKNOWN ${other} `))
    assert.equal(world.isAlive(other), true, "판정하지 못한 프로세스에 신호를 보냈다")
  })

  test("죽은 pid 의 잠금은 회수하고 돈다", async () => {
    const dead = world.otherProcess()
    world.kill(dead)
    write(orchFile("state", "loop.lock"), String(dead))
    await once()
    assert.equal(argsOf("sweep").length, 1)
    assert.ok(!existsSync(orchFile("state", "loop.lock")))
  })

  test("죽은 루프 뒤 명의 확인에서 막힌 --start 는 등록을 그대로 두고, 다음 Run 의 시작을 막지 않는다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: 99_999_999, run: "A", runs: ["A"], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    const fileA = orchFile("state", "loop-runs", "A.json")
    const original = JSON.stringify({ run: "A", specs_dir: null, registered_at: "2026-01-01T00:00:00Z", coordinator_terminal: "t_A" })
    write(fileA, original)
    // A 의 코디네이터 터미널은 끝났다. B 의 터미널이 A 로 --start 하면 명의 확인에서 막힌다
    orca({
      runs: [
        { id: "A", coordinator_handle: "t_A" },
        { id: "B", coordinator_handle: "t_B" },
      ],
      terminals: [{ handle: "t_B", agentIdentity: "claude", connected: true }],
      bound: "B",
    })
    const fenced = await loop(["--run", "A", "--start"], { ORCA_TERMINAL_HANDLE: "t_B" })
    assert.equal(fenced.code, 5, fenced.stdout + fenced.stderr)
    assert.match(fenced.stdout, /^LOOP-START-FENCED A B$/m)
    assert.deepEqual(JSON.parse(readFileSync(fileA, "utf8")), JSON.parse(original))
    // 거절된 터미널이 A 의 것으로 남지 않았으므로 A 는 메인이 아니다. 새 Run C 가 루프를 띄운다
    orca({
      runs: [
        { id: "A", coordinator_handle: "t_A" },
        { id: "C", coordinator_handle: "t_C" },
      ],
      terminals: [{ handle: "t_C", agentIdentity: "claude", connected: true }],
    })
    const started = await loop(["--run", "C", "--start"], { ORCA_TERMINAL_HANDLE: "t_C", FAKE_ORCA_CALLER: "C" })
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(pid > 0, started.stdout)
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
    assert.equal(world.isAlive(pid), false)
  })

  test("등록 잠금에 죽은 pid 가 적혀 있으면 시작과 종료 모두 회수하고 진행한다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const lock = orchFile("state", "loop-runs.lock")
    write(lock, "99999999")
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const pid = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    assert.ok(pid > 0, started.stdout)
    assert.equal(existsSync(lock), false)
    write(lock, "99999999")
    const stopped = await loop(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" })
    assert.equal(stopped.code, 0, stopped.stdout + stopped.stderr)
    assert.match(stopped.stdout, new RegExp(`^LOOP-STOPPED ${pid}$`, "m"))
    assert.equal(existsSync(lock), false)
    assert.equal(world.isAlive(pid), false)
  })
})
