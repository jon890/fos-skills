import { prNumbers, type BoardItem, type BoardStep } from "./board-details.ts"
import { boardWorkerRows } from "./board-workers.ts"
import { parseEvidence } from "./evidence.ts"

export const ORDER = ["spec", "technical-design", "plan", "implementation", "verify", "docs-consolidate"] as const
type StageName = (typeof ORDER)[number]
export type FeatureStage = { name: StageName; part?: number; total?: number }

// plan 은 고를 수 있는 단계다. 설계 다음에 plan 을 거치지 않고 implementation 으로 가도 된다.
// 계획만 만드는 plan 단계는 머지할 변경이 없어 PR 없이 끝난다(templates/spec-plan.md).
// 지시서 검사(spec-lint 의 「단계」), 보드의 시작 단계 대조(core/board-find.ts), 띄우기의 보드 줄(worker-add)이 이 판정을 같이 쓴다
export const PRLESS_STAGES: ReadonlySet<StageName> = new Set(["plan"])

// stages 가 모두 PR 없이 끝나는 단계인가. 그 지시서는 PR 을 열지 않고 완료 보고로 끝낸다
export function prlessStages(stages: FeatureStage[]): boolean {
  return stages.length > 0 && stages.every((stage) => PRLESS_STAGES.has(stage.name))
}

// prev 다음에 name 이 올 수 있는가. 바로 다음 단계이거나, 설계 다음에 plan 을 건너뛴 implementation 이다
function follows(prev: StageName, name: StageName): boolean {
  return ORDER.indexOf(name) === ORDER.indexOf(prev) + 1 || (prev === "technical-design" && name === "implementation")
}

// 두 단계가 같은 단계인가. implementation 은 차수(part)까지 같아야 하고 전체 수(total)는 보지 않는다.
// 코디네이터가 미리 적은 `기능 implementation 1/6` 줄과 지시서의 `implementation 1/1` 은 같은 첫 구현 PR 이다
export function sameFeatureStage(a: FeatureStage, b: FeatureStage): boolean {
  return a.name === b.name && (a.name !== "implementation" || a.part === b.part)
}

export function parseFeatureStages(text: string): FeatureStage[] | null {
  const result = parseFeatureStagesWithError(text)
  return "stages" in result ? result.stages : null
}

export function parseFeatureStagesWithError(text: string): { stages: FeatureStage[] } | { invalidToken: string } {
  const tokens = text.trim().split(/\s+/)
  const stages: FeatureStage[] = []
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i] as StageName
    const index = ORDER.indexOf(name)
    if (index < 0 || (stages.length && !follows(stages.at(-1)!.name, name))) return { invalidToken: name }
    if (name !== "implementation") {
      stages.push({ name })
      continue
    }
    const fraction = /^([1-9]\d*)\/([1-9]\d*)$/.exec(tokens[i + 1] ?? "")
    const part = fraction ? Number(fraction[1]) : 1
    const total = fraction ? Number(fraction[2]) : 1
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(part) || part > total) return { invalidToken: tokens[i + 1] }
    if (fraction) i++
    stages.push({ name, part, total })
  }
  const impl = stages.find((stage) => stage.name === "implementation")
  if (impl && impl.part! < impl.total! && stages.at(-1)?.name === "docs-consolidate") return { invalidToken: "docs-consolidate" }
  return { stages }
}

export function featureStageText(stage: FeatureStage): string {
  return stage.name === "implementation" ? `implementation ${stage.part}/${stage.total}` : stage.name
}

export function nextFeatureStage(covered: FeatureStage[]): FeatureStage | null {
  const impl = covered.find((stage) => stage.name === "implementation")
  if (impl && impl.part! < impl.total!) return { ...impl, part: impl.part! + 1 }
  const last = covered.at(-1)
  // 설계 다음은 implementation 이다. plan 은 코디네이터가 고를 때만 띄운다
  const name = last && (last.name === "technical-design" ? "implementation" : ORDER[ORDER.indexOf(last.name) + 1])
  return name === "implementation" ? { name, part: 1, total: 1 } : name ? { name } : null
}

