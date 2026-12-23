// worker 워크트리에서 docker 래퍼(lib/launch/docker-wrapper.ts)가 만든 자원의 생성 인덱스. 정리(lib/cleanup/docker.ts)가 이미지 삭제 근거로 읽는다.
//
// 위치: <머신 설정 폴더>/docker-created/<dispatch>.json. 머신 설정 폴더는 lib/machine/machine-config.ts 의 machineConfigPath 의 폴더다
// (기본 ~/.config/orch). 저장소 state 는 cleanup.state_days 로 옮겨지고 ~/.cache/orch 는 지워져도 되는 값만 두는 곳이라,
// Docker 가 오래 꺼져 있어도 회수 근거가 남도록 이 자리에 둔다(docs/features/orch/resource-reclaim/design.md 「생성 인덱스」).
// 내용: { dispatch, repo, worktree, daemon, resources: { containers, images, volumes } }. repo 와 worktree 는 실경로다.
// daemon 은 자원을 만든 Docker 데몬의 ID(`docker info` 의 ID)다. 정리는 지금 데몬과 같은 인덱스만 회수한다. 다른 데몬에 없는 자원을
// 이미 지운 것으로 보고 회수 근거를 잃지 않게 하려는 것이다. 한 인덱스에는 한 데몬의 자원만 둔다.
// containers 와 images 는 전체 ID, volumes 는 볼륨 이름이다. 같은 값은 한 번만 둔다. 형식은 docs/data-schema.md 의 「사용자 설정 파일」 절 아래 표가 소유한다.
//
// 쓰기는 파일 옆 잠금(modules/file-lock.ts 의 withFileLock) 안에서 다시 읽고, 임시 파일에 쓴 뒤 같은 폴더에서 이름을 바꾼다.
// 잠금 안에서만 고쳐 래퍼와 정리가 서로의 기록을 덮지 않는다.
//
// 내보내는 것:
//     indexDir        인덱스 폴더
//     readIndex       dispatch 의 인덱스. 없거나 형식이 다르면 null
//     allIndexes      폴더의 인덱스 전부. 읽지 못한 파일은 건너뛴다
//     addToIndex      자원을 더한다. 파일이 없으면 만든다. 이미 있는 인덱스의 데몬이 다르면 던진다
//     updateIndex     잠금 안에서 인덱스를 고친다. 고친 결과가 null 이면 파일을 지운다

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { withFileLock } from "../../../../../modules/file-lock.ts"
import { isObject } from "../../core/json.ts"
import { machineConfigPath } from "../machine/machine-config.ts"

export type DockerResources = { containers: string[]; images: string[]; volumes: string[] }
export type DockerIndex = { dispatch: string; repo: string; worktree: string; daemon: string; resources: DockerResources }

const KINDS = ["containers", "images", "volumes"] as const

export function indexDir(): string {
  return join(dirname(machineConfigPath()), "docker-created")
}

// dispatch id 가 파일 이름이 되므로 한 단계 이름일 때만 쓴다(lib/launch/launched.ts 와 같은 규칙)
function fileOf(dispatch: string): string | null {
  if (!/^[\w.-]+$/.test(dispatch) || dispatch.startsWith(".")) return null
  return join(indexDir(), `${dispatch}.json`)
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === "string" && x !== ""))] : []
}

function parse(text: string, dispatch: string): DockerIndex | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(data) || data.dispatch !== dispatch || typeof data.repo !== "string" || typeof data.worktree !== "string") return null
  if (typeof data.daemon !== "string" || !data.daemon) return null
  const resources = isObject(data.resources) ? data.resources : {}
  return {
    dispatch,
    repo: data.repo,
    worktree: data.worktree,
    daemon: data.daemon,
    resources: { containers: strings(resources.containers), images: strings(resources.images), volumes: strings(resources.volumes) },
  }
}

export function readIndex(dispatch: string): DockerIndex | null {
  const file = fileOf(dispatch)
  if (!file) return null
  try {
    return parse(readFileSync(file, "utf8"), dispatch)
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
  const tmp = join(dirname(file), `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(index)}\n`, "utf8")
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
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
