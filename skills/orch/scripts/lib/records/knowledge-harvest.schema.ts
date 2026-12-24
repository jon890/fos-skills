// store/notes/knowledge-harvest.json 의 형식. 읽고 쓰는 곳은 lib/records/knowledge-harvest.ts 다.
// `orch knowledge moved` 만 쓴다. knowledge/.lock 잠금 안에서 임시 파일을 쓴 뒤 이름을 바꾼다.
// 근거는 docs/features/knowledge/knowledge-harvest/design.md 의 「지식 파일 거두기」 다
import { isObject } from "../../core/json.ts"

export const STORED = {
  path: "store/notes/knowledge-harvest.json",
  summary: "`from-workers/knowledge/` 의 지식 파일마다 후보로 옮겼는지와 옮긴 후보 id 를 적는다.",
  cleanup: "명령이 지우지 않는다.",
}

export type HarvestEntry = {
  // 옮겼다고 표시한 순간의 파일 내용 지문. 지금 내용의 지문과 다르면 옮기지 않은 파일로 본다
  sha256: string
  // 표시한 시각(ISO 8601 UTC)
  at: string
  // 옮긴 후보 id. 옮길 것이 없었으면 빈 목록이고 none 에 이유가 있다
  ids: string[]
  // 옮길 것이 없는 이유. 후보로 옮겼으면 null
  none: string | null
}

export type HarvestRecord = {
  version: 1
  // 열쇠는 from-workers/knowledge/ 기준 상대경로다. 여기 없는 파일은 옮기지 않은 파일이다
  files: Record<string, HarvestEntry>
}

export function emptyHarvestRecord(): HarvestRecord {
  return { version: 1, files: {} }
}

function isEntry(value: unknown): value is HarvestEntry {
  return (
    isObject(value) &&
    typeof value.sha256 === "string" &&
    typeof value.at === "string" &&
    Array.isArray(value.ids) &&
    value.ids.every((id) => typeof id === "string") &&
    (value.none === null || typeof value.none === "string")
  )
}

// 형식이 다르면 던진다. 빈 기록으로 보고 덮으면 이미 옮긴 파일을 다시 옮기라고 알린다
export function parseHarvestRecord(value: unknown): HarvestRecord {
  if (!isObject(value)) throw new Error("옮김 기록이 객체가 아니다")
  const { version, files } = value
  if (version !== 1) throw new Error(`옮김 기록의 version 이 1 이 아니다: ${String(version)}`)
  if (!isObject(files)) throw new Error("옮김 기록의 files 가 객체가 아니다")
  for (const [rel, entry] of Object.entries(files)) if (!isEntry(entry)) throw new Error(`옮김 기록의 항목 꼴이 다르다: ${rel}`)
  return { version: 1, files: files as Record<string, HarvestEntry> }
}
