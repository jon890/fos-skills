// lib/owner-lock.ts: 쥔 프로세스가 살아 있으면 오래된 잠금도 넘겨받지 않고, 죽었으면 회수한다. 회수 경합에서 새 주인의 잠금을 옮기지 않는다.
// 프로세스를 띄우지 않는다. 살아 있는 주인은 process.kill(pid, 0) 을 t.mock 으로 성공시켜 만든다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { TestContext } from "node:test"
import { OwnerLockBusy, peek, reclaimDead, withOwnerLock } from "./owner-lock.ts"
import { withPidTable } from "./process.ts"
import { withRun } from "./proc.ts"
import { ownerHeld } from "../../tests/fixtures/old-loop-lock.ts"

function dir(t: TestContext): string {
  const made = mkdtempSync(join(tmpdir(), "owner-lock-"))
  t.after(() => rmSync(made, { recursive: true, force: true }))
  return made
}

// 그 owner 로 잡힌 잠금 디렉터리를 만든다
function plant(lock: string, owner: string): void {
  mkdirSync(lock)
  writeFileSync(join(lock, "owner"), owner)
}

test("잡고 일한 뒤 내 잠금만 지운다", (t) => {
  const base = dir(t)
  const lock = join(base, "a.lock")
  assert.equal(
    withOwnerLock(lock, () => readFileSync(join(lock, "owner"), "utf8").startsWith(`${process.pid} `)),
    true,
  )
  assert.deepEqual(readdirSync(base), [])
})

test("쥔 프로세스가 살아 있으면 수정 시각이 오래돼도 넘겨받지 않는다", (t) => {
  // 살아 있는 주인 pid 다. 이 pid 에 보내는 생존 확인(신호 0)만 성공시키고 나머지는 실제 process.kill 로 보낸다
  const live = 900_424_242
  const real = process.kill.bind(process)
  const kill = t.mock.method(process, "kill", (pid: number, signal?: string | number) => (pid === live ? true : real(pid, signal)))
  const lock = join(dir(t), "a.lock")
  plant(lock, `${live} live-token`)
  const old = new Date(Date.now() - 120_000)
  utimesSync(lock, old, old)
  // ps 로 시작 시각을 읽지 못해도 주인으로 본다
  const noPs = () => ({ code: 1, stdout: "", stderr: "ps: 실패\n", timedOut: false })
  withRun(noPs, () => assert.throws(() => withOwnerLock(lock, () => "ran", { waitMs: 200 }), OwnerLockBusy))
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), `${live} live-token`)
  assert.ok(
    kill.mock.calls.some((call) => call.arguments[0] === live && call.arguments[1] === 0),
    "주인의 생존을 확인하지 않았다",
  )
})

test("쥔 프로세스가 죽었거나 깨졌거나 옛 파일 잠금이면 회수한다", (t) => {
  const base = dir(t)
  plant(join(base, "dead.lock"), "99999999 dead-token")
  mkdirSync(join(base, "broken.lock"))
  writeFileSync(join(base, "legacy.lock"), "12345-abcdef")
  for (const name of ["dead.lock", "broken.lock", "legacy.lock"]) {
    assert.equal(
      withOwnerLock(join(base, name), () => "ran", { waitMs: 200 }),
      "ran",
      name,
    )
    assert.equal(existsSync(join(base, name)), false, name)
  }
})

// 리뷰의 순서: A 와 B 가 같은 죽은 잠금을 읽고, B 가 먼저 회수해 일하는 동안 A 가 회수를 이어 가고, C 가 잡으려 한다
test("같은 죽은 잠금을 늦게 회수하는 쪽은 새 주인의 잠금을 옮기지 못하고, 세 번째 호출도 들어오지 못한다", (t) => {
  const lock = join(dir(t), "a.lock")
  plant(lock, "99999999 dead-token")
  const seenByA = peek(lock)!
  const inside = withOwnerLock(
    lock,
    () => {
      // B 가 일하는 중이다. A 가 처음 본 죽은 잠금으로 회수를 이어 간다
      const moved = reclaimDead(lock, seenByA)
      const owner = readFileSync(join(lock, "owner"), "utf8")
      // C 는 B 가 쥔 동안 잡지 못한다
      let third = "entered"
      try {
        withOwnerLock(lock, () => null, { waitMs: 200 })
      } catch (e) {
        third = e instanceof OwnerLockBusy ? "busy" : String(e)
      }
      return { moved, owner, third }
    },
    { waitMs: 200 },
  )
  assert.equal(inside.moved, false)
  assert.match(inside.owner, new RegExp(`^${process.pid} `))
  assert.equal(inside.third, "busy")
})

