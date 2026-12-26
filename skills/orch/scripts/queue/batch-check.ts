// 사용법: orch queue batch-check <PR>... [--repo DIR]
//
// 넘긴 PR 을 한 번의 CI 로 묶어 머지할 수 있는지 미리 본다. 읽기만 한다. 머지하지 않고 GitHub 와 묶음 기록을 바꾸지 않는다.
// 거절하는 까닭은 docs/features/merge/batch-merge/design.md 의 「맡길 때 거절하는 PR」 이 소유하고, 고르는 규칙은 core/batch.ts 에 있다.
// 머지 조건은 머지 큐와 같은 조건 표(core/merge-readiness.ts)에 구성 PR 로 묻는다(batchMember). 규칙을 두 곳에 두지 않는다.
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
import { memberBlocks, pickBatch, type BatchCandidate, type BatchPick, type BatchPolicy } from "../core/batch.ts"
import { isObject } from "../core/json.ts"
import { ciPassed } from "../core/merge-readiness.ts"
import { parseSharedGroup, type JudgeOptions } from "../core/overlap.ts"
import { allowNoChecksOf, batchOf } from "../core/queue-settings.ts"
import { expandArgs } from "../lib/args.ts"
import { parseFixDrafts, type FixDrafts } from "../lib/board/fix-drafts.schema.ts"
import { ConfigError, loadConfig } from "../lib/config.ts"
import { savedText } from "../lib/fs.ts"
import { repoArgProblem } from "../lib/git.ts"
import { apiTarget, GhOffline, GhRateLimit, withGhRetryableErrors } from "../lib/github/gh.ts"
import { github } from "../lib/github/port.ts"
import type { RepoRef } from "../lib/github/types.ts"
import { renderHelp, usageLine } from "../lib/help/format.ts"
import { withNext } from "../lib/help/next.ts"
import { BATCH_CHECK } from "../lib/help/queue.ts"
import { oneLine } from "../lib/output.ts"
import { readinessPolicy } from "../lib/pr/merge-readiness.ts"
import { readBatchRepo } from "../lib/queue/batch-rules.ts"
import { queueDefaults } from "../lib/queue/queue-defaults.ts"
import { stateFile } from "../lib/state-layout.ts"
import { overlapVerdict } from "./overlap_units.ts"
import { askReadiness, loadPr, readOptions } from "./steps/gate.ts"
import { StepState, Stop, Usage, type StepContext } from "./steps/model.ts"
import { parseArgs } from "./steps/options.ts"
import { docsOnly, fetchPrRefs, overlapFiles, prFiles } from "./steps/overlap.ts"
import { gatePr } from "./steps/pr.ts"
import { restPaths, restRepo } from "./steps/rest.ts"
import { readQueueEnv } from "./steps/setup.ts"

const SCRIPT = fileURLToPath(import.meta.url)

const print = (line: string): void => void process.stdout.write(`${oneLine(line)}\n`)

// 지금 머지 큐에 걸면 기준 브랜치를 먼저 합칠 PR 인가. 큐의 규칙(steps/update.ts 의 bringUpToDate)과 같다. 판정하지 못하면 큐처럼 합쳐야 하는 것으로 본다
function needsBase(stepContext: StepContext, state: StepState): boolean {
  const { o, p } = state
  if (!fetchPrRefs(stepContext, state)) return true
  if (o.updateDocs) {
    const shared = overlapFiles(stepContext, state)
    if (shared === null || (shared.length > 0 && docsOnly(stepContext, state))) return true
  }
  if (!o.upToDate) return false
  const behind = github().repos.behindBy({ host: p.apiHost, slug: `${p.owner}/${p.repo}` }, p.base, p.ph)
  if (behind.ok && behind.value.trim() === "0") return false
  if (o.upToDateWhen !== "overlap") return true
  const done = overlapVerdict({
    base: `origin/${p.base}`,
    head: p.ph,
    sharedPaths: o.sharedPaths,
    sharedGroups: o.sharedGroups,
    unitPrefix: o.unitPrefix,
    docsGlob: o.docsGlob,
    unitGroups: o.unitGroups,
  })
  return "error" in done || done.verdict.update
}

