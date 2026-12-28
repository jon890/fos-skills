// 작업이 만든 Docker 컨테이너, 네트워크, 이미지, 볼륨을 귀속을 확인한 것만 지운다.
//
// 무엇을 언제 지우고 무엇을 남기는지는 이 머리 주석이 소유한다.
// 이 모듈은 그 판정과 실행이다. 부르는 곳은 둘이다.
//   - remove-worktree.ts: 워크트리를 지운 직후 worktrees 에 그 경로를, reclaim 에 그 워크트리의 끝난 dispatch 를 준다
//   - cleanup/steps/docker.ts: 저장소마다 config.json 의 docker 절(dockerRules)을 rules 로, 그 저장소의 끝난 dispatch 를 reclaim 으로 준다
//
// 귀속 근거:
//   - 워크트리: 컨테이너의 `com.docker.compose.project.working_dir` 표식이 지운 워크트리 경로이거나 그 아래다.
//     reclaim 의 생성 인덱스가 가리키는 워크트리도 그 경로가 없으면 같게 본다.
//     그 컨테이너가 속한 compose 프로젝트의 컨테이너가 모두 그 워크트리 것이면 프로젝트의 네트워크도 지운다.
//     같은 프로젝트 이름을 다른 체크아웃이 쓰면 네트워크를 남긴다
//   - 돌려 쓰는 compose 프로젝트(keptContainers): 워크트리 귀속과 라벨 귀속 컨테이너라도 아래면 남긴다.
//     프로젝트 이름이 config.json 의 `docker.shared_projects` 에 그대로 있거나, 같은 프로젝트에 실행 중이고
//     working_dir 폴더가 있는 다른 체크아웃의 컨테이너(이번 귀속 대상이 아닌 것)가 있을 때다. containers 규칙은 남긴 컨테이너를 보지 않는다
//   - 라벨(reclaim): docker 래퍼(lib/launch/docker-wrapper.ts)가 붙인 `orch.dispatch`, `orch.created` 와 생성 인덱스(docker-index.ts)다.
//     컨테이너는 `orch.created` 가 그 dispatch 이거나, 인덱스에 ID 가 있고 `orch.dispatch` 가 그 dispatch 일 때 지운다.
//     이미지는 인덱스에 ID 가 있고 `orch.dispatch` 가 그 dispatch 이며 남은 컨테이너가 쓰지 않을 때 지운다.
//     볼륨은 `orch.dispatch` 가 그 dispatch 이고 남은 컨테이너가 마운트하지 않을 때 지운다. 빈 값 라벨은 어느 dispatch 와도 맞지 않는다.
//     다만 마운트되지 않은 볼륨이 아래면 지우지 않고 이름과 크기를 낸다(사용자 결정 2026-12-25).
//       - `com.docker.compose.project` 가 `docker.shared_projects` 에 있다. 공용 DB 를 잠시 내려 둔 사이 데이터가 사라지지 않게 하려는 것이다
//       - 그 라벨이 없거나 비었다(`docker volume create <이름>` 으로 만든 것). 주인을 알 수 없는 데이터는 지우면 되돌릴 수 없다.
//         Docker 가 익명으로 표시한(`com.docker.volume.anonymous`) 볼륨은 전처럼 지운다. 이 표시를 붙이지 않는 옛 Docker 의 익명 볼륨은 이름 있는 볼륨과 구분하지 못해 남긴다
//     이렇게 남긴 볼륨은 지울 일이 없으므로 인덱스에서 빼서, 인덱스만으로 찾은 dispatch 는 다음 정리가 다시 내지 않는다
//     이미지 라벨은 자식 컨테이너와 자식 이미지에 복사되므로 `orch.dispatch` 만으로는 컨테이너와 이미지를 지우지 않는다
//   - containers 규칙: label 과 name 을 모두 채운 컨테이너다(준 것만 본다). name 정규식에 이름 붙은 묶음 `pid` 가 있으면
//     그 PID 의 프로세스가 없을 때만 지운다. 없으면 멈춘 컨테이너만 지운다. 정규식은 이름 전체에 맞춘다
//   - images 규칙: repository 정규식(전체 일치)에 맞는 태그 가운데, 저장소 이름마다 최근 keep 개와
//     어느 컨테이너(멈춘 것 포함)든 쓰는 이미지, 만든 시각을 읽지 못한 이미지를 남기고 나머지 태그를 지운다. `<none>` 태그는 보지 않는다
//
// 지우지 않는 것: 라벨 없는 이름 있는 볼륨(컨테이너는 `docker rm -f -v`(멈춘 컨테이너 규칙은 `-f` 없이)로 지워 익명 볼륨만 함께 지운다), build cache,
// 귀속 없는 dangling 이미지와 볼륨. 전역 정리는 machine-cleanup 스킬이 맡는다.
//
// Docker 를 실행하지 못하거나 데몬이 응답하지 않으면 `Docker 정리 건너뜀: <이유>` 한 줄만 내고 돌아온다. 예외를 던지지 않는다.
// 이때 생성 인덱스는 그대로 두어 다음 정리가 다시 회수한다. apply 일 때 지웠거나 이미 없거나 앞으로도 지우지 않을 자원만 인덱스에서 빼고,
// 남길 것이 없고 워크트리도 없으면 인덱스 파일을 지운다.
// 생성 인덱스는 지금 Docker 데몬(`docker info` 의 ID)이 만든 것만 회수한다. 데몬이 다르거나 ID 를 읽지 못하면 그 dispatch 를 건너뛰고 인덱스를 그대로 둔다.
// 출력 줄은 아래다. dry-run(apply false)이면 `삭제` 대신 `지울 것` 이다.
//   Docker 컨테이너 삭제 <이름> (<id 12자>): <근거>       Docker 컨테이너 남김 <이름> (<id 12자>): <이유>
//   Docker 네트워크 삭제 <이름>: <근거>                    Docker 네트워크 남김 <이름>: <이유>
//   Docker 이미지 삭제 <저장소>:<태그>: <근거>             Docker 이미지 남김 <저장소>:<태그>: <이유>        (규칙)
//   Docker 이미지 삭제 <저장소>:<태그> (<id 12자>): <근거>  Docker 이미지 남김 <저장소>:<태그> (<id 12자>): <이유> (라벨)
//   Docker 볼륨 삭제 <이름>: <근거>                        Docker 볼륨 남김 <이름>: <이유>        (위의 지우지 않는 볼륨이면 이유 뒤에 ` (<크기>)`)
//   Docker 인덱스 남김 <dispatch>: <이유>
//   라벨 없어 남김 <저장소>:<태그> (<id 12자>) <크기>
//   Docker 회수 요약: 컨테이너 <개수> <크기>, 이미지 <개수> <크기>, 볼륨 <개수> <크기>. VM 디스크 파일은 줄지 않는다
// 남김 줄은 규칙이나 워크트리, 라벨에 귀속된 것에만 낸다. 귀속되지 않은 자원은 줄을 내지 않는다.
// `라벨 없어 남김` 은 이번에 워크트리나 라벨로 지운 컨테이너가 쓰던 이미지 가운데 `orch.dispatch` 가 비었고
// 이 머신에서 빌드한 것만 낸다. 빌드 여부는 inspect 의 Identity.Build 이고, Identity 가 없는 옛 Docker 는 RepoDigests 가 빈 것이다(builtHere).
// 받아 온 이미지는 내지 않는다.
// 요약 줄은 워크트리나 라벨로 지운(dry-run 이면 지울) 자원이 하나라도 있을 때 한 번 낸다. dry-run 이면 머리가 `Docker 회수 요약(지울 것):` 이다.
// 크기는 Docker 가 알려 주는 값이다. 컨테이너는 `container inspect --size` 의 SizeRw, 이미지는 inspect 의 Size,
// 볼륨은 `system df -v` 의 Size 다. 모르는 크기가 섞이면 아는 값의 합 뒤에 `(일부 크기를 알 수 없음)` 을, 모두 모르면 `크기를 알 수 없음` 을 쓴다.
//
// 환경 변수 DOCKER 로 docker 실행 파일을 바꾼다. 기본 docker.

