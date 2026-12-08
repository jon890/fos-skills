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
