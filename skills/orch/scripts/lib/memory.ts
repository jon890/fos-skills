// 메모리 여유를 읽는다. 메모리 대기(slot/mem-gate.ts)와 맥 상태(lib/machine-capacity.ts)가 같은 값을 쓴다.
//
// macOS: free 는 `memory_pressure` 의 free percentage, swap 은 `sysctl -n vm.swapusage` 의 used(MB, 소수점 아래 버림)다.
// macOS 밖(테스트 CI 의 Linux): free 는 os.freemem() 을 os.totalmem() 으로 나눈 백분율(내림), swap 은 0 이다.
// 읽지 못하면 null 이다. 이유는 failure 에 둔다.

import { freemem, totalmem } from 'node:os'
import { run } from './proc.ts'

export type Memory = { freePct: number; swapMb: number }

export function readMemory(platform: NodeJS.Platform = process.platform): Memory | null {
  if (platform !== 'darwin') {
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