const STEP_PREFIX = /^\s*\d+[.)]?\s+(?:\[(?:auto|ask|wait(?::\s*[^\s\]\r\n][^\]\r\n]*)?)\](?=\s|$)\s*)?/

// 단계 본문에서 설명이 시작하는 곳. `: 설명` 과 괄호 꼬리(`2/3 (설명)`, `verify(설명)`)다
const STAGE_TAIL = /[:(（]/

// 보드 단계 줄에서 본문의 설명(STAGE_TAIL) 앞까지. 단계 번호와 진행 표시를 보존한다.
export function featureStageLineHead(text: string): string {
  const prefix = STEP_PREFIX.exec(text)?.[0] ?? ""
  return (prefix + text.slice(prefix.length).split(STAGE_TAIL, 1)[0]).trimEnd()
}

// 보드 단계 줄(`3. [auto] 기능 implementation 1/2 (앞 사건: #5 merge)`)의 기능 단계. 기능 단계 줄이 아니면 undefined 다
export function featureStageOfLine(text: string): FeatureStage | undefined {
  const prefix = STEP_PREFIX.exec(text)?.[0]
  const match = prefix && /^기능 (.+)$/.exec(text.slice(prefix.length).split(STAGE_TAIL, 1)[0].trimEnd())
  const parsed = match ? parseFeatureStages(match[1]) : null
  return parsed?.length === 1 ? parsed[0] : undefined
}

// 앞 사건(PR 머지, 완료 보고)만 근거로 둔 `[auto] 기능 <단계>` 줄인가. 앞 사건이 끝나면 묻지도 auto-check 하지도 않고 띄운다.
// 스펙이나 계획 경로를 근거로 적은 줄은 아니다. 그 줄은 auto-check 가 확인 줄과 파일을 본다
export function followStageLine(text: string): boolean {
  if (!STEP_PREFIX.exec(text)?.[0].includes("[auto]") || !featureStageOfLine(text)) return false
  const evidence = parseEvidence(text)
  return evidence.length > 0 && evidence.every((one) => one.kind === "report" || (one.kind === "event" && one.event === "merge"))
}

// worker 가 이어받으면 표시를 떼는 다음 단계 줄인가. 머지 반영이 더한 줄(followStageLine)과 `[ask]` 줄(옛 줄, 자동 진행을 끈 저장소)이다
export function nextStageLine(text: string): boolean {
  return /^\s*\d+[.)]?\s+\[ask\]\s/.test(text) || followStageLine(text)
}

// 기능 단계를 적으려 한 것 같은데 featureStageOfLine 이 읽지 못하는 줄인가. `기능` 이나 한글 단계 이름으로 시작하거나 영문 단계 이름이 든 줄이다.
// 단계 판정에는 쓰지 않고 오류와 경고에 그 줄을 보이는 데만 쓴다. 단계 아닌 일반 줄도 걸릴 수 있어 안내는 "기능 단계라면" 으로 쓴다
const STAGE_WORDS = /^(?:기능|스펙|설계|구현|검증|문서 정리)|\b(?:spec|technical-design|plan|implementation|verify|docs-consolidate)\b/i

export function unreadFeatureStageLine(text: string): boolean {
  const prefix = STEP_PREFIX.exec(text)?.[0]
  return Boolean(prefix) && !featureStageOfLine(text) && STAGE_WORDS.test(text.slice(prefix!.length))
}

// 기능 단계 줄의 꼴. 오류와 경고의 안내에 쓴다
export const FEATURE_STAGE_FORM = "`<번호>. 기능 <단계> [N/M]` 뒤에 `: 설명` 이나 `(설명)` 을 붙이는 꼴"

// 열린 기능 단계 줄 가운데 next 단계를 이미 맡은 줄. implementation 은 차수가 같거나 뒤인 줄이다(1/4 가 열려 있으면 1/1 을 더하지 않는다).
// 머지 반영이 다음 단계 줄을 더하기 전(advanceLines)과 보드의 feature-advance 가 같은 판정을 쓴다
export function openFeatureStageLine<T extends { text: string; done: boolean }>(steps: T[], next: FeatureStage): T | undefined {
  return steps.find((step) => {
    if (step.done) return false
    const stage = featureStageOfLine(step.text)
    return stage?.name === next.name && (next.name !== "implementation" || stage.part! >= next.part!)
  })
}

