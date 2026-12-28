// 멈춘 루프의 pid 를 다른 프로세스가 다시 받았을 때 orch-loop.ts 의 --status, --start, --stop 이 그 프로세스를 루프로 보지 않는지 본다.
// 프로세스를 띄우지 않는다. pid 와 ps 는 가짜 프로세스 표(tests/helpers/loop-host.ts)가 받고, 공유 준비는 tests/helpers/loop-harness.ts 에 있다.

import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { describe, test } from "node:test"
import { config, loop, orca, orchFile, repo, tmp, useLoopHarness, world, write } from "../../tests/helpers/loop-harness.ts"
import { isLoopProcess } from "../lib/coordinator/loop.ts"
import { withRun, type Runner } from "../lib/proc.ts"

useLoopHarness()

// 가짜 프로세스 표의 lstart 와 같은 시각이다. 루프가 그보다 늦게 시작한 것으로 보이지 않게 한다
const STARTED = "2026-12-14T00:00:00.000Z"

// 방금까지 alive_at 을 쓴 루프의 loop.json 을 둔다. 루프를 멈춘 직후의 파일도 이 꼴이다
function loopJson(pid: number, aliveAt = new Date().toISOString()): void {
  write(orchFile("state", "loop.json"), JSON.stringify({ pid, run: "r1", repo, tick_sec: 3600, started_at: STARTED, alive_at: aliveAt }))
}

// 명령줄이 command 인 살아 있는 프로세스
function processWith(command: string): number {
  const pid = world.otherProcess()
  world.entries.get(pid)!.command = command
  return pid
}

const cleanupSweep = () => processWith("node /x/skills/orch/scripts/cleanup/cleanup-sweep.ts --repo /x/other")

function otherRepoLoop(): number {
  const other = join(tmp, "other")
  for (const dir of [repo, other]) mkdirSync(join(dir, ".git"), { recursive: true })
  return processWith(`node /x/orch-loop.ts --repo ${other} --foreground`)
}

const status = () => loop(["--status"])

describe("다시 쓰인 pid 의 루프 생존 판정", () => {
  test("다른 프로그램이 pid 를 다시 받았으면 alive_at 이 새것이어도 죽었다고 내고 이유를 적는다", async () => {
    const pid = cleanupSweep()
    loopJson(pid)
    const r = await status()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-DEAD ${repo} pid ${pid} 를 다른 프로그램이 쓴다`)
  })

  test("다른 저장소의 루프가 pid 를 다시 받았으면 이 저장소의 루프는 죽었다", async () => {
    const pid = otherRepoLoop()
    loopJson(pid)
    const r = await status()
    assert.equal(r.code, 1, r.stdout + r.stderr)
    assert.equal(r.stdout.trim(), `LOOP-DEAD ${repo} pid ${pid} 를 다른 프로그램이 쓴다`)
  })

  test("ps 가 실패하면 켜져 있다고 보고, 그 답은 기억하지 않아 ps 가 되면 다시 판정한다", async () => {
    loopJson(cleanupSweep())
    world.failPs = true
    const unknown = await status()
    assert.equal(unknown.code, 0, unknown.stdout + unknown.stderr)
    assert.match(unknown.stdout, /^LOOP-ALIVE /)
    world.failPs = false
    assert.equal((await status()).code, 1)
  })

  test("이 저장소의 루프는 켜져 있다고 내고, loop.json 이 그대로면 ps 를 다시 부르지 않는다", async (t) => {
    const pid = processWith(`node /x/orch-loop.ts --repo ${repo} --foreground`)
    const ps = t.mock.method(world, "ps")
    loopJson(pid, "2099-01-01T00:00:00.000Z")
    for (let n = 0; n < 2; n++) {
      const r = await status()
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.match(r.stdout, new RegExp(`^LOOP-ALIVE ${pid} `))
    }
    assert.equal(ps.mock.callCount(), 1)
    // 루프가 alive_at 을 새로 쓰면 다시 묻는다
    loopJson(pid, "2099-01-01T00:00:30.000Z")
    await status()
    assert.equal(ps.mock.callCount(), 2)
  })

  test("COLUMNS 를 내보낸 셸에서도 ps 가 명령줄을 자르지 않아 루프를 다른 프로그램으로 보지 않는다", () => {
    // 부른 쪽이 COLUMNS 를 지우지 않으면 셸의 값(20)으로 잘라 답한다
    const narrowPs: Runner = (_argv, opts = {}) => {
      const columns = opts.env && "COLUMNS" in opts.env ? opts.env.COLUMNS : "20"
      const line = "/usr/local/bin/node /x/skills/orch/scripts/loop/orch-loop.ts --foreground"
      return { code: 0, stdout: `${columns ? line.slice(0, Number(columns)) : line}\n`, stderr: "", timedOut: false }
    }
    assert.equal(
      withRun(narrowPs, () => isLoopProcess(process.pid)),
      true,
    )
  })

  for (const [holder, reuse] of [
    ["다른 프로그램이", cleanupSweep],
    ["다른 저장소의 루프가", otherRepoLoop],
  ] as const) {
    test(`${holder} pid 를 받았으면 --start 는 이미 켜져 있다고 끝내지 않고 새 루프를 띄우며 그 프로세스를 두고 간다`, async () => {
      config({ pipeline: { tick_sec: 3600 } })
      orca({ bound: "r1" })
      const other = reuse()
      loopJson(other)
      write(orchFile("state", "loop.lock"), String(other))
      const r = await loop(["--run", "r1", "--start"])
      assert.equal(r.code, 0, r.stdout + r.stderr)
      const pid = Number(/^LOOP-STARTED (\d+) run=r1$/m.exec(r.stdout)?.[1])
      assert.ok(pid > 0 && pid !== other, r.stdout)
      assert.doesNotMatch(r.stdout, /LOOP-RUNNING/)
      assert.deepEqual(world.signals(other), [])
    })

    test(`${holder} pid 를 받았으면 --stop 은 루프가 없다고 내고 그 프로세스에 신호를 보내지 않는다`, async () => {
      const other = reuse()
      loopJson(other)
      write(orchFile("state", "loop.lock"), String(other))
      const r = await loop(["--stop"])
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.equal(r.stdout.trim(), "LOOP-NOT-RUNNING")
      assert.deepEqual(world.signals(other), [])
      assert.equal(world.isAlive(other), true)
    })
  }
})
