import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, type TestContext } from "node:test"
import { fakeCommand, test } from "../../../tests/helpers/command-test.ts"
import { tempDir } from "../../../../../modules/testkit/temp.ts"
import { exhaustedWindows } from "../../core/model-limits.ts"
import { grokBin, parseGrokUsage, readGrokBillingLimits, readGrokLimits } from "./grok-limits.ts"
import { withRun } from "../proc.ts"

const now = Date.now()
const future = new Date(now + 3_600_000).toISOString()

// Grok CLI 2.0.6 통합판의 성공 응답 꼴. 계정 내용과 실측 수치는 뺐다
const ok = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: "ok",
    plan: "Plan",
    period: "weekly",
    usedPercent: 26.11,
    resetsAt: future,
    payAsYouGo: { mode: "unlimited", usedCents: 0 },
    partialFailure: null,
    ...extra,
  })

function setEnv(t: TestContext, key: string, value: string): void {
  const saved = process.env[key]
  process.env[key] = value
  t.after(() => {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  })
}

const savedBin = process.env.GROK_BIN
afterEach(() => {
  if (savedBin === undefined) delete process.env.GROK_BIN
  else process.env.GROK_BIN = savedBin
})

test("usage-limit REQ4: grok usage --json 의 성공 응답을 주간 창 하나로 옮기고 100% 면 소진으로 본다", () => {
  const read = parseGrokUsage(ok())
  assert.deepEqual(read, { windows: [{ label: "주간", used: 26.11, resetsAt: Date.parse(future) }] })
  assert.equal(exhaustedWindows(read.windows, now).length, 0)
  const full = parseGrokUsage(ok({ usedPercent: 100 }))
  assert.equal(exhaustedWindows(full.windows, now).length, 1)
})

test("usage-limit REQ4: 초기화 시각이 지난 100% 응답은 소진으로 보지 않는다", () => {
  const past = parseGrokUsage(ok({ usedPercent: 100, resetsAt: new Date(now - 1000).toISOString() }))
  assert.equal(past.unknown, undefined)
  assert.equal(exhaustedWindows(past.windows, now).length, 0)
})

test("usage-limit REQ4: 응답이 JSON 이 아니거나 성공 상태가 아니거나 값이 빠지면 원문 없이 이유만 남긴 미확인이다", () => {
  const cases: [string, RegExp][] = [
    ["Error: secret-ish text", /JSON 이 아니다/],
    [JSON.stringify({ status: "error", usedPercent: 100 }), /성공 상태가 아니다/],
    [ok({ period: "" }), /한도 기간이 없다/],
    [ok({ usedPercent: "26" }), /사용률이 없다/],
    [ok({ resetsAt: "not-a-date" }), /초기화 시각이 없다/],
  ]
  for (const [stdout, reason] of cases) {
    const read = parseGrokUsage(stdout)
    assert.deepEqual(read.windows, [], stdout)
    assert.match(read.unknown ?? "", reason, stdout)
    assert.doesNotMatch(read.unknown ?? "", /secret-ish/)
  }
})

test("공식 명령이 성공하면 결제 API 를 부르지 않고, 실패하면 두 조회의 실패 이유를 남긴다", (t) => {
  const dir = { path: tempDir("grok-limits-", t) }
  setEnv(t, "GROK_HOME", dir.path)
  const good = fakeCommand(join(dir.path, "grok"), (args) => {
    assert.deepEqual(args, ["usage", "--json"])
    return { stdout: ok({ usedPercent: 100 }) }
  })
  assert.equal(readGrokLimits(good).windows[0]?.used, 100)

  const old = fakeCommand(join(dir.path, "old", "grok"), () => ({ code: 1, stderr: "Error: Run /usage inside grok instead." }))
  assert.deepEqual(readGrokLimits(old), { windows: [], unknown: "grok usage 가 요금제 한도를 내지 않았다(종료 코드 1). Grok 결제 인증 파일을 읽지 못했다" })

  const missing = fakeCommand(join(dir.path, "missing"), () => ({ code: 127 }))
  assert.match(readGrokLimits(missing).unknown ?? "", /grok 실행 파일을 찾지 못했다/)

  const slow = fakeCommand(join(dir.path, "slow", "grok"), () => ({ code: 124, timedOut: true }))
  assert.match(readGrokLimits(slow, 200).unknown ?? "", /초 안에 끝나지 않았다/)
})

const base = "https://billing.example.test/v1"
const start = new Date(now - 24 * 3_600_000).toISOString()
const week = { type: "USAGE_PERIOD_TYPE_WEEKLY", start, end: future }
const samePeriod = { currentPeriod: week, billingPeriodStart: start, billingPeriodEnd: future }

function billingHome(t: TestContext, expiresAt = new Date(now + 3_600_000).toISOString()): string {
  const home = tempDir("grok-billing-", t)
  setEnv(t, "GROK_HOME", home)
  setEnv(t, "GROK_CLI_CHAT_PROXY_BASE_URL", `${base}/`)
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({
      "https://auth.x.ai::test": { key: "fake-token", user_id: "fake-user", expires_at: expiresAt },
    }),
  )
  return home
}

