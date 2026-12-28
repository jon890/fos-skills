// Codex 주간 상한의 판단, 컴퓨터에서 함께 쓰는 사용량 읽기, 한 번만 보내는 알림을 본다. 가짜 orca 가 계정 목록에 답하고 실제 사용량은 조회하지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { CREATOR, rollout, session as session_, token, turn, window } from "../../../tests/fixtures/usage-limits.ts"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { blockedWindows, withUsageCap, type LimitEvidence } from "../../core/model-limits.ts"
import { RunDeadline, type RunResult } from "../proc.ts"
import { codexCap, codexCapBlock, KEEP_MS, noticeCap, READ_MS, recentCodexWeekly, type CodexCap } from "./codex-cap.ts"

const NOW = Date.parse("2026-12-28T00:00:00Z")
const HOUR = 3600_000
const RESET = NOW + 48 * HOUR

function world(
  t: TestContext,
  {
    cap = 70,
    used = 50 as number | null,
    resetsAt = RESET,
    status = "ok",
    session = null as number | null,
  }: { cap?: number | null; used?: number | null; resetsAt?: number; status?: string; session?: number | null } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "codex-cap-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "codex-home"))
  mkdirSync(join(root, "accounts", "other", "home"), { recursive: true })
  const config = join(root, "config.json")
  const w = {
    used,
    resetsAt,
    status,
    // Orca 의 값이 몇 ms 전 것인지
    age: 0,
    // 세션 기록에 남은 주간 사용량
    session,
    sessionResetsAt: resetsAt,
    account: null as string | null,
    // 켜면 계정 조회에서 부른 쪽의 시한이 끝난다
    deadline: false,
    reads: 0,
    file: join(root, "machine", "codex-cap.json"),
    setCap: (value: number | null) => writeFileSync(config, JSON.stringify(value === null ? {} : { limits: { codex_weekly: value } })),
    breakConfig: () => writeFileSync(config, "{"),
    async call<T>(now: number, action: () => T): Promise<T> {
      let value: { got: T } | undefined
      const orca = (): RunResult => {
        w.reads++
        if (w.deadline) throw new RunDeadline()
        if (w.used === null) return { code: 1, stdout: "", stderr: "offline", timedOut: false }
        const codex = {
          status: w.status,
          updatedAt: now - w.age,
          weekly: { usedPercent: w.used, resetsAt: w.resetsAt, windowMinutes: 10080 },
          usageMetadata: { readingAccount: { runtime: "host", accountId: w.account } },
        }
        const result = {
          codex: { activeAccountId: w.account, accounts: w.account ? [{ id: w.account, providerAccountId: "other" }] : [], systemDefault: { providerAccountId: CREATOR } },
          rateLimits: { codex },
        }
        return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
      }
      if (w.session !== null)
        rollout(join(root, "codex-home"), "current", [
          session_(),
          turn("task_started"),
          token(new Date(now).toISOString(), { primary: null, secondary: window(w.session, Math.floor(w.sessionResetsAt / 1000)) }),
        ])
      const done = await inProcess(
        () => {
          value = { got: action() }
          return 0
        },
        {
          now,
          env: {
            ORCA: "orca",
            ORCH_MACHINE_DIR: join(root, "machine"),
            ORCH_MACHINE_CONFIG: config,
            ORCH_SYSTEM_CODEX_HOME: join(root, "codex-home"),
            ORCA_CODEX_ACCOUNTS: join(root, "accounts"),
            HOME: root,
          },
          runner: (argv, opts, refuse) => (argv[0] === "orca" && argv[1] === "account" ? orca() : refuse(argv, opts)),
        },
      )
      assert.equal(done.code, 0, done.stderr)
      return value!.got
    },
  }
  w.setCap(cap)
  return w
}

type World = ReturnType<typeof world>

