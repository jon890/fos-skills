// 머지 큐의 차례 기록 한 벌이다. 머지 큐(merge_queue.ts)가 쓰고 상주 루프(orch-loop.ts)가 읽는다.
//
// 파일: <orch 루트>/state/queue-turn/<pid>.json. 머지 큐 프로세스 하나에 파일 하나다. 누가 큐를 걸었는지(루프의 자동 머지,
//   코디네이터의 merge-with-finish)와 상관없이 같은 자리에 쓴다. 루프가 코디네이터가 건 큐도 같은 방법으로 읽게 하려는 것이다.
//   값: { pid, prs, pr, phase, since, held, run?, verification? }
//     pid    머지 큐 프로세스
//     prs    아직 끝나지 않은 PR 번호. 큐의 순서이고 차례 PR 이 맨 앞이다. 머지했거나 뺀 PR 은 들지 않는다
//     pr     차례 PR. 큐가 PR 을 보기 전과 마지막 PR 뒤에는 null 이다
//     phase  차례 PR 의 단계 이름(TURN_PHASES)
//     since  그 단계를 시작한 시각(ISO 8601 UTC)
//     held   이번 실행에서 큐에서 뺀 PR 과 이유([{pr, reason}]). 이유는 STOP, CONFLICT, SKIP 줄의 본문이다. 옛 기록에 없으면 빈 목록이다
//     waiting  GitHub API 한도가 풀리기를 기다리는 동안에만 있다. 이대로 큐가 끝나면 조용히 빠지는 PR 과 이유([{pr, reason}])다.
//              끝난 큐의 기록을 읽을 때 held 에 합친다(finishedTurns). 도는 큐는 다시 판정하므로 held 로 알리지 않는다
//     run    실행 당시 정리 인자(--sweep-arg --run)의 Run. 옛 기록과 Run 없이 띄운 큐에는 필드가 없다.
//            읽는 쪽은 필드가 없으면 그 큐가 어느 Run 의 것인지 확인하지 못한 것으로 본다. 빈 문자열이나 설정 값으로 채우지 않는다
//     verification  이 큐가 독립 검증 보류를 지키면 1 이다. 이 칸이 없는 옛 큐는 검증 기록을 보지 않고 머지한다
//   쓰기는 옆 파일에 쓰고 rename 한다. 읽는 쪽이 반쯤 쓴 파일을 읽지 않게 하려는 것이다.
//   큐는 끝나도 지우지 않는다. 끝난 뒤 들어온 틱이 held 를 루프 로그에 옮긴 뒤 지운다(loop/steps/queue-turns.ts 머리 주석의 「큐 기록」).
//   읽는 쪽은 pid 가 지금 머지 큐 프로세스인지로 도는 큐와 끝난 큐를 구분한다(readTurns 의 isQueue, finishedTurns).
//
// 멈춘 큐 판정(stuckTurn): 상주 루프(loop/steps/queue-turns.ts 머리 주석의 「멈춘 큐」)와 doctor 가 같은 판정을 쓴다.
//   차례 PR 이 있고 단계가 「끝」 이 아닌 기록이 아래 하나면 멈춘 것으로 본다. 머지 동작은 바꾸지 않고 알리기만 한다.
//     1. 한 단계에 STUCK_PHASE_MIN 분 넘게 머물렀다. 체크 대기의 기본 한도(--check-timeout 60분)보다 길게 잡아 정상 대기를 알리지 않는다
//     2. 단계가 MERGED_PHASES(합친 사본 검사, 머지 전 명령, 머지)이고 STUCK_MERGED_MIN 분 넘게 그대로인데 차례 PR 이 이미 MERGED 다.
//        머지한 큐는 곧 다음 PR 의 「차례 시작」 이나 「머지 뒤 정리」 로 넘어가므로 이 상태가 이어지면 머지 뒤 단계에서 걸린 것이다(2026-11-30 #961, 21시간)
//   MERGED 조회(isMerged)는 2 의 조건에 들 때만 부른다. 틱마다 도는 큐 수만큼 gh 를 부르지 않게 하려는 것이다.
//   알림 본문(stuckText)은 pid, 차례 PR, 단계, 경과 분, 멈추는 명령(`orch queue stop`)과 큐 프로세스와 그 자손의 ps 줄(queueTree)이다.
//   어느 자식이 걸렸는지 다음에 원인을 남기려는 것이다.
//
// 쓰기 실패는 큐를 멈추지 않는다. 기록은 루프의 로그와 최신화 판정을 돕는 것이라, 쓰지 못해도 머지 결과는 같다.
// 부르는 쪽(merge_queue.ts)이 첫 실패만 stderr 에 한 줄 남긴다.

import { readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { makeParent, pathOf } from "../paths.ts"
import { run } from "../proc.ts"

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
  limit: "GitHub 한도 대기",
  end: "끝",
} as const

export type Held = { pr: number; reason: string }
export type QueueTurn = { pid: number; prs: number[]; pr: number | null; phase: string; since: string; held: Held[]; waiting?: Held[]; run?: string; verification?: 1 }

export function turnDir(repo: string): string {
  return join(pathOf("state", repo), "queue-turn")
}

export function turnFile(repo: string, pid: number): string {
  return join(turnDir(repo), `${pid}.json`)
}

// 폴더를 만들고 git 이 무시하게 한 뒤 쓴다. 쓴 파일 경로를 낸다. 같은 큐가 다시 쓸 때는 writeTurnAt 으로 git 호출 없이 쓴다
export function writeTurn(repo: string, turn: QueueTurn): string {
  const file = turnFile(repo, turn.pid)
  makeParent(file, repo)
  writeTurnAt(file, turn)
  return file
}

export function writeTurnAt(file: string, turn: QueueTurn): void {
  writeFileAtomic(file, `${JSON.stringify(turn)}\n`)
}

export function clearTurn(repo: string, pid: number): void {
  rmSync(turnFile(repo, pid), { force: true })
}

const heldRows = (raw: unknown): Held[] =>
  Array.isArray(raw) ? raw.filter((h): h is Held => typeof h === "object" && h !== null && Number.isInteger((h as Held).pr) && typeof (h as Held).reason === "string") : []

export function parseTurn(text: string): QueueTurn | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const row = raw as Record<string, unknown>
  if (!Number.isInteger(row.pid) || !Array.isArray(row.prs) || !row.prs.every((n) => Number.isInteger(n))) return null
  if (!(row.pr === null || Number.isInteger(row.pr)) || typeof row.phase !== "string" || typeof row.since !== "string") return null
  const turn: QueueTurn = { pid: row.pid as number, prs: row.prs as number[], pr: row.pr as number | null, phase: row.phase, since: row.since, held: heldRows(row.held) }
  const waiting = heldRows(row.waiting)
  if (waiting.length > 0) turn.waiting = waiting
  if (typeof row.run === "string" && row.run) turn.run = row.run
  if (row.verification === 1) turn.verification = 1
  return turn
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
export function finishedTurns(repo: string, isQueue: (pid: number) => boolean): { file: string; turn: QueueTurn | null }[] {
  let names: string[]
  try {
    names = readdirSync(turnDir(repo))
  } catch {
    return []
  }
  const found: { file: string; turn: QueueTurn | null }[] = []
  for (const name of names.filter((n) => /^\d+\.json$/.test(n)).sort()) {
    if (isQueue(Number(name.slice(0, -".json".length)))) continue
    const file = join(turnDir(repo), name)
    let text = ""
    try {
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const turn = parseTurn(text)
    found.push({ file, turn: turn && `${turn.pid}.json` === name ? withWaiting(turn) : null })
  }
  return found
}

function allTurns(repo: string): QueueTurn[] {
  let names: string[]
  try {
    names = readdirSync(turnDir(repo))
  } catch {
    return []
  }
  const turns: QueueTurn[] = []
  for (const name of names.filter((n) => /^\d+\.json$/.test(n)).sort()) {
    let text: string
    try {
      text = readFileSync(join(turnDir(repo), name), "utf8")
    } catch {
      continue
    }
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
  if (turn.pr === null || turn.phase === TURN_PHASES.end) return null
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
