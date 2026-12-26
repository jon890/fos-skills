// feedback/<slug>.md 의 형식. 쓰는 곳은 feedback/feedback-candidates.ts 와 lib/records/knowledge.ts, 읽고 글을 만드는 곳은 lib/records/feedback.ts 다.
//
// 후보 하나가 파일 하나다. `orch feedback add` 가 만들고 `orch feedback set` 이 상태를 고친다.
// 첫 줄이 `## <제목>` 이고 그 아래에 `- <칸>: <값>` 줄이 FIELDS 순서로 하나씩 있다. 다른 줄은 없고, 값은 한 줄이며 비우지 않는다.
// 옛 파일에는 `대상` 줄이 없을 수 있다. 이 꼴이 아닌 파일은 옛 메모로 보고 lib/records/feedback.ts 의 parseLegacy 가 옮길 값을 뽑는다

export const STORED = {
  path: "feedback/<slug>.md",
  summary: "스킬과 도구의 개선 후보 하나를 근거, 판단, 상태와 함께 적는다.",
  cleanup:
    "`orch feedback notify` 가 반영, 기각 결과를 원래 저장소에 알린 뒤 휴지통(`~/.Trash/orch-feedback/`)으로 옮긴다. 대상이 `이 저장소` 인 후보는 기각했거나 채택한 PR 이 머지됐으면 `orch cleanup sweep` 이 같은 휴지통으로 옮긴다.",
}

export const FIELDS = ["스킬", "대상", "상황", "문제", "바라는 기능", "근거", "판단", "상태"] as const
export type Field = (typeof FIELDS)[number]

// 새로 적을 때 고르는 `대상`. 옛 파일과 옮긴 메모에는 `확인 필요` 도 있다
export const TARGETS = ["core 스킬", "이 저장소"] as const

export function isTarget(value: string): boolean {
  return [...TARGETS, "확인 필요"].includes(value as (typeof TARGETS)[number])
}

export type Candidate = {
  title: string
  values: Record<Field, string>
  // 파일의 원문
  text: string
  file: string
  slug: string
}

// 상태는 `후보`, `채택 #<PR>`, `반영됨 #<PR> (<글>)`, `기각(<이유>)` 가운데 하나다. `보류(<이유>)` 는 옛 파일에서 읽기만 하고 새로 쓰지 않는다
export function validStatus(value: string): boolean {
  if (value === "후보" || /^채택 #[1-9]\d*$/.test(value) || /^반영됨 #[1-9]\d* \([^()]+\)$/.test(value)) return true
  const reason = /^(?:기각|보류)\((.*)\)$/.exec(value)?.[1]
  return reason !== undefined && reason.trim() !== ""
}

// 줄 수, 칸의 순서, 대상, 상태 가운데 하나라도 다르면 null 이다. `대상` 줄이 없는 옛 파일은 `확인 필요` 로 읽는다
export function parse(text: string, file = "", slug = ""): Candidate | null {
  const lines = text.trimEnd().split(/\r?\n/)
  const fields = lines.length === FIELDS.length ? FIELDS.filter((field) => field !== "대상") : FIELDS
  if (lines.length !== fields.length + 1 || !lines[0].startsWith("## ") || !lines[0].slice(3).trim()) return null
  const values = {} as Record<Field, string>
  for (const [i, field] of fields.entries()) {
    const prefix = `- ${field}: `
    if (!lines[i + 1].startsWith(prefix) || !lines[i + 1].slice(prefix.length).trim()) return null
    values[field] = lines[i + 1].slice(prefix.length).trim()
  }
  if (!values.대상) {
    const ordered = { 스킬: values.스킬, 대상: "확인 필요" } as Record<Field, string>
    for (const field of FIELDS) if (field !== "스킬" && field !== "대상") ordered[field] = values[field]
    Object.assign(values, ordered)
    // 기존 파일의 값 순서는 호출자가 아닌 출력 함수가 FIELDS를 따른다.
  }
  if (!isTarget(values.대상)) return null
  if (!validStatus(values.상태)) return null
  return { title: lines[0].slice(3), values, text, file, slug }
}
