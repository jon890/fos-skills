// 잠금이나 자리를 쥔 프로세스를 적어 두고, 나중에 그 프로세스가 아직 도는지 본다. 잠금(lib/owner-lock.ts)과 대기열(slot/heavy-slot.ts)이 함께 쓴다.
//
// pid 만 적으면 다른 프로세스가 그 번호를 다시 쓴 것을 모른다. 시각과 비교하면 시계가 바뀔 때 틀린다. Linux 의 ps 는 부팅 시각에서 시작 시각을 셈해, 시계를 맞추면 함께 움직인다.
// 그래서 시계와 관계없는 값(startKey)을 적을 때와 볼 때 읽어 같은지만 본다.
// group 이 있으면 pid 가 그룹 번호인 프로세스 묶음 전체다. 띄운 명령이 먼저 끝나고 그 자식만 남아도 도는 것으로 본다(docker 래퍼는 진짜 docker 를 자식으로 띄운다).
// 그 값은 남은 프로세스의 명령줄에 있어야 하는 글이다. 이끄는 프로세스가 끝난 그룹에는 비교할 시작 값이 없어, 남이 그 번호를 다시 쓴 그룹을 이것으로 가린다.
// 확인하지 못하면 도는 것으로 본다. 잘못 넘기면 둘이 함께 쥔다. 좀비는 끝난 것이다.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { run } from "./proc.ts"
import { alive, PS_ENV, zombie } from "./process.ts"

export type Holder = { pid: number; start: string | null; group?: string }

// 테스트는 ORCH_MEMORY_ROOT 로 /proc 을 임시 폴더로 바꾼다(lib/machine/memory.ts 의 memoryRoot 와 같다. 그 모듈을 부르면 가벼운 훅까지 무거워진다)
const root = () => process.env.ORCH_MEMORY_ROOT || "/"

// 프로세스가 사는 동안 바뀌지 않고 시계를 따라가지 않는 값. 읽지 못하면 null 이다
//   Linux   부팅 id 와, 부팅 뒤 그 프로세스를 시작할 때까지의 틱(/proc/<pid>/stat 의 22번째 칸)
//   macOS   ps 의 시작 시각. 커널이 시작할 때 한 번 적어 두는 값이라 시계를 맞춰도 바뀌지 않는다
export function startKey(pid: number): string | null {
  try {
    const stat = readFileSync(join(root(), "proc", String(pid), "stat"), "utf8")
    const boot = readFileSync(join(root(), "proc/sys/kernel/random/boot_id"), "utf8").trim()
    // 둘째 칸(명령 이름)에는 괄호와 공백이 들 수 있어 마지막 괄호 뒤부터 센다. 그 첫 칸이 셋째 칸이다
    const ticks = stat
      .slice(stat.lastIndexOf(")") + 2)
      .split(" ")
      .at(19)
    if (boot && ticks && /^\d+$/.test(ticks)) return `ticks ${boot} ${ticks}`
  } catch {
    /* /proc 이 없거나 읽지 못했다. ps 에 묻는다 */
  }
  const read = run([process.env.PS || "ps", "-p", String(pid), "-o", "lstart="], { env: PS_ENV, timeoutMs: 5_000 })
  const text = read.code === 0 ? read.stdout.trim().replace(/\s+/g, " ") : ""
  return text ? `lstart ${text}` : null
}

export function holderOf(pid: number, group?: string): Holder {
  return { pid, start: startKey(pid), ...(group === undefined ? {} : { group }) }
}

// 형식이 다르면 null
export function parseHolder(value: unknown): Holder | null {
  const row = value as Holder | null
  if (row === null || typeof row !== "object" || !Number.isInteger(row.pid) || row.pid < 1) return null
  if (row.start !== null && typeof row.start !== "string") return null
  // 빈 글은 모든 명령줄에 맞는다
  if (row.group !== undefined && (typeof row.group !== "string" || row.group === "")) return null
  return { pid: row.pid, start: row.start, ...(row.group === undefined ? {} : { group: row.group }) }
}

// 대기열의 등록 파일(slot/slot-entry.schema.ts)에 적힌 주인. start 칸이 없거나 읽지 못하면 null 이고, 부르는 쪽은 pid 와 등록 시각으로 판정한다
export function entryHolder(file: string): Holder | null {
  try {
    return parseHolder(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

// pid 의 프로세스가 적어 둔 그 프로세스가 아닌 것이 분명한지. 읽는 방법이 달라졌으면 비교할 수 없다
function reused({ pid, start }: Holder): boolean {
  if (start === null) return false
  const now = startKey(pid)
  return now !== null && now.split(" ")[0] === start.split(" ")[0] && now !== start
}

// 그룹에 그 명령줄을 가진 프로세스가 좀비가 아닌 채 있는지. ps 를 읽지 못하면 있다고 본다
function groupRunning(pid: number, command: string): boolean {
  if (!alive(pid, { group: true })) return false
  const read = run(["ps", "-A", "-ww", "-o", "pgid=,stat=,command="], { timeoutMs: 5_000 })
  if (read.code !== 0) return true
  return read.stdout.split("\n").some((line) => {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    return m !== null && Number(m[1]) === pid && !m[2].startsWith("Z") && m[3].includes(command)
  })
}

export function holderRunning(holder: Holder): boolean {
  const { pid, group } = holder
  if (alive(pid)) {
    // 운영체제는 그룹에 프로세스가 남아 있는 동안 그 번호를 새 pid 로 쓰지 않는다. 다시 쓰였으면 적어 둔 그룹은 끝났다
    if (reused(holder)) return false
    if (!zombie(pid, join(root(), "proc"))) return true
  }
  return group !== undefined && groupRunning(pid, group)
}

export type GroupWait = {
  // 이때까지 기다리고 넘기면 kill 을 한 번 부른다. 이미 시간을 넘겨 끊은 명령이면 0 이다
  limitMs: number
  // kill 뒤에도 남은 그룹을 기다리는 시간
  graceMs: number
  pollMs: number
  kill: (pid: number) => void
  // 경과 시간(ms)과 쉬기. 테스트가 바꾼다
  elapsed?: () => number
  sleep?: (ms: number) => Promise<void>
}

// 그룹이 끝날 때까지 기다린다. 끝났으면 true, 끝내지 못하고 남았으면 false 다
export async function groupGone(holder: Holder, wait: GroupWait): Promise<boolean> {
  const began = performance.now()
  const { elapsed = () => performance.now() - began, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = wait
  let killedAt: number | null = null
  while (holderRunning(holder)) {
    const now = elapsed()
    if (killedAt !== null && now - killedAt >= wait.graceMs) return false
    if (killedAt === null && now >= wait.limitMs) {
      wait.kill(holder.pid)
      killedAt = now
    }
    await sleep(wait.pollMs)
  }
  return true
}
