// 단계 파일과 lifecycle.ts 가 함께 쓰는 로그, 타입, worker 찾기다.
//
// 알림의 Run: Run 에 묶인 일(질문, 그 Run 의 정리, 그 Run 의 tick 핸들러)의 알림은 그 Run 메일함으로 쓴다.
//     PR 에 붙는 알림(CI-FAILED, CONFLICT-ORPHAN)은 그 PR 워크트리의 worker 를 띄운 Run(아래 「worker 찾기」)에, 주인을 모르면 주 Run 에 쓴다.
//     AUTO-MERGE, AUTO-MERGE-END 는 루프가 건 큐의 Run(state/auto-merge.json 의 queue.run)에, AUTO-MERGE-NO-REVIEW, MIGRATION-CLASH, MIGRATION-BLOCKED 는
//     그 PR 지시서의 Run 에 쓴다(auto-merge.ts 머리 주석의 「자동 머지」).
//     공유 일(열린 PR 조회, 보드, CI 규칙, 자동 머지, 충돌 처리, 최신화)의 WATCH-ERROR, 보드 결정의 DECISION-PENDING, 부모의 WATCH-ERROR tick 은 주 Run 에 쓴다.
//     Run 없는 한 칸이면 loop.log 에만 남긴다.
//
// worker 찾기: 맡은 Run 마다 worker-list --run 을 읽어(한 틱에 Run 마다 한 번) 그 워크트리의 worker 를 찾는다. 살아 있는 dispatch 가
//     있는 Run 을 먼저 고르고, 없으면 처음 찾은 Run 이다. 살아 있는 dispatch 를 못 찾았고 읽지 못한 Run 이 있으면 읽지 못한 것으로 본다.
//     ci-passed 와 ci-failed 핸들러의 run 도 그 Run 이다(모르면 주 Run).
//
// 로그: 모든 줄을 state/loop.log 에 붙이고 stdout 에도 쓴다. 붙이기 전에 1MB 를 넘으면 loop.log.1 로 돌린다.
//     --start 의 자식은 stdio 를 버린다. 파일 서술자를 자식에 넘기지 않는 것은 돌린 뒤에도 자식이 loop.log.1 에 쓰게 되기 때문이다.
//     자동 조회가 다른 서비스의 GitHub 몫을 남기려고 쉰다는 줄(GH-RESERVED)은 글이 같으면 한 번만 남긴다.
//     틱 자식은 stdout 에만 쓴다. 부모가 그 줄을 loop.log 로 옮기므로 두 번 쓰이지 않는다.
//     잡지 않은 예외와 거부된 promise 는 스택을 로그에 남기고 1 로 끝난다.

import { appendFileSync, renameSync, statSync } from "node:fs"
import { asStateFile, type StateFile } from "../../lib/fs.ts"
import { GH_RESERVED } from "../../lib/github/gh-rate-limit.ts"
import { emit } from "../../lib/output.ts"
import type { RunResult } from "../../lib/proc.ts"
import { LIVE_DISPATCH, workerFor, workerRows } from "../../lib/worker/workers.ts"

const LOG_LIMIT = 1_048_576

// finish-pr 이 정리 명령에 주는 시간 제한과 같다
export const SWEEP_TIMEOUT_MS = 600_000

// 틱 자식은 stdout 에만 쓴다(머리 주석의 「로그」)
let logFile: StateFile | null = null

// 로그를 쓰는 부모가 이미 남긴 GH-RESERVED 줄. 쉬는 동안 틱마다 같은 줄이 오므로 한 번만 남긴다. 쉬는 시각이 바뀌면 줄도 달라져 다시 남긴다
const reservedTold = new Set<string>()
const RESERVED_TOLD_MAX = 500

export function log(line: string): void {
  if (logFile && line.includes(`${GH_RESERVED} `)) {
    if (reservedTold.has(line)) return
    if (reservedTold.size >= RESERVED_TOLD_MAX) reservedTold.clear()
    reservedTold.add(line)
  }
  if (logFile) {
    try {
      logFile.write((path) => {
        try {
          if (statSync(path).size > LOG_LIMIT) renameSync(path, `${path}.1`)
        } catch {
          // 아직 없다
        }
        appendFileSync(path, `${line}\n`)
      })
    } catch (e) {
      process.stderr.write(`orch-loop: ${logFile} 에 쓰지 못했다: ${(e as Error).message}\n`)
    }
  }
  // 짧은 출력(진입점의 orch loop …)이면 LOOP-* 같은 판정 줄만 낸다. 로그 파일은 늘 전부다
  emit(line)
}

export function oneLine(value: unknown): string {
  return String((value as Error)?.message ?? value).replace(/\r?\n|\r/g, " ")
}

