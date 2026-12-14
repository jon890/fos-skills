// 읽기 전용 모델 추천(smart-routing 스펙 REQ16~REQ18). 모델 표의 행 하나에서 후보를 점수순으로 낸다.
// 계약은 docs/features/smart-routing/design.md 의 「후보 값과 점수」 다. 계산은 lib/usage/dashboard-data.ts 의 recommendation 이 맡아 대시보드 추천 탭과 같다.
// 사용법: orch routing recommend --row <행> [--json]
//     기록은 이 맥에 등록된 모든 저장소의 최근 4주 실측 기록이다(DECISION35). 저장소 목록은 ORCH_DASHBOARD_REPOS(줄로 나눈 경로)가 있으면 그것이다.
//     한도는 띄우기와 같은 판독(lib/accounts/launch-limits.ts)으로 순위를 받은 후보만 읽는다.
// 출력 줄:
//     ROUTING-RECOMMEND row=<행> rank=<순위|-> candidate="<에이전트 모델 effort>" verdict=<판정|-> score=<점수|-> prs=<PR 수> merged=<머지 수>
//         cost_per_pr_usd=<값|이유> merge_minutes_median=<값|이유> limit_share_pct=<값|이유> ci_failures_per_pr=<값|이유>
//         severe_per_pr=<값|이유> redispatch_ratio=<값|이유> limit=<ok|exhausted|unknown> top=<yes|no>   (실제로는 한 줄)
//     누락은 토큰 없는 PR 수(cost_token_missing_prs)와 단가 없는 조각 수(cost_missing)로 센다.
//     ROUTING-RECOMMEND-TOP row=<행> candidate="<1등>"   또는   ROUTING-RECOMMEND-TOP row=<행> none
//     판정은 core/routing-score.ts 가 정한다. 행 밖 기록은 "후보 밖"으로 보인다. 한도 소진 후보는 순위를 받지만 top 이 아니다.
// 종료 코드: 0 성공, 1 읽기 실패, 2 사용법 오류(--row 가 없거나 모델 표에 없는 행).
import { parseArgs } from 'node:util'
import { expandArgs } from '../lib/args.ts'
import { mainCheckout } from '../lib/git.ts'
import { readModelPrices } from '../lib/usage/model-prices.ts'
import { launchLimits } from '../lib/accounts/launch-limits.ts'
import { createCoordinatorReader } from '../lib/usage/coordinator-tokens.ts'
import { limitStateReader, recommendation, snapshot, type Context } from '../lib/usage/dashboard-data.ts'
import { workerName, type Ranked } from '../core/routing-score.ts'
import type { Value } from '../core/routing-candidates.ts'

const USAGE = 'orch routing recommend --row <행> [--json]'
const options = { row: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const

const show = (v: Value, digits: number, scale = 1) => (v.value === null ? JSON.stringify(v.reason) : String(Number((v.value * scale).toFixed(digits))))

export function line(row: string, c: Ranked): string {
  return [
    `ROUTING-RECOMMEND row=${row}`,
    `rank=${c.rank ?? '-'}`,
    `candidate=${JSON.stringify(workerName(c))}`,
    `verdict=${c.verdict ? JSON.stringify(c.verdict) : '-'}`,
    `score=${c.score === null ? '-' : Number(c.score.toFixed(3))}`,
    `prs=${c.prs}`,
    `merged=${c.merged}`,
    `cost_per_pr_usd=${show(c.cost_per_pr, 4)}`,
    `merge_minutes_median=${show(c.merge_minutes_median, 1)}`,
    `limit_share_pct=${show(c.limit_share_per_pr, 3)}`,
    `ci_failures_per_pr=${show(c.ci_failures_per_pr, 2)}`,
    `severe_per_pr=${show(c.severe_per_pr, 2)}`,
    `redispatch_ratio=${show(c.redispatch_ratio, 2)}`,
    `limit=${c.limit}`,
    `top=${c.top ? 'yes' : 'no'}`,
    ...(c.cost_token_missing_prs ? [`cost_token_missing_prs=${c.cost_token_missing_prs}`] : []),
    ...(c.cost_per_pr.missing ? [`cost_missing=${c.cost_per_pr.missing}`] : []),
  ].join(' ')
}

export function main(argv: string[]): number {
  let args: { row?: string; json?: boolean; help?: boolean }
  try {
    args = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!args.row) {
    process.stderr.write(`${USAGE}\n--row 가 필요하다\n`)
    return 2
  }
  let home: string | null = null
  try {
    home = mainCheckout(process.cwd())
  } catch {
    home = null
  }
  const now = Date.now()
  const ctx: Context = { now, prices: readModelPrices(), home, coordinator: createCoordinatorReader(), limits: limitStateReader(launchLimits(false, now), now) }
  const got = recommendation(snapshot(ctx), ctx, args.row)
  if (got.row === null) {
    process.stderr.write(`${USAGE}\n모델 표에 없는 행이다: ${args.row}. 행: ${got.rows.join(', ')}\n`)
    return 2
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ row: got.row, candidates: got.candidates, top: got.top }, null, 2)}\n`)
    return 0
  }
  for (const c of got.candidates) process.stdout.write(`${line(got.row, c)}\n`)
  process.stdout.write(`ROUTING-RECOMMEND-TOP row=${got.row} ${got.top ? `candidate=${JSON.stringify(workerName(got.top))}` : 'none'}\n`)
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`ROUTING-RECOMMEND-FAIL ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