test("한 시간 넘게 남은 죽은 잠금도 묘비는 회수한 시각부터 세어, 늦은 회수가 새 주인의 잠금을 옮기지 못한다", (t) => {
  const lock = join(dir(t), "a.lock")
  plant(lock, "99999999 dead-token")
  const old = new Date(Date.now() - 61 * 60 * 1000)
  utimesSync(lock, old, old)
  const seenByA = peek(lock)!
  const inside = withOwnerLock(
    lock,
    () => {
      const moved = reclaimDead(lock, seenByA)
      let third = "entered"
      try {
        withOwnerLock(lock, () => null, { waitMs: 200 })
      } catch (e) {
        third = e instanceof OwnerLockBusy ? "busy" : String(e)
      }
      return { moved, third }
    },
    { waitMs: 200 },
  )
  assert.deepEqual(inside, { moved: false, third: "busy" })
})

test("일이 Promise 면 끝날 때까지 쥐고, 실패해도 놓는다", async (t) => {
  const lock = join(dir(t), "a.lock")
  let finish = () => {}
  const working = withOwnerLock(
    lock,
    () =>
      new Promise<string>((resolve) => {
        finish = () => resolve("ran")
      }),
  )
  await Promise.resolve()
  assert.throws(() => withOwnerLock(lock, () => "남의 일", { waitMs: 0 }), OwnerLockBusy)
  finish()
  assert.equal(await working, "ran")
  assert.equal(existsSync(lock), false)
  await assert.rejects(
    withOwnerLock(lock, () => Promise.reject(new Error("실패"))),
    /실패/,
  )
  assert.equal(existsSync(lock), false)
})

test("쥔 프로세스가 죽어도 함께 적은 자식이 살아 있으면 회수하지 않고, 자식이 끝나거나 pid 가 다시 쓰였으면 회수한다", (t) => {
  const lock = join(dir(t), "a.lock")
  const [DEAD, CHILD] = [900424305, 900424306]
  const child = withOwnerLock(lock, (shareWith) => {
    shareWith(CHILD)
    return readFileSync(join(lock, "child"), "utf8")
  })
  assert.match(child, new RegExp(`^${CHILD} \\d{13}$`))
  assert.equal(existsSync(lock), false)
  const live = new Set([process.pid, CHILD])
  const signal = (pid: number) => {
    if (!live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
  }
  const take = () => withOwnerLock(lock, () => "ran", { waitMs: 0 })
  withPidTable({ signal }, () => {
    plant(lock, `${DEAD} ${Date.now()}-token`)
    writeFileSync(join(lock, "child"), child)
    assert.throws(take, OwnerLockBusy)
    live.delete(CHILD)
    assert.equal(take(), "ran")
  })
  // 거두지 않은 좀비는 신호 0 에 답해도 끝난 것이다. 주인도 자식도 같게 본다
  const root = dir(t)
  const state = (pid: number, letter: string) => {
    mkdirSync(join(root, "proc", String(pid)), { recursive: true })
    writeFileSync(join(root, "proc", String(pid), "stat"), `${pid} (docker) ${letter} 1 2 3`)
  }
  const saved = process.env.ORCH_MEMORY_ROOT
  process.env.ORCH_MEMORY_ROOT = root
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MEMORY_ROOT
    else process.env.ORCH_MEMORY_ROOT = saved
  })
  live.add(CHILD).add(DEAD)
  withPidTable({ signal }, () => {
    plant(lock, `${DEAD} ${Date.now()}-token`)
    writeFileSync(join(lock, "child"), child)
    for (const [owner, command] of ["SS", "SZ", "ZS"]) {
      state(DEAD, owner)
      state(CHILD, command)
      assert.throws(take, OwnerLockBusy, `${owner}${command}`)
    }
    state(DEAD, "Z")
    state(CHILD, "Z")
    assert.equal(take(), "ran")
  })
  live.delete(DEAD)
  state(CHILD, "S")
  // 자식을 적은 지 한 시간 뒤에 시작한 프로세스는 pid 를 물려받은 것이다. 시작 시각을 읽지 못하면 같은 프로세스로 본다
  live.add(CHILD)
  const wrote = Date.now() - 3 * HOUR
  const lstart = (at: number) => new Date(at).toString().replace(/^(\w+ \w+) 0?(\d+) (\d{4}) ([\d:]+).*$/, "$1 $2 $4 $3")
  for (const [started, result] of [
    [lstart(wrote + HOUR), "ran"],
    [lstart(wrote), null],
    ["", null],
  ] as const) {
    plant(lock, `${DEAD} ${wrote}-token`)
    writeFileSync(join(lock, "child"), `${CHILD} ${wrote}`)
    const ps = () => ({ code: started ? 0 : 1, stdout: started, stderr: "", timedOut: false })
    withPidTable({ signal }, () => withRun(ps, () => (result === null ? assert.throws(take, OwnerLockBusy) : assert.equal(take(), result))))
    rmSync(lock, { recursive: true, force: true })
  }
})

