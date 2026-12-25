// store/merge/bot-prs.json 의 형식. 읽고 쓰는 곳은 loop/steps/bot-prs.ts 다. 상태 옮기기(lib/state-move.ts)는 log 의 경로만 고친다.
import { isObject } from "../../core/json.ts"
import type { ForeignCommits } from "../../core/merge-readiness.ts"

export const STORED = {
  path: "store/merge/bot-prs.json",
  summary: "상주 루프가 머지 큐에 넣은 봇 PR 과 그 큐의 결과를 적어 같은 HEAD 를 다시 넣거나 두 번 알리지 않게 한다.",
  cleanup: "머지됐거나 닫혔거나 HEAD 가 바뀐 PR 의 항목은 틱이 지운다. 큐가 `QUEUE-DUP` 나 `QUEUE-CLAIM-FAIL` 로 걸지 못하고 끝났으면 항목을 지워 다음 틱에 다시 본다.",
}

export type BotPrEntry = {
  // 띄운 merge-with-finish 프로세스
  pid: number
  // 그 프로세스의 출력을 쓰는 로그의 절대경로(bot-prs-log.schema.ts)
  log: string
  // 띄운 시각(ISO 8601 UTC)
  at: string
  // 큐가 도는 동안과 보류를 아직 알리지 못한 동안 null, 머지했으면 `merged`, 머지되지 않았으면 알린 보류 이유다
  end: string | null
  // 큐에 넣었다고 알렸다. false 면 다음 틱이 `BOT-PR-QUEUED` 를 다시 보낸다
  announced: boolean
}

export type BotPrUnread = {
  // 보류했다고 알린 시각(ISO 8601 UTC). 아직 알리지 못했으면 null 이다
  at: string | null
  // 이 HEAD 의 커밋이 모두 그 봇의 것은 아니라는 이유. 있으면 커밋 목록을 다시 읽지 않는다. 목록을 읽지 못했으면 null 이고 다음 틱에 다시 읽는다
  mixed: string | null
  // 건너뛴 리뷰로 통과할 봇 PR 의 이 HEAD 에 섞인, 그 봇의 것이 아닌 커밋. 있으면 커밋 목록을 다시 읽지 않는다. 옛 기록에는 없다
  foreign?: ForeignCommits
}

export type BotPrState = {
  // 열쇠는 `<PR>@<HEAD>` 다. 봇이 새 HEAD 를 push 하면 새 열쇠로 다시 본다
  entries: Record<string, BotPrEntry>
  // 넣지 않은 PR. 머지 큐가 읽지 않은 커밋으로 보류했거나, 건너뛴 리뷰로 통과할 PR 에 봇이 아닌 커밋이 섞인 것이다. 열쇠는 entries 와 같다
  unread: Record<string, BotPrUnread>
}

function isEntry(value: unknown): value is BotPrEntry {
  return (
    isObject(value) &&
    Number.isInteger(value.pid) &&
    typeof value.log === "string" &&
    typeof value.at === "string" &&
    (value.end === null || typeof value.end === "string") &&
    typeof value.announced === "boolean"
  )
}

function isUnread(value: unknown): value is BotPrUnread {
  const text = (one: unknown) => one === null || typeof one === "string"
  return isObject(value) && text(value.at) && text(value.mixed) && (value.foreign === undefined || isForeign(value.foreign))
}

function isForeign(value: unknown): value is ForeignCommits {
  return isObject(value) && typeof value.reason === "string" && typeof value.unsure === "boolean" && Array.isArray(value.heads) && value.heads.every((head) => typeof head === "string")
}

// 객체가 아니면 빈 기록이고, 형식이 틀린 항목은 뺀다
export function parseBotPrs(value: unknown): BotPrState {
  const entries: Record<string, BotPrEntry> = {}
  if (isObject(value) && isObject(value.entries)) for (const [key, entry] of Object.entries(value.entries)) if (isEntry(entry)) entries[key] = entry
  const unread: Record<string, BotPrUnread> = {}
  if (isObject(value) && isObject(value.unread)) for (const [key, entry] of Object.entries(value.unread)) if (isUnread(entry)) unread[key] = entry
  return { entries, unread }
}
