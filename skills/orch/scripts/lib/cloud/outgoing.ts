// 클라우드 세션에 실제로 보낼 완성된 글을 만들고, 이 컴퓨터의 경로가 남았는지 본다. Claude 와 Codex, 고르기(work-place.ts)와 시작(dispatch.ts)이 함께 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「출근한 동안의 기본값」.
//
//   저장소 안의 절대 경로   저장소 기준 상대 경로로 바꾼다. 지시서에 cloud 를 직접 적은 작업도 같다
//   그 밖의 홈 폴더 경로     출근 모드가 고른 작업(auto)은 보내지 않는다. 무엇이 남았는지는 homePath 가 돌려준다
import { homedir } from "node:os"
import { real } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { cloudPrompt, codexPrompt, type PromptInput } from "./prompt.ts"

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// 경로가 시작하는 자리. 앞에 이어진 글자가 있으면 주소나 더 긴 경로의 일부다
const START = "(?:(?<![\\w./~-])|(?<=file://))"

const homes = (): string =>
  [...new Set(["~", "$HOME", "${HOME}", "/Users", homedir()])]
    .filter((home) => home !== "/")
    .map(literal)
    .join("|")

// 글에 남은 홈 폴더의 첫 경로. `~/` 처럼 뒤가 없는 말은 경로로 보지 않는다. 고정 지시가 그 글자를 적지 말라고 쓴다
export const homePath = (text: string): string | null => new RegExp(`${START}(?:${homes()})/[^\\s\`'")\\]>,]+`).exec(text)?.[0] ?? null

export function repoRelative(text: string, repo: string): string {
  const main = mainCheckout(repo)
  const roots = [...new Set([repo, real(repo), main, real(main)])]
  const own = [...new Set([homedir(), real(homedir())])]
  const short = roots.flatMap((root) => own.filter((home) => root.startsWith(`${home}/`)).map((home) => `~${root.slice(home.length)}`))
  // 긴 경로를 먼저 바꾼다. 이름이 더 이어지는 다른 폴더(app 과 app-notes)는 두고, 문장 끝의 마침표는 경로로 보지 않는다
  for (const root of [...roots, ...short].sort((a, b) => b.length - a.length)) {
    text = text.replace(new RegExp(`${START}${literal(root)}(?:(/+)(?=[\\w.@-])|(?![\\w-]|\\.\\w))`, "g"), (_, slash) => (slash ? "" : "."))
  }
  return text
}

// 공통 규칙이 읽으라고 늘어놓은 문서 가운데 홈 폴더의 것(`~/.claude/references/x.md`)을 뺀다. 클라우드 세션에는 그 파일이 없고, 같은 줄의 저장소 문서는 읽어야 한다.
// 혼자 적힌 경로와 문서가 아닌 파일은 둔다. 그 규칙을 지키지 못하는 작업이라 맥으로 간다
function withoutHomeDocs(common: string): string {
  const doc = `\`(?:${homes()})/[^\`\\s]+\\.md\``
  return common.replace(new RegExp(`${doc}, (?=\`)`, "g"), "").replace(new RegExp(`(?<=\`), ${doc}`, "g"), "")
}

export type Outgoing = PromptInput & { auto: boolean; codex?: { slug: string; start: string } }

export function outgoingText(repo: string, { auto, codex, ...input }: Outgoing): string {
  const shared = repoRelative(input.common, repo)
  const ready = { ...input, common: auto ? withoutHomeDocs(shared) : shared }
  return repoRelative(codex ? codexPrompt(ready, codex.slug, codex.start) : cloudPrompt(ready), repo)
}

export const homeReason = (path: string): string => `보낼 글에 이 컴퓨터의 경로 ${path} 가 있다. 클라우드 세션에는 없는 파일이라 맥에서 띄운다`
