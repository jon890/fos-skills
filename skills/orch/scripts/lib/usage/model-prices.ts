// 단가표(core/model-table.ts 의 MODEL_PRICES)를 비용 계산(core/task-cost.ts)이 쓰는 모양으로 낸다.
// 뜻은 docs/features/routing/model-measurement/design.md 의 「단가표」 가 소유한다.
import { MODEL_PRICES, type PriceRow } from "../../core/model-table.ts"
import type { Prices } from "../../core/task-cost.ts"

export function modelPrices(rows: readonly PriceRow[] = MODEL_PRICES): Prices {
  return new Map(rows.map(({ model, input, output, cache_read, cache_write }) => [model, { input, output, cache_read, cache_write }]))
}
