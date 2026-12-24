// orch-loop.ts 에서 여러 세션의 --start 와 --stop 이 함께 도는 경합을 본다. 잠금을 잡은 뒤 상태를 다시 보는지 같은 우리 코드의 판단만 본다.
// 프로세스를 띄우지 않는다(사용자 결정 2026-12-14). 세션들은 loop-harness.ts 의 sessions 로 한 호출 안에서 함께 돌고,
// 띄운 루프와 신호는 가짜 프로세스 표(tests/helpers/loop-host.ts)가 받는다. 끼어드는 차례는 잠금 대기 주입(lifecycle.ts 의 withLockWait)과
// 루프 시작 미루기(world.holdStart)로 정한다. 잠금 파일을 만드는 원자성은 운영체제가 맡는다고 본다.
// 경합이 아닌 시작과 멈춤은 orch-loop-process-start.spec.ts 와 orch-loop-process-stop.spec.ts 가 본다.

import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, test } from "node:test"
import { lockFile } from "../lib/coordinator/loop.ts"
import { releaseLock } from "../lib/coordinator/loop-lock.ts"
import { alive, config, loop, loopState, orca, orchFile, repo, sessions, useLoopHarness, world, write } from "../../tests/helpers/loop-harness.ts"
import { withLockWait } from "./lifecycle.ts"

useLoopHarness()

async function until(ready: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!ready()) {
    assert.ok(Date.now() < deadline, label)
    await sleep(5)
  }
}

describe("여러 Run 의 --start", () => {
  // 루프에 Run 을 등록한다. registered_at 이 이른 Run 이 주 Run 이다
  function register(run: string, at: string): void {
    write(orchFile("state", "loop-runs", `${run}.json`), JSON.stringify({ run, specs_dir: null, registered_at: at }))
  }

  // 두 세션이 모두 살아 있고, 두 Run 모두 죽은 루프에 등록돼 있었다. 같은 LOOP-DEAD 로 깨어난 경우다
  function deadLoop(): void {
    config({ pipeline: { tick_sec: 3600 } })
    orca(alive("A", "B"))
    write(orchFile("state", "loop.json"), JSON.stringify({ pid: 99_999_999, run: "A", runs: ["A", "B"], alive_at: new Date(Date.now() - 600_000).toISOString() }))
    register("A", "2026-01-01T00:00:00Z")
    register("B", "2026-01-02T00:00:00Z")
  }

  // 두 --start 의 출력이 한 루프의 시작과 합류이고, 두 Run 의 등록이 남았다
  function oneLoopForBoth(stdout: string): void {
    const pid = Number(loopState()?.pid)
    const lines = stdout
      .split("\n")
      .filter((line) => /^LOOP-(STARTED|JOINED) /.test(line))
      .sort()
    assert.equal(lines.length, 2, stdout)
    assert.match(lines.join("\n"), new RegExp(`^LOOP-JOINED ${pid} run=[AB]\nLOOP-STARTED ${pid} run=[AB]$`), stdout)
    assert.doesNotMatch(stdout, /MAIN-EXISTS/)
    assert.ok(existsSync(orchFile("state", "loop-runs", "A.json")), "A 의 등록이 지워졌다")
    assert.ok(existsSync(orchFile("state", "loop-runs", "B.json")), "B 의 등록이 지워졌다")
  }

  test("죽은 루프 뒤 두 세션이 동시에 루프를 띄우면 잠금에 진 쪽이 이긴 루프에 합류해 둘 다 0 이다", async () => {
    deadLoop()
    // 두 --start 가 모두 자식을 띄운 뒤에 자식들이 잠금을 다툰다
    world.holdStart()
    const codes: number[] = []
    const r = await sessions(async (session) => {
      const a = session(["--run", "A", "--start"])
      const b = session(["--run", "B", "--start"])
      await until(() => world.spawnedEnv.length === 2, "두 세션이 모두 루프를 띄우지 않았다")
      world.releaseStart()
      codes.push(...(await Promise.all([a, b])))
    })
    assert.deepEqual(codes, [0, 0], r.stdout + r.stderr)
    // 진 자식은 4 로 끝나 표에서 죽었다. 살아 있는 루프는 하나다
    assert.equal(world.spawnedEnv.filter(({ pid }) => world.isAlive(pid)).length, 1)
    oneLoopForBoth(r.stdout)
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
  })

  test("B 가 죽은 루프를 본 뒤 멈춘 사이 A 의 루프가 뜨고 앞 등록을 정리해도, B 는 등록을 잃지 않고 그 루프에 합류한다", async () => {
    deadLoop()
    // B 를 넘겨받기 잠금 앞에서 세운다. 다른 세션이 쥔 것처럼 살아 있는 pid 를 적어 둔다
    const takeover = orchFile("state", "takeover.lock")
    write(takeover, String(world.otherProcess()))
    const codes: Record<string, number> = {}
    let heldB = false
    const r = await sessions(async (session) => {
      await withLockWait(
        async (lock) => {
          if (String(lock) !== takeover || heldB) return
          heldB = true
          // B 가 기다리는 사이 A 가 처음부터 끝까지 시작한다. 뜬 루프는 앞 루프의 alive_at 이전 등록을 지운다
          rmSync(takeover)
          codes.A = await session(["--run", "A", "--start"])
        },
        async () => {
          codes.B = await session(["--run", "B", "--start"])
        },
      )
    })
    assert.ok(heldB, "B 가 넘겨받기 잠금 앞에서 멈추지 않았다")
    assert.deepEqual(codes, { A: 0, B: 0 }, r.stdout + r.stderr)
    // A 가 띄운 뒤에 B 가 합류했다. run= 은 주 Run(등록이 이른 Run)이다
    assert.match(r.stdout, /^LOOP-STARTED \d+ run=[AB]\nLOOP-JOINED \d+ run=B$/m)
    oneLoopForBoth(r.stdout)
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
  })
})

