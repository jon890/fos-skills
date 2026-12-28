// lib/holder.ts: 적어 둔 프로세스가 아직 도는지 본다. 시계를 앞뒤로 맞춰도 판정이 같고, 그룹이면 먼저 끝난 명령의 자식까지 센다.
// 프로세스를 띄우지 않는다. 신호는 withPidTable, ps 는 withRun, /proc 은 ORCH_MEMORY_ROOT 폴더로 바꾼다.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { groupGone, holderOf, holderRunning, parseHolder, startKey } from "./holder.ts"
import { withRun } from "./proc.ts"
import { withPidTable } from "./process.ts"

const PID = 900_424_401
const MARK = "prune -f --max-used-space 20000000000"
const HOUR = 60 * 60_000
const T0 = Date.UTC(2026, 11, 28, 1, 0, 0)

// ps 의 lstart 꼴(UTC, C 로캘)
function lstart(at: number): string {
  const [, day, date, month, year, time] = /^(\w+), (\d+) (\w+) (\d+) ([\d:]+)/.exec(new Date(at).toUTCString())!
  return `${day} ${month} ${String(Number(date)).padStart(2)} ${time} ${year}\n`
}

// 컴퓨터 하나. live 에 음수를 넣으면 그 그룹에 프로세스가 있다. proc 이 없으면 /proc 이 없는 macOS 다
function machine(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holder-"))
  const saved = process.env.ORCH_MEMORY_ROOT
  process.env.ORCH_MEMORY_ROOT = root
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MEMORY_ROOT
    else process.env.ORCH_MEMORY_ROOT = saved
    rmSync(root, { recursive: true, force: true })
  })
  const m = {
    live: new Set<number>([PID]),
    startedAt: T0 as number | null,
    group: "" as string | null,
    // 이름에 괄호와 공백이 든 프로세스다
    linux(ticks: number, { state = "S", boot = "boot-1" } = {}) {
      mkdirSync(join(root, "proc", String(PID)), { recursive: true })
      mkdirSync(join(root, "proc/sys/kernel/random"), { recursive: true })
      writeFileSync(join(root, "proc", String(PID), "stat"), `${PID} (a) S (b) ${state} ${Array.from({ length: 18 }, (_, i) => i).join(" ")} ${ticks} 777 888\n`)
      writeFileSync(join(root, "proc/sys/kernel/random/boot_id"), `${boot}\n`)
    },
    on<T>(action: () => T): T {
      const signal = (pid: number) => {
        if (!m.live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
      }
      const ps = (argv: string[]) => {
        const out = argv.includes("lstart=") ? (m.startedAt === null ? null : lstart(m.startedAt)) : m.group
        return { code: out === null ? 1 : 0, stdout: out ?? "", stderr: "", timedOut: false }
      }
      return withPidTable({ signal }, () => withRun(ps, action))
    },
  }
  return m
}

test("Linux 에서는 시계를 앞뒤로 맞춰 ps 의 시작 시각이 움직여도 같은 프로세스다", (t) => {
  const m = machine(t)
  m.linux(4242)
  const holder = m.on(() => holderOf(PID))
  assert.deepEqual(holder, { pid: PID, start: "ticks boot-1 4242" })
  for (const moved of [118_000, 24 * HOUR, -118_000, -24 * HOUR]) {
    m.startedAt = T0 + moved
    assert.equal(
      m.on(() => holderRunning(holder)),
      true,
      `${moved}ms`,
    )
  }
})

test("시작 값이나 부팅이 다르면 pid 를 물려받은 다른 프로세스다", (t) => {
  const m = machine(t)
  m.linux(4242)
  const holder = m.on(() => holderOf(PID, MARK))
  // 물려받은 프로세스가 같은 번호의 그룹을 이끌어도 그 명령은 아니다
  m.live.add(-PID)
  m.group = `${PID} S docker builder ${MARK}\n`
  m.linux(4243)
  assert.equal(
    m.on(() => holderRunning(holder)),
    false,
  )
  m.linux(4242, { boot: "boot-2" })
  assert.equal(
    m.on(() => holderRunning(holder)),
    false,
  )
})

