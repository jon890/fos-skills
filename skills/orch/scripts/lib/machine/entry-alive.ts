// 대기열 등록(heavy-slot/<pid>.json)의 pid 가 아직 그 검사인지 확인한다.
// 자리를 잡는 쪽(slot/heavy-slot.ts 의 Queue)과, 잠금 없이 앞선 검사의 몫을 읽는 쪽(memory-need.ts 의 earlierShares), 오래 쥐거나 기다린 검사를 알리는 쪽(heavy-hold.ts)이 함께 쓴다.
// 한쪽만 신호 0 으로 보면, 자리는 회수됐는데 끝난 검사의 메모리 몫을 계속 기다린다.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { run } from "../proc.ts"
import { alive, PS_ENV, startMs } from "../process.ts"
import { memoryRoot } from "./memory.ts"

// pid 가 아직 도는 검사인지. reused 는 다른 프로그램이 그 pid 를 물려받았는지 묻는 함수다
export type EntryAlive = (pid: number, reused?: () => boolean) => boolean

// 등록을 쓴 뒤 이만큼 넘게 지나 시작했을 때만 남으로 본다. ps 의 시각이 초 단위라서다.
// lib/process.ts 의 sameProcess 는 쓰지 않는다. 여유가 60초라 자리를 쥐자마자 죽은 검사의 pid 를 받은 프로세스를 산 검사로 보고,
// 한 번 확인한 pid 를 다시 묻지 않아, 이미 기다리던 검사는 그 pid 가 나중에 다른 프로그램에 다시 쓰인 것을 모른다
const REUSE_SLACK_MS = 2_000

// 산 pid 가운데 등록을 쓴 뒤에 시작한 다른 프로그램이 물려받은 것. since 는 등록 파일을 마지막으로 쓴 시각(epoch ms)이다.
// 자리를 잡는 쪽은 queue.lock 을 쥔 채 부르므로 등록이 몇 개든 ps 를 한 번만 띄운다. 매번 새로 읽는다.
// 시계가 바뀌면 산 검사의 시작 시각도 늦게 나온다. 명령줄까지 대기열 명령이 아닐 때만 남으로 보고, 읽지 못한 pid 는 넣지 않아 등록을 남긴다
function reusedPids(entries: { pid: number; since: number }[]): Set<number> {
  const reused = new Set<number>()
  if (entries.length === 0) return reused
  const pids = entries.map(({ pid }) => pid).join(",")
  const read = run([process.env.PS || "ps", "-ww", "-p", pids, "-o", "pid=,lstart=,command="], { env: PS_ENV, timeoutMs: 5_000 })
  // 그사이 끝난 pid 가 섞이면 나머지를 내고도 1 로 끝난다. 그 밖의 코드는 ps 가 실패한 것이다
  if (read.timedOut || (read.code !== 0 && read.code !== 1)) return reused
  const since = new Map(entries.map((entry) => [entry.pid, entry.since]))
  // 출력 한도를 넘어도 1 이다. 줄바꿈 없이 끊긴 마지막 줄은 명령줄이 잘렸을 수 있어 쓰지 않는다
  for (const line of read.stdout.split("\n").slice(0, -1)) {
    const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S.*)$/.exec(line)
    if (!m) continue
    const wrote = since.get(Number(m[1]))
    const started = startMs(m[2])
    if (wrote === undefined || started === null || started <= wrote + REUSE_SLACK_MS) continue
    if (!/\b(heavy|docker)-slot\.(ts|py)\b|\bslot (heavy|docker)\b/.test(m[3])) reused.add(Number(m[1]))
  }
  return reused
}

// pid 가 아직 도는 heavy-slot 인지. reused 는 다른 프로그램이 그 pid 를 물려받았는지다. 신호 0 에 살아 있다고 답할 때만 부른다.
// 좀비는 신호 0 에 살아 있다고 답한다. pid 1 이 자식을 거두지 않는 컨테이너에서는 계속 남으므로 /proc 의 상태로 가린다. /proc 이 없는 macOS 에서는 보지 않는다
export function entryAlive(pid: number, reused?: () => boolean, proc = join(memoryRoot(), "proc")): boolean {
  if (!alive(pid)) return false
  if (reused?.()) return false
  try {
    // 둘째 칸(명령 이름)에는 괄호와 공백이 들 수 있어 마지막 괄호 뒤의 상태를 읽는다
    return !/\) Z [^)]*$/.test(readFileSync(join(proc, String(pid), "stat"), "utf8"))
  } catch {
    return true
  }
}

// 등록 여러 개의 생존을 한 번에 본다. since 는 등록 파일을 마지막으로 쓴 시각이고, 없으면 물려받았는지 보지 않는다.
// ps 는 물려받았는지 처음 물을 때 산 pid 전부를 모아 한 번만 부른다
export function entryChecker(entries: { pid: number; since?: number }[], isAlive: EntryAlive = entryAlive): (pid: number) => boolean {
  const since = new Map(entries.map((entry) => [entry.pid, entry.since]))
  let reused: Set<number> | undefined
  const isReused = (pid: number) => {
    reused ??= reusedPids(entries.flatMap((entry) => (entry.since !== undefined && alive(entry.pid) ? [{ pid: entry.pid, since: entry.since }] : [])))
    return reused.has(pid)
  }
  return (pid) => isAlive(pid, since.get(pid) === undefined ? undefined : () => isReused(pid))
}
