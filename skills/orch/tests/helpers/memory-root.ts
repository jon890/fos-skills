// Linux 의 메모리 파일 고정본(ORCH_MEMORY_ROOT 폴더). 장비 27GB 가운데 20GB 가 남았고, limitGb 를 주면 계정 cgroup 에 그 한도를 건다.
// 한도가 없으면 leftGb 는 장비 전체의 남은 양이다. 실제 메모리는 재지 않는다.

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const GB = 1024 ** 3

export function memoryRoot(dir: string, given: { limitGb?: number; leftGb: number }) {
  const group = join(dir, "sys/fs/cgroup/user.slice")
  mkdirSync(join(dir, "proc/self"), { recursive: true })
  mkdirSync(group, { recursive: true })
  writeFileSync(join(dir, "proc/self/cgroup"), "0::/user.slice\n")
  let { limitGb, leftGb } = given
  const machine = (gb: number) => writeFileSync(join(dir, "proc/meminfo"), `MemTotal: ${27 * 1024 ** 2} kB\nMemAvailable: ${Math.round(gb * 1024 ** 2)} kB\n`)
  const write = () => {
    machine(limitGb === undefined ? leftGb : 20)
    writeFileSync(join(group, "memory.max"), limitGb === undefined ? "max\n" : `${Math.round(limitGb * GB)}\n`)
    writeFileSync(join(group, "memory.current"), `${Math.round(((limitGb ?? 27) - leftGb) * GB)}\n`)
  }
  write()
  return {
    dir,
    machine,
    left: (gb: number) => {
      leftGb = gb
      write()
    },
    // 남은 양은 그대로 두고 한도를 바꾼다
    limit: (gb: number) => {
      limitGb = gb
      write()
    },
    // 익명 메모리를 gb 만큼 쓰는 프로세스 하나
    process: (pid: number, ppid: number, gb: number) => {
      mkdirSync(join(dir, "proc", String(pid)), { recursive: true })
      writeFileSync(join(dir, "proc", String(pid), "status"), `Name:\tx\nPPid:\t${ppid}\nRssAnon:\t${Math.round(gb * 1024 ** 2)} kB\n`)
    },
  }
}
