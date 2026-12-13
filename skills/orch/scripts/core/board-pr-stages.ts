// pr 칸의 번호를 읽는다. `#492 (v2)`의 버전처럼 글자에 붙은 숫자는 건너뛴다.
export function prNumbers(field: unknown): Set<string> {
  const text = !field ? '' : typeof field === 'string' ? field : JSON.stringify(field)
  return new Set([...text.matchAll(/(?<![\p{L}\p{N}_])#?(\d+)(?![\p{L}\p{N}_])/gu)].map((m) => m[1]))
}

export const STAGE_KINDS = ['pr', 'merge', 'deploy', 'release'] as const
export type StageKind = (typeof STAGE_KINDS)[number]
export type Stages = Partial<Record<StageKind, number>>
const STAGES = /^\s*(?:(?:pr|merge|deploy|release)=\d+)(?:\s*,\s*(?:pr|merge|deploy|release)=\d+)*\s*$/

// 항목이나 워커의 stages 칸을 읽는다. 없거나 형식이 틀리면 null이다.
export function stagesOf({ stages: value }: { stages?: unknown } | Record<string, unknown>): Stages | null {
  if (typeof value !== 'string' || !STAGES.test(value)) return null
  const stages: Stages = {}
  for (const part of value.split(',')) {
    const [kind, number] = part.trim().split('=')
    stages[kind as StageKind] = Number(number)
  }
  return stages
}

// ---- 보드 마일스톤 단계 줄(milestones.ts 머리 주석의 「단계 정의」) ----

export type MilestoneStep = { kind: StageKind | null; text: string }

// board.steps 가 없을 때의 단계. PR 이 열려도 끝나지 않고 머지 때 끝난다
export const DEFAULT_STEPS: readonly MilestoneStep[] = [
  { kind: 'merge', text: 'PR 머지' },
]
// DEFAULT_STEPS 를 board.steps 의 꼴(`[merge] PR 머지`)로 쓴 것. 설정 검사표가 기본값으로 보여 준다
export const DEFAULT_STEP_LINES: readonly string[] = DEFAULT_STEPS.map((step) => (step.kind ? `[${step.kind}] ${step.text}` : step.text))

const TAG = /^\s*\[([A-Za-z]+)\]\s*/

function isKind(value: string): value is StageKind {
  return (STAGE_KINDS as readonly string[]).includes(value)
}

// 단계 정의 한 줄. 모르는 꼬리표나 빈 본문은 Error 다
export function parseStep(line: string): MilestoneStep {
  const tag = TAG.exec(line)
  const text = line.replace(TAG, '').trim()
  if (!text) throw new Error(`보드 단계의 본문이 비었다: ${line}`)
  if (!tag) return { kind: null, text }
  const kind = tag[1].toLowerCase()
  if (!isKind(kind)) throw new Error(`보드 단계의 꼬리표는 ${STAGE_KINDS.map((k) => `[${k}]`).join(', ')} 중 하나다: ${line}`)
  return { kind, text }
}

// 단계 정의 목록. 같은 꼬리표가 둘이면 Error 다
export function parseSteps(lines: string[]): MilestoneStep[] {
  const steps = lines.map(parseStep)
  const kinds = steps.flatMap((step) => (step.kind ? [step.kind] : []))
  const twice = kinds.find((kind, i) => kinds.indexOf(kind) !== i)
  if (twice) throw new Error(`보드 단계의 꼬리표 [${twice}] 가 둘이다`)
  return steps
}
