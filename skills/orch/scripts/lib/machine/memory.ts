// 메모리 여유를 읽는다. 메모리 대기(slot/mem-gate.ts)와 맥 상태(lib/machine/machine-capacity.ts)가 같은 값을 쓴다.
//
// macOS: free 는 `memory_pressure` 의 free percentage, swap 은 `sysctl -n vm.swapusage` 의 used(MB, 소수점 아래 버림)다.
// Linux: free 는 아래 비율 가운데 가장 작은 값의 백분율(내림), swap 은 0 이다(설계 docs/features/orch/instance-distribution/design.md DECISION14).
//   장비     /proc/meminfo 의 MemAvailable / MemTotal. 운영 서비스를 포함한 장비 전체다
//   cgroup   자기 cgroup(v2, /proc/self/cgroup 의 `0::<경로>`)부터 루트까지 올라가며 memory.max 가 숫자인 그룹마다 (max - current) / max.
//            부모 그룹을 다른 프로세스와 함께 쓰면 자기 그룹보다 부모의 여유가 작을 수 있어 모두 본다. `max`(상한 없음)인 그룹은 건너뛴다
//            쓴 양은 memory.current 에서 memory.stat 의 inactive_file, active_file, slab_reclaimable 을 뺀 값이다. 셋 다 커널이 상한 가까이에서야 되돌려 받는 캐시라,
//            그대로 쓰면 빌드를 한 번 돌린 뒤 여유가 늘 모자라게 보인다. 장비 쪽 MemAvailable 도 같은 셋을 조금 덜어 여유로 센다(커널의 si_mem_available).
//            file 칸은 빼지 않는다. 스왑 없이는 비우지 못하는 tmpfs 와 shmem 이 들어 있다. 이 둘은 커널이 anon 목록에 두어 active_file 과 inactive_file 에는 없다.
//            옛 커널처럼 없는 칸은 0 으로 센다
//   가장 작은 값이 cgroup 에서 나왔으면 그 상한을 limitBytes 로 함께 낸다. 기다리는 이유에 어느 쪽이 모자란지 보이려는 것이다
//   /proc/meminfo 를 읽지 못하면 그 밖의 플랫폼처럼 센다. cgroup 파일을 읽지 못한 그룹은 건너뛴다(v1 이나 권한 없음).
// memoryBudget 은 같은 파일들에서 비율 대신 남은 바이트를 낸다. 명령마다 필요한 메모리를 적은 검사(lib/machine/memory-need.ts)가 쓴다.
//   숫자 상한이 있는 cgroup 이 하나라도 있는 Linux 에서만 나온다. leftBytes 는 상한마다 남은 양과 장비의 MemAvailable 가운데 가장 작은 값이라,
//   비율을 구한 한도와 장비 전체의 여유를 모두 지킨다. maxBytes 는 상한들과 MemTotal 가운데 가장 작은 값이다. 그 밖의 플랫폼과 상한 없는 Linux 는 null 이다
// 테스트용 환경 변수: ORCH_MEMORY_PLATFORM 은 플랫폼을, ORCH_MEMORY_ROOT 는 Linux 의 루트 폴더를 바꾼다. 따로 띄운 프로세스(mem-gate)가 고정본을 읽게 한다.
// 그 밖: free 는 os.freemem() 을 os.totalmem() 으로 나눈 백분율(내림), swap 은 0 이다.
// 읽지 못하면 null 이다.

import { readFileSync } from "node:fs"
import { freemem, totalmem } from "node:os"
import { dirname, join } from "node:path"
import { run } from "../proc.ts"

// limitBytes 는 여유가 장비 전체가 아니라 cgroup 의 메모리 상한에서 나왔을 때만 있다
export type Free = { freePct: number; limitBytes?: number }
export type Memory = Free & { swapMb: number }

// cgroup 의 memory.stat 에서 커널이 되돌려 받을 수 있는 칸
const RECLAIMABLE = ["inactive_file", "active_file", "slab_reclaimable"]

function text(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return null
  }
}

// 한도 하나의 크기와 남은 양(바이트)
export type Budget = { leftBytes: number; maxBytes: number }

export const memoryRoot = (): string => process.env.ORCH_MEMORY_ROOT || "/"
const memoryPlatform = (): string => process.env.ORCH_MEMORY_PLATFORM || process.platform

