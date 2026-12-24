// study/<slug>.md 의 형식. 쓰는 곳은 study/study-candidates.ts, 읽고 글을 만드는 곳은 lib/records/study.ts 다.
//
// 후보 하나가 파일 하나다. slug 는 영문 소문자, 숫자, 하이픈이다(lib/records/study.ts 의 SLUG).
// 첫 줄이 `---` 이고 다음 `---` 줄까지가 머리다. 머리의 한 줄은 `<칸>: <값>` 이고 칸은 FIELDS 다.
// 값은 한 줄이다. 모르는 칸과 머리 뒤의 본문(자유 메모)은 읽지 않고 고칠 때도 그대로 둔다.
// `orch study` 의 add, set, migrate 는 study/.lock 잠금 안에서 읽고 쓴다

export const STORED = {
  path: "study/<slug>.md",
  summary: "사용자가 나중에 공부하거나 글로 쓸 후보 하나를 상태와 함께 적는다.",
  cleanup: "명령이 지우지 않는다.",
}

export const FIELDS = ["주제", "질문", "생긴 곳", "참고", "상태", "적은 날"] as const
export type Field = (typeof FIELDS)[number]

// 상태 칸은 `후보`, `리뷰함: <이유>`, `뺌: <이유>`, `글 씀: <글 경로>` 가운데 하나다. 첫머리의 낱말이 상태이고 `:` 뒤가 메모다.
// 바꿀 수 있는 차례는 lib/records/study.ts 의 NEXT 가 정한다
export const STATUSES = ["후보", "리뷰함", "뺌", "글 씀"] as const
export type Status = (typeof STATUSES)[number]

export type Candidate = {
  slug: string
  file: string
  // 파일의 모든 줄. 고칠 때 모르는 줄을 그대로 두려고 남긴다
  lines: string[]
  // 머리 칸의 줄 번호(0부터). 없는 칸은 빠진다
  at: Partial<Record<Field, number>>
  values: Partial<Record<Field, string>>
  // 머리를 닫는 `---` 의 줄 번호
  end: number
  // 첫머리가 네 낱말 가운데 어느 것도 아니면 null 이다. 상태를 모르는 파일이라 열린 후보로 세지 않는다
  status: Status | null
}

export function statusOf(value: string): Status | null {
  for (const status of STATUSES) {
    if (value === status || new RegExp(`^${status}(?=[\\s:：(])`).test(value)) return status
  }
  return null
}

// 머리가 없으면 null 이다
export function parse(text: string, file: string, slug: string): Candidate | null {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return null
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---")
  if (end < 0) return null
  const at: Partial<Record<Field, number>> = {}
  const values: Partial<Record<Field, string>> = {}
  for (let i = 1; i < end; i++) {
    const m = /^([^:]+):(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1].trim() as Field
    if (!(FIELDS as readonly string[]).includes(key) || key in at) continue
    at[key] = i
    values[key] = m[2].trim()
  }
  return { slug, file, lines, at, values, end, status: statusOf(values["상태"] ?? "") }
}