const weekly = (used: number, resetsAt: number, limit = "codex") => ({ label: "주간", used, resetsAt, limit })
const capped = (evidence: LimitEvidence, cap: number | null = 70) => blockedWindows(withUsageCap(evidence, cap, NOW).windows, NOW)

test("상한이 없으면 한도 값을 바꾸지 않는다", () => {
  const evidence = { windows: [weekly(90, RESET)], weekly: { used: 95, resetsAt: RESET } }
  assert.equal(withUsageCap(evidence, null, NOW), evidence)
})

test("세션 기록이 낮아도 Orca 가 조회한 주간 사용량이 상한에 이르렀으면 막는다", () => {
  const blocked = capped({ windows: [weekly(60, RESET)], weekly: { used: 88, resetsAt: RESET + 5000 } })
  assert.deepEqual(
    blocked.map(({ used, usageCap }) => [used, usageCap]),
    [[88, 70]],
  )
})

test("옛 주기의 높은 사용량은 새 주기의 낮은 사용량을 막지 않는다", () => {
  assert.deepEqual(capped({ windows: [weekly(90, NOW + HOUR)], weekly: { used: 3, resetsAt: RESET } }), [])
})

test("세션 기록이 더 늦은 주기의 낮은 값을 보여도 Orca 나 앞서 읽은 높은 값을 버리지 않는다", () => {
  const later = { windows: [weekly(3, RESET + 5 * HOUR)] }
  const used = (evidence: LimitEvidence, recent: { used: number; resetsAt: number } | null) => blockedWindows(withUsageCap(evidence, 70, NOW, recent).windows, NOW).map((one) => one.used)
  assert.deepEqual(used({ ...later, weekly: { used: 88, resetsAt: RESET } }, null), [88])
  assert.deepEqual(used(later, { used: 88, resetsAt: RESET }), [88])
  // 새 주기는 Orca 가 확인한다. 세션 기록이라도 더 높으면 막는다
  assert.deepEqual(used({ ...later, weekly: { used: 4, resetsAt: RESET + 5 * HOUR } }, { used: 88, resetsAt: RESET }), [])
  assert.deepEqual(used({ windows: [weekly(90, RESET + 5 * HOUR)] }, { used: 40, resetsAt: RESET }), [90])
  // 앞 값의 초기화 시각이 지났으면 세션 기록을 쓴다
  assert.deepEqual(used({ windows: [weekly(75, RESET)] }, { used: 95, resetsAt: NOW - 1 }), [75])
})

test("세션 기록과 Orca 의 값이 모두 상한을 넘으면 큰 값 하나만 이유로 남긴다", () => {
  assert.equal(capped({ windows: [weekly(75, RESET)], weekly: { used: 80, resetsAt: RESET } }).length, 1)
})

test("상한을 정하지 않은 컴퓨터에서는 사용량을 읽지도 막지도 않는다", async (t) => {
  const w = world(t, { cap: null, used: 99 })
  assert.deepEqual(await w.call(NOW, () => codexCap(READ_MS)), { kind: "off" })
  assert.equal(await w.call(NOW, codexCapBlock), null)
  assert.equal(w.reads, 0)
  assert.equal(existsSync(w.file), false)
})

for (const [used, level] of [
  [59.9, "under"],
  [60, "near"],
  [69.9, "near"],
  [70, "over"],
  [100, "over"],
] as const) {
  test(`상한이 70% 일 때 사용량 ${used}% 는 ${level} 다`, async (t) => {
    const cap = await world(t, { used }).call(NOW, () => codexCap(READ_MS))
    assert.equal(cap.kind === "known" && cap.level, level)
  })
}

test("여러 루프와 명령이 이어서 물어도 사용량은 정한 간격에 한 번만 읽는다", async (t) => {
  const w = world(t)
  await w.call(NOW, () => codexCap(READ_MS))
  await w.call(NOW + 5 * 60_000, () => codexCap(READ_MS))
  await w.call(NOW + 5 * 60_000, codexCapBlock)
  assert.equal(w.reads, 1)
  w.used = 72
  const later = await w.call(NOW + READ_MS, () => codexCap(READ_MS))
  assert.equal(w.reads, 2)
  assert.equal(later.kind === "known" && later.used, 72)
})