import { alive as pidAlive } from "../process.ts"
import { isObject } from "../../core/json.ts"
import { dockerRules, sharedProjects, DEFAULT_KEEP } from "../../core/docker.ts"
import type { ContainerRule, DockerRules, ImageRule } from "../../core/docker.ts"
import type { RunResult } from "../proc.ts"
import { existsSync } from "node:fs"
import { realPath } from "../fs.ts"
import { allIndexes, updateIndex } from "./docker-index.ts"
import type { DockerIndex } from "./docker-index.schema.ts"
import { allLaunches } from "../launch/launched.ts"
import { isLive } from "../worker/worker-state.ts"
import { cleanupDockerRunner, daemonStopped, dockerBin, firstLine, noDocker, type Runner } from "./docker-endpoint.ts"
import { REQUIRE_UNUSED_WORKTREE } from "./ownership.ts"

const WORKING_DIR = "com.docker.compose.project.working_dir"
const PROJECT = "com.docker.compose.project"
// Docker 가 이름 없이 만든 볼륨에 붙이는 라벨. 값은 비어 있다
const ANONYMOUS = "com.docker.volume.anonymous"
// docker 래퍼가 붙이는 라벨(lib/launch/docker-wrapper.ts). DISPATCH 는 모든 자원, CREATED 는 컨테이너에만 붙는다
export const DISPATCH_LABEL = "orch.dispatch"
export const CREATED_LABEL = "orch.created"

export { dockerRules, sharedProjects, DEFAULT_KEEP }
export type { ContainerRule, DockerRules, ImageRule }
export { dockerBin }
export type { Runner }

export const unreadDockerDetail = (line: string): string => line.replace(/^Docker 정리 건너뜀: (?:컨테이너 0개로 본다\. )?/, "")

export type Container = {
  id: string
  name: string
  running: boolean
  image: string
  labels: Record<string, string>
  // 마운트한 이름 있는 볼륨. 볼륨 회수가 쓴다. 테스트 객체는 생략할 수 있다
  volumes?: string[]
}

export type Image = { repository: string; tag: string; id: string; created: string }

type Log = (line: string) => void

function labelMatches(labels: Record<string, string>, label: string): boolean {
  const at = label.indexOf("=")
  if (at < 0) return Object.hasOwn(labels, label)
  return labels[label.slice(0, at)] === label.slice(at + 1)
}

function under(child: string, parent: string): boolean {
  const base = parent.replace(/\/+$/, "")
  return child === base || child.startsWith(`${base}/`)
}

export { alive as pidAlive } from "../process.ts"

// stopped 는 멈춰 있어서 지우는 것이다. 판정한 뒤 켜졌으면 데몬이 거절하도록 강제로 지우지 않는다
export type Verdict = { container: Container; remove: boolean; reason: string; stopped?: boolean }

// 워크트리 귀속 판정. 귀속된 컨테이너만 돌려준다. 늘 지운다
export function worktreeContainers(containers: Container[], worktrees: string[]): Verdict[] {
  const out: Verdict[] = []
  for (const container of containers) {
    const dir = container.labels[WORKING_DIR]
    // 표식에는 compose 를 띄운 경로가 적혀 링크로 이은 경로일 수 있다
    const owner = dir ? worktrees.find((tree) => under(dir, tree) || under(realPath(dir), realPath(tree))) : undefined
    if (owner) out.push({ container, remove: true, reason: `compose working_dir 이 지운 워크트리 ${owner} 아래다` })
  }
  return out
}

const sharedReason = (project: string): string => `compose 프로젝트 ${project} 는 config.json 의 docker.shared_projects 에 있다`

// 마운트되지 않은 라벨 볼륨을 지우지 않을 이유. 지울 것이면 null 이다. 머리 주석의 「라벨」 귀속에서 볼륨의 예외다
function keptVolume(labels: Record<string, string>, shared: string[]): string | null {
  const project = labels[PROJECT]
  if (project) return shared.includes(project) ? sharedReason(project) : null
  return Object.hasOwn(labels, ANONYMOUS) ? null : "compose 프로젝트 라벨이 없어 주인을 알 수 없다"
}

// 귀속된 컨테이너(owned) 가운데 여러 작업이 돌려 써서 남길 것의 ID 와 이유. trees 는 지운(지울) 워크트리다.
// 먼저 만든 워크트리의 working_dir 표식이 바뀌지 않은 컨테이너에 그대로 남아, 귀속만으로는 지금 누가 쓰는지 알 수 없다
export function keptContainers(containers: Container[], owned: Container[], trees: string[], shared: string[], gone: (path: string) => boolean): Map<string, string> {
  const ownedIds = new Set(owned.map((c) => c.id))
  const others = containers.filter((c) => {
    const dir = c.labels[WORKING_DIR]
    return c.running && !ownedIds.has(c.id) && !!dir && !trees.some((tree) => under(dir, tree)) && !gone(dir)
  })
  const out = new Map<string, string>()
  for (const container of owned) {
    const project = container.labels[PROJECT]
    if (!project) continue
    if (shared.includes(project)) {
      out.set(container.id, sharedReason(project))
      continue
    }
    const other = others.find((c) => c.labels[PROJECT] === project)
    if (other) out.set(container.id, `compose 프로젝트 ${project} 를 다른 체크아웃 ${other.labels[WORKING_DIR]} 의 실행 중인 컨테이너 ${other.name} 가 쓴다`)
  }
  return out
}

