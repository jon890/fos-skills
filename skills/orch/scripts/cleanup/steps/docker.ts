// Docker 자원 (저장소마다 머지 큐 로그 뒤에 한 번. --run 이 없어도 한다):
//     config.json 의 docker 절(lib/cleanup/docker.ts 의 dockerRules)이 선언한 컨테이너 가운데 띄운 프로세스가 없는 것과,
//     선언한 이미지 가운데 최근 keep 개와 컨테이너가 쓰는 것을 뺀 태그를 지운다. --apply 가 없으면 지울 것만 낸다.
//     워크트리에 귀속된 compose 컨테이너는 remove-worktree.ts 가 워크트리를 지운 직후 지운다.
//     docker 절이 없어도 끝난 dispatch(워크트리가 없고 살아 있지 않다)의 라벨 자원을 매번 다시 회수한다.
//     후보는 이 저장소의 생성 인덱스와 띄우기 기록이다(lib/cleanup/docker.ts 의 reclaimCandidates, finishedReclaims).
//     살아 있는지는 모든 Run 의 worker 행으로 본다. 그 목록을 읽지 못하면 라벨 회수만 건너뛰고 `Docker 정리 건너뜀: <이유>` 를 낸다.
//     판정, 남기는 것, 출력 줄은 lib/cleanup/docker.ts 머리 주석이 소유한다.
//     미리 보기는 앞 단계가 지울 것으로 낸 워크트리(Report.planned)를 이미 사라진 것으로 보고, 실제 정리가 그 워크트리와 함께 지울 자원까지 낸다.
//     docker 절이 틀렸으면(ConfigError) stderr 에 이유를 내고 종료 코드를 2 로 둔다. Docker 를 쓸 수 없으면 경고 한 줄만 낸다.

import { existsSync } from "node:fs"
import { ConfigError, loadConfig } from "../../lib/config.ts"
import type { Log } from "./shared.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { dockerCleanup, dockerRules, finishedReclaims, reclaimCandidates, sharedProjects } from "../../lib/cleanup/docker.ts"
import { LookupError } from "../../lib/cleanup/ownership.ts"
import type { Reclaim } from "../../lib/cleanup/docker.ts"
import { err, under } from "./shared.ts"
import { realPath } from "../../lib/fs.ts"

type Gone = (path: string) => boolean

// 머리 주석의 「Docker 자원」. docker 절이 틀렸으면 하지 못한 이유, 아니면 null 이다
function sweepDocker(repo: string, apply: boolean, log: Log, reclaim: Reclaim[], worktrees: string[], gone: Gone): string | null {
  let rules
  let shared
  try {
    const config = loadConfig(repo)
    rules = dockerRules(config)
    shared = sharedProjects(config)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    const failure = `Docker 정리를 하지 않는다: ${e.message}`
    err(`cleanup-sweep: ${repo}: ${failure}`)
    return failure
  }
  dockerCleanup({ rules, sharedProjects: shared, apply, log, reclaim, worktrees, gone })
  return null
}

// 머리 주석의 라벨 회수 후보. 워크트리가 사라진 후보가 없으면 worker 목록을 읽지 않는다
async function reclaimable(ctx: StepContext, gone: Gone): Promise<Reclaim[]> {
  const candidates = reclaimCandidates(ctx.repo).filter((r) => gone(r.worktree))
  if (!candidates.length) return []
  try {
    return finishedReclaims(candidates, await ctx.args.allWorkers(), gone)
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    ctx.log(`Docker 정리 건너뜀: worker 목록을 읽지 못해 라벨 회수를 하지 않는다 (${e.message})`)
    return []
  }
}

export async function cleanupDocker(ctx: StepContext, state: StepState): Promise<StepResult> {
  const planned = ctx.args.apply ? [] : (state.report.planned ?? [])
  const trees = planned.map(({ path }) => realPath(path))
  const gone: Gone = (path) => !existsSync(path) || trees.some((tree) => under(realPath(path), tree))
  const removed = planned.filter(({ byRemover }) => byRemover).map(({ path }) => path)
  const failure = sweepDocker(ctx.repo, ctx.args.apply, ctx.log, await reclaimable(ctx, gone), removed, gone)
  if (failure !== null) state.failures.push(failure)
  return {}
}
