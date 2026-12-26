// 머지 큐의 차례 기록 한 벌이다. 머지 큐(merge_queue.ts)가 쓰고 상주 루프(orch-loop.ts)가 읽는다.
//
// 파일: <orch 루트>/state/queue-turn/<pid>.json. 머지 큐 프로세스 하나에 파일 하나다. 누가 큐를 걸었는지(루프의 자동 머지,
//   코디네이터의 merge-with-finish)와 상관없이 같은 자리에 쓴다. 루프가 코디네이터가 건 큐도 같은 방법으로 읽게 하려는 것이다.
//   형식은 queue-turn.schema.ts 가 정의한다.
//   쓰기는 옆 파일에 쓰고 rename 한다. 읽는 쪽이 반쯤 쓴 파일을 읽지 않게 하려는 것이다.
//   큐는 끝나도 지우지 않는다. 끝난 뒤 들어온 틱이 held 를 루프 로그에 옮긴 뒤 지운다(loop/steps/queue-turns.ts 머리 주석의 「큐 기록」).
//   읽는 쪽은 pid 가 지금 머지 큐 프로세스인지로 도는 큐와 끝난 큐를 구분한다(readTurns 의 isQueue, finishedTurns).
//
// 멈춘 큐 판정(stuckTurn): 상주 루프(loop/steps/queue-turns.ts 머리 주석의 「멈춘 큐」)와 doctor 가 같은 판정을 쓴다.
//   차례 PR 이 있고 단계가 「끝」 이나 「묶음 처리」 가 아닌 기록이 아래 하나면 멈춘 것으로 본다. 머지 동작은 바꾸지 않고 알리기만 한다.
//     1. 한 단계에 STUCK_PHASE_MIN 분 넘게 머물렀다. 체크 대기의 기본 한도(--check-timeout 60분)보다 길게 잡아 정상 대기를 알리지 않는다
//     2. 단계가 MERGED_PHASES(합친 사본 검사, 머지 전 명령, 머지)이고 STUCK_MERGED_MIN 분 넘게 그대로인데 차례 PR 이 이미 MERGED 다.
//        머지한 큐는 곧 다음 PR 의 「차례 시작」 이나 「머지 뒤 정리」 로 넘어가므로 이 상태가 이어지면 머지 뒤 단계에서 걸린 것이다(2026-11-30 #961, 21시간)
//   「묶음 처리」(steps/batch.ts)는 묶음을 다시 만들 때마다 전체 CI 를 새로 기다려 한 단계가 90분을 정상으로 넘고, 함께 머지된 PR 이 있어도 뒤처리가 이어진다.
//   MERGED 조회(isMerged)는 2 의 조건에 들 때만 부른다. 틱마다 도는 큐 수만큼 gh 를 부르지 않게 하려는 것이다.
//   알림 본문(stuckText)은 pid, 차례 PR, 단계, 경과 분, 멈추는 명령(`orch queue stop`)과 큐 프로세스와 그 자손의 ps 줄(queueTree)이다.
//   어느 자식이 걸렸는지 다음에 원인을 남기려는 것이다.
//
// 쓰기 실패는 큐를 멈추지 않는다. 기록은 루프의 로그와 최신화 판정을 돕는 것이라, 쓰지 못해도 머지 결과는 같다.
// 부르는 쪽(merge_queue.ts)이 첫 실패만 stderr 에 한 줄 남긴다.

import { rmSync } from "node:fs"
import { namesIn, saveText, textOf } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { run } from "../proc.ts"
import { parseQueueTurn, type QueueTurn } from "./queue-turn.schema.ts"

// 단계 이름. 루프 로그의 AUTO-MERGE-HELD 줄에 그대로 나온다
export const TURN_PHASES = {
  start: "차례 시작",
  checks: "체크 대기",
  updated: "update-branch 뒤 체크 대기",
  verify: "합친 사본 검사",
  before: "머지 전 명령",
  merge: "머지",
  after: "머지 뒤 정리",
  overtake: "앞지르기 확인",
  batch: "묶음 처리",
  limit: "GitHub 한도 대기",
  end: "끝",
} as const

