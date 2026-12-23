// 머지 큐가 독립 검증이나 로컬 변경 때문에 뺀 PR 의 기록이다. 둘 다 HEAD 가 그대로여도 풀릴 수 있는 이유다. 이름은 독립 검증만 적던 때의 것이다.
// 머지 큐가 쓰고 상주 루프의 자동 머지가 읽는다(설계 docs/features/merge/verify-before-merge/design.md 의 "큐가 뺀 PR 과 자동 재시도").
// 자동 머지는 한 번 건 HEAD 를 다시 걸지 않는다. 검증을 통과하거나 로컬 변경을 되돌려도 HEAD 는 그대로라, 이 기록이 있어야 다시 건다.
//
// 파일: <orch 루트>/state/verification-holds.json. PR 번호에서 { head, at, reason } 으로 가는 객체다.
//   head 는 뺄 때의 PR HEAD, at 은 뺀 시각(ISO 8601), reason 은 그 이유다.
//   없거나 깨졌으면 빈 기록이다. 다시 걸지 않을 뿐이고, 막는 일은 검증 기록(lib/verification/store.ts)과 로컬 워크트리의 상태(lib/pr/local-work.ts)로 한다.
//   여러 큐 프로세스가 쓸 수 있어 잠금 안에서 다시 읽고 바꾼다. 머지되면 그 칸을 지운다.

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { isObject } from "../../core/json.ts"
import { withOwnerLock } from "../owner-lock.ts"
import { makeParent, pathOf } from "../paths.ts"

export type VerificationHoldEntry = { head: string; at: string; reason: string }
export type VerificationHolds = Record<string, VerificationHoldEntry>

// 큐만 기록을 읽지 못하는 동안 틱마다 큐를 띄우지 않게 하는 간격이다
export const RETRY_AFTER_MS = 10 * 60 * 1000

export function verificationHoldsFile(repo: string): string {
  return join(pathOf("state", repo), "verification-holds.json")
}

export function readVerificationHolds(repo: string): VerificationHolds {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(verificationHoldsFile(repo), "utf8"))
  } catch {
    return {}
  }
  if (!isObject(raw)) return {}
  const found: VerificationHolds = {}
  for (const [pr, entry] of Object.entries(raw)) {
    if (!/^\d+$/.test(pr) || !isObject(entry)) continue
    const { head, at, reason } = entry
    if (typeof head === "string" && head !== "" && typeof at === "string" && typeof reason === "string") found[pr] = { head, at, reason }
  }
  return found
}

function change(repo: string, edit: (holds: VerificationHolds) => void): void {
  const file = verificationHoldsFile(repo)
  makeParent(file, repo)
  withOwnerLock(`${file}.lock`, () => {
    const holds = readVerificationHolds(repo)
    edit(holds)
    writeFileAtomic(file, `${JSON.stringify(holds)}\n`)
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
