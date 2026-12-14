// 읽기 전용 작업별 비용 보기(smart-routing 스펙 REQ5). PR 마다 토큰, API 환산 비용, 주간 한도 가운데 쓴 비율을 한 줄씩 낸다.
// 계약은 docs/features/smart-routing/design.md 의 「한도 비율 계산」 과 「단가표」 다.
// 사용법: orch routing tasks [--repo DIR]... [--since YYYY-MM-DD] [--json]
//     --repo 를 여럿 주면 그 저장소들의 실측 기록과 한도 주기 기록을 합쳐 주기마다 나눈다. 없으면 지금 저장소 하나다.
//     --since 는 PR 종료일(UTC)부터 포함한다. 한도 비율 계산은 --since 와 상관없이 읽은 모든 기록으로 나눈다.
// 출력 줄:
//     ROUTING-TASK repo=<저장소> pr=<번호> outcome=<merged|closed> ended=<시각> model=<PR 을 연 모델> tokens=<JSON|"토큰 기록 없음"> cost_usd=<값|이유> limit_share_pct=<값|이유>
//     ROUTING-TASKS-NOTE <코디네이터 몫 안내>
//     값이 없으면 0 이 아니라 이유("토큰 기록 없음", "단가 없음", "한도 모름")다. 옛 Codex 기록의 토큰은 보정해 읽는다(core/task-cost.ts).
//     cost_usd 는 dispatch 마다 그 모델 단가로 더한다. dispatch 별 토큰이 없는 옛 기록만 PR 을 연 모델 단가를 쓴다(core/task-cost.ts 의 recordCost).
// 종료 코드: 0 성공(손상 줄 경고 포함), 1 파일 읽기 실패, 2 사용법 오류.
import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { join } from 'node:path'
import { expandArgs } from '../lib/args.ts'
import { routingRecords, type RoutingRecord } from '../lib/usage/routing-log.ts'
import { reportable } from '../lib/usage/routing-report.ts'
import { readModelPrices } from '../lib/usage/model-prices.ts'
import { codexTokenFactor } from '../lib/usage/codex-token-factor.ts'
import { combineCycles, readLimitCycles } from '../lib/usage/limit-cycles.ts'
import { pathOf } from '../lib/paths.ts'
import { mainCheckout } from '../lib/git.ts'
import { real } from '../lib/fs.ts'
import { canonicalModel } from '../core/model-names.ts'
import { NO_TOKENS, recordCost, recordTokens } from '../core/task-cost.ts'
import { COORDINATOR_NOTE, limitShares } from '../core/limit-share.ts'

const USAGE = 'orch routing tasks [--repo DIR]... [--since YYYY-MM-DD] [--json]'
const options = { repo: { type: 'string', multiple: true }, since: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } as const

export function main(argv: string[]): number {
  let args: { repo?: string[]; since?: string; json?: boolean; help?: boolean }
  try {
    args = parseArgs({ args: expandArgs(argv, options), options }).values
    if (args.since && (!/^\d{4}-\d{2}-\d{2}$/.test(args.since) || !Number.isFinite(Date.parse(args.since)) || new Date(args.since).toISOString().slice(0, 10) !== args.since))
      throw new Error('--since 는 YYYY-MM-DD 날짜다')
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  const repos = [...new Set((args.repo ?? [process.cwd()]).map((repo) => mainCheckout(real(repo))))]
  const warn = (e: Error) => process.stderr.write(`ROUTING-LOG-WARN ${e.message}\n`)
  const records = new Map<string, RoutingRecord>()
  for (const repo of repos)
    for (const record of routingRecords(repo, warn)) {
      if (!reportable(record)) {
        warn(new Error(`${join(pathOf('state', repo), 'routing-log.jsonl')}: PR ${record.pr}: 집계 필드 형식 오류`))
        continue
      }
      const key = JSON.stringify([record.repo, record.pr])
      const previous = records.get(key)
      if (!previous || (previous.outcome !== 'merged' && record.outcome === 'merged')) records.set(key, record)
    }
  const prices = readModelPrices()
  const factor = codexTokenFactor(repos[0])
  const all = [...records.values()]
  const shares = limitShares(all, Object.values(combineCycles(repos.map(readLimitCycles))), prices, factor)
  const ended = (r: RoutingRecord) => r.merged_at ?? r.closed_at!
  const rows = all
    .filter((r) => !args.since || Date.parse(ended(r)) >= Date.parse(args.since))
    .sort((a, b) => Date.parse(ended(a)) - Date.parse(ended(b)))
    .map((r) => {
      const opener = r.dispatches.find((d) => d.opened_pr)!
      const tokens = recordTokens(r, factor)
      const cost = recordCost(r, factor, prices)
      const share = shares.get(`${r.repo}#${r.pr}`) ?? { value: null, reason: NO_TOKENS }
      return {
        repo: r.repo,
        pr: r.pr,
        outcome: r.outcome,
        ended: ended(r),
        model: canonicalModel(opener.effective?.model),
        tokens: tokens ?? { value: null, reason: NO_TOKENS },
        cost_usd: cost,
        limit_share_pct: share,
      }
    })
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ tasks: rows, note: COORDINATOR_NOTE }, null, 2)}\n`)
    return 0
  }
  const show = (v: { value: number | null; reason?: string }, digits: number) => (v.value === null ? JSON.stringify(v.reason) : String(Number(v.value.toFixed(digits))))
  for (const row of rows) {
    const tokens = 'reason' in row.tokens ? JSON.stringify(row.tokens.reason) : JSON.stringify(row.tokens)
    process.stdout.write(
      `ROUTING-TASK repo=${row.repo} pr=${row.pr} outcome=${row.outcome} ended=${row.ended} model=${row.model ?? '-'} tokens=${tokens} cost_usd=${show(row.cost_usd, 4)} limit_share_pct=${show(row.limit_share_pct, 3)}\n`,
    )
  }
  process.stdout.write(`ROUTING-TASKS-NOTE ${COORDINATOR_NOTE}\n`)
  return 0
}
// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`ROUTING-TASKS-FAIL ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