export function turnDir(repo: string): StateFile {
  return stateFile(repo, "queue-turn")
}

export function turnFile(repo: string, pid: number): StateFile {
  return stateFile(repo, "queue-turn", `${pid}.json`)
}

// 쓴 파일의 손잡이를 낸다. 같은 큐가 다시 쓸 때는 writeTurnAt 으로 저장소를 다시 찾지 않고 쓴다
export function writeTurn(repo: string, turn: QueueTurn): StateFile {
  const file = turnFile(repo, turn.pid)
  writeTurnAt(file, turn)
  return file
}

export function writeTurnAt(file: StateFile, turn: QueueTurn): void {
  saveText(file, `${JSON.stringify(turn)}\n`)
}

export function clearTurn(repo: string, pid: number): void {
  turnFile(repo, pid).read((file) => rmSync(file, { force: true }))
}

// 차례 기록 파일의 글. JSON 이 아니거나 형식이 틀리면 null 이다
export function parseTurn(text: string): QueueTurn | null {
  try {
    return parseQueueTurn(JSON.parse(text))
  } catch {
    return null
  }
}

// 살아 있는 머지 큐의 차례 기록. isQueue 는 그 pid 가 지금 머지 큐 프로세스인지 판정한다(루프는 ps 의 명령줄로 본다).
// 폴더가 없거나 읽지 못하는 파일, 형식이 틀린 파일, 머지 큐가 아닌 pid 의 파일은 넘어간다. 지우지 않는다
export function readTurns(repo: string, isQueue: (pid: number) => boolean): QueueTurn[] {
  return allTurns(repo).filter((turn) => isQueue(turn.pid))
}

// 한도를 기다리다 끝난 큐가 판정하지 못한 PR 도 뺀 PR 로 읽는다. 이미 이유가 있는 PR 은 그 이유를 둔다
function withWaiting(turn: QueueTurn): QueueTurn {
  const cut = (turn.waiting ?? []).filter(({ pr }) => !turn.held.some((held) => held.pr === pr))
  return { ...turn, held: [...turn.held, ...cut] }
}

// 끝난 머지 큐의 차례 기록(pid 가 머지 큐가 아니다). 형식이 틀린 파일은 file 만 있고 turn 이 null 이다. 지우는 것은 부르는 쪽이다
export function finishedTurns(repo: string, isQueue: (pid: number) => boolean): { file: StateFile; turn: QueueTurn | null }[] {
  const found: { file: StateFile; turn: QueueTurn | null }[] = []
  for (const name of namesIn(turnDir(repo))
    .filter((n) => /^\d+\.json$/.test(n))
    .sort()) {
    if (isQueue(Number(name.slice(0, -".json".length)))) continue
    const file = stateFile(repo, "queue-turn", name)
    const text = textOf(file)
    if (text === null) continue
    const turn = parseTurn(text)
    found.push({ file, turn: turn && `${turn.pid}.json` === name ? withWaiting(turn) : null })
  }
  return found
}

function allTurns(repo: string): QueueTurn[] {
  const turns: QueueTurn[] = []
  for (const name of namesIn(turnDir(repo))
    .filter((n) => /^\d+\.json$/.test(n))
    .sort()) {
    const text = textOf(stateFile(repo, "queue-turn", name))
    if (text === null) continue
    const turn = parseTurn(text)
    if (turn && `${turn.pid}.json` === name) turns.push(turn)
  }
  return turns
}

// 루프 로그의 한 줄 본문: `pid <pid> #<차례> <단계> <분>분 남은 #a #b`. 차례가 없으면 `차례 없음` 이다
export function turnLine(turn: QueueTurn, nowMs: number): string {
  const since = Date.parse(turn.since)
  const minutes = Number.isFinite(since) ? `${Math.max(0, Math.floor((nowMs - since) / 60_000))}분` : "?분"
  const head = turn.pr === null ? "차례 없음" : `#${turn.pr}`
  const left = turn.prs.length > 0 ? turn.prs.map((n) => `#${n}`).join(" ") : "없음"
  return `pid ${turn.pid} ${head} ${turn.phase} ${minutes} 남은 ${left}`
}

