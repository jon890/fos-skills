// 지시서에 `보드 항목 id:` 가 없을 때 붙일 보드 항목을 고른다. 띄우기 전 검사(spec-lint 의 `보드`)와 띄우기(lib/board/board.ts 의 registerBoard)가 같이 쓴다.
// 규칙의 원본은 docs/features/board/board-feature-items/design.md 「띄울 때 항목 찾기」 다. 파일과 프로세스를 읽지 않는다.
// 단계가 맞지 않는 문구 끝에는 정리가 끝났는지 확인하라는 안내를 붙인다. 정리가 도는지는 보지 않는다(launch-worker.ts 의 itemFinishRunning).
//
// decide, done 항목은 보지 않는다. 지시서가 기능 폴더를 가리키면 다른 기능 폴더가 적힌 항목은 어느 단계에서도 후보가 아니다.
// 아래 순서로 보고 앞 단계에서 찾으면 멈춘다.
//   1. 같은 워크트리의 worker 줄이 있는 항목
//   2. 같은 워크트리나 브랜치의 항목(항목의 worktree, branch 칸과 worker 줄의 브랜치)
//   3. 같은 task-ref 의 항목, 그다음 task-ref 가 빈 항목 가운데 제목에 업무 번호가 든 항목
//   4. 같은 기능 폴더의 항목
// 1, 2 단계에서 둘 이상이면 가장 최근 stepAt 을 고른다. 3, 4 단계에서 둘 이상이면 고르지 않고 many 다(같은 업무·기능의 열린 항목이 둘이면 잘못 만든 것이다).
// explicit(지시서의 `보드 항목 id:`)가 있으면 순서를 보지 않는다. 그 항목이 다른 기능 폴더를 따라가면 conflict, 보드에 없으면 none 이다(새로 만든다).
// 그 id 의 항목이 없고 다른 항목이 그 id 를 흡수했으면(absorbed 칸) 흡수한 항목이다.

import { itemById, type BoardItem } from "./board-details.ts"
import { boardWorkerRows } from "./board-workers.ts"
import { FEATURE_STAGE_FORM, ORDER, featureStageOfLine, featureStageText, followStageLine, sameFeatureStage, unreadFeatureStageLine, type FeatureStage } from "./feature-stages.ts"

export type FeatureRef = { path: string; repo: string }
export type BoardQuery = { worktree: string; branch: string; ref: string | null; taskNumber: string | null; feature: FeatureRef | null; explicit?: string }
export type BoardFind = { item: BoardItem } | { none: true } | { many: string[] } | { conflict: string }

