// 머신 공유 한도 기록(lib/worker/worker-limited.ts)을 본다. 프로세스를 띄우지 않는다.
// 기록은 모두 파일에 있고 모듈은 메모리에 상태를 두지 않으므로, 다른 프로세스와 재시작은 같은 프로세스의 다음 호출로 본다.
// 두 프로세스가 같은 파일을 두고 잠금을 다투는 것은 modules/file-lock.ts 와 운영체제가 맡아 여기서 보지 않는다.
// 전송 중 프로세스가 끝난 경우는 그 프로세스가 남기는 파일 상태(기한이 남은 전송 예약)를 직접 만들어 본다.
// limit-clear 명령은 worker/limit-clear.ts 의 main 을 in-process.ts 의 inProcess 로 부른다.
import assert from "node:assert/strict"
import { test } from "node:test"
import { join } from "node:path"
import { readFileSync, mkdirSync, writeFileSync } from "node:fs"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { main as orch } from "../../../bin/orch.ts"
import { throughEntry } from "../../../tests/helpers/entry-start.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { main as limitClear } from "../../worker/limit-clear.ts"
import {
  LIMIT_CHECK_MS,
  LIMIT_CHECK_TTL_MS,
  addLimitedDispatch,
  clearLimitCheck,
  limitResetAt,
  limitedDispatches,
  limitedProviders,
  notifyLimitChecks,
  recordLimitReset,
  recordWorkerLimited,
  workerLimitedAt,
} from "./worker-limited.ts"

// 진입점 확인은 파일 앞쪽에 둔다(check-subcommand-tests.ts 가 테스트 파일의 호출을 센다)
test("orch worker limit-clear 는 limit-clear.ts 에 같은 인자로 넘긴다", async (t) => {
  const r = await throughEntry((start) => orch(["worker", "limit-clear", "claude", "--run", "A"], start), tempDir("limit-clear-entry-", t))
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(
    r.started.map((s) => [s.script, s.args]),
    [["worker/limit-clear.ts", ["claude", "--run", "A"]]],
  )
})

test("머신 한도 시각은 더 늦은 값만 저장하고 여러 기록이 섞여 와도 되돌아가지 않는다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("worker-limited-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  assert.equal(workerLimitedAt(), null)
  recordWorkerLimited(100)
  recordWorkerLimited(90)
  assert.equal(workerLimitedAt(), 100)
  // 네 루프가 저마다 10번 쓰는 기록을 차례를 섞어 쓴다. 늦게 온 이른 시각이 앞선 늦은 시각을 덮지 않는다
  for (let i = 0; i < 10; i++) for (const at of [200, 500, 300, 400]) recordWorkerLimited(at + i)
  assert.equal(workerLimitedAt(), 509)
})

test("한 시간 전에는 알리지 않고 성공한 주기는 재시작 뒤에도 중복 없이 알린다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-check-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  recordWorkerLimited(101, { run: "B", provider: "codex" })
  const sent: string[] = []
  const notify = (check: { provider: string }) => {
    sent.push(check.provider)
  }
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS - 1, notify)
  assert.deepEqual(sent, [])
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ["claude"])
  // 재시작한 루프는 파일의 성공 기록만 읽는다. 같은 주기면 보내지 않는다
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS, () => assert.fail("재시작 뒤 같은 주기 알림을 보냈다"))
  notifyLimitChecks(["A"], 100 + 2 * LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ["claude", "claude"])
  assert.equal(
    notifyLimitChecks(["B"], 101 + LIMIT_CHECK_MS, () => {
      throw new Error("전송 실패")
    }).length,
    1,
  )
  notifyLimitChecks(["B"], 101 + LIMIT_CHECK_MS, notify)
  assert.deepEqual(sent, ["claude", "claude", "codex"])
  recordWorkerLimited(200 + 2 * LIMIT_CHECK_MS, { run: "A", provider: "claude" })
  notifyLimitChecks(["A"], 200 + 3 * LIMIT_CHECK_MS - 1, notify)
  assert.equal(sent.length, 3)
  notifyLimitChecks(["A"], 200 + 3 * LIMIT_CHECK_MS, notify)
  assert.equal(sent.length, 4)
})

test("서로 다른 루프도 같은 Run·제공자의 확인 알림을 한 번만 보낸다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir("limit-check-peer-", t)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  recordWorkerLimited(100, { run: "A", provider: "codex" })
  const sent: string[] = []
  const now = 100 + LIMIT_CHECK_MS
  // 한 루프가 첫 알림을 보내는 동안 다른 루프가 같은 기록을 본다. 예약된 제공자는 건너뛰고 남은 제공자만 보낸다
  let peer = false
  notifyLimitChecks(["A"], now, (check) => {
    if (!peer) {
      peer = true
      notifyLimitChecks(["A"], now, (other) => sent.push(`다른 루프 ${other.provider}`))
    }
    sent.push(`첫 루프 ${check.provider}`)
  })
  assert.deepEqual(sent.map((line) => line.split(" ").pop()).sort(), ["claude", "codex"])
  assert.equal(sent.filter((line) => line.startsWith("다른 루프")).length, 1, sent.join("\n"))
})