// 규칙 귀속 판정. 어느 규칙에도 맞지 않는 컨테이너는 돌려주지 않는다. 처음 맞은 규칙이 정한다
export function ruleContainers(containers: Container[], rules: ContainerRule[], alive: (pid: number) => boolean = pidAlive): Verdict[] {
  const out: Verdict[] = []
  for (const container of containers) {
    for (const rule of rules) {
      if (rule.label && !labelMatches(container.labels, rule.label)) continue
      const named = rule.name ? rule.name.exec(container.name) : null
      if (rule.name && !named) continue
      const pidText = named?.groups?.pid
      const by = [rule.label && `표식 ${rule.label}`, rule.pattern && `이름 ${rule.pattern}`].filter(Boolean).join(", ")
      if (pidText !== undefined) {
        const pid = Number(pidText)
        if (!/^\d+$/.test(pidText) || pid <= 0) out.push({ container, remove: false, reason: `${by}: 이름의 PID ${pidText} 를 읽지 못했다` })
        else if (alive(pid)) out.push({ container, remove: false, reason: `${by}: 띄운 프로세스 ${pid} 가 살아 있다` })
        else out.push({ container, remove: true, reason: `${by}: 띄운 프로세스 ${pid} 가 없다` })
      } else if (container.running) {
        out.push({ container, remove: false, reason: `${by}: 실행 중이고 이름에 띄운 PID 가 없다` })
      } else {
        out.push({ container, remove: true, reason: `${by}: 멈춘 컨테이너`, stopped: true })
      }
      break
    }
  }
  return out
}

// 라벨 회수가 맡는 dispatch. index 는 생성 인덱스(없으면 null), worktree 는 그 dispatch 의 워크트리 실경로다
export type Reclaim = { dispatch: string; repo: string; worktree: string; index: DockerIndex | null }

// 저장소의 회수 후보. 생성 인덱스와 띄우기 기록(lib/launch/launched.ts)에서 dispatch 를 모은다. 인덱스의 워크트리가 앞선다.
// worktree 를 주면 그 워크트리의 dispatch 만 돌려준다. 끝났는지는 보지 않는다(finishedReclaims)
export function reclaimCandidates(repo: string, opts: { worktree?: string; indexes?: DockerIndex[]; launches?: { dispatch: string; worktree: string }[] } = {}): Reclaim[] {
  const self = realPath(repo)
  const byDispatch = new Map<string, Reclaim>()
  for (const launch of opts.launches ?? allLaunches(repo)) {
    byDispatch.set(launch.dispatch, { dispatch: launch.dispatch, repo: self, worktree: realPath(launch.worktree), index: null })
  }
  for (const index of opts.indexes ?? allIndexes()) {
    if (realPath(index.repo) !== self) continue
    byDispatch.set(index.dispatch, { dispatch: index.dispatch, repo: self, worktree: realPath(index.worktree), index })
  }
  const only = opts.worktree === undefined ? null : realPath(opts.worktree)
  return [...byDispatch.values()].filter((r) => only === null || r.worktree === only)
}

// 살아 있는 dispatch(lib/worker/worker-state.ts 의 isLive)를 뺀다. 워크트리가 남은 것은 gone 이 false 라 뺀다.
// judge 는 보지 않는다. 띄우기 기록이 옮겨졌어도 인덱스와 워크트리 부재가 있으면 끝난 것으로 본다
export function finishedReclaims(candidates: Reclaim[], workers: Record<string, unknown>[], gone: (path: string) => boolean = (path) => !existsSync(path)): Reclaim[] {
  const live = new Set(workers.filter((row) => isLive(row)).map((row) => String(row.dispatchId ?? "")))
  return candidates.filter((r) => !live.has(r.dispatch) && gone(r.worktree))
}

// 라벨로 지울 컨테이너. 머리 주석의 「라벨」 귀속이다. 늘 지운다
export function labeledContainers(containers: Container[], reclaim: Reclaim[]): Verdict[] {
  const byDispatch = new Map(reclaim.map((r) => [r.dispatch, r]))
  const out: Verdict[] = []
  for (const container of containers) {
    const created = container.labels[CREATED_LABEL]
    if (created && byDispatch.has(created)) {
      out.push({ container, remove: true, reason: `docker 래퍼가 dispatch ${created} 에서 만들었다` })
      continue
    }
    const owner = container.labels[DISPATCH_LABEL]
    const r = owner ? byDispatch.get(owner) : undefined
    if (r?.index?.resources.containers.includes(container.id)) out.push({ container, remove: true, reason: `dispatch ${owner} 의 생성 인덱스에 있다` })
  }
  return out
}

// built 는 이 머신에서 빌드했는지다. 머리 주석의 「라벨 없어 남김」 판정이다
export type ImageInfo = { id: string; ref: string; labels: Record<string, string>; size: number | null; built: boolean }

// inspect 의 Identity(Docker 28 이후)가 있으면 Build 와 Pull 로 정한다. containerd 이미지 저장소는 직접 빌드한 이미지에도
// RepoDigests 를 채우기 때문이다. Identity 가 없는 옛 Docker 에서만 RepoDigests 가 비었는지 본다
export function builtHere(row: Record<string, unknown>): boolean {
  const identity = isObject(row.Identity) ? row.Identity : null
  if (identity && (Array.isArray(identity.Build) || Array.isArray(identity.Pull))) {
    return Array.isArray(identity.Build) && identity.Build.length > 0 && !(Array.isArray(identity.Pull) && identity.Pull.length > 0)
  }
  return !(Array.isArray(row.RepoDigests) && row.RepoDigests.length > 0)
}

export type ImageVerdict = { image: Image; remove: boolean; reason: string }

