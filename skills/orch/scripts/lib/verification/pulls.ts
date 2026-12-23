// 독립 검증 기록을 연결할 PR 을 찾는다. 그 브랜치를 head 로 둔 PR 을 닫힌 것까지 한 번에 읽는다. 고르는 규칙은 core/verification.ts 의 linkEvents 가 갖는다.
// 목록이 LIMIT 까지 차면 처음 연 PR 이 빠졌을 수 있어 실패로 낸다. 캐시는 쓰지 않는다. 방금 닫은 PR 을 열린 것으로 보면 기록이 엉뚱한 PR 에 붙는다.

import { isObject } from "../../core/json.ts"
import type { BranchPull } from "../../core/verification.ts"
import { failureText, github } from "../github/port.ts"

const LIMIT = 200

export type PullsRead = { ok: true; pulls: BranchPull[] } | { ok: false; error: string }

function pullOf(row: unknown): BranchPull | null {
  if (!isObject(row) || !Number.isInteger(row.number) || typeof row.state !== "string" || typeof row.isCrossRepository !== "boolean") return null
  const open = row.state === "OPEN"
  const closedAt = typeof row.closedAt === "string" && Number.isFinite(Date.parse(row.closedAt)) ? row.closedAt : null
  // 닫힌 PR 인데 시각을 모르면 사건보다 먼저 닫혔는지 정할 수 없다
  if (!open && closedAt === null) return null
  return { number: row.number as number, open, closedAt: open ? null : closedAt, fork: row.isCrossRepository }
}

export function branchPulls(repo: string, branch: string): PullsRead {
  const fail = (why: string): PullsRead => ({ ok: false, error: `독립 검증을 연결할 ${branch} 의 PR 을 읽지 못했다: ${why}` })
  const got = github().pulls.list({ state: "all", head: branch, limit: LIMIT, fields: "number,state,closedAt,isCrossRepository" }, { cwd: repo, cache: false })
  if (!got.ok) return fail(failureText(got.failure))
  if (!Array.isArray(got.value)) return fail("목록이 아니다")
  if (got.value.length >= LIMIT) return fail(`PR 이 ${LIMIT}개 이상이라 처음 연 PR 을 알 수 없다`)
  const pulls = got.value.map(pullOf)
  return pulls.every((pull) => pull !== null) ? { ok: true, pulls } : fail("번호, 상태, 닫힌 시각 가운데 빠진 값이 있다")
}
