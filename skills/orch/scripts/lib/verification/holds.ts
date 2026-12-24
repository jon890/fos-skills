// 머지 큐가 독립 검증이나 로컬 변경 때문에 뺀 PR 의 기록이다. 둘 다 HEAD 가 그대로여도 풀릴 수 있는 이유다. 형식은 verification-holds.schema.ts 가 정의한다.
// 머지 큐가 쓰고 상주 루프의 자동 머지가 읽는다(설계 docs/features/merge/verify-before-merge/design.md 의 "큐가 뺀 PR 과 자동 재시도").
// 자동 머지는 한 번 건 HEAD 를 다시 걸지 않는다. 검증을 통과하거나 로컬 변경을 되돌려도 HEAD 는 그대로라, 이 기록이 있어야 다시 건다.

import { withOwnerLock } from "../owner-lock.ts"
import { jsonOf, saveText } from "../fs.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseVerificationHolds, type VerificationHolds } from "./verification-holds.schema.ts"

// 큐만 기록을 읽지 못하는 동안 틱마다 큐를 띄우지 않게 하는 간격이다
export const RETRY_AFTER_MS = 10 * 60 * 1000

export function verificationHoldsFile(repo: string): StateFile {
  return stateFile(repo, "verification-holds.json")
}

// 없거나 깨졌으면 빈 기록이다
export function readVerificationHolds(repo: string): VerificationHolds {
  return parseVerificationHolds(jsonOf(verificationHoldsFile(repo)))
}

function change(repo: string, edit: (holds: VerificationHolds) => void): void {
  const file = verificationHoldsFile(repo)
  withOwnerLock(file.beside(".lock"), () => {
    const holds = readVerificationHolds(repo)
    edit(holds)
    saveText(file, `${JSON.stringify(holds)}\n`)
  })
}

export function recordVerificationHold(repo: string, pr: number, head: string, reason: string): void {
  change(repo, (holds) => {
    holds[String(pr)] = { head, at: new Date().toISOString(), reason }
  })
}

// 항목이 없으면 파일을 건드리지 않는다
export function clearVerificationHold(repo: string, pr: number): void {
  if (!Object.hasOwn(readVerificationHolds(repo), String(pr))) return
  change(repo, (holds) => {
    delete holds[String(pr)]
  })
}

// tried(이 HEAD 를 마지막으로 건 시각, ms) 뒤에 큐가 이 기록을 남기고 같은 HEAD 를 뺐고, 다시 걸 간격이 지났는가.
// 다시 걸면 tried 가 새로워져 같은 기록으로 두 번 걸지 않는다
export function releasedForRetry(holds: VerificationHolds, pr: number, head: string, tried: number, now: number): boolean {
  const entry = holds[String(pr)]
  return entry !== undefined && entry.head === head && Date.parse(entry.at) > tried && now - tried >= RETRY_AFTER_MS
}
