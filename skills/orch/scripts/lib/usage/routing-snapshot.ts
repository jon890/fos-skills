// 하루 스냅샷은 머신 폴더에서 읽는다. 파일이 없거나 깨졌으면 기존 선택으로 진행한다.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { outOfCandidates } from "../../core/model-names.ts"
import { machineDir } from "../machine/machine.ts"
import { isPolicyCandidate, parseSnapshot, type PolicyCandidate, type Snapshot, type StoredRow } from "./routing-policy.schema.ts"

export function routingSnapshotPath(): string {
  return join(machineDir(), "routing-policy.json")
}

export function readRoutingSnapshot(file = routingSnapshotPath()): Snapshot | null {
  try {
    return parseSnapshot(JSON.parse(readFileSync(file, "utf8")))
  } catch {
    return null
  }
}

export function snapshotTop(row: StoredRow | undefined): PolicyCandidate[] {
  if (!Array.isArray(row?.candidates)) return []
  return row.candidates
    .filter((candidate) => isPolicyCandidate(candidate) && !outOfCandidates(candidate) && candidate.rank === 1 && candidate.ratio !== null)
    .map(({ agent, model, effort }) => ({ agent, model, effort }))
}
