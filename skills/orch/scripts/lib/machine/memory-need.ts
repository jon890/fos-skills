// 검사마다 적은 필요한 메모리(저장소 설정 heavy.memory_gb)로 지금 시작해도 되는지 판단한다(스펙 docs/features/orch/machine-load/spec.md REQ20, REQ21).
// 검사 대기열(slot/heavy-slot.ts)과 자리를 잡은 뒤의 메모리 대기(slot/mem-gate.ts)가 이 판단 하나를 함께 쓴다.
//
// 메모리 한도(cgroup)가 있는 Linux 에서만 판단한다. macOS 와 한도 없는 Linux 는 null 이고, 부른 쪽은 % 기준(capacity.min_mem)을 따른다.
// GB 는 한도를 보이는 글(memory.ts 의 freeText)과 같이 1024^3 바이트다.
//
// 시작: 남은 메모리 - 앞서 시작한 검사의 몫 >= 필요한 양 + SPARE_GB
// 몫(REQ21): 앞서 자리를 잡은 검사가 아직 쓰지 않은 양이다. 적은 양에서 그 검사의 프로세스들이 지금 쓰는 양을 뺀다.
//   쓰는 양은 /proc/<pid>/status 의 RssAnon 을 대기열 프로세스의 자손에서 더한 값이다. 파일 캐시와 공유 메모리는 세지 않는다.
//   대기열 밖으로 떨어져 나간 프로세스(Gradle 데몬 등)도 세지 못한다. 덜 세면 몫이 크게 남아 뒤 검사가 더 기다린다.
//   명령이 시작하고 SHARE_MS 가 지나면 몫을 0 으로 본다. 적은 값보다 덜 쓰는 검사가 오래 돌아도 뒤 검사가 끝없이 막히지 않게 한다.
//   그 뒤에 더 쓰는 검사는 남은 메모리로만 보인다. 자리를 잡고 메모리를 기다리는 검사는 아직 시작하지 않아 몫을 그대로 둔다.
//   쓰는 양을 먼저 읽고 남은 양을 나중에 읽는다. 사이에 늘어난 만큼 남은 양이 작게 보여 더 기다리는 쪽이 된다
// 필요한 양을 적지 않은 검사는 몫이 없다.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { entryChecker, type EntryAlive } from "./entry-alive.ts"
import { memoryBudget, memoryRoot, type Budget } from "./memory.ts"

const GB = 1024 ** 3
// 남겨 둘 여유(스펙 DECISION44)
export const SPARE_GB = 1
// 명령이 시작한 뒤 몫을 남겨 두는 시간
export const SHARE_MS = 10 * 60_000

// 앞서 자리를 잡은 검사. pid 는 그 검사를 감싼 heavy-slot, startedAt 은 명령을 시작한 시각(epoch ms)이고 아직이면 없다
export type Share = { pid: number; needGb: number; startedAt?: number }
// ok 면 시작해도 된다. never 면 한도보다 커서 기다려도 시작하지 못한다. shareBytes 는 앞선 검사들의 몫이다
export type NeedVerdict = Budget & { ok: boolean; never: boolean; needGb: number; shareBytes: number }

// 프로세스 목록 한 벌에서 roots 마다 자손이 쓰는 익명 메모리(바이트). 읽지 못한 프로세스는 0 으로 센다
function usedBytes(roots: number[], root: string): Map<number, number> {
  const children = new Map<number, number[]>()
  const anon = new Map<number, number>()
  let names: string[] = []
  try {
    names = readdirSync(join(root, "proc")).filter((name) => /^\d+$/.test(name))
  } catch {
    // 읽지 못하면 아무것도 쓰지 않은 것으로 보아 더 기다린다
  }
  for (const name of names) {
    let status: string
    try {
      status = readFileSync(join(root, "proc", name, "status"), "utf8")
    } catch {
      continue
    }
    const pid = Number(name)
    const parent = Number(/^PPid:\s*(\d+)/m.exec(status)?.[1] ?? 0)
    children.set(parent, [...(children.get(parent) ?? []), pid])
    anon.set(pid, Number(/^RssAnon:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? 0) * 1024)
  }
  return new Map(
    roots.map((start) => {
      let sum = 0
      const seen = new Set([start])
      const stack = [...(children.get(start) ?? [])]
      while (stack.length > 0) {
        const pid = stack.pop() as number
        if (seen.has(pid)) continue
        seen.add(pid)
        sum += anon.get(pid) ?? 0
        stack.push(...(children.get(pid) ?? []))
      }
      return [start, sum]
    }),
  )
}

