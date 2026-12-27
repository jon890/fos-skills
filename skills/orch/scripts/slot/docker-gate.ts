// 공유 Docker VM 에서 다른 빌드가 끝나고 디스크와 메모리에 여유가 생길 때까지 기다린다.
// docker-slot.ts 가 빌드 자리를 잡은 뒤 heavy-slot 의 MEM_GATE 로 부른다. 기준값은 환경 변수 ORCH_DOCKER_GATE(GateSettings 의 JSON)로 받는다.
//
// 확인하는 것:
//     다른 빌드  대기열을 거치지 않은 빌드. 판정은 lib/machine/docker-build.ts 의 otherBuild 가 소유한다
//     여유       작은 컨테이너(PROBE_IMAGE) 안에서 읽은 `df /` 의 Available 과 /proc/meminfo 의 MemAvailable.
//                컨테이너의 루트는 데몬의 데이터 디스크 위에 있고 /proc/meminfo 는 VM 전체 값이라, 런타임(Colima, Docker Desktop 등)과 관계없이 읽힌다.
//                디스크가 가득 차 컨테이너를 만들지 못하면(no space left on device) 여유 0 으로 본다
// POLL_SEC 마다 다시 보고, waitSec 를 넘기면 포기한다. 기다린 시간은 쉰 시간과 여유를 재는 데 걸린 시간의 합이고, 컴퓨터가 잠든 시간은 세지 않는다. 이미지를 지우지 않는다.
//
// 종료: 0 통과, 124 시간 초과, 1 설정이나 VM 을 읽지 못함. 0 이 아니면 heavy-slot 이 빌드를 시작하지 않는다

import { next, SLOT_NEXT } from "../lib/help/tools.ts"
import { otherBuild } from "../lib/machine/docker-build.ts"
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
