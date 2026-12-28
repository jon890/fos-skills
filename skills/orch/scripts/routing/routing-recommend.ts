// 추천 탭과 같은 하루 스냅샷을 읽는다.
// 사용법: orch routing recommend --row <행> [--json]
// 종료 코드: 0 조회 성공(판단 보류 포함), 1 조회 실패, 2 사용법 오류.
import { existsSync } from "node:fs"
import { parseArgs } from "node:util"
import { expandArgs } from "../lib/args.ts"
import { readRoutingPolicy, routingRecommendation } from "../lib/usage/routing-policy.ts"
import { routingSnapshotPath } from "../lib/usage/routing-snapshot.ts"
import type { StoredCandidate } from "../lib/usage/routing-policy.schema.ts"
import { workerName } from "../core/routing-score.ts"
import { SIZE_BUCKETS, type Metric } from "../core/routing-candidates.ts"
import { renderHelp } from "../lib/help/format.ts"
import { ROUTING_RECOMMEND } from "../lib/help/routing.ts"

const USAGE = "orch routing recommend --row <행> [--json]"
const options = { row: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const

const number = (value: number | null | undefined) => (value == null ? "-" : Number(value.toFixed(4)))

const show = (m: Metric | undefined) =>
  m === undefined ? "미기록" : [m.value == null ? "미기록" : number(m.value), `관측 ${m.observed}건`, ...Object.entries(m.reasons).map(([reason, count]) => `${reason} ${count}건`)].join(" · ")

function lines(row: string, c: StoredCandidate): string[] {
  return [
    [
      `ROUTING-RECOMMEND row=${row}`,
      `rank=${c.rank ?? "-"}`,
      `candidate=${JSON.stringify(workerName(c))}`,
      `verdict=${c.verdict ? JSON.stringify(c.verdict) : "-"}`,
      `prs=${c.prs ?? "-"}`,
      `merged=${c.merged ?? "-"}`,
      `weighted_cost_usd=${number(c.weighted_cost)}`,
      `weighted_minutes=${number(c.weighted_minutes)}`,
      `top=${c.rank === 1 ? "yes" : "no"}`,
      `ratio=${number(c.ratio)}`,
    ].join(" "),
    ...[...SIZE_BUCKETS, ...(c.prs === undefined ? [] : ["전체 참고" as const])].map((size) => {
      const cell = size === "전체 참고" ? c : c.by_size[size]
      return `  ${size} 비용 ${show(cell.cost_per_pr)} | 시간 ${show(cell.merge_minutes_median)} | CI 실패 ${show(cell.ci_failures_per_pr)} | 재배정 ${show(cell.redispatch_ratio)} | 재수정 ${show(cell.follow_up_ratio)} | 질문 ${show(cell.human_questions_per_pr)} | 첫 리뷰 심각 지적 ${show(cell.severe_per_pr)}`
    }),
    ...c.issues.map(({ bucket, metric, reason, value, required }) => `  ${bucket} ${metric}: ${reason} (${value}, 기준 ${required})`),
  ]
}

export function main(argv: string[]): number {
  let args: { row?: string; json?: boolean; help?: boolean }
  try {
    args = parseArgs({ args: expandArgs(argv, options), options }).values
  } catch (e) {
    process.stderr.write(`${USAGE}\n${(e as Error).message}\n다음: orch routing recommend --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (args.help) {
    process.stdout.write(`${renderHelp(ROUTING_RECOMMEND)}\n`)
    return 0
  }
  if (!args.row) {
    process.stderr.write(`${USAGE}\n--row 가 필요하다\n다음: orch routing recommend --help 로 옵션을 확인한다\n`)
    return 2
  }

  try {
    const row = args.row
    const policy = readRoutingPolicy()
    // 파일이 없으면 아직 계산하지 않은 것이고, 있는데 읽지 못하면 조회 실패다
    if (policy === null && existsSync(routingSnapshotPath())) throw new Error(`하루 스냅샷을 읽지 못했다: ${routingSnapshotPath()}`)
    const { rows, ...got } = routingRecommendation(policy, row)
    if (got.row === null) {
      process.stderr.write(`${USAGE}\n모델 표에 없는 행이다: ${row}. 행: ${rows.join(", ")}\n`)
      return 2
    }
    if (args.json) {
      process.stdout.write(`${JSON.stringify(got, null, 2)}\n`)
      return 0
    }
    const weights = got.size_weights
    const output = [
      weights ? `입력 크기 비중 ${SIZE_BUCKETS.map((size) => `${size} ${number(weights[size] * 100)}%`).join(", ")}` : "판단 보류 · 크기 비중 없음",
      ...(got.size_works ? [`크기 비중을 정한 작업 ${got.size_works.total}건 · 할 일 수로만 등급을 정한 작업 ${got.size_works.todos_only}건`] : []),
      ...(got.held_reason ? [`순위를 다시 계산하지 못했다 · ${got.held_reason}`] : []),
      `현재 기본 후보 ${got.default_candidate ? workerName(got.default_candidate) : "없음"}`,
      ...(got.distribution === "withheld" ? ["배정 비율 없음"] : []),
      ...(got.excluded_mixed ? [`모델이 섞여 비교에서 뺀 PR ${got.excluded_mixed}건`] : []),
      ...got.candidates.flatMap((c) => lines(row, c)),
      ...(got.history ?? []).map(
        ({ at, from, to, reason }) => `기본 후보 변경 ${new Date(at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} ${workerName(from)} → ${workerName(to)} (${reason})`,
      ),
      `ROUTING-RECOMMEND-TOP row=${row} ${got.top ? `candidate=${JSON.stringify(workerName(got.top))}` : "none"}`,
    ]
    process.stdout.write(`${output.join("\n")}\n`)
    return 0
  } catch (e) {
    process.stderr.write(`ROUTING-RECOMMEND-FAIL ${(e as Error).message}. 다음: 메시지가 가리키는 파일을 확인하고 다시 부른다\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