test("24시간 뒤에는 Run 등록 여부와 무관하게 정리하고 명시 해제는 지정한 제공자만 끝낸다", async (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir("limit-check-clear-", t)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  recordWorkerLimited(100, { run: "B", provider: "claude" })
  recordWorkerLimited(100, { run: "A", provider: "codex" })
  const command = (args: string[]) => inProcess(() => limitClear(args))
  const cleared = await command(["claude", "--run", "A"])
  assert.equal(cleared.code, 0, cleared.stderr)
  assert.match(cleared.stdout, /LIMIT-CLEARED claude/)
  assert.equal((await command([])).code, 2)
  const help = await command(["--help"])
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /사용법: orch worker limit-clear/)
  for (const done of [cleared, help]) assert.deepEqual(done.spawned, [])
  clearLimitCheck("A", "claude")
  const sent: string[] = []
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ["codex"])
  assert.equal(workerLimitedAt(), 100)
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_TTL_MS, (check) => sent.push(check.provider))
  notifyLimitChecks(["A", "B"], 100 + LIMIT_CHECK_TTL_MS + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ["codex"])
  assert.deepEqual(JSON.parse(readFileSync(join(root, "machine/worker-limited.json"), "utf8")).checks, {})
})

test("전송 중에도 새 한도를 기록할 수 있고 옛 전송이 새 기록을 덮지 않는다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-check-inflight-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  const sent: string[] = []
  const now = 100 + LIMIT_CHECK_MS
  notifyLimitChecks(["A"], now, (check) => {
    assert.deepEqual(
      notifyLimitChecks(["A"], now, () => assert.fail("전송 중 중복")),
      [],
    )
    recordWorkerLimited(now + 1, { run: "A", provider: "claude" })
    sent.push(check.provider)
  })
  notifyLimitChecks(["A"], now + LIMIT_CHECK_MS, () => assert.fail("새 한도 시각 전"))
  notifyLimitChecks(["A"], now + LIMIT_CHECK_MS + 1, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ["claude", "claude"])
})

test("전송 중 프로세스가 끝나 남은 예약은 3분 뒤 다시 시도한다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-check-crash-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  const now = 100 + LIMIT_CHECK_MS
  // 전송 예약을 남긴 채 끝난 프로세스의 파일 상태를 만든다. 예약 뒤 전송을 끝내 기록하기 전에 사라진 경우다
  const file = join(process.env.ORCH_MACHINE_DIR!, "worker-limited.json")
  let claimed = ""
  notifyLimitChecks(["A"], now, () => {
    claimed = readFileSync(file, "utf8")
  })
  const left = JSON.parse(claimed)
  assert.equal(left.checks['["A","claude"]'].claim.at, now, "전송하는 동안 파일에 예약이 남는다")
  writeFileSync(file, claimed)
  notifyLimitChecks(["A"], now + 180_000 - 1, () => assert.fail("전송 예약 기한 전"))
  let count = 0
  notifyLimitChecks(["A"], now + 180_000, () => {
    count++
  })
  assert.equal(count, 1)
})

test("옛 at 파일에 checks를 추가해도 at 읽기가 유지되고 같은 시각은 성공 기록을 보존한다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  const root = tempDir("limit-check-legacy-", t)
  process.env.ORCH_MACHINE_DIR = join(root, "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  mkdirSync(process.env.ORCH_MACHINE_DIR)
  const file = join(process.env.ORCH_MACHINE_DIR, "worker-limited.json")
  writeFileSync(file, JSON.stringify({ at: 100 }))
  assert.equal(workerLimitedAt(), 100)
  notifyLimitChecks(["A"], LIMIT_CHECK_MS, () => assert.fail("옛 기록에서 제공자 추측"))
  recordWorkerLimited(101, { run: "A", provider: "claude" })
  notifyLimitChecks(["A"], 101 + LIMIT_CHECK_MS, () => {})
  recordWorkerLimited(101, { run: "A", provider: "claude" })
  assert.equal(JSON.parse(readFileSync(file, "utf8")).checks['["A","claude"]'].checkedAt, 101 + LIMIT_CHECK_MS)
  recordWorkerLimited(102 + LIMIT_CHECK_MS, { run: "A", provider: "claude" })
  assert.equal(JSON.parse(readFileSync(file, "utf8")).checks['["A","claude"]'].checkedAt, undefined)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).at, 102 + LIMIT_CHECK_MS)
})

