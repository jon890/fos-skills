// Codex 주간 상한의 판단, 컴퓨터에서 함께 쓰는 사용량 읽기, 한 번만 보내는 알림을 본다. 가짜 orca 가 계정 목록에 답하고 실제 사용량은 조회하지 않는다.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { inProcess } from "../../../tests/helpers/in-process.ts"
import { blockedWindows, withUsageCap, type LimitEvidence } from "../../core/model-limits.ts"
import type { RunResult } from "../proc.ts"
import { codexCap, codexCapBlock, KEEP_MS, noticeCap, READ_MS, recentCodexWeekly, type CodexCap } from "./codex-cap.ts"

const NOW = Date.parse("2026-12-28T00:00:00Z")
const HOUR = 3600_000
const RESET = NOW + 48 * HOUR

function world(t: TestContext, { cap = 70, used = 50 as number | null, resetsAt = RESET }: { cap?: number | null; used?: number | null; resetsAt?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-cap-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "codex-home"))
  const config = join(root, "config.json")
  const w = {
    used,
    resetsAt,
    reads: 0,
    file: join(root, "machine", "codex-cap.json"),
    setCap: (value: number | null) => writeFileSync(config, JSON.stringify(value === null ? {} : { limits: { codex_weekly: value } })),
    async call<T>(now: number, action: () => T): Promise<T> {
      let value: { got: T } | undefined
      const orca = (): RunResult => {
        w.reads++
        if (w.used === null) return { code: 1, stdout: "", stderr: "offline", timedOut: false }
        const codex = {
          status: "ok",
          updatedAt: now,
          weekly: { usedPercent: w.used, resetsAt: w.resetsAt, windowMinutes: 10080 },
          usageMetadata: { readingAccount: { runtime: "host", accountId: null } },
        }
        const result = { codex: { activeAccountId: null, accounts: [], systemDefault: {} }, rateLimits: { codex } }
        return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "", timedOut: false }
      }
      const done = await inProcess(
        () => {
          value = { got: action() }
          return 0
        },
        {
          now,
          env: { ORCA: "orca", ORCH_MACHINE_DIR: join(root, "machine"), ORCH_MACHINE_CONFIG: config, ORCH_SYSTEM_CODEX_HOME: join(root, "codex-home"), HOME: root },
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

const weekly = (used: number, resetsAt: number, limit = "codex") => ({ label: "주간", used, resetsAt, limit })
const capped = (evidence: LimitEvidence, cap: number | null = 70) => blockedWindows(withUsageCap(evidence, cap).windows, NOW)

test("상한이 없으면 한도 값을 바꾸지 않는다", () => {
  const evidence = { windows: [weekly(90, RESET)], weekly: { used: 95, resetsAt: RESET } }
  assert.equal(withUsageCap(evidence, null), evidence)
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

test("사용량을 읽지 못하면 앞 값을 30분만 쓰고 그 뒤에는 모르는 것으로 본다", async (t) => {
  const w = world(t, { used: 90 })
  await w.call(NOW, () => codexCap(READ_MS))
  w.used = null
  const soon = await w.call(NOW + READ_MS, () => codexCap(READ_MS))
  assert.equal(soon.kind, "known")
  assert.notEqual(soon.kind === "known" && soon.error, null)
  assert.notEqual(await w.call(NOW + READ_MS, codexCapBlock), null)
  assert.equal((await w.call(NOW + KEEP_MS, () => codexCap(READ_MS))).kind, "unknown")
  assert.equal(await w.call(NOW + KEEP_MS, codexCapBlock), null)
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
