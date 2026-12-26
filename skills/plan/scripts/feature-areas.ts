// 기능 문서가 저장소가 정한 영역 폴더에 있는지 검사한다.
//
// adr-docs.ts check 가 부른다. 루트 .claude/plan-overlay.md 에 값이 없으면 아무것도 보지 않는다.
// 값의 형식은 references/monorepo.md 「기능 폴더 검사」가 정한다. 형식이 틀리거나 목록 파일을 읽지 못하면 예외를 던지고,
// adr-docs 가 그 예외를 종료 코드 2 로 낸다.
//
// 기능 폴더 배치
//   행이 없으면 영역 검사를 하지 않는다. `영역` 이면 기능 루트는 docs/features 다.
//   `<폴더> 영역` 이면 그 폴더가 기능 루트다. 폴더는 저장소 루트 기준의 구체적 경로다.
// 기능 영역
//   배치가 영역이면 필요하다. 백틱으로 감싼 이름을 나열하거나, .json 파일 경로 하나만 적는다.
//   JSON 은 ["이름"], { "areas": ["이름"] }, { "areas": [{ "name": "이름" }] }, { "areas": { "이름": "설명" } } 가운데 하나다.
//   이름 옆의 holds 같은 다른 칸과 areas 객체의 값은 설명이라 읽지 않는다.
// 기능 폴더 제외
//   행이 없으면 보지 않는다. 백틱으로 감싼 파일 이름이나 저장소 루트 기준 경로다.
//   슬래시가 없으면 기능 폴더 안 파일의 이름과 맞추고, 있으면 그 경로와 맞춘다.
//
// 배치가 영역일 때 기능 루트 바로 아래를 이렇게 나눈다.
//   파일: 영역 없이 옛 자리에 둔 파일 (FEATURE_FLAT). 폴더를 소개하는 README.md 는 여기와 목록에 있는 영역 바로 아래에서 위반이 아니다.
//   목록에 있는 폴더: 영역이다. 그 바로 아래 파일은 기능 폴더 없이 둔 파일이라 FEATURE_FLAT 이다.
//     그 다음 층(`<영역>/<기능>/`)부터가 기능 폴더다.
//   목록에 없는 폴더: 바로 아래에 파일이 있거나, 그 안 폴더가 tasks 뿐이면 옛 자리의 기능 폴더다 (FEATURE_FLAT).
//     그 밖의 하위 폴더가 있으면 목록에 없는 영역이다 (FEATURE_AREA).
//     tasks 만 기능 폴더의 부속 폴더로 본다. 영역은 기능 폴더를 담으므로 부속 폴더와 구분된다.
// 기능 폴더 제외는 기능 폴더 안의 파일만 본다 (FEATURE_EXCLUDED). 배치가 없으면 기능 루트는 docs/features 이고,
// 그 바로 아래 폴더를 기능 폴더로 본다.
//
// 출력 경로: 폴더 위반은 그 폴더, 파일 위반은 그 파일이다. 줄 번호는 1 이다.
// --changed-since 와 --scope 는 adr-docs 의 다른 위반과 같다. 폴더 위반은 그 아래 파일이 바뀌면 이번 변경이다.
// 기준 커밋에 없던 위반은 파일을 고치지 않았어도 이번 변경이다. --scope 는 위반 경로가 그 경로거나 그 아래일 때만 남긴다.

import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "./io.ts"
import { cell } from "./overlay_values.ts"

export type FeatureViolation = { path: string; line: number; code: string; message: string }

// 칸이나 목록 파일이 틀린 오류다. 지금 트리는 종료 코드 2 가 되고, 기준 커밋에서는 그때 위반이 없는 것으로 본다.
export class FeatureConfigError extends Error {}

const PLAN_OVERLAY = ".claude/plan-overlay.md"
const DEFAULT_ROOT = "docs/features"
const TASKS_DIR = "tasks"
const FOLDER_INTRO = "README.md"
const AREA_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u

type Layout = { root: string; areas: Set<string> }
type Config = { layout: Layout | null; exclude: string[] | null }

export function checkFeatureAreas(root: string): FeatureViolation[] {
  const config = readFeatureConfig(root)
  if (!config) return []
  return findViolations(config, listFiles(root))
}

