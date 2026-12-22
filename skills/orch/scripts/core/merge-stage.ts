// 기능 항목의 머지 사건을 그 PR 이 걸린 단계에만 반영하는지 본다. board/board-sync.ts 가 기능 단계 반영(feature-advance) 직전에 부른다.
// 순수 함수다. PR 의 바뀐 파일은 부르는 쪽이 `gh pr view <N> --json files` 로 읽어 준다.
//
// 걸린 단계: 그 PR 을 가진 기능 단계 worker 줄의 feature-steps 번호 줄이다(core/feature-stages.ts 의 featureOwner 와 같은 줄).
// 막는 경우(mergeStageHold):
//     closed   걸린 줄이 모두 이미 끝났다. 사람이 먼저 끝낸 단계다. 다음 단계 줄을 더하거나 다음 단계를 끝내지 않는다.
//     mismatch PR 이 기능 폴더의 spec.md 를 새로 만들었는데(changeType ADDED) 걸린 줄에 spec 단계가 없다.
//              사람이 줄을 다시 적어 worker 줄의 번호가 다음 단계 줄을 가리키게 된 경우다(사례: 스펙 PR 머지가 기술 설계 줄을 끝냈다).
//              기능 폴더는 항목의 feature 칸, 없으면 새로 만든 spec.md 가 하나일 때 그 폴더다. 파일을 읽지 못하면 막지 않는다.
// 둘 다 아니면 null 이고 기존 반영대로 간다. PR 줄(pr-row)로 걸린 머지는 보지 않는다.
import { boardWorkerRows } from "./board-workers.ts"
import { featureStageOfLine } from "./feature-stages.ts"
import type { BoardItem, BoardStep } from "./board.ts"

export type ChangedFile = { path: string; changeType?: string }
export type MergeStageHold = { kind: "closed"; steps: number[] } | { kind: "mismatch"; steps: number[]; owned: string[] }

const SPEC = /^(docs\/features\/.+)\/spec\.md$/

function ownedSteps(item: BoardItem, steps: BoardStep[], pr: string): BoardStep[] | null {
  const row = boardWorkerRows(item).find((worker) => worker["feature-steps"] && !worker["feature-report"] && String(worker.pr) === pr)
  if (!row) return null
  const numbers = new Set(row["feature-steps"]!.split(",").map(Number))
  return steps.filter((step) => numbers.has(step.number))
}

function createdSpecFolder(item: BoardItem, files: ChangedFile[]): string | null {
  const created = files.flatMap((file) => {
    const match = file.changeType === "ADDED" ? SPEC.exec(file.path) : null
    return match ? [match[1]] : []
  })
  const feature = typeof item.feature === "string" ? item.feature.trim().replace(/\/+$/, "") : ""
  if (feature) return created.includes(feature) ? feature : null
  return created.length === 1 ? created[0] : null
}

// files 는 걸린 줄이 아직 열려 있을 때만 부른다
export function mergeStageHold(item: BoardItem, steps: BoardStep[], pr: string, files: () => ChangedFile[] | null): MergeStageHold | null {
  const covered = ownedSteps(item, steps, pr)
  if (!covered?.length) return null
  if (covered.every((step) => step.done)) return { kind: "closed", steps: covered.map((step) => step.number) }
  const changed = files()
  if (!changed || createdSpecFolder(item, changed) === null) return null
  const owned = covered.flatMap((step) => {
    const stage = featureStageOfLine(step.text)
    return stage ? [stage.name] : []
  })
  return owned.includes("spec") ? null : { kind: "mismatch", steps: covered.map((step) => step.number), owned }
}
