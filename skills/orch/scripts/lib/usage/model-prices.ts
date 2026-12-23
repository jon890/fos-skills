// 모델별 단가표(references/model-prices.md 「## 단가」)를 읽는다. 표 꼴과 뜻은 그 파일과 docs/features/routing/model-measurement/design.md 의 「단가표」 가 소유한다.
// readModelPrices 는 파일을 읽지 못하거나 표가 없으면 빈 표를 돌려준다. 그러면 모든 비용이 "단가 없음" 이다.
// loadModelPrices 는 파일을 읽지 못하면 실패를 돌려준다. 단가 절이 없는 파일은 빈 표로 성공이다.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { bundleRoot } from "../bundle.ts"
import type { Price, Prices } from "../../core/task-cost.ts"

export const pricesFile = (): string => join(bundleRoot(), "references", "model-prices.md")

export function parseModelPrices(text: string): Prices {
  const prices: Prices = new Map()
  const lines = text.split("\n")
  const start = lines.indexOf("## 단가")
  if (start < 0) return prices
  const rows = lines
    .slice(start + 1)
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((s) => s.trim()),
    )
  const header = rows[0] ?? []
  const col = (name: string) => header.indexOf(name)
  const [id, input, output, read, write] = ["모델 id", "입력", "출력", "캐시 읽기", "캐시 쓰기"].map(col)
  if ([id, input, output, read, write].some((i) => i < 0)) return prices
  const value = (cell: string | undefined): number | null | undefined => {
    const text = (cell ?? "").trim()
    if (text === "-") return null
    return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : undefined
  }
  for (const row of rows.slice(2)) {
    const model = /^`([^`]+)`$/.exec(row[id] ?? "")?.[1]
    if (!model) continue
    // 빈 칸이나 숫자가 아닌 칸은 모르는 단가(undefined)다. 그 항목의 토큰이 있으면 그 작업 비용이 "단가 없음" 이다
    const price: Price = { input: value(row[input]), output: value(row[output]), cache_read: value(row[read]), cache_write: value(row[write]) }
    prices.set(model, price)
  }
  return prices
}

export type PriceLoad = { ok: true; prices: Prices } | { ok: false; failure: string }

export function loadModelPrices(file = pricesFile()): PriceLoad {
  try {
    return { ok: true, prices: parseModelPrices(readFileSync(file, "utf8")) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, failure: message.replace(/\r?\n|\r/g, " ") }
  }
}

export function readModelPrices(file = pricesFile()): Prices {
  const loaded = loadModelPrices(file)
  return loaded.ok ? loaded.prices : new Map()
}
