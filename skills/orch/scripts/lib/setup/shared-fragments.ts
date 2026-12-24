// 동기화와 doctor 가 같은 검사기로 루트 AGENTS.md 와 추적하는 Markdown 의 표지, 번들의 원본을 읽는다.
// 코드 블록 안의 표지 예시는 건너뛴다. AGENTS.md 가 아닌 심볼릭 링크는 링크가 가리키는 파일에서 보므로 건너뛴다.
// 공통 worker 지시서는 항목별 예외를 해석하고, 여기서는 표지로 정한 문서 범위를 통째로 비교한다.
// AGENTS.md 가 심볼릭 링크면 링크를 따라 표지 개수만 센다. 표지가 없으면 줄을 내지 않고 파일을 쓰지 않는다.
// 표지가 있거나 표지가 깨졌으면 일반 파일이 아니라는 오류로 두고, 링크가 가리키는 파일은 그대로 둔다.
// 버전 목록(fragments/history.json)은 원본의 지난 버전과 지금 버전의 지문이다. 사본이 옛 버전인지, 직접 고쳤거나 이 설치본보다 새로운지 가른다.
// 원본을 고치면 새 지문을 끝에 더한다. 앞 버전과 같은 내용으로 되돌리지 않는다. 옛 설치본과 새 설치본이 서로 되돌리게 된다.
import { createHash } from "node:crypto"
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

export type Fragment = { name: string; line: number; start: number; end: number; eol: string }
export type Edit = Fragment & { before: string; after: string }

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

export const fragmentSources = (): string => join(bundleRoot(), "fragments")

// 줄바꿈 방식과 관계없이 같은 내용이면 같은 지문이다
export function fragmentDigest(text: string): string {
  return createHash("sha256").update(text.split(EOL).join("\n")).digest("hex")
}

// 이 설치본이 아는 조각의 버전 지문. 이름이 목록에 없으면 빈 집합이다
export function fragmentVersions(name: string, sources = fragmentSources()): ReadonlySet<string> {
  const history = JSON.parse(readFileSync(join(sources, "history.json"), "utf8")) as Record<string, string[]>
  return new Set(Object.hasOwn(history, name) ? history[name] : [])
}

// 이 설치본이 바꿔도 되는 사본인지. 표지만 넣은 빈 사본과 아는 버전만 바꾼다
export function replaceable(edit: Edit, sources = fragmentSources()): boolean {
  return edit.before.trim() === "" || fragmentVersions(edit.name, sources).has(fragmentDigest(edit.before))
}

// 글 안의 조각마다 지금 내용(before)과 원본 내용(after). 표지가 깨졌거나 원본이 없으면 던진다
export function fragmentEdits(text: string, sources = fragmentSources()): Edit[] {
  return fragments(text).map((fragment) => {
    const { name, line, start, end, eol } = fragment
    let source: string
    try {
      source = readFileSync(join(sources, `${name}.md`), "utf8")
    } catch (err) {
      throw new Error(`${line}줄 ${name} 원본을 읽을 수 없다 (${(err as NodeJS.ErrnoException).code ?? "읽기 오류"})`)
    }
    const after = source ? source.split(EOL).join("\n").replace(/\n?$/, "\n").replaceAll("\n", eol) : ""
    return { ...fragment, before: text.slice(start, end), after }
  })
}

export function inspectFragments(file: string, sources = fragmentSources()): Inspection {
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
  return { text, edits: fragmentEdits(text, sources) }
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

// auto 는 상주 루프가 갱신 PR 을 여는 저장소(pipeline.fragment_prs)인지다. 그런 저장소에는 손으로 반영하는 명령 대신 루프가 할 일을 알린다
export function fragmentDoctorLines(dir: string, auto = false): string[] {
  const root = worktreeRoot(dir)
  if (!root) return []
  return fragmentFiles(root).flatMap((file) => {
    try {
      const { text, edits } = inspectFragments(file)
      if (text !== null) updatedText(text, edits)
      const sync = `${orchWord()} fragments sync --repo ${shQuote(root)}`
      const executable = edits.length > 0 && (lstatSync(file).mode & 0o100) !== 0
      return edits.flatMap((edit) =>
        edit.before === edit.after
          ? [`FRAGMENT-OK ${fragmentLocation(file, edit)}`]
          : [
              `FRAGMENT-STALE ${fragmentLocation(file, edit)}`,
              auto && !executable && replaceable(edit)
                ? `  상주 루프가 갱신 PR 을 연다(pipeline.fragment_prs). 같은 내용의 갱신 PR 을 닫았으면 열지 않으므로 직접 반영한다: ${sync}`
                : `  ${sync}${auto ? "  직접 고쳤거나, 설치본이 옛 버전이거나, 실행 권한이 있는 파일이라 루프가 바꾸지 않는다" : ""}`,
            ],
      )
    } catch (error) {
      return [fragmentError(file, error)]
    }
  })
}