// 남은 구현 때문에 열어 둔 줄인가. `[ask]`, `[wait]` 가 아닌 verify, docs-consolidate 줄이다
function heldStageLine(text: string): boolean {
  const stage = featureStageOfLine(text)
  return !/^\s*\d+[.)]?\s+\[(?:ask|wait)/.test(text) && Boolean(stage) && ORDER.indexOf(stage!.name) > ORDER.indexOf("implementation")
}

// 다음에 진행할 끝나지 않은 줄. 보통은 첫 줄이다. 첫 줄이 열어 둔 구현 뒤 단계(heldStageLine)이고 뒤에 열린 구현 단계 줄이 있으면 그 구현 줄이다.
// 그 사이에 다른 끝나지 않은 줄(대기, 사용자 확인, 앞 단계)이 있으면 그 줄에서 멈춘다.
// 다른 세션 PR 연결(core/feature-link.ts)과 자동 진행(lib/advance/auto-advance.ts)이 함께 쓴다
export function nextPendingStep<T extends { text: string; done: boolean }>(steps: T[]): T | undefined {
  const open = steps.filter((step) => !step.done)
  const at = open.findIndex((step) => featureStageOfLine(step.text)?.name === "implementation")
  if (at < 1 || !heldStageLine(open[0].text)) return open[0]
  return open.slice(1, at).find((step) => !heldStageLine(step.text)) ?? open[at]
}

export function isFeatureItem(item: Record<string, unknown>): boolean {
  return (
    Boolean(item.feature || item["feature-final-pr"] || item["feature-final-report"]) ||
    [item.details, item.next].some((lines) =>
      (Array.isArray(lines) ? lines : String(lines ?? "").split("\n")).some((line) =>
        featureStageOfLine(String(typeof line === "string" ? line : (line?.text ?? "")).replace(/^\s*(?:✓|\[[xX ]\]|▶|◇)\s*/, "")),
      ),
    )
  )
}

export function finalFeatureStageFinished(item: Record<string, unknown>, steps: BoardStep[]): boolean {
  const merged = prNumbers(item["merged-pr"])
  if (item["feature-final-report"] || merged.has(String(item["feature-final-pr"]))) return true
  return steps.some(
    (step) =>
      step.done &&
      featureStageOfLine(step.text)?.name === "docs-consolidate" &&
      boardWorkerRows(item).some((row) => merged.has(String(row.pr)) && row["feature-steps"]?.split(",").includes(String(step.number))),
  )
}

// 머지한 PR(source 가 PR 번호) 또는 PR 없는 보고(source.report 가 dispatch)를 맡은 기능 단계 worker 줄과 그 줄이 맡은 단계
function featureOwner(item: BoardItem, steps: BoardStep[], source: string | { report: string }) {
  const row = boardWorkerRows(item).find(
    (worker) =>
      worker["feature-steps"] && (typeof source === "string" ? !worker["feature-report"] && String(worker.pr) === source : worker.dispatch === source.report && worker["feature-report"] === "pending"),
  )
  if (!row) return null
  const owned = new Set(row["feature-steps"]!.split(",").map(Number))
  const byNumber = new Map(steps.map((step) => [step.number, step]))
  const covered = [...owned].flatMap((number) => {
    const step = byNumber.get(number)
    return step ? [step] : []
  })
  const stages = covered.flatMap((step) => {
    const stage = featureStageOfLine(step.text)
    return stage ? [stage] : []
  })
  return { row, owned, covered, stages }
}

