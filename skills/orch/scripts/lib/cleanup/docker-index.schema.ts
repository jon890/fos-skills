// 사용자 설정 폴더의 docker-created/<dispatch>.json 의 형식. 읽고 쓰는 곳은 lib/cleanup/docker-index.ts 다.
// 자원을 더하는 쪽은 docker 래퍼(lib/launch/docker-wrapper.ts)이고 docker 가 성공한 뒤에만 더한다. 회수 판정은 lib/cleanup/docker.ts 머리 주석이 정한다.
// 폴더는 머신 설정 파일(ORCH_MACHINE_CONFIG, 기본 ~/.config/orch/config.json)이 든 폴더 아래다.
// 저장소 state 는 cleanup.state_days 로 옮겨지고 ~/.cache/orch 는 지워져도 되는 값만 두는 곳이라, Docker 가 오래 꺼져 있어도 회수 근거가 남도록 여기 둔다.
// 쓰기는 파일 옆 잠금 안에서 다시 읽고, 임시 파일에 쓴 뒤 같은 폴더에서 이름을 바꾼다.
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "~/.config/orch/docker-created/<dispatch>.json",
  summary: "docker 래퍼가 그 dispatch 의 워크트리에서 만든 Docker 자원을 적어 정리가 회수할 근거로 쓴다.",
  cleanup:
    "정리가 지웠거나 이미 없는 자원과, 공용이거나 프로젝트를 몰라 일부러 남긴 볼륨을 뺀다. 남길 자원이 없고 워크트리도 없으면 파일을 지운다. 삭제가 실패하거나 남은 컨테이너가 쓰는 자원은 남겨 다음 정리가 다시 본다.",
}

// 같은 값은 한 번만 둔다
export type DockerResources = {
  // 컨테이너의 전체 ID
  containers: string[]
  // 이미지의 전체 ID. 정리는 이 ID 와 이미지의 라벨이 둘 다 있어야 지운다
  images: string[]
  // 볼륨 이름
  volumes: string[]
}

export type DockerIndex = {
  // dispatch id. 파일 이름과 같다
  dispatch: string
  // 주 checkout 의 실제 경로. 한 저장소의 정리는 자기 것만 본다
  repo: string
  // 워크트리의 실제 경로
  worktree: string
  // 자원을 만든 Docker 데몬의 ID(`docker info` 의 ID). 한 인덱스에는 한 데몬의 자원만 둔다.
  // 정리는 지금 데몬과 같은 인덱스만 회수하고, 다르면 파일을 그대로 둔다. 다른 데몬에 없는 자원을 이미 지운 것으로 보고 회수 근거를 잃지 않게 하려는 것이다
  daemon: string
  resources: DockerResources
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === "string" && x !== ""))] : []
}

// dispatch 는 파일 이름에서 온 값이다. 이 값과 다르거나 경로와 데몬이 없으면 null 이고, 자원 목록의 꼴이 다르면 그 목록만 비운다
export function parseDockerIndex(value: unknown, dispatch: string): DockerIndex | null {
  if (!isObject(value) || value.dispatch !== dispatch || typeof value.repo !== "string" || typeof value.worktree !== "string") return null
  if (typeof value.daemon !== "string" || !value.daemon) return null
  const resources = isObject(value.resources) ? value.resources : {}
  return {
    dispatch,
    repo: value.repo,
    worktree: value.worktree,
    daemon: value.daemon,
    resources: { containers: strings(resources.containers), images: strings(resources.images), volumes: strings(resources.volumes) },
  }
}
