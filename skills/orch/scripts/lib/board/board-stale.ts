// 「갱신 필요」 알림을 이미 낸 단계의 기록을 읽고 쓴다. 형식은 board-stale-notified.schema.ts 가 정한다.
import { createHash } from "node:crypto"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { savedText, withStateLock } from "../fs.ts"
import { stateFile } from "../state-layout.ts"
import { parseBoardStaleNotified, type BoardStaleNotified } from "./board-stale-notified.schema.ts"

const fileOf = (repo: string) => stateFile(repo, "board-stale-notified.json")
export const staleKey = (number: number, pr: string): string => `${number}:${pr}`
export const textRev = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 12)

export function loadNotified(repo: string): BoardStaleNotified {
  try {
    return parseBoardStaleNotified(JSON.parse(savedText(fileOf(repo)) ?? "{}"))
  } catch (e) {
    console.error(`board-stale: 기록을 읽지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
    return {}
  }
}

export function saveNotified(repo: string, data: BoardStaleNotified): void {
  try {
    withStateLock(fileOf(repo), (path) => writeFileAtomic(path, JSON.stringify(data)))
  } catch (e) {
    console.error(`board-stale: 기록을 쓰지 못했다: ${(e as Error).message.replace(/\s+/g, " ")}`)
  }
}