// 남은 메모리에서 몫을 뺀 것이 needGb 와 여유를 더한 것 이상인지. 한 번 잰 값으로 다른 검사의 필요한 양도 견준다
export const enoughFor = (seen: Pick<NeedVerdict, "leftBytes" | "shareBytes">, needGb: number): boolean => seen.leftBytes - seen.shareBytes >= (needGb + SPARE_GB) * GB

// 한도가 없으면 null 이다. shares 는 이 검사보다 먼저 자리를 잡은 검사다
export function judgeNeed(needGb: number, shares: Share[], now = Date.now()): NeedVerdict | null {
  if (memoryBudget() === null) return null
  const live = shares.filter((share) => share.startedAt === undefined || Math.abs(now - share.startedAt) < SHARE_MS)
  const started = live.filter((share) => share.startedAt !== undefined).map((share) => share.pid)
  const used = started.length > 0 ? usedBytes(started, memoryRoot()) : new Map<number, number>()
  const budget = memoryBudget()
  if (budget === null) return null
  const shareBytes = live.reduce((sum, share) => sum + Math.max(0, share.needGb * GB - (used.get(share.pid) ?? 0)), 0)
  return { ...budget, needGb, shareBytes, ok: enoughFor({ ...budget, shareBytes }, needGb), never: (needGb + SPARE_GB) * GB > budget.maxBytes }
}

// 대기열 폴더에서 self 보다 먼저 자리를 잡은 산 검사의 몫. 잠금 없이 읽는다. 자리를 잡고 기다리는 검사끼리 서로의 몫을 기다리며 멈추지 않게 앞선 것만 센다.
// 끝난 검사의 등록은 다음 검사가 자리를 잡으려 할 때까지 남는다. 좀비와 다른 프로그램이 물려받은 pid 도 대기열과 같은 기준(entry-alive.ts)으로 뺀다
export function earlierShares(dir: string, self: number, isAlive?: EntryAlive): Share[] {
  // 한도가 없으면 judgeNeed 가 몫을 쓰지 않는다. 버릴 값을 구하려고 ps 를 부르지 않는다
  if (memoryBudget() === null) return []
  type Row = { held?: unknown; held_at?: unknown; need_gb?: unknown; started_at?: unknown }
  const rows: { pid: number; row: Row; since?: number }[] = []
  let names: string[] = []
  try {
    names = readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))
  } catch {
    // 폴더가 없으면 앞선 검사가 없다
  }
  for (const name of names) {
    try {
      const file = join(dir, name)
      const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs
      const row = JSON.parse(readFileSync(file, "utf8")) as Row | null
      if (row !== null && typeof row === "object") rows.push({ pid: Number(name.slice(0, -".json".length)), row, since })
    } catch {
      // 쓰는 중이거나 깨진 등록
    }
  }
  const mine = rows.find((one) => one.pid === self)?.row.held_at
  const earlier = rows.flatMap(({ pid, row, since }) => {
    if (pid === self || row.held !== true || typeof row.need_gb !== "number") return []
    if (typeof mine === "number" && typeof row.held_at === "number" && (row.held_at > mine || (row.held_at === mine && pid > self))) return []
    return [{ since, share: { pid, needGb: row.need_gb, ...(typeof row.started_at === "number" ? { startedAt: row.started_at } : {}) } }]
  })
  const isLive = entryChecker(
    earlier.map(({ since, share }) => ({ pid: share.pid, since })),
    isAlive,
  )
  return earlier.flatMap(({ share }) => (isLive(share.pid) ? [share] : []))
}

const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)}GB`

// 사람이 읽는 필요한 양과 남은 양
export const needText = (verdict: Pick<NeedVerdict, "needGb">): string => `${verdict.needGb}GB 와 여유 ${SPARE_GB}GB`
export const leftText = (verdict: NeedVerdict): string => `${gb(verdict.leftBytes)}${verdict.shareBytes > 0 ? `(앞서 시작한 검사의 몫 ${gb(verdict.shareBytes)} 를 빼기 전)` : ""}`

// never 일 때 알릴 이유와 고칠 설정
export function neverText(verdict: NeedVerdict): string {
  return `필요한 메모리 ${needText(verdict)} 를 더하면 이 서버의 메모리 한도 ${gb(verdict.maxBytes)} 보다 커서 기다려도 시작할 수 없다. 저장소 설정 heavy.memory_gb 의 값을 낮추거나 이 서버의 메모리 한도를 올린다`
}
