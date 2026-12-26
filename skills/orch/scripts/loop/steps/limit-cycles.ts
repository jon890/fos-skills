// 한도 주기 기록: 30분마다 이 맥의 선택 계정 한도를 읽어 lib/usage/limit-cycles.ts 의 recordLimitCycles 로 남긴다(model-measurement 설계 「계정 기록」).
//     띄우기가 없는 동안에도 주기 끝 가까운 값을 남겨 주기마다 늘어난 % 가 작게 나오지 않게 한다.
//     간격은 이 저장소 기록의 가장 늦은 last_at 과 이 루프의 마지막 시도 시각 가운데 늦은 쪽으로 잰다. 판독은 Claude, Codex 기본 한도, Grok 셋이다.
//     기록 파일이 없는 저장소(worker 를 띄운 적이 없다)는 읽지 않는다. 첫 띄우기가 파일을 만든 뒤부터 이어 쌓는다. 쓰지 않는 저장소의 루프가 계정 조회를 부르지 않게 하려는 것이다.
//     읽기나 쓰기에 실패하면 errors 의 limit-cycles 에 이유를 두고(로그 한 줄 LIMIT-CYCLES-FAIL) 다음 간격에 다시 한다. 다른 단계를 막지 않는다.
import { CURRENT_FAMILY_IDS } from "../../core/model-names.ts"
import { launchLimits } from "../../lib/accounts/launch-limits.ts"
import { readLimitCycles, recordLimitCycles } from "../../lib/usage/limit-cycles.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { log, oneLine } from "./shared.ts"

export const LIMIT_CYCLES_INTERVAL_MS = 30 * 60_000
// 제공자마다 기본 한도 창을 고르는 모델. 모델 전용 창(Opus 주간, Codex 모델별 한도)도 함께 나오면 기록만 한다
const PROBES = [
  ["claude", CURRENT_FAMILY_IDS.opus],
  ["codex", "gpt-6.2-sol"],
  ["grok", "grok-4.7"],
] as const

// 저장소마다 마지막으로 판독을 시도한 시각. 판독이 모두 실패해 기록이 갱신되지 않아도 다음 시도까지 간격을 지키려는 것이다.
// 상주 루프 안에서만 기억한다. 루프를 다시 띄우면 첫 틱에 한 번 더 읽는다
const attempted = new Map<string, number>()

export const markLimitCyclesAttempt = (repo: string, now: number): void => {
  attempted.set(repo, now)
}

export function limitCyclesDue(repo: string, now: number): boolean {
  const cycles = Object.values(readLimitCycles(repo))
  if (!cycles.length) return false
  const last = Math.max(0, attempted.get(repo) ?? 0, ...cycles.map((c) => Date.parse(c.last_at)).filter(Number.isFinite))
  return now - last >= LIMIT_CYCLES_INTERVAL_MS
}

export async function recordCycles(ctx: StepContext, _state: StepState): Promise<StepResult> {
  const errors: Record<string, string | null> = {}
  const now = Date.now()
  try {
    if (!limitCyclesDue(ctx.repo, now)) return { errors }
    markLimitCyclesAttempt(ctx.repo, now)
    const usage = launchLimits(false, now)
    for (const [provider, model] of PROBES) usage.read(provider, model)
    recordLimitCycles(ctx.repo, usage.readings())
    if (typeof ctx.previous?.["limit-cycles"] === "string") errors["limit-cycles"] = null
  } catch (e) {
    log(`LIMIT-CYCLES-FAIL ${oneLine(e)}`)
    errors["limit-cycles"] = oneLine(e)
  }
  return { errors }
}
