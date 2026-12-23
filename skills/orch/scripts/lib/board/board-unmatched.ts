// 못 맞춘 머지 기록. 모든 읽기·갱신은 파일 옆 잠금으로 보호한다.
// 기록 실패는 머지 마무리를 실패로 바꾸지 않는다. 성공한 전송만 notified 에 남긴다.
// 기록을 지우는 때(pruneUnmatched): 항목이 없어졌거나, 끝나지 않은 단계가 없거나, 이 PR 의 꼬리표가 붙은 단계가 끝났을 때다.
//   다른 PR 의 꼬리표가 붙은 단계가 끝나도 이 PR 의 기록은 남는다.
// 항목에서 제외한 PR(orch board ignore, 연결 기록의 ignored)은 기록하지 않는다. 남은 기록은 ignore 가 바로 지우고(clearUnmatched), 놓친 것은 pruneUnmatched 가 지운다.
//   제외 여부는 이 기록의 잠금 안에서 읽는다. ignore 는 연결 기록을 먼저 바꾸고 지우므로, 동시에 돌아도 제외한 PR 의 기록이 남지 않는다.
//   연결 기록을 읽지 못하면 제외한 PR 이 없는 것으로 보고 기록을 남긴다.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { LockTimeout, withFileLock } from "../../../../../modules/file-lock.ts"
import { unmatchedMerge, unmatchedResolved as resolved } from "../../core/board.ts"
import { parseEventTag } from "../../../../../extensions/work-board/hooks/event-tags.js"
import type { BoardStep } from "../../core/board.ts"
import { makeParent, pathOf } from "../paths.ts"
import { peekFollowState, type FollowState } from "./board-follow-state.ts"
import { notifyRun } from "../coordinator/run-notice.ts"
import { unmatchedNext } from "../help/board.ts"
import { withNext } from "../help/next.ts"

export type Entry = { at: string; notified: string | null }
type Store = { items: Record<string, Record<string, Entry>> }
export const eventReferences = (steps: BoardStep[]) =>
  steps.flatMap((step) => {
    const tag = parseEventTag(step.text)
    return tag ? [{ ...tag, done: step.done }] : []
  })
export function unmatchedResolved(steps: BoardStep[], pr: string): boolean {
  return resolved(steps, pr, eventReferences(steps))
}
export const unmatchedLine = (id: string, pr: string): string => withNext(`BOARD-UNMATCHED ${id} PR #${pr}`, unmatchedNext(id, pr))
const fileOf = (repo: string) => join(pathOf("state", repo), "board-unmatched.json")

function access<T>(repo: string, write: boolean, work: (data: Store) => T): T | undefined {
  try {
    const file = fileOf(repo)
    if (!write && !existsSync(file)) return undefined
    makeParent(file, repo)
    return withFileLock(file, () => {
      const data: Store = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { items: {} }
      if (!data.items || typeof data.items !== "object" || Array.isArray(data.items)) throw new Error("items 가 객체가 아니다")
      const result = work(data)
      if (write) {
        writeFileAtomic(file, JSON.stringify(data))
      }
      return result
    })
  } catch (e) {
    console.error(`board-unmatched: 기록을 읽거나 쓰지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
    return undefined
  }
}

export function unmatchedRecords(repo: string): Store["items"] {
  return access(repo, false, (data) => data.items) ?? {}
}

function followLinks(repo: string): FollowState["prs"] {
  try {
    return peekFollowState(repo).prs
  } catch (e) {
    console.error(`board-unmatched: 연결 기록을 읽지 못해 제외한 PR 을 확인하지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
    return {}
  }
}
const isIgnored = (links: FollowState["prs"], id: string, pr: string): boolean => links[id]?.[pr]?.state === "ignored"

// 보드 쓰기가 성공한 뒤에만 호출한다. 기존 notified 는 덮지 않는다.
export function recordUnmatched(repo: string, item: Record<string, unknown>, steps: BoardStep[], pr: string): string | null {
  if (!unmatchedMerge(item, steps, pr, eventReferences(steps))) return null
  const saved = access(repo, true, (data) => {
    const id = String(item.id)
    if (isIgnored(followLinks(repo), id, pr)) return false
    if (!Object.hasOwn(data.items, id)) Object.defineProperty(data.items, id, { value: Object.create(null), enumerable: true, configurable: true })
    const records = data.items[id]
    records[pr] ??= { at: new Date().toISOString(), notified: null }
    return true
  })
  return saved ? unmatchedLine(String(item.id), pr) : null
}

// 연결 기록을 ignored 로 바꾼 뒤에 부른다. 그 항목의 다른 PR 기록은 남긴다
export function clearUnmatched(repo: string, id: string, pr: string): void {
  if (!existsSync(fileOf(repo))) return
  access(repo, true, (data) => {
    const records = data.items[id]
    if (!records) return
    delete records[pr]
    if (Object.keys(records).length === 0) delete data.items[id]
  })
}

// 목록은 잠금 밖에서 얻는다. 조회 실패한 항목(undefined)은 기록을 보존하고 없는 항목(null)은 지운다.
export function pruneUnmatched(repo: string, rows: Map<string, BoardStep[] | null | undefined>): void {
  if (!existsSync(fileOf(repo))) return
  access(repo, true, (data) => {
    const links = followLinks(repo)
    for (const [id, records] of Object.entries(data.items)) {
      if (!rows.has(id)) continue
      const steps = rows.get(id)
      if (steps === undefined) continue
      for (const pr of Object.keys(records)) if (steps === null || isIgnored(links, id, pr) || unmatchedResolved(steps, pr)) delete records[pr]
      if (Object.keys(records).length === 0) delete data.items[id]
    }
  })
}

// 외부 전송은 별도 잠금으로 직렬화한다. 기록 잠금은 전송 전에 읽고 전송 뒤 새 목록에 합칠 때만 잡는다.
// 전송은 발신자 재시도까지 두 번, 각 60초 한도다. 전송 잠금의 만료는 그보다 길게 둔다.
export function notifyUnmatched(repo: string, run: string | null, send = notifyRun): void {
  if (!run || !existsSync(fileOf(repo))) return
  const candidates = unmatchedRecords(repo)
  for (const [id, records] of Object.entries(candidates))
    for (const pr of Object.keys(records)) {
      try {
        withFileLock(
          `${fileOf(repo)}.notify`,
          () => {
            const entry = access(repo, false, (data) => data.items[id]?.[pr])
            if (!entry || entry.notified) return
            const sent = send(run, "BOARD-UNMATCHED", unmatchedLine(id, pr), Number(pr))
            if (!sent.ok) {
              console.error(`NOTICE-FAIL BOARD-UNMATCHED ${sent.error}`)
              return
            }
            access(repo, true, (data) => {
              const current = data.items[id]?.[pr]
              // 전송 중 풀려 지워졌거나 새로 기록된 것은 건드리지 않는다.
              if (current?.at === entry.at) current.notified = new Date().toISOString()
            })
          },
          { waitMs: 0, staleMs: 180_000 },
        )
      } catch (e) {
        if (!(e instanceof LockTimeout)) console.error(`NOTICE-FAIL BOARD-UNMATCHED ${(e as Error).message}`)
      }
    }
}