// featureMergePlan 이 null 인 이유. `<꼬리표>: <설명>` 한 줄이고 null 이 아니면 null 이다.
// 꼬리표는 not-feature(기능 항목이 아님), already-reflected(이미 반영한 PR), worker-row-missing(맡은 worker 줄 없음),
// stage-count(줄이 맡은 단계 번호와 기능 단계 줄의 수가 다름)다
export function featurePlanProblem(item: BoardItem, steps: BoardStep[], source: string | { report: string }): string | null {
  const what = typeof source === "string" ? `PR #${source}` : `보고 ${source.report}`
  if (!isFeatureItem(item)) return "not-feature: 기능 항목이 아니다"
  if (typeof source === "string" && prNumbers(item["merged-pr"]).has(source)) return `already-reflected: ${what} 는 이미 반영했다`
  const owner = featureOwner(item, steps, source)
  if (!owner) return `worker-row-missing: ${what} 를 맡은 기능 단계 worker 줄이 없다`
  if (owner.stages.length !== owner.owned.size) {
    return `stage-count: ${what} 의 worker 줄이 맡은 단계 ${[...owner.owned].join(",")} 중 기능 단계 줄은 ${owner.stages.length} 개다`
  }
  return null
}

// 다음 단계 줄을 더하는 조건. pr 은 앞 사건이 된 PR 번호이고 PR 없는 완료 보고면 null 이다. auto 는 설정 board.auto_advance 다
export type FollowFrom = { pr: string | null; auto: boolean }

// 끝난 단계 줄과 이번에 끝낼 줄(covered)의 구현 차수
function finishedParts(steps: BoardStep[], covered: BoardStep[]): Set<number> {
  return new Set(
    [...steps.filter((step) => step.done), ...covered].flatMap((step) => {
      const stage = featureStageOfLine(step.text)
      return stage?.name === "implementation" ? [stage.part!] : []
    }),
  )
}

// 구현을 세기 시작하는 차수. 줄이 있거나 이번에 끝내는 차수 가운데 가장 앞이다. 그보다 앞선 차수(2/2 줄만 있는 항목의 1)는 끝난 것으로 본다
function firstLinedPart(steps: BoardStep[], covered: BoardStep[]): number {
  return Math.min(
    ...[...steps, ...covered].flatMap((step) => {
      const stage = featureStageOfLine(step.text)
      return stage?.name === "implementation" ? [stage.part!] : []
    }),
  )
}

// 열린 구현 단계 줄 가운데 차수가 아직 끝나지 않은 것이 있는가
function openImplementationLine(steps: BoardStep[], finished: Set<number>): boolean {
  return steps.some((step) => {
    const stage = featureStageOfLine(step.text)
    return !step.done && stage?.name === "implementation" && !finished.has(stage.part!)
  })
}

// 구현의 전체 차수. covered 의 구현 단계에서 읽고, 없으면(verify 만 맡은 worker) 가장 뒤의 구현 단계 줄에서 읽는다. 차수를 다시 나눈 앞 줄은 보지 않는다
function implementationTotal(steps: BoardStep[], stages: FeatureStage[]): number {
  const own = stages.find((stage) => stage.name === "implementation")
  return own?.total ?? steps.map((step) => featureStageOfLine(step.text)).findLast((stage) => stage?.name === "implementation")?.total ?? 0
}

// covered 다음의 단계. 뒤 차수가 먼저 끝났으면(5/5 가 4/5 보다 먼저 머지) 그 차수는 건너뛴다.
// 구현 다음으로 넘어갈 자리인데 가장 앞 차수(firstLinedPart) 뒤에 줄 없는 차수가 비었고 열린 구현 줄도 없으면, 항목이 멈추지 않게 그 차수를 다음으로 한다
function nextAfterCovered(steps: BoardStep[], covered: BoardStep[], stages: FeatureStage[]): FeatureStage | null {
  const finished = finishedParts(steps, covered)
  const next = nextFeatureStage(
    stages.map((stage) => {
      if (stage.name !== "implementation") return stage
      let part = stage.part!
      while (part < stage.total! && finished.has(part + 1)) part++
      return { ...stage, part }
    }),
  )
  if (next?.name === "implementation" || !stages.some((stage) => stage.name === "implementation") || openImplementationLine(steps, finished)) return next
  const total = implementationTotal(steps, stages)
  for (let part = firstLinedPart(steps, covered); part < total; part++) if (!finished.has(part)) return { name: "implementation", part, total }
  return next
}

