// 메모리에 여유가 생길 때까지 기다린 뒤 명령을 실행한다.
//
// 사용: mem-gate.ts [-- 명령...]
//     `--` 로 시작하지 않는 인자는 보지 않는다. `--help` 나 `-h` 하나만 주면 이 사용법을 낸다
//
// 통과 판정 (환경 변수, 기본값):
//     free 가 EASY_FREE_PCT(메모리 기준 + 2, 기본 37) 이상이면 swap 사용량과 관계없이 통과한다.
//       macOS 는 메모리가 풀린 뒤에도 swap 을 잡아 둔다(free 50% 에 swap 13GB 가 남은 일이 있었다).
//       swap 만으로는 지금 압박인지 알 수 없어 free 가 넉넉하면 swap 을 보지 않는다
//     아니면 free 가 MIN_FREE_PCT(메모리 기준, 기본 35) 이상이고 swap 사용량이 MAX_SWAP_MB(10240) 이하일 때 통과한다.
//       free 가 두 값 사이면 swap 이 10GB 를 넘는 동안 기다린다. MIN_FREE_PCT 아래면 swap 과 관계없이 기다린다
//     메모리 기준은 검사 대기열과 같은 값이다(머신 설정 capacity.min_mem, lib/machine/capacity-limits.ts).
//       기다리는 동안 설정을 바꾸면 다음에 볼 때부터 그 값을 쓴다. 대기열만 열리고 여기서 옛 기준으로 멈추지 않게 하려는 것이다
//     HEAVY_NEED_GB(대기열이 넘긴다)가 있고 메모리 한도(cgroup)가 있는 Linux 면 위 기준 대신 필요한 메모리로 판단한다. 대기열과 같은 lib/machine/memory-need.ts 를 쓴다.
//       HEAVY_NEED_QUEUE 와 HEAVY_NEED_PID 는 대기열 폴더와 자기 등록의 pid 다. 그 폴더에서 먼저 자리를 잡은 검사의 몫을 뺀다. 없으면 몫 없이 본다.
//       한도보다 크면 기다리지 않고 이유를 내고 2 로 끝난다
//     MAX_WAIT(3600초) 동안 통과하지 못하면 명령을 실행하지 않고 끝낸다. POLL(30초) 마다 다시 본다.
//       POLL 이 0 이어도 끝나도록 메모리를 재고 sleep 을 부르는 데 실제로 걸린 시간을 센다. 컴퓨터가 잠든 시간은 세지 않는다
//     macOS 의 free 는 `memory_pressure` 의 free percentage, swap 은 `sysctl -n vm.swapusage` 의 used 다
//     Linux 의 free 는 장비 전체와 cgroup 상한 가운데 작은 여유이고 swap 은 0 으로 본다. 읽는 방법은 lib/machine/memory.ts 가 소유한다
//     기다릴 때는 PATH 의 sleep 을 부른다
//
// 통과하면 stderr 에 `mem-gate: ok free=<n>% swap=<n>MB` 를 내고(여유가 cgroup 상한에서 나왔으면 <n>% 뒤에 그 한도를 붙인다), 명령이 있으면 이 프로세스를 그 명령으로 바꾼다.
//
// 종료: 명령의 종료 코드, 0 통과(명령 없음), 1 시간 초과·조회 실패, 2 필요한 메모리가 한도보다 크다. 실패하면 명령을 실행하지 않는다.
//       127 명령이 없다, 126 명령을 실행할 수 없다

import { existsSync, realpathSync, writeSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { memLimit } from "../lib/machine/capacity-limits.ts"
import { freeText, readMemory } from "../lib/machine/memory.ts"
import { earlierShares, judgeNeed, leftText, needText, neverText, type NeedVerdict } from "../lib/machine/memory-need.ts"
import { execCommand, NO_LIMIT_MS, run } from "../lib/proc.ts"
import { renderHelp } from "../lib/help/format.ts"
import { next, SLOT_MEM, SLOT_NEXT } from "../lib/help/tools.ts"

// 메모리를 한 번 재는 시간의 상한(명령 두 개, 각각 60초). 더 길면 컴퓨터가 잠든 것이라 세지 않는다
const PROBE_MAX_SEC = 120
// 쉰 시간이 쉬려던 것보다 이만큼 넘게 길면 컴퓨터가 잠든 것이라 쉬려던 시간만 센다. 그 안이면 실제로 걸린 시간을 센다
const REST_SLACK_SEC = 60
// free 가 이만큼 더 넉넉하면 swap 을 보지 않는다
const EASY_MARGIN = 2

const DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ["MAX_SWAP_MB", "10240"],
  ["MAX_WAIT", "3600"],
  ["POLL", "30"],
]

