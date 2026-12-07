// 메모리 여유를 읽는다. 메모리 대기(slot/mem-gate.ts)와 맥 상태(lib/machine-capacity.ts)가 같은 값을 쓴다.
//
// macOS: free 는 `memory_pressure` 의 free percentage, swap 은 `sysctl -n vm.swapusage` 의 used(MB, 소수점 아래 버림)다.
// Linux: free 는 아래 비율 가운데 가장 작은 값의 백분율(내림), swap 은 0 이다(설계 docs/features/instance-distribution/design.md DECISION14).
//   장비     /proc/meminfo 의 MemAvailable / MemTotal. 운영 서비스를 포함한 장비 전체다
//   cgroup   자기 cgroup(v2, /proc/self/cgroup 의 `0::<경로>`)부터 루트까지 올라가며 memory.max 가 숫자인 그룹마다 (max - current) / max.
//            부모 그룹을 다른 프로세스와 함께 쓰면 자기 그룹보다 부모의 여유가 작을 수 있어 모두 본다. `max`(상한 없음)인 그룹은 건너뛴다
//   /proc/meminfo 를 읽지 못하면 그 밖의 플랫폼처럼 센다. cgroup 파일을 읽지 못한 그룹은 건너뛴다(v1 이나 권한 없음).
// 그 밖: free 는 os.freemem() 을 os.totalmem() 으로 나눈 백분율(내림), swap 은 0 이다.
// 읽지 못하면 null 이다.

import { readFileSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { run } from './proc.ts'

export type Memory = { freePct: number; swapMb: number }

function text(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// root 는 테스트가 고정본 폴더로 바꾼다. 읽지 못하면 null 이다
export function linuxFreePct(root = '/'): number | null {
  const meminfo = text(join(root, 'proc/meminfo'))
  const kb = (name: string) => {
    const found = new RegExp(`^${name}:\\s*(\\d+)\\s*kB`, 'm').exec(meminfo ?? '')
    return found ? Number(found[1]) : null
  }
  const total = kb('MemTotal')
  const available = kb('MemAvailable')
  if (total === null || available === null || total <= 0) return null
  const ratios = [available / total]
  const own = /^0::(\/.*)$/m.exec(text(join(root, 'proc/self/cgroup')) ?? '')?.[1].trim()
  if (own) {
    const top = join(root, 'sys/fs/cgroup')
    for (let dir = join(top, own); dir.startsWith(top); dir = dirname(dir)) {
      const max = Number((text(join(dir, 'memory.max')) ?? '').trim() || NaN)
      const current = Number((text(join(dir, 'memory.current')) ?? '').trim() || NaN)
      if (Number.isFinite(max) && max > 0 && Number.isFinite(current)) ratios.push(Math.max(0, max - current) / max)
      if (dir === top) break
    }
  }
  return Math.floor(Math.min(...ratios) * 100)
}

export function readMemory(platform: NodeJS.Platform = process.platform): Memory | null {
  if (platform !== 'darwin') {
    const linux = platform === 'linux' ? linuxFreePct() : null
    if (linux !== null) return { freePct: linux, swapMb: 0 }
    const total = totalmem()
    return total > 0 ? { freePct: Math.floor((freemem() / total) * 100), swapMb: 0 } : null
  }
  const free = run(['memory_pressure'])
  const swap = run(['sysctl', '-n', 'vm.swapusage'])
  const f = /free percentage:\s*(\d+)%/.exec(free.stdout)
  const s = /used\s*=\s*([\d.]+)M/.exec(swap.stdout)
  if (free.code || swap.code || !f || !s) return null
  const swapMb = Math.trunc(Number(s[1]))
  if (Number.isNaN(swapMb)) throw new Error(`swap 사용량을 읽지 못했다: ${s[1]}`)
  return { freePct: Number(f[1]), swapMb }
}
