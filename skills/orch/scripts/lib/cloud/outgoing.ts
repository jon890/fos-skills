// 클라우드 세션에 실제로 보낼 완성된 글을 만들고, 이 컴퓨터의 경로가 남았는지 본다. Claude 와 Codex, 고르기(work-place.ts)와 시작(dispatch.ts)이 함께 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「출근한 동안의 기본값」.
//
//   저장소 안의 절대 경로   저장소 기준 상대 경로로 바꾼다. 지시서에 cloud 를 직접 적은 작업도 같다
//   그 밖의 홈 폴더 경로     출근 모드가 고른 작업(auto)은 보내지 않는다. 무엇이 남았는지는 homePath 가 돌려준다
import { homedir } from "node:os"
import { posix } from "node:path"
import { real } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { splitRuleLines, topItems } from "../spec/common-rules.ts"
import { cloudPrompt, codexPrompt, type PromptInput } from "./prompt.ts"

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// 경로가 시작하는 자리. 앞에 이어진 글자가 있으면 주소나 더 긴 경로의 일부다. `-I/Users/…` 처럼 한 글자 옵션에 붙은 것은 경로다
const START = "(?:(?<![\\w./~-])|(?<=file://)|(?<=file://localhost)|(?<=(?:^|\\s)-[A-Za-z]))"
// 경로를 끝내는 글자
const END = "\\s`'\")\\]>,;"

const homes = (): string =>
  [...new Set(["~", "$HOME", "${HOME}", "/Users", homedir()])]
    .filter((home) => home !== "/")
    .map(literal)
    .join("|")

// 글에 남은 홈 폴더의 첫 경로. `~/` 처럼 뒤가 없는 말은 경로로 보지 않는다. 고정 지시가 그 글자를 적지 말라고 쓴다
export const homePath = (text: string): string | null => new RegExp(`${START}(?:${homes()})/[^${END}]+`, "m").exec(text)?.[0] ?? null

// 저장소 경로 바로 뒤에 붙어도 폴더 이름이 아닌 조사
const PARTICLE = /^(?:에서|에|를|을|의|으로|로|는|은|가|이|와|과|도|만|까지|부터|안에|아래)$/
const ROOT = "./"

// 저장소 경로 뒤에 이어진 글자를 보고 바꿀 글을 정한다. 저장소 밖이거나 폴더 이름의 일부인지 모르면 null 이고 그대로 둔다
function inside(rest: string): string | null {
  if (rest.startsWith("/")) {
    const [, path, tail] = /^(.*?)([.:!?]*)$/s.exec(rest)!
    const to = posix.normalize(path.replace(/^\/+/, "") || ".")
    if (to === ".." || to.startsWith("../")) return null
    return `${to === "." || to === "./" ? ROOT : to}${tail}`
  }
  return rest === "" || /^[.:!?]+$/.test(rest) || PARTICLE.test(rest) ? ROOT + rest : null
}

export function repoRelative(text: string, repo: string): string {
  const main = mainCheckout(repo)
  const roots = [...new Set([repo, real(repo), main, real(main)])]
  const own = [...new Set([homedir(), real(homedir())])]
  const short = roots.flatMap((root) => own.filter((home) => root.startsWith(`${home}/`)).map((home) => `~${root.slice(home.length)}`))
  // 긴 경로를 먼저 바꾼다
  for (const root of [...roots, ...short].sort((a, b) => b.length - a.length)) {
    const found = new RegExp(`(?:file://(?:localhost)?|${START})${literal(root)}([^${END}]*)`, "gm")
    text = text.replace(found, (whole, rest: string, at: number, all: string) => {
      // `app copy/a.md` 처럼 빈칸 뒤가 폴더 이름의 나머지일 수 있다
      if (rest === "" && /^ [^\s/]+\//.test(all.slice(at + whole.length))) return whole
      return inside(rest) ?? whole
    })
  }
  return text
}

// 공통 규칙의 한 항목이 저장소 문서와 홈 폴더의 문서(`~/.claude/references/x.md`)를 함께 읽으라고 하면 홈 폴더의 것만 뺀다. 클라우드 세션에는 그 파일이 없고, 저장소 문서는 읽어야 한다.
// 이어 주는 말이 없거나 홀로 적힌 경로, 문서가 아닌 파일은 둔다. 그 규칙을 지키지 못하는 작업이라 맥으로 간다
function withoutHomeDocs(common: string): string {
  const path = `(?:${homes()})/[^${END}#]+\\.md(?:#[^${END}]*)?`
  // 백틱이나 링크로 감싼 꼴과 뒤에 붙은 괄호 설명까지다
  const doc = `(?:\\[[^\\]\\n]*\\]\\(${path}\\)|\`${path}\`|${path})(?:\\([^)\\n]*\\))?`
  const joint = "(?:\\s*(?:,\\s*그리고|,|·|및|와|과|그리고)\\s*)"
  const lines = splitRuleLines(common)
  const drop = new Set<number>()
  for (const item of topItems(common)) {
    const own = lines.slice(item.head, item.end)
    if (!/\.md\b/.test(own.join("\n").replace(new RegExp(doc, "g"), ""))) continue
    own.forEach((line, index) => {
      if (index > 0 && new RegExp(`^\\s+(?:[-*]|\\d+\\.)\\s+${doc}(?!.*\\.md)`).test(line)) drop.add(item.head + index)
      else lines[item.head + index] = line.replace(new RegExp(`${joint}${doc}`, "g"), "").replace(new RegExp(`${doc}${joint}`, "g"), "")
    })
  }
  return lines.filter((_, index) => !drop.has(index)).join("\n")
}

export type Outgoing = PromptInput & { auto: boolean; codex?: { slug: string; start: string } }

export function outgoingText(repo: string, { auto, codex, ...input }: Outgoing): string {
  const shared = repoRelative(input.common, repo)
  const ready = { ...input, common: auto ? withoutHomeDocs(shared) : shared }
  return repoRelative(codex ? codexPrompt(ready, codex.slug, codex.start) : cloudPrompt(ready), repo)
}

export const homeReason = (path: string): string => `보낼 글에 이 컴퓨터의 경로 ${path} 가 있다. 클라우드 세션에는 없는 파일이라 맥에서 띄운다`

// 지시서 본문이 말하는 작업 폴더(.orch)의 첫 경로. git 이 추적하지 않아 클라우드 세션에 없다. 공통 규칙에 적힌 것은 보지 않는다. 그 규칙이 있는 저장소의 작업이 모두 맥으로 간다
export const workFolderPath = (body: string, folder: string): string | null => new RegExp(`${START}${folder}/[^${END}]*`, "m").exec(body)?.[0] ?? null
