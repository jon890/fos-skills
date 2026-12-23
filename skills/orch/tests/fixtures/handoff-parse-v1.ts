// 검증 기록 칸(orch-handoff v2)을 모르는 옛 버전의 인계 메시지 읽기. 업데이트하지 않은 맥이 v2 를 버리고 v1 을 읽는지 보는 테스트가 쓴다.
// 커밋 15a7daef7 의 lib/distribution/handoff-records.ts 에서 그대로 옮겼다. 지금 코드에 맞춰 고치지 않는다.
import type { HandoffMessage, HandoffPrLink } from "../../scripts/lib/distribution/handoff-records.ts"

const NO_BRANCH = "-"
const ID = /^ho-\d{14}-[a-z0-9]{1,8}$/

function decodeSpecs(encoded: string): string[] | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return null
    return parsed as string[]
  } catch {
    return null
  }
}

function decodeRows(encoded: string): HandoffPrLink[] | null {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!Array.isArray(parsed)) return null
    const rows: HandoffPrLink[] = []
    for (const item of parsed) {
      if (item === null || typeof item !== "object") return null
      const row = item as Record<string, unknown>
      if (!Number.isInteger(row.number) || (row.number as number) < 1) return null
      if (!Number.isInteger(row.pr) || (row.pr as number) < 1) return null
      if (typeof row.merged !== "boolean") return null
      rows.push({ number: row.number as number, pr: row.pr as number, merged: row.merged })
    }
    return rows
  } catch {
    return null
  }
}

export function parseMessageV1(subject: string, body: string): HandoffMessage | null {
  const m = /^\[orch 인계( 회신)?\] (ho-\S+)$/.exec(subject.trim())
  if (!m) return null
  const [head, ...rest] = body.split("\n---\n")
  const lines = head.split("\n")
  if (lines[0] !== "orch-handoff v1") return null
  const fields: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const kv = /^(\w+): (.*)$/.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim()
  }
  const kind = m[1] ? "reply" : "request"
  if (fields.kind !== kind || fields.id !== m[2] || !ID.test(m[2])) return null
  for (const key of ["issue", "branch", "commit", "from", "to"]) if (!fields[key]) return null
  // 브랜치 없는 인계는 branch 와 commit 이 함께 `-` 다. 읽은 값은 빈 문자열로 둔다
  const branchless = fields.branch === NO_BRANCH && fields.commit === NO_BRANCH
  if (!branchless && !/^[0-9a-f]{40}$/.test(fields.commit)) return null
  let specs: string[] | undefined
  if (fields.specs !== undefined) {
    const decoded = decodeSpecs(fields.specs)
    if (!decoded) return null
    if (decoded.length > 0) specs = decoded
  }
  let rows: HandoffPrLink[] | undefined
  if (fields.pr_rows !== undefined) {
    const decoded = decodeRows(fields.pr_rows)
    if (!decoded) return null
    if (decoded.length > 0) rows = decoded
  }
  return {
    kind,
    id: m[2],
    issue: fields.issue,
    branch: branchless ? "" : fields.branch,
    commit: branchless ? "" : fields.commit,
    from: fields.from,
    to: fields.to,
    summary: rest.join("\n---\n"),
    ...(fields.issue_source === "task" ? { issueSource: "task" as const } : {}),
    ...(specs ? { specs } : {}),
    ...(rows ? { rows } : {}),
  }
}