// 제목에 업무 번호가 든 항목인지. 번호 뒤에 숫자가 이어지면(`/282` 와 `/2821`) 다른 업무다
export function hasTask(title: unknown, number: string): boolean {
  if (typeof title !== "string") return false
  const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}_/-])${escaped}(?!\\p{N})`, "u").test(title)
}

// 기능 폴더가 같다는 것은 경로와 저장소가 모두 같다는 뜻이다. 저장소 칸이 빈 옛 항목은 경로만 본다
export function sameFeature(item: Record<string, unknown>, feature: FeatureRef): boolean {
  return item.feature === feature.path && (!item["feature-repo"] || item["feature-repo"] === feature.repo)
}

// 항목이 지시서와 다른 기능 폴더를 따라가는가. 항목의 칸이 비었거나 지시서가 폴더를 모르면 아니다
export function otherFeature(item: Record<string, unknown>, feature: FeatureRef | null): boolean {
  return !!feature && typeof item.feature === "string" && item.feature !== "" && !sameFeature(item, feature)
}

function latest(rows: BoardItem[]): BoardItem | undefined {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => String(a.row.stepAt ?? "").localeCompare(String(b.row.stepAt ?? "")) || a.index - b.index)
    .at(-1)?.row
}

export function findBoardItem(items: BoardItem[], q: BoardQuery): BoardFind {
  if (q.explicit) {
    const given = itemById(items, q.explicit)
    if (!given) return { none: true }
    return otherFeature(given, q.feature) ? { conflict: given.id } : { item: given }
  }
  const open = items.filter((item) => typeof item.id === "string" && !["done", "decide"].includes(String(item.status)) && !otherFeature(item, q.feature))
  const one = (rows: BoardItem[]): BoardFind | null => (rows.length === 1 ? { item: rows[0] } : rows.length > 1 ? { many: rows.map((row) => row.id) } : null)
  const recent = (rows: BoardItem[]): BoardFind | null => {
    const row = latest(rows)
    return row ? { item: row } : null
  }
  const ownRow = q.worktree ? recent(open.filter((item) => boardWorkerRows(item).some((row) => row.worktree === q.worktree))) : null
  if (ownRow) return ownRow
  const byPlace = recent(
    open.filter((item) => (q.worktree && item.worktree === q.worktree) || (q.branch && (item.branch === q.branch || boardWorkerRows(item).some((row) => row.branch === q.branch)))),
  )
  if (byPlace) return byPlace
  if (q.ref) {
    const byRef = one(open.filter((item) => item["task-ref"] === q.ref))
    if (byRef) return byRef
  }
  if (q.taskNumber) {
    const byTitle = one(open.filter((item) => !item["task-ref"] && hasTask(item.title, q.taskNumber!)))
    if (byTitle) return byTitle
  }
  if (q.feature) {
    const byFeature = one(open.filter((item) => sameFeature(item, q.feature!)))
    if (byFeature) return byFeature
  }
  return { none: true }
}

// 붙일 항목을 찾지 못했을 때 보여 줄 비슷한 열린 항목. 지시서의 제목, 브랜치, 워크트리 이름과 항목의 제목, 브랜치가 겹치는 낱말 수로 고른다.
// 두 글자 미만 낱말과 브랜치 머리(feat, fix 같은 것)는 세지 않는다. 겹침이 많은 순, 같으면 최근 stepAt 순으로 최대 limit 개다
const PLAIN_WORDS = new Set(["feat", "fix", "chore", "docs", "refactor", "test", "tests", "ci", "build", "perf", "style"])

function wordsOf(...texts: unknown[]): Set<string> {
  const found = new Set<string>()
  for (const text of texts) {
    if (typeof text !== "string") continue
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) if (word.length >= 2 && !PLAIN_WORDS.has(word)) found.add(word)
  }
  return found
}

export function similarItems(items: BoardItem[], from: { title?: string | null; branch?: string; worktree?: string }, limit = 3): BoardItem[] {
  const wanted = wordsOf(from.title, from.branch, from.worktree)
  if (wanted.size === 0) return []
  return items
    .filter((item) => typeof item.id === "string" && !["done", "decide"].includes(String(item.status)))
    .map((item) => ({ item, score: [...wordsOf(item.title, item.branch)].filter((word) => wanted.has(word)).length }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || String(b.item.stepAt ?? "").localeCompare(String(a.item.stepAt ?? "")))
    .slice(0, limit)
    .map((row) => row.item)
}

type StageLine = { stage: FeatureStage; text: string; ask: boolean; follow: boolean; done: boolean }

function stageLines(steps: { text: string; done: boolean }[]): StageLine[] {
  const found: StageLine[] = []
  for (const { text, done } of steps) {
    const stage = featureStageOfLine(text)
    if (stage) found.push({ stage, text, ask: /^\s*\d+[.)]?\s+\[ask\]\s/.test(text), follow: followStageLine(text), done })
  }
  return found
}

// 지시서의 첫 기능 단계가 보드 항목과 맞는지. 맞으면 null, 아니면 spec-lint 의 `보드` 발견 문구(지시서 이름과 줄 번호 뒤)다.
// steps 는 보드 명령이 단계로 읽는 칸의 줄이다(modules/work-board/item.ts 의 stepSource). 항목이 아직 없으면 빈 목록을 준다.
//   - 끝나지 않은 다음 단계 줄 `기능 <X>` 가 있으면 X 하나만 받는다. implementation 은 순번까지 같아야 하고 전체 수는 보지 않는다(sameFeatureStage).
//     다음 단계 줄은 `[ask]` 줄과, 열린 기능 단계 가운데 가장 앞 단계인 followStageLine(`[auto] … (앞 사건: #N merge)`) 줄이다.
//   - 다음 단계 줄 없이 끝나지 않은 기능 단계 줄이 있으면 그 단계를 다시 띄우는 것으로 보고 그 단계만 받는다. 같은 단계인지는 위와 같게 본다
//   - 기능 단계 줄이 모두 끝났으면 막는다
//   - PR 줄이 있는 항목(opts.rows)은 구현 이후 단계를 단계 줄이 아니라 PR 줄로 진행한다. 미머지 줄이 있으면 구현 이후 단계를 받고,
//     단계 줄이 모두 끝났어도 PR 나눔을 고치는 재설계(technical-design)를 받는다. steps 에는 숨긴 구현 이후 단계 줄을 뺀 줄을 준다
//   - PR 줄이 모두 머지됐어도 숨긴 줄(opts.rows.later) 가운데 끝나지 않은 기능 verify, docs-consolidate 줄이 있으면 그 단계를 받는다.
//     마지막 PR 머지 뒤 기능 전체 검증과 문서 정리를 따로 띄우는 경우다(docs/features/board/board-feature-pr-rows/spec.md DECISION10)
//   - plan 은 고를 수 있는 단계라 끝나지 않은 다음 단계 줄 `기능 implementation 1/n` 이 있으면 plan 도 받는다
//   - 기능 단계 줄이 없으면 새 스펙(`스펙: 새로 쓴다`)은 spec, 확인된 스펙은 technical-design, 설계가 있으면 plan 과 implementation 1/n 도 받는다
// adopts 는 보드 명령의 worker-add 가 다음 단계 줄을 이어받는 판정이다(modules/work-board/item.ts 의 adoptsAskStage). core 는 core 밖을 읽지 않아 부르는 쪽이 넘긴다
export type AdoptsAskStage = (stage: string, lineText: string) => boolean

// 단계가 맞지 않을 때 붙이는 안내. 정리가 도는 중인지와 무관하게 문구에만 둔다.
export const FINISH_STAGE_HINT = "같은 항목의 정리(finish)가 끝났는지 확인한다"

function stageMismatch(id: string, next: string, want: string): string {
  return `항목 ${id} 의 다음 단계는 ${next} 인데 지시서는 ${want} 부터 시작한다. ${FINISH_STAGE_HINT}`
}

// 막을 발견이 이 문구뿐인지. 안내가 뒤에 붙어도 같다. 모두 끝난 단계나 PR 줄이 모두 머지된 문구는 아니다.
export function isNextStageMismatch(line: string): boolean {
  return /다음 단계는 .+ 인데 지시서는 .+ 부터 시작한다/.test(line)
}

// 끝나지 않은 줄 가운데 기능 단계로 읽지 못한 줄(unreadFeatureStageLine)을 막는 문구 뒤에 보인다. 없으면 빈 글이다
function unreadStageHint(steps: { text: string; done: boolean }[]): string {
  const unread = steps.filter((step) => !step.done && unreadFeatureStageLine(step.text)).map((step) => `"${step.text.trim()}"`)
  return unread.length ? `. 기능 단계로 읽지 못한 줄: ${unread.join(", ")}. 기능 단계라면 ${FEATURE_STAGE_FORM}으로 고친다` : ""
}

export function startStageProblem(
  steps: { text: string; done: boolean }[],
  first: FeatureStage,
  opts: { id: string; newSpec: boolean; hasDesign: boolean; adopts: AdoptsAskStage; rows?: StageRows | null },
): string | null {
  const problem = stageProblem(steps, first, opts)
  return problem && problem + unreadStageHint(steps)
}

// PR 줄이 있는 항목의 판정 재료. open 은 미머지 PR 줄 수, later 는 steps 에서 뺀 숨긴 구현 이후 단계 줄이다
export type StageRows = { open: number; later?: { text: string; done: boolean }[] }

// PR 줄이 모두 머지된 뒤에 따로 띄울 수 있는 기능 전체 단계
const AFTER_ROWS_STAGES = new Set(["verify", "docs-consolidate"])

function stageProblem(
  steps: { text: string; done: boolean }[],
  first: FeatureStage,
  opts: { id: string; newSpec: boolean; hasDesign: boolean; adopts: AdoptsAskStage; rows?: StageRows | null },
): string | null {
  const want = featureStageText(first)
  if (opts.rows && first.name !== "spec" && first.name !== "technical-design") {
    if (opts.rows.open > 0) return null
    const afterRows = AFTER_ROWS_STAGES.has(first.name)
    if (afterRows && stageLines(opts.rows.later ?? []).some((line) => !line.done && line.stage.name === first.name)) return null
    const add = afterRows ? `항목에 \`기능 ${want}\` 단계 줄을 더하거나 ` : "설계의 PR 나눔 표에 PR 을 더해 머지한 뒤 띄우거나 "
    return `항목 ${opts.id} 의 PR 줄이 모두 머지됐다. ${add}\`보드 항목 id:\` 로 다른 항목을 고른다`
  }
  const lines = stageLines(steps)
  const open = lines.filter((line) => !line.done)
  // 코디네이터가 뒤 단계에 미리 적은 (앞 사건) 줄이 앞 단계의 재실행을 막지 않게 가장 앞 단계일 때만 좁힌다
  const before = (a: FeatureStage, b: FeatureStage) => ORDER.indexOf(a.name) < ORDER.indexOf(b.name) || (a.name === b.name && (a.part ?? 0) < (b.part ?? 0))
  const asked = open.filter((line) => line.ask || (line.follow && !open.some((other) => before(other.stage, line.stage))))
  const allowed = asked.length > 0 ? asked : open
  if (allowed.length > 0) {
    const texts = [...new Set(allowed.map((line) => featureStageText(line.stage)))]
    // 다음 단계 줄은 보드 명령의 worker-add 가 이어받는 규칙(adoptsAskStage)과 같게 본다
    // 표시 없는 줄도 worker-add 는 구현 전체 수가 달라도 같은 단계면 그 줄을 쓴다
    const ok = asked.length > 0 ? asked.some((line) => opts.adopts(`기능 ${want}`, line.text)) : open.some((line) => sameFeatureStage(line.stage, first))
    // plan 은 고를 수 있는 단계라 설계 머지 뒤의 `기능 implementation 1/n` 다음 단계 줄 앞에 끼워 띄울 수 있다. 그 줄은 plan 이 끝난 뒤 구현이 이어받는다
    const planFirst = first.name === "plan" && asked.some((line) => line.stage.name === "implementation" && line.stage.part === 1)
    return ok || planFirst ? null : stageMismatch(opts.id, texts.join(", "), want)
  }
  if (lines.length > 0 && opts.rows && first.name === "technical-design") return null
  if (lines.length > 0) return `항목 ${opts.id} 의 기능 단계 줄이 모두 끝났고 다음 단계 줄이 없다. 단계 줄을 정리하거나 \`보드 항목 id:\` 로 다른 항목을 고른다`
  if (opts.newSpec) return first.name === "spec" ? null : stageMismatch(opts.id, "spec", want)
  if (first.name === "technical-design" || (opts.hasDesign && (first.name === "plan" || (first.name === "implementation" && first.part === 1)))) return null
  return stageMismatch(opts.id, opts.hasDesign ? "technical-design, plan, implementation 1/n" : "technical-design", want)
}