// 이미지 판정. 규칙에 맞는 태그만 돌려준다. containers 는 지울 컨테이너를 뺀 남은 목록이다
export function ruleImages(images: Image[], containers: Container[], rules: ImageRule[]): ImageVerdict[] {
  const users = new Map<string, string>()
  for (const container of containers) users.set(container.image, container.name)
  const groups = new Map<string, { rule: ImageRule; images: Image[] }>()
  for (const image of images) {
    if (image.tag === "<none>" || image.repository === "<none>") continue
    const rule = rules.find((r) => r.repository.test(image.repository))
    if (!rule) continue
    const group = groups.get(image.repository) ?? { rule, images: [] }
    group.images.push(image)
    groups.set(image.repository, group)
  }
  const out: ImageVerdict[] = []
  for (const { rule, images: tags } of groups.values()) {
    // 최근 것이 앞이다. 이미지마다 시간대 표기가 달라 시각으로 비교한다. 만든 시각을 모르면(0001 년이나 1970 년의 0 값도 그렇다) 최근 것인지 몰라 남긴다
    const at = (image: Image) => Date.parse(image.created)
    const known = tags.filter((image) => at(image) > 0).sort((a, b) => at(b) - at(a))
    for (const image of tags) if (!known.includes(image)) out.push({ image, remove: false, reason: "만든 시각을 읽지 못했다" })
    known.forEach((image, i) => {
      const user = users.get(image.id)
      if (i < rule.keep) out.push({ image, remove: false, reason: `저장소 ${image.repository} 의 최근 ${rule.keep} 개 안이다` })
      else if (user) out.push({ image, remove: false, reason: `컨테이너 ${user} 가 쓴다` })
      else out.push({ image, remove: true, reason: `규칙 ${rule.source}: 최근 ${rule.keep} 개 밖이고 쓰는 컨테이너가 없다` })
    })
  }
  return out
}

class DockerUnavailable extends Error {}

function call(runner: Runner, args: string[]): RunResult {
  const result = runner(args)
  if (result.code === 127) throw new DockerUnavailable(`${dockerBin()} 를 실행하지 못했다 (${firstLine(result)})`)
  return result
}

type InspectedContainer = Container & { mounts: string[]; volumes: string[] }
type HolderOptions = { sharedProjects?: string[]; gone?: (path: string) => boolean }

