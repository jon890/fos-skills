// 머신 폴더의 docker-cache.json 의 형식. 읽는 곳은 loop/steps/docker-cache.ts 와 loop/docker-cache-job.ts, 쓰는 곳은 뒤의 파일이다.
// 저장소마다 루프가 따로 돌아도 이 시각을 함께 보고 컴퓨터마다 하루 한 번만 줄인다.
// 지워져도 크기를 한 번 더 볼 뿐이라 머신 폴더에 둔다. docker-cache.lock 을 쥔 작업만 옆 파일에 쓴 뒤 rename 하고, 읽기는 잠금 없이도 한다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.cache/orch/docker-cache.json",
  summary: "Docker 빌드 캐시를 상한을 넘지 않게 줄이는 작업을 마지막으로 끝낸 시각과 이어진 실패 날수를 적어, 여러 저장소의 루프가 하루 한 번만 줄이게 한다.",
  cleanup: "지우지 않는다. 작업을 끝낼 때마다 덮어쓴다. 지워지면 다음 느린 틱이 크기를 한 번 더 본다.",
}

export type DockerCacheRun = {
  // 작업을 끝낸 시각(ms). 실패해도 적어 다음 날 다시 한다. 이미지 빌드가 돌거나 켜진 런타임이 없어 그만둔 작업과 도중에 끊긴 작업은 적지 않는다
  finished_at: number
  // 그 작업이 쓴 상한(GB). 지금 설정과 다르면 하루를 기다리지 않고 다시 한다
  limit_gb: number
  // 실패로 끝난 날이 이어진 수. 성공하면 0 이다. 하루 안에 다시 한 실패는 더하지 않는다
  failed_days: number
  // 이어진 실패를 알렸는지. 성공하면 false 로 돌아가 다음에 이어지면 다시 알린다
  failure_told: boolean
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

// 형식이 틀리면 돈 적이 없는 것(null)이다
export function parseDockerCache(value: unknown): DockerCacheRun | null {
  if (!isObject(value)) return null
  const { finished_at, limit_gb, failed_days, failure_told } = value
  if (!isNumber(finished_at) || !isNumber(limit_gb) || !isNumber(failed_days) || typeof failure_told !== "boolean") return null
  return { finished_at, limit_gb, failed_days, failure_told }
}
