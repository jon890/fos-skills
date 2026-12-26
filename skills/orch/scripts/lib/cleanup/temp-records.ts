// `orch worktree temp-add` 로 만든 임시 워크트리의 생성 기록과 표식. 설계: docs/features/orch/orphan-cleanup/design.md 의 「만드는 명령과 기록」.
//
// 워크트리 자리: <주 checkout>/worktrees/<주 checkout 폴더 이름>/temp-<이름>. 워크트리에서 불러도 주 checkout 기준이다.
// 기록 자리: store/workers/temp-worktrees/<이름>.json. 형식은 temp-worktrees.schema.ts 가 정의한다.
// 표식 자리: 그 워크트리의 git 폴더(<공용 git 폴더>/worktrees/<이름>)의 orch-temp-worktree. 기록의 marker 와 같은 값이다.
//     워크트리를 지우면 함께 사라지고, 워크트리나 저장소를 옮겨도 남는다. 그래서 기록이 어느 워크트리의 것인지는 경로가 아니라 표식으로 안다.
//
// 읽지 못한 것과 없는 것을 나눈다. 표식을 읽지 못하면 던지고, 기록은 broken 으로 낸다.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { writeFileAtomic } from "../../../../../modules/kit/atomic-write.ts"
import { namesIn, realPath, savedText } from "../fs.ts"
import { git, mainCheckout } from "../git.ts"
import { oneLine } from "../output.ts"
import { stateFile, type StateFile } from "../state-layout.ts"
import { parseTempRecord, type TempRecord } from "./temp-worktrees.schema.ts"
import { verifyName } from "./verify-records.ts"

const DIR = "temp-worktrees"
const PREFIX = "temp-"
export const MARKER_FILE = "orch-temp-worktree"

// 기록과 폴더에 쓸 이름. 앞의 `temp-` 하나를 떼어 이름마다 폴더가 하나가 되게 한다(`x` 와 `temp-x` 는 같은 것이다). 쓸 수 없으면 이유다
export function tempName(given: string): { name: string } | { problem: string } {
  const name = given.startsWith(PREFIX) ? given.slice(PREFIX.length) : given
  const problem = verifyName(name)
  return problem ? { problem } : { name }
}

export function tempPath(repo: string, name: string): string {
  const main = mainCheckout(repo)
  return join(main, "worktrees", basename(main), `${PREFIX}${name}`)
}

function fileOf(repo: string, name: string): StateFile {
  return stateFile(repo, DIR, `${name}.json`)
}

export function writeTempRecord(repo: string, record: TempRecord): void {
  fileOf(repo, record.name).write((file) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, `${JSON.stringify({ ...record, path: realPath(record.path) })}\n`)
  })
}

// 그 이름의 기록. 파일이 없으면 none, 있는데 읽지 못하거나 형식이 다르면 broken 이다
export function readTempRecord(repo: string, name: string): TempRecord | "none" | "broken" {
  const file = fileOf(repo, name)
  return file.read(() => {
    try {
      const text = savedText(file)
      return text === null ? "none" : (parseTempRecord(JSON.parse(text)) ?? "broken")
    } catch {
      return "broken"
    }
  })
}

export function dropTempRecord(repo: string, name: string): void {
  fileOf(repo, name).read((file) => rmSync(file, { force: true }))
}