// 머리 주석의 「멈춘 큐 판정」 기준(분)
export const STUCK_PHASE_MIN = 90
export const STUCK_MERGED_MIN = 10
const MERGED_PHASES: readonly string[] = [TURN_PHASES.verify, TURN_PHASES.before, TURN_PHASES.merge]

export type StuckTurn = { turn: QueueTurn & { pr: number }; minutes: number; merged: boolean }

// 머리 주석의 「멈춘 큐 판정」. isMerged 는 차례 PR 이 MERGED 인지다. 읽지 못하면 false 를 낸다
export function stuckTurn(turn: QueueTurn, nowMs: number, isMerged: (pr: number) => boolean): StuckTurn | null {
  if (turn.pr === null || turn.phase === TURN_PHASES.end || turn.phase === TURN_PHASES.batch) return null
  const since = Date.parse(turn.since)
  if (!Number.isFinite(since)) return null
  const minutes = Math.max(0, Math.floor((nowMs - since) / 60_000))
  const current = turn as QueueTurn & { pr: number }
  if (minutes >= STUCK_MERGED_MIN && MERGED_PHASES.includes(turn.phase) && isMerged(turn.pr)) return { turn: current, minutes, merged: true }
  return minutes >= STUCK_PHASE_MIN ? { turn: current, minutes, merged: false } : null
}

// 알림과 doctor 가 같은 기록을 한 번만 다루는 열쇠. 단계가 바뀌면 since 가 바뀌어 새 열쇠다
export function stuckKey(stuck: StuckTurn): string {
  return `${stuck.turn.pid}:${stuck.turn.pr}:${stuck.turn.since}`
}

// 판정 줄의 본문: `pid <pid> #<PR> <단계> <분>분째 그대로다[(PR 은 이미 MERGED)]`
export function stuckLine(stuck: StuckTurn): string {
  const { turn } = stuck
  return `pid ${turn.pid} #${turn.pr} ${turn.phase} ${stuck.minutes}분째 그대로다${stuck.merged ? "(PR 은 이미 MERGED)" : ""}`
}

// 큐 프로세스와 그 자손의 `pid ppid 경과 명령줄` 줄. ps 를 읽지 못하면 빈 목록이다.
// 프로세스 그룹(-g)이 아니라 부모 관계로 찾는다. 머지 큐가 detached 로 띄운 이벤트 핸들러는 다른 그룹이라 -g 로는 빠진다
export function queueTree(pid: number): string[] {
  const done = run([process.env.PS || "ps", "-Ao", "pid=,ppid=,etime=,command="], { env: { LC_ALL: "C" } })
  if (done.code !== 0) return []
  const rows = done.stdout.split("\n").flatMap((line) => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    return found ? [{ pid: Number(found[1]), ppid: Number(found[2]), line: `${found[1]} ${found[2]} ${found[3]} ${found[4].slice(0, 200)}` }] : []
  })
  const picked = new Set([pid])
  for (let grew = true; grew;) {
    grew = false
    for (const row of rows)
      if (!picked.has(row.pid) && picked.has(row.ppid)) {
        picked.add(row.pid)
        grew = true
      }
  }
  return rows.filter((row) => picked.has(row.pid)).map((row) => row.line)
}

// Run 알림 본문. 첫 줄이 판정, 다음 줄이 멈추는 명령, 그 뒤가 프로세스 줄이다
export function stuckText(stuck: StuckTurn, stopCommand: string, tree: string[]): string {
  return [stuckLine(stuck), `멈추기: ${stopCommand}`, ...(tree.length > 0 ? ["프로세스(pid ppid 경과 명령줄):", ...tree.map((row) => `  ${row}`)] : [])].join("\n")
}
