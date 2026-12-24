// Grok 요금제 한도는 `grok usage --json` 으로 읽고, 한도가 없으면 Orca 와 같은 결제 API 를 조회한다.
// 실행 파일: GROK_BIN(테스트와 고정용) → PATH 의 grok → Orca 가 설치한 agent-runtimes/grok 의 가장 높은 버전.
// PATH 를 먼저 보는 것은 사용자가 따로 깐 통합판이 요금제 한도를 내고, Orca 의 옛 판은 내지 못할 수 있어서다.
// 실패 이유에는 인증 정보, 명령 출력, HTTP 응답 원문을 넣지 않는다.
//
// 결제 API(readGrokBillingLimits)가 읽는 값
//     로그인 파일   `$GROK_HOME/auth.json`. GROK_HOME 이 비어 있으면 홈의 `.grok/auth.json` 이다
//     로그인 항목   이름이 `https://auth.x.ai` 이거나 `https://auth.x.ai::` 로 시작하는 항목의 key, user_id, expires_at. 만료까지 5분 이상 남은 로그인만 쓴다
//     주소          `https://cli-chat-proxy.grok.com/v1`. GROK_CLI_CHAT_PROXY_BASE_URL 로 바꿀 수 있다
//     요청          `GET /billing?format=credits` 를 먼저 부르고, 주간 사용률이 없으면 `GET /billing` 을 부른다. 요청마다 10초까지 기다린다
//     헤더          Authorization: Bearer <key>, X-XAI-Token-Auth: xai-grok-cli, Accept: application/json, x-userid: <user_id>
//     주간 사용률   config.creditUsagePercent. 두 사용률이 모두 없으면 응답의 주간 기간이 결제 기간과 같을 때 0% 로 본다
//     월간 사용률   config.used.val 을 양수인 config.monthlyLimit.val 로 나눈 백분율
//     초기화 시각   config.currentPeriod.end, 없으면 config.billingPeriodEnd. epoch 밀리초로 바꾼다
//     조회에 실패하거나 HTTP 401, 403 을 받으면 USAGE-UNKNOWN 에 이유만 남긴다
import { accessSync, constants, existsSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import { isObject } from "../../core/json.ts"
import type { LimitEvidence } from "../../core/model-limits.ts"
import { run } from "../proc.ts"

const TIMEOUT_MS = 15_000
const BILLING_TIMEOUT_MS = 10_000
const BILLING_BASE = "https://cli-chat-proxy.grok.com/v1"
const AUTH_ISSUER = "https://auth.x.ai"
const MIN_TOKEN_TTL_MS = 5 * 60_000
const PERIOD_LABEL: Record<string, string> = { weekly: "주간", daily: "일간", monthly: "월간" }

function unknown(reason: string): LimitEvidence {
  return { windows: [], unknown: reason }
}

function dateMs(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN
}

function versionKey(name: string): number[] {
  return name.split(".").map((part) => Number.parseInt(part, 10) || 0)
}

function newerFirst(a: string, b: string): number {
  const [x, y] = [versionKey(a), versionKey(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
  }
  return 0
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue
    const file = join(dir, name)
    try {
      accessSync(file, constants.X_OK)
      return file
    } catch {
      /* 다음 폴더 */
    }
  }
  return null
}

// Orca 가 grok 을 PATH 밖(agent-runtimes)에 두므로 PATH 에 없으면 그 자리도 본다. 둘 다 없으면 이름 `grok` 을 쓴다(127 로 미확인)
export function grokBin(home = homedir()): string {
  const fixed = process.env.GROK_BIN
  if (fixed !== undefined) return fixed
  const found = onPath("grok")
  if (found) return found
  const runtimes = join(home, "Library", "Application Support", "orca", "agent-runtimes", "grok")
  try {
    for (const version of readdirSync(runtimes).sort(newerFirst)) {
      const bin = join(runtimes, version, "bin", "grok")
      if (existsSync(bin)) return bin
    }
  } catch {
    /* Orca 가 grok 을 설치하지 않은 머신 */
  }
  return "grok"
}

// 확인한 성공 응답만 창으로 옮긴다. 필요한 값이 빠졌거나 유효하지 않으면 미확인이다
export function parseGrokUsage(stdout: string): LimitEvidence {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return unknown("grok usage 응답이 JSON 이 아니다")
  }
  if (!isObject(data) || data.status !== "ok") return unknown("grok usage 응답이 성공 상태가 아니다")
  const { period, usedPercent, resetsAt } = data
  if (typeof period !== "string" || !period.trim()) return unknown("grok usage 응답에 한도 기간이 없다")
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return unknown("grok usage 응답에 사용률이 없다")
  const reset = dateMs(resetsAt)
  if (!Number.isFinite(reset)) return unknown("grok usage 응답에 초기화 시각이 없다")
  return { windows: [{ label: PERIOD_LABEL[period] ?? period, used: usedPercent, resetsAt: reset }] }
}

// 요금제 한도는 계정 전체라 모델과 관계없이 같은 창이다. 한 판정에서 한 번만 부르도록 launch-limits 가 결과를 재사용한다
function readGrokUsage(bin: string, timeoutMs: number): LimitEvidence {
  if (!bin) return unknown("grok 실행 파일을 정하지 않았다")
  const result = run([bin, "usage", "--json"], { timeoutMs })
  if (result.timedOut) return unknown(`grok usage 가 ${timeoutMs / 1000}초 안에 끝나지 않았다`)
  if (result.code === 127) return unknown("grok 실행 파일을 찾지 못했다")
  if (result.code !== 0) return unknown(`grok usage 가 요금제 한도를 내지 않았다(종료 코드 ${result.code})`)
  return parseGrokUsage(result.stdout)
}

function headerValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value)
}

function billingHeaders(grokHome: string): { headers: string } | { error: string } {
  let auth: unknown
  try {
    auth = JSON.parse(readFileSync(join(grokHome, "auth.json"), "utf8"))
  } catch {
    return { error: "Grok 결제 인증 파일을 읽지 못했다" }
  }
  if (!isObject(auth)) return { error: "Grok 결제 인증 파일에 로그인 정보가 없다" }
  let expired = false
  for (const [issuer, session] of Object.entries(auth)) {
    if (issuer !== AUTH_ISSUER && !issuer.startsWith(`${AUTH_ISSUER}::`)) continue
    if (!isObject(session) || !headerValue(session.key) || !headerValue(session.user_id)) continue
    const expiresAt = dateMs(session.expires_at)
    if (!Number.isFinite(expiresAt)) continue
    if (expiresAt - Date.now() < MIN_TOKEN_TTL_MS) {
      expired = true
      continue
    }
    return { headers: `Authorization: Bearer ${session.key}\nX-XAI-Token-Auth: xai-grok-cli\nAccept: application/json\nx-userid: ${session.user_id}\n` }
  }
  return { error: expired ? "로그인 만료(grok 을 한 번 실행)" : "Grok 결제 API 에 쓸 로그인 정보가 없다" }
}

type BillingConfig = Record<string, unknown>

function requestBilling(url: string, headers: string): { config: BillingConfig } | { error: string } {
  // curl 설정과 리다이렉트를 사용하지 않고, 인증 헤더는 인자 대신 표준 입력으로 넘긴다.
  const result = run(["curl", "--disable", "--silent", "--globoff", "--proto", "=https,http", "--header", "@-", "--write-out", "\n%{http_code}", "--url", url], {
    input: headers,
    timeoutMs: BILLING_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  })
  if (result.timedOut) return { error: "Grok 결제 API 가 10초 안에 응답하지 않았다" }
  if (result.code !== 0) return { error: "Grok 결제 API 에 접속하지 못했다" }
  const end = result.stdout.lastIndexOf("\n")
  const status = result.stdout.slice(end + 1)
  if (status === "401" || status === "403") return { error: "Grok 결제 API 인증에 실패했다(grok 을 한 번 실행)" }
  if (!/^2[0-9]{2}$/.test(status)) return { error: "Grok 결제 API 요청에 실패했다" }
  let data: unknown
  try {
    data = JSON.parse(result.stdout.slice(0, end))
  } catch {
    return { error: "Grok 결제 API 응답이 JSON 이 아니다" }
  }
  if (!isObject(data)) return { error: "Grok 결제 API 응답에 요금제 정보가 없다" }
  return { config: isObject(data.config) ? data.config : data }
}

function billingWindow(label: string, used: number, config: BillingConfig): LimitEvidence | null {
  const period = isObject(config.currentPeriod) ? config.currentPeriod : null
  const resetsAt = dateMs(period?.end ?? config.billingPeriodEnd)
  return Number.isFinite(resetsAt) ? { windows: [{ label, used: Math.min(100, Math.max(0, used)), resetsAt }] } : null
}

function amount(value: unknown): number {
  if (!isObject(value)) return NaN
  const val = value.val
  if (typeof val === "number") return val
  return typeof val === "string" && val.trim() ? Number(val) : NaN
}

function emptyWeeklyLimit(config: BillingConfig): LimitEvidence | null {
  const period = config.currentPeriod
  return isObject(period) && period.type === "USAGE_PERIOD_TYPE_WEEKLY" && dateMs(period.start) === dateMs(config.billingPeriodStart) && dateMs(period.end) === dateMs(config.billingPeriodEnd)
    ? billingWindow("주간", 0, config)
    : null
}

export function readGrokBillingLimits(grokHome = process.env.GROK_HOME || join(homedir(), ".grok")): LimitEvidence {
  const auth = billingHeaders(grokHome)
  if ("error" in auth) return unknown(auth.error)
  const base = (process.env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim() || BILLING_BASE).replace(/\/+$/, "")
  const credits = requestBilling(`${base}/billing?format=credits`, auth.headers)
  if ("error" in credits) return unknown(credits.error)
  const percent = credits.config.creditUsagePercent
  if (typeof percent === "number" && Number.isFinite(percent)) {
    return billingWindow("주간", percent, credits.config) ?? unknown("Grok 결제 API 응답에 주간 초기화 시각이 없다")
  }

  const billing = requestBilling(`${base}/billing`, auth.headers)
  if ("error" in billing) return unknown(billing.error)
  const limit = amount(billing.config.monthlyLimit)
  const used = amount(billing.config.used)
  if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used)) {
    return billingWindow("월간", (used / limit) * 100, billing.config) ?? unknown("Grok 결제 API 응답에 월간 초기화 시각이 없다")
  }
  const emptyWeek = percent === undefined ? emptyWeeklyLimit(credits.config) : null
  return emptyWeek ?? unknown("Grok 결제 API 응답에 사용률이 없다")
}

export function readGrokLimits(bin = grokBin(), timeoutMs = TIMEOUT_MS): LimitEvidence {
  const usage = readGrokUsage(bin, timeoutMs)
  if (usage.windows.length) return usage
  const billing = readGrokBillingLimits()
  return billing.unknown ? unknown(`${usage.unknown}. ${billing.unknown}`) : billing
}