export function iso(): string {
  return new Date().toISOString()
}

export function lines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line !== "")
}

// 내 열린 PR 의 행. CI 감시가 쓰는 필드를 함께 읽는다
export type OwnPr = {
  number: number
  title: string | null
  body: string
  branch: string
  head: string
  author: string
  draft: boolean
  base: string
  url: string
  host: string
  slug: string
  rollup: unknown
  // PR 을 만든 시각. 읽지 못했으면 빈 문자열이다. 클라우드 작업의 PR 을 브랜치로 찾을 때만 쓴다
  createdAt?: string
  // 마지막으로 갱신된 시각(커밋, 댓글, 리뷰, Draft 전환). 읽지 못했으면 빈 문자열이다. 멈춘 PR 알림(stuck-prs.ts)이 쓴다
  updatedAt?: string
}

// 내 PR 이 아닌 열린 PR. 봇 PR 단계(bot-prs.ts)와 외부 PR 감시(external-prs.ts)만 쓴다. createdAt, updatedAt 을 읽지 못했으면 빈 문자열이다
export type OtherPr = { number: number; author: string; branch: string; base: string; head: string; draft: boolean; createdAt: string; updatedAt: string; url: string }

// full 은 조회 한도까지 찬 목록이다. 없는 PR 을 닫혔다고 보지 않는다. at 은 목록을 읽은 시각(ms)이다.
// cause 는 error 가 밝히지 않은 gh 의 실패 글이다. 시각처럼 틱마다 바뀌는 값이 들 수 있어 error 와 나눈다
export type Prs = { ok: true; mine: OwnPr[]; others?: OtherPr[]; full?: boolean; at?: number } | { ok: false; error: string; cause?: string }

// 이번 틱이 맡는 Run. 앞이 주 Run 이다. 등록된 Run 이 없으면 --run(또는 finish.run) 하나이거나, 그것도 없으면 Run 없는 한 칸이다
export type TickRun = { run: string | null; specsDir: string | null }

// 틱 안에서 한 번만 읽는 워크트리 목록과 Run 마다의 worker 행. runs 는 이번 틱이 맡는 Run 이다
export type Lookup = { runs: TickRun[]; paths?: Map<string, string>; rows: Map<string, ReturnType<typeof workerRows>> }

type Owner = { run: string | null; row: Record<string, unknown> }

// 그 워크트리의 worker 와 그 worker 를 띄운 Run. 맡은 Run 을 차례로 보고, 살아 있는 dispatch 가 있는 Run 을 먼저 고른다.
// worker 가 없으면 found 가 null 이다. 살아 있는 dispatch 를 찾지 못했고 읽지 못한 Run 이 있으면 ok 가 false 다
export function ownerOf(path: string, lookup: Lookup): { ok: true; found: Owner | null } | { ok: false; error: string } {
  let error: string | null = null
  let ended: Owner | null = null
  for (const { run } of lookup.runs) {
    const rows = rowsOf(run ?? "", lookup)
    if (!rows.ok) {
      error ??= rows.error
      continue
    }
    const row = workerFor(rows.rows, path)
    if (!row) continue
    if (LIVE_DISPATCH.has(String(row.dispatchStatus))) return { ok: true, found: { run, row } }
    ended ??= { run, row }
  }
  // 읽지 못한 Run 에 살아 있는 worker 가 있을 수 있다. 끝난 worker 를 고르지 않고 읽지 못한 것으로 본다
  if (error !== null) return { ok: false, error }
  return { ok: true, found: ended }
}

export function primaryRun(lookup: Lookup): string | null {
  return lookup.runs[0]?.run ?? null
}

// 미답변 질문을 보낸 worker 의 dispatch 와 터미널. null 은 그 Run 의 질문을 읽지 못한 것이다
export type Waiting = { dispatches: Set<string>; terminals: Set<string> } | null

export function rowsOf(run: string, lookup: Lookup): ReturnType<typeof workerRows> {
  let rows = lookup.rows.get(run)
  if (!rows) {
    rows = workerRows(run, undefined, { shapeStatus: true, remember: "all" })
    lookup.rows.set(run, rows)
  }
  return rows
}

export function relay(done: RunResult): void {
  for (const line of [...lines(done.stdout), ...lines(done.stderr)]) log(line)
}

// --foreground 의 부모만 로그 파일을 정한다(lifecycle.ts 의 foreground)
// 앞 값을 돌려준다. 같은 프로세스에서 틱을 돌리는 테스트 진입점이 잠시 비웠다가 되돌린다
export function setLogFile(file: string | StateFile | null): StateFile | null {
  const previous = logFile
  logFile = file === null ? null : asStateFile(file)
  return previous
}
