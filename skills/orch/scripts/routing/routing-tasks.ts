// 작업별 비용 보기(model-measurement 스펙 REQ3). 실측 기록은 고치지 않는다. 옛 Codex 기록의 보정 배율이 없으면 재서 codex-token-factor.json 에 한 번 적는다(lib/usage/codex-token-factor.ts).
// PR 마다 토큰과 API 환산 비용을 한 줄씩 낸다.
// 계약은 docs/features/routing/model-measurement/design.md 의 「단가표」 다.
// 사용법: orch routing tasks [--repo DIR]... [--since YYYY-MM-DD] [--json]
//     --repo 를 여럿 주면 그 저장소들의 실측 기록을 합친다. 없으면 지금 저장소 하나다.
//     --since 는 PR 종료일(UTC)부터 포함한다.
// 출력 줄:
//     ROUTING-TASK repo=<저장소> pr=<번호> outcome=<merged|closed> ended=<시각> model=<PR 을 연 모델> tokens=<JSON|"토큰 기록 없음"> cost_usd=<값|이유>
//     값이 없으면 0 이 아니라 이유("토큰 기록 없음", "단가 없음")다. 옛 Codex 기록의 토큰은 보정해 읽는다(core/task-cost.ts).
//     cost_usd 는 dispatch 마다 그 모델 단가로 더한다. dispatch 별 토큰이 없는 옛 기록만 PR 을 연 모델 단가를 쓴다(core/task-cost.ts 의 recordCost).
// 종료 코드: 0 성공(손상 줄 경고 포함), 1 파일 읽기 실패, 2 사용법 오류.
import { existsSync, realpathSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { routingLogFile, routingRecords } from "../lib/usage/routing-log.ts"
import type { RoutingRecord } from "../lib/usage/routing-log.schema.ts"
import { reportable } from "../lib/usage/routing-report.ts"
import { modelPrices } from "../lib/usage/model-prices.ts"
import { codexTokenFactor, measureCodexFactor } from "../lib/usage/codex-token-factor.ts"
import { mainCheckout } from "../lib/git.ts"
import { real } from "../lib/fs.ts"
import { orchDir } from "../lib/paths.ts"
import { canonicalModel, usedModel } from "../core/model-names.ts"
import { NO_TOKENS, recordCost, recordTokens } from "../core/task-cost.ts"
import { renderHelp } from "../lib/help/format.ts"
import { ROUTING_TASKS } from "../lib/help/routing.ts"

const USAGE = "orch routing tasks [--repo DIR]... [--since YYYY-MM-DD] [--json]"
const options = { repo: { type: "string", multiple: true }, since: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const

export function main(argv: string[]): number {
  let args: { repo?: string[]; since?: string; json?: boolean; help?: boolean }
  try {
    args = parseArgs({ args: expandArgs(argv, options), options }).values
    if (args.since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(args.since) || !Number.isFinite(Date.parse(args.since)) || new Date(args.since).toISOString().slice(0, 10) !== args.since))
      throw new Error("--since 는 YYYY-MM-DD 날짜다")
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n다음: orch routing tasks --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${renderHelp(ROUTING_TASKS)}\n`)
    return 0
  }
  const repos = [...new Set((args.repo ?? [process.cwd()]).map((repo) => mainCheckout(real(repo))))]
  const warn = (e: Error) => process.stderr.write(`ROUTING-LOG-WARN ${e.message}\n`)
  const records = new Map<string, RoutingRecord>()
  for (const repo of repos) {
    const file = routingLogFile(repo)
    if (!file.read((path) => statSync(path, { throwIfNoEntry: false }))) {
      warn(new Error(`${file}: 기록 없음`))
      continue
    }
    for (const record of routingRecords(repo, warn)) {
      if (!reportable(record)) {
        warn(new Error(`${file}: PR ${record.pr}: 집계 필드 형식 오류`))
        continue
      }
      const key = JSON.stringify([record.repo, record.pr])
      const previous = records.get(key)
      if (!previous || (previous.outcome !== "merged" && record.outcome === "merged")) records.set(key, record)
    }
  }
  const prices = modelPrices()
  // 읽기 명령이라 orch 를 쓰지 않는 폴더에 잰 값을 남기며 작업 폴더를 만들지 않는다
  const factor = existsSync(orchDir(repos[0])) ? codexTokenFactor(repos[0]) : measureCodexFactor()
  const all = [...records.values()]
  const ended = (r: RoutingRecord) => r.merged_at ?? r.closed_at!
  const rows = all
    .filter((r) => !args.since || Date.parse(ended(r)) >= Date.parse(args.since))
    .sort((a, b) => Date.parse(ended(a)) - Date.parse(ended(b)))
    .map((r) => {
      const opener = r.dispatches.find((d) => d.opened_pr)!
      const tokens = recordTokens(r, factor)
      const cost = recordCost(r, factor, prices)
      return {
        repo: r.repo,
        pr: r.pr,
        outcome: r.outcome,
        ended: ended(r),
        model: canonicalModel(usedModel(opener)),
        tokens: tokens ?? { value: null, reason: NO_TOKENS },
        cost_usd: cost,
      }
    })
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ tasks: rows }, null, 2)}\n`)
    return 0
  }
  const show = (v: { value: number | null; reason?: string }, digits: number) => (v.value === null ? JSON.stringify(v.reason) : String(Number(v.value.toFixed(digits))))
  for (const row of rows) {
    const tokens = "reason" in row.tokens ? JSON.stringify(row.tokens.reason) : JSON.stringify(row.tokens)
    process.stdout.write(`ROUTING-TASK repo=${row.repo} pr=${row.pr} outcome=${row.outcome} ended=${row.ended} model=${row.model ?? "-"} tokens=${tokens} cost_usd=${show(row.cost_usd, 4)}\n`)
  }
  return 0
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`ROUTING-TASKS-FAIL ${(e as Error).message}. 다음: 메시지가 가리키는 파일을 확인하고 다시 부른다\n`)
    process.exitCode = 1
  }
}
