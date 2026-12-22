// Docker 자원 (저장소마다 머지 큐 로그 뒤에 한 번. --run 이 없어도 한다):
//     config.json 의 docker 절(lib/cleanup/docker.ts 의 dockerRules)이 선언한 컨테이너 가운데 띄운 프로세스가 없는 것과,
//     선언한 이미지 가운데 최근 keep 개와 컨테이너가 쓰는 것을 뺀 태그를 지운다. --apply 가 없으면 지울 것만 낸다.
//     워크트리에 귀속된 compose 컨테이너는 remove-worktree.ts 가 워크트리를 지운 직후 지운다.
//     docker 절이 없어도 끝난 dispatch(워크트리가 없고 살아 있지 않다)의 라벨 자원을 매번 다시 회수한다.
//     후보는 이 저장소의 생성 인덱스와 띄우기 기록이다(lib/cleanup/docker.ts 의 reclaimCandidates, finishedReclaims).
//     살아 있는지는 모든 Run 의 worker 행으로 본다. 그 목록을 읽지 못하면 라벨 회수만 건너뛰고 `Docker 정리 건너뜀: <이유>` 를 낸다.
//     판정과 출력 줄은 lib/cleanup/docker.ts 머리 주석이, 무엇을 남기는지는 skills/orch/references/cleanup.md 의 「Docker 자원 반납」 이 소유한다.
//     docker 절이 틀렸으면(ConfigError) stderr 에 이유를 내고 종료 코드를 2 로 둔다. Docker 를 쓸 수 없으면 경고 한 줄만 낸다.

import { existsSync } from 'node:fs'
import { ConfigError, loadConfig } from '../../lib/config.ts'
import type { Log } from './shared.ts'
import type { StepContext, StepResult, StepState } from './context.ts'
import { dockerCleanup, dockerRules, finishedReclaims, reclaimCandidates, sharedProjects } from '../../lib/cleanup/docker.ts'
import { LookupError } from '../../lib/cleanup/ownership.ts'
import type { Reclaim } from '../../lib/cleanup/docker.ts'
import { err } from './shared.ts'

// 머리 주석의 「Docker 자원」. docker 절이 틀렸으면 false 다
function sweepDocker(repo: string, apply: boolean, log: Log, reclaim: Reclaim[]): boolean {
  let rules
  let shared
  try {
    const config = loadConfig(repo)
    rules = dockerRules(config)
    shared = sharedProjects(config)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    err(`cleanup-sweep: ${repo}: Docker 정리를 하지 않는다: ${e.message}`)
    return false
  }
  dockerCleanup({ rules, sharedProjects: shared, apply, log, reclaim })
  return true
}

// 머리 주석의 라벨 회수 후보. 워크트리가 사라진 후보가 없으면 worker 목록을 읽지 않는다
async function reclaimable(ctx: StepContext): Promise<Reclaim[]> {
  const candidates = reclaimCandidates(ctx.repo).filter((r) => !existsSync(r.worktree))
  if (!candidates.length) return []
  try {
    return finishedReclaims(candidates, await ctx.args.allWorkers())
  } catch (e) {
    if (!(e instanceof LookupError)) throw e
    ctx.log(`Docker 정리 건너뜀: worker 목록을 읽지 못해 라벨 회수를 하지 않는다 (${e.message})`)
    return []
  }
}

export async function cleanupDocker(ctx: StepContext, _state: StepState): Promise<StepResult> {
  return sweepDocker(ctx.repo, ctx.args.apply, ctx.log, await reclaimable(ctx)) ? {} : { code: 2 }
}