function billingResponses(responses: Array<{ status?: number; config?: object }>, cli?: { bin: string; stdout?: string }) {
  let index = 0
  const evidence = withRun(
    (argv, opts) => {
      if (cli && argv[0] === cli.bin) {
        return { code: cli.stdout === undefined ? 1 : 0, timedOut: false, stdout: cli.stdout ?? "", stderr: "" }
      }
      assert.equal(argv[0], "curl")
      assert.equal(argv.at(-1), `${base}/billing${index === 0 ? "?format=credits" : ""}`)
      assert.equal(argv.includes("--location"), false)
      assert.doesNotMatch(argv.join(" "), /fake-token|fake-user/)
      assert.equal(opts?.input, "Authorization: Bearer fake-token\nX-XAI-Token-Auth: xai-grok-cli\nAccept: application/json\nx-userid: fake-user\n")
      assert.equal(opts?.timeoutMs, 10_000)
      const { status = 200, config } = responses[index++]!
      return { code: 0, timedOut: false, stdout: `${JSON.stringify({ config })}\n${status}`, stderr: "" }
    },
    () => (cli ? readGrokLimits(cli.bin) : readGrokBillingLimits()),
  )
  assert.equal(index, responses.length)
  return evidence
}

test("공식 명령이 한도를 내지 않으면 결제 API 의 사용률을 소진된 주간 한도로 읽는다", (t) => {
  const home = billingHome(t)
  const read = billingResponses([{ config: { creditUsagePercent: 100, currentPeriod: week } }], { bin: join(home, "grok") })
  assert.deepEqual(exhaustedWindows(read.windows, now), [{ label: "주간", used: 100, resetsAt: Date.parse(future) }])
})

test("공식 명령이 한도를 내면 결제 API 로 쓸 로그인이 있어도 API 를 부르지 않는다", (t) => {
  const home = billingHome(t)
  assert.deepEqual(billingResponses([], { bin: join(home, "grok"), stdout: ok() }), parseGrokUsage(ok()))
})

test("주간 사용률이 없으면 두 번째 응답의 한도 대비 사용량을 월간 사용률로 읽는다", (t) => {
  billingHome(t)
  assert.deepEqual(
    billingResponses([
      { config: samePeriod },
      {
        config: { used: { val: "3" }, monthlyLimit: { val: 12 }, billingPeriodEnd: future },
      },
    ]),
    { windows: [{ label: "월간", used: 25, resetsAt: Date.parse(future) }] },
  )
})

test("두 응답에 사용률이 없고 주간 기간과 결제 기간이 같으면 주간 사용률을 0% 로 읽는다", (t) => {
  billingHome(t)
  assert.deepEqual(billingResponses([{ config: samePeriod }, { config: { monthlyLimit: { val: 0 } } }]), {
    windows: [{ label: "주간", used: 0, resetsAt: Date.parse(future) }],
  })
})

test("두 응답에 사용률이 없고 결제 기간도 확인할 수 없으면 한도가 미확인이다", (t) => {
  billingHome(t)
  assert.deepEqual(billingResponses([{ config: { currentPeriod: week } }, { config: { monthlyLimit: { val: 0 } } }]), {
    windows: [],
    unknown: "Grok 결제 API 응답에 사용률이 없다",
  })
})

test("로그인 만료까지 5분이 남지 않으면 결제 API 를 부르지 않는다", (t) => {
  billingHome(t, new Date(now + 4 * 60_000).toISOString())
  assert.deepEqual(billingResponses([]), { windows: [], unknown: "로그인 만료(grok 을 한 번 실행)" })
})

test("통합판 로그인만 있으면 결제 API 를 부르지 않는다", (t) => {
  const home = billingHome(t)
  writeFileSync(join(home, "auth.json"), JSON.stringify({ "cursor::session": { key: "fake-token" } }))
  assert.deepEqual(billingResponses([]), { windows: [], unknown: "Grok 결제 API 에 쓸 로그인 정보가 없다" })
})

test("결제 API 가 401 또는 403 을 반환하면 응답 본문 없이 인증 오류만 남긴다", (t) => {
  billingHome(t)
  for (const status of [401, 403]) {
    assert.deepEqual(billingResponses([{ status, config: { detail: "private response" } }]), {
      windows: [],
      unknown: "Grok 결제 API 인증에 실패했다(grok 을 한 번 실행)",
    })
  }
})

test("usage-limit REQ4: 실행 파일은 GROK_BIN, 없으면 Orca 가 설치한 가장 높은 버전의 grok 을 쓴다", (t) => {
  const dir = { path: tempDir("grok-bin-", t) }
  delete process.env.GROK_BIN
  const savedPath = process.env.PATH
  t.after(() => {
    process.env.PATH = savedPath
  })
  process.env.PATH = ""
  assert.equal(grokBin(dir.path), "grok")
  const runtimes = join(dir.path, "Library", "Application Support", "orca", "agent-runtimes", "grok")
  for (const version of ["1.0.104", "2.0.6", "1.10.0"]) {
    mkdirSync(join(runtimes, version, "bin"), { recursive: true })
    writeFileSync(join(runtimes, version, "bin", "grok"), "")
  }
  assert.equal(grokBin(dir.path), join(runtimes, "2.0.6", "bin", "grok"))
  // PATH 에 grok 이 있으면 Orca 의 설치본보다 먼저 쓴다
  const own = join(dir.path, "own-bin")
  mkdirSync(own)
  writeFileSync(join(own, "grok"), "", { mode: 0o755 })
  process.env.PATH = own
  assert.equal(grokBin(dir.path), join(own, "grok"))
  process.env.GROK_BIN = "/fixed/grok"
  assert.equal(grokBin(dir.path), "/fixed/grok")
})
