// 열린 PR 목록 한 벌(openPrSnapshotArgs)을 여러 조회가 나눠 쓴다. 쓰는 방식은 openPrSnapshotUse 가 정한다.
// 체크를 묻지 않는 조회는 이 목록 대신 REST 로 읽은 가벼운 목록을 먼저 나눠 쓴다(gh-rest.ts). 그것을 못 쓰면 여기로 온다.
// 목록의 정렬은 gh 에 맡기고 head/base 를 거른 뒤 원래 행 수와 필드를 적용한다.
import { isObject } from "../../core/json.ts"
import type { RunResult } from "../proc.ts"

const LIMIT = 1000
const FIELDS = "number,author,url,title,headRefName,headRefOid,isDraft,baseRefName,isCrossRepository,statusCheckRollup,body,createdAt,updatedAt"
const fieldNames = new Set(FIELDS.split(","))
const flags = new Set(["--state", "--limit", "--head", "--base", "--json"])
export const openPrSnapshotArgs = ["pr", "list", "--state", "open", "--limit", String(LIMIT), "--json", FIELDS]

export function openPrSelection(args: string[]) {
  if (args[0] !== "pr" || args[1] !== "list") return null
  const options = new Map<string, string>()
  for (let i = 2; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]]
    if (!flags.has(flag) || options.has(flag) || !value || value.startsWith("-")) return null
    options.set(flag, value)
  }
  if ((options.get("--state") ?? "open") !== "open") return null
  const fields = options.get("--json")?.split(",")
  const limit = Number(options.get("--limit") ?? 30)
  const head = options.get("--head")
  const base = options.get("--base")
  if (!fields?.every((field) => fieldNames.has(field)) || !Number.isSafeInteger(limit) || limit < 1 || head?.includes(":")) return null
  return { fields, limit, head, base }
}

function snapshotRows(stdout: string) {
  try {
    const rows: unknown = JSON.parse(stdout)
    if (Array.isArray(rows) && rows.every((row) => isObject(row) && Number.isSafeInteger(row.number) && typeof row.headRefName === "string" && typeof row.baseRefName === "string")) return rows
  } catch {
    /* 형식이 다르면 기존 인자로 다시 조회한다. */
  }
  return null
}

export function selectOpenPrs(snapshot: RunResult, selection: NonNullable<ReturnType<typeof openPrSelection>>): RunResult | null {
  const rows = snapshotRows(snapshot.stdout)
  if (!rows) return null
  const { fields, limit, head, base } = selection
  const matches = rows.filter((row) => (!head || row.headRefName === head) && (!base || row.baseRefName === base))
  // 목록이 한도에 닿았으면 범위 밖에 있는 PR 을 놓칠 수 있다.
  if (rows.length >= LIMIT && matches.length < limit) return null
  return {
    ...snapshot,
    stdout: JSON.stringify(matches.slice(0, limit).map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])))) + "\n",
  }
}

// 열린 PR 조회가 공유 목록을 쓰는 방식. 공유 목록에서 고를 수 없는 조회와 캐시 옵션을 직접 준 조회는 null 이다.
// shared 는 TTL 안의 공유 목록을, tick 은 캐시를 끈 조회라 tickStart 뒤에 받은 공유 목록만 쓴다(없으면 새로 받아 공유 목록에 넣는다).
// 캐시를 끈 조회가 틱 밖이면 지금처럼 원래 인자로 조회한다
export type SnapshotUse = { kind: "shared" } | { kind: "tick"; freshSince: number }
export function openPrSnapshotUse(
  args: string[],
  opts: { cache?: boolean; refresh?: boolean; cacheKey?: string; ttlSeconds?: unknown },
  ttl: number,
  tickStart: number | undefined,
): SnapshotUse | null {
  if (opts.refresh || opts.cacheKey || opts.ttlSeconds || ttl <= 0 || !openPrSelection(args)) return null
  if (opts.cache !== false) return { kind: "shared" }
  return tickStart === undefined ? null : { kind: "tick", freshSince: tickStart }
}

export function validOpenPrSnapshot(result: RunResult): boolean {
  return snapshotRows(result.stdout) !== null
}