function readContainers(runner: Runner, log: Log): InspectedContainer[] | null {
  const ids = runner(["ps", "-aq", "--no-trunc"])
  if (ids.unavailable) {
    if (!ids.unavailable.stopped) throw new DockerUnavailable(ids.unavailable.reason)
    log(`Docker 정리 건너뜀: 컨테이너 0개로 본다. ${ids.unavailable.reason}`)
    return null
  }
  if (noDocker(ids)) {
    log(`Docker 정리 건너뜀: 실행 파일이 없어 컨테이너 0개로 본다 (${firstLine(ids)})`)
    return null
  }
  if (ids.code !== 0 && !ids.timedOut && daemonStopped(ids.stderr || ids.stdout)) {
    log(`Docker 정리 건너뜀: 데몬에 연결할 수 없어 컨테이너 0개로 본다 (${firstLine(ids)})`)
    return null
  }
  if (ids.code !== 0) throw new DockerUnavailable(`컨테이너 목록을 읽지 못했다 (${firstLine(ids)})`)
  const list = ids.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  if (!list.length) return []
  const inspected = call(runner, ["container", "inspect", ...list])
  // 목록과 inspect 사이에 사라진 컨테이너가 있으면 종료 코드가 1 이어도 나머지는 JSON 으로 나온다
  if (!onlyMissing(inspected, "container")) throw new DockerUnavailable(`컨테이너 정보를 읽지 못했다 (${firstLine(inspected)})`)
  let rows: unknown
  try {
    rows = JSON.parse(inspected.stdout || "[]")
  } catch {
    throw new DockerUnavailable(`컨테이너 정보를 읽지 못했다 (${firstLine(inspected)})`)
  }
  if (!Array.isArray(rows)) throw new DockerUnavailable("컨테이너 정보가 목록이 아니다")
  return rows.filter(isObject).map((row) => {
    const config = isObject(row.Config) ? row.Config : {}
    const state = isObject(row.State) ? row.State : {}
    const labels = isObject(config.Labels) ? (config.Labels as Record<string, string>) : {}
    return {
      id: String(row.Id ?? ""),
      name: String(row.Name ?? "").replace(/^\//, ""),
      running: state.Running === true,
      image: String(row.Image ?? ""),
      labels,
      mounts: Array.isArray(row.Mounts) ? row.Mounts.filter(isObject).flatMap((mount) => (mount.Type === "bind" && typeof mount.Source === "string" ? [mount.Source] : [])) : [],
      volumes: Array.isArray(row.Mounts) ? row.Mounts.filter(isObject).flatMap((mount) => (mount.Type === "volume" && typeof mount.Name === "string" ? [mount.Name] : [])) : [],
    }
  })
}

// own 은 이 워크트리를 지운 뒤 라벨 회수가 맡을 dispatch 다. 회수가 `docker rm -f` 로 지울 컨테이너(labeledContainers)는 막는 이유에서 뺀다.
// 라벨이 없거나 이미지에서 복사된 orch.dispatch 만 있는 컨테이너는 지우지 않으므로 지금처럼 막는다.
// 돌려 써서 남길 라벨 컨테이너(keptContainers)는 워크트리 파일을 마운트할 때만 막는다. 표식만으로는 막지 않는다
function runningHolderReason(worktree: string, containers: InspectedContainer[], own: Reclaim[] = [], opts: HolderOptions = {}): string | null {
  const labeled = labeledContainers(containers, own).map((v) => v.container)
  const reclaimed = new Set(labeled.map((c) => c.id))
  const owned = [...labeled, ...worktreeContainers(containers, [worktree]).map((v) => v.container)]
  const kept = keptContainers(containers, owned, [worktree], opts.sharedProjects ?? [], opts.gone ?? ((path) => !existsSync(path)))
  const holder = containers.find((container) => {
    if (!container.running) return false
    const mounted = container.mounts.some((source) => {
      const mount = realPath(source)
      return under(mount, worktree) || under(worktree, mount)
    })
    if (reclaimed.has(container.id)) return kept.has(container.id) && mounted
    const composeDir = container.labels[WORKING_DIR]
    return (composeDir && under(realPath(composeDir), worktree)) || mounted
  })
  return holder ? `Docker 컨테이너 ${holder.name} 가 경로를 쓴다` : null
}

function stoppedVolumeReason(worktree: string, containers: InspectedContainer[], own: Reclaim[] = []): string | null {
  const reclaimed = new Set(labeledContainers(containers, own).map((v) => v.container.id))
  const stopped = containers.find((container) => {
    if (container.running || !container.volumes.length || reclaimed.has(container.id)) return false
    const composeDir = container.labels[WORKING_DIR]
    return (composeDir && under(realPath(composeDir), worktree)) || container.mounts.some((source) => under(realPath(source), worktree))
  })
  return stopped ? `멈춘 Docker 컨테이너 ${stopped.name} 에 볼륨이 붙어 있다` : null
}

export function dockerWorktreeBlocker(worktree: string, log: Log, own: Reclaim[] = [], runner: Runner = cleanupDockerRunner(), opts: HolderOptions = {}): string | null {
  try {
    return runningHolderReason(worktree, readContainers(runner, log) ?? [], own, opts)
  } catch (e) {
    if (!(e instanceof DockerUnavailable)) throw e
    return `Docker ${e.message}`
  }
}

// 주인 없는 워크트리의 자동 삭제 전용 확인이다. dockerWorktreeBlocker 에 더해 둘을 본다.
//   - 멈춘 컨테이너라도 볼륨이 붙어 있으면 막는다. remove-worktree.ts 의 뒷정리가 볼륨까지 지운다
//   - compose 파일이 있는데 두 조회 가운데 하나라도 목록을 읽지 못했으면(실행 파일이 없거나 데몬이 꺼졌다) 컨테이너가 없다고 보지 않는다
export function orphanContainers(
  worktree: string,
  compose: boolean,
  own: Reclaim[] = [],
  runner: Runner = cleanupDockerRunner(),
  opts: { sharedProjects?: string[]; requireReadable?: boolean } = {},
): { state: "pass" } | { state: "block" | "unknown"; reason: string } {
  // readContainers 는 목록을 읽지 못해 null 을 돌려줄 때만 log 를 부른다
  let unread: string | undefined
  const missed = (line: string) => {
    unread = unreadDockerDetail(line)
  }
  const held = dockerWorktreeBlocker(worktree, missed, own, runner, opts)
  if (held) return { state: held.endsWith(" 가 경로를 쓴다") ? "block" : "unknown", reason: held }
  try {
    const stopped = stoppedVolumeReason(worktree, readContainers(runner, missed) ?? [], own)
    if (stopped) return { state: "block", reason: stopped }
    return unread && (compose || opts.requireReadable) ? { state: "unknown", reason: `${compose ? "compose 파일이 있는데 " : ""}Docker ${unread}` } : { state: "pass" }
  } catch (e) {
    if (!(e instanceof DockerUnavailable)) throw e
    return { state: "unknown", reason: `Docker ${e.message}` }
  }
}

function readImages(runner: Runner): Image[] {
  const listed = call(runner, ["image", "ls", "--no-trunc", "--format", "{{.Repository}}\t{{.Tag}}\t{{.ID}}"])
  if (listed.code !== 0) throw new DockerUnavailable(`이미지 목록을 읽지 못했다 (${firstLine(listed)})`)
  const rows = listed.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((cols) => cols.length >= 3)
  const ids = [...new Set(rows.map((cols) => cols[2]))]
  const created = new Map<string, string>()
  if (ids.length) {
    const inspected = call(runner, ["image", "inspect", "--format", "{{.Id}}\t{{.Created}}", ...ids])
    for (const line of inspected.stdout.split("\n")) {
      const [id, at] = line.split("\t")
      if (id && at) created.set(id, at)
    }
  }
  return rows.map(([repository, tag, id]) => ({ repository, tag, id, created: created.get(id) ?? "" }))
}

const short = (id: string): string => id.replace(/^sha256:/, "").slice(0, 12)

export type CleanupOptions = {
  worktrees?: string[]
  rules?: DockerRules
  // 라벨 회수를 맡길 끝난 dispatch(finishedReclaims 의 결과)
  reclaim?: Reclaim[]
  // 컨테이너, 네트워크, 이름 있는 볼륨을 지우지 않을 compose 프로젝트 이름(config.json 의 docker.shared_projects)
  sharedProjects?: string[]
  apply: boolean
  log: Log
  runner?: Runner
  alive?: (pid: number) => boolean
  // 생성 인덱스 고치기. 테스트가 바꾼다. 기본은 docker-index.ts 의 updateIndex
  updateIndex?: typeof updateIndex
  // 경로가 없는지. 테스트가 바꾼다
  gone?: (path: string) => boolean
}

// 크기 문자열(Docker 의 10진 단위, 예: 4.553kB, 1.2GB)을 바이트로 바꾼다. 읽지 못하면 null
export function parseSize(text: unknown): number | null {
  if (typeof text === "number") return Number.isFinite(text) && text >= 0 ? text : null
  if (typeof text !== "string") return null
  const m = /^\s*([\d.]+)\s*(B|kB|KB|MB|GB|TB)\s*$/i.exec(text)
  if (!m) return null
  const unit = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 }[m[2].toLowerCase() as "b" | "kb" | "mb" | "gb" | "tb"]
  const value = Number(m[1])
  return Number.isFinite(value) ? Math.round(value * unit) : null
}

// 바이트를 Docker 와 같은 10진 단위로 쓴다
export function formatSize(bytes: number): string {
  if (bytes < 1000) return `${bytes}B`
  const units = ["kB", "MB", "GB", "TB"]
  let value = bytes
  let unit = "B"
  for (const next of units) {
    if (value < 1000) break
    value /= 1000
    unit = next
  }
  return `${value.toFixed(1)}${unit}`
}

// 크기 목록의 합. 머리 주석의 요약 크기 규칙이다
export function sizeText(sizes: (number | null)[]): string {
  const known = sizes.filter((n): n is number => n !== null)
  if (sizes.length && !known.length) return "크기를 알 수 없음"
  const sum = formatSize(known.reduce((a, b) => a + b, 0))
  return known.length < sizes.length ? `${sum}(일부 크기를 알 수 없음)` : sum
}

type Kind = "container" | "image" | "volume"

// Docker 가 대상이 없다고 알리는 줄. 볼륨은 데몬이 `get <이름>: no such volume` 으로도 알린다
const MISSING: Record<Kind, RegExp> = {
  container: /^(?:Error: |Error response from daemon: )No such (?:object|container): /i,
  image: /^(?:Error: |Error response from daemon: )No such (?:object|image): /i,
  volume: /^(?:Error: |Error response from daemon: )(?:No such (?:object|volume): |get \S+: no such volume$)/i,
}

