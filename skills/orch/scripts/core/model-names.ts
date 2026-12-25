// 모델 이름 맞추기와 계열, 세대 비교. 띄우기, 집계, 비용 계산이 같은 규칙을 쓴다.
// 계약은 docs/features/routing/worker-model-choice/design.md 의 「세대」 다.
//
// 이름 꼴:
//     codex   `gpt-<세대>-<계열>`. 세대는 점으로 나눈 숫자다(`gpt-6.2-sol` 은 계열 sol, 세대 6.2). 꼴이 다르면(`codex-auto-review`) 계열이 없다
//     claude  `claude-<계열>-<세대>`(`claude-fable-5-2`) 이거나 계열 이름만(`fable`). 계열은 CLAUDE_FAMILIES 다
// 세대 비교는 숫자 조각을 앞에서부터 본다. 6.2 > 6.1 > 6 이다.
// canonicalModel:
//     계열 이름(`opus`, `fable`, `sonnet`, `haiku`)으로 남은 기록은 LEGACY_FAMILY_IDS 의 정식 id 로 합친다.
//     이 이름은 2026-11-28 까지 modelId 를 읽지 못한 띄우기에서만 남았고, 그때 Claude Code 의 계열 최신이 이 id 다.
//     후보군과 기본 후보는 지금 세대인 CURRENT_FAMILY_IDS 를 쓴다. 두 값을 섞지 않아 옛 세대의 실적이 지금 세대에 쌓이지 않는다.
//     Grok 세션 기록의 모델 id 는 `grok-4.7-build` 처럼 띄울 때 이름 뒤에 꼬리가 붙는다. 꼬리를 떼어 `grok-<세대>` 로 맞춘다.

export const CLAUDE_FAMILIES: readonly string[] = ["opus", "sonnet", "haiku", "fable"]

export type ModelName = { provider: "codex" | "claude"; family: string; generation: number[] | null }

const LEGACY_FAMILY_IDS: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
}

export const CURRENT_FAMILY_IDS: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
}

// 성능이 낮아 비교 후보군과 추첨에서 뺀 계열(사용자 결정 2026-12-22). 옛 기록의 단가와 이름 해석에는 계속 쓴다
const RETIRED_FAMILIES: readonly string[] = ["haiku", "luna", "terra"]

// Grok 은 Codex 와 Claude 를 모두 쓸 수 없을 때(한도, 또는 Codex 의 hook 승인 대기)의 마지막 대체라 비교 후보가 아니다
export function outOfCandidates(worker: { agent: string | null; model: string | null }): boolean {
  if (worker.agent === "grok") return true
  return RETIRED_FAMILIES.includes(parseModel(worker.model)?.family ?? "")
}

type ActualModel = { models?: string[] | null; model?: string | null; effective?: { model?: string | null } | null }

// 작업 도중 모델이 바뀐 실행. 한 모델의 실적으로 세지 않는다
export const mixedModels = (run: { models?: string[] | null }): boolean => new Set((run.models ?? []).map(canonicalModel)).size > 1

// 세션 기록에서 읽은 모델이 하나면 그 값이 띄우기 기록보다 정확하다. 읽지 못했거나 섞였으면 띄우기 기록이다
export function usedModel(run: ActualModel): string | null {
  const actual = run.models ?? []
  return actual.length === 1 ? actual[0] : (run.effective?.model ?? run.model ?? null)
}

// Claude id 끝에 붙은 날짜(`claude-haiku-4-5-20251001`)는 세대가 아니다
const withoutDate = (model: string): string => model.replace(/^(claude-.+)-\d{8}$/, "$1")

export function canonicalModel(model: string | null | undefined): string | null {
  if (model == null) return null
  const grok = /^(grok-\d+(?:\.\d+)*)(?:-[a-z][\w-]*)?$/.exec(model)
  if (grok) return grok[1]
  return LEGACY_FAMILY_IDS[model] ?? withoutDate(model)
}

export function parseModel(slug: string | null | undefined): ModelName | null {
  if (!slug) return null
  const codex = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/.exec(slug)
  if (codex) return { provider: "codex", family: codex[2], generation: codex[1].split(".").map(Number) }
  const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(withoutDate(slug))
  if (claude && CLAUDE_FAMILIES.includes(claude[1])) return { provider: "claude", family: claude[1], generation: claude[2].split("-").map(Number) }
  if (CLAUDE_FAMILIES.includes(slug)) return { provider: "claude", family: slug, generation: null }
  return null
}

// 앞이 높으면 양수, 같으면 0, 낮으면 음수다. 세대가 없는 쪽(계열 이름만)은 늘 최신이라 가장 높다
export function compareGeneration(a: number[] | null, b: number[] | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

// 같은 제공자의 같은 계열이면 세대가 달라도 같은 행의 모델로 본다(worker-model-choice 스펙 REQ6: 옛 세대가 적힌 지시서를 거절하지 않는다)
export function sameFamily(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === b) return true
  const left = parseModel(a)
  const right = parseModel(b)
  return !!left && !!right && left.provider === right.provider && left.family === right.family
}

export const canonicalEffort = (effort: string | null | undefined): string | null => (!effort || effort === "기본" ? null : effort)

type CandidateWorker = { agent: string | null; model: string | null; effort: string | null }

export function sameCandidate(a: CandidateWorker, b: CandidateWorker): boolean {
  return a.agent === b.agent && canonicalModel(a.model) === canonicalModel(b.model) && canonicalEffort(a.effort) === canonicalEffort(b.effort)
}

// 모델은 같은 계열이면 세대가 달라도 같은 worker 로 본다. 띄울 때 launch-worker 가 그 계열의 최신 세대로 바꾼다(lib/accounts/model-generation.ts).
// 계열을 모르는 모델(grok 같은 것)은 모델 ID 가 같아야 한다
export function sameWorker(a: { agent: string | null; model: string | null; effort: string | null }, b: { agent: string | null; model: string | null; effort: string | null }): boolean {
  return a.agent === b.agent && sameFamily(a.model, b.model) && a.effort === b.effort
}

// 새 모델을 쓸지 정하는 보드 항목의 id. 만드는 쪽(loop/model-watch.ts)과 알림의 할 일(lib/help/notices.ts)이 함께 쓴다
export const modelItemId = (slug: string): string => `model-new-${slug.replace(/[^a-z0-9-]/g, "-")}`