// PR 하나를 읽어 거절 이유를 정한다. 조회 실패와 검사 중 바뀐 HEAD 도 거절 이유다. 확인하지 못한 PR 을 묶을 수 있다고 하지 않는다
async function judged(stepContext: StepContext, state: StepState, n: string, policy: BatchPolicy, fixes: FixDrafts): Promise<BatchCandidate> {
  const pr = Number(n)
  const rejected = (why: string): BatchCandidate => ({ pr, paths: [], blocks: [why] })
  try {
    const now = await gatePr(stepContext, state, n)
    if (now.state === "MERGED") return rejected("이미 머지됐다")
    if (now.state !== "OPEN") return rejected(`열린 PR 이 아니다(${now.state})`)
    await loadPr(stepContext, state, n, now)
    const { p } = state
    const paths = restPaths(state, n) ?? prFiles(stepContext, state)
    if (paths === null) return rejected("바뀐 파일을 읽지 못했다")
    const readiness = await askReadiness(stepContext, state, { batchMember: { head: p.ph }, requireQuotaConfirmation: true })
    const facts = {
      base: p.base,
      cross: p.cross,
      paths,
      fixing: Object.hasOwn(fixes, `${p.apiHost}/${p.owner}/${p.repo}#${n}`.toLowerCase()),
      conditions: readiness.reasons.map((reason) => reason.text),
      settled: false,
    }
    const blocks = memberBlocks(facts, policy)
    if (blocks.length > 0) return { pr, paths, blocks }
    const settled = ciPassed(readiness.snapshot, readinessPolicy(state.repoDir, readOptions(stepContext, state))) && !needsBase(stepContext, state)
    return { pr, paths, blocks: memberBlocks({ ...facts, settled }, policy) }
  } catch (error) {
    if (!(error instanceof Stop)) throw error
    return rejected(error.message.startsWith(`${n} `) ? error.message.slice(n.length + 1) : error.message)
  }
}

function resultLine({ pr, state, reasons }: BatchPick): string {
  const word = { first: "BATCH-OK", next: "BATCH-NEXT", alone: "BATCH-ALONE", reject: "BATCH-REJECT" }[state]
  return [word, pr, reasons.join("; ")].filter(Boolean).join(" ")
}

function repoRef(state: StepState): RepoRef | null {
  const known = restRepo(state)
  if (known) return known
  const viewed = github().repos.info(null, "url", { cwd: state.repoDir, cache: false })
  const url = viewed.ok && isObject(viewed.value) ? viewed.value.url : null
  return typeof url === "string" ? apiTarget(url) : null
}

function readFixes(repo: string): FixDrafts {
  const file = stateFile(repo, "fix-drafts.json")
  const text = savedText(file)
  let found: FixDrafts | null = null
  try {
    found = parseFixDrafts(JSON.parse(text ?? "{}"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (!found) throw new Error(`수정 요청 기록을 읽지 못했다: ${file}`)
  return found
}

async function check(stepContext: StepContext, state: StepState, prs: string[], riskyPaths: readonly RegExp[]): Promise<number> {
  const ref = repoRef(state)
  const rules = ref ? readBatchRepo(ref, state.repoDir) : ({ ok: false, error: "GitHub 저장소를 정하지 못했다" } as const)
  const off = rules.ok ? rules.blocks : [rules.error]
  if (!rules.ok || off.length > 0) {
    print(withNext(`BATCH-OFF ${off.join("; ")}`, "`orch queue merge <PR>...` 로 하나씩 머지한다"))
    return 1
  }
  const { o } = state
  const policy: BatchPolicy = { defaultBranch: rules.defaultBranch, riskyPaths, migrationDirs: readinessPolicy(state.repoDir, {}).migrationDirs }
  const overlap: JudgeOptions = {
    sharedPaths: o.sharedPaths,
    sharedGroups: o.sharedGroups.map(parseSharedGroup),
    unitPrefix: o.unitPrefix,
    docsGlobs: o.docsGlob.split(",").filter((glob) => glob),
    groups: o.unitGroups.map((group) => group.split(",")),
  }
  const fixes = readFixes(state.repoDir)
  const candidates: BatchCandidate[] = []
  for (const n of prs) candidates.push(await judged(stepContext, state, n, policy, fixes))
  const picks = pickBatch(candidates, overlap)
  for (const pick of picks) print(resultLine(pick))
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
      console.error(
        withNext(
          "이 저장소는 묶어서 머지하기를 켜지 않았다(queue.batch)",
          `코디네이터가 혼자 검사할 경로를 정해 \`orch config set --json queue.batch '{"enabled":true,"risky_paths":["<경로>"]}'\` 로 켠다`,
        ),
      )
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