// inspect 나 삭제가 성공했거나, 대상이 이미 없어서만 실패했는지. 다른 오류가 한 줄이라도 섞이면 아니다.
// inspect 는 이때도 남은 대상의 결과를 stdout 의 JSON 으로 낸다
function onlyMissing(result: RunResult, kind: Kind): boolean {
  if (result.code === 0) return true
  if (result.timedOut || !result.stderr.trim()) return false
  return result.stderr
    .trim()
    .split("\n")
    .every((line) => MISSING[kind].test(line))
}

function inspectRows(runner: Runner, kind: Kind, args: string[], what: string): Record<string, unknown>[] {
  const result = call(runner, [kind, "inspect", ...args])
  if (!onlyMissing(result, kind)) throw new DockerUnavailable(`${what} 정보를 읽지 못했다 (${firstLine(result)})`)
  let rows: unknown
  try {
    rows = JSON.parse(result.stdout || "[]")
  } catch {
    throw new DockerUnavailable(`${what} 정보를 읽지 못했다 (${firstLine(result)})`)
  }
  return Array.isArray(rows) ? rows.filter(isObject) : []
}

// 지금 Docker 데몬의 ID. 읽지 못하면 null 이다
export function daemonId(runner: Runner): string | null {
  const result = runner(["info", "--format", "{{.ID}}"])
  return result.code === 0 ? result.stdout.trim() || null : null
}

// 이미지 ID 마다 라벨, 크기, 이름, RepoDigests. 없는 이미지는 결과에 없다
function inspectImages(runner: Runner, ids: string[]): Map<string, ImageInfo> {
  const out = new Map<string, ImageInfo>()
  if (!ids.length) return out
  for (const row of inspectRows(runner, "image", ids, "이미지")) {
    const id = String(row.Id ?? "")
    const config = isObject(row.Config) ? row.Config : {}
    const tags = Array.isArray(row.RepoTags) ? row.RepoTags.filter((t): t is string => typeof t === "string") : []
    out.set(id, {
      id,
      ref: tags[0] ?? "<none>:<none>",
      labels: isObject(config.Labels) ? (config.Labels as Record<string, string>) : {},
      size: typeof row.Size === "number" ? row.Size : null,
      built: builtHere(row),
    })
  }
  return out
}

function containerSizes(runner: Runner, ids: string[]): Map<string, number> {
  const out = new Map<string, number>()
  if (!ids.length) return out
  try {
    for (const row of inspectRows(runner, "container", ["--size", ...ids], "컨테이너 크기")) {
      if (typeof row.SizeRw === "number") out.set(String(row.Id ?? ""), row.SizeRw)
    }
  } catch (e) {
    if (!(e instanceof DockerUnavailable)) throw e
  }
  return out
}

// orch.dispatch 라벨 키가 있는 볼륨과 그 라벨
function labeledVolumes(runner: Runner): { name: string; labels: Record<string, string> }[] {
  const listed = call(runner, ["volume", "ls", "-q", "--filter", `label=${DISPATCH_LABEL}`])
  if (listed.code !== 0) throw new DockerUnavailable(`볼륨 목록을 읽지 못했다 (${firstLine(listed)})`)
  const names = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  if (!names.length) return []
  return inspectRows(runner, "volume", names, "볼륨").map((row) => ({
    name: String(row.Name ?? ""),
    labels: isObject(row.Labels) ? (row.Labels as Record<string, string>) : {},
  }))
}

function volumeSizes(runner: Runner, names: string[]): Map<string, number> {
  const out = new Map<string, number>()
  if (!names.length) return out
  const listed = call(runner, ["system", "df", "-v", "--format", "{{json .Volumes}}"])
  if (listed.code !== 0) return out
  try {
    const rows: unknown = JSON.parse(listed.stdout || "[]")
    if (!Array.isArray(rows)) return out
    for (const row of rows.filter(isObject)) {
      const usage = isObject(row.UsageData) ? row.UsageData.Size : undefined
      const size = parseSize(usage ?? row.Size)
      if (typeof row.Name === "string" && size !== null && size >= 0) out.set(row.Name, size)
    }
  } catch {
    // 크기를 모르면 요약이 그 항목만 모른다고 쓴다
  }
  return out
}

// 지운 컨테이너의 compose 프로젝트 가운데 모든 컨테이너가 지운 워크트리 것인 프로젝트의 네트워크를 지운다
function removeNetworks(runner: Runner, projects: Set<string>, opts: CleanupOptions): void {
  const verb = opts.apply ? "삭제" : "지울 것"
  for (const project of [...projects].sort()) {
    const listed = call(runner, ["network", "ls", "--filter", `label=${PROJECT}=${project}`, "--format", "{{.ID}}\t{{.Name}}"])
    if (listed.code !== 0) {
      opts.log(`Docker 네트워크 남김 ${project}: 목록을 읽지 못했다 (${firstLine(listed)})`)
      continue
    }
    for (const line of listed.stdout.split("\n")) {
      const [id, name] = line.split("\t")
      if (!id) continue
      if (!opts.apply) {
        opts.log(`Docker 네트워크 ${verb} ${name}: compose 프로젝트 ${project}`)
        continue
      }
      const removed = call(runner, ["network", "rm", id])
      if (removed.code === 0) opts.log(`Docker 네트워크 ${verb} ${name}: compose 프로젝트 ${project}`)
      else opts.log(`Docker 네트워크 남김 ${name}: 삭제 실패 (${firstLine(removed)})`)
    }
  }
}

type Tally = { containers: (number | null)[]; images: (number | null)[]; volumes: (number | null)[] }