// covered 를 끝내도 끝나지 않는 구현 차수가 있는가. 열린 구현 단계 줄이 있거나, 가장 앞 차수(firstLinedPart)부터 전체 수까지 가운데 끝나지 않은 차수가 있다.
// 아직 띄우지 않은 차수는 단계 줄이 없어 줄만 보면 놓친다
function implementationRemains(steps: BoardStep[], covered: BoardStep[], stages: FeatureStage[]): boolean {
  const finished = finishedParts(steps, covered)
  const total = implementationTotal(steps, stages)
  for (let part = firstLinedPart(steps, covered); part <= total; part++) if (!finished.has(part)) return true
  return openImplementationLine(steps, finished)
}

const beyondImplementation = (stage: FeatureStage | null | undefined): boolean => Boolean(stage) && ORDER.indexOf(stage!.name) > ORDER.indexOf("implementation")

type AdvanceLines = { done: number[]; status: "doing" | "done"; lastStage: boolean; add: string | null }

// 남은 구현이 있으면 구현 뒤 단계(verify, docs-consolidate)를 닫지 않는다. 맡은 구현 단계와 다음 줄은 그대로다.
// PR 줄이 있는 항목은 줄이 끝을 정하므로 그대로 둔다
function holdAfterImplementation(item: BoardItem, steps: BoardStep[], covered: BoardStep[], stages: FeatureStage[], plan: AdvanceLines): AdvanceLines {
  // core 는 modules/work-board 를 읽지 않아 PR 줄 칸(`pr-rows`)이 비었는지만 본다
  const rows = item["pr-rows"]
  if ((Array.isArray(rows) && rows.length > 0) || !implementationRemains(steps, covered, stages)) return plan
  const held = new Set(covered.filter((step) => beyondImplementation(featureStageOfLine(step.text))).map((step) => step.number))
  if (held.size === 0) return plan
  return { ...plan, done: plan.done.filter((number) => !held.has(number)), status: "doing", lastStage: false }
}

// 기능 단계 줄(covered, 그 단계 stages)을 끝낼 때의 계획. 끝낼 줄 번호, 더할 다음 단계 줄, 상태다.
// 다음 단계는 다시 묻지 않고 띄우므로 `[auto] 기능 <다음 단계> (앞 사건: #N merge)` 로 더한다. 자동 진행을 끈 저장소만 `[ask]` 로 더한다
// 같은 줄이 이미 있거나 다음 단계를 맡은 열린 줄(openFeatureStageLine)이 있으면 더할 줄은 null 이고 그 줄이 다음 단계다.
// worker PR 머지 반영(featureMergePlan)과 다른 세션 PR 연결(core/feature-link.ts)이 함께 쓴다
export function advanceLines(steps: BoardStep[], covered: BoardStep[], stages: FeatureStage[], from: FollowFrom) {
  const owned = new Set(covered.map((step) => step.number))
  const next = nextAfterCovered(steps, covered, stages)
  const line = next ? `기능 ${featureStageText(next)}` : null
  const add = line && (from.auto ? `[auto] ${line} (앞 사건: ${from.pr ? `#${from.pr} merge` : "보고"})` : `[ask] ${line}`)
  const status: "doing" | "done" = next || steps.some((step) => !step.done && !owned.has(step.number)) ? "doing" : "done"
  return {
    done: covered.filter((step) => !step.done).map((step) => step.number),
    status,
    lastStage: !next,
    // 구현이 남아 있으면 구현 뒤 단계 줄은 더하지 않는다
    add:
      add &&
      !(beyondImplementation(next) && implementationRemains(steps, covered, stages)) &&
      !steps.some((step) => step.text.replace(/^\s*\d+[.)]?\s+/, "") === add) &&
      !openFeatureStageLine(
        steps.filter((step) => !owned.has(step.number)),
        next!,
      )
        ? add
        : null,
  }
}