// 명령으로 넘어가기 전에 쓰는 줄이라 동기로 쓴다. 파이프로 가는 비동기 쓰기는 exec 와 함께 사라진다
function say(line: string): void {
  writeSync(2, `${line}\n`)
}

// Python 의 int() 처럼 앞뒤 공백과 부호를 받는다. 정수가 아니면 Error 다
function integer(name: string, fallback: string | number): number {
  const text = process.env[name] ?? fallback
  if (typeof text === "number") return text
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw new Error(`${name} 는 정수여야 한다: ${text}`)
  return Number(text)
}

// 대기열이 넘긴 필요한 메모리로 본 판단. 넘기지 않았거나 한도가 없으면 null 이라 % 기준을 쓴다
function needVerdict(): NeedVerdict | null {
  const text = process.env.HEAVY_NEED_GB?.trim()
  if (!text) return null
  const need = Number(text)
  if (!Number.isFinite(need) || need < 0) throw new Error(`HEAVY_NEED_GB 는 0 이상의 수여야 한다: ${text}`)
  const dir = process.env.HEAVY_NEED_QUEUE
  return judgeNeed(need, dir ? earlierShares(dir, Number(process.env.HEAVY_NEED_PID)) : [])
}

// 테스트가 바꿔 넣는 자리. exec 는 이 프로세스를 명령으로 바꾸고(운영체제가 맡는 동작), say 는 stderr 한 줄이다
export type GateDeps = { exec: (argv: string[], label: string) => number; say: (line: string) => void }

export function main(argv: string[], deps: GateDeps = { exec: execCommand, say }): number {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    process.stdout.write(`${renderHelp(SLOT_MEM)}\n`)
    return 0
  }
  const command = argv[0] === "--" ? argv.slice(1) : []
  const [maximum, limit, poll] = DEFAULTS.map(([name, fallback]) => integer(name, fallback))
  let waited = 0
  for (;;) {
    const started = performance.now()
    const base = memLimit()
    const easy = integer("EASY_FREE_PCT", base + EASY_MARGIN)
    const minimum = integer("MIN_FREE_PCT", base)
    const memory = readMemory()
    if (!memory) {
      deps.say(next("mem-gate: memory probe failed", SLOT_NEXT))
      return 1
    }
    const { freePct, swapMb } = memory
    const verdict = needVerdict()
    if (verdict?.never) {
      deps.say(`mem-gate: ${neverText(verdict)}`)
      return 2
    }
    const seen = verdict ? `left=${leftText(verdict)}` : `free=${freeText(memory)} swap=${swapMb}MB`
    if (verdict ? verdict.ok : freePct >= easy || (freePct >= minimum && swapMb <= maximum)) {
      deps.say(`mem-gate: ok ${seen}`)
      return command.length > 0 ? deps.exec(command, "mem-gate") : 0
    }
    const probed = (performance.now() - started) / 1000
    if (waited >= limit) {
      deps.say(next(`mem-gate: timeout ${seen}`, SLOT_NEXT))
      return 1
    }
    deps.say(`mem-gate: waiting ${seen} (need ${verdict ? needText(verdict) : `>=${minimum}% and <=${maximum}MB`})`)
    // 따로 띄운 sleep 은 신호로 끊을 수 있고, 테스트가 가짜 실행기로 기다림을 센다
    const lay = performance.now()
    const slept = run(["sleep", String(poll)], { timeoutMs: NO_LIMIT_MS })
    if (slept.code !== 0) throw new Error(`sleep ${poll} 이 종료 코드 ${slept.code} 로 끝났다: ${slept.stderr.trim()}`)
    const rested = (performance.now() - lay) / 1000
    waited += (rested <= poll + REST_SLACK_SEC ? Math.max(poll, rested) : poll) + (probed <= PROBE_MAX_SEC ? probed : 0)
  }
}

// 테스트는 main 을 함수로 부른다. 직접 실행할 때만 스스로 부른다
if (import.meta.main || (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (e) {
    process.stderr.write(`mem-gate: ${(e as Error).message}\n`)
    process.exitCode = 1
  }
}
