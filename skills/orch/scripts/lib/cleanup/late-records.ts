// 작업 폴더를 옮기거나 되돌리는 사이 옛 버전이 .orch 에 만들어 store-gate/late-<시각>/ 으로 치운 기록(lib/layout/folder-move.ts).
// 거기서 시작한 worker 는 지금 기록에 없어 주인 없는 것으로 보인다. 그 기록에 나오는 워크트리와 브랜치는 자동으로 지우지 않는다.
// 설계: docs/features/orch/foreman-folder/design.md 「이동 단계」
//
// 어느 파일의 어느 칸인지 가리지 않고 JSON 안의 모든 글자를 본다. 옛 버전의 형식을 다 알 수 없고, 잘못 남기는 것이 잘못 지우는 것보다 낫다.
// 풀리는 때: 사람이나 에이전트가 기록을 확인하고 late-<시각> 폴더를 치웠을 때다.

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { isObject } from "../../core/json.ts"
import { inside, realPath } from "../fs.ts"
import { orchDir } from "../paths.ts"
import { GATE } from "../usage-mark.ts"

const LATE = /^late-\d+/

function lateFiles(repo: string): string[] {
  const gate = join(orchDir(repo), GATE)
  if (!existsSync(gate)) return []
  return readdirSync(gate)
    .filter((name) => LATE.test(name))
    .flatMap((name) =>
      readdirSync(join(gate, name), { withFileTypes: true, recursive: true })
        .filter((entry) => entry.isFile() && /\.jsonl?$/.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name)),
    )
    .sort()
}

function words(value: unknown): string[] {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(words)
  return isObject(value) ? Object.entries(value).flatMap(([key, one]) => [key, ...words(one)]) : []
}

// 파일에 적힌 글자. 읽지 못하거나 깨졌으면 null 이다
function wordsOf(file: string): string[] | null {
  try {
    const text = readFileSync(file, "utf8")
    const parts = file.endsWith(".jsonl") ? text.split("\n").filter((line) => line.trim() !== "") : [text]
    return parts.flatMap((part) => words(JSON.parse(part)))
  } catch {
    return null
  }
}

// 읽지 못한 기록의 경로. 어느 worker 의 것인지 몰라 있으면 그 저장소에서 아무것도 지우지 않는다(owner-records.ts)
export const brokenLateRecords = (repo: string): string[] => lateFiles(repo).filter((file) => wordsOf(file) === null)

export type LateTarget = { path?: string | null; branch?: string | null }

// 이 워크트리나 브랜치가 치운 기록에 나오면 남길 이유, 아니면 null 이다
export function lateReason(repo: string, { path, branch }: LateTarget): string | null {
  const at = path ? realPath(path) : null
  const named = (word: string): boolean => (branch ? word === branch : false) || (at !== null && isAbsolute(word) && inside(realPath(word), at))
  const file = lateFiles(repo).find((one) => wordsOf(one)?.some(named))
  return file === undefined ? null : `작업 폴더를 옮기는 사이 옛 버전이 띄운 worker 의 것일 수 있다. 기록: ${file}. 확인했으면 그 late 폴더를 치운다`
}
