// `orch queue merge --batch-resume <묶음 id>`. 기다리거나 검사하다 꺼진 묶음을 이어 가는 자리다. 아직 이어 가지 않고 거절한다.
// 머지를 요청한 뒤 꺼진 묶음은 이 명령 없이도 다음에 도는 머지 큐가 뒤처리를 마저 한다(steps/batch-after.ts).

import { memberOf, stays } from "./batch-record.ts"
import { readBatch } from "../../lib/queue/batch-store.ts"
import { withNext } from "../../lib/help/next.ts"

// 이어 갈 수 없는 까닭
export function resumeProblem(repo: string, id: string): string {
  const read = readBatch(repo, id)
  if (!read.ok) return read.error
  const { batch } = read
  if (!batch) return `묶음 기록이 없다: ${id}`
  const left = [...(batch.current?.prs ?? []), ...batch.pending.flat()].filter((pr) => stays(memberOf(batch, pr)))
  const line = `꺼진 묶음을 이어 가는 일은 아직 하지 않는다: ${id}`
  return left.length > 0 ? withNext(`${line}. 남은 PR 은 ${left.map((pr) => `#${pr}`).join(", ")} 다`, "`orch queue merge <PR>...` 로 하나씩 머지한다") : `${line}. 남은 PR 이 없다`
}