export function readFeatureConfig(root: string): Config | null {
  let text: string
  try {
    text = readFileSync(join(root, PLAN_OVERLAY), "utf8")
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return null
    throw new FeatureConfigError(`${PLAN_OVERLAY} 을 읽지 못했다`)
  }
  const layoutCell = present(cell(text, "기능 폴더 배치"))
  const areaCell = present(cell(text, "기능 영역"))
  const excludeCell = present(cell(text, "기능 폴더 제외"))
  if (!layoutCell && !areaCell && !excludeCell) return null
  if (areaCell && !layoutCell) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역은 기능 폴더 배치와 함께 적는다`)
  const layout = layoutCell ? { root: parseLayout(layoutCell), areas: new Set(areaCell ? parseAreas(root, areaCell) : []) } : null
  if (layout && layout.areas.size === 0) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 폴더 배치가 영역이면 기능 영역이 필요하다`)
  const exclude = excludeCell ? parseExclude(excludeCell) : null
  return { layout, exclude }
}

function present(value: string | null): string | null {
  const text = value?.trim()
  return text ? text : null
}

function parseLayout(raw: string): string {
  const stripped = raw.replace(/`/g, "").trim()
  if (stripped === "영역") return DEFAULT_ROOT
  const match = /^`([^`]+)`\s+영역$/.exec(raw.trim())
  if (!match) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 폴더 배치는 \`영역\` 또는 \`<폴더>\` 영역 으로 적는다: ${raw.trim()}`)
  const dir = match[1].trim().replace(/\/+$/, "")
  if (!isRepoPath(dir)) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 폴더 배치는 저장소 루트 아래 폴더를 적는다: ${dir}`)
  return dir
}

function parseAreas(root: string, raw: string): string[] {
  const found = backtickCodes(raw, "기능 영역")
  if (found.length === 1 && (found[0].includes("/") || found[0].endsWith(".json"))) {
    if (!found[0].endsWith(".json")) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 파일은 .json 경로다: ${found[0]}`)
    return readAreaFile(root, found[0])
  }
  return uniqueNames(found)
}

function parseExclude(raw: string): string[] {
  const found = backtickCodes(raw, "기능 폴더 제외")
  const seen = new Set<string>()
  for (const token of found) {
    if (!isRepoPath(token) || token.endsWith("/")) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 폴더 제외는 저장소 루트 아래 파일 이름이나 경로다: ${token}`)
    if (seen.has(token)) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 폴더 제외가 중복이다: ${token}`)
    seen.add(token)
  }
  return found
}

function backtickCodes(raw: string, label: string): string[] {
  const text = raw.trim()
  const found = [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim()).filter((code) => code !== "")
  const rest = text.replace(/`[^`]*`/g, "").trim()
  if (found.length === 0 || rest !== "") throw new FeatureConfigError(`${PLAN_OVERLAY} 의 ${label}은 백틱으로 감싸 적는다: ${text}`)
  return found
}

function readAreaFile(root: string, rel: string): string[] {
  if (!isRepoPath(rel)) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 파일은 저장소 루트 아래를 가리킨다: ${rel}`)
  let text: string
  try {
    text = readFileSync(join(root, rel), "utf8")
  } catch {
    throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 파일을 읽지 못했다: ${rel}`)
  }
  let data: unknown
  try {
    data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 파일이 JSON 이 아니다: ${rel}`)
  }
  const list = areaList(data)
  if (!list) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 파일이 이름 목록이 아니다: ${rel}`)
  const names = list.map((item, index) => {
    if (typeof item === "string") return item.trim()
    if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as { name?: unknown }).name === "string") {
      return (item as { name: string }).name.trim()
    }
    throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 이름 ${index + 1}번째가 문자나 name 칸이 아니다: ${rel}`)
  })
  return uniqueNames(names)
}

function areaList(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const areas = (data as { areas?: unknown }).areas
  if (Array.isArray(areas)) return areas
  return areas && typeof areas === "object" ? Object.keys(areas) : null
}

