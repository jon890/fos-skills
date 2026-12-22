// 하루 스냅샷은 머신 폴더에서 읽는다. 파일이 없거나 깨졌으면 기존 선택으로 진행한다.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { machineDir } from "../machine/machine.ts"
import type { CohortCandidate, RoutingCohorts } from "../../core/routing-candidates.ts"
import type { rankRoutingCohorts, RankedCohort } from "../../core/routing-score.ts"

export type PolicyCandidate = { agent: string; model: string; effort: string | null }
export type DefaultChange = { from: PolicyCandidate; to: PolicyCandidate; at: number; reason: string }

export type StoredCandidate = {
  agent: string
  model: string
  effort: string | null
  ratio: number | null
  rank: number | null
  verdict: string | null
  issues: ReturnType<typeof rankRoutingCohorts>["candidates"][number]["issues"]
  weighted_cost: number | null
  by_size: CohortCandidate["by_size"]
} & Partial<Omit<RankedCohort, keyof PolicyCandidate | "rank" | "verdict" | "issues" | "weighted_cost" | "by_size">>

export type StoredRow = {
  id: string
  calculated_at: number | null
  held_reason: string | null
  size_weights: RoutingCohorts["size_weights"] | null
  period: RoutingCohorts["period"] | null
  candidates: StoredCandidate[] | null
  distribution: "ready" | "withheld"
  default_candidate: PolicyCandidate | null
  previous_default: PolicyCandidate | null
  changed_at: number | null
  change_reason: string | null
  history: DefaultChange[] | null
  policy_version: string | null
}

export type Snapshot = { recalculated_at: number; account_id: string | null; catalog: PolicyCandidate[]; rows: StoredRow[] }

export function isPolicyCandidate(value: unknown): value is PolicyCandidate {
  if (!value || typeof value !== "object") return false
  const row = value as PolicyCandidate
  return typeof row.agent === "string" && typeof row.model === "string" && (row.effort === null || typeof row.effort === "string")
}

export function routingSnapshotPath(): string {
  return join(machineDir(), "routing-policy.json")
}

export function readRoutingSnapshot(file = routingSnapshotPath()): Snapshot | null {
  try {
    const body = JSON.parse(readFileSync(file, "utf8")) as Snapshot | null
    if (!body || !Number.isFinite(body.recalculated_at) || !Array.isArray(body.catalog) || !Array.isArray(body.rows)) return null
    return { ...body, catalog: body.catalog.filter(isPolicyCandidate), rows: body.rows.filter((row) => row && typeof row.id === "string") }
  } catch {
    return null
  }
}

export function snapshotTop(row: StoredRow | undefined): PolicyCandidate[] {
  if (!Array.isArray(row?.candidates)) return []
  return row.candidates.filter((candidate) => isPolicyCandidate(candidate) && candidate.rank === 1 && candidate.ratio !== null).map(({ agent, model, effort }) => ({ agent, model, effort }))
}
