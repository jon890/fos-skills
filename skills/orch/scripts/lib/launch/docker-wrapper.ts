// worker 워크트리에서 부른 docker 명령에 그 dispatch 의 라벨을 붙이는 래퍼의 본체. 실행기 skills/orch/bin/docker-label 이
// 라벨을 붙일 수 있는 명령일 때 진입점 skills/orch/bin/docker.ts 를 거쳐 부른다. 그 밖의 명령은 실행기가 바로 진짜 docker 를 부른다.
// 정리는 이 라벨과 생성 인덱스로 끝난 dispatch 의 자원을 회수한다(lib/cleanup/docker.ts, 설계 docs/features/orch/resource-reclaim/design.md).
//
// 사용: docker.ts <진짜 docker 경로> [docker 인자...]
//
// 작업 폴더: 현재 폴더의 실경로가 띄우기 기록(lib/launch/launched.ts, ORCH_DIR 을 따른다)의 worktree 이거나 그 아래이고,
// 그 기록들 가운데 살아 있는(lib/worker/worker-state.ts 의 isLive) dispatch 가 꼭 하나일 때만 그 dispatch 로 본다.
// 살아 있는지는 후보 dispatch 마다 `orca orchestration worker-show` 로 읽은 행으로 본다. 모든 Run 을 읽는 목록은 수 초가 걸려 docker 를 늦춘다.
// 없거나 둘 이상이거나 후보 하나라도 조회가 실패하면 인자와 환경 변수를 바꾸지 않고 진짜 docker 를 실행한다.
//
// 바꾸는 명령(전역 옵션 뒤 첫 하위 명령):
//     run, create        --label orch.dispatch=<id> --label orch.created=<id> 를 하위 명령 바로 뒤에 더한다
//     build, buildx build, volume create   --label orch.dispatch=<id> 를 더한다
//     compose            인자는 그대로 두고 환경 변수 ORCH_DISPATCH_ID=<id> 를 넣는다(사용자가 넣은 값도 덮는다)
// 그 밖의 하위 명령과 모르는 전역 옵션이 있는 명령은 바꾸지 않는다. 잘못된 라벨이 회수 대상이 되는 것보다 라벨을 빠뜨리는 쪽이 안전하다.
//
// 생성 인덱스(lib/cleanup/docker-index.ts): 바꾼 명령은 실행 전후로 이 dispatch 라벨이 붙은 자원 목록을 읽고,
// 새로 생긴 ID 를 더한다. 실패한 명령도 그 전에 만든 것이 남으므로(빌드 뒤 실패한 `compose up --build` 의 이미지) 새로 생긴 것이 있으면 적는다. run, create 는 orch.created, 그 밖은 orch.dispatch 라벨로 찾는다.
// compose 는 컨테이너, 이미지, 볼륨을 모두 본다. 목록을 읽지 못하거나 인덱스를 쓰지 못하면 stderr 에 `docker 래퍼: ...` 한 줄만 내고
// docker 의 종료 코드를 그대로 돌려준다. 표준 출력은 바꾸지 않는다.
//
// 인덱스에는 데몬 ID(`docker info` 의 ID, 같은 전역 옵션으로 읽는다)를 함께 적는다. ID 를 읽지 못하거나 이 dispatch 의 인덱스가
// 다른 데몬의 것이면 라벨 없이 그대로 실행한다. 정리가 회수할 수 없는 데몬의 자원에 회수 표시를 남기지 않는다.
//
// 진짜 docker 는 표준 입출력을 물려받는다. SIGINT 와 SIGQUIT 는 터미널이 프로세스 묶음 전체에 보내므로 전하지 않고(compose 가 두 번 받으면 강제 종료한다)
// 기다린다. SIGTERM 과 SIGHUP 은 docker 에 전한다. 종료 코드는 docker 의 것이고, 신호로 끝나면 128 + 신호 번호다.

import { spawn } from "node:child_process"
import { constants } from "node:os"
import { addToIndex, readIndex } from "../cleanup/docker-index.ts"
import type { DockerResources } from "../cleanup/docker-index.schema.ts"
import { isObject } from "../../core/json.ts"
import { inside, realPath } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { orcaJson } from "../orca.ts"
import { run } from "../proc.ts"
import type { RunResult } from "../proc.ts"
import { isLive } from "../worker/worker-state.ts"
import { allLaunches } from "./launched.ts"

export const DISPATCH_LABEL = "orch.dispatch"
export const CREATED_LABEL = "orch.created"
export const DISPATCH_ENV = "ORCH_DISPATCH_ID"

export type Kind = "run" | "create" | "build" | "buildx" | "volume" | "compose"
// globals 는 전역 옵션 인자 수(하위 명령의 위치), at 은 라벨을 넣을 위치다
export type Command = { kind: Kind; globals: number; at: number }

// 값을 받는 docker 전역 옵션과 값 없는 전역 옵션. 이 밖의 전역 옵션이 있으면 인자 경계를 모르는 것으로 본다
const VALUE_OPTIONS = new Set(["--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"])
const FLAG_OPTIONS = new Set(["-D", "--debug", "--tls", "--tlsverify"])