test("초기화 시각이 지난 옛 사용량으로 막지 않는다", async (t) => {
  const w = world(t, { used: 90, resetsAt: NOW + 60_000 })
  assert.match((await w.call(NOW, codexCapBlock)) ?? "", /Codex 주간 사용량 90% 가 설정 상한 70% 에 이르렀다/)
  assert.equal(await w.call(NOW + 60_000, codexCapBlock), null)
})

test("상한 아래였다가 사용량을 읽지 못하면 앞 값을 30분만 쓰고 그 뒤에는 모르는 것으로 보아 막지 않는다", async (t) => {
  const w = world(t, { used: 50 })
  await w.call(NOW, () => codexCap(READ_MS))
  w.used = null
  const soon = await w.call(NOW + READ_MS, () => codexCap(READ_MS))
  assert.equal(soon.kind, "known")
  assert.notEqual(soon.kind === "known" && soon.error, null)
  assert.equal((await w.call(NOW + KEEP_MS, () => codexCap(READ_MS))).kind, "unknown")
  assert.equal(await w.call(NOW + KEEP_MS, codexCapBlock), null)
})

for (const [label, broken] of [
  ["Orca 가 오류로 답하고 세션 기록이 낮은 값이면", { status: "error", session: 40 }],
  ["Orca 의 값이 31분 전 것이고 세션 기록이 낮은 값이면", { age: 31 * 60_000, session: 40 }],
  ["Orca 가 같은 주기의 더 낮은 값을 답하면", { used: 40 }],
  ["Orca 가 오류로 답하고 세션 기록이 더 늦은 주기의 낮은 값이면", { status: "error", session: 3, sessionResetsAt: RESET + 5 * HOUR }],
  ["Orca 의 값은 그대로인데 세션 기록이 더 늦은 주기의 낮은 값이면", { session: 3, sessionResetsAt: RESET + 5 * HOUR }],
  ["계정 목록을 읽지 못하면", { used: null }],
] as [string, Partial<World>][])
  test(`한 번 상한에 이른 뒤 ${label} 초기화 시각까지 계속 막고, 지나면 푼다`, async (t) => {
    const w = world(t, { used: 88 })
    await w.call(NOW, () => codexCap(READ_MS))
    Object.assign(w, broken)
    for (const later of [READ_MS, KEEP_MS, 40 * HOUR]) {
      const cap = await w.call(NOW + later, () => codexCap(READ_MS))
      assert.deepEqual(cap.kind === "known" && [cap.used, cap.level], [88, "over"], `${later / 60_000}분 뒤`)
      assert.match((await w.call(NOW + later, codexCapBlock)) ?? "", /88%/)
      assert.equal((await w.call(NOW + later, () => recentCodexWeekly(null, NOW + later)))?.used, 88)
    }
    assert.equal(await w.call(RESET, codexCapBlock), null)
    assert.notEqual((await w.call(RESET, () => recentCodexWeekly(null, RESET)))?.used, 88)
  })

test("새 주기, 더 높은 상한, 바뀐 계정을 확인하면 막던 것을 푼다", async (t) => {
  for (const change of [
    (w: World) => Object.assign(w, { used: 3, resetsAt: RESET + 7 * 24 * HOUR }),
    (w: World) => w.setCap(95),
    (w: World) => w.setCap(null),
    (w: World) => Object.assign(w, { account: "other", used: 5 }),
    (w: World) => Object.assign(w, { account: "other", status: "error" }),
  ]) {
    const w = world(t, { used: 88 })
    await w.call(NOW, () => codexCap(READ_MS))
    change(w)
    await w.call(NOW + READ_MS, () => codexCap(READ_MS))
    assert.equal(await w.call(NOW + READ_MS, codexCapBlock), null, String(change))
  }
})

