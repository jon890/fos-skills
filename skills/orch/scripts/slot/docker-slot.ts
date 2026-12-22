// 큰 이미지 빌드를 한 번에 하나씩, 공유 Docker VM 에 여유가 있을 때만 시작한다.
// 여러 저장소의 worker 가 같은 VM 에서 동시에 빌드해 디스크가 차거나 컴파일이 메모리 부족으로 죽는 것을 막는다.
//
// 사용: docker-slot.ts [--min-disk GB] [--min-mem GB] [--wait 초] -- 명령...
//     --min-disk  빌드를 시작할 때 VM 에 남아 있어야 하는 디스크(GiB). 기본 20
//     --min-mem   빌드를 시작할 때 VM 에 남아 있어야 하는 메모리(GiB). 기본 2. 컴파일이 큰 빌드는 올려서 준다
//     --wait      차례가 온 뒤 다른 빌드가 끝나고 여유가 생기기를 기다리는 최대 시간(초). 기본 1800
//
// 순서:
//     1. 머신 폴더의 docker-build-slot/ 대기열에 선다. 자리는 하나이고 모든 저장소가 함께 쓴다. 대기열, 신호, 자리 반납은 heavy-slot.ts 가 소유한다
//     2. 차례가 오면 docker-gate.ts 가 대기열 밖의 빌드와 VM 여유를 확인한다. 통과하지 못하면 명령을 실행하지 않는다
//     3. 명령이 끝날 때까지 자리를 쥔다
// 명령이 `docker` 면 그 전역 옵션(--context, -H 등)을 확인에도 써서 빌드할 데몬의 여유를 본다. 그 밖의 명령(빌드 스크립트)은 지금 환경의 데몬을 본다.
// 빌드는 늘 이 머신에서 시작한다(HEAVY_LOCAL). 맥 공용 무거운 검사 대기열의 자리는 쓰지 않는다.
// ORCH_DOCKER_SLOT_HELD 는 자리를 쥔 docker-slot 이 명령에 물려준다. 있으면 자리와 여유를 다시 보지 않고 명령을 실행한다(중첩 호출)
//
// 종료: 명령의 종료 코드, 2 인자 오류, 124 여유나 다른 빌드를 기다리다 시간 초과, 1 VM 을 읽지 못함. 그 밖은 heavy-slot.ts 머리 주석과 같다

import { basename, join } from "node:path"
import { globalCount } from "../lib/launch/docker-wrapper.ts"
import { machineDir } from "../lib/machine/machine.ts"
import { execCommand } from "../lib/proc.ts"
import type { GateSettings } from "./docker-gate.ts"
import { main as heavySlot } from "./heavy-slot.ts"
import { renderHelp } from "../lib/help/format.ts"
import { SLOT_DOCKER } from "../lib/help/tools.ts"

const USAGE = "사용법: docker-slot.ts [--min-disk GB] [--min-mem GB] [--wait 초] -- 명령..."
const HELD = "ORCH_DOCKER_SLOT_HELD"
const OPTIONS = { "--min-disk": "minDiskGb", "--min-mem": "minMemGb", "--wait": "waitSec" } as const

class Usage extends Error {}

export function parse(argv: string[]): { settings: GateSettings; command: string[] } {
  const settings: GateSettings = { minDiskGb: 20, minMemGb: 2, waitSec: 1800, globals: [] }
  let i = 0
  for (; i < argv.length && argv[i] !== "--"; i++) {
    const [name, inline] = argv[i].split("=", 2)
    if (!Object.hasOwn(OPTIONS, name)) throw new Usage(`모르는 옵션: ${argv[i]}`)
    const text = inline ?? argv[++i] ?? ""
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Usage(`${name} 는 0 이상의 수여야 한다: ${text}`)
    settings[OPTIONS[name as keyof typeof OPTIONS]] = Number(text)
  }
  const command = argv.slice(i + 1)
  if (command.length === 0) throw new Usage("-- 뒤에 명령이 필요하다")
  if (basename(command[0]) === "docker") {
    const count = globalCount(command.slice(1))
    // 옵션을 빼고 확인하면 빌드할 곳과 다른 데몬의 여유를 볼 수 있다
    if (count === null) throw new Usage("모르는 docker 전역 옵션이 있어 어느 데몬에서 빌드할지 알 수 없다")
    settings.globals = command.slice(1, 1 + count)
  }
  return { settings, command }
}

// 테스트가 바꿔 넣는 자리. slot 은 heavy-slot 의 main, exec 는 이 프로세스를 명령으로 바꾼다
export type DockerSlotDeps = { slot: (argv: string[]) => Promise<number>; exec: (argv: string[], label: string) => number }

export async function main(argv: string[], deps: DockerSlotDeps = { slot: heavySlot, exec: execCommand }): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${renderHelp(SLOT_DOCKER)}\n`)
    return 0
  }
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (e) {
    if (!(e instanceof Usage)) throw e
    process.stderr.write(`${USAGE}\ndocker-slot: ${e.message}\n다음: orch slot docker --help 로 옵션을 확인한다\n`)
    return 2
  }
  if (process.env[HELD]) return deps.exec(parsed.command, "docker-slot")
  // orch slot heavy 안에서 불려도 빌드 자리는 따로 잡는다. 자리를 쥔 채 안에서 부른 orch slot heavy 는 바로 돌아 서로 기다리지 않는다
  delete process.env.HEAVY_SLOT_HELD
  process.env[HELD] = "1"
  process.env.ORCH_DOCKER_GATE = JSON.stringify(parsed.settings)
  process.env.MEM_GATE = join(import.meta.dirname, "docker-gate.ts")
  process.env.HEAVY_LOCAL = "1"
  process.env.HEAVY_POLL ??= "30"
  // --exclusive 는 저장소의 heavy.light 규칙에 맞는 명령도 대기열을 건너뛰지 않게 한다
  return deps.slot(["--exclusive", "--slot-dir", join(machineDir(), "docker-build-slot"), "--slots", "1", "--", ...parsed.command])
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (e: Error) => {
      process.stderr.write(`docker-slot: ${e.message}\n`)
      process.exitCode = 1
    },
  )
}
