// 읽지 않은 커밋 때문에 머지 큐가 보류한 PR 의 기록이다. 머지 큐가 쓰고 상주 루프의 자동 머지와 봇 PR 단계가 읽는다. 큐를 걸 때 HEAD 를 읽지 못해 보류한 PR 도 적는다.
//
// 기록이 없으면 루프가 새 HEAD 를 처음 보는 것으로 판정하고, 앞 커밋의 봇 리뷰를 인정해(merge-readiness/spec.md 의 DECISION15) 읽지 않은 커밋을 다시 건다.
// 형식은 unread-hold.schema.ts, 이유는 docs/features/merge/unread-commits/design.md 에 있다.
//
// 쓰는 때(큐 잠금을 쥔 머지 큐만 쓴다. 쓰는 쪽이 하나라 따로 잠그지 않는다)
//   보류        그 PR 의 항목을 쓴다(queue/steps/read-head.ts 의 recordUnread)
//   확인 못 함  원격을 받지 못한 PR 은 읽은 HEAD 로 임시로 쓰고, 다시 판정해 읽지 않은 커밋이 없으면 지운다(같은 파일의 recordUnconfirmed, confirmed)
//   다시 걸기   잠금을 얻은 큐가 제 PR 의 항목을 지운다(queue/steps/setup.ts). 사람이 건 큐는 새 커밋을 읽고 건 것이고, 루프가 건 큐는 아래 조건을 지난 것이다
//   머지        항목을 지운다(queue/steps/merge.ts 의 processPr)
// 읽는 때: 항목이 있는 PR 은 지금 HEAD 를 확인한 리뷰가 있어야 건다(core/merge-readiness.ts 의 review 조건). 예외는 reviewableHeads 에 있다.
//         봇 PR 단계(loop/steps/bot-prs.ts)도 같고, 봇이 스스로 올린 커밋뿐이면 리뷰 없이 건다(bot-commits.ts)

import { jsonOf, saveText } from "../fs.ts"
import { baseMergesOnly } from "../pr/feature-evidence.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseUnreadHolds, type UnreadHold, type UnreadHolds } from "./unread-hold.schema.ts"

export function unreadHoldsFile(repo: string): StateFile {
  return stateFile(repo, "unread-holds.json")
}

export function readUnreadHolds(repo: string): UnreadHolds {
  return parseUnreadHolds(jsonOf(unreadHoldsFile(repo)))
}

// 보류한 PR 에서 리뷰로 인정하는 커밋. 지금 HEAD 와, 그 위에 기준 브랜치만 합쳤으면 보류할 때의 HEAD 다.
// 보류하지 않은 PR 이거나, 임시 기록만 있고 읽지 않은 커밋이 없는 PR 이면 undefined 다. 보통 리뷰 규칙으로 판정한다
export function reviewableHeads(repo: string, holds: UnreadHolds, pr: { number: number; head: string; base: string }): string[] | undefined {
  const hold = holds[String(pr.number)]
  if (!hold) return undefined
  // 큐가 원격을 받지 못해 적은 임시 기록은 checked 와 head 가 같다. 그 HEAD 까지는 확인했으므로, 기준 브랜치만 더 합쳤으면 읽지 않은 커밋이 없다
  if (hold.checked === hold.head && (hold.head === pr.head || baseMergesOnly(repo, pr.head, hold.head, pr.base))) return undefined
  return hold.head !== pr.head && baseMergesOnly(repo, pr.head, hold.head, pr.base) ? [pr.head, hold.head] : [pr.head]
}

function write(repo: string, holds: UnreadHolds): void {
  saveText(unreadHoldsFile(repo), `${JSON.stringify(holds)}\n`)
}

// 쓰지 못하면 예외를 던진다
export function recordUnreadHold(repo: string, pr: number, entry: UnreadHold): void {
  write(repo, { ...readUnreadHolds(repo), [String(pr)]: entry })
}

// 항목이 없으면 파일을 건드리지 않는다
export function clearUnreadHolds(repo: string, prs: readonly number[]): void {
  const holds = readUnreadHolds(repo)
  const found = prs.map(String).filter((n) => Object.hasOwn(holds, n))
  if (found.length === 0) return
  for (const n of found) delete holds[n]
  write(repo, holds)
}
