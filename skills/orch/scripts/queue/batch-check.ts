// 사용법: orch queue batch-check <PR>... [--repo DIR]
//
// 넘긴 PR 을 한 번의 CI 로 묶어 머지할 수 있는지 미리 본다. 읽기만 한다. 머지하지 않고 GitHub 와 묶음 기록을 바꾸지 않는다.
// 고르는 규칙은 `orch queue merge --batch` 와 같다(steps/batch-pick.ts).
// 필수 체크, 겹침 규칙 등은 설정의 queue 절에서 읽는다. 명령줄로 바꾸지 않는다.
//
// 출력은 넘긴 순서대로 PR 마다 한 줄이다. 같은 번호를 두 번 주면 한 번만 본다.
//   BATCH-OK <PR>                  첫 묶음에 든다
//   BATCH-NEXT <PR> <이유>          묶을 수 있지만 첫 묶음이 찼다. 앞 묶음이 끝난 뒤 검사한다
//   BATCH-ALONE <PR> <이유>         묶을 수 있는 PR 이 이것 하나라 묶지 않는다
//   BATCH-REJECT <PR> <이유>; ...   묶을 수 없다. 걸린 이유를 모두 적는다
//   BATCH-OFF <이유>; ...           저장소가 묶기를 막는다. PR 은 보지 않는다
// 종료 코드: 0 모두 묶을 수 있음, 1 묶지 못하는 PR 이 있거나 저장소가 막음(읽지 못함 포함),
//   2 사용법이나 설정 오류(queue.batch 가 꺼진 것 포함), 3 GitHub 에 연결하지 못했거나 API 한도에 걸림

import { dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs as parseNodeArgs } from "node:util"
import { pickBatch, type BatchCandidate } from "../core/batch.ts"
import { allowNoChecksOf, batchOf } from "../core/queue-settings.ts"
import { expandArgs } from "../lib/args.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { repoArgProblem } from "../lib/git.ts"
import { GhOffline, GhRateLimit, withGhRetryableErrors } from "../lib/github/gh.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { BATCH_CHECK } from "../lib/help/queue.ts"
import { oneLine } from "../lib/output.ts"
import { BATCH_DISABLED } from "../lib/queue/batch-entry.ts"
import { queueDefaults } from "../lib/queue/queue-defaults.ts"
import { batchRules, busyMember, judgeMember, offLine, pickLine, repositoryKey } from "./steps/batch-pick.ts"
import { StepState, Usage, type StepContext } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { readQueueEnv } from "./steps/setup.ts"

const SCRIPT = fileURLToPath(import.meta.url)

const print = (line: string): void => void process.stdout.write(`${oneLine(line)}\n`)

async function check(stepContext: StepContext, state: StepState, prs: string[], riskyPaths: readonly RegExp[]): Promise<number> {
  const read = batchRules(state, riskyPaths)
  if (!read.ok) {
    print(offLine(read.off))
    return 1
  }
  const candidates: BatchCandidate[] = []
  const busy = busyMember(state, repositoryKey(read.rules.ref))
  for (const n of prs) {
    const view = await judgeMember(stepContext, state, n, read.rules.policy)
    const batched = view.merged ? null : busy(view.pr)
    candidates.push(batched === null ? view : { ...view, blocks: [batched, ...view.blocks] })
  }
  const picks = pickBatch(candidates, read.rules.overlap)
  for (const pick of picks) print(pickLine(pick))
  return picks.every((pick) => pick.state === "first" || pick.state === "next") ? 0 : 1
}

export async function main(argv: string[]): Promise<number> {
  const options = { repo: { type: "string" }, help: { type: "boolean", short: "h" } } as const
  const stepContext: StepContext = { script: SCRIPT, here: dirname(SCRIPT), sleepScale: 1 }
  let state: StepState
  let prs: string[]
  let riskyPaths: readonly RegExp[]
  try {
    const parsed = parseNodeArgs({ args: expandArgs(argv, options), options, allowPositionals: true, strict: true })
    if (parsed.values.help) {
      console.log(renderHelp(BATCH_CHECK))
      return 0
    }
    prs = [...new Set(parsed.positionals)]
    if (prs.length === 0 || !prs.every((n) => /^[1-9]\d*$/.test(n))) throw new Usage("PR 번호를 하나 이상 준다")
    const repo = parsed.values.repo ?? "."
    const problem = repoArgProblem(repo)
    if (problem) throw new Usage(problem)
    const config = loadConfig(repo)
    const batch = batchOf(config)
    if (!batch) {
      console.error(BATCH_DISABLED)
      return 2
    }
    riskyPaths = batch.riskyPaths
    state = new StepState(parseArgs([...queueDefaults([], config), "--repo", repo, ...prs], "gate"))
    state.allowNoChecks = allowNoChecksOf(config)
    process.chdir(repo)
    state.repoDir = process.cwd()
    readQueueEnv(stepContext, state)
  } catch (error) {
    console.error(oneLine((error as Error).message))
    if (!(error instanceof ConfigError)) console.error(usageLine(BATCH_CHECK))
    return 2
  }
  try {
    return await withGhRetryableErrors(() => check(stepContext, state, prs, riskyPaths))
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      return 2
    }
    const limited = error instanceof GhRateLimit
    if (limited || error instanceof GhOffline) {
      console.error(withNext(limited ? "GitHub API 한도를 넘었다" : "GitHub 에 연결하지 못했다", "잠시 뒤 같은 명령을 다시 실행한다"))
      return 3
    }
    console.error(oneLine(error instanceof Error ? error.message : String(error)))
    return 1
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
