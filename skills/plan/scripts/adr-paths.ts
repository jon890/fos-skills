// ADR 파일의 이름과 폴더를 경로 글자만으로 가리고, 작성 안내를 켰는지 읽는다.
//
// adr-docs.ts 와 작성 훅(hooks/adr-write.ts)이 함께 쓴다. 훅은 편집마다 돌고 대부분 여기서 끝난다.
// 그래서 이 파일은 다른 파일을 import 하지 않는다. 이름의 꼴은 adr-docs.ts 머리 주석 「ADR 파일」 에 있다.

export type AdrKind = "number" | "prefixed-number" | "date" | "area"
export type AdrName = { kind: AdrKind; id: string; date?: string }

const DATE_NAME = /^ADR-(\d{8})-(.+)\.md$/
const AREA_NAME = /^(ADR-[A-Za-z]+\d+)-.+\.md$/
const PREFIXED_NUMBER_NAME = /^(ADR-\d+)-.+\.md$/
const NUMBER_NAME = /^(\d{3,})-.+\.md$/

export function parseAdrName(name: string): AdrName | null {
  let m = DATE_NAME.exec(name)
  if (m) return { kind: "date", id: `ADR-${m[1]} / ${m[2]}`, date: `ADR-${m[1]}` }
  m = AREA_NAME.exec(name)
  if (m) return { kind: "area", id: m[1] }
  m = PREFIXED_NUMBER_NAME.exec(name)
  if (m) return { kind: "prefixed-number", id: m[1] }
  m = NUMBER_NAME.exec(name)
  if (m) return { kind: "number", id: `ADR-${m[1]}` }
  return null
}

// `*` 는 그 경로 조각 안의 임의 글자다. `.` `+` 같은 글자는 메타가 아니라 그대로 비교한다.
export function matchGlobSegment(name: string, pattern: string): boolean {
  const pieces = pattern.split("*")
  if (pieces.length === 1) return name === pattern
  const head = pieces[0]
  const tail = pieces[pieces.length - 1]
  if (!name.startsWith(head) || !name.endsWith(tail)) return false
  const end = name.length - tail.length
  let from = head.length
  if (from > end) return false
  for (let i = 1; i < pieces.length - 1; i++) {
    const piece = pieces[i]
    if (piece === "") continue
    const at = name.indexOf(piece, from)
    if (at < 0 || at + piece.length > end) return false
    from = at + piece.length
  }
  return true
}

// 주제 폴더는 아직 없어도 된다. 층 수가 같고 `*` 가 그 층과 맞으면 ADR 폴더다
export function dirMatchesAdrGlob(dir: string, glob: string): boolean {
  const parts = (value: string) => value.split("/").filter((part) => part && part !== ".")
  const dirParts = parts(dir)
  const globParts = parts(glob)
  if (dirParts.length !== globParts.length) return false
  // `*` 로 고르는 층은 폴더 펼치기와 같이 점으로 시작하는 이름을 빼 둔다
  return globParts.every((part, i) => {
    if (part.includes("*") && dirParts[i].startsWith(".")) return false
    return matchGlobSegment(dirParts[i], part)
  })
}

// ADR 폴더와 그 하위 폴더에 있는 ADR 인가. path 는 저장소 루트 기준이다
export function inAdrDirs(path: string, globs: string[]): boolean {
  const parts = path.split("/")
  const name = parts.pop() ?? ""
  if (!parseAdrName(name)) return false
  return parts.some((_, i) => globs.some((glob) => dirMatchesAdrGlob(parts.slice(0, i + 1).join("/"), glob)))
}

export const WRITE_GUIDE_ROW = "ADR 작성 안내"

// 칸 전체가 `한다` 일 때만 켠다. 비었거나 `하지 않는다` 면 끄고, 그 밖의 글은 형식 오류라 null 이다
export function writeGuideOn(value: string | null): boolean | null {
  const text = (value ?? "").replace(/`/g, "").trim()
  if (text === "한다") return true
  return text === "" || text === "하지 않는다" ? false : null
}
