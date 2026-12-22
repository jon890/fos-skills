// 모델 등급. 원본은 references/agent-selection.md 「모델 등급」 표이고 여기서는 읽기만 한다.
// 리뷰 모델을 구현 모델보다 낮게 고르지 않는 데 쓴다(사용자 결정 2026-12-18).
// effort 가 적힌 모델은 그 effort 이상일 때 그 등급이다. 같은 계열이면 세대가 달라도 같은 등급으로 본다.
import { canonicalEffort, canonicalModel, compareGeneration, parseModel, sameFamily } from "../../core/model-names.ts"
import { candidatesOf, entryOf, type Entry } from "./limit-table.ts"

const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"]

export type GradeRow = { grade: number; models: Entry[]; reviewers: Entry[] }

// 높은 등급부터 적은 표의 줄. 제목이나 칸 꼴이 바뀌면 빈 목록이다
export function gradeRows(table: string): GradeRow[] {
  const lines = table.split("\n")
  const start = lines.indexOf("### 모델 등급")
  if (start === -1) return []
  const rows: GradeRow[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6} /.test(line)) break
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (cells.length !== 3 || !/^[1-9]\d*$/.test(cells[0])) continue
    const models = cells[1]
      .split(/,\s*/)
      .map(entryOf)
      .filter((entry): entry is Entry => entry !== null)
    rows.push({ grade: Number(cells[0]), models, reviewers: candidatesOf(cells[2]) })
  }
  return rows
}

// 모델의 등급. 숫자가 클수록 높고, 표에 없는 모델은 null 이다
export function gradeOf(table: string, worker: { model: string | null; effort: string | null }): number | null {
  const model = canonicalModel(worker.model)
  if (!model) return null
  const entries = gradeRows(table).flatMap(({ grade, models }) =>
    models.filter((entry) => sameFamily(entry.model, model)).map((entry) => ({ grade, from: entry.effort ? EFFORTS.indexOf(entry.effort) : -1 })),
  )
  const effort = EFFORTS.indexOf(canonicalEffort(worker.effort) ?? "")
  const fit = entries.filter((entry) => entry.from <= effort).sort((a, b) => b.from - a.from)[0]
  // 적힌 effort 보다 낮고 effort 없는 줄도 없으면(Grok) 그 모델의 가장 낮은 줄이다
  return (fit ?? entries.sort((a, b) => a.from - b.from)[0])?.grade ?? null
}

// 그 등급 구현의 「리뷰 후보」 로 표에 적힌 모델인지. 같은 계열의 그 세대 이상이고 적힌 effort 이상이어야 한다.
// 4등급 리뷰에 Opus 5.6 high 를 쓰는 예외(사용자 결정 2026-12-22)를 표의 칸 하나로 정한다. 모델의 등급 자체는 바뀌지 않는다
export function reviewsAt(table: string, grade: number, worker: { model: string | null; effort: string | null }): boolean {
  const model = canonicalModel(worker.model)
  const parsed = parseModel(model)
  if (!model || !parsed) return false
  const effort = EFFORTS.indexOf(canonicalEffort(worker.effort) ?? "")
  return gradeRows(table)
    .filter((row) => row.grade === grade)
    .flatMap((row) => row.reviewers)
    .some((entry) => sameFamily(entry.model, model) && compareGeneration(parsed.generation, parseModel(entry.model)?.generation ?? null) >= 0 && effort >= EFFORTS.indexOf(entry.effort ?? ""))
}

// 등급 표의 리뷰 후보. 낮은 등급부터 낸다
export function gradeReviewers(table: string): Entry[] {
  return gradeRows(table)
    .sort((a, b) => a.grade - b.grade)
    .flatMap((row) => row.reviewers)
}