test("/proc 이 없으면 ps 의 시작 시각이 같은지 보고, 읽지 못하면 같은 프로세스로 본다", (t) => {
  const m = machine(t)
  const holder = m.on(() => holderOf(PID))
  assert.match(holder.start ?? "", /^lstart Mon Dec 28 01:00:00 2026$/)
  assert.equal(
    m.on(() => holderRunning(holder)),
    true,
  )
  // 먼저 시작한 것으로 나와도 다른 프로세스다. 시계를 뒤로 돌린 뒤 물려받으면 이렇게 나온다
  for (const other of [1000, -HOUR]) {
    m.startedAt = T0 + other
    assert.equal(
      m.on(() => holderRunning(holder)),
      false,
      String(other),
    )
  }
  m.startedAt = null
  assert.equal(
    m.on(() => holderRunning(holder)),
    true,
  )
  assert.equal(m.on(() => holderOf(PID)).start, null)
  m.live.clear()
  assert.equal(
    m.on(() => holderRunning(holder)),
    false,
  )
})

test("그룹이면 띄운 명령이 먼저 끝나도 자식이 도는 동안 산 것이고, 좀비만 남으면 끝난 것이다", (t) => {
  const m = machine(t)
  m.linux(4242)
  const [group, single] = m.on(() => [holderOf(PID, MARK), holderOf(PID)])
  const running = () => m.on(() => [holderRunning(group), holderRunning(single)])
  m.live = new Set([-PID])
  m.group = `1 S init\n${PID} S /x/docker-buildx buildx ${MARK}\n`
  assert.deepEqual(running(), [true, false])
  // 명령이 좀비로 남은 경우도 같다
  m.live = new Set([PID, -PID])
  m.linux(4242, { state: "Z" })
  assert.deepEqual(running(), [true, false])
  m.group = `1 S docker builder ${MARK}\n${PID} Z docker builder ${MARK}\n`
  assert.deepEqual(running(), [false, false])
  m.group = null
  assert.deepEqual(running(), [true, false], "ps 를 읽지 못하면 남았다고 본다")
  m.live.clear()
  assert.deepEqual(running(), [false, false])
})

test("적어 둔 값의 형식을 확인한다", (t) => {
  const m = machine(t)
  m.linux(1)
  assert.deepEqual(parseHolder(JSON.parse(JSON.stringify(m.on(() => holderOf(PID, MARK))))), { pid: PID, start: "ticks boot-1 1", group: MARK })
  assert.equal(
    m.on(() => startKey(PID)),
    "ticks boot-1 1",
  )
  for (const bad of [null, 3, {}, { pid: 0, start: null }, { pid: 1.5, start: null }, { pid: 3 }, { pid: 3, start: 4 }, { pid: 3, start: null, group: true }, { pid: 3, start: null, group: "" }])
    assert.equal(parseHolder(bad), null, JSON.stringify(bad))
})

test("이끄는 프로세스가 끝난 그룹에 다른 명령만 있으면 번호를 다시 쓴 남의 그룹이다", (t) => {
  const m = machine(t)
  m.linux(4242)
  const holder = m.on(() => holderOf(PID, MARK))
  m.live = new Set([-PID])
  m.group = `${PID} S sleep 1000\n${PID} S docker build .\n`
  assert.equal(
    m.on(() => holderRunning(holder)),
    false,
  )
})

test("그룹을 기다리다 제한을 넘기면 한 번 KILL 을 보내고, 그래도 남으면 정한 시간 뒤 그만둔다", async (t) => {
  const m = machine(t)
  m.linux(4242)
  const holder = m.on(() => holderOf(PID, MARK))
  // dies 는 KILL 을 받으면 끝나는지, endsAt 은 스스로 끝나는 때다
  const wait = async (limitMs: number, { dies = true, endsAt = Number.POSITIVE_INFINITY } = {}) => {
    m.live = new Set([PID, -PID])
    let now = 0
    const kills: number[] = []
    const gone = await m.on(() =>
      groupGone(holder, {
        limitMs,
        graceMs: 100,
        pollMs: 10,
        elapsed: () => now,
        sleep: async (ms) => {
          now += ms
          if (now >= endsAt) m.live.clear()
        },
        kill: (pid) => {
          kills.push(pid, now)
          if (dies) m.live.clear()
        },
      }),
    )
    return { gone, kills, now }
  }
  assert.deepEqual(await wait(1000, { endsAt: 30 }), { gone: true, kills: [], now: 30 })
  assert.deepEqual(await wait(1000), { gone: true, kills: [PID, 1000], now: 1010 })
  assert.deepEqual(await wait(0), { gone: true, kills: [PID, 0], now: 10 })
  assert.deepEqual(await wait(1000, { dies: false }), { gone: false, kills: [PID, 1000], now: 1100 })
})
