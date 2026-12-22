// 동기화와 doctor 가 같은 검사기로 루트 AGENTS.md 와 추적하는 Markdown 의 표지, 번들의 원본을 읽는다.
// 코드 블록 안의 표지 예시는 건너뛴다. AGENTS.md 가 아닌 심볼릭 링크는 링크가 가리키는 파일에서 보므로 건너뛴다.
// 공통 worker 지시서는 항목별 예외를 해석하고, 여기서는 표지로 정한 문서 범위를 통째로 비교한다.
// AGENTS.md 가 심볼릭 링크면 링크를 따라 표지 개수만 센다. 표지가 없으면 줄을 내지 않고 파일을 쓰지 않는다.
// 표지가 있거나 표지가 깨졌으면 일반 파일이 아니라는 오류로 두고, 링크가 가리키는 파일은 그대로 둔다.
import { constants, lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { bundleRoot } from "../bundle.ts"
import { orchWord } from "../commands.ts"
import { git } from "../git.ts"
import { shQuote } from "../py.ts"

const MARKER = /^<!-- orch-fragment: ([a-z][a-z0-9-]*) (begin|end) -->$/
const MARKER_PREFIX = /^<!--\s*orch-fragment\b/
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const LIST_PREFIX = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?=`{3,}|~{3,})/
const EOL = /\r\n|\r|\n/

type Fragment = { name: string; line: number; start: number; end: number; eol: string }
type Edit = Fragment & { before: string; after: string }

function fragments(text: string): Fragment[] {
  const result: Fragment[] = []
  const seen = new Set<string>()
  let open: Omit<Fragment, "end"> | undefined
  let fence: { token: string; listIndent: number } | undefined
  let line = 0
  for (const row of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    const [raw] = row
    line++
    const eol = EOL.exec(raw)?.[0] ?? ""
    let body = raw.slice(0, raw.length - eol.length)
    if (line === 1) body = body.replace(/^\uFEFF/, "")
    if (fence?.listIndent && body.trim() && !body.startsWith(" ".repeat(fence.listIndent))) fence = undefined
    if (fence) {
      const close = FENCE.exec(body.slice(fence.listIndent))
      if (close?.[1][0] === fence.token[0] && close[1].length >= fence.token.length && !close[2].trim()) fence = undefined
      continue
    }
    const listIndent = LIST_PREFIX.exec(body)?.[0].length ?? 0
    const delimiter = FENCE.exec(body.slice(listIndent))
    if (delimiter && (delimiter[1][0] === "~" || !delimiter[2].includes("`"))) {
      fence = { token: delimiter[1], listIndent }
      continue
    }
    if (!MARKER_PREFIX.test(body)) continue
    const marker = MARKER.exec(body)
    if (!marker) throw new Error(`${line}줄 표지 형식이 잘못됐다`)
    const [, name, kind] = marker
    if (kind === "begin") {
      if (open || seen.has(name)) throw new Error(`${line}줄 ${name} 시작 표지가 중첩되거나 중복됐다`)
      open = { name, start: row.index + raw.length, line, eol }
    } else {
      if (open?.name !== name) throw new Error(`${line}줄 ${name} 끝 표지와 짝인 시작 표지가 없다`)
      result.push({ ...open, end: row.index })
      seen.add(name)
      open = undefined
    }
  }
  if (open) throw new Error(`${open.line}줄 ${open.name} 시작 표지와 짝인 끝 표지가 없다`)
  return result
}

type Inspection = { text: string | null; edits: Edit[] }

export function inspectFragments(file: string, sources = join(bundleRoot(), "fragments")): Inspection {
  let stat
  try {
    stat = lstatSync(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { text: null, edits: [] }
    throw err
  }
  if (stat.isSymbolicLink()) return inspectLinkedAgents(file)
  if (!stat.isFile()) throw new Error("AGENTS.md 는 일반 파일이어야 한다")
  const bytes = readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  const edits = fragments(text).map((fragment) => {
    const { name, line, start, end, eol } = fragment
    const before = text.slice(start, end)
    let source: string
    try {
      source = readFileSync(join(sources, `${name}.md`), "utf8")
    } catch (err) {
      throw new Error(`${line}줄 ${name} 원본을 읽을 수 없다 (${(err as NodeJS.ErrnoException).code ?? "읽기 오류"})`)
    }
    const after = source ? source.split(EOL).join("\n").replace(/\n?$/, "\n").replaceAll("\n", eol) : ""
    return { ...fragment, before, after }
  })
  return { text, edits }
}

// 링크 너머의 표지 개수만 본다. 표지가 없으면 반영할 조각이 없는 것과 같다. 표지가 있으면 일반 파일 오류다
function inspectLinkedAgents(file: string): Inspection {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file))
  } catch {
    throw new Error("AGENTS.md 는 일반 파일이어야 한다")
  }
  try {
    if (fragments(text).length === 0) return { text, edits: [] }
  } catch {
    /* 깨진 표지도 표지가 있는 문서로 본다 */
  }
  throw new Error("AGENTS.md 는 일반 파일이어야 한다")
}

export function updatedText(text: string, edits: Edit[]): string {
  const changed = edits.filter(({ before, after }) => before !== after)
  let updated = text
  for (const { start, end, after } of changed.toReversed()) {
    updated = updated.slice(0, start) + after + updated.slice(end)
  }
  if (updated !== text) fragments(updated)
  return updated
}

export function worktreeRoot(dir: string): string | null {
  const result = git(dir, ["rev-parse", "--show-toplevel"])
  return result.code === 0 ? result.stdout.replace(/\r?\n$/, "") : null
}

// 검사할 파일. AGENTS.md 가 첫 번째이고, 나머지는 표지 글자가 든 추적 Markdown 이다. 목록을 읽지 못하면 AGENTS.md 만 본다
export function fragmentFiles(root: string): string[] {
  const agents = join(root, "AGENTS.md")
  const listed = git(root, ["ls-files", "-z"])
  if (listed.code !== 0) return [agents]
  const others = listed.stdout.split("\0").filter((path) => {
    if (path === "AGENTS.md" || !path.endsWith(".md")) return false
    const file = join(root, path)
    try {
      return lstatSync(file).isFile() && readFileSync(file, "utf8").includes("orch-fragment")
    } catch {
      return false
    }
  })
  return [agents, ...others.map((path) => join(root, path))]
}

export function fragmentLocation(file: string, fragment: Fragment): string {
  return `${fragment.name} ${file}:${fragment.line}`
}

export function fragmentError(file: string, error: unknown): string {
  return `FRAGMENT-INVALID ${file} ${(error as Error).message}`
}

export function fragmentDoctorLines(dir: string): string[] {
  const root = worktreeRoot(dir)
  if (!root) return []
  return fragmentFiles(root).flatMap((file) => {
    try {
      const { text, edits } = inspectFragments(file)
      if (text !== null) updatedText(text, edits)
      return edits.flatMap((edit) =>
        edit.before === edit.after ? [`FRAGMENT-OK ${fragmentLocation(file, edit)}`] : [`FRAGMENT-STALE ${fragmentLocation(file, edit)}`, `  ${orchWord()} fragments sync --repo ${shQuote(root)}`],
      )
    } catch (error) {
      return [fragmentError(file, error)]
    }
  })
}
