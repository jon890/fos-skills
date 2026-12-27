// 느린 틱의 Docker 빌드 캐시 줄이기. 할 때가 됐는지만 보고 작업(loop/docker-cache-job.ts)을 틱 밖에 띄운다. 크기 확인, 줄이기, 회수, 알림은 그 작업이 한다.
// 상한은 machine.docker_cache_gb 다. 저장소 설정은 읽지 않는다. 없거나 false 면 상태 파일도 잠금도 보지 않고 Docker 명령도 부르지 않는다.
// 줄이기와 회수가 몇 분씩 걸려 틱 안에서 기다리지 않는다. 자동 머지의 큐처럼 launchDetached 로 띄우고, 출력은 이 저장소의 loop.log 에 이어 쓴다.
// 끝낸 시각(~/.cache/orch/docker-cache.json, 형식은 docker-cache.schema.ts)이 하루 안이고 상한이 같으면 띄우지 않는다. 컴퓨터마다 하나라 모든 저장소의 루프가 함께 본다.
// 두 루프가 함께 띄워도 작업이 잠금을 쥔 뒤 시각을 다시 봐서 하나만 줄인다.
// 실패는 로그 한 줄이고 state.errors 에 넣지 않는다. 뒤 단계와 머지 뒤 정리를 막지 않는다.

import { closeSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigError } from "../../core/config.ts"
import { dockerCacheGb } from "../../lib/machine/machine-config.ts"
import { machineDir } from "../../lib/machine/machine.ts"
import { makeParent } from "../../lib/paths.ts"
import { launchDetached, scriptCommand, type Detached } from "../../lib/proc.ts"
import { stateFile } from "../../lib/state-layout.ts"
import type { StepContext, StepResult, StepState } from "./context.ts"
import { parseDockerCache, type DockerCacheRun } from "./docker-cache.schema.ts"
import { log, oneLine } from "./shared.ts"

const DAY_MS = 24 * 60 * 60 * 1000
export const JOB_SCRIPT = fileURLToPath(new URL("../docker-cache-job.ts", import.meta.url))

export const dockerCacheFile = (): string => join(machineDir(), "docker-cache.json")

export function readDockerCache(file = dockerCacheFile()): DockerCacheRun | null {
  try {
    return parseDockerCache(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

// 끝낸 지 하루가 지나지 않았는가. 시각이 지금보다 뒤면 시계가 바뀐 것이라 믿지 않는다
export function withinDay(last: DockerCacheRun | null, nowMs: number): boolean {
  if (last === null) return false
  const age = nowMs - last.finished_at
  return age >= 0 && age < DAY_MS
}

export function doneToday(last: DockerCacheRun | null, limitGb: number, nowMs: number): boolean {
  return last?.limit_gb === limitGb && withinDay(last, nowMs)
}

export type DockerCacheStepIo = {
  limitGb: () => number | false
  nowMs: () => number
  readRun: () => DockerCacheRun | null
  launch: () => Promise<Detached>
  log: (line: string) => void
}

export async function runDockerCacheStep(io: DockerCacheStepIo): Promise<StepResult> {
  try {
    const limitGb = io.limitGb()
    if (limitGb === false || doneToday(io.readRun(), limitGb, io.nowMs())) return {}
    const launched = await io.launch()
    if (!launched.ok) io.log(`DOCKER-CACHE-FAIL 작업을 띄우지 못했다: ${oneLine(launched.error)}`)
  } catch (error) {
    io.log(error instanceof ConfigError ? `DOCKER-CACHE-SKIP config ${oneLine(error)}` : `DOCKER-CACHE-FAIL ${oneLine(error)}`)
  }
  return {}
}

export function shrinkDockerCache(ctx: StepContext, _state: StepState): Promise<StepResult> {
  return runDockerCacheStep({
    limitGb: dockerCacheGb,
    nowMs: () => Date.now(),
    readRun: () => readDockerCache(),
    launch: async () => {
      const fd = stateFile(ctx.repo, "loop.log").write((path) => {
        makeParent(path, ctx.repo)
        return openSync(path, "a")
      })
      try {
        return await launchDetached(scriptCommand(JOB_SCRIPT, ["--repo", ctx.repo, ...(ctx.primary ? ["--run", ctx.primary] : [])]), ctx.repo, fd)
      } finally {
        closeSync(fd)
      }
    },
    log,
  })
}
