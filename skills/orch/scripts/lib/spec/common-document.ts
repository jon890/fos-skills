// worker 가 읽는 공통 지시서를 만든다. 틀(templates/spec-common.md), 저장소 값(worker.common 설정), 저장소 파일(specs/spec-common.md)을 합친다.
// 파일을 쓰지 않는다. 띄우기, 정리(common-migrate), 검사(common-check), lint 가 같은 함수를 부른다.
// 설계: docs/features/orch/common-rules-from-skill/design.md 의 「저장소 값」, 「저장소 파일」, 「합치기」.
import { existsSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { COMMON_VALUES } from "../../core/config-keys.ts"
import type { CommonValueName, CommonValues } from "../../core/config-keys.ts"
import { readKeys } from "../../core/config-zone.ts"
import { lineKinds } from "../../../../../modules/kit/code-fence.ts"
import { bundleRoot } from "../bundle.ts"
import { ConfigError, loadConfig } from "../config.ts"
import type { Config } from "../config.ts"
import { defaultBase, git, mainCheckout } from "../git.ts"
import { trackedFile, expandUser } from "../paths.ts"
import { shQuote } from "../py.ts"
import { CONDITIONAL_RULES, nameIssues, outsideFences, splitRuleLines, topItems } from "./common-rules.ts"
import { readSpecFrontmatter } from "./spec-frontmatter.ts"
import { livePath, livePathOr } from "../folder-paths.ts"

export const COMMON_FILE = "spec-common.md"
const OWN_MARK = /^\uFEFF?<!--\s*orch-common:\s*own\b/
const SLOT = /\{\{([A-Z_]+)\}\}/g

// ---- 저장소 파일 ------------------------------------------------------------------------------------------------

// 저장소 파일의 자리. finish.specs_dir 가 있으면 그 폴더다(주 checkout 기준)
export function commonFile(repo: string, config?: Config): string {
  const dir = (config ?? loadConfig(repo)).finish?.specs_dir
  return typeof dir === "string" && dir ? livePath(join(resolve(mainCheckout(repo), dir), COMMON_FILE)) : trackedFile(repo, join("specs", COMMON_FILE))
}

// 지시서가 가리키는 공통 지시서. 옛 형식은 지시서와 같은 폴더의 파일이다. 상대 경로는 저장소 루트, 지시서 폴더 순으로 찾는다
export function commonRefOf(spec: string, repo: string): string {
  const dir = dirname(resolve(spec))
  const document = readSpecFrontmatter(readFileSync(spec, "utf8"))
  if (document.format !== "frontmatter") return join(dir, COMMON_FILE)
  const ref = expandUser(document.meta.common)
  if (isAbsolute(ref)) return livePath(ref)
  const candidates = [livePath(join(mainCheckout(repo), ref)), livePath(join(dir, ref))]
  return candidates.find((file) => existsSync(file)) ?? candidates[0]
}

// 정리 표시. 바꾸는 날 저장소 파일의 경로를 받은 채 돌던 worker 가 다시 열면 이 줄을 따라간다
export function ownMark(original?: string): string {
  const fallback = original ? ` 읽고, 그 파일이 없으면 보관한 원본 ${original} 를 읽는다` : " 읽는다"
  return `<!-- orch-common: own. 이 파일은 저장소 고유 규칙만 갖는다. worker 는 워크트리의 .orch/worker-specs/${COMMON_FILE} 를${fallback} -->`
}

export const isOwn = (text: string): boolean => OWN_MARK.test(text)

// 정리 표시가 가리키는 보관한 원본
export function keptOriginal(text: string): string | null {
  return isOwn(text) ? livePathOr(/보관한 원본 (.+?) 를 읽는다 -->/.exec(splitRuleLines(text)[0])?.[1] ?? null) : null
}

export type CommonState = "own" | "absent" | "copy"
export const commonState = (text: string | null): CommonState => (text === null ? "absent" : isOwn(text) ? "own" : "copy")

export function readMaybe(file: string): string | null {
  try {
    return readFileSync(file, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

export function commonTemplate(): string {
  return readFileSync(process.env.SPEC_TEMPLATE || join(bundleRoot(), "templates", COMMON_FILE), "utf8")
}

// ---- 값 ---------------------------------------------------------------------------------------------------------

const READ_FIRST_FILES = ["README.md", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "docs/contributing.md"]

export function trackedFiles(top: string): string[] {
  const done = git(top, ["ls-files", "-z"])
  return done.code === 0 ? done.stdout.split("\0").filter((file) => file) : []
}

// 기본값이 있는 값. verify_command 와 format_command 는 기본값이 없어 빠진 값으로 알린다
export function valueDefaults(tracked: string[]): CommonValues {
  const guides = READ_FIRST_FILES.filter((file) => tracked.includes(file)).map((file) => `\`${file}\``)
  return {
    read_first: guides.length ? guides.join(", ") : "저장소의 안내 문서",
    commit_format: "저장소 `git log` 관례의",
    pr_format: "저장소의 PR 템플릿(없으면 배경, 변경, 확인, 남은 범위 절을 두는 본문)",
    design_dir: "docs/features/<기능>/",
    remote_access: "서버 원격 접속은 하지 않는다. 필요하면 `orch worker ask` 로 코디네이터에게 맡긴다.",
  }
}

export type MissingValue = { name: string; fix: string }
export type SlotValues = Readonly<Record<string, string | false | null>>

// 빠진 값을 채우는 방법
function missingValue(slot: string, repo: string): MissingValue {
  const at = ` --repo ${shQuote(repo)}`
  if (slot === "BASE") return { name: "finish.base_branch", fix: `git remote set-head origin --auto 또는 orch config set finish.base_branch "<브랜치>"${at}` }
  const name = (Object.keys(COMMON_VALUES) as CommonValueName[]).find((key) => COMMON_VALUES[key] === slot) ?? slot
  return { name, fix: `orch config set worker.common.${name} "<값>"${at}. 해당 없으면 orch config set worker.common.${name} false --json${at}` }
}

export const missingText = (missing: readonly MissingValue[]): string[] => missing.map(({ name, fix }) => `빠진 값 ${name}: ${fix}`)

// 틀의 칸마다 채울 값. null 은 빠진 값, false 는 해당 없음이다
export function slotValues(repo: string, config: Config, common: CommonValues = readKeys(config, "worker", ["common"]).common): SlotValues {
  const main = mainCheckout(repo)
  const base = defaultBase(main) ?? config.finish?.base_branch
  const values = { ...valueDefaults(common.read_first === undefined ? trackedFiles(main) : []), ...common }
  return {
    REPO: main,
    BASE: typeof base === "string" && base ? base : null,
    ...Object.fromEntries((Object.keys(COMMON_VALUES) as CommonValueName[]).map((name) => [COMMON_VALUES[name], values[name] ?? null])),
  }
}

// 틀이 만든 「먼저 읽을 문서」 줄에서 저장소 설정(worker.common.read_first)이 넣은 홈 폴더의 `.md` 항목만 뺀다. 홈 폴더를 볼 수 없는 클라우드 세션에 보낼 때 쓴다(lib/cloud/outgoing.ts).
// 지금의 틀과 설정으로 만든 줄과 글자 그대로 같은 줄만 바꾼다. 사람이 적은 규칙과, 쉼표로 나눈 항목이 아닌 꼴은 고치지 않는다
export function withoutHomeReadFirst(text: string, repo: string): string {
  const slot = COMMON_VALUES.read_first
  let given: SlotValues
  try {
    given = slotValues(repo, loadConfig(repo))
  } catch (error) {
    if (error instanceof ConfigError) return text
    throw error
  }
  const value = given[slot]
  if (typeof value !== "string") return text
  const kept = value.split(", ").filter((item) => !/^`~\/[^`\s]+\.md`$/.test(item))
  if (kept.length === 0) kept.push(valueDefaults(trackedFiles(mainCheckout(repo))).read_first as string)
  const shared = { ...given, [slot]: kept.join(", ") }
  const usable = (line: string) => line.includes(`{{${slot}}}`) && [...line.matchAll(SLOT)].every(([, name]) => typeof given[name] === "string")
  const swap = new Map(
    splitRuleLines(commonTemplate())
      .filter(usable)
      .map((line) => [fillLine(line, given), fillLine(line, shared)]),
  )
  return splitRuleLines(text)
    .map((line) => swap.get(line) ?? line)
    .join("\n")
}

// ---- 합치기 -----------------------------------------------------------------------------------------------------

export type Composed = { text: string; missing: MissingValue[]; warnings: string[]; errors: string[] }

// 백틱으로 감싼 칸에서 백틱으로 시작하는 값은 이미 서식이 있는 글이라 감싸지 않고, 중간에 백틱이 있는 명령은 두 겹으로 감싼다
function fillLine(line: string, values: SlotValues): string {
  const text = (name: string) => values[name] as string
  return line
    .replace(/`\{\{([A-Z_]+)\}\}`/g, (all, name: string) => {
      if (!Object.hasOwn(values, name) || !text(name).includes("`")) return all
      return text(name).startsWith("`") ? text(name) : `\`\` ${text(name)} \`\``
    })
    .replace(SLOT, (all, name: string) => (Object.hasOwn(values, name) ? text(name) : all))
}

// 제목 줄의 단계(`##` 는 2). 제목이 아니면 0 이다. 코드 블록 안의 줄은 부르는 쪽이 outsideFences 로 비운다
export function headingDepth(line: string): number {
  return /^(#{1,6})\s/.exec(line)?.[1].length ?? 0
}

// 내용이 남지 않은 제목을 뺀다. 바꿔 쓴 항목만 있던 절이 빈 제목으로 남지 않게 하려는 것이다
export function withoutEmptyHeadings(lines: string[]): string[] {
  const visible = outsideFences(lines)
  const depth = (index: number) => headingDepth(visible[index])
  return lines.filter((_, index) => {
    const own = depth(index)
    if (own === 0) return true
    for (let next = index + 1; next < lines.length; next++) {
      const other = depth(next)
      if (other > 0 && other <= own) return false
      if (other === 0 && lines[next].trim() !== "") return true
    }
    return false
  })
}

export function compose(input: { template: string; own: string | null; values: SlotValues; repo: string; applies?: (name: string) => boolean }): Composed {
  const own = input.own ?? ""
  const applies = input.applies ?? ((name) => !Object.hasOwn(CONDITIONAL_RULES, name) || CONDITIONAL_RULES[name](input.repo))
  const issues = nameIssues(own)
  const row = ({ no, message }: { no: number; message: string }) => `${no}줄: ${message}`
  const warnings = issues.warnings.map(row)
  if (issues.errors.length) return { text: "", missing: [], warnings, errors: issues.errors.map(row) }

  const templateLines = splitRuleLines(input.template)
  const templateItems = topItems(input.template)
  const names = new Set(templateItems.map((item) => item.name))
  const overrides = new Map(
    topItems(own)
      .filter((item) => item.name !== null && names.has(item.name))
      .map((item) => [item.name!, item]),
  )
  // 바꿔 쓴 항목은 틀의 가운데에 들어간다. 거기서 닫지 않은 코드 블록은 뒤의 공통 규칙을 모두 예시로 만든다
  const kinds = lineKinds(splitRuleLines(own))
  const unclosed = kinds.at(-1) === "open" || kinds.at(-1) === "code" ? kinds.lastIndexOf("open") : -1
  if ([...overrides.values()].some((item) => unclosed >= item.head && unclosed < item.end)) {
    const message = "바꿔 쓴 항목의 코드 블록이 닫히지 않아 뒤의 공통 규칙이 모두 예시가 된다. 여는 줄과 같은 글자로 같은 길이 이상인 줄을 넣어 닫는다"
    return { text: "", missing: [], warnings, errors: [row({ no: unclosed + 1, message })] }
  }
  const merged: string[] = []
  for (let index = 0; index < templateLines.length; index++) {
    const item = templateItems.find((candidate) => candidate.head === index)
    if (!item) {
      // 작성자용 안내 주석은 worker 가 읽지 않는다
      if (!/^<!--.*-->\s*$/.test(templateLines[index])) merged.push(templateLines[index])
      continue
    }
    const mine = overrides.get(item.name!)
    if (mine) {
      // 목록 번호와 기호는 틀의 자리를 따른다
      const marker = /^(?:[-*+]|\d+[.)])\s+/
      merged.push(mine.lines[0].replace(marker, marker.exec(item.lines[0])![0]).replace(/(<!--\s*orch-rule:\s*[\w-]+).*?-->/, "$1 -->"), ...mine.lines.slice(1))
    } else if (applies(item.name!)) merged.push(...item.lines)
    index = item.end - 1
  }
  const used = [...overrides.values()]
  const rest = splitRuleLines(own).filter((_, index) => !(index === 0 && isOwn(own)) && !used.some((item) => index >= item.head && index < item.end))
  const extra = withoutEmptyHeadings(rest)
  if (extra.some((line) => line.trim() !== "")) merged.push("", "## 이 저장소의 규칙", "", ...extra)

  const missing = new Map<string, MissingValue>()
  const filled = merged.flatMap((line) => {
    const slots = [...line.matchAll(SLOT)].map((match) => match[1]).filter((name) => Object.hasOwn(input.values, name))
    for (const slot of slots) if (input.values[slot] === null) missing.set(slot, missingValue(slot, input.repo))
    return slots.some((slot) => typeof input.values[slot] !== "string") ? [] : [fillLine(line, input.values)]
  })
  const shown = lineKinds(filled)
  const text = `${filled
    .filter((line, index) => shown[index] === "code" || line.trim() !== "" || (index > 0 && filled[index - 1].trim() !== ""))
    .join("\n")
    .trim()}\n`
  return { text, missing: [...missing.values()], warnings, errors: [] }
}

export type CommonDocument = Composed & { state: CommonState; file: string }

// 저장소의 지금 상태로 합친 문서. errors 가 있으면 띄우지 않는다.
// file 은 지시서의 common 이 가리키는 파일이다. 저장소 파일의 자리와 다르면 있을 때만 쓴다
export function readCommonDocument(repo: string, opts: { file?: string; template?: string } = {}): CommonDocument {
  const failed = (state: CommonState, file: string, errors: string[]): CommonDocument => ({ state, file, text: "", missing: [], warnings: [], errors })
  let config: Config
  let file = opts.file ?? ""
  let values: SlotValues
  try {
    config = loadConfig(repo)
    const own = commonFile(repo, config)
    if (opts.file && resolve(opts.file) !== resolve(own) && !existsSync(opts.file)) {
      return failed("absent", opts.file, [`지시서의 common 이 가리키는 파일이 없다: ${opts.file}. ${own} 로 고친다`])
    }
    file ||= own
    values = slotValues(repo, config)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    return failed("absent", file, [e.message])
  }
  const raw = readMaybe(file)
  const state = commonState(raw)
  if (state === "copy") {
    return failed(state, file, [`정리하지 않은 공통 지시서 사본이다: ${file}. orch spec common-migrate --repo ${shQuote(mainCheckout(repo))} --file ${shQuote(file)} 로 미리보기를 보고 정리한다`])
  }
  const done = compose({ template: opts.template ?? commonTemplate(), own: raw, values, repo })
  // 처음 쓰는 저장소는 값이 모두 있어야 한다. 정리를 마친 저장소의 빠진 값은 경고다
  const lines = missingText(done.missing)
  if (state === "absent" && lines.length) return { ...done, state, file, text: "", errors: [...done.errors, ...lines] }
  return { ...done, state, file, warnings: [...done.warnings, ...lines], errors: done.errors.map((error) => `${file}:${error}`) }
}
