// 코디네이터가 모델을 고를 때 보는 표를 낸다. 원본은 core/model-table.ts 다. 읽기만 한다.
// 사용법: orch routing models [--grades] [--limits] [--prices] [--json]
//     옵션이 없으면 행마다 일의 성격, 후보, 고르는 기준을 낸다. 옵션을 주면 그 표만 낸다. 여럿이면 차례로 낸다.
// 출력 줄(후보는 `에이전트 모델 effort` 이고 여럿이면 ` / ` 로 나눈다):
//     MODEL-ROW <행> <일의 성격>, 다음 두 줄에 후보와 기준
//     MODEL-GRADE <등급> <모델들>, 다음 줄에 등급이 낮아도 받는 리뷰 후보
//     MODEL-LIMIT <걸린 모델> → <같은 등급 대응을 볼 순서>, 한 단계 아래
//     MODEL-PRICE <모델> 입력, 출력, 캐시 읽기, 캐시 쓰기(1M 토큰당 달러, `-` 는 받지 않는 항목), 확인한 날과 출처
// 종료 코드: 0 성공, 2 사용법 오류.
import { parseArgs } from "node:util"
import { MODEL_PRICES, MODEL_TABLE, type Entry } from "../core/model-table.ts"
import { entryText } from "../lib/accounts/limit-table.ts"
import { expandArgs } from "../lib/args.ts"
import { renderHelp, usageError } from "../lib/help/format.ts"
import { ROUTING_MODELS } from "../lib/help/routing.ts"

const options = { grades: { type: "boolean" }, limits: { type: "boolean" }, prices: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const

const joined = (entries: readonly Entry[], glue: string) => entries.map(entryText).join(glue)
const price = (value: number | null | undefined) => (value === null ? "-" : (value ?? "모름"))

const rows = () => MODEL_TABLE.rows.flatMap(({ id, work, candidates, basis }) => [`MODEL-ROW ${id} ${work}`, `  후보: ${joined(candidates, " / ")}`, `  기준: ${basis}`])

const grades = () => [
  "숫자가 클수록 높다. effort 를 적은 모델은 그 effort 이상일 때 그 등급이고, 같은 계열의 새 세대는 같은 등급이다.",
  "리뷰 모델은 구현 모델과 같은 등급 이상이다. 리뷰 후보에 적힌 모델은 등급이 낮아도 그 줄의 구현을 리뷰할 수 있다.",
  ...MODEL_TABLE.grades.flatMap(({ grade, models, reviewers }) => [`MODEL-GRADE ${grade} ${joined(models, ", ")}`, `  리뷰 후보: ${joined(reviewers, " / ")}`]),
]

const limits = () => [
  "띄우기가 적힌 순서대로 바꾼다. 한 단계 아래는 코디네이터가 직접 고를 때만 쓴다. effort 가 없는 대응은 걸린 모델의 effort 를 따른다. 리뷰면 구현 모델보다 등급이 낮은 것을 뺀다.",
  ...MODEL_TABLE.limits.map(({ from, same, lower }) => `MODEL-LIMIT ${entryText(from)} → ${joined(same, ", ")}. 한 단계 아래: ${lower ? entryText(lower) : "없음. 한도가 풀릴 때까지 기다린다"}`),
]

const prices = () => [
  "1M 토큰당 달러다. `-` 는 받지 않는 항목이라 더하지 않고, 표에 없는 모델의 비용은 단가 없음이다.",
  ...MODEL_PRICES.map(
    (row) => `MODEL-PRICE ${row.model} 입력 ${price(row.input)}, 출력 ${price(row.output)}, 캐시 읽기 ${price(row.cache_read)}, 캐시 쓰기 ${price(row.cache_write)}. 확인 ${row.checked} ${row.source}`,
  ),
]

export function main(argv: string[]): number {
  let args: { grades?: boolean; limits?: boolean; prices?: boolean; json?: boolean; help?: boolean }
  try {
    args = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${usageError(ROUTING_MODELS, (e as Error).message)}\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${renderHelp(ROUTING_MODELS)}\n`)
    return 0
  }
  const picked = { grades: args.grades, limits: args.limits, prices: args.prices }
  const none = !args.grades && !args.limits && !args.prices
  if (args.json) {
    const all = { rows: MODEL_TABLE.rows, grades: MODEL_TABLE.grades, limits: MODEL_TABLE.limits, prices: MODEL_PRICES }
    const out = none ? { rows: all.rows } : Object.fromEntries(Object.entries(all).filter(([name]) => picked[name as keyof typeof picked]))
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    return 0
  }
  const lines = [...(none ? rows() : []), ...(args.grades ? grades() : []), ...(args.limits ? limits() : []), ...(args.prices ? prices() : [])]
  process.stdout.write(`${lines.join("\n")}\n`)
  return 0
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
