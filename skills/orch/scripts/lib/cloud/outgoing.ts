// 클라우드 세션에 실제로 보낼 완성된 글을 만들고, 세션에 없는 경로가 남았는지 본다. Claude 와 Codex, 고르기(work-place.ts)와 시작(dispatch.ts)이 함께 쓴다.
// 설계: docs/features/orch/cloud-session-launch/design.md 의 「출근한 동안의 기본값」.
//
//   저장소 안의 절대 경로   저장소 기준 상대 경로로 바꾼다. 지시서에 cloud 를 직접 적은 작업도 같다. 저장소 안인지 분명하지 않으면 그대로 둔다
//   세션에 없는 경로         출근 모드가 고른 작업(auto)은 보내지 않는다. 드문 꼴을 하나씩 가리지 않고, 의심스러우면 있는 것으로 본다. 맥에서 하면 되기 때문이다
import { homedir } from "node:os"
import { posix } from "node:path"
import { real } from "../fs.ts"
import { mainCheckout } from "../git.ts"
import { withoutHomeReadFirst } from "../spec/common-document.ts"
import { workFolderNamePattern } from "../work-folder.ts"
import { cloudPrompt, codexPrompt, type PromptInput } from "./prompt.ts"

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// 경로를 끝내는 글자
const END = "\\s`'\")\\]>,;"
const OUTSIDE = /(?<![\w.])\.\.(?![\w.])/

const rootsOf = (repo: string): string[] => {
  const main = mainCheckout(repo)
  return [...new Set([repo, real(repo), main, real(main)])].sort((a, b) => b.length - a.length)
}

export function repoRelative(text: string, repo: string): string {
  const own = [...new Set([homedir(), real(homedir())])]
  const roots = rootsOf(repo)
  const short = roots.flatMap((root) => own.filter((home) => root.startsWith(`${home}/`)).map((home) => `~${root.slice(home.length)}`))
  for (const root of [...roots, ...short]) {
    const found = new RegExp(`(?:file://(?:localhost)?|(?<![\\w./~-]))${literal(root)}(/[^${END}]*)?`, "g")
    text = text.replace(found, (whole, rest: string | undefined, at: number, all: string) => {
      if (rest === undefined) {
        // 저장소 폴더 자체다. 이름이 더 이어지는 다른 폴더(`app-notes`, `app copy/a.md`)일 수 있으면 둔다
        const after = all.slice(at + whole.length).split("\n")[0]
        return /^[`'")\]]/.test(after) || (/^(?:[\s,]|$)/.test(after) && !after.includes("/")) ? "./" : whole
      }
      // 문장 끝의 마침표만 뗀다. `/..` 의 점은 경로다
      const [, path, tail] = /^(.*?)((?:(?<![./])\.)?[:!?]*)$/.exec(rest)!
      const to = posix.normalize(path.replace(/^\/+/, "") || "./")
      return OUTSIDE.test(to) ? whole : to + tail
    })
  }
  return text
}

const decoded = (text: string): string =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (code) => {
    try {
      return decodeURIComponent(code)
    } catch {
      return code
    }
  })

// 클라우드 세션에 없는 첫 경로. 홈 폴더, 저장소의 절대 경로, 저장소 밖(`../`), git 이 추적하지 않는 작업 폴더(.orch), 절대 경로로 적은 문서다.
// `~/` 처럼 뒤가 없는 말은 경로로 보지 않는다. 고정 지시가 그 글자를 적지 말라고 쓴다
export function localPath(text: string, repo: string): string | null {
  const plain = decoded(text).replace(/\b(?!file:)[a-z][\w+.-]*:\/\/[^\s`'"<>)\]]*/gi, " ")
  const homes = ["~(?:[a-z_][\\w.-]*)?", "\\$HOME", "\\$\\{HOME\\}", "/Users", ...[homedir()].filter((home) => home !== "/").map(literal)].join("|")
  const home = new RegExp(`(?:${homes})/[^${END}]+|(?:${rootsOf(repo).map(literal).join("|")})[^${END}]*`, "i").exec(plain)
  if (home) return home[0]
  const folder = new RegExp(`(?<![\\w-])${workFolderNamePattern()}(?![\\w-])`, "i")
  for (const token of plain.split(/[\s`'"()[\]<>{},;|*!?=:]+/)) {
    const path = posix.normalize(token)
    if (OUTSIDE.test(path) || folder.test(path) || /^\/.+\.(?:mdx?|txt)(?!\w)/i.test(path)) return token
  }
  return null
}

export type Outgoing = PromptInput & { auto: boolean; codex?: { slug: string; start: string } }

export function outgoingText(repo: string, { auto, codex, ...input }: Outgoing): string {
  // 저장소가 적은 규칙은 고치지 않는다. 세션에서 지키지 못할 규칙이 있으면 맥에서 한다
  const ready = { ...input, common: auto ? withoutHomeReadFirst(input.common, repo) : input.common }
  return repoRelative(codex ? codexPrompt(ready, codex.slug, codex.start) : cloudPrompt(ready), repo)
}

export const localReason = (path: string): string => `보낼 글에 클라우드 세션에 없는 경로 ${path} 가 있어 맥에서 띄운다`
