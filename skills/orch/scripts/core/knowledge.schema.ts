// knowledge/<적은 날>-<해시>.md 의 형식. 규칙과 글을 만드는 함수는 core/knowledge.ts, 파일을 쓰는 곳은 lib/records/knowledge.ts, 읽는 곳은 lib/records/knowledge-read.ts 다.
// 명령마다의 처리 표시(store/notes/knowledge.json)는 lib/records/knowledge-state.schema.ts 가 따로 정의한다.
//
// 후보 하나가 파일 하나다. `orch knowledge add` 가 만들거나 같은 후보에 사실 줄을 더하고 `orch knowledge set` 이 상태를 고친다. 고치는 길은 모두 knowledge/.lock 잠금 안에서 쓴다.
// 이름은 `<적은 날>-<층과 정규화한 주제의 sha256 앞 8자>.md` 이고 확장자를 뗀 것이 id 다. 같은 이름이 있으면 `-2`, `-3` 을 붙인다. 보낸 주제를 같은 날 다시 적을 때다(core/knowledge.ts 의 idBase, freeId).
// 첫 줄이 `---` 이고 다음 `---` 줄까지가 머리다. 머리의 한 줄은 `<칸>: <값>` 이고 칸은 FIELDS 다. 모르는 칸은 읽지 않고 고칠 때도 그대로 둔다(공부 후보와 같다).
// 머리 뒤 본문은 사실 줄(Fact) 목록이다. 메모는 사실 줄 아래에 `  - 메모: <글>` 들여쓴 줄로 남긴다

export const STORED = {
  path: "knowledge/<적은 날>-<해시>.md",
  summary: "맥락 문서에 넣을 지식 후보 하나를 주제, 상태, 출처가 붙은 사실과 함께 적는다.",
  cleanup: "명령이 지우지 않는다.",
}

export const FIELDS = ["종류", "층", "주제", "상태", "적은 날", "겹침", "원본 문서", "고칠 쪽", "이전"] as const
export type Field = (typeof FIELDS)[number]

export const KINDS = ["새 사실", "기존 쪽 고침", "저장소 문서"] as const
export type Kind = (typeof KINDS)[number]

// 상태 칸의 첫 낱말이 상태다. `보류`, `후보`, `보냄: R<번호> <날짜>`, `보냄: 직접 <날짜>`, `넘김: <PR 주소>`, `뺌: <이유>`
export const STATUSES = ["보류", "후보", "보냄", "넘김", "뺌"] as const
export type Status = (typeof STATUSES)[number]

// 사실 줄의 구분자. 입력 칸에 있으면 줄을 다시 나눌 수 없어 받지 않는다
export const SEPARATOR = " | "
export const NO_SOURCE = "없음"

export type Candidate = {
  id: string
  // 파일의 모든 줄. 고칠 때 모르는 줄을 그대로 두려고 남긴다
  lines: string[]
  // 머리 칸의 줄 번호(0부터). 없는 칸은 빠진다
  at: Partial<Record<Field, number>>
  values: Partial<Record<Field, string>>
  // 머리를 닫는 `---` 의 줄 번호
  end: number
  // 아는 낱말로 시작하지 않으면 null 이다. 상태를 모르는 파일이라 같은 후보 판정과 열린 후보에 들지 않는다
  status: Status | null
}

// 본문의 한 줄. `- <적은 날> <사실> | 출처: <출처 또는 없음> | 적은 곳: <적은 곳>` 으로 쓴다(core/knowledge.ts 의 factLine)
export type Fact = { date: string; fact: string; source: string; from: string }

export function statusOf(value: string): Status | null {
  for (const status of STATUSES) {
    if (value === status || new RegExp(`^${status}(?=[\\s:：])`).test(value)) return status
  }
  return null
}

// 머리가 없으면 null 이다
export function parse(text: string, id: string): Candidate | null {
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
  return { id, lines, at, values, end, status: statusOf(values["상태"] ?? "") }
}