// 판정하고 지운다. 머리 주석의 출력 줄을 log 로 낸다. Docker 를 쓸 수 없으면 한 줄 경고만 낸다
export function dockerCleanup(opts: CleanupOptions): void {
  const runner = opts.runner ?? cleanupDockerRunner()
  const worktrees = opts.worktrees ?? []
  const rules = opts.rules ?? { containers: [], images: [] }
  let reclaim = opts.reclaim ?? []
  const gone = opts.gone ?? ((path: string) => !existsSync(path))
  if (!worktrees.length && !rules.containers.length && !rules.images.length && !reclaim.length) return
  const verb = opts.apply ? "삭제" : "지울 것"
  try {
    const containers = readContainers(runner, opts.log)
    if (containers === null) return
    // 폴더를 지우는 사이 새로 시작한 컨테이너가 있으면 회수에 쓸 목록에서 확인하고 멈춘다.
    const requireUnused = process.env[REQUIRE_UNUSED_WORKTREE]
    if (requireUnused && worktrees.some((tree) => realPath(tree) === requireUnused)) {
      const held = runningHolderReason(requireUnused, containers) ?? stoppedVolumeReason(requireUnused, containers)
      if (held) {
        opts.log(`Docker 정리 건너뜀: ${held}`)
        return
      }
    }
    const daemon = reclaim.length ? daemonId(runner) : null
    reclaim = reclaim.filter((r) => {
      if (!r.index || r.index.daemon === daemon) return true
      opts.log(`Docker 인덱스 남김 ${r.dispatch}: ${daemon ? "다른 Docker 데몬에서 만든 자원의 기록이다" : "지금 Docker 데몬의 ID 를 읽지 못했다"}`)
      return false
    })
    // 인덱스가 가리키는 워크트리는 그 경로가 없을 때만 compose 작업 폴더 귀속에 넣는다
    const trees = [...new Set([...worktrees, ...reclaim.filter((r) => r.index && gone(r.worktree)).map((r) => r.worktree)])]
    const owned = [...worktreeContainers(containers, trees)]
    const seen = new Set(owned.map((v) => v.container.id))
    for (const v of labeledContainers(containers, reclaim)) {
      if (seen.has(v.container.id)) continue
      owned.push(v)
      seen.add(v.container.id)
    }
    const kept = keptContainers(
      containers,
      owned.map((v) => v.container),
      trees,
      opts.sharedProjects ?? [],
      gone,
    )
    const verdicts = owned.map((v) => {
      const why = kept.get(v.container.id)
      return why ? { ...v, remove: false, reason: why } : v
    })
    for (const v of ruleContainers(containers, rules.containers, opts.alive)) if (!seen.has(v.container.id)) verdicts.push(v)
    const reclaimIds = new Set(owned.map((v) => v.container.id).filter((id) => !kept.has(id)))
    const sizes = containerSizes(runner, [...reclaimIds])
    const tally: Tally = { containers: [], images: [], volumes: [] }
    const removedIds = new Set<string>()
    for (const { container, remove, reason, stopped } of verdicts) {
      const label = `${container.name} (${short(container.id)})`
      if (!remove) {
        opts.log(`Docker 컨테이너 남김 ${label}: ${reason}`)
        continue
      }
      if (opts.apply) {
        const removed = call(runner, ["rm", ...(stopped ? [] : ["-f"]), "-v", container.id])
        if (!onlyMissing(removed, "container")) {
          opts.log(`Docker 컨테이너 남김 ${label}: 삭제 실패 (${firstLine(removed)})`)
          continue
        }
      }
      removedIds.add(container.id)
      if (reclaimIds.has(container.id)) tally.containers.push(sizes.get(container.id) ?? null)
      opts.log(`Docker 컨테이너 ${verb} ${label}: ${reason}`)
    }
    const projects = new Set<string>()
    for (const v of worktreeContainers(containers, trees)) {
      const project = v.container.labels[PROJECT]
      if (!project || !removedIds.has(v.container.id)) continue
      const others = containers.filter((c) => c.labels[PROJECT] === project && !removedIds.has(c.id))
      if (others.length) opts.log(`Docker 네트워크 남김 ${project}: 같은 compose 프로젝트의 다른 컨테이너 ${others.map((c) => c.name).join(", ")} 가 있다`)
      else projects.add(project)
    }
    removeNetworks(runner, projects, opts)
    const left = containers.filter((c) => !removedIds.has(c.id))
    const usedBy = owned.filter((v) => removedIds.has(v.container.id)).map((v) => v.container.image)
    if (reclaim.length || usedBy.length) reclaimLabeled(runner, opts, reclaim, daemon, left, usedBy, tally, gone)
    if (tally.containers.length || tally.images.length || tally.volumes.length) {
      const head = opts.apply ? "Docker 회수 요약:" : "Docker 회수 요약(지울 것):"
      opts.log(
        `${head} 컨테이너 ${tally.containers.length} ${sizeText(tally.containers)}, 이미지 ${tally.images.length} ${sizeText(tally.images)}, ` +
          `볼륨 ${tally.volumes.length} ${sizeText(tally.volumes)}. VM 디스크 파일은 줄지 않는다`,
      )
    }
    if (!rules.images.length) return
    for (const { image, remove, reason } of ruleImages(readImages(runner), left, rules.images)) {
      const ref = `${image.repository}:${image.tag}`
      if (!remove) {
        opts.log(`Docker 이미지 남김 ${ref}: ${reason}`)
        continue
      }
      if (opts.apply) {
        const removed = call(runner, ["image", "rm", ref])
        if (removed.code !== 0) {
          opts.log(`Docker 이미지 남김 ${ref}: 삭제 실패 (${firstLine(removed)})`)
          continue
        }
      }
      opts.log(`Docker 이미지 ${verb} ${ref}: ${reason}`)
    }
  } catch (e) {
    if (!(e instanceof DockerUnavailable)) throw e
    opts.log(`Docker 정리 건너뜀: ${e.message}`)
  }
}