test("한도 dispatch 는 같은 제공자 기록에 모이고 확인 기록을 지우지 않으며 해제나 만료로 빠진다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-dispatch-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude", dispatch: "d1" })
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS, () => {})
  // 같은 시각의 두 번째 dispatch 는 확인 주기를 다시 시작하지 않는다
  recordWorkerLimited(100, { run: "A", provider: "claude", dispatch: "d2" })
  recordWorkerLimited(100, { run: "A", provider: "codex", dispatch: "d3" })
  recordWorkerLimited(100, { run: "B", provider: "claude", dispatch: "d4" })
  assert.deepEqual([...limitedDispatches("A", 100)].sort(), ["d1", "d2", "d3"])
  const sent: string[] = []
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS + 1, (check) => sent.push(check.provider))
  assert.deepEqual(sent, ["codex"])
  // 새 한도는 확인 주기를 다시 시작하되 앞서 걸린 dispatch 를 잃지 않는다
  recordWorkerLimited(200, { run: "A", provider: "claude" })
  assert.deepEqual([...limitedDispatches("A", 200)].sort(), ["d1", "d2", "d3"])
  clearLimitCheck("A", "claude")
  assert.deepEqual([...limitedDispatches("A", 200)], ["d3"])
  assert.deepEqual([...limitedDispatches("A", 100 + LIMIT_CHECK_TTL_MS)], [])
})

test("옛 기록에 dispatch 를 보충하되 지운 항목은 다시 만들지 않는다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-dispatch-backfill-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  recordWorkerLimited(100, { run: "A", provider: "claude" })
  addLimitedDispatch("A", "claude", "d1")
  addLimitedDispatch("A", "claude", "d1")
  assert.deepEqual([...limitedDispatches("A", 100)], ["d1"])
  addLimitedDispatch("A", "codex", "d2")
  assert.deepEqual([...limitedDispatches("A", 100)], ["d1"])
  clearLimitCheck("A", "claude")
  addLimitedDispatch("A", "claude", "d1")
  assert.deepEqual([...limitedDispatches("A", 100)], [])
  const sent: string[] = []
  notifyLimitChecks(["A"], 100 + LIMIT_CHECK_MS, (check) => sent.push(check.provider))
  assert.deepEqual(sent, [])
})

test("Orca 경보의 초기화 시각을 알면 그때까지 한도 확인을 보내지 않고, 지난 뒤 24시간 동안 확인한다", (t) => {
  const saved = process.env.ORCH_MACHINE_DIR
  process.env.ORCH_MACHINE_DIR = join(tempDir("limit-reset-", t), "machine")
  t.after(() => {
    if (saved === undefined) delete process.env.ORCH_MACHINE_DIR
    else process.env.ORCH_MACHINE_DIR = saved
  })
  const until = 100 + 4 * LIMIT_CHECK_TTL_MS
  recordWorkerLimited(100, { run: "A", provider: "codex", dispatch: "d" })
  recordLimitReset("A", "other", until, 100)
  recordLimitReset("A", "d", 100 + 30 * LIMIT_CHECK_TTL_MS, 100)
  assert.equal(limitResetAt("codex", 100), null, "다른 dispatch 와 너무 먼 시각은 적지 않는다")
  recordLimitReset("A", "d", until, 100)
  assert.equal(limitResetAt("codex", 100), until)
  assert.equal(limitResetAt("claude", 100), null)
  const sent: number[] = []
  const tick = (now: number) => notifyLimitChecks(["A"], now, () => sent.push(now))
  for (const now of [100 + LIMIT_CHECK_MS, 100 + LIMIT_CHECK_TTL_MS, until - 1]) tick(now)
  assert.deepEqual(sent, [])
  assert.deepEqual([...limitedDispatches("A", 100 + LIMIT_CHECK_TTL_MS)], [], "worker 의 멈춤을 숨기는 기간은 늘리지 않는다")
  assert.deepEqual(limitedProviders("A", 100 + LIMIT_CHECK_TTL_MS), [], "제공자를 피하는 기간은 늘리지 않는다")
  recordWorkerLimited(101 + LIMIT_CHECK_TTL_MS, { run: "A", provider: "codex", dispatch: "d" })
  assert.equal(limitResetAt("codex", 101 + LIMIT_CHECK_TTL_MS), until, "같은 worker 를 다시 기록해도 초기화 시각을 잃지 않는다")
  tick(until)
  assert.deepEqual(sent, [until])
  assert.equal(limitResetAt("codex", until), null)
  tick(until + LIMIT_CHECK_TTL_MS)
  assert.deepEqual(sent, [until], "초기화 뒤 24시간이 지나면 끝낸다")
  recordWorkerLimited(100, { run: "A", provider: "codex", dispatch: "d" })
  recordLimitReset("A", "d", until, 100)
  recordWorkerLimited(200, { run: "A", provider: "codex", dispatch: "e" })
  assert.equal(limitResetAt("codex", 200), null, "다른 worker 의 새 한도에는 앞 초기화 시각을 쓰지 않는다")
})
