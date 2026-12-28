// 이 저장소의 호출 기록을 세고, 한도 카운터의 지금 상태와 이 컴퓨터의 최근 한 시간 표를 낸다(gh-usage-report.ts).
// 카운터는 실제 조회의 헤더로 읽으므로 PR 목록, 실행 목록, GraphQL 을 하나씩 GitHub 에 묻는다. 묻지 못하면 이유를 줄로 내고 나머지를 낸다.
// 종료 코드: 0 냈다, 1 있는 기록을 읽지 못했다, 2 사용법 오류
import { statSync } from "node:fs"
import { optionValue } from "../lib/args.ts"
import type { GhCall } from "../lib/github/gh-log.schema.ts"
import { renderHelp } from "../lib/help/format.ts"
import { GH_USAGE } from "../lib/help/doctor.ts"
import { counterLines, HOUR, hourTable, machineCalls, readCalls } from "./gh-usage-report.ts"

// REST 로 읽은 PR 목록의 종류(gh-budget.ts 의 apiEndpoint). `pr list` 로 적히는 GraphQL 목록과 나눠 센다
const REST_LIST = "repos/*/*/pulls"
const USAGE = "usage: gh-usage.ts [--repo DIR]"

try {
  const args = process.argv.slice(2)
  const unknown = args.find((arg, i) => !/^(--repo(=.*)?|--help|-h)$/s.test(arg) && args[i - 1] !== "--repo")
  if (unknown !== undefined) throw new Error(`모르는 인자다: ${unknown}`)
  if (args.at(-1) === "--repo") throw new Error("--repo 의 값이 없다")
  const repo = optionValue(args, "--repo") ?? process.cwd()
  if (args.includes("--help") || args.includes("-h")) process.stdout.write(`${renderHelp(GH_USAGE)}\n`)
  // 없는 폴더의 기록은 비어 있어 0회로 나온다
  else if (!statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`--repo 가 디렉터리가 아니다: ${repo}`)
  else process.exitCode = report(repo)
} catch (e) {
  process.stderr.write(`${USAGE}\ngh-usage: ${(e as Error).message}\n`)
  process.exitCode = 2
}

function report(repo: string): number {
  const now = Date.now()
  const tally = () => ({ calls: 0, hits: 0, same: 0 })
  const [hourly, daily, prList, restList] = [tally(), tally(), tally(), tally()]
  let own: GhCall[]
  try {
    own = readCalls(repo, now)
  } catch (e) {
    process.stderr.write(`gh-usage: 호출 기록을 읽지 못했다: ${(e as Error).message}\n`)
    return 1
  }
  for (const row of own) {
    // 한도 초과 표시(rateLimited)나 다른 서비스의 몫(reserved) 때문에 실행하지 않은 호출은 GitHub 에 가지 않아 세지 않는다
    if (row.rateLimited === true || row.reserved === true) continue
    // 304(notModified)는 한도를 쓰지 않아 호출과 나눠 센다
    const count = row.cacheHit ? "hits" : row.notModified === true ? "same" : "calls"
    daily[count]++
    if (Date.parse(row.time) >= now - HOUR) hourly[count]++
    if (row.command === "pr list") prList[count]++
    if (row.endpoint === REST_LIST) restList[count]++
  }
  const rate = ({ calls, hits, same }: ReturnType<typeof tally>) => ((100 * hits) / Math.max(1, calls + hits + same)).toFixed(1) + "%"
  process.stdout.write(`GH-USAGE last-hour calls=${hourly.calls} cache-hits=${hourly.hits} not-modified=${hourly.same}\n`)
  process.stdout.write(
    `GH-USAGE last-day calls=${daily.calls} cache-hits=${daily.hits} hit-rate=${rate(daily)} pr-list-calls=${prList.calls} pr-list-hit-rate=${rate(prList)} not-modified=${daily.same} rest-pr-list-calls=${restList.calls} rest-pr-list-not-modified=${restList.same} rest-pr-list-hit-rate=${rate(restList)}\n`,
  )
  const machine = machineCalls(repo, own, now)
  for (const line of [...counterLines(repo, machine.slug, machine.calls, now), ...hourTable(machine.calls, now), ...machine.lines]) process.stdout.write(`${line}\n`)
  return 0
}
