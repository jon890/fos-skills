// 이 머신에서 도는 Docker 이미지 빌드를 프로세스 목록에서 찾는다. 빌드 자리의 여유 확인(slot/docker-gate.ts)과
// 상주 루프의 빌드 캐시 줄이기(loop/docker-cache-job.ts)가 함께 쓴다.
//
// `ps` 에서 실행 파일이 docker, docker-buildx, docker-compose 이고 이미지를 빌드하는 프로세스를 센다. orch 의 빌드 자리를 거치지 않은 빌드도 찾는다.
// `compose up --build` 는 빌드가 끝난 뒤에도 서비스와 함께 남아 세지 않고, 빌드하는 동안만 도는 자식 `docker-buildx bake` 로 찾는다(Compose 2.39 에서 확인).
// bake 를 쓰지 않는 옛 Compose 의 `up --build` 는 찾지 못한다.
// 어느 데몬의 빌드인지는 알 수 없어 다른 데몬의 빌드도 센다. 명령줄에는 빌드 인자의 비밀값이 있을 수 있어 pid 만 낸다

import { basename } from "node:path"
import { globalCount } from "../launch/docker-wrapper.ts"
import { run } from "../proc.ts"

// 값을 따로 받는 docker compose 전역 옵션
const COMPOSE_VALUE_OPTIONS = new Set(["-f", "--file", "-p", "--project-name", "--profile", "--env-file", "--project-directory", "--ansi", "--parallel", "--progress"])

const BUILDX_VALUE_OPTIONS = new Set(["--builder"])

// 플러그인 이름 뒤 인자에서 옵션을 건너뛴 첫 하위 명령
function verb(args: string[], valueOptions: Set<string>): string {
  let i = 0
  while (args[i]?.startsWith("-")) i += valueOptions.has(args[i]) ? 2 : 1
  return args[i] ?? ""
}

// 프로세스의 명령줄이 이미지 빌드인지. 셸이나 node 가 감싼 명령줄(차례를 기다리는 docker-slot 등)은 실행 파일 이름이 달라 빠진다
export function isBuild(commandLine: string): boolean {
  const [file, ...rest] = commandLine.trim().split(/\s+/)
  const name = basename(file)
  // 플러그인은 `docker-buildx buildx build` 처럼 하위 명령을 다시 받는다
  const plugin = name === "docker-buildx" ? "buildx" : name === "docker-compose" ? "compose" : null
  if (plugin === null && name !== "docker") return false
  const args = plugin !== null && rest[0] !== plugin ? [plugin, ...rest] : rest
  const count = globalCount(args)
  if (count === null) return false
  const [sub, ...tail] = args.slice(count)
  // `docker builder` 는 buildx 의 다른 이름이고, buildx 없이 돌면 `docker builder build` 가 옛 빌더의 빌드다
  if (sub === "buildx" || sub === "builder") return ["build", "b", "bake"].includes(verb(tail, BUILDX_VALUE_OPTIONS))
  if (sub === "image") return tail[0] === "build"
  if (sub === "compose") return verb(tail, COMPOSE_VALUE_OPTIONS) === "build"
  return sub === "build"
}

// 돌고 있는 빌드 하나의 pid. 없으면 null 이다
export function otherBuild(): number | null {
  const done = run(["ps", "-axo", "pid=,command="])
  if (done.code !== 0) throw new Error(`프로세스 목록을 읽지 못했다(ps 종료 코드 ${done.code})`)
  for (const line of done.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line)
    if (m && isBuild(m[2])) return Number(m[1])
  }
  return null
}