// 기록 파일의 이름들. 폴더가 없으면 빈 목록이고, 읽지 못하면 던진다
function recordNames(repo: string): string[] {
  return stateFile(repo, DIR).read((path) => {
    try {
      return readdirSync(path)
        .filter((file) => file.endsWith(".json"))
        .map((file) => file.slice(0, -".json".length))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
  })
}

// 읽을 수 있는 기록 모두
export function tempRecords(repo: string): TempRecord[] {
  return namesIn(stateFile(repo, DIR))
    .filter((file) => file.endsWith(".json"))
    .sort()
    .flatMap((file) => {
      const record = readTempRecord(repo, file.slice(0, -".json".length))
      return typeof record === "string" ? [] : [record]
    })
}

function gitFolder(repo: string, args: string[]): string {
  const found = git(repo, ["rev-parse", ...args])
  const folder = found.stdout.trim()
  if (found.code !== 0 || !folder) throw new Error(`git 폴더를 찾지 못했다: ${found.stderr.trim()}`)
  return folder
}

function markerIn(folder: string): string | null {
  try {
    return readFileSync(join(folder, MARKER_FILE), "utf8").trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export function writeMarker(worktree: string, marker: string): void {
  writeFileSync(join(gitFolder(worktree, ["--absolute-git-dir"]), MARKER_FILE), `${marker}\n`, { flag: "wx" })
}

// 저장소에 등록된 워크트리의 표식 모두. 폴더가 사라지고 등록만 남은 것도 든다
export function registeredMarkers(repo: string): Set<string> {
  const root = join(gitFolder(repo, ["--path-format=absolute", "--git-common-dir"]), "worktrees")
  let names: string[]
  try {
    names = readdirSync(root)
  } catch (error) {
    // 연결 워크트리가 하나도 없으면 이 폴더가 없다
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set()
    throw error
  }
  return new Set(names.flatMap((name) => markerIn(join(root, name)) ?? []))
}

// 생성 기록이 있는지 모른다. stuck 이면 기다려도 풀리지 않아 사람이 보고 버려야 한다
export type RecordProblem = { why: string; stuck: boolean }

// 그 워크트리의 생성 기록. 표식이 없으면 이 명령으로 만든 것이 아니거나 그 자리에 다시 만든 것이라 none 이다.
// 표식은 있는데 값이 맞는 기록이 없거나 표식을 읽지 못하면 이유를 낸다. 기록이 없는 것으로 보고 지우면 안 된다
export function tempRecordAt(repo: string, worktree: string): TempRecord | "none" | RecordProblem {
  let marker: string | null
  try {
    marker = markerIn(gitFolder(worktree, ["--absolute-git-dir"]))
  } catch (error) {
    return { why: `임시 워크트리의 표식을 읽지 못했다: ${oneLine((error as Error).message, 300)}`, stuck: false }
  }
  if (marker === null) return "none"
  const found = tempRecords(repo).find((record) => record.marker === marker)
  if (found) return found
  let broken: string[]
  try {
    broken = recordNames(repo)
      .filter((name) => readTempRecord(repo, name) === "broken")
      .map((name) => {
        // 형식이 깨진 것이 아니라 지금 읽지 못하는 것이면 던진다. 권한이나 입출력 오류는 풀릴 수 있어 버리게 하지 않는다
        savedText(fileOf(repo, name))
        return `${fileOf(repo, name)}`
      })
  } catch (error) {
    return { why: `생성 기록을 읽지 못했다: ${oneLine((error as Error).message, 300)}`, stuck: false }
  }
  return { why: broken.length ? `읽지 못하는 생성 기록이 있다: ${broken.join(", ")}` : "temp-add 의 표식만 있고 생성 기록이 없다", stuck: true }
}

// 같은 이름으로 다시 만들며 옛 기록을 덮어써도 되는지. 안 되면 이유다. 폴더와 git 등록이 모두 없는 것은 부르는 쪽이 먼저 본다.
// 워크트리나 저장소를 옮겼으면 원래 자리는 비었어도 그 기록을 쓰는 워크트리가 있다. 깨진 기록은 표식을 읽지 못하므로, 짝이 되는 기록이 없는 표식이 하나라도 있으면 그 기록의 것일 수 있다고 본다
export function recordInUse(repo: string, name: string): string | null {
  const record = readTempRecord(repo, name)
  if (record === "none") return null
  const markers = registeredMarkers(repo)
  if (record !== "broken") return markers.has(record.marker) ? "이 이름의 기록을 쓰는 워크트리가 다른 자리에 있다" : null
  const known = new Set(tempRecords(repo).map((one) => one.marker))
  return [...markers].some((marker) => !known.has(marker)) ? "이 이름의 기록이 깨졌고, 그 기록의 것일 수 있는 워크트리가 있다" : null
}
