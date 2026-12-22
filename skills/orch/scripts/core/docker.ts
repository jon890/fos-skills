// config.json 의 docker 절을 읽는다. Docker 를 부르는 쪽(lib/cleanup/docker.ts)이 쓴다. 규칙의 꼴은 키 정의 표(config-keys.ts 의 DOCKER)가 소유하고 검사표도 그 표를 쓴다.

import { DEFAULT_KEEP } from './config-keys.ts'
import type { ContainerRule, ImageRule } from './config-keys.ts'
import type { Config } from './config.ts'
import { readKeys } from './config-zone.ts'

export { DEFAULT_KEEP }
export type { ContainerRule, ImageRule }
export type DockerRules = { containers: ContainerRule[]; images: ImageRule[] }

// config.json 의 docker 절을 읽는다. 절이 없으면 빈 규칙이다. 형식이 틀리면 ConfigError 다.
export function dockerRules(config: Config): DockerRules {
  return readKeys(config, 'docker', ['containers', 'images'])
}

// 머지 뒤 정리가 지우지 않을 compose 프로젝트 이름. 형식이 틀리면 ConfigError 다
export function sharedProjects(config: Config): string[] {
  return readKeys(config, 'docker', ['shared_projects']).shared_projects
}