describe("마지막 Run 의 --stop 과 다른 Run 의 --start 경쟁", () => {
  test("종료가 등록 잠금을 쥔 동안 r2 의 --start 는 기다렸다가, 잠금을 잡은 뒤 루프가 끝난 것을 보고 새 루프를 띄운다", async () => {
    config({ pipeline: { tick_sec: 3600 } })
    const started = await loop(["--run", "r1", "--start"])
    assert.equal(started.code, 0, started.stdout + started.stderr)
    const old = Number(/^LOOP-STARTED (\d+)/m.exec(started.stdout)?.[1])
    // 옛 루프가 TERM 을 받고도 바로 끝나지 않는다. 그동안 종료는 등록을 뺀 채 등록 잠금을 쥐고 기다린다
    world.entries.get(old)!.ignoreTerm = true
    const runsLock = orchFile("state", "loop-runs.lock")
    const codes: Record<string, number> = {}
    let waited = 0
    const r = await sessions(async (session) => {
      const stopping = session(["--run", "r1", "--stop"], { FAKE_ORCA_CALLER: "r1" }).then((code) => (codes.stop = code))
      await until(() => world.signals(old).includes("SIGTERM"), "종료가 옛 루프에 TERM 을 보내지 않았다")
      assert.equal(existsSync(orchFile("state", "loop-runs", "r1.json")), false, "멈춘 자리가 등록 해제 뒤가 아니다")
      assert.ok(existsSync(runsLock), "종료가 등록 잠금을 쥐지 않았다")
      const starting = withLockWait(
        async (lock) => {
          if (String(lock) === runsLock) waited++
        },
        () => session(["--run", "r2", "--start"]),
      ).then((code) => (codes.start = code))
      // r2 가 도는 옛 루프를 보고 등록 잠금 앞에서 기다린다. 잠금이 없으면 이 사이 꺼질 루프에 합류한다
      await until(() => waited >= 2, "r2 가 등록 잠금을 기다리지 않았다")
      assert.equal(codes.start, undefined)
      // 옛 루프가 끝난다. 실제 루프의 exit 처리기처럼 자기 잠금을 지운다
      world.kill(old)
      releaseLock(lockFile(repo), old)
      await Promise.all([stopping, starting])
    })
    assert.deepEqual(codes, { stop: 0, start: 0 }, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^LOOP-STOPPED ${old}$`, "m"))
    assert.match(r.stdout, /^LOOP-STARTED \d+ run=r2$/m)
    assert.doesNotMatch(r.stdout, /LOOP-JOINED/)
    const pid = Number(loopState()?.pid)
    assert.notEqual(pid, old)
    assert.ok(world.isAlive(pid))
    assert.ok(existsSync(orchFile("state", "loop-runs", "r2.json")), "살아 있는 루프에 r2 등록이 없다")
    assert.equal(existsSync(runsLock), false)
    assert.equal((await loop(["--stop", "--all", "--force"])).code, 0)
  })
})
