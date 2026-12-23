// 한도 대체 표(core/model-table.ts 의 MODEL_LIMITS)에서 걸린 모델의 줄을 찾는다. 시작 전 검사와 모델 알림이 함께 쓴다.
import type { Entry, LimitRow, ModelTable } from "../../core/model-table.ts"
import { sameFamily } from "./model-generation.ts"

// 걸린 모델의 줄. effort 까지 맞는 줄이 먼저이고, 없으면 effort 없는 줄이다. 모델은 같은 계열이면 세대가 달라도 맞는 것으로 본다(model-generation.ts)
export function limitRowOf(table: ModelTable, worker: { model: string | null; effort: string | null }): LimitRow | null {
  const exact = (r: LimitRow) => r.from.model === worker.model
  const family = (r: LimitRow) => sameFamily(r.from.model, worker.model)
  for (const match of [exact, family]) {
    const found = table.limits.find((r) => match(r) && r.from.effort === worker.effort) ?? table.limits.find((r) => match(r) && r.from.effort === null)
    if (found) return found
  }
  return null
}

// 안내에 적는 조합. effort 가 없으면 모델까지만 적는다
export const entryText = (entry: Entry): string => [entry.agent, entry.model, entry.effort].filter(Boolean).join(" ")
