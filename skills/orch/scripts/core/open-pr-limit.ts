// 열린 PR 이 많을 때 새 작업을 기다리게 하는 판단이다. 설정은 pipeline.max_open_prs 이고 0 이면 끈다.
// 외부 조회와 기록 읽기는 lib/launch/launch-queue.ts 가 하고, 여기는 받은 값만 본다.
//
// 세는 것  열린 내 PR, 시작했지만 그 브랜치의 PR 이 아직 없는 작업, 먼저 등록해 차례를 기다리는 새 작업
//          먼저 등록한 작업까지 세야 자리가 하나 났을 때 뒤의 작업이 앞지르지 않는다.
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
  cloudOnly?: true
  cloudBlocked?: string
}

// 상한을 보는 항목. 코디네이터가 이유를 적어 넘긴 항목은 보지 않는다
export const limited = (row: LimitRow): boolean => row.newWork !== undefined && row.openPrAck === undefined

// 자리가 나면 바로 시작할 수 있는 앞 항목. 다른 이유로 시작하지 못하는 항목까지 세면 뒤의 작업이 까닭 없이 기다린다
export const takesTurn = (row: LimitRow, now: number): boolean =>
  limited(row) && row.newWork === "pr" && !row.outcome && row.claimedAt === undefined && !(row.retry && row.retry.at > now) && !(row.cloudOnly && row.cloudBlocked !== undefined)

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
