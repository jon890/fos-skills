// 열린 PR 이 많을 때 새 작업을 기다리게 하는 판단이다. 설정은 pipeline.max_open_prs 이고 0 이면 끈다.
// 외부 조회와 기록 읽기는 lib/launch/launch-queue.ts 가 하고, 여기는 받은 값만 본다.
//
// 세는 것. 셋을 더한 값이 상한 이상이면 새 작업은 대기 목록에서 기다린다.
//     열린 내 PR          draft 도 센다. 내 PR 의 기준은 설정 pipeline.authors 다
//     시작했지만 그 브랜치의 PR 이 아직 없는 작업. 브랜치가 같으면 하나로 센다
//         queue/open-pr-starts.json 에 있고 프로세스가 살아 있는 띄우기
//         띄운 기록이 있고 dispatch 가 살아 있는 worker. PR 을 여는 작업인지는 띄운 기록 launched-workers/<dispatch>.json 의 opens_pr 로 보고,
//         PR 을 열지 않는 작업, 리뷰, 검증은 뺀다. 이 칸이 없는 옛 기록과 후속 지시의 기록은 지시서로 추정한다.
//         PR 이 머지된 뒤 정리를 기다리는 worker 는 dispatch 가 끝날 때까지 센다
//         클라우드에서 시작 중이거나 도는 작업
//     먼저 등록해 차례를 기다리는 새 작업. 다시 시도할 시각이 되지 않았거나, 클라우드에서만 시작하는데 지금 시작할 수 없는 항목은 뺀다.
//         먼저 등록한 작업까지 세야 자리가 하나 났을 때 뒤의 작업이 앞지르지 않는다
// 수는 대기 목록 잠금 안에서 센다. 맥과 클라우드가 거의 동시에 시작해도 마지막 자리는 하나만 받는다. 열린 PR 수를 읽지 못하면 막지 않는다.
//
// 상한을 보지 않는 띄우기
//     있는 브랜치나 PR 을 이어 고치는 띄우기: --resume-remote, --worktree, --task, --retry-of, --continued-from, 기존 터미널에 붙이는 지시, 끊긴 worker 이어 띄우기
//     kind 가 work 가 아닌 지시서
//     --open-pr-ack "<이유>" 를 준 띄우기. 이유는 띄운 기록과 이력의 open_pr_ack 에 남는다
//     원격 실행 환경에 띄우는 작업. 이 저장소의 대기 목록을 거치지 않는다
import { readKeys } from "./config-zone.ts"
import type { Config } from "./config.ts"

export const openPrLimit = (config: Config): number => readKeys(config, "pipeline", ["max_open_prs"]).max_open_prs

export type OpenPrs = { count: number; branches: ReadonlySet<string> }

// 상한을 보는 새 작업. no-pr 은 PR 을 열지 않는 작업이라 기다리기만 하고 시작한 뒤에는 세지 않는다
export type NewWork = "pr" | "no-pr"

export type LimitRow = {
  newWork?: NewWork
  openPrAck?: string
  outcome?: unknown
  claimedAt?: number
  retry?: { at: number }
  held?: unknown
  cloudOnly?: true
  cloudBlocked?: string
}

// 상한을 보는 항목. 코디네이터가 이유를 적어 넘긴 항목은 보지 않는다
export const limited = (row: LimitRow): boolean => row.newWork !== undefined && row.openPrAck === undefined

// 자리가 나면 바로 시작할 수 있는 앞 항목. 다른 이유로 시작하지 못하는 항목까지 세면 뒤의 작업이 까닭 없이 기다린다
export const takesTurn = (row: LimitRow, now: number): boolean =>
  limited(row) && row.newWork === "pr" && !row.outcome && row.claimedAt === undefined && !row.held && !(row.retry && row.retry.at > now) && !(row.cloudOnly && row.cloudBlocked !== undefined)

// 시작했지만 PR 이 없는 작업의 수. 한 작업이 여러 기록에 있어도 브랜치가 같으면 하나다
export const unopenedCount = (open: OpenPrs, started: readonly string[]): number => new Set(started.filter((branch) => !open.branches.has(branch))).size

// 새 작업이 기다려야 하는 이유. 자리가 있으면 null 이다
export function limitReason(limit: number, open: number, unopened: number, ahead: number): string | null {
  if (limit <= 0 || open + unopened + ahead < limit) return null
  if (open >= limit) return `열린 PR ${open}개, 상한 ${limit}개`
  const parts = [`열린 PR ${open}개`]
  if (unopened) parts.push(`시작했지만 PR 이 없는 작업 ${unopened}개`)
  if (open + unopened < limit) parts.push(`먼저 등록한 새 작업 ${ahead}개`)
  return `${parts.join(", ")}, 상한 ${limit}개`
}