// 라벨 회수의 이미지, 볼륨, 「라벨 없어 남김」 과 인덱스 갱신. left 는 이번에 지우지 않은 컨테이너, usedBy 는 이번에 지운 귀속 컨테이너가 쓰던 이미지 ID 다
function reclaimLabeled(runner: Runner, opts: CleanupOptions, reclaim: Reclaim[], daemon: string | null, left: Container[], usedBy: string[], tally: Tally, gone: (path: string) => boolean): void {
  const verb = opts.apply ? "삭제" : "지울 것"
  const indexed = reclaim.flatMap((r) => r.index?.resources.images ?? [])
  const images = inspectImages(runner, [...new Set([...indexed, ...usedBy])])
  const userOf = (id: string) => left.find((c) => c.image === id)
  // dispatch 마다 인덱스에서 뺄 것과 더할 것
  const drop = new Map<string, Set<string>>()
  const keepVolumes = new Map<string, Set<string>>()
  const dropOf = (d: string) => drop.get(d) ?? drop.set(d, new Set()).get(d)!
  for (const r of reclaim) {
    const ids = r.index?.resources ?? { containers: [], images: [], volumes: [] }
    for (const id of ids.containers) if (!left.some((c) => c.id === id)) dropOf(r.dispatch).add(id)
    for (const id of ids.images) {
      const info = images.get(id)
      if (!info) {
        dropOf(r.dispatch).add(id)
        continue
      }
      const label = `${info.ref} (${short(id)})`
      if (info.labels[DISPATCH_LABEL] !== r.dispatch) {
        opts.log(`Docker 이미지 남김 ${label}: 라벨 ${DISPATCH_LABEL} 값이 dispatch ${r.dispatch} 와 다르다`)
        dropOf(r.dispatch).add(id)
        continue
      }
      const user = userOf(id)
      if (user) {
        opts.log(`Docker 이미지 남김 ${label}: 컨테이너 ${user.name} 이 쓴다`)
        continue
      }
      if (opts.apply) {
        const removed = call(runner, ["image", "rm", "-f", id])
        if (!onlyMissing(removed, "image")) {
          opts.log(`Docker 이미지 남김 ${label}: 삭제 실패 (${firstLine(removed)})`)
          continue
        }
        dropOf(r.dispatch).add(id)
      }
      tally.images.push(info.size)
      opts.log(`Docker 이미지 ${verb} ${label}: dispatch ${r.dispatch} 의 생성 인덱스와 라벨이 있다`)
    }
  }
  const byDispatch = new Map(reclaim.map((r) => [r.dispatch, r]))
  const volumes = reclaim.length ? labeledVolumes(runner).filter((v) => v.labels[DISPATCH_LABEL] && byDispatch.has(v.labels[DISPATCH_LABEL])) : []
  const sizes = volumeSizes(
    runner,
    volumes.filter((v) => !left.some((c) => c.volumes?.includes(v.name))).map((v) => v.name),
  )
  const present = new Set(volumes.map((v) => v.name))
  for (const r of reclaim) for (const name of r.index?.resources.volumes ?? []) if (!present.has(name)) dropOf(r.dispatch).add(name)
  for (const volume of volumes) {
    const d = volume.labels[DISPATCH_LABEL]
    const user = left.find((c) => c.volumes?.includes(volume.name))
    if (user) {
      opts.log(`Docker 볼륨 남김 ${volume.name}: 컨테이너 ${user.name} 이 마운트한다`)
      ;(keepVolumes.get(d) ?? keepVolumes.set(d, new Set()).get(d)!).add(volume.name)
      continue
    }
    const why = keptVolume(volume.labels, opts.sharedProjects ?? [])
    if (why) {
      opts.log(`Docker 볼륨 남김 ${volume.name}: ${why} (${sizeText([sizes.get(volume.name) ?? null])})`)
      dropOf(d).add(volume.name)
      continue
    }
    if (opts.apply) {
      const removed = call(runner, ["volume", "rm", volume.name])
      if (!onlyMissing(removed, "volume")) {
        opts.log(`Docker 볼륨 남김 ${volume.name}: 삭제 실패 (${firstLine(removed)})`)
        ;(keepVolumes.get(d) ?? keepVolumes.set(d, new Set()).get(d)!).add(volume.name)
        continue
      }
      dropOf(d).add(volume.name)
    }
    tally.volumes.push(sizes.get(volume.name) ?? null)
    opts.log(`Docker 볼륨 ${verb} ${volume.name}: 라벨 ${DISPATCH_LABEL}=${d} 가 붙었다`)
  }
  for (const id of new Set(usedBy)) {
    const info = images.get(id)
    if (!info || info.labels[DISPATCH_LABEL] || !info.built) continue
    opts.log(`라벨 없어 남김 ${info.ref} (${short(id)}) ${info.size === null ? "크기를 알 수 없음" : formatSize(info.size)}`)
  }
  if (!opts.apply) return
  const update = opts.updateIndex ?? updateIndex
  for (const r of reclaim) {
    const removed = drop.get(r.dispatch) ?? new Set()
    const kept = keepVolumes.get(r.dispatch) ?? new Set()
    // 인덱스를 새로 만들려면 어느 데몬의 자원인지 알아야 한다
    if (!r.index && (!kept.size || !daemon)) continue
    try {
      update(r.dispatch, (current) => {
        const base = current ?? { dispatch: r.dispatch, repo: r.repo, worktree: r.worktree, daemon: daemon ?? "", resources: { containers: [], images: [], volumes: [] } }
        // 회수하는 사이 다른 데몬의 인덱스로 바뀌었으면 건드리지 않는다
        if (base.daemon !== daemon) return base
        const keep = (list: string[]) => list.filter((x) => !removed.has(x))
        const resources = {
          containers: keep(base.resources.containers),
          images: keep(base.resources.images),
          volumes: [...new Set([...keep(base.resources.volumes), ...kept])],
        }
        const empty = !resources.containers.length && !resources.images.length && !resources.volumes.length
        return empty && gone(base.worktree) ? null : { ...base, resources }
      })
    } catch (e) {
      opts.log(`Docker 회수 인덱스를 고치지 못했다 ${r.dispatch}: ${(e as Error)?.message ?? String(e)}`)
    }
  }
}

// 짧은 출력(lib/output.ts)에서 위 정리 줄을 판정 줄로 바꾼다. Docker 줄이 아니면 undefined 다.
// cleanup-sweep 과 remove-worktree 가 같은 규칙을 쓴다. 남김 줄의 이유에 든 「삭제 실패」 는 남김으로 본다
export function dockerShortLine(line: string): string | null | undefined {
  const text = line.trim()
  let m = /^Docker (?:네트워크|컨테이너|이미지|볼륨|인덱스) 남김 (\S+?)(?: \([0-9a-f]{12}\))?:? (.*)$/.exec(text)
  if (m) return `KEPT docker:${m[1]} ${m[2]}`
  m = /^Docker (?:네트워크|컨테이너|이미지|볼륨) 삭제 (\S+?)(?: \([0-9a-f]{12}\))?:(?: |$)/.exec(text)
  if (m) return `REMOVED docker:${m[1]}`
  m = /^Docker (?:네트워크|컨테이너|이미지|볼륨) 지울 것 (\S+?)(?: \([0-9a-f]{12}\))?:(?: |$)/.exec(text)
  if (m) return `WOULD-REMOVE docker:${m[1]}`
  m = /^라벨 없어 남김 (\S+) \([0-9a-f]{12}\) (.*)$/.exec(text)
  if (m) return `KEPT docker:${m[1]} 라벨 없어 남김 ${m[2]}`
  if (/^Docker 회수 요약(?:\(지울 것\))?: /.test(text)) return text
  m = /^Docker 회수 인덱스를 고치지 못했다 (\S+): (.*)$/.exec(text)
  if (m) return `KEPT docker-index:${m[1]} ${m[2]}`
  m = /^Docker 정리 건너뜀: (.*)$/.exec(text)
  if (m) return `KEPT docker ${m[1]}`
  return undefined
}
