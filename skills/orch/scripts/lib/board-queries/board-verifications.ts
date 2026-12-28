// 보드 창이 열린 PR 을 「머지 가능」 으로 보여도 되는지 독립 검증 기록으로 가린다. 창이 자주 부르므로 기록 파일만 읽고 git, gh, orca 를 부르지 않는다.
// 자동 머지를 켰는지와 상관없이 본다. 켜지 않은 저장소에서도 검증을 기다리는 PR 을 사람이 머지하지 않게 하려는 것이다.
//
// state: clear   검증이 필요 없거나, 지금 커밋으로 통과했다
//        wait    검증이 필요한데 지금 커밋으로 통과하지 않았다. 통과한 뒤 커밋이 바뀐 것도 같다
//        unknown 기록을 읽지 못했다. 부르는 쪽은 머지할 수 있다고 하지 않는다
// 머지 큐는 통과한 뒤 기준 브랜치만 합친 커밋도 통과로 볼 수 있다(lib/verification/commit.ts). 그 판정은 git 을 여러 번 불러 여기서 하지 않고, 커밋이 다르면 기다리는 것으로 낸다.

import { lastChoice, verificationHold, verificationState, verifiedCommit } from "../../core/verification.ts"
import type { VerificationEvent } from "../../core/verifications.schema.ts"
import { readVerification } from "../verification/store.ts"

export type BoardPull = { number: number; branch: string; head: string }
export type BoardVerification = { head: string; state: "clear" | "wait" | "unknown" }

export function judgeVerification(events: readonly VerificationEvent[] | null, pull: BoardPull): "clear" | "wait" {
  if (verificationHold(events, pull.number)) return "wait"
  const passed = verifiedCommit(events, pull.number)
  if (passed !== null) return passed === pull.head ? "clear" : "wait"
  // 필요하다고 골랐는데 아직 요청하지 않았다
  const unasked = events !== null && verificationState(events, pull.number).status === "none"
  return unasked && lastChoice(events, pull.number)?.choice === "needed" ? "wait" : "clear"
}

// 열쇠는 PR 번호다. head 는 판정에 쓴 커밋이라, 창이 그 뒤에 새 목록을 읽었으면 믿지 않는다
export function readBoardVerifications(repo: string, pulls: readonly BoardPull[]): Record<string, BoardVerification> {
  return Object.fromEntries(
    pulls.map((pull) => {
      const read = readOne(repo, pull.branch)
      return [String(pull.number), { head: pull.head, state: read === null ? "unknown" : judgeVerification(read.events, pull) }]
    }),
  )
}

function readOne(repo: string, branch: string): { events: VerificationEvent[] | null } | null {
  if (!branch) return null
  try {
    const read = readVerification(repo, branch)
    return read.ok ? read : null
  } catch {
    return null
  }
}