// 장비 전체와, 자기 cgroup 부터 루트까지 숫자 상한이 있는 그룹. /proc/meminfo 를 읽지 못하면 null 이다
function linuxLimits(root: string): { machine: Budget; groups: Budget[] } | null {
  const meminfo = text(join(root, "proc/meminfo"))
  const kb = (name: string) => {
    const found = new RegExp(`^${name}:\\s*(\\d+)\\s*kB`, "m").exec(meminfo ?? "")
    return found ? Number(found[1]) : null
  }
  const total = kb("MemTotal")
  const available = kb("MemAvailable")
  if (total === null || available === null || total <= 0) return null
  const groups: Budget[] = []
  const own = /^0::(\/.*)$/m.exec(text(join(root, "proc/self/cgroup")) ?? "")?.[1].trim()
  if (own) {
    const top = join(root, "sys/fs/cgroup")
    for (let dir = join(top, own); dir.startsWith(top); dir = dirname(dir)) {
      const max = Number((text(join(dir, "memory.max")) ?? "").trim() || NaN)
      const current = Number((text(join(dir, "memory.current")) ?? "").trim() || NaN)
      if (Number.isFinite(max) && max > 0 && Number.isFinite(current)) {
        const stat = text(join(dir, "memory.stat")) ?? ""
        const reclaimable = RECLAIMABLE.reduce((sum, name) => sum + Number(new RegExp(`^${name}\\s+(\\d+)$`, "m").exec(stat)?.[1] ?? 0), 0)
        groups.push({ leftBytes: Math.max(0, max - Math.max(0, current - reclaimable)), maxBytes: max })
      }
      if (dir === top) break
    }
  }
  return { machine: { leftBytes: available * 1024, maxBytes: total * 1024 }, groups }
}

// root 는 테스트가 고정본 폴더로 바꾼다. 읽지 못하면 null 이다
export function linuxFree(root = memoryRoot()): Free | null {
  const limits = linuxLimits(root)
  if (limits === null) return null
  let ratio = limits.machine.leftBytes / limits.machine.maxBytes
  let limitBytes: number | undefined
  for (const group of limits.groups) {
    const left = group.leftBytes / group.maxBytes
    if (left < ratio) {
      ratio = left
      limitBytes = group.maxBytes
    }
  }
  return { freePct: Math.floor(ratio * 100), ...(limitBytes === undefined ? {} : { limitBytes }) }
}

// 메모리 한도가 있는 Linux 의 남은 양과 한도(머리 주석의 memoryBudget). 한도가 없거나 Linux 가 아니면 null 이다
export function memoryBudget(platform = memoryPlatform(), root = memoryRoot()): Budget | null {
  const limits = platform === "linux" ? linuxLimits(root) : null
  if (limits === null || limits.groups.length === 0) return null
  const all = [limits.machine, ...limits.groups]
  return { leftBytes: Math.min(...all.map((one) => one.leftBytes)), maxBytes: Math.min(...all.map((one) => one.maxBytes)) }
}

// 사람이 읽는 여유. cgroup 의 상한에서 나온 값이면 그 상한을 붙인다
export function freeText(free: Free): string {
  return `${free.freePct}%${free.limitBytes === undefined ? "" : `(이 계정의 한도 ${(free.limitBytes / 1024 ** 3).toFixed(1)}GB 기준)`}`
}

export function readMemory(platform: string = memoryPlatform()): Memory | null {
  if (platform !== "darwin") {
    const linux = platform === "linux" ? linuxFree() : null
    if (linux !== null) return { ...linux, swapMb: 0 }
    const total = totalmem()
    return total > 0 ? { freePct: Math.floor((freemem() / total) * 100), swapMb: 0 } : null
  }
  const free = run(["memory_pressure"])
  const swap = run(["sysctl", "-n", "vm.swapusage"])
  const f = /free percentage:\s*(\d+)%/.exec(free.stdout)
  const s = /used\s*=\s*([\d.]+)M/.exec(swap.stdout)
  if (free.code || swap.code || !f || !s) return null
  const swapMb = Math.trunc(Number(s[1]))
  if (Number.isNaN(swapMb)) throw new Error(`swap 사용량을 읽지 못했다: ${s[1]}`)
  return { freePct: Number(f[1]), swapMb }
}