// 머지 반영이 마지막 구현 단계 줄(`기능 implementation` 의 N/N)과 같은 줄이 맡은 그 뒤 단계를 아직 닫지 않아야 하는가. 구현 PR 이 여럿인데 PR 줄이 없는 기능에서
// 첫 PR 머지가 verify 로 넘기지 않게 한다(요청 137). 닫지 않을 단계 번호와 이유를 돌려주고, 아니면 null 이다.
//   - other-rows: 같은 단계를 맡은 다른 worker 줄이 아직 머지 전이다. 걸린 PR 이 merged-pr 에 없거나, PR 없이 작업 중이다
//   - later-pr: 머지 마무리의 마지막 PR 판정(lib/pr/last-pr.ts 의 judgeLastPr)이 뒤 PR 이 남았다고 했다. laterPr 은 필요할 때만 부른다
// PR 줄이 있는 항목은 줄이 끝을 정하므로 부르는 쪽(lib/board/feature-advance.ts)이 이 판정을 쓰지 않는다
export function implementationHold(
  item: BoardItem,
  steps: BoardStep[],
  source: string | { report: string },
  laterPr: () => boolean = () => false,
): { steps: number[]; reason: "other-rows" | "later-pr" } | null {
  const owner = featureOwner(item, steps, source)
  if (!owner) return null
  const finished = finishedParts(steps, owner.covered)
  const finals = owner.covered.filter((step) => {
    const stage = featureStageOfLine(step.text)
    if (step.done || stage?.name !== "implementation") return false
    // 뒤 차수가 모두 먼저 끝났으면 이 차수가 마지막 구현 단계다
    for (let part = stage.part! + 1; part <= stage.total!; part++) if (!finished.has(part)) return false
    return true
  })
  if (finals.length === 0) return null
  const numbers = finals.map((step) => String(step.number))
  // 같은 줄이 함께 맡은 구현 뒤 단계(verify, docs-consolidate)도 닫지 않는다. 남은 구현을 검증하지 않고 기능이 끝나지 않게 한다
  const after = ORDER.indexOf("implementation")
  const held = owner.covered.filter((step) => !step.done && ORDER.indexOf(featureStageOfLine(step.text)?.name ?? "spec") >= after)
  const merged = prNumbers(item["merged-pr"])
  const waiting = boardWorkerRows(item).some(
    (row) =>
      row !== owner.row &&
      !row["feature-report"] &&
      Boolean(row["feature-steps"]?.split(",").some((number) => numbers.includes(number))) &&
      (row.pr ? String(row.pr) !== source && !merged.has(String(row.pr)) : row.status === "working"),
  )
  if (waiting) return { steps: held.map((step) => step.number), reason: "other-rows" }
  // 다른 차수가 남아 있으면 뒤 PR 은 그 차수의 것이다. 구현 뒤 단계는 featureMergePlan 이 이미 붙잡는다
  return !implementationRemains(steps, owner.covered, owner.stages) && laterPr() ? { steps: held.map((step) => step.number), reason: "later-pr" } : null
}

export function featureMergePlan(item: BoardItem, steps: BoardStep[], source: string | { report: string }, files: string[], auto = true) {
  const owner = featureOwner(item, steps, source)
  if (!owner || owner.stages.length !== owner.owned.size) return null
  const { covered, stages } = owner
  const discover = typeof source === "string" && !item.feature && stages.some((stage) => stage.name === "spec")
  const specs = [...new Set(files.filter((file) => /^docs\/features\/.+\/spec\.md$/.test(file)))]
  return {
    ...holdAfterImplementation(item, steps, covered, stages, advanceLines(steps, covered, stages, { pr: typeof source === "string" ? source : null, auto })),
    // 설계 단계를 끝내는 머지인가. PR 나눔 표를 읽을지 정한다(lib/board/feature-advance.ts)
    design: stages.some((stage) => stage.name === "technical-design"),
    feature: discover && specs.length === 1 ? specs[0].slice(0, -"/spec.md".length) : null,
    featureUnknown: discover && specs.length !== 1,
  }
}