function uniqueNames(names: string[]): string[] {
  if (names.length === 0) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 목록이 비어 있다`)
  const seen = new Set<string>()
  for (const name of names) {
    if (!AREA_NAME.test(name)) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 이름이 아니다: ${name}`)
    if (seen.has(name)) throw new FeatureConfigError(`${PLAN_OVERLAY} 의 기능 영역 이름이 중복이다: ${name}`)
    seen.add(name)
  }
  return names
}

function isRepoPath(path: string) {
  if (!path || path.startsWith("/") || path.includes("\\")) return false
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
}

function git(root: string, args: string[]) {
  const done = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (done.error || done.status !== 0) return null
  return done.stdout ?? ""
}

function isFile(path: string) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function listFiles(root: string): string[] {
  const listed = git(root, ["ls-files", "-co", "--exclude-standard", "-z"])
  if (listed === null) throw new Error("git ls-files 를 읽지 못했다")
  // 색인에 남은 삭제 파일은 작업 폴더에 없다. adr-docs 의 loadRepo 와 같이 있는 파일만 본다.
  return [...new Set(listed.split("\0").filter((path) => path !== "" && isFile(join(root, path))))].sort()
}

type Group = { direct: string[]; childDirs: Set<string>; nested: string[] }

function findViolations(config: Config, files: string[]): FeatureViolation[] {
  const featureRoot = config.layout?.root ?? DEFAULT_ROOT
  const prefix = `${featureRoot}/`
  const groups = new Map<string, Group>()
  const rootFiles: string[] = []
  for (const path of files) {
    if (!path.startsWith(prefix)) continue
    const parts = path.slice(prefix.length).split("/")
    if (parts.length === 1) {
      rootFiles.push(path)
      continue
    }
    const top = parts[0]
    let group = groups.get(top)
    if (!group) {
      group = { direct: [], childDirs: new Set(), nested: [] }
      groups.set(top, group)
    }
    if (parts.length === 2) group.direct.push(path)
    else {
      group.childDirs.add(parts[1])
      group.nested.push(path)
    }
  }

  const violations: FeatureViolation[] = []
  const areas = config.layout?.areas
  if (areas) {
    for (const path of rootFiles.filter(needsFeatureFolder)) violations.push(flat(path, "영역 없이 옛 자리에 둔 파일이다"))
  }
  for (const [name, group] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const top = `${featureRoot}/${name}`
    const known = areas?.has(name) ?? false
    const nonTask = [...group.childDirs].filter((dir) => dir !== TASKS_DIR)
    const unknownArea = Boolean(areas) && !known && group.direct.length === 0 && nonTask.length > 0
    if (areas && known) {
      for (const path of group.direct.filter(needsFeatureFolder).sort()) violations.push(flat(path, "기능 폴더 없이 영역 바로 아래에 둔 파일이다"))
    } else if (unknownArea) {
      violations.push({ path: top, line: 1, code: "FEATURE_AREA", message: "목록에 없는 영역 폴더다" })
    } else if (areas) {
      violations.push({ path: top, line: 1, code: "FEATURE_FLAT", message: "영역 없이 옛 자리에 둔 기능 폴더다" })
    }
    if (!config.exclude) continue
    // 알려진 영역과 목록에 없는 영역은 <영역>/<기능>/ 부터 기능 폴더다. 옛 자리와 배치를 끈 저장소는 첫 폴더가 기능 폴더다.
    const inside = areas && (known || unknownArea) ? group.nested : [...group.direct, ...group.nested]
    for (const path of inside.sort()) {
      if (excluded(path, config.exclude)) violations.push({ path, line: 1, code: "FEATURE_EXCLUDED", message: "기능 폴더에 두지 않기로 한 파일이다" })
    }
  }
  violations.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.code < b.code ? -1 : 1))
  return violations
}

// 기능 루트나 영역 바로 아래 파일에만 쓴다
function needsFeatureFolder(path: string) {
  return path.slice(path.lastIndexOf("/") + 1) !== FOLDER_INTRO
}

function flat(path: string, message: string): FeatureViolation {
  return { path, line: 1, code: "FEATURE_FLAT", message }
}

function excluded(path: string, rules: string[]) {
  const base = path.slice(path.lastIndexOf("/") + 1)
  return rules.some((rule) => (rule.includes("/") ? path === rule : base === rule))
}