// 하위 명령 앞에 있는 전역 옵션 인자 수. 모르는 전역 옵션이 있으면 null 이다
export function globalCount(argv: string[]): number | null {
  let i = 0
  while (i < argv.length && argv[i].startsWith("-")) {
    const arg = argv[i]
    const eq = arg.indexOf("=")
    if (FLAG_OPTIONS.has(arg)) i += 1
    else if (arg.startsWith("--") && eq > 0 && VALUE_OPTIONS.has(arg.slice(0, eq))) i += 1
    else if (VALUE_OPTIONS.has(arg)) i += 2
    else return null
  }
  return i
}

export function parseCommand(argv: string[]): Command | null {
  const i = globalCount(argv)
  if (i === null) return null
  const sub = argv[i]
  if (sub === "run" || sub === "create" || sub === "build" || sub === "compose") return { kind: sub, globals: i, at: i + 1 }
  if (sub === "buildx" && argv[i + 1] === "build") return { kind: "buildx", globals: i, at: i + 2 }
  if (sub === "volume" && argv[i + 1] === "create") return { kind: "volume", globals: i, at: i + 2 }
  return null
}

export function labelArgs(kind: Kind, dispatch: string): string[] {
  if (kind === "compose") return []
  const labels = ["--label", `${DISPATCH_LABEL}=${dispatch}`]
  return kind === "run" || kind === "create" ? [...labels, "--label", `${CREATED_LABEL}=${dispatch}`] : labels
}

export type Owner = { dispatch: string; repo: string; worktree: string }
type Row = Record<string, unknown>

export type Lookup = {
  mainRepo: (dir: string) => string
  launches: (repo: string) => { dispatch: string; worktree: string }[]
  // dispatch 의 worker 행. 읽지 못하면 null 이다
  worker: (dispatch: string) => Row | null
}

// worker-show 의 응답을 worker 목록의 행 꼴(isLive 가 읽는 칸)로 바꾼다
export function rowOfShown(shown: unknown): Row | null {
  if (!isObject(shown) || !isObject(shown.dispatch)) return null
  const worker = isObject(shown.worker) ? shown.worker : {}
  const terminal = isObject(shown.terminal) ? shown.terminal : {}
  return {
    dispatchId: shown.dispatch.id,
    dispatchStatus: shown.dispatch.status,
    workerState: worker.state,
    terminalState: terminal.state,
    resource: isObject(shown.terminalResource) ? shown.terminalResource : {},
  }
}

function showWorker(dispatch: string): Row | null {
  const shown = orcaJson<unknown>(["orchestration", "worker-show", "--dispatch", dispatch], { timeoutMs: 10_000 })
  return shown.ok ? rowOfShown(shown.data) : null
}

const defaultLookup: Lookup = { mainRepo: mainCheckout, launches: allLaunches, worker: showWorker }

// 머리 주석의 「작업 폴더」. 아니면 null 이다
export async function findOwner(cwd: string, lookup: Lookup = defaultLookup): Promise<Owner | null> {
  const here = realPath(cwd)
  const repo = lookup.mainRepo(here)
  const matches = lookup.launches(repo).filter((launch) => inside(here, realPath(launch.worktree)))
  if (!matches.length) return null
  const owners: string[] = []
  for (const dispatch of new Set(matches.map((launch) => launch.dispatch))) {
    const row = lookup.worker(dispatch)
    // 조회하지 못한 후보도 일하는 중일 수 있다. 남은 하나를 주인으로 보면 다른 작업의 자원에 이 작업의 삭제용 라벨이 붙는다
    if (row === null || String(row.dispatchId ?? "") !== dispatch) return null
    if (isLive(row)) owners.push(dispatch)
  }
  if (owners.length !== 1) return null
  const launch = matches.find((l) => l.dispatch === owners[0])!
  return { dispatch: owners[0], repo: realPath(repo), worktree: realPath(launch.worktree) }
}

export type Runner = (args: string[]) => RunResult

// 이 dispatch 라벨이 붙은 자원 목록. 읽지 못하면 null 이다
export function snapshot(docker: Runner, kind: Kind, dispatch: string): DockerResources | null {
  const list = (args: string[]): string[] | null => {
    const result = docker(args)
    if (result.code !== 0) return null
    return [
      ...new Set(
        result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      ),
    ]
  }
  const out: DockerResources = { containers: [], images: [], volumes: [] }
  if (kind === "run" || kind === "create" || kind === "compose") {
    const label = kind === "compose" ? DISPATCH_LABEL : CREATED_LABEL
    const got = list(["ps", "-aq", "--no-trunc", "--filter", `label=${label}=${dispatch}`])
    if (!got) return null
    out.containers = got
  }
  if (kind === "build" || kind === "buildx" || kind === "compose") {
    const got = list(["image", "ls", "-q", "--no-trunc", "--filter", `label=${DISPATCH_LABEL}=${dispatch}`])
    if (!got) return null
    out.images = got
  }
  if (kind === "volume" || kind === "compose") {
    const got = list(["volume", "ls", "-q", "--filter", `label=${DISPATCH_LABEL}=${dispatch}`])
    if (!got) return null
    out.volumes = got
  }
  return out
}

