// 공유 Docker VM 에서 다른 빌드가 끝나고 디스크와 메모리에 여유가 생길 때까지 기다린다.
// docker-slot.ts 가 빌드 자리를 잡은 뒤 heavy-slot 의 MEM_GATE 로 부른다. 기준값은 환경 변수 ORCH_DOCKER_GATE(GateSettings 의 JSON)로 받는다.
//
// 확인하는 것:
//     다른 빌드  `ps` 에서 실행 파일이 docker, docker-buildx, docker-compose 이고 이미지를 빌드하는 프로세스. 대기열을 거치지 않은 빌드를 찾는다.
//                `compose up --build` 는 빌드가 끝난 뒤에도 서비스와 함께 남아 세지 않고, 빌드하는 동안만 도는 자식 `docker-buildx bake` 로 찾는다(Compose 2.39 에서 확인).
//                bake 를 쓰지 않는 옛 Compose 의 `up --build` 는 찾지 못하고 여유 확인만 남는다
//                어느 데몬의 빌드인지는 알 수 없어 다른 데몬의 빌드도 기다린다. 명령줄에는 빌드 인자의 비밀값이 있을 수 있어 pid 만 낸다
//     여유       작은 컨테이너(PROBE_IMAGE) 안에서 읽은 `df /` 의 Available 과 /proc/meminfo 의 MemAvailable.
//                컨테이너의 루트는 데몬의 데이터 디스크 위에 있고 /proc/meminfo 는 VM 전체 값이라, 런타임(Colima, Docker Desktop 등)과 관계없이 읽힌다.
//                디스크가 가득 차 컨테이너를 만들지 못하면(no space left on device) 여유 0 으로 본다
// POLL_SEC 마다 다시 보고, waitSec 를 넘기면 포기한다. 기다린 시간은 쉰 시간과 여유를 재는 데 걸린 시간의 합이고, 컴퓨터가 잠든 시간은 세지 않는다. 이미지를 지우지 않는다.
//
// 종료: 0 통과, 124 시간 초과, 1 설정이나 VM 을 읽지 못함. 0 이 아니면 heavy-slot 이 빌드를 시작하지 않는다

import { basename } from "node:path"
import { globalCount } from "../lib/launch/docker-wrapper.ts"
import { next, SLOT_NEXT } from "../lib/help/tools.ts"
import { NO_LIMIT_MS, run } from "../lib/proc.ts"

export type GateSettings = { minDiskGb: number; minMemGb: number; waitSec: number; globals: string[] }
export type Room = { diskGb: number; memGb: number | null }

const PROBE_IMAGE = "alpine"
const POLL_SEC = 30
// 여유를 한 번 재는 시간의 상한(ps 60초와 docker 120초). 더 길면 컴퓨터가 잠든 것이라 세지 않는다
const PROBE_MAX_SEC = 180
// 쉰 시간이 쉬려던 것보다 이만큼 넘게 길면 컴퓨터가 잠든 것이라 쉬려던 시간만 센다. 그 안이면 실제로 걸린 시간을 센다
const REST_SLACK_SEC = 60
const GIB_KB = 1024 * 1024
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
  if (sub === "buildx") return ["build", "b", "bake"].includes(verb(tail, BUILDX_VALUE_OPTIONS))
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

// VM 의 여유. 디스크가 가득 차 재지 못했으면 메모리는 null 이다
// 데몬이 응답하지 않으면 docker 가 TERM 에도 끝나지 않아 빌드 자리를 계속 쥔다. 시간을 넘기면 KILL 로 끝낸다
export function readRoom(globals: string[]): Room {
  const done = run(["docker", ...globals, "run", "--rm", "--network", "none", "--entrypoint", "sh", PROBE_IMAGE, "-c", "df -Pk / && cat /proc/meminfo"], { timeoutMs: 120_000, killSignal: "SIGKILL" })
  if (done.code !== 0) {
    if (/no space left on device/i.test(done.stderr)) return { diskGb: 0, memGb: null }
    throw new Error(`Docker VM 의 여유를 읽지 못했다(종료 코드 ${done.code}): ${done.stderr.trim().split("\n")[0]}`)
  }
  const disk = /^\S+\s+\d+\s+\d+\s+(\d+)\s+\d+%\s+\/$/m.exec(done.stdout)
  const mem = /^MemAvailable:\s*(\d+)\s*kB/m.exec(done.stdout)
  if (!disk || !mem) throw new Error("Docker VM 의 여유를 읽지 못했다: df 나 /proc/meminfo 의 꼴이 다르다")
  return { diskGb: Number(disk[1]) / GIB_KB, memGb: Number(mem[1]) / GIB_KB }
}

const gb = (value: number) => `${(Math.floor(value * 10) / 10).toFixed(1)}GB`

export function main(text = process.env.ORCH_DOCKER_GATE): number {
  if (!text) throw new Error("ORCH_DOCKER_GATE 가 없다. orch slot docker -- <빌드 명령> 으로 부른다")
  const { minDiskGb, minMemGb, waitSec, globals } = JSON.parse(text) as GateSettings
  const say = (line: string) => process.stderr.write(`docker-gate: ${line}\n`)
  let said = ""
  let waited = 0
  for (;;) {
    const started = performance.now()
    const pid = otherBuild()
    let reason: string
    if (pid !== null) reason = `다른 이미지 빌드가 돌고 있다(pid ${pid})`
    else {
      const room = readRoom(globals)
      const state = `디스크 여유 ${gb(room.diskGb)}, 메모리 여유 ${room.memGb === null ? "모름" : gb(room.memGb)}`
      if (room.diskGb >= minDiskGb && room.memGb !== null && room.memGb >= minMemGb) {
        say(`통과. ${state}`)
        return 0
      }
      reason = `Docker VM 의 여유가 모자라다. ${state}(필요: 디스크 ${minDiskGb}GB, 메모리 ${minMemGb}GB)`
    }
    const probed = (performance.now() - started) / 1000
    if (waited >= waitSec) {
      say(next(`${waitSec}초를 기다려도 시작할 수 없어 빌드하지 않는다. ${reason}`, SLOT_NEXT))
      return 124
    }
    if (reason !== said) say(`기다린다. ${reason}`)
    said = reason
    const lay = performance.now()
    const slept = run(["sleep", String(POLL_SEC)], { timeoutMs: NO_LIMIT_MS })
    if (slept.code !== 0) throw new Error(`sleep 이 종료 코드 ${slept.code} 로 끝났다`)
    const rested = (performance.now() - lay) / 1000
    waited += (rested <= POLL_SEC + REST_SLACK_SEC ? Math.max(POLL_SEC, rested) : POLL_SEC) + (probed <= PROBE_MAX_SEC ? probed : 0)
  }
}

if (import.meta.main) {
  try {
    process.exitCode = main()
  } catch (e) {
    process.stderr.write(`docker-gate: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