test("Orca 의 값 없이 세션 기록만 읽었으면 읽지 못한 것으로 알리되, 그 값이 상한에 이르렀으면 막는다", async (t) => {
  const low = await world(t, { status: "error", session: 40 }).call(NOW, () => codexCap(READ_MS))
  assert.match((low.kind === "known" && low.error) || "", /세션 기록만/)
  const high = await world(t, { status: "error", session: 80 }).call(NOW, () => codexCap(READ_MS))
  assert.equal(high.kind === "known" && high.level, "over")
})

test("상한에 이른 뒤 설정 파일이 깨지거나 시간 안에 읽지 못해도 계속 막는다", async (t) => {
  const w = world(t, { used: 88 })
  await w.call(NOW, () => codexCap(READ_MS))
  w.deadline = true
  assert.notEqual(await w.call(NOW + KEEP_MS, codexCapBlock), null)
  w.deadline = false
  w.breakConfig()
  assert.notEqual(await w.call(NOW + 2 * KEEP_MS, codexCapBlock), null)
})

test("띄우기가 함께 보는 최근 사용량은 같은 계정의 것만 쓴다", async (t) => {
  const w = world(t, { used: 90 })
  await w.call(NOW, () => codexCap(READ_MS))
  assert.deepEqual(await w.call(NOW, () => recentCodexWeekly("system-default", NOW)), { used: 90, resetsAt: RESET })
  assert.equal(await w.call(NOW, () => recentCodexWeekly("other", NOW)), null)
})

const known = (used: number, level: "near" | "over", over: Partial<Extract<CodexCap, { kind: "known" }>> = {}) => ({
  kind: "known" as const,
  cap: 70,
  used,
  resetsAt: RESET,
  level,
  error: null,
  ...over,
})

test("가까워졌다는 알림과 이르렀다는 알림은 주기마다 컴퓨터에서 한 번씩만 보낸다", async (t) => {
  const w = world(t)
  const sent: string[] = []
  const notice = (cap: Exclude<CodexCap, { kind: "off" }>) => w.call(NOW, () => noticeCap(cap, (kind) => sent.push(kind)))
  await notice(known(61, "near"))
  await notice(known(65, "near", { resetsAt: RESET + 3000 }))
  await notice(known(70, "over"))
  await notice(known(75, "over"))
  await notice(known(65, "near"))
  assert.deepEqual(sent, ["near", "over"])
  await notice(known(62, "near", { resetsAt: RESET + 7 * 24 * HOUR }))
  assert.deepEqual(sent, ["near", "over", "near"])
})

test("알림을 보내지 못하면 적지 않아 다음에 다시 보낸다", async (t) => {
  const w = world(t)
  const failed = await w.call(NOW, () => {
    try {
      noticeCap(known(70, "over"), () => {
        throw new Error("offline")
      })
      return ""
    } catch (e) {
      return (e as Error).message
    }
  })
  assert.equal(failed, "offline")
  const sent: string[] = []
  await w.call(NOW, () => noticeCap(known(70, "over"), (kind) => sent.push(kind)))
  assert.deepEqual(sent, ["over"])
})

test("읽지 못한다는 알림은 하루에 한 번이고, 다른 실행이 처음 읽는 중이면 보내지 않는다", async (t) => {
  const w = world(t)
  const sent: number[] = []
  const notice = (at: number, pending: boolean) => w.call(at, () => noticeCap({ kind: "unknown", reason: "x", pending }, () => sent.push(at), at))
  await notice(NOW, true)
  await notice(NOW, false)
  await notice(NOW + HOUR, false)
  assert.deepEqual(sent, [NOW])
  assert.equal(typeof JSON.parse(readFileSync(w.file, "utf8")).unknown_at, "number")
})
