// Orca inbox 는 최신순이다. 보드와 상주 루프가 같은 답변 조회 범위를 쓴다.
export const REPLY_LIMIT = 200
export const MAX_REPLY_LIMIT = 1000
const LIMITS = [REPLY_LIMIT, 500, MAX_REPLY_LIMIT]

type Dated = { created_at?: unknown }

export function replyCoverage<Q extends Dated>(handlesOf: (question: Q) => string[], unresolved: () => Q[]) {
  const oldestAtLimit = new Map<string, number>()
  const incompleteHandles = (question: Q) => {
    const askedAt = Date.parse(String(question.created_at ?? ""))
    return handlesOf(question).filter((handle) => {
      const oldest = oldestAtLimit.get(handle)
      return oldest !== undefined && !(oldest < askedAt)
    })
  }
  return {
    record(handle: string, limit: number, rows: Dated[]) {
      if (rows.length < limit) oldestAtLimit.delete(handle)
      else oldestAtLimit.set(handle, Date.parse(String(rows.at(-1)?.created_at ?? "")))
    },
    incomplete(question: Q) {
      return incompleteHandles(question).length > 0
    },
    *batches(candidates: Q[]) {
      const handles = [...new Set(candidates.flatMap(handlesOf))]
      if (handles.length > 0) yield { handles, limit: REPLY_LIMIT }
      for (const limit of LIMITS.slice(1)) {
        const handles = [...new Set(unresolved().flatMap(incompleteHandles))]
        if (handles.length === 0) break
        yield { handles, limit }
      }
    },
  }
}