export function added(before: DockerResources, after: DockerResources): DockerResources {
  const fresh = (kind: keyof DockerResources) => after[kind].filter((id) => !before[kind].includes(id))
  return { containers: fresh("containers"), images: fresh("images"), volumes: fresh("volumes") }
}

export type Exec = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>

// 진짜 docker 를 표준 입출력을 물려받아 실행한다. 머리 주석의 신호 규칙을 따른다
export const execDocker: Exec = (file, args, env) =>
  new Promise((resolve) => {
    const ignore = () => {}
    process.on("SIGINT", ignore)
    process.on("SIGQUIT", ignore)
    const child = spawn(file, args, { stdio: "inherit", env })
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal)
    const term = forward("SIGTERM")
    const hup = forward("SIGHUP")
    process.on("SIGTERM", term)
    process.on("SIGHUP", hup)
    const done = (code: number) => {
      process.off("SIGINT", ignore)
      process.off("SIGQUIT", ignore)
      process.off("SIGTERM", term)
      process.off("SIGHUP", hup)
      resolve(code)
    }
    child.on("error", (e) => {
      process.stderr.write(`docker 래퍼: ${file} 를 실행하지 못했다: ${e.message}\n`)
      done(127)
    })
    child.on("close", (code, signal) => done(code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0)))
  })

export type WrapperDeps = {
  cwd: string
  env: NodeJS.ProcessEnv
  lookup: Lookup
  exec: Exec
  // 진짜 docker 를 출력을 받아 부른다. 전역 옵션은 부르는 쪽이 앞에 붙인다
  capture: (file: string, args: string[]) => RunResult
  record: typeof addToIndex
  // 이 dispatch 의 인덱스가 적은 데몬 ID. 인덱스가 없으면 null 이다
  indexedDaemon: (dispatch: string) => string | null
  warn: (line: string) => void
}

const defaultDeps = (): WrapperDeps => ({
  cwd: process.cwd(),
  env: process.env,
  lookup: defaultLookup,
  exec: execDocker,
  capture: (file, args) => run([file, ...args], { timeoutMs: 30_000 }),
  record: addToIndex,
  indexedDaemon: (dispatch) => readIndex(dispatch)?.daemon ?? null,
  warn: (line) => process.stderr.write(`docker 래퍼: ${line}\n`),
})

// 예외를 던지지 않는다. 라벨 판단과 인덱스 기록이 실패해도 docker 는 실행하고 그 종료 코드를 돌려준다
export async function main(argv: string[], given: Partial<WrapperDeps> = {}): Promise<number> {
  const deps = { ...defaultDeps(), ...given }
  const [real, ...args] = argv
  if (!real) {
    deps.warn("사용법: docker.ts <진짜 docker 경로> [docker 인자...]")
    return 2
  }
  const command = parseCommand(args)
  let owner: Owner | null = null
  if (command) {
    try {
      owner = await findOwner(deps.cwd, deps.lookup)
    } catch {
      owner = null
    }
  }
  if (!command || !owner) return deps.exec(real, args, deps.env)
  const globals = args.slice(0, command.globals)
  const docker: Runner = (rest) => deps.capture(real, [...globals, ...rest])
  let daemon: string | null = null
  try {
    const info = docker(["info", "--format", "{{.ID}}"])
    const known = deps.indexedDaemon(owner.dispatch)
    const id = info.code === 0 ? info.stdout.trim() : ""
    if (id && (known === null || known === id)) daemon = id
  } catch {
    daemon = null
  }
  if (!daemon) return deps.exec(real, args, deps.env)
  const creator = { ...owner, daemon }
  const labelled = [...args.slice(0, command.at), ...labelArgs(command.kind, owner.dispatch), ...args.slice(command.at)]
  const env = command.kind === "compose" ? { ...deps.env, [DISPATCH_ENV]: owner.dispatch } : deps.env
  let before: DockerResources | null = null
  try {
    before = snapshot(docker, command.kind, owner.dispatch)
  } catch {
    before = null
  }
  const code = await deps.exec(real, labelled, env)
  try {
    const after = snapshot(docker, command.kind, owner.dispatch)
    if (!before || !after) {
      deps.warn(`dispatch ${owner.dispatch} 의 자원 목록을 읽지 못해 생성 인덱스에 적지 않았다. 컨테이너는 라벨로 회수된다`)
      deps.record(creator, {})
      return code
    }
    const fresh = added(before, after)
    if (code === 0 || Object.values(fresh).some((ids) => ids.length)) deps.record(creator, fresh)
  } catch (e) {
    deps.warn(`생성 인덱스를 쓰지 못했다: ${(e as Error)?.message ?? String(e)}`)
  }
  return code
}