test("일하는 동안 남이 바꾼 잠금은 놓을 때 지우지 않는다", (t) => {
  const lock = join(dir(t), "a.lock")
  withOwnerLock(lock, () => writeFileSync(join(lock, "owner"), `${process.pid} other-token`))
  assert.equal(readFileSync(join(lock, "owner"), "utf8"), `${process.pid} other-token`)
})

// pid 는 모두 살아 있고 그 시작 시각이 startedAt 인 프로세스 표에서 돈다. ps 를 부른 횟수를 낸다
function started<T>(startedAt: number, action: () => T): { value: T; asked: number } {
  let asked = 0
  // ps 의 lstart 는 TZ=UTC0 에서 `Thu Dec 24 01:02:03 2026` 꼴이다
  const [day, date, month, year, time] = new Date(startedAt).toUTCString().replace(",", "").split(" ")
  const lstart = `${day} ${month} ${date} ${time} ${year}\n`
  const value = withPidTable({ signal: () => {} }, () =>
    withRun(() => {
      asked++
      return { code: 0, stdout: lstart, stderr: "", timedOut: false }
    }, action),
  )
  return { value, asked }
}

const HOUR = 3_600_000

test("쥔 프로세스가 죽고 그 pid 를 다른 프로세스가 다시 받았으면 옛 꼴과 새 꼴 잠금을 모두 회수한다", (t) => {
  const base = dir(t)
  const old = new Date(Date.now() - 2 * HOUR)
  for (const [name, owner] of [
    ["old.lock", "424301 old-token"],
    ["new.lock", `424302 ${old.getTime() - HOUR}-token`],
  ]) {
    const lock = join(base, name)
    plant(lock, owner)
    utimesSync(lock, old, old)
    const { value } = started(Date.now() - HOUR, () => withOwnerLock(lock, () => "ran", { waitMs: 0 }))
    assert.equal(value, "ran", name)
  }
})

test("쥔 프로세스가 잠금을 만들기 전부터 돌고 있으면 오래된 잠금도 넘겨받지 않고, 기다리는 동안 ps 를 한 번만 부른다", (t) => {
  const lock = join(dir(t), "a.lock")
  const origin = Date.now() - 3 * HOUR
  plant(lock, `900424303 ${origin}-token`)
  const old = new Date(Date.now() - 2 * HOUR)
  utimesSync(lock, old, old)
  const { asked } = started(origin, () => assert.throws(() => withOwnerLock(lock, () => "ran", { waitMs: 60, pollMs: 5 }), OwnerLockBusy))
  assert.equal(asked, 1)
})

test("방금 만든 잠금과 겹치면 ps 를 부르지 않고 기다린다", (t) => {
  const lock = join(dir(t), "a.lock")
  plant(lock, "424304 token")
  const { asked } = started(Date.now(), () => assert.throws(() => withOwnerLock(lock, () => "ran", { waitMs: 20, pollMs: 5 }), OwnerLockBusy))
  assert.equal(asked, 0)
})

test("새 버전이 쥔 잠금을 옛 버전도 살아 있는 잠금으로 읽는다", (t) => {
  const lock = join(dir(t), "a.lock")
  const owner = withOwnerLock(lock, () => readFileSync(join(lock, "owner"), "utf8"))
  assert.match(owner, new RegExp(`^${process.pid} ${Math.round(performance.timeOrigin)}-`))
  assert.equal(
    ownerHeld(owner, (pid) => pid === process.pid),
    true,
  )
})
