// worker 워크트리에서 docker 래퍼(lib/launch/docker-wrapper.ts)가 만든 자원의 생성 인덱스. 정리(lib/cleanup/docker.ts)가 이미지 삭제 근거로 읽는다.
//
// 위치: <머신 설정 폴더>/docker-created/<dispatch>.json. 머신 설정 폴더는 lib/machine/machine-config.ts 의 machineConfigPath 의 폴더다(기본 ~/.config/orch).
// 형식, 필드의 뜻, 이 자리에 두는 이유는 docker-index.schema.ts 가 정한다(설계는 docs/features/orch/resource-reclaim/design.md 「생성 인덱스」).
// 쓰기는 파일 옆 잠금(modules/file-lock.ts 의 withFileLock) 안에서만 한다. 래퍼와 정리가 서로의 기록을 덮지 않게 하려는 것이다.
//
// 내보내는 것:
//     indexDir        인덱스 폴더
//     readIndex       dispatch 의 인덱스. 없거나 형식이 다르면 null
//     allIndexes      폴더의 인덱스 전부. 읽지 못한 파일은 건너뛴다
//     addToIndex      자원을 더한다. 파일이 없으면 만든다. 이미 있는 인덱스의 데몬이 다르면 던진다
//     updateIndex     잠금 안에서 인덱스를 고친다. 고친 결과가 null 이면 파일을 지운다

import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { machineConfigPath } from "../machine/machine-config.ts"
import { parseDockerIndex, type DockerIndex, type DockerResources } from "./docker-index.schema.ts"

const KINDS = ["containers", "images", "volumes"] as const

export function indexDir(): string {
  return join(dirname(machineConfigPath()), "docker-created")
}

// dispatch id 가 파일 이름이 되므로 한 단계 이름일 때만 쓴다(lib/launch/launched.ts 와 같은 규칙)
function fileOf(dispatch: string): string | null {
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) return null
  return join(indexDir(), `${dispatch}.json`)
}

export function readIndex(dispatch: string): DockerIndex | null {
  const file = fileOf(dispatch)
  if (!file) return null
  try {
    return parseDockerIndex(JSON.parse(readFileSync(file, "utf8")), dispatch)
  } catch {
    return null
  }
}

export function allIndexes(): DockerIndex[] {
  let names: string[]
  try {
    names = readdirSync(indexDir())
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .flatMap((name) => {
      const index = readIndex(name.slice(0, -".json".length))
      return index ? [index] : []
    })
}

function write(file: string, index: DockerIndex): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileAtomic(file, `${JSON.stringify(index)}\n`)
}

// 잠금 안에서 지금 인덱스(없으면 null)를 읽어 change 에 넘긴다. change 가 null 을 돌려주면 파일을 지운다
export function updateIndex(dispatch: string, change: (current: DockerIndex | null) => DockerIndex | null): DockerIndex | null {
  const file = fileOf(dispatch)
  if (!file) throw new Error(`dispatch id 를 파일 이름으로 쓸 수 없다: ${dispatch}`)
  mkdirSync(dirname(file), { recursive: true })
  return withFileLock(file, () => {
    const next = change(readIndex(dispatch))
    if (next === null) rmSync(file, { force: true })
    else write(file, next)
    return next
  })
}

export function addToIndex(owner: { dispatch: string; repo: string; worktree: string; daemon: string }, add: Partial<DockerResources>): DockerIndex {
  const next = updateIndex(owner.dispatch, (current) => {
    const base = current ?? { ...owner, resources: { containers: [], images: [], volumes: [] } }
    if (base.daemon !== owner.daemon) throw new Error(`dispatch ${owner.dispatch} 의 인덱스는 다른 Docker 데몬의 것이다`)
    const resources = { ...base.resources }
    for (const kind of KINDS) resources[kind] = [...new Set([...resources[kind], ...(add[kind] ?? [])])]
    return { dispatch: owner.dispatch, repo: base.repo || owner.repo, worktree: base.worktree || owner.worktree, daemon: base.daemon, resources }
  })
  return next as DockerIndex
}
